'use server';

import { revalidatePath } from 'next/cache';
import { db, isUserError, userMessage, uploadReceipt } from '@union/core';
import { requireAdmin, requireOwner } from './auth';

/**
 * Every admin action in the panel. Each is a thin wrapper over a plpgsql
 * function — the panel decides nothing about money, it authenticates the caller
 * and passes their admin id so the database attributes and audits it.
 *
 * These are the SAME functions the Telegram admin group calls, so an action
 * taken in either place is identical and instantly reflected in the other.
 *
 * What is NOT here: no UPDATE, no INSERT, no ledger writes (except allow-listed
 * config/method edits, which are audited). If an action cannot be expressed as a
 * call to a vetted DB function, it does not belong in the panel.
 */

export type Result = { ok: true; message?: string } | { ok: false; error: string };

async function run(fn: () => Promise<string | void>, paths: string[] = ['/']): Promise<Result> {
  try {
    const message = await fn();
    for (const p of paths) revalidatePath(p);

    // Send any notifications this action queued, RIGHT NOW. Panel actions (like
    // approving a player) write to the notification outbox but do not go through
    // the bot webhook, so without this the player's "you're approved!" message
    // would sit undelivered until the next cron. Draining here makes panel
    // actions notify instantly, same as Telegram actions do. Best-effort.
    try {
      const { getBot, drainNotifications } = await import('./bot');
      const bot = await getBot();
      await drainNotifications(bot, 15);
    } catch (e) {
      console.error('[panel] notify drain failed:', e);
    }

    return { ok: true, ...(message ? { message } : {}) };
  } catch (err) {
    const m = (err as Error).message;
    if (m === 'FORBIDDEN') return { ok: false, error: 'Owner access required.' };
    if (m === 'UNAUTHENTICATED') return { ok: false, error: 'Please sign in again.' };
    if (m === 'MFA_REQUIRED') return { ok: false, error: 'Two-factor authentication is required.' };
    if (isUserError(err)) return { ok: false, error: userMessage(err) };
    console.error('[panel] action failed:', err);
    return { ok: false, error: 'Something went wrong. Nothing was changed.' };
  }
}

// ─── Players ─────────────────────────────────────────────────────────────────

export async function confirmPlayer(playerId: string, platformId: string, uid?: string): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select player_link(${playerId}::uuid, ${platformId}::uuid, ${s.admin.id}::uuid, ${uid ?? null})`;
    return 'Account confirmed and activated.';
  }, ['/players', '/']);
}

export async function setPlayerName(playerId: string, name: string): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select player_set_name(${playerId}::uuid, ${name}, ${s.admin.id}::uuid)`;
    return 'Name updated.';
  }, ['/players']);
}

export async function assignClub(playerId: string, platformId: string, clubId: string): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select player_set_club(${playerId}::uuid, ${platformId}::uuid, ${clubId}::uuid, ${s.admin.id}::uuid)`;
    return 'Club assigned.';
  }, ['/players', '/']);
}

export async function setPlayerStatus(
  playerId: string, status: 'active' | 'frozen' | 'banned', reason: string,
): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select player_set_status(${playerId}::uuid, ${status}::player_status, ${s.admin.id}::uuid, ${reason})`;
    return `Player is now ${status === 'frozen' ? 'on hold' : status}.`;
  }, ['/players']);
}

export async function adjustPlayer(
  playerId: string, platformId: string, amount: number, currency: string, reason: string,
): Promise<Result> {
  return run(async () => {
    const s = await requireOwner();
    await db()`select admin_adjust(${playerId}::uuid, ${platformId}::uuid, ${amount}::bigint, ${currency}, ${s.admin.id}::uuid, ${reason})`;
    return 'Adjustment saved.';
  }, ['/players', '/']);
}

/** HARD-DELETE a player and every record tied to them (both platforms). Owner
 *  only, irreversible — the DB function wipes deposits, cash-outs, fills, ledger,
 *  receipts, disputes, notifications, handles, and identities in one transaction. */
export async function deletePlayer(playerId: string): Promise<Result> {
  return run(async () => {
    const s = await requireOwner();
    await db()`select player_delete(${playerId}::uuid, ${s.admin.id}::uuid)`;
    return 'Player and all their records were permanently deleted.';
  }, ['/players', '/']);
}

