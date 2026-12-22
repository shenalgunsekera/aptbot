import { Bot, InlineKeyboard } from 'grammy';
import { db, type Notification } from '@union/core';
import type { Ctx } from './session.js';
import { money } from './words.js';

/** Neutralise legacy-Markdown control chars in an interpolated name, so a name like
 *  "john_doe" (underscore) can't break a card's Markdown and stop it being sent. */
const md = (s: unknown): string => String(s ?? '').replace(/[_*`[\]]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Drains the notifications outbox to Telegram.
 *
 * The outbox exists because a money move and "tell someone" must commit
 * together. Delivery can't be transactional — Telegram is a network call — so
 * this runs after the fact, retries, and records failures.
 *
 * A FAILED DELIVERY IS DATA, NOT AN ERROR: a player who blocked the bot becomes
 * a 'failed' row, which is exactly what lets sweep_escalations tell an admin
 * "this person is unreachable" instead of the fill rotting forever.
 *
 * ADMIN AUDIENCE: an `audience='admins'` row goes to the admin GROUP if one is
 * configured (one message, inline actions), and otherwise fans out to each admin
 * individually. The group is where loaders and admins do the work — every
 * money-moving job arrives here as buttons.
 */
export class Notifier {
  private running = false;
  private timer?: NodeJS.Timeout;

  constructor(private bot: Bot<Ctx>, private pollMs = 3000) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try { await this.tick(); } catch (err) { console.error('[notify] tick failed:', err); }
      if (this.running) this.timer = setTimeout(loop, this.pollMs);
    };
    void loop();
  }
  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }

  async tick(): Promise<number> {
    const sql = db();
    const [cfg] = await sql<{ admin_group_chat_id: number | null; payments_channel_chat_id: number | null; escalation_channel_chat_id: number | null; crypto_cashout_chat_id: number | null }[]>`
      select admin_group_chat_id, payments_channel_chat_id, escalation_channel_chat_id, crypto_cashout_chat_id from config where id`;

    // Atomically LEASE a batch by pushing send_after 90s into the future. Two
    // drainers run concurrently in production (this webhook path + the panel's
    // cron), and `for update skip locked` alone does NOT stop them both grabbing
    // the same row — its lock releases the instant the SELECT autocommits. The
    // lease does: the claim is one statement, so only one drainer wins each row,
    // and the other's `send_after <= now()` filter now skips it. A crash mid-send
    // just lets the lease lapse and the row retries. (Was sending duplicates.)
    const rows = await sql<Notification[]>`
      with c as (
        select id from notifications
         where status = 'pending' and send_after <= now() and platform = 'telegram'
         order by id limit 20
           for update skip locked
      )
      update notifications n set send_after = now() + interval '90 seconds'
        from c where n.id = c.id
      returning n.*`;
    if (rows.length === 0) return 0;

    // Resolve destination chats for just the claimed rows.
    const chats = await sql<{ id: number; player_chat: number | null; admin_tg: number | null }[]>`
      select n.id, coalesce(p.chat_id, p.telegram_id) as player_chat, a.telegram_id as admin_tg
        from notifications n
        left join players p on p.id = n.player_id
        left join admins  a on a.id = n.admin_id
       where n.id = any(${sql.array(rows.map((r) => Number(r.id)))}::bigint[])`;
    const chatMap = new Map(chats.map((c) => [Number(c.id), c]));

    let sent = 0;
    for (const n of rows) {
      const cm = chatMap.get(Number(n.id));
      // Resolve the destination chat.
      let chatId: number | null = null;
      if (n.audience === 'admins') {
        if (n.kind === 'escalation.item') {
          // The staff-attention feed goes ONLY to the escalation channel — never
          // the admin group and never fanned out. If no channel is set, skip it
          // (the sweep only makes these when a channel exists, so this is a guard).
          chatId = cfg?.escalation_channel_chat_id ?? null;
          if (!chatId) { await sql`update notifications set status='skipped' where id=${n.id}`; continue; }
        } else {
          // The money-in feed goes to its own channel when one is set; everything
          // else (adjustments, verify, loader work…) stays in the admin group.
          chatId = (n.kind === 'payment.detected' ? cfg?.payments_channel_chat_id
              : n.kind === 'withdraw.needs_payout' && (n.payload as any)?.crypto ? cfg?.crypto_cashout_chat_id
              : null)
            ?? cfg?.admin_group_chat_id ?? null;
          // No group set: fall back to fanning out to each linked admin.
          if (!chatId) { await this.fanOutToAdmins(n); continue; }
        }
      } else {
        chatId = cm?.player_chat ?? cm?.admin_tg ?? null;
      }
      if (!chatId) { await sql`update notifications set status='skipped' where id=${n.id}`; continue; }

      // Don't post a stale loader "Claim" card once a Verify tap already claimed
      // the task inline (see the panel drain for the full note).
      if (n.kind === 'loader.work') {
        const [o] = await sql<{ status: string }[]>`select status from loader_orders where id = ${n.ref_id}`;
        if (o && o.status !== 'pending') { await sql`update notifications set status='skipped' where id=${n.id}`; continue; }
      }

      const msg = renderNotification(n);
      if (!msg) { await sql`update notifications set status='skipped' where id=${n.id}`; continue; }

      await this.deliver(n, chatId, msg);
      sent++;
    }
    return sent;
  }

  private async fanOutToAdmins(n: Notification): Promise<void> {
    const sql = db();
    const admins = await sql<{ telegram_id: number }[]>`
      select telegram_id from admins where not disabled and telegram_id is not null`;
    const msg = renderNotification(n);
    if (!msg || admins.length === 0) {
      await sql`update notifications set status='skipped' where id=${n.id}`;
      return;
    }
    let ok = false;
    for (const a of admins) {
      try { await sendRendered(this.bot, a.telegram_id, msg); ok = true; } catch { /* try the rest */ }
    }
    await sql`update notifications set status=${ok ? 'sent' : 'failed'}, sent_at=now() where id=${n.id}`;
  }

  private async deliver(n: Notification, chatId: number, msg: Rendered): Promise<void> {
    const sql = db();
    try {
      const mid = await sendRendered(this.bot, chatId, msg);
      await sql`update notifications set status='sent', sent_at=now(),
                sent_chat_id=${String(chatId)}, sent_message_id=${mid != null ? String(mid) : null}
                where id=${n.id}`;
    } catch (err) {
      const description = String((err as { description?: string })?.description ?? err);
      const blocked = /blocked|deactivated|chat not found|kicked/i.test(description);
      const attempts = n.attempts + 1;
      const giveUp = blocked || attempts >= 5;
      await sql`
        update notifications
           set status = ${giveUp ? 'failed' : 'pending'}, attempts = ${attempts},
               last_error = ${description.slice(0, 500)},
               send_after = now() + make_interval(secs => ${Math.min(60 * attempts, 600)})
         where id = ${n.id}`;
      if (giveUp) console.warn(`[notify] giving up on ${n.kind} → ${chatId}: ${description}`);
    }
  }
}

interface Rendered { text: string; keyboard?: InlineKeyboard; photo?: string; photos?: string[] }

/**
 * Send a rendered notification — as a PHOTO when it carries one (so a receipt
 * image shows inline in Telegram, not just a link), otherwise as text. Shared by
 * the live notifier and the cron drain so both behave identically.
 *
 * `photo` is a Telegram file_id (preferred — instant, no re-upload) or a public
 * URL (Firebase Storage). Telegram caption max is 1024 chars, so the text is
 * clipped for the caption case.
 */
export async function sendRendered(bot: Bot<Ctx>, chatId: number, msg: Rendered): Promise<number | undefined> {
  const kb = msg.keyboard ? { reply_markup: msg.keyboard } : {};
  const md = { parse_mode: 'Markdown' as const, ...kb };   // with Markdown
  const cap = msg.text.slice(0, 1024);
  // Never let a stray Markdown character in a name/handle, or a receipt that's a
  // PDF, silently drop an admin message: on a parse error resend as plain text;
  // on a "not a photo" error resend as a document. Returns the message id of the
  // message that carries the action button, so a card can be edited later.
  const desc = (e: unknown) => String((e as { description?: string })?.description ?? e);
  const isEntity = (e: unknown) => /can't parse entities/i.test(desc(e));
  const isDocAsPhoto = (e: unknown) => /type Document as Photo|as Photo|wrong type of the web page content/i.test(desc(e));

  // Multiple images → ONE album; albums can't carry a keyboard, so the button
  // follows in a short message.
  if (msg.photos && msg.photos.length > 1) {
    const album = (parse: boolean) => msg.photos!.slice(0, 10).map((media, i) => ({
      type: 'photo' as const, media,
      ...(i === 0 ? { caption: cap, ...(parse ? { parse_mode: 'Markdown' as const } : {}) } : {}),
    }));
    try { await bot.api.sendMediaGroup(chatId, album(true)); }
    catch (e) {
      if (isEntity(e)) { await bot.api.sendMediaGroup(chatId, album(false)); }
      else if (isDocAsPhoto(e)) {
        for (let i = 0; i < Math.min(msg.photos.length, 10); i++) {
          await bot.api.sendDocument(chatId, msg.photos[i]!, i === 0 ? { caption: cap } : {}).catch(() => { /* skip a bad one */ });
        }
      } else throw e;
    }
    if (msg.keyboard) { const m = await bot.api.sendMessage(chatId, '👆 Receipts above — verify when you\'ve checked them.', { reply_markup: msg.keyboard }); return m.message_id; }
    return undefined;
  }

  const single = msg.photo ?? msg.photos?.[0];
  if (single) {
    try { const m = await bot.api.sendPhoto(chatId, single, { caption: cap, ...md }); return m.message_id; }
    catch (e) {
      if (isDocAsPhoto(e)) {
        try { const m = await bot.api.sendDocument(chatId, single, { caption: cap, ...md }); return m.message_id; }
        catch (e2) { if (isEntity(e2)) { const m = await bot.api.sendDocument(chatId, single, { caption: cap, ...kb }); return m.message_id; } throw e2; }
      } else if (isEntity(e)) {
        const m = await bot.api.sendPhoto(chatId, single, { caption: cap, ...kb }); return m.message_id;
      } else throw e;
    }
  } else {
    try { const m = await bot.api.sendMessage(chatId, msg.text, md); return m.message_id; }
    catch (e) { if (isEntity(e)) { const m = await bot.api.sendMessage(chatId, msg.text, kb); return m.message_id; } throw e; }
  }
}

/** Edit an already-delivered admin card in place (so a cancellation updates the
 *  Claim card instead of flooding the group). Looks up the message we recorded
 *  for this notification ref, and edits its text/caption + keyboard. Best-effort.
 *  Takes an Api so both the notifier (bot.api) and handlers (ctx.api) can use it. */
export async function editCardFor(
  api: Bot<Ctx>['api'], refType: string, refId: string, text: string, keyboard?: InlineKeyboard,
  kind?: string,
): Promise<boolean> {
  const sql = db();
  const [n] = await sql<{ sent_chat_id: string | null; sent_message_id: string | null }[]>`
    select sent_chat_id, sent_message_id from notifications
     where ref_type = ${refType} and ref_id = ${refId}::uuid and platform = 'telegram'
       ${kind ? sql`and kind = ${kind}` : sql``}
       and status = 'sent' and sent_message_id is not null
     order by id desc limit 1`;
  if (!n?.sent_chat_id || !n.sent_message_id) return false;
  const chatId = Number(n.sent_chat_id); const messageId = Number(n.sent_message_id);
  const opts = { parse_mode: 'Markdown' as const, ...(keyboard ? { reply_markup: keyboard } : { reply_markup: undefined }) };
  try { await api.editMessageCaption(chatId, messageId, { caption: text, ...opts }); return true; }
  catch {
    try { await api.editMessageText(chatId, messageId, text, opts); return true; }
    catch { return false; }
  }
}

// ─── Announcements (0123) ───────────────────────────────────────────────────────

/** An announcement as queued by announcement_send. */
export interface AnnouncementPayload {
  title?: string | null;
  body?: string | null;
  images?: string[];
  buttons?: { label: string; url: string }[];
  reel?: string | null;
  preview?: boolean;
  test?: boolean;
}

const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The panel's simple markup → Telegram HTML. Escapes FIRST, so nothing typed can
 *  inject markup. Supports **bold**, _italic_, __underline__, ~~strike~~, ||spoiler||,
 *  `code` and [text](https://link). HTML rather than Markdown so an underscore in a
 *  username or a link can never break (and silently drop) the whole message. */
export function announcementHtml(title: string | null | undefined, body: string | null | undefined): string {
  let t = escHtml(body ?? '');
  t = t.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_m, txt: string, url: string) => `<a href="${url.replace(/"/g, '&quot;')}">${txt}</a>`);
  t = t.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  t = t.replace(/\*\*([^*\n](?:[^*]*?[^*\n])?)\*\*/g, '<b>$1</b>');
  t = t.replace(/__([^_\n](?:[^_]*?[^_\n])?)__/g, '<u>$1</u>');
  t = t.replace(/~~([^~\n](?:[^~]*?[^~\n])?)~~/g, '<s>$1</s>');
  t = t.replace(/\|\|([^|\n](?:[^|]*?[^|\n])?)\|\|/g, '<tg-spoiler>$1</tg-spoiler>');
  t = t.replace(/(^|[\s(>])_([^_\n]+?)_(?=$|[\s).,!?:;<])/gm, '$1<i>$2</i>');
  const head = title && title.trim() ? `<b>${escHtml(title.trim())}</b>` : '';
  return [head, t.trim()].filter(Boolean).join('\n\n');
}

