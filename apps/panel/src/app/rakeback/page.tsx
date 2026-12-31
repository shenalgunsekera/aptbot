import { db } from '@union/core';
import { Shell } from '../../components/shell';
import { Ago } from '../../components/ui';

export const dynamic = 'force-dynamic';

const usd = (minor: number) =>
  (Number(minor) / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

/** Early rakeback (poker) / lossback (sports) claimed per player — logged by staff
 *  from the player's chat (0131). Read-only: the bot commands are the way in. */
export default async function RakebackPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}) {
  const { q } = await searchParams;
  const sql = db();
  const match = q
    ? sql`and (p.display_name ilike ${'%' + q + '%'} or p.telegram_username ilike ${'%' + q + '%'}
            or dp.discord_username ilike ${'%' + q + '%'}
            or exists (select 1 from player_platforms x where x.player_id = p.id
                        and (x.platform_uid ilike ${'%' + q + '%'} or x.platform_username ilike ${'%' + q + '%'})))`
    : sql``;

  const players = await sql<any[]>`
    select p.id, p.display_name, p.telegram_username, dp.discord_username,
           coalesce(rb.total, 0) as rb, coalesce(lb.total, 0) as lb,
           greatest(rb.updated_at, lb.updated_at) as updated_at,
           -- ClubGG: name (id); Sportsbook: the uid IS their username.
           (select string_agg(coalesce(nullif(x.platform_username, ''), x.platform_uid)
                              || case when x.platform_username is not null and x.platform_username <> x.platform_uid then ' (' || x.platform_uid || ')' else '' end, ', ')
              from player_platforms x join platforms f on f.id = x.platform_id
             where x.player_id = p.id and f.code = 'clubgg' and x.platform_uid is not null) as clubgg,
           (select string_agg(x.platform_uid, ', ')
              from player_platforms x join platforms f on f.id = x.platform_id
             where x.player_id = p.id and f.code = 'sportsbook' and x.platform_uid is not null) as sports
      from players p
      left join discord_players dp on dp.player_id = p.id
      left join early_bonus_totals rb on rb.player_id = p.id and rb.kind = 'rakeback'
      left join early_bonus_totals lb on lb.player_id = p.id and lb.kind = 'lossback'
     where not coalesce(p.is_house, false) ${match}
     order by coalesce(rb.total, 0) + coalesce(lb.total, 0) desc, updated_at desc nulls last, lower(p.display_name)`;

  const [sum] = await sql<{ rb: number; lb: number }[]>`
    select coalesce(sum(total) filter (where kind = 'rakeback'), 0) as rb,
           coalesce(sum(total) filter (where kind = 'lossback'), 0) as lb
      from early_bonus_totals`;

  const log = await sql<any[]>`
    select l.*, p.display_name, coalesce(a.display_name, a.email) as admin_name
      from early_bonus_log l
      join players p on p.id = l.player_id
      left join discord_players dp on dp.player_id = p.id
      left join admins a on a.id = l.admin_id
     where true ${match}
     order by l.id desc limit 50`;

  return (
    <Shell>
      <div className="page-head">
        <div>
          <h1>Early rakeback &amp; lossback</h1>
          <p className="sub">
            What each player has claimed early. All players: <strong>{usd(sum!.rb)}</strong> rakeback (poker),{' '}
            <strong>{usd(sum!.lb)}</strong> lossback (sports).
          </p>
        </div>
        <form className="btn-row">
          <input name="q" aria-label="Search players" defaultValue={q ?? ''} placeholder="Search name or ID…" style={{ width: 200 }} />
          <button type="submit">Search</button>
        </form>
      </div>

      <div className="table-wrap" style={{ marginBottom: 24 }}>
        {players.length === 0 ? (
          <div className="empty">{q ? 'No player matches that search.' : 'No players yet.'}</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Player</th>
                <th>ClubGG</th>
                <th>Sportsbook</th>
                <th style={{ width: 170, textAlign: 'right' }}>Early rakeback (poker)</th>
                <th style={{ width: 170, textAlign: 'right' }}>Early lossback (sports)</th>
                <th style={{ width: 110 }}>Last change</th>
              </tr>
            </thead>
            <tbody>
              {players.map((p) => (
                <tr key={p.id}>
                  <td>
                    <span className="name">{p.display_name ?? '—'}</span>
                    {(p.telegram_username || p.discord_username) && (
                      <div className="mono" style={{ fontSize: 10, color: 'var(--text-faint)' }}>
                        @{p.discord_username ?? p.telegram_username}
                      </div>
                    )}
                  </td>
                  <td className="mono" style={{ fontSize: 12 }}>{p.clubgg ?? <span style={{ color: 'var(--text-faint)' }}>—</span>}</td>
                  <td className="mono" style={{ fontSize: 12 }}>{p.sports ?? <span style={{ color: 'var(--text-faint)' }}>—</span>}</td>
                  <Amount v={p.rb} />
                  <Amount v={p.lb} />
                  <td>{p.updated_at ? <Ago at={p.updated_at} /> : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <h2>Recent changes</h2>
      <div className="table-wrap">
        {log.length === 0 ? (
          <div className="empty">Nothing logged yet. Staff log it in a player&apos;s chat with /addearlyrb 20 or /addearlylb 20.</div>
        ) : (
          <table>
            <thead>
              <tr><th style={{ width: 80 }}>When</th><th>Player</th><th>Type</th><th>Change</th><th>New total</th><th>Staff</th></tr>
            </thead>
            <tbody>
              {log.map((l) => {
                const diff = Number(l.total_after) - Number(l.total_before);
                return (
                  <tr key={l.id}>
                    <td><Ago at={l.created_at} /></td>
                    <td className="name">{l.display_name ?? '—'}</td>
                    <td>{l.kind === 'rakeback' ? 'Rakeback' : 'Lossback'}</td>
                    <td className="mono">{l.action} {diff >= 0 ? '+' : '−'}{usd(Math.abs(diff))}</td>
                    <td className="mono">{usd(l.total_after)}</td>
                    <td>{l.admin_name ?? '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </Shell>
  );
}

function Amount({ v }: { v: number }) {
  return (
    <td className="mono" style={{ textAlign: 'right', color: Number(v) > 0 ? undefined : 'var(--text-faint)' }}>
      {usd(v)}
    </td>
  );
}