/** Manually edit a player's details from the panel: the display name, and each
 *  platform account's fields — ClubGG ID + username, Sportsbook username +
 *  password, etc. Every value is passed through; blank keeps the current one. */
export async function editPlayerFull(
  playerId: string,
  name: string | null,
  accounts: Array<{ platformId: string; uid?: string | null; username?: string | null; secret?: string | null }>,
): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    const sql = db();
    let changed = false;
    if (name && name.trim()) {
      await sql`select player_set_name(${playerId}::uuid, ${name.trim()}, ${s.admin.id}::uuid)`;
      changed = true;
    }
    for (const a of accounts) {
      const uid = a.uid?.trim() || null;
      const username = a.username?.trim() || null;
      const secret = a.secret?.trim() || null;
      if (uid || username || secret) {
        await sql`select admin_set_platform_uid(${playerId}::uuid, ${a.platformId}::uuid, ${uid}, ${username}, ${s.admin.id}::uuid, ${secret})`;
        changed = true;
      }
    }
    return changed ? 'Saved.' : 'No changes made.';
  }, ['/players', '/']);
}

// ─── Payments (fills) ────────────────────────────────────────────────────────

/** Best-effort: after a panel action, rewrite the matching Telegram admin card so
 *  it doesn't sit stale with a live Verify/Claim button for something already done.
 *  Never throws — a card-sync failure must not fail the money action. */
async function syncCard(refType: string, refId: string, text: string): Promise<void> {
  try {
    const { getBot } = await import('./bot');
    const { editCardFor } = await import('@union/bot/build');
    await editCardFor((await getBot()).api, refType, refId, text);
  } catch (err) { console.error('[panel] card sync failed:', err); }
}

export async function verifyPayment(fillId: string, note: string): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select fill_admin_verify(${fillId}::uuid, ${s.admin.id}::uuid, ${note})`;
    await syncCard('fill', fillId, '✅ *Verified in the panel* — money on its way.');
    return 'Verified and released.';
  }, ['/jobs', '/transactions', '/']);
}

/** 🗑 Discard a payment-to-verify: the payment didn't actually land. Cancels the
 *  fill, cancels the deposit it was holding open (so the player is UNBLOCKED and it
 *  leaves their /pending), and tells the player — the same fill_admin_discard the
 *  Telegram/Discord "Discard" button calls. No money is credited. This is the fix
 *  for a stuck "payment to verify" with no real payment behind it, which otherwise
 *  had no way to be cleared from the panel. */
export async function discardPayment(fillId: string): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select fill_admin_discard(${fillId}::uuid, ${s.admin.id}::uuid)`;
    await syncCard('fill', fillId, '🗑 *Discarded in the panel* — no credit given.');
    return 'Discarded — the job is cleared and the player is unblocked.';
  }, ['/jobs', '/transactions', '/']);
}

export async function reversePayment(fillId: string, reason: string, freeze: boolean): Promise<Result> {
  return run(async () => {
    const s = await requireOwner();
    await db()`select fill_reversal(${fillId}::uuid, ${s.admin.id}::uuid, ${reason}, ${freeze})`;
    return 'Reversal recorded as a loss.';
  }, ['/transactions', '/']);
}

// ─── Disputes ────────────────────────────────────────────────────────────────

export async function resolveDispute(
  disputeId: string,
  resolution: 'release_to_depositor' | 'refund_to_payee' | 'split',
  note: string, splitToDepositor: number | null,
  flagDepositor: boolean, flagPayee: boolean,
): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`
      select dispute_resolve(${disputeId}::uuid, ${s.admin.id}::uuid, ${resolution},
                             ${note}, ${splitToDepositor}::bigint, ${flagDepositor}, ${flagPayee})`;
    return 'Sorted.';
  }, ['/disputes', '/']);
}

// ─── Loader jobs ─────────────────────────────────────────────────────────────

export async function claimJob(orderId: string): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select loader_order_claim(${orderId}::uuid, ${s.admin.id}::uuid)`;
    await syncCard('loader_order', orderId, '🎰 *Claimed in the panel* — being loaded.');
    return "Claimed — it's yours.";
  }, ['/jobs', '/']);
}

export async function completeJob(orderId: string, actualDelta: number | null, note: string): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select loader_order_complete(${orderId}::uuid, ${s.admin.id}::uuid, ${actualDelta}::bigint, ${note})`;
    await syncCard('loader_order', orderId, '✅ *Done* — loaded from the panel.');
    return 'Done.';
  }, ['/jobs', '/']);
}