/** Once Telegram has an image, re-send it by file_id: the same picture goes to
 *  hundreds of chats without being downloaded hundreds of times. Per warm instance. */
const annFileIds = new Map<string, string>();
const plainLen = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|quot);/g, 'x').length;
const tgErr = (e: unknown) => String((e as { description?: string })?.description ?? e);
const isEntityErr = (e: unknown) => /can't parse entities/i.test(tgErr(e));

/** Deliver one announcement to one chat: text, a single photo, or an album, with
 *  URL buttons and (for a reel link) a large link preview. Returns a message id. */
export async function sendAnnouncement(bot: Bot<Ctx>, chatId: number, p: AnnouncementPayload): Promise<number | undefined> {
  let html = announcementHtml(p.title, p.body);
  if (p.test) html = `🧪 <i>Test preview — only the admin group sees this.</i>${html ? '\n\n' + html : ''}`;
  const images = (Array.isArray(p.images) ? p.images : [])
    .filter((u): u is string => typeof u === 'string' && /^https:\/\//.test(u)).slice(0, 10);
  const buttons = (Array.isArray(p.buttons) ? p.buttons : [])
    .filter((b) => b && String(b.label ?? '').trim() && /^https?:\/\//.test(String(b.url ?? '')));
  const reel = p.reel && /^https?:\/\//.test(p.reel) ? p.reel : null;

  let kb: InlineKeyboard | undefined;
  if (buttons.length || reel) {
    kb = new InlineKeyboard();
    if (reel) kb.url('▶️ Watch the reel', reel).row();
    for (const b of buttons) kb.url(String(b.label).trim().slice(0, 60), String(b.url)).row();
  }
  const markup = kb ? { reply_markup: kb } : {};
  const linkPreview = p.preview === false
    ? { is_disabled: true }
    : reel ? { url: reel, prefer_large_media: true } : {};
  const media = (u: string) => annFileIds.get(u) ?? u;
  const remember = (u: string, photo?: { file_id: string }[]) => {
    const id = photo?.[photo.length - 1]?.file_id;
    if (id) annFileIds.set(u, id);
  };

  const sendText = async (text: string): Promise<number> => {
    try {
      return (await bot.api.sendMessage(chatId, text, { parse_mode: 'HTML', link_preview_options: linkPreview, ...markup })).message_id;
    } catch (e) {
      if (!isEntityErr(e)) throw e;
      return (await bot.api.sendMessage(chatId, text.replace(/<[^>]+>/g, ''), { link_preview_options: linkPreview, ...markup })).message_id;
    }
  };

  if (images.length === 0) return sendText(html || '📣');

  const captionFits = !!html && plainLen(html) <= 1000;

  if (images.length === 1) {
    const u = images[0]!;
    const opts = captionFits ? { caption: html, parse_mode: 'HTML' as const, ...markup } : (!html ? markup : {});
    let m;
    try { m = await bot.api.sendPhoto(chatId, media(u), opts); }
    catch (e) {
      if (!isEntityErr(e)) throw e;
      m = await bot.api.sendPhoto(chatId, media(u), captionFits ? { caption: html.replace(/<[^>]+>/g, ''), ...markup } : {});
    }
    remember(u, m.photo);
    return captionFits || !html ? m.message_id : sendText(html);
  }

  // Album. Albums can't carry buttons, so the caption rides on the album only when
  // there are no buttons; otherwise the text + buttons follow straight after.
  const captionOnAlbum = captionFits && !kb;
  const msgs = await bot.api.sendMediaGroup(chatId, images.map((u, i) => ({
    type: 'photo' as const,
    media: media(u),
    ...(i === 0 && captionOnAlbum ? { caption: html, parse_mode: 'HTML' as const } : {}),
  })));
  msgs.forEach((m, i) => remember(images[i]!, (m as { photo?: { file_id: string }[] }).photo));
  if (captionOnAlbum) return msgs[0]?.message_id;
  return sendText(html || '👆');
}

export function renderNotification(n: Notification): Rendered | null {
  const p = n.payload as Record<string, any>;
  const m = (v: unknown, c?: unknown) => money(Number(v ?? 0), String(c ?? 'USD'));

  switch (n.kind) {
    // ── Staff-attention (escalation) feed ── the sweep pre-renders the line; we
    // just print it. Heads-up only, no buttons — action items on their real cards.
    case 'escalation.item':
      return { text: String(p.text ?? '') };

    // ── Generic admin alert ── a pre-rendered heads-up line to the admin group
    // (e.g. the cron's "Discord bot is down / back online" health alert). Routes to
    // admin_group_chat_id like any other admin row; no buttons.
    case 'admin.alert':
    // Two accounts cashing out to one tag (0129) — the text is pre-rendered in SQL.
    case 'fraud.shared_tag':
      return { text: String(p.text ?? '') };

    // Announcements are delivered by sendAnnouncement (rich HTML / albums / buttons);
    // this plain fallback only covers a path that can't call it.
    case 'announcement':
      return { text: [p.title, p.body].filter(Boolean).map((x) => String(x).replace(/[*_~|`]/g, '')).join('\n\n') || '📣' };

    // ── Player-facing ──
    // Players no longer confirm payments (admins do). Kept as a plain heads-up in
    // case any pre-change rows are still in the outbox — no dead buttons.
    case 'fill.confirm_request':
    case 'fill.receipt_payee':
      return { text: `*💰 A payment of ${m(p.amount, p.currency)} is on the way to you.* We'll confirm it and let you know.` };

    // The receipt IMAGE(S), sent to the admin group as one album. Admins are the
    // only confirmers: one tap on Verify releases the money, P2P or club-mediated.
    case 'fill.receipt_admin': {
      const imgs: string[] = (Array.isArray(p.file_ids) && p.file_ids.length ? p.file_ids
        : Array.isArray(p.urls) ? p.urls : [p.file_id || p.url]).filter(Boolean);
      const who = md(p.from_name ?? p.name);
      const tag = p.platform ? ` [${md(p.platform)}${p.club ? ' · ' + md(p.club) : ''}]` : '';
      const text = `*🏦 Payment to verify — receipt${imgs.length > 1 ? 's' : ''} attached*\n\n` +
        `${who ? `From: *${who}*${tag}\n` : ''}` +
        `Amount: *${m(p.amount, p.currency)}* (${p.method})` +
        (p.payout_handle ? `\nTo: \`${p.payout_handle}\`` : '') +
        (p.payout_name ? `\nName: *${p.payout_name}*` : '') +
        (p.payment_ref ? `\nReference: \`${p.payment_ref}\`` : '') +
        `\n\nCheck it landed, then Verify — or Discard if it didn't.`;
      const keyboard = new InlineKeyboard()
        .text('✅ Verify', `fv:verify:${p.fill_id}`)
        .text('🗑 Discard', `fv:discard:${p.fill_id}`);
      return imgs.length > 1 ? { photos: imgs, text, keyboard } : { photo: imgs[0], text, keyboard };
    }
    case 'fill.released':
      return { text: `✅ *${m(p.credit, p.currency)} is on its way to your table.*` };
    case 'fill.settled': {
      // Show the payee the proof they were paid: the screenshot(s) the payer
      // uploaded. Prefer Telegram file_ids (instant); fall back to public urls
      // (e.g. the payer was on Discord). Text-only if there's no image.
      const imgs: string[] = (Array.isArray(p.file_ids) && p.file_ids.length ? p.file_ids
        : Array.isArray(p.urls) ? p.urls : []).filter(Boolean);
      const shot = imgs.length ? `\n\nHere ${imgs.length > 1 ? 'are the screenshots' : 'is the screenshot'} of your payment.` : '';
      // total = the whole cash-out, remaining = still to be sent (0076/0102 payload).
      // Older outbox rows lack them → fall back to the previous wording.
      const head = p.total != null && p.remaining != null
        ? (Number(p.remaining) > 0
            ? `✅ *${m(p.amount, p.currency)} has been sent.* ${m(p.remaining, p.currency)}/${m(p.total, p.currency)} to be sent.`
            : `✅ *${m(p.amount, p.currency)} has been sent — your cash-out is complete.* 🎉`)
        : `✅ *${m(p.amount, p.currency)} — that part of your cash-out is done.*`;
      const text = head + shot;
      return imgs.length > 1 ? { photos: imgs, text } : imgs.length === 1 ? { photo: imgs[0], text } : { text };
    }
    case 'fill.reversed':
      return { text: `↩️ *A ${m(p.amount, p.currency)} payment on your cash-out was reversed* — it didn't clear, so it's back on your balance.` +
        (Number(p.remaining) > 0 ? ` ${m(p.remaining, p.currency)}/${m(p.total, p.currency)} still to be sent.` : '') };
    case 'fill.confirmed_pending_hold':
      return { text: `✅ Confirmed! Their money releases after a short hold.` };
    case 'fill.lock_expired':
      return { text: `⏱ *Time's up on your ${m(p.amount, p.currency)} deposit.*\n\nNo payment arrived in time, so it was cancelled. Start again with /deposit to try once more. If you already sent it, message us with /support.` };
    case 'deposit.discarded':
      return { text: `❌ *Your ${m(p.amount, p.currency)} payment couldn't be verified* and was discarded.\n\nIf you did send it, message us with /support. Otherwise you can start again with /deposit.` };
    case 'withdraw.queued':
      return {
        text: p.short
          ? `🎰 *${m(p.amount, p.currency)} in chips have been claimed* — that's what was on your table of the ${m(p.requested, p.currency)} you asked for.`
          : `🎰 *${m(p.amount, p.currency)} in chips have been claimed.*`,
      };
    case 'onboarding.resume':
      return {
        text: `✅ *Your Sportsbook account is ready!* Let's finish setting you up.`,
        keyboard: new InlineKeyboard().text('▶️ Continue setup', 'ob:resume'),
      };
    case 'withdraw.completed':
      return { text: `🎉 *Cash-out complete!* ${m(p.amount, p.currency)} — all done.` };
    case 'withdraw.topup_applied':
      return { text: `➕ *${m(p.added, p.currency)} added to your cash-out* — you now have *${m(p.to_pay ?? p.new_total, p.currency)}* still to be paid.\nYou kept your place in line.` };
    case 'withdraw.topup_none':
      return { text: `We couldn't add to your cash-out — there was nothing extra to take off your table right now. Nothing changed.` };
    case 'withdraw.cancelled':
      return { text: `Your cash-out was cancelled and everything's back where it was.` };
    case 'withdraw.cancel_undone':
      return { text: `↩️ *Your cash-out is back on.* ${m(p.amount, p.currency)} is back in the queue at its original place` +
        (Number(p.total) !== Number(p.amount) ? ` — ${m(p.total, p.currency)} waiting in total` : '') + '. You\'ll be paid as normal.' };
    case 'withdraw.cancel_confirmed':
      return { text: `✅ *Cancellation confirmed.* ${m(p.amount, p.currency)} has been put back on your table.` };
    case 'withdraw.paid': {
      const caption = `💸 *You've been paid ${m(p.amount, p.currency)}!*` + (p.payment_ref ? `\nReference: \`${p.payment_ref}\`` : '');
      // Up to two receipts (new `receipts` array), falling back to the single `receipt`.
      const imgs: string[] = (Array.isArray(p.receipts) && p.receipts.length ? p.receipts : (p.receipt ? [p.receipt] : [])).filter(Boolean);
      return imgs.length > 1 ? { photos: imgs, text: caption } : imgs.length === 1 ? { photo: imgs[0], text: caption } : { text: caption };
    }
    case 'withdraw.nothing_available':
      return { text: `We couldn't find anything on your table to cash-out right now. Nothing was taken.` };
    case 'value.added':
      return { text: `🎰 *${m(p.delta, p.currency)} added to your account!*` };
    case 'value.taken':
      return { text: `📤 *${m(-Number(p.delta), p.currency)} taken off your table.*` };
    case 'player.linked':
      return { text: `Your ${p.platform} account (${p.uid}) is confirmed.` };
    case 'player.status_changed':
      return { text: p.status === 'active' ? `✅ Your account is active again.` : `Your account is now *${p.status}*.` + (p.reason ? `\n\n${p.reason}` : '') };
    case 'dispute.resolved':
      return { text: `⚖️ *Your case is resolved.*\n\n` +
        (p.resolution === 'release_to_depositor' ? 'The payment checked out. It has been released.'
          : p.resolution === 'refund_to_payee' ? 'We couldn\'t confirm the payment, so your cash-out is back in the queue.'
          : 'We split it between both sides.') + `\n\n/pending for details.` };

    // ── Admin group ──
    case 'loader.work': {
      const load = Number(p.delta) > 0;
      const reload = p.reason === 'withdraw.cancel_reload';
      const topup = p.reason === 'withdraw.topup';
      // account, then [platform · club] together in the bracket — same as verify.
      const tag = p.platform ? ` [${md(p.platform)}${p.club ? ` · ${md(p.club)}` : ''}]` : '';
      const who = `${md(p.account ?? p.player_name)}${tag}`;
      return {
        text: reload
          ? `↩️ *Player cancelled a cash-out — re-load ${m(Math.abs(Number(p.delta)), p.currency)}*\n` +
            `Player: *${who}*\nID: \`${p.platform_uid}\`\n\nPut it back on their table, then mark done.`
          : topup
          ? `➕ *Adding to a cash-out — take ${m(Math.abs(Number(p.delta)), p.currency)} off*\n` +
            `Player: *${who}*\nID: \`${p.platform_uid}\`\n\nThey're adding to a cash-out already in the queue. Take it off, then mark done.`
          : `🎰 *${load ? 'ADD' : 'TAKE OFF'} ${m(Math.abs(Number(p.delta)), p.currency)}*\n` +
            `Player: *${who}*\nID: \`${p.platform_uid}\`\nReason: ${p.reason}`,
        keyboard: reload
          ? new InlineKeyboard().text('✋ Claim', `lo:claim:${n.ref_id}`).row().text('↩️ Back to queue (keep cash-out)', `lo:keep:${n.ref_id}`)
          : new InlineKeyboard().text('✋ Claim', `lo:claim:${n.ref_id}`),
      };
    }
    case 'fill.confirm_request_expired':
    case 'fill.needs_review':
      return {
        text: `⏰ *Needs a look*\n${m(p.amount, p.currency)} — ref \`${p.payment_ref}\`\n_${p.cause ?? 'awaiting review'}_`,
        keyboard: new InlineKeyboard()
          .text('✅ Verify', `fv:verify:${n.ref_id}`)
          .text('🗑 Discard', `fv:discard:${n.ref_id}`),
      };
    case 'fill.club_review':
      return {
        text: `🏦 *Money to verify* (${p.method})\n${m(p.amount, p.currency)} — ref \`${p.payment_ref}\`\nCheck it landed, then Verify — or Discard if it didn't.`,
        keyboard: new InlineKeyboard()
          .text('✅ Verify', `fv:verify:${n.ref_id}`)
          .text('🗑 Discard', `fv:discard:${n.ref_id}`),
      };
    case 'dispute.opened':
      return { text: `🚩 *Dispute*\n${m(p.amount, p.currency)} — ref \`${p.payment_ref}\`\n_${p.reason}_\n\nHandle it in the panel.` };
    case 'fill.reversed':
      return { text: `🔴 *Payment reversed after release*\n${m(p.amount, p.currency)}\n_${p.reason}_\n\nBooked as a loss; depositor paused.` };
    case 'player.registered':
      return { text: `👤 *New player* — ${p.name ?? (p.username ? '@'+p.username : p.telegram_id)}\nWaiting to add their account.` };
    case 'player.claim':
      return {
        text: `👤 *${md(p.name)}* wants to link ${p.platform}: \`${p.uid_claimed}\`` +
          (p.username ? `\nUsername: \`${p.username}\`` : '') + `\n\n` +
          `Check the ID against the roster, then approve.`,
        keyboard: p.pp_id
          ? new InlineKeyboard().text('✅ Approve', `pl:approve:${p.pp_id}`)
          : undefined,
      };
    case 'player.needs_club':
      return { text: `📍 *${md(p.name)}* (${p.platform} ${p.uid}) is approved but not assigned to a club yet.` };
    case 'payment.detected': {
      // A clean source label. Stripe carries the exact method it detected
      // (Apple Pay / Cash App Pay / Link / Card …) in `method`.
      const src = p.source === 'paypal' ? 'PayPal'
        : p.source === 'cashapp' ? 'Cash App'
        : p.source === 'venmo' ? 'Venmo'
        : p.source === 'zelle' ? 'Zelle'
        : (p.method || (p.source === 'stripe' ? 'Card' : 'crypto'));
      const who = md(p.name) || 'someone';
      const amt = m(p.amount, p.currency);
      if (p.kind === 'request' || p.request) {
        return { text: `📨 *${who}* requested *${amt}* via *${src}*` };
      }
      if (p.kind === 'cancel') {
        return { text: `🚫 *${who}* canceled their *${amt}* *${src}* request` };
      }
      if (p.kind === 'sent') {
        return { text: `📤 You sent *${amt}* to *${who}* via *${src}*` };
      }
      const approx = p.approx ? '≈ ' : '';
      return { text: `💸 Payment of ${approx}*${amt}* sent by *${who}* via *${src}*` };
    }
    case 'stripe.claim':
      // Same shape as a P2P/club receipt: Verify or Discard. The amount is already
      // on file (the player's, or the webhook's), so Verify is one tap.
      return {
        photo: p.file_id || p.url,
        text: `🍎 *Card / Apple Pay receipt — from ${p.name ?? 'a player'}*\n\n` +
          (p.amount ? `Amount: *${m(p.amount, p.currency)}*\n` : '') +
          `Check it landed, then Verify — or Discard if it didn't.`,
        keyboard: new InlineKeyboard()
          .text(p.amount ? `✅ Verify & Credit ${m(p.amount, p.currency)}` : '✅ Verify', `st:ok:${p.claim_id}`)
          .text('🗑 Discard', `st:discard:${p.claim_id}`),
      };
    case 'withdraw.retracted':
      return {
        text: `↩️ *Cash-out cancelled by ${p.name ?? 'a player'}*\n\n` +
          `*${m(p.amount, p.currency)}* had already come off their table — *re-load it* to reimburse them.`,
      };
    case 'withdraw.reduced':
      return {
        text: `➖ *Cash-out lowered by ${p.name ?? 'a player'}*\n\n` +
          `They took *${m(p.amount, p.currency)}* back (now ${m(p.new_total, p.currency)}). ` +
          `*Re-load ${m(p.amount, p.currency)}* to their table.`,
      };
    case 'withdraw.reduced_player':
      return { text: `➖ *${m(p.back, p.currency)}* is coming back to your table. Your cash-out is now *${m(p.new_total, p.currency)}*.` };
    case 'withdraw.adjusted': {
      const up = Number(p.delta) > 0;
      return {
        text: `✏️ *Cash-out adjusted for ${p.name ?? 'a player'}*\n\n` +
          `${up ? 'Added' : 'Removed'} *${m(Math.abs(Number(p.delta)), p.currency)}* ${up ? 'to' : 'from'} their cash-out ` +
          `(now ${m(p.new_total, p.currency)}).${p.reason ? `\n_Reason: ${p.reason}_` : ''}`,
      };
    }
    case 'withdraw.adjusted_player': {
      const up = Number(p.delta) > 0;
      return {
        text: up
          ? `➕ *${m(Number(p.delta), p.currency)}* was added to your cash-out — it's now *${m(p.new_total, p.currency)}*.${p.reason ? `\n_${p.reason}_` : ''}`
          : `➖ *${m(-Number(p.delta), p.currency)}* was taken off your cash-out — it's now *${m(p.new_total, p.currency)}*.${p.reason ? `\n_${p.reason}_` : ''}`,
      };
    }
    case 'sportsbook.create':
      return {
        text: `🆕 *Create a Sportsbook account*\n\nFor: *${md(p.name)}*\n` +
          `Username: \`${p.username}\`\nPassword: \`${p.password}\`\n\n` +
          `Create it on APT Sports with these exact details, then tap below — the player is told automatically.`,
        keyboard: new InlineKeyboard().text('✅ Account created', `sb:made:${p.player_id}`),
      };
    case 'withdraw.needs_payout': {
      // Who to pay, on the platform they play — same account/club the loader card
      // shows, so an admin can tie the payout to the right player at a glance.
      const acct = p.account ? `Account: *${md(p.account)}*${p.platform ? ` [${md(p.platform)}]` : ''}\n` : '';
      const club = p.club ? `Club: ${md(p.club)}\n` : '';
      // How the admin settles it — set per method in the panel (company-settled
      // only). Unset → the old name-based default (PayPal = request, else admin-pays).
      const requestFlow = p.payout_mode ? p.payout_mode === 'request'
        : String(p.method).toLowerCase().includes('paypal');
      return requestFlow
        ? {
            text: `💸 *${p.method} cash-out — approve a request*\n\nFrom: *${md(p.name)}*\n${acct}${club}Amount: *${m(p.amount, p.currency)}*\n\n` +
              `They'll send a ${p.method} money request to your account for this amount. Approve & pay it, then tap below.`,
            keyboard: new InlineKeyboard().text('✅ I paid it', `wd:pay:${p.withdraw_id}`),
          }
        : {
            text: (p.small
              ? `🔹 *Small cash-out — pay it directly.*\nUnder the ${m(p.min, p.currency)} minimum, so no depositor will match it.\n\n`
              : '') +
              `💸 *Cash-out to pay* (${p.method})\n\n${p.name ? 'To: *' + md(p.name) + '*\n' : ''}${acct}${club}` +
              `Amount: *${m(p.amount, p.currency)}*\nSend to: \`${p.handle}\` _(tap to copy)_\n\n` +
              `Pay it, then tap below and send the transaction ID.`,
            keyboard: new InlineKeyboard().text('✅ I paid it', `wd:pay:${p.withdraw_id}`),
          };
    }
    case 'loader.delivery_failed':
      return { text: `⚠️ *Couldn't add value* to ${md(p.player_name)} (\`${p.platform_uid}\`)\n${m(p.delta, p.currency)}\n_${md(p.reason)}_\n\nNeeds a human.` };
    case 'crypto.detection_down':
      return { text: `🚨 *Crypto auto-detection is OFF* for: ${(Array.isArray(p.methods) ? p.methods : []).join(', ') || 'some coins'}.\n\n` +
        `The chain API key (\`ETHERSCAN_API_KEY\`) isn't set, so incoming USDC / USDT / ETH won't be picked up automatically. ` +
        `Set it in the panel's Vercel env to switch detection back on. Until then, verify those deposits by hand.` };
    case 'loader.failed_player':
      return {
        text: Number(p.delta) > 0
          ? `⚠️ *We couldn't put ${m(Math.abs(Number(p.delta)), p.currency)} back on your table.*\n_${p.reason}_\n\nYour money is safe in your balance — an admin is sorting it out.`
          : `⚠️ *We couldn't complete your cash-out.*\n_${p.reason}_\n\nNothing was taken off your table. Please try again or message us.`,
      };
    default:
      return null;
  }
}
