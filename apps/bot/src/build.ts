export { renderNotification, sendRendered, editCardFor, sendAnnouncement, announcementHtml } from './notifier.js';
export type { AnnouncementPayload } from './notifier.js';
import { Bot, session, GrammyError, HttpError } from 'grammy';
import { db, closeDb, platformTotals, formatMinor } from '@union/core';
import { type Ctx, type SessionData, initialSession } from './session.js';
import { currentPlayer } from './player.js';
import { dmOnly, playerOnly, isAdminGroup, isStaffChat } from './guards.js';
import { Notifier } from './notifier.js';
import { start, me } from './commands/start.js';
import {
  advance, obName, obSbUser, obSbPass, obSbUsername, obClubggId, obClubggUser, obWdHandle, obWdName,
  obTogglePlatform, obPlatformsDone, obSbHasAccount, obToggleDepMethod, obDepView, obDepMethodsDone,
  obToggleWdMethod, obWdView, obWdMethodsDone, obResume, updateMethods, updatePayout, addPlatform,
  obToggleClub, obClubsDone, editClubs, clubsPickPlatform, clubsEditToggle, clubsEditDone,
} from './commands/onboarding.js';
import { sbCreated } from './admin-actions.js';
import {
  addStart, addPickPlatform, addPickClub, addPickCrypto, addMethodBack, addAmount, addPickMethod,
  addReceipt, addDone, stripeReceipt, cancelDeposit, peerpayBackup, depositSkip, handleStaffReply,
  staffProvided, staffWaitReceipt,
} from './commands/add.js';
import { earlyCommand, lockWithdrawCommand, withdrawLockGate } from './commands/early.js';
import { pauseWithdraw, resumeWithdraw, adjustCommand, adjustPayReply, reversePayment, reversePaymentPick } from './commands/adjust.js';
import {
  cashoutStart, cashoutPickPlatform, cashoutPickClub, cashoutAmount, cashoutPickMethod,
  cashoutSavedHandle, cashoutSavedMethod, cashoutHandle, cashoutRetract, cashoutCancel,
  cashoutCancelPick, cashoutCancelFull, cashoutCancelPartPrompt, cashoutCancelAmount,
  cashoutReducePrompt, cashoutReduceConfirm,
  addToWithdrawStart, addToWithdrawPick, addToWithdrawAmount,
} from './commands/cashout.js';
import {
  withdraw2Start, withdraw2PickPlatform, withdraw2PickA, withdraw2PickB, withdraw2Amount,
} from './commands/withdraw2.js';
import { disputeReason } from './commands/confirm.js';
import { withdrawalHistory, depositHistory } from './commands/payments.js';
import { supportStart, relayInquiryToAdmins, maybeRelayAdminReply } from './commands/support.js';
import { setAdmin, approvePlayer } from './admin-mgmt.js';
import {
  loaderClaim, loaderDone, loaderShort, loaderFail, loaderKeep, loaderFailConfirm, fillVerify, fillDiscard, withdrawPayPrompt, withdrawPayConfirm,
  stripeCreditPrompt, stripeCreditConfirm, stripeCreditOk, stripeDiscard,
  p2pStatus, p2pWait, p2pOn, p2pSetPrompt, p2pSetConfirm,
} from './admin-actions.js';
import { pgSessionStorage } from './session-store.js';

/**
 * The command menu Telegram shows (the list that pops up when you type "/").
 * Single source of truth for BOTH runtimes — polling (index.ts) and the Vercel
 * webhook (via syncCommands on cold start) — so a renamed command can never go
 * stale in one place.
 */
export const PLAYER_COMMANDS = [
  { command: 'start', description: 'Set up your account' },
  { command: 'deposit', description: 'Add money' },
  { command: 'canceldeposit', description: 'Cancel your latest unpaid deposit' },
  { command: 'withdraw', description: 'Cash-out' },
  { command: 'cancelwithdraw', description: 'Cancel a cash-out that has not been paid' },
  { command: 'addtowithdraw', description: 'Add more to a cash-out already in the queue' },
  { command: 'withdraw2', description: 'Cash-out split across two methods (e.g. Venmo + Zelle)' },
  { command: 'pending', description: 'Your pending cash-outs' },
  { command: 'withdrawalhistory', description: 'Cash-outs paid to you & receipts' },
  { command: 'deposithistory', description: 'Deposits you made & receipts' },
  { command: 'editplatform', description: 'Add or remove ClubGG / Sportsbook' },
  { command: 'editclubs', description: 'Change which clubs you play in' },
  { command: 'editdeposit', description: 'Change how you deposit (payment methods)' },
  { command: 'editwithdraw', description: 'Change how you get paid' },
  { command: 'support', description: 'Message our team' },
  { command: 'guide', description: 'What each command does' },
  { command: 'stop', description: "Stop whatever you're in the middle of" },
];
export const GROUP_COMMANDS = [
  ...PLAYER_COMMANDS,
  { command: 'pausewithdraw', description: 'Pause this player\'s cash-out (admins)' },
  { command: 'lockwithdraw', description: 'Lock this player\'s cash-outs — e.g. owes early rb/lb (admins)' },
  { command: 'unlockwithdraw', description: 'Unlock this player\'s cash-outs (admins)' },
  { command: 'resumewithdraw', description: 'Resume this player\'s cash-out (admins)' },
  { command: 'adjust', description: '+amount grows a cash-out; -amount records a payment (admins)' },
  { command: 'reversepayment', description: 'Undo a sent payment that turned out fake (admins)' },
  { command: 'earlyrb', description: 'Show early rakeback, or add an amount (admins)' },
  { command: 'addearlyrb', description: 'Add to early rakeback — poker (admins)' },
  { command: 'subtractearlyrb', description: 'Subtract from early rakeback (admins)' },
  { command: 'setearlyrb', description: 'Set early rakeback to an amount (admins)' },
  { command: 'resetearlyrb', description: 'Reset early rakeback to 0 (admins)' },
  { command: 'earlylb', description: 'Show early lossback, or add an amount (admins)' },
  { command: 'addearlylb', description: 'Add to early lossback — sports (admins)' },
  { command: 'subtractearlylb', description: 'Subtract from early lossback (admins)' },
  { command: 'setearlylb', description: 'Set early lossback to an amount (admins)' },
  { command: 'resetearlylb', description: 'Reset early lossback to 0 (admins)' },
  { command: 'setadmingroup', description: 'Make this the admin group (admins only)' },
  { command: 'paymentchannel', description: 'Make this the payments feed (admins only)' },
  { command: 'escalations', description: 'Make this the overdue/small/manual work feed (admins)' },
  { command: 'cryptochannel', description: 'Make this the crypto cash-outs chat (admins only)' },
  { command: 'setadmin', description: 'Add an admin (owner only)' },
  { command: 'p2p', description: 'Venmo/Zelle backstop handle (admins)' },
  { command: 'totals', description: 'Deposited & cashed-out totals per platform (admins)' },
];