export async function failJob(orderId: string, reason: string): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select loader_order_fail(${orderId}::uuid, ${s.admin.id}::uuid, ${reason})`;
    await syncCard('loader_order', orderId, '❌ *Failed* — from the panel.');
    return 'Marked failed.';
  }, ['/jobs', '/']);
}

export async function releaseJob(orderId: string): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select loader_order_release(${orderId}::uuid, ${s.admin.id}::uuid)`;
    return 'Put back for someone else.';
  }, ['/jobs']);
}

// ─── Cash outs (withdrawals) ─────────────────────────────────────────────────

export async function payFromClub(
  withdrawId: string, amount: number | null, paymentRef: string, note: string,
): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select withdraw_club_payout(${withdrawId}::uuid, ${s.admin.id}::uuid, ${amount}::bigint, ${paymentRef}, ${note})`;
    return 'Paid and closed.';
  }, ['/queue', '/']);
}

export async function cancelCashout(withdrawId: string, reason: string): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    // A club-funded queue payout returns its escrow to the float, not to a player.
    const [w] = await db()<{ club: boolean }[]>`
      select coalesce((terms->>'club_payout')::boolean, false) as club from withdraw_requests where id = ${withdrawId}`;
    if (w?.club) await db()`select withdraw_club_cancel(${withdrawId}::uuid, ${s.admin.id}::uuid)`;
    else await db()`select withdraw_cancel(${withdrawId}::uuid, ${s.admin.id}::uuid, ${reason})`;
    return 'Cancelled.';
  }, ['/queue']);
}

/** Take a cash-out / club payout out of the queue while you handle it manually. */
export async function pausePayout(withdrawId: string): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select withdraw_pause(${withdrawId}::uuid, ${s.admin.id}::uuid)`;
    return 'Paused — out of the queue.';
  }, ['/queue', '/']);
}

/** Just put it back in the queue (the "No adjust" unpause). */
export async function resumePayout(withdrawId: string): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select withdraw_resume(${withdrawId}::uuid, ${s.admin.id}::uuid)`;
    return 'Back in the queue.';
  }, ['/queue', '/']);
}

/** Unpause WITH an adjustment: record a payment you made directly (amount + up to
 *  two receipt screenshots), notify the payee like a normal payment, then put any
 *  remainder back in the queue. Receipts upload to the same Firebase store the
 *  bots use, and withdraw_club_payout books it against the float and messages the
 *  payee with both images. */
export async function unpauseWithPayment(form: FormData): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    const withdrawId = String(form.get('id') ?? '');
    const amountStr = String(form.get('amount') ?? '').trim();
    const ref = String(form.get('ref') ?? '').trim();
    const cents = amountStr ? Math.round(parseFloat(amountStr) * 100) : NaN;
    if (!withdrawId || !Number.isFinite(cents) || cents <= 0) {
      // Surfaces as a clean message via run()'s isUserError path.
      throw Object.assign(new Error('Enter the amount you paid.'), { code: '23514' });
    }
    const urls: (string | null)[] = [null, null];
    const files = [form.get('r1'), form.get('r2')];
    for (let i = 0; i < 2; i++) {
      const f = files[i];
      if (f instanceof File && f.size > 0) {
        const buf = Buffer.from(await f.arrayBuffer());
        const st = await uploadReceipt(buf, f.type || 'image/jpeg', 'withdraw', withdrawId);
        urls[i] = st.url;
      }
    }
    await db()`select withdraw_club_payout(${withdrawId}::uuid, ${s.admin.id}::uuid, ${cents}::bigint, ${ref || null}, null, ${urls[0]}, ${urls[1]})`;
    // Put whatever's still owed back in the queue (no-op if it's now fully paid).
    try { await db()`select withdraw_resume(${withdrawId}::uuid, ${s.admin.id}::uuid)`; } catch { /* completed or not paused */ }
    return 'Payment recorded, the payee was notified, and it’s unpaused.';
  }, ['/queue', '/']);
}

/** Admin drops a Venmo/Zelle tag straight into the cash-out queue, funded by the
 *  club's float. Any P2P deposit of that method fills it (see withdraw_create_club). */
export async function addQueuePayout(methodId: string, amountCents: number, handle: string): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    if (!Number.isFinite(amountCents) || amountCents <= 0) return; // client already validates; guard anyway
    const [pf] = await db()<{ id: string }[]>`select id from platforms where enabled order by sort_order, name limit 1`;
    if (!pf) throw new Error('No platform is set up to queue a payout on.');
    await db()`select withdraw_create_club(${methodId}::uuid, ${pf.id}::uuid, ${amountCents}::bigint, ${handle}, ${s.admin.id}::uuid)`;
    return 'Payout added to the queue.';
  }, ['/queue', '/']);
}

/** Raise (or clear) the minimum on one cash-out. cents=null clears the override.
 *  The DB enforces "raise only, above the global minimum" and audits it. */
export async function setWithdrawMin(withdrawId: string, cents: number | null): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select withdraw_set_min(${withdrawId}::uuid, ${cents}::bigint, ${s.admin.id}::uuid)`;
    return cents == null ? 'Minimum reset to the default.' : `Minimum for this cash-out set to $${(cents / 100).toFixed(2)}.`;
  }, ['/queue']);
}

