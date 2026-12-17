import { db, isUserError, userMessage } from '@union/core';
import type { Ctx } from '../session.js';
import { isAdminGroup } from '../guards.js';
import { money, parseAmount } from '../words.js';
import { adminFor, playerFromReply } from './adjust.js';

/**
 * EARLY RAKEBACK / LOSSBACK — staff log what a player has claimed early (0131).
 *
 *   poker:   /addearlyrb 20  /subtractearlyrb 20  /setearlyrb 20  /resetearlyrb
 *   sports:  /addearlylb 20  /subtractearlylb 20  /setearlylb 20  /resetearlylb
 *   /earlyrb 20 and /earlylb 20 are short for add; on their own they show the total.
 *
 * Bookkeeping only — no money moves. Run in the player's chat, or reply to them.
 */
export type EarlyKind = 'rakeback' | 'lossback';
export type EarlyAction = 'add' | 'subtract' | 'set' | 'reset' | 'show';

type Named = { id: string; display_name: string | null };

/** Whose total this is. A reply wins; otherwise the chat's own player. Staff who
 *  also play get their chat_id moved to whatever chat they last typed in, so their
 *  accounts are ignored here — and if it's still unclear we ask, never guess. */
async function earlyTarget(ctx: Ctx): Promise<Named | { error: string }> {
  const sql = db();
  const isPrivate = ctx.chat?.type === 'private';
  const fromReply = await playerFromReply(ctx);
  if (fromReply) {
    const [staff] = await sql`
      select 1 from players p join admins a on a.telegram_id = p.telegram_id and not a.disabled
       where p.id = ${fromReply.id}`;
    if (!staff || isPrivate) return fromReply;
  }
  if (await isAdminGroup(ctx)) {
    return { error: "Reply to the player's message (or their card) with this command, so I know who you mean." };
  }
  const found = await sql<Named[]>`
    select p.id, p.display_name from players p
     where p.chat_id = ${ctx.chat!.id}
       and (${isPrivate} or not exists (
             select 1 from admins a where a.telegram_id = p.telegram_id and not a.disabled))`;
  if (found.length === 1) return found[0]!;
  return {
    error: found.length
      ? `More than one player uses this chat (${found.map((p) => p.display_name ?? 'unnamed').join(', ')}) — reply to the right player's message with this command.`
      : "No player is linked to this chat — reply to the player's message so I know who you mean.",
  };
}

export async function earlyCommand(ctx: Ctx, kind: EarlyKind, action: EarlyAction): Promise<void> {
  const admin = await adminFor(ctx);
  if (!admin) return;
  const raw = String(ctx.match ?? '').trim();
  // "/earlyrb 20" = the player is claiming 20; "/earlyrb" alone shows the total.
  const act = action === 'show' && raw ? 'add' : action;

  let cents: number | null = null;
  if (act === 'add' || act === 'subtract' || act === 'set') {
    cents = parseAmount(raw) ?? (act === 'set' && /^\$?0+(\.0{1,2})?$/.test(raw) ? 0 : null);
    if (cents === null) {
      const cmd = (ctx.message?.text ?? '').split(/[\s@]/)[0] || 'the command';
      return void (await ctx.reply(`Add an amount after the command, e.g. ${cmd} 20`));
    }
  }

  const t = await earlyTarget(ctx);
  if ('error' in t) return void (await ctx.reply(t.error));
  const name = t.display_name ?? 'this player';
  const sql = db();

  if (act === 'show') {
    const [r] = await sql<{ total: number }[]>`
      select total from early_bonus_totals where player_id = ${t.id} and kind = ${kind}`;
    return void (await ctx.reply(`📒 ${name} — early ${kind}: ${money(Number(r?.total ?? 0))}`));
  }

  let r: { total_before: number; total_after: number };
  try {
    [r] = await sql<{ total_before: number; total_after: number }[]>`
      select total_before, total_after
        from early_bonus_apply(${t.id}::uuid, ${kind}, ${act}, ${cents}::bigint, ${admin.id}::uuid,
                               ${`tg:${ctx.chat!.id}:${ctx.message!.message_id}`})` as any;
  } catch (err) {
    if (isUserError(err)) return void (await ctx.reply(`❌ ${userMessage(err)}`));
    throw err;
  }
  const did = act === 'add' ? `added ${money(cents!)} to` : act === 'subtract' ? `took ${money(cents!)} off`
    : act === 'set' ? 'set' : 'reset';
  await ctx.reply(`✅ ${did[0]!.toUpperCase()}${did.slice(1)} ${name}'s early ${kind}. Total: ${money(Number(r.total_after))} (was ${money(Number(r.total_before))})`);
}