/** Push the menus to Telegram for every scope. Safe to call repeatedly. */
export async function syncCommands(bot: Bot<Ctx>): Promise<void> {
  await bot.api.setMyCommands(PLAYER_COMMANDS, { scope: { type: 'default' } });
  await bot.api.setMyCommands(GROUP_COMMANDS, { scope: { type: 'all_group_chats' } });
  await bot.api.setMyCommands(PLAYER_COMMANDS, { scope: { type: 'all_private_chats' } });
}

/**
 * buildBot — constructs the fully-wired bot WITHOUT starting it.
 *
 * Split out so the same handlers drive two runtimes: long polling locally
 * (index.ts) and a Vercel webhook in production (apps/panel/src/lib/bot.ts).
 * Neither the notifier loop nor the sweep interval live here — on Vercel those
 * are cron endpoints, and locally index.ts starts them.
 */
export function buildBot(token: string): Bot<Ctx> {
  const bot = new Bot<Ctx>(token);

  // SAFETY NET — Markdown can never break a message, anywhere. If Telegram rejects
  // any API call for a parse error (a name/handle with a stray _ * ` [ that slipped
  // past sanitising), transparently resend it as PLAIN TEXT instead of failing. A
  // card might briefly show a raw asterisk, but it ALWAYS sends/edits — no silent
  // failure, no stuck card. Applies to every send + edit from this bot AND the
  // panel's drain (both use buildBot).
  bot.api.config.use(async (prev, method, payload, signal) => {
    try {
      return await prev(method, payload, signal);
    } catch (err) {
      const desc = String((err as { description?: string })?.description ?? (err as Error)?.message ?? '');
      const p = payload as Record<string, unknown>;
      if (/can'?t parse entities|can'?t find end/i.test(desc) && p && p.parse_mode) {
        const { parse_mode: _pm, entities: _e, caption_entities: _ce, ...rest } = p;
        void _pm; void _e; void _ce;
        return await prev(method, rest as typeof payload, signal);
      }
      throw err;
    }
  });

  // Key sessions by USER, not chat: money commands are DM-only, but a per-user key
  // means a stray group message can never corrupt an in-flight flow.
  //
  // Storage is Postgres (Neon), NOT the in-memory default — otherwise a serverless
  // webhook forgets the conversation between /start and the next message, because
  // each invocation is a fresh function instance.
  bot.use(session<SessionData, Ctx>({
    initial: initialSession,
    getSessionKey: (ctx) => ctx.from?.id.toString(),
    storage: pgSessionStorage<SessionData>(),
  }));

  // Remember WHICH chat each player talks to us in, so async notifications
  // (approval, "you're all set", payment updates) come back to THAT chat — the
  // group they used — not their private DM. Skips the admin group. Best-effort,
  // and only writes when the chat actually changed, so it's a cheap no-op most
  // updates.
  bot.use(async (ctx, next) => {
    const tg = ctx.from?.id;
    const chatId = ctx.chat?.id;
    if (tg && chatId && ctx.chat?.type !== 'channel' && !(await isStaffChat(ctx))) {
      try {
        await db()`update players set chat_id = ${chatId}
                    where telegram_id = ${tg} and coalesce(chat_id, 0) <> ${chatId}`;
      } catch { /* best-effort; never block an update on this */ }
    }
    await next();
  });

  // ─── Commands ────────────────────────────────────────────────────────────────
  // /start runs the registration flow IN PLACE — in a DM or the member's own
  // group — never bouncing them to a separate chat. Only the admin group is
  // excluded (it is for admin work, not player onboarding).
  bot.command('start', async (ctx) => {
    if (await isAdminGroup(ctx)) return;
    await start(ctx);
  });
  // /stop is the generic "get me out of whatever I'm doing". /cancel stays as a
  // silent alias so anyone's old muscle-memory still works.
  bot.command(['stop', 'cancel'], async (ctx) => {
    ctx.session.step = { name: 'idle' };
    await ctx.reply('Okay, stopped. 👍');
  });
  bot.command(['done', 'skip'], async (ctx) => {
    if (ctx.session.step.name === 'add:receipt') return void (await addDone(ctx, ctx.session.step.fillId));
    await ctx.reply('Nothing to finish right now.');
  });
  bot.command('guide', (ctx) =>
    ctx.reply(
      `📖 *What each command does*\n\n` +
        `💵 */deposit* — add money to your account. Pick where it goes, how you're paying, and the amount.\n` +
        `✖️ */canceldeposit* — cancel your most recent deposit if you haven't paid yet.\n` +
        `💸 */withdraw* — cash-out. We take it off your table and pay you the way you've set up.\n` +
        `✖️ */cancelwithdraw* — cancel a cash-out that hasn't been paid yet.\n` +
        `➕ */addtowithdraw* — add more to a cash-out already in the queue, keeping your place in line.\n` +
        `🔀 */withdraw2* — cash-out split across two methods (e.g. Venmo + Zelle); whoever pays first fills it, up to the total.\n` +
        `⏳ */pending* — see deposits and cash-outs still in progress, and cancel a cash-out if you need to.\n` +
        `📄 */withdrawalhistory* — the cash-outs paid to you, with every receipt.\n` +
        `📥 */deposithistory* — the deposits you've made, with every receipt.\n\n` +
        `*Change your setup anytime:*\n` +
        `➕ */editplatform* — add or remove ClubGG / Sportsbook.\n` +
        `🏆 */editclubs* — change which clubs you play in.\n` +
        `💳 */editdeposit* — change which payment methods you deposit with.\n` +
        `🏦 */editwithdraw* — change which payment methods you cash-out with.\n\n` +
        `💬 */support* — message our team directly.\n` +
        `🛑 */stop* — stop whatever you're in the middle of.`,
      { parse_mode: 'Markdown' },
    ),
  );

  bot.command('deposit', dmOnly(addStart));
  // Admin cash-out controls, run in the chat the player talks to us in (the bot
  // finds the player by that chat). NOT dmOnly — admins act where the issue is.
  bot.command('lockwithdraw', (ctx) => lockWithdrawCommand(ctx, true));
  bot.command('unlockwithdraw', (ctx) => lockWithdrawCommand(ctx, false));
  bot.command('pausewithdraw', pauseWithdraw);
  bot.command('resumewithdraw', resumeWithdraw);
  // /adjust +50  → grow the cash-out;  /adjust -50 (with a screenshot) → record a
  // payment made. A photo-caption `/adjust -50` is handled in the photo handler.
  bot.command('adjust', (ctx) => adjustCommand(ctx, typeof ctx.match === 'string' ? ctx.match : ''));
  bot.command('reversepayment', reversePayment);
  // Early rakeback (poker) / lossback (sports) log — staff, in the player's chat.
  for (const [sfx, kind] of [['rb', 'rakeback'], ['lb', 'lossback']] as const) {
    bot.command(`early${sfx}`, (ctx) => earlyCommand(ctx, kind, 'show'));
    for (const act of ['add', 'subtract', 'set', 'reset'] as const) {
      bot.command(`${act}early${sfx}`, (ctx) => earlyCommand(ctx, kind, act));
    }
  }
  bot.callbackQuery(/^rvp:(.+)$/, (ctx) => reversePaymentPick(ctx, ctx.match![1]!));
  bot.command('canceldeposit', dmOnly(cancelDeposit));
  bot.command(['withdraw', 'cashout'], dmOnly(withdrawLockGate(cashoutStart)));
  bot.command(['cancelwithdraw', 'cancelcashout'], dmOnly(cashoutCancel));
  bot.command(['addtowithdraw', 'addtocashout'], dmOnly(addToWithdrawStart));
  bot.command(['withdraw2', 'cashout2'], dmOnly(withdrawLockGate(withdraw2Start)));
  bot.command(['pending', 'me'], dmOnly(me));
  bot.command(['withdrawalhistory', 'payments', 'history', 'receipts'], dmOnly(withdrawalHistory));
  bot.command(['deposithistory', 'deposits'], dmOnly(depositHistory));
  bot.command(['support', 'help_me', 'contact'], dmOnly(supportStart));

  // Update your setup later.
  bot.command(['editdeposit', 'methods', 'depositmethods'], dmOnly(updateMethods));
  bot.command(['editwithdraw', 'payout', 'cashoutmethod'], dmOnly(updatePayout));
  bot.command(['editplatform', 'addplatform'], dmOnly(addPlatform));
  bot.command(['editclubs', 'clubs'], dmOnly(editClubs));

  // The admin group adopts the chat it is added to (never creates one). Only an
  // enabled admin's telegram_id can set it — the DB function is the whole check.
  bot.command('setadmingroup', async (ctx) => {
    if (ctx.chat?.type === 'private') {
      await ctx.reply('Run this inside your admin group, not here.');
      return;
    }
    const [row] = await db()<{ admin_group_claim: boolean }[]>`
      select admin_group_claim(${ctx.chat.id}::bigint, ${ctx.from!.id}::bigint)`;
    await ctx.reply(row?.admin_group_claim
      ? '✅ This group is now the admin group. All notifications and jobs will come here.'
      : '⛔ Only an admin can do that. (Your Telegram account must be linked as an admin first.)');
  });

  // The money-in feed gets its own channel. Run /paymentchannel inside the group
  // you want the "payment received" alerts to go to. /adminchannel is an alias
  // for /setadmingroup for symmetry.
  bot.command(['paymentchannel', 'setpaymentchannel'], async (ctx) => {
    if (ctx.chat?.type === 'private') return void (await ctx.reply('Run this inside the group you want the payments feed in.'));
    const [row] = await db()<{ payment_channel_claim: boolean }[]>`
      select payment_channel_claim(${ctx.chat.id}::bigint, ${ctx.from!.id}::bigint)`;
    await ctx.reply(row?.payment_channel_claim
      ? '✅ This channel is now the *payments feed* — every detected payment lands here.'
      : '⛔ Only an admin can do that.', { parse_mode: 'Markdown' });
  });
  bot.command('adminchannel', async (ctx) => {
    if (ctx.chat?.type === 'private') return void (await ctx.reply('Run this inside your admin group.'));
    const [row] = await db()<{ admin_group_claim: boolean }[]>`
      select admin_group_claim(${ctx.chat.id}::bigint, ${ctx.from!.id}::bigint)`;
    await ctx.reply(row?.admin_group_claim
      ? '✅ This group is now the admin group (adjustments, verifications, and everything except the payments feed).'
      : '⛔ Only an admin can do that.', { parse_mode: 'Markdown' });
  });

  // The staff-attention feed: overdue tasks, small cash-outs and manual cash-outs
  // get surfaced here (re-pinged daily until done) so nothing slips. Heads-up only —
  // you still action items on their real cards in the admin group.
  bot.command(['escalations', 'escalationchannel', 'staffchannel'], async (ctx) => {
    if (ctx.chat?.type === 'private') return void (await ctx.reply('Run this inside the group you want overdue / small / manual work sent to.'));
    const [row] = await db()<{ escalation_channel_claim: boolean }[]>`
      select escalation_channel_claim(${ctx.chat.id}::bigint, ${ctx.from!.id}::bigint)`;
    await ctx.reply(row?.escalation_channel_claim
      ? '✅ This channel is now the *staff attention* feed — overdue tasks, small cash-outs and manual cash-outs land here, re-pinged daily until they\'re done.'
      : '⛔ Only an admin can do that.', { parse_mode: 'Markdown' });
  });

  // Crypto cash-outs get their own chat (0127): the "💸 Cash-out to pay … ✅ I paid
  // it" card for a BTC/ETH/LTC/SOL/XRP/USDT/USDC cash-out lands here instead of the
  // admin group — easier to work from a phone. Paying + the receipt reply work here.
  bot.command(['cryptochannel', 'cryptocashouts', 'cryptopayouts'], async (ctx) => {
    if (ctx.chat?.type === 'private') return void (await ctx.reply('Run this inside the group you want crypto cash-outs sent to.'));
    const [row] = await db()<{ crypto_cashout_channel_claim: boolean }[]>`
      select crypto_cashout_channel_claim(${ctx.chat.id}::bigint, ${ctx.from!.id}::bigint)`;
    await ctx.reply(row?.crypto_cashout_channel_claim
      ? '✅ This chat is now the *crypto cash-outs* chat — every crypto cash-out to pay lands here (tap *I paid it*, then reply with the screenshot or transaction ID).'
      : '⛔ Only an admin can do that.', { parse_mode: 'Markdown' });
  });

  // Money in / out per platform. Admin-group only — it's the club's books.
  bot.command('totals', async (ctx) => {
    if (!(await isAdminGroup(ctx))) {
      await ctx.reply('Run this inside your admin group.');
      return;
    }
    const rows = await platformTotals();
    if (rows.length === 0) return void (await ctx.reply('No platforms set up yet.'));
    let din = 0, dout = 0;
    const lines = rows.map((t) => {
      din += Number(t.deposited); dout += Number(t.withdrawn);
      const net = Number(t.deposited) - Number(t.withdrawn);
      return `*${t.name}*\n  ⬇︎ Deposited in: ${formatMinor(Number(t.deposited))}\n  ⬆︎ Cashed out: ${formatMinor(Number(t.withdrawn))}\n  ⚖︎ Net: ${formatMinor(net)}`;
    });
    await ctx.reply(
      `📊 *Totals by platform* (all-time)\n\n${lines.join('\n\n')}\n\n————\n*All platforms* — in ${formatMinor(din)} · out ${formatMinor(dout)} · net ${formatMinor(din - dout)}`,
      { parse_mode: 'Markdown' },
    );
  });

  // Owner adds admins by tagging them. Works in the group or a DM.
  bot.command('setadmin', setAdmin);

  // Admins manage the Venmo/Zelle backstop handle (or switch to wait mode).
  bot.command('p2p', p2pStatus);

  // ─── Only admins may add the bot to a group ──────────────────────────────────
  // When the bot is added somewhere, check who added it. If they are not an
  // enabled admin, leave immediately — the bot works only in player DMs and the
  // one admin group an admin explicitly sets.
  bot.on('my_chat_member', async (ctx) => {
    const status = ctx.myChatMember.new_chat_member.status;
    const chat = ctx.chat;
    if (chat.type === 'private') return;
    if (status !== 'member' && status !== 'administrator') return;   // only care about being added

    const addedBy = ctx.from?.id;
    const [adm] = await db()<{ id: string }[]>`
      select id from admins where telegram_id = ${addedBy ?? 0}::bigint and not disabled`;

    if (!adm) {
      try {
        await ctx.api.sendMessage(chat.id, 'This bot is for authorised admins only. Leaving.');
        await ctx.api.leaveChat(chat.id);
      } catch { /* already gone */ }
      return;
    }
    await ctx.reply('👋 Added. Please do /start to set up your account.');
  });
  
  // ─── Callbacks ───────────────────────────────────────────────────────────────
  // Onboarding
  bot.callbackQuery(/^ob:pf:(.+)$/, (ctx) => obTogglePlatform(ctx, ctx.match![1]!));
  bot.callbackQuery('ob:pfdone', (ctx) => obPlatformsDone(ctx));
  bot.callbackQuery(/^ob:club:(.+)$/, (ctx) => obToggleClub(ctx, ctx.match![1]!));
  bot.callbackQuery('ob:clubsdone', (ctx) => obClubsDone(ctx));
  bot.callbackQuery(/^clubs:pf:(.+)$/, (ctx) => clubsPickPlatform(ctx, ctx.match![1]!));
  bot.callbackQuery(/^clubs:c:(.+)$/, (ctx) => clubsEditToggle(ctx, ctx.match![1]!));
  bot.callbackQuery('clubs:done', (ctx) => clubsEditDone(ctx));
  bot.callbackQuery('ob:sb:yes', (ctx) => obSbHasAccount(ctx, true));
  bot.callbackQuery('ob:sb:no', (ctx) => obSbHasAccount(ctx, false));
  bot.callbackQuery('ob:dmcrypto', (ctx) => obDepView(ctx, 'crypto'));
  bot.callbackQuery('ob:dmback', (ctx) => obDepView(ctx, 'main'));
  bot.callbackQuery(/^ob:dm:(.+)$/, (ctx) => obToggleDepMethod(ctx, ctx.match![1]!));
  bot.callbackQuery('ob:dmdone', (ctx) => obDepMethodsDone(ctx));
  bot.callbackQuery('ob:wmcrypto', (ctx) => obWdView(ctx, 'crypto'));
  bot.callbackQuery('ob:wmback', (ctx) => obWdView(ctx, 'main'));
  bot.callbackQuery('ob:wmdone', (ctx) => obWdMethodsDone(ctx));
  bot.callbackQuery(/^ob:wm:(.+)$/, (ctx) => obToggleWdMethod(ctx, ctx.match![1]!));
  bot.callbackQuery('ob:resume', (ctx) => obResume(ctx));
  
  // Add money
  bot.callbackQuery(/^add:pf:(.+)$/, (ctx) => addPickPlatform(ctx, ctx.match![1]!, false));
  bot.callbackQuery(/^add:pfsave:(.+)$/, (ctx) => addPickPlatform(ctx, ctx.match![1]!, true));
  bot.callbackQuery(/^add:pfremember:/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Okay, I'll ask each time." });
    const p = await currentPlayer(ctx);
    if (p) await db()`select prefs_set_platform(${p.id}::uuid, null)`;
  });
  bot.callbackQuery(/^add:club:(.+)$/, async (ctx) => {
    const s = ctx.session.step;
    if (s.name !== 'add:club') return void (await ctx.answerCallbackQuery({ text: 'That expired — /deposit again.' }));
    await addPickClub(ctx, s.platformId, ctx.match![1]!);
  });
  bot.callbackQuery('add:crypto', (ctx) => addPickCrypto(ctx));
  bot.callbackQuery('add:mback', (ctx) => addMethodBack(ctx));
  bot.callbackQuery(/^pp:backup:(.+)$/, (ctx) => peerpayBackup(ctx, ctx.match![1]!));
  bot.callbackQuery(/^dep:skip:(.+)$/, (ctx) => depositSkip(ctx, ctx.match![1]!));
  bot.callbackQuery(/^add:m:(.+)$/, async (ctx) => {
    const s = ctx.session.step;
    if (s.name !== 'add:method') return void (await ctx.answerCallbackQuery({ text: 'That expired — /add again.' }));
    await addPickMethod(ctx, s.platformId, ctx.match![1]!, false);
  });
  bot.callbackQuery(/^add:msave:(.+)$/, async (ctx) => {
    const s = ctx.session.step;
    if (s.name !== 'add:method') return void (await ctx.answerCallbackQuery({ text: 'That expired — /add again.' }));
    await addPickMethod(ctx, s.platformId, ctx.match![1]!, true);
  });
  bot.callbackQuery(/^add:mremember:/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Okay, I'll ask each time." });
    const p = await currentPlayer(ctx);
    if (p) await db()`select prefs_set_method(${p.id}::uuid, null)`;
  });
  
  // Cash-out
  bot.callbackQuery(/^out:pf:(.+)$/, (ctx) => cashoutPickPlatform(ctx, ctx.match![1]!, false));
  bot.callbackQuery(/^out:pfsave:(.+)$/, (ctx) => cashoutPickPlatform(ctx, ctx.match![1]!, true));
  bot.callbackQuery(/^out:pfremember:/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Okay, I'll ask each time." });
    const p = await currentPlayer(ctx);
    if (p) await db()`select prefs_set_platform(${p.id}::uuid, null)`;
  });
  bot.callbackQuery(/^out:club:(.+)$/, async (ctx) => {
    const s = ctx.session.step;
    if (s.name !== 'out:club') return void (await ctx.answerCallbackQuery({ text: 'That expired — /withdraw again.' }));
    await cashoutPickClub(ctx, s.platformId, ctx.match![1]!);
  });
  bot.callbackQuery(/^out:m:(.+)$/, async (ctx) => {
    const s = ctx.session.step;
    if (s.name !== 'out:method') return void (await ctx.answerCallbackQuery({ text: 'That expired — /withdraw again.' }));
    await cashoutPickMethod(ctx, s.platformId, s.amount, ctx.match![1]!, false);
  });
  bot.callbackQuery(/^out:msave:(.+)$/, async (ctx) => {
    const s = ctx.session.step;
    if (s.name !== 'out:method') return void (await ctx.answerCallbackQuery({ text: 'That expired — /withdraw again.' }));
    await cashoutPickMethod(ctx, s.platformId, s.amount, ctx.match![1]!, true);
  });
  bot.callbackQuery(/^out:mremember:/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Okay, I'll ask each time." });
    const p = await currentPlayer(ctx);
    if (p) await db()`select prefs_set_method(${p.id}::uuid, null)`;
  });
  bot.callbackQuery(/^out:sm:(.+)$/, async (ctx) => {
    const s = ctx.session.step;
    if (s.name !== 'out:method') return void (await ctx.answerCallbackQuery({ text: 'That expired — /withdraw again.' }));
    await cashoutSavedMethod(ctx, ctx.match![1]!, s.platformId, s.amount);
  });
  bot.callbackQuery(/^wd:retract:(.+)$/, (ctx) => cashoutRetract(ctx, ctx.match![1]!));
  bot.callbackQuery(/^wc:pick:(.+)$/, (ctx) => cashoutCancelPick(ctx, ctx.match![1]!));
  bot.callbackQuery(/^wc:full:(.+)$/, (ctx) => cashoutCancelFull(ctx, ctx.match![1]!));
  bot.callbackQuery(/^wc:part:(.+)$/, (ctx) => cashoutCancelPartPrompt(ctx, ctx.match![1]!));
  bot.callbackQuery(/^wd:reduce:(.+)$/, (ctx) => cashoutReducePrompt(ctx, ctx.match![1]!));
  bot.callbackQuery(/^wt:pick:(.+)$/, (ctx) => addToWithdrawPick(ctx, ctx.match![1]!));
  bot.callbackQuery(/^w2:pf:(.+)$/, (ctx) => withdraw2PickPlatform(ctx, ctx.match![1]!));
  bot.callbackQuery(/^w2:a:(.+)$/, (ctx) => withdraw2PickA(ctx, ctx.match![1]!));
  bot.callbackQuery(/^w2:b:(.+)$/, (ctx) => withdraw2PickB(ctx, ctx.match![1]!));
  bot.callbackQuery(/^out:h:(.+)$/, async (ctx) => {
    const s = ctx.session.step;
    if (s.name !== 'out:handle') return void (await ctx.answerCallbackQuery({ text: 'That expired — /withdraw again.' }));
    await cashoutSavedHandle(ctx, ctx.match![1]!, s.platformId, s.amount, s.methodId);
  });
  
  
  // Admin group actions (auth checked inside each handler by telegram_id)
  bot.callbackQuery(/^lo:claim:(.+)$/, (ctx) => loaderClaim(ctx, ctx.match![1]!));
  bot.callbackQuery(/^lo:done:([^:]+):(-?\d+)$/, (ctx) => loaderDone(ctx, ctx.match![1]!, Number(ctx.match![2])));
  bot.callbackQuery(/^lo:short:(.+)$/, (ctx) => loaderShort(ctx, ctx.match![1]!));
  bot.callbackQuery(/^lo:fail:(.+)$/, (ctx) => loaderFail(ctx, ctx.match![1]!));
  bot.callbackQuery(/^lo:keep:(.+)$/, (ctx) => loaderKeep(ctx, ctx.match![1]!));
  bot.callbackQuery(/^fl:verify:(.+)$/, (ctx) => fillVerify(ctx, ctx.match![1]!));
  bot.callbackQuery(/^fv:verify:(.+)$/, (ctx) => fillVerify(ctx, ctx.match![1]!));
  bot.callbackQuery(/^fv:discard:(.+)$/, (ctx) => fillDiscard(ctx, ctx.match![1]!));
  bot.callbackQuery(/^pl:approve:(.+)$/, (ctx) => approvePlayer(ctx, ctx.match![1]!));
  bot.callbackQuery(/^wd:pay:(.+)$/, (ctx) => withdrawPayPrompt(ctx, ctx.match![1]!));
  bot.callbackQuery(/^sb:made:(.+)$/, (ctx) => sbCreated(ctx, ctx.match![1]!));
  bot.callbackQuery(/^p2p:set:(.+)$/, (ctx) => p2pSetPrompt(ctx, ctx.match![1]!));
  bot.callbackQuery(/^p2p:wait:(.+)$/, (ctx) => p2pWait(ctx, ctx.match![1]!));
  bot.callbackQuery(/^p2p:on:(.+)$/, (ctx) => p2pOn(ctx, ctx.match![1]!));
  bot.callbackQuery(/^st:ok:(.+)$/, (ctx) => stripeCreditOk(ctx, ctx.match![1]!));
  bot.callbackQuery(/^st:discard:(.+)$/, (ctx) => stripeDiscard(ctx, ctx.match![1]!));
  bot.callbackQuery(/^st:credit:(.+)$/, (ctx) => stripeCreditPrompt(ctx, ctx.match![1]!));
  bot.callbackQuery('noop', (ctx) => ctx.answerCallbackQuery({ text: 'Open the panel for full details.' }));
  
  // ─── Loader "different amount" reply in the admin group ──────────────────────
  // The loaderShort prompt used force_reply and stashed the order id. A reply in
  // the group with a number completes the job for that amount.
  bot.on('message:text', async (ctx, next) => {
    const replyText = ctx.message.reply_to_message?.text ?? '';

    // Loader reporting a short unload amount.
    const orderId = (ctx.session as any)._loaderShortOrder as string | undefined;
    if (orderId && /Reply to THIS message with the amount/.test(replyText)) {
      const n = parseFloat(ctx.message.text.trim());
      if (!Number.isFinite(n) || n < 0) { await ctx.reply('Send just the number, e.g. 30'); return; }
      (ctx.session as any)._loaderShortOrder = undefined;
      await loaderDone(ctx, orderId, -Math.round(n * 100));
      return;
    }

    // Loader giving the reason a job failed.
    const failOrder = (ctx.session as any)._loaderFailOrder as string | undefined;
    if (failOrder && /Reply to THIS message with the reason job/.test(replyText)) {
      (ctx.session as any)._loaderFailOrder = undefined;
      await loaderFailConfirm(ctx, failOrder, ctx.message.text.trim());
      return;
    }

    // Admin gave a text ref (no screenshot) for a cash-out they paid.
    const payId = (ctx.session as any)._payWithdraw as string | undefined;
    if (payId && /screenshot of the payment you sent for cash-out/.test(replyText)) {
      (ctx.session as any)._payWithdraw = undefined;
      await withdrawPayConfirm(ctx, payId, ctx.message.text.trim(), false);
      return;
    }

    // Admin entering the amount for a Stripe receipt they're crediting.
    const claimId = (ctx.session as any)._stripeClaim as string | undefined;
    if (claimId && /Reply to THIS message with the amount that was paid/.test(replyText)) {
      (ctx.session as any)._stripeClaim = undefined;
      await stripeCreditConfirm(ctx, claimId, ctx.message.text.trim());
      return;
    }

    // Admin setting a Venmo/Zelle backstop handle.
    const p2pCode = (ctx.session as any)._p2pSet as string | undefined;
    if (p2pCode && /Reply to THIS message with the .* handle/.test(replyText)) {
      (ctx.session as any)._p2pSet = undefined;
      await p2pSetConfirm(ctx, p2pCode, ctx.message.text.trim());
      return;
    }

    // Player entering how much of a cash-out to take back.
    const reduceWd = (ctx.session as any)._reduceWd as string | undefined;
    if (reduceWd && /How much of this cash-out do you want/.test(replyText)) {
      (ctx.session as any)._reduceWd = undefined;
      await cashoutReduceConfirm(ctx, reduceWd, ctx.message.text.trim());
      return;
    }

    // Staff replying in the admin group to a "payment handle needed" request.
    // Self-gating: only matches a tracked request message, so it's a no-op elsewhere.
    if (await handleStaffReply(ctx)) return;

    return next();
  });
  
  // ─── Free text — routed by conversation step ─────────────────────────────────
  bot.on('message:text', async (ctx) => {
    // In the ADMIN GROUP: an admin replying to a forwarded question relays it
    // back to the player. No player flows run there.
    if (await isAdminGroup(ctx)) {
      await maybeRelayAdminReply(ctx);
      return;
    }
    // Everywhere else (DM or a member's own group) the player flow runs in place.

    const step = ctx.session.step;
    const text = ctx.message.text.trim();
    if (text.startsWith('/')) return;

    // A pending support question: capture it and send it to the team.
    if ((ctx.session as any)._support) {
      return void (await relayInquiryToAdmins(ctx, text));
    }

    switch (step.name) {
      // Onboarding
      case 'ob:name': return void (await obName(ctx, text));
      case 'ob:sb_user': return void (await obSbUser(ctx, text));
      case 'ob:sb_pass': return void (await obSbPass(ctx, step.username, text));
      case 'ob:sb_username': return void (await obSbUsername(ctx, text));
      case 'ob:clubgg_id': return void (await obClubggId(ctx, text));
      case 'ob:clubgg_user': return void (await obClubggUser(ctx, step.uid, text));
      case 'ob:wd_handle': return void (await obWdHandle(ctx, step.methodId, text));
      case 'ob:wd_name': return void (await obWdName(ctx, step.methodId, step.handle, text));
      case 'ob:sb_wait':
        return void (await ctx.reply("We're still setting up your Sportsbook account — you'll get a message here the moment it's ready. 🙏"));
      // Money flows
      case 'add:staffwait': {
        // Reply ONCE per phase, not on every message. Players type several lines
        // while waiting, and echoing the same canned reply each time floods the
        // ticket (and infuriates them). Track the last (fill + phase) we answered
        // and stay silent until it actually changes — waiting → details-posted is
        // the one "next action" that earns a fresh reply.
        const provided = await staffProvided(step.fillId);
        const key = `${step.fillId}:${provided ? 'provided' : 'waiting'}`;
        const sess = ctx.session as any;
        if (sess._staffwaitNotified === key) return;   // already answered this phase → silent
        sess._staffwaitNotified = key;
        return void (await ctx.reply(provided
          ? '✅ Your payment details are in the message above — pay it, then send a screenshot of the confirmation here.'
          : "⏳ Hang tight — a staff member is getting your payment details. I'll send them here."));
      }
      case 'add:amount': return void (await addAmount(ctx, step.platformId, step.methodId, text));
      case 'out:amount': return void (await cashoutAmount(ctx, step.platformId, text));
      case 'out:handle': return void (await cashoutHandle(ctx, step.platformId, step.amount, step.methodId, text));
      case 'out:cancel_amount': return void (await cashoutCancelAmount(ctx, step.withdrawId, text));
      case 'out:topup_amount': return void (await addToWithdrawAmount(ctx, step.withdrawId, text));
      case 'out2:amount': return void (await withdraw2Amount(ctx, step.platformId, step.methodA, step.methodB, text));
      case 'dispute:reason': return void (await disputeReason(ctx, step.fillId, text));
      default:
        // Stray text when not in a flow: do NOT auto-relay every message (that
        // floods the ticket + bot chat). Players reach the team with /support.
        return;
    }
  });
  
  // ─── Photos / documents (receipts) ───────────────────────────────────────────
  bot.on(['message:photo', 'message:document'], async (ctx) => {
    // Admin uploading a receipt screenshot for a cash-out they paid (this happens
    // IN the admin group, so it must run before the admin-group guard below).
    const payId = (ctx.session as any)._payWithdraw as string | undefined;
    if (payId && /screenshot of the payment you sent for cash-out/.test(ctx.message.reply_to_message?.text ?? '')) {
      (ctx.session as any)._payWithdraw = undefined;
      const receiptId = ctx.message.photo?.at(-1)?.file_id ?? ctx.message.document?.file_id;
      if (!receiptId) return void (await ctx.reply("I couldn't read that image — try sending it again."));
      await withdrawPayConfirm(ctx, payId, receiptId, true);
      return;
    }

    // Admin recording a payment via /adjust: a photo captioned "/adjust -50", or a
    // screenshot replying to the "/adjust -50" prompt. Runs before the group guard
    // so it works in the player's own chat.
    const photoId = ctx.message.photo?.at(-1)?.file_id ?? ctx.message.document?.file_id;
    const adj = /^\/adjust(@\w+)?\s+(.+)/i.exec((ctx.message.caption ?? '').trim());
    if (adj && photoId) { await adjustCommand(ctx, adj[2]!, photoId); return; }
    if ((ctx.session as any)._adjustPay && photoId && /payment you sent/i.test(ctx.message.reply_to_message?.text ?? '')) {
      await adjustPayReply(ctx, photoId); return;
    }

    if (await isAdminGroup(ctx)) return;
    const step = ctx.session.step;
  
    if (step.name === 'add:receipt') return void (await addReceipt(ctx, step.fillId));
    if (step.name === 'add:stripe') return void (await stripeReceipt(ctx, step.platformId, step.amount));
    if (step.name === 'add:staffwait') return void (await staffWaitReceipt(ctx, step.fillId));
  
    // A screenshot attached to an open dispute.
    const sql = db();
    const p = await currentPlayer(ctx);
    if (!p) return;
    const fileId = ctx.message.photo?.at(-1)?.file_id ?? ctx.message.document?.file_id;
    if (!fileId) return;
    const [d] = await sql<{ id: string }[]>`
      select di.id from disputes di join fills f on f.id = di.fill_id
        join withdraw_requests w on w.id = f.withdraw_id
       where w.player_id = ${p.id} and di.status = 'open'
       order by di.created_at desc limit 1`;
    if (d) {
      await sql`select dispute_add_evidence(${d.id}::uuid, 'receipt', ${fileId}, ${p.id}::uuid, null)`;
      await ctx.reply('📎 Added to your case, thanks.');
    }
    // Otherwise stay silent — the bot doesn't talk unless it's mid-flow or a
    // command was used. An unexpected photo is just ignored.
  });
  
  // ─── Errors ──────────────────────────────────────────────────────────────────
  bot.catch((err) => {
    const e = err.error;
    if (e instanceof GrammyError) console.error('[bot] telegram error:', e.description);
    else if (e instanceof HttpError) console.error('[bot] network error:', e);
    else console.error('[bot] unhandled:', e);
  });

  return bot;
}
export { flushStrandedReceipts } from './commands/add.js';