/** Move a cash-out up/down one place in its queue. Swaps with the neighbour and
 *  audits it (withdraw.reorder, with the admin). */
export async function moveWithdraw(withdrawId: string, dir: 'up' | 'down'): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select withdraw_move(${withdrawId}::uuid, ${dir}, ${s.admin.id}::uuid)`;
    return `Moved ${dir}.`;
  }, ['/queue']);
}

// ─── Config (owner only) ─────────────────────────────────────────────────────

export async function updateConfig(patch: Record<string, unknown>): Promise<Result> {
  return run(async () => {
    const s = await requireOwner();
    const sql = db();
    const allowed = new Set([
      'base_currency', 'match_timeout_seconds', 'allow_reversible',
      'reversible_hold_seconds', 'auto_release_on_expiry',
      'rake_deposit_bps', 'rake_deposit_flat', 'rake_withdraw_bps', 'rake_withdraw_flat',
      'fee_bearer', 'min_amount', 'max_amount', 'daily_cap_per_player',
      'max_open_deposits_per_player', 'max_open_withdraws_per_player',
      'handle_reveals_per_hour', 'owner_approval_threshold', 'confirm_escalation_seconds',
      'dev_notice_enabled', 'split_cashout_enabled', 'first_p2p_deposit_to_club',
    ]);
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) if (allowed.has(k)) clean[k] = v;
    if (!Object.keys(clean).length) throw new Error('nothing to update');

    const [before] = await sql`select * from config where id`;
    await sql`update config set ${sql(clean)}, updated_by = ${s.admin.id} where id`;
    const [after] = await sql`select * from config where id`;
    await sql`select audit(${s.admin.id}::uuid, 'config.update', 'config', null,
                           ${sql.json({ before, after, changed: Object.keys(clean) } as any)}::jsonb)`;
    return 'Saved.';
  }, ['/config', '/']);
}

export async function upsertMethod(patch: Record<string, unknown>): Promise<Result> {
  return run(async () => {
    const s = await requireOwner();
    const sql = db();
    const allowed = new Set([
      'code', 'name', 'currency', 'reversibility', 'settlement', 'enabled',
      'min_amount', 'max_amount', 'amount_step', 'club_handle', 'hold_seconds',
      'processor_fee_bps', 'processor_fee_flat', 'handle_hint', 'handle_pattern', 'sort_order',
      'withdraw_payout_mode', 'split_eligible', 'allow_skip_payee', 'club_handle_daily_max',
    ]);
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) if (allowed.has(k)) clean[k] = v;

    const id = patch.id as string | undefined;
    let methodId: string | null = id ?? null;
    if (id) {
      delete clean.code;
      await sql`update payment_methods set ${sql(clean)} where id = ${id}`;
    } else {
      const [row] = await sql<{ id: string }[]>`insert into payment_methods ${sql(clean)} returning id`;
      methodId = row?.id ?? null;
    }

    // Amount-based deposit handles (jsonb). Set explicitly so it stores as jsonb,
    // not a Postgres array. Format: [{ up_to: <cents|null>, handle }].
    if (patch.handle_tiers !== undefined && methodId) {
      const raw = patch.handle_tiers;
      let parsed: unknown = [];
      if (Array.isArray(raw)) parsed = raw;
      else if (typeof raw === 'string' && raw.trim()) {
        try { parsed = JSON.parse(raw); } catch { throw new Error('Handle tiers are not valid.'); }
      }
      const tiers = (Array.isArray(parsed) ? parsed : [])
        .filter((t) => t && String((t as any).handle ?? '').trim())
        .map((t) => {
          const handle = String((t as any).handle).trim();
          const backup = String((t as any).backup ?? '').trim();
          const dailyMax = Math.floor(Number((t as any).daily_max));
          return {
            up_to: (t as any).up_to === '' || (t as any).up_to == null ? null : Number((t as any).up_to),
            handle,
            // PeerPay tiers (handle 'PEERPAY') carry a direct backup tag for when a
            // rail is unavailable inside PeerPay; ignored for plain handle tiers.
            ...(handle === 'PEERPAY' && backup ? { backup } : {}),
            // A plain tag's daily cap (0130) — full → players get Staff Provide.
            ...(dailyMax > 0 && !['PEERPAY', 'STRIPE', 'STAFF'].includes(handle) ? { daily_max: dailyMax } : {}),
          };
        });
      await sql`update payment_methods set handle_tiers = ${tiers.length ? sql.json(tiers) : null} where id = ${methodId}`;
    }

    await sql`select audit(${s.admin.id}::uuid, ${id ? 'method.update' : 'method.create'},
                           'payment_method', ${methodId}::uuid, ${sql.json(clean as any)}::jsonb)`;
    return 'Payment method saved.';
  }, ['/config']);
}

/** Delete a payment method if nothing references it; otherwise just disable it —
 *  a method with ledger/fill history must never vanish from under that history. */
export async function deleteMethod(id: string): Promise<Result> {
  return run(async () => {
    const s = await requireOwner();
    const sql = db();
    const [used] = await sql<{ n: number }[]>`
      select (
        (select count(*) from fills where method_id = ${id}) +
        (select count(*) from deposit_requests where method_id = ${id}) +
        (select count(*) from withdraw_requests where method_id = ${id})
      )::int as n`;
    if (used.n > 0) {
      await sql`update payment_methods set enabled = false where id = ${id}`;
      await sql`select audit(${s.admin.id}::uuid, 'method.disable', 'payment_method', ${id}::uuid, '{"reason":"in use, disabled instead of deleted"}'::jsonb)`;
      return 'This method has history, so it was disabled rather than deleted.';
    }
    await sql`delete from payment_methods where id = ${id}`;
    await sql`select audit(${s.admin.id}::uuid, 'method.delete', 'payment_method', ${id}::uuid, '{}'::jsonb)`;
    return 'Payment method deleted.';
  }, ['/config']);
}

// ─── Platforms (owner only) ──────────────────────────────────────────────────

export async function upsertPlatform(patch: Record<string, unknown>): Promise<Result> {
  return run(async () => {
    const s = await requireOwner();
    const sql = db();
    const allowed = new Set(['code', 'name', 'enabled', 'sort_order']);
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) if (allowed.has(k)) clean[k] = v;
    const id = patch.id as string | undefined;
    if (id) {
      delete clean.code;   // permanent — historical rows reference it
      await sql`update platforms set ${sql(clean)} where id = ${id}`;
    } else {
      await sql`insert into platforms ${sql(clean)}`;
    }
    await sql`select audit(${s.admin.id}::uuid, ${id ? 'platform.update' : 'platform.create'},
                           'platform', ${id ?? null}::uuid, ${sql.json(clean as any)}::jsonb)`;
    return 'Platform saved.';
  }, ['/config']);
}

export async function deletePlatform(id: string): Promise<Result> {
  return run(async () => {
    const s = await requireOwner();
    const sql = db();
    const [used] = await sql<{ n: number }[]>`
      select (select count(*) from player_platforms where platform_id = ${id})::int as n`;
    if (used.n > 0) {
      await sql`update platforms set enabled = false where id = ${id}`;
      await sql`select audit(${s.admin.id}::uuid, 'platform.disable', 'platform', ${id}::uuid, '{"reason":"in use"}'::jsonb)`;
      return 'This platform is in use, so it was disabled rather than deleted.';
    }
    await sql`delete from platforms where id = ${id}`;
    await sql`select audit(${s.admin.id}::uuid, 'platform.delete', 'platform', ${id}::uuid, '{}'::jsonb)`;
    return 'Platform deleted.';
  }, ['/config']);
}

// ─── Admins (owner only) ─────────────────────────────────────────────────────

export async function upsertAdmin(
  telegramId: string, username: string | null, email: string | null, role: 'admin' | 'owner',
): Promise<Result> {
  return run(async () => {
    const s = await requireOwner();
    await db()`select admin_upsert(${Number(telegramId)}::bigint, ${username}, ${email}, ${role}, ${s.admin.id}::uuid)`;
    return 'Admin saved.';
  }, ['/config']);
}

export async function setAdminDisabled(adminId: string, disabled: boolean): Promise<Result> {
  return run(async () => {
    const s = await requireOwner();
    const sql = db();
    if (adminId === s.admin.id && disabled) throw new Error('you cannot disable yourself');
    await sql`update admins set disabled = ${disabled} where id = ${adminId} and role <> 'owner'`;
    await sql`select audit(${s.admin.id}::uuid, ${disabled ? 'admin.disable' : 'admin.enable'}, 'admin', ${adminId}::uuid, '{}'::jsonb)`;
    return disabled ? 'Admin disabled.' : 'Admin re-enabled.';
  }, ['/config']);
}

// ─── Sportsbook account approval ─────────────────────────────────────────────

export async function approveSportsbook(playerId: string, uid: string | null): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    const sql = db();
    const [sb] = await sql<{ id: string }[]>`select id from platforms where code = 'sportsbook'`;
    if (!sb) throw new Error('sportsbook platform not found');
    await sql`select sb_mark_created(${playerId}::uuid, ${sb.id}::uuid, ${s.admin.id}::uuid, ${uid || null})`;
    return 'Sportsbook account created and player resumed.';
  }, ['/players', '/']);
}

export async function setClubDetails(
  clubId: string, platformClubId: string, ownerAdminId: string | null,
): Promise<Result> {
  return run(async () => {
    const s = await requireOwner();
    const sql = db();
    await sql`update clubs set platform_club_id = ${platformClubId}, owner_admin_id = ${ownerAdminId} where id = ${clubId}`;
    await sql`select audit(${s.admin.id}::uuid, 'club.update', 'club', ${clubId}::uuid,
                           ${sql.json({ platform_club_id: platformClubId }) as any}::jsonb)`;
    return 'Club saved.';
  }, ['/config']);
}

export async function createClub(
  platformId: string, name: string, platformClubId: string,
): Promise<Result> {
  return run(async () => {
    const s = await requireOwner();
    const sql = db();
    const [c] = await sql<{ name: string }[]>`
      select name from club_create(${platformId}::uuid, ${name}, ${platformClubId}, ${s.admin.id}::uuid)`;
    await sql`select audit(${s.admin.id}::uuid, 'club.create', 'club', null,
                           ${sql.json({ name, platform_id: platformId }) as any}::jsonb)`;
    return `Club "${c?.name ?? name}" created.`;
  }, ['/config']);
}

export async function updateClub(
  clubId: string, name: string, platformClubId: string, enabled: boolean,
): Promise<Result> {
  return run(async () => {
    const s = await requireOwner();
    const sql = db();
    await sql`select club_update(${clubId}::uuid, ${name}, ${platformClubId}, ${enabled})`;
    await sql`select audit(${s.admin.id}::uuid, 'club.update', 'club', ${clubId}::uuid,
                           ${sql.json({ name, enabled }) as any}::jsonb)`;
    return 'Club saved.';
  }, ['/config']);
}

// ─── Announcements (0123) ────────────────────────────────────────────────────

export type AnnouncementAudience = 'all' | 'telegram' | 'discord';
export interface AnnouncementDraft {
  title: string;
  body: string;
  images: string[];                          // public URLs from /api/announcements/media
  buttons: { label: string; url: string }[];
  reel: string;                              // Instagram reel / video link (optional)
  preview: boolean;                          // show the link preview
  audience: AnnouncementAudience;
  includeOnHold: boolean;
  includePending: boolean;
  excludeListIds: string[];                  // saved "don't send to" lists
  excludePlayerIds: string[];                // one-off "don't send to" picks
  includeListIds: string[];                  // "only send to" lists (none = everyone)
  includePlayerIds: string[];                // "only send to" one-off picks
}

/** How many players a broadcast with these options would reach, per platform. */
export async function announcementRecipients(
  audience: AnnouncementAudience, includeOnHold: boolean, includePending: boolean,
  excludeListIds: string[] = [], excludePlayerIds: string[] = [],
  includeListIds: string[] = [], includePlayerIds: string[] = [],
): Promise<{ telegram: number; discord: number }> {
  await requireAdmin();
  const sql = db();
  const rows = await sql<{ platform: string; n: number }[]>`
    select platform, count(*)::int as n
      from announcement_targets(${audience}, ${includeOnHold}, ${includePending},
             announcement_exclusions(${sql.array(excludeListIds)}::uuid[], ${sql.array(excludePlayerIds)}::uuid[]),
             announcement_inclusions(${sql.array(includeListIds)}::uuid[], ${sql.array(includePlayerIds)}::uuid[]))
     group by platform`;
  const get = (p: string) => rows.find((r) => r.platform === p)?.n ?? 0;
  return { telegram: get('telegram'), discord: get('discord') };
}

/** Send an announcement — to every targeted player, or (test) to the admin group /
 *  admin channel only. Queues one message per player in their own chat via
 *  announcement_send, then pushes the first Telegram wave out right away; the
 *  every-minute cron delivers the rest and the Discord bot delivers its share. */
export async function broadcastAnnouncement(d: AnnouncementDraft, test: boolean): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    const sql = db();
    const buttons = (d.buttons ?? [])
      .map((b) => ({ label: String(b.label ?? '').trim(), url: String(b.url ?? '').trim() }))
      .filter((b) => b.label || b.url);
    const [{ id }] = await sql<{ id: string }[]>`
      select announcement_create(
        ${d.title ?? ''}, ${d.body ?? ''}, ${sql.json((d.images ?? []) as any)}::jsonb, ${sql.json(buttons as any)}::jsonb,
        ${d.reel ?? ''}, ${d.preview !== false}, ${d.audience ?? 'all'},
        ${!!d.includeOnHold}, ${!!d.includePending}, ${test}, ${s.admin.id}::uuid,
        ${sql.array(d.excludeListIds ?? [])}::uuid[], ${sql.array(d.excludePlayerIds ?? [])}::uuid[],
        ${sql.array(d.includeListIds ?? [])}::uuid[], ${sql.array(d.includePlayerIds ?? [])}::uuid[]) as id`;
    const [{ n }] = await sql<{ n: number }[]>`select announcement_send(${id}::uuid, ${s.admin.id}::uuid) as n`;

    if (n === 0) {
      return test
        ? 'No admin group or admin channel is set, so the test had nowhere to go.'
        : 'Nobody matched that audience, so nothing was sent.';
    }
    // First wave now so it starts landing immediately; the cron carries the rest.
    try {
      const { getBot, drainAnnouncements } = await import('./bot');
      await drainAnnouncements(await getBot(), test ? 12_000 : 20_000);
    } catch (e) { console.error('[panel] announcement first wave failed:', e); }

    return test
      ? 'Test sent to your admin group / admin channel — check how it looks.'
      : `Sending to ${n} player${n === 1 ? '' : 's'}. Delivery progress is shown below.`;
  }, ['/announcements']);
}

// ─── Announcement "don't send to" lists (0124) ───────────────────────────────

/** Find players to leave out of an announcement (name, @username, or account). */
export async function searchAnnouncementPlayers(q: string) {
  await requireAdmin();
  const { searchPlayerBriefs } = await import('./announce-data');
  return searchPlayerBriefs(q);
}

/** Create (id = null) or update a saved exclusion list; replaces its members. */
export async function saveAnnouncementList(
  id: string | null, name: string, playerIds: string[],
): Promise<Result & { id?: string }> {
  let newId: string | undefined;
  const r = await run(async () => {
    const s = await requireAdmin();
    const sql = db();
    const [row] = await sql<{ id: string }[]>`
      select announcement_list_save(${id}::uuid, ${name}, ${sql.array(playerIds)}::uuid[], ${s.admin.id}::uuid) as id`;
    newId = row?.id;
    return id ? 'List saved.' : `List "${name.trim()}" created.`;
  }, ['/announcements']);
  return r.ok ? { ...r, id: newId } : r;
}

export async function deleteAnnouncementList(id: string): Promise<Result> {
  return run(async () => {
    const s = await requireAdmin();
    await db()`select announcement_list_delete(${id}::uuid, ${s.admin.id}::uuid)`;
    return 'List deleted.';
  }, ['/announcements']);
}
