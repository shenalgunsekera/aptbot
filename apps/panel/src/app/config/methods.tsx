'use client';

import { Fragment, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { upsertMethod, deleteMethod } from '../../lib/actions';

export function MethodsEditor({ methods }: { methods: any[] }) {
  const [editing, setEditing] = useState<string | null>(null);

  return (
    <>
      <div className="table-wrap" style={{ marginBottom: 12 }}>
        <table>
          <thead>
            <tr>
              <th>Method</th>
              <th style={{ width: 70 }}>Currency</th>
              <th style={{ width: 110 }}>Tier</th>
              <th style={{ width: 130 }}>Bounds</th>
              <th style={{ width: 110 }}>Processor fee</th>
              <th>Backstop handle</th>
              <th style={{ width: 70 }}>On</th>
              <th style={{ width: 120 }}></th>
            </tr>
          </thead>
          <tbody>
            {methods.map((m) => (
              <Fragment key={m.id}>
                <tr>
                  <td>
                    <strong>{m.name}</strong>
                    <div className="mono" style={{ fontSize: 10, color: 'var(--text-faint)' }}>{m.code}</div>
                    <span className={`badge ${m.settlement === 'p2p' ? 'ok' : 'muted'}`} style={{ marginTop: 2 }}>
                      {m.settlement === 'p2p' ? '👥 P2P' : '🏦 club'}
                    </span>
                    {m.split_eligible && <span className="badge accent" style={{ marginTop: 2, marginLeft: 4 }}>🔀 split</span>}
                  </td>
                  <td className="mono">{m.currency}</td>
                  <td>
                    <span className={`badge ${m.reversibility === 'irreversible' ? 'ok' : 'warn'}`}>
                      {m.reversibility === 'irreversible' ? '⚡ instant' : '🕒 holds'}
                    </span>
                  </td>
                  <td className="mono" style={{ fontSize: 11 }}>
                    {m.min_amount ? (m.min_amount / 100).toFixed(2) : '—'} – {m.max_amount ? (m.max_amount / 100).toFixed(2) : '—'}
                  </td>
                  <td className="mono" style={{ fontSize: 11 }}>
                    {(m.processor_fee_bps / 100).toFixed(2)}% + {(m.processor_fee_flat / 100).toFixed(2)}
                  </td>
                  <td className="mono" style={{ fontSize: 11 }}>
                    {m.club_handle ?? <span className="badge muted">not set</span>}
                    {m.club_handle && m.club_handle_daily_max && (
                      <div style={{ color: usesOf(m, m.club_handle) >= m.club_handle_daily_max ? 'var(--red, #c0392b)' : 'var(--text-faint)' }}>
                        {usesOf(m, m.club_handle)}/{m.club_handle_daily_max} today
                      </div>
                    )}
                  </td>
                  <td>
                    <span className={`badge ${m.enabled ? 'ok' : 'muted'}`}>{m.enabled ? 'on' : 'off'}</span>
                  </td>
                  <td>
                    <div className="btn-row">
                      <button className="sm" onClick={() => setEditing(editing === m.id ? null : m.id)}>
                        {editing === m.id ? 'Close' : 'Edit'}
                      </button>
                      <DeleteMethodButton id={m.id} name={m.name} />
                    </div>
                  </td>
                </tr>
                {editing === m.id && (
                  <tr>
                    <td colSpan={8} style={{ padding: 0, background: 'var(--surface-2)' }}>
                      <div style={{ padding: 18 }}>
                        <MethodForm method={m} onDone={() => setEditing(null)} />
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      {editing === 'new' ? (
        <MethodForm method={null} onDone={() => setEditing(null)} />
      ) : (
        <button onClick={() => setEditing('new')}>+ Add payment method</button>
      )}
    </>
  );
}

function DeleteMethodButton({ id, name }: { id: string; name: string }) {
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<string | null>(null);
  const router = useRouter();
  return (
    <>
      <button
        className="sm danger"
        disabled={pending}
        onClick={() => {
          if (!confirm(`Delete ${name}? If it has history it will be disabled instead.`)) return;
          start(async () => {
            const r = await deleteMethod(id);
            setMsg(r.ok ? (r.message ?? 'Done.') : r.error);
            if (r.ok) router.refresh();
          });
        }}
      >
        {pending ? '…' : 'Delete'}
      </button>
      {msg && <span className="mono" style={{ fontSize: 10 }}>{msg}</span>}
    </>
  );
}

function MethodForm({ method, onDone }: { method: any | null; onDone?: () => void }) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();

  return (
    <form
      className="card"
      style={{ marginBottom: 12 }}
      onSubmit={(e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const patch: Record<string, unknown> = { id: method?.id };
        for (const [k, v] of fd.entries()) {
          const s = String(v);
          if (NUM.has(k)) patch[k] = s === '' ? null : Number(s);
          else if (k === 'enabled' || k === 'split_eligible' || k === 'allow_skip_payee') patch[k] = s === 'on';
          else patch[k] = s === '' ? null : s;
        }
        if (!fd.has('enabled')) patch.enabled = false;
        if (!fd.has('split_eligible')) patch.split_eligible = false;
        if (!fd.has('allow_skip_payee')) patch.allow_skip_payee = false;

        setMsg(null);
        start(async () => {
          const r = await upsertMethod(patch);
          setMsg(r.ok ? { ok: true, text: r.message ?? 'Saved.' } : { ok: false, text: r.error });
          if (r.ok) { router.refresh(); onDone?.(); }   // pull new values in and close
        });
      }}
    >
      <h2 style={{ marginTop: 0 }}>{method ? `Edit ${method.name}` : 'New payment method'}</h2>

      <div className="field-row">
        <div className="field">
          <label htmlFor="name">Display name</label>
          <input id="name" name="name" defaultValue={method?.name} required />
        </div>
        {!method && (
          <div className="field">
            <label htmlFor="code">Code</label>
            <input id="code" name="code" placeholder="usdt_trc20" required />
            <div className="field-hint">Permanent — historical rows reference it.</div>
          </div>
        )}
        <div className="field">
          <label htmlFor="currency">Currency</label>
          <input id="currency" name="currency" defaultValue={method?.currency ?? 'USD'} maxLength={3} required />
        </div>
      </div>

      <div className="field">
        <label htmlFor="reversibility">Reversibility tier</label>
        <select id="reversibility" name="reversibility" defaultValue={method?.reversibility ?? 'irreversible'}>
          <option value="irreversible">Irreversible — crypto, cash. No hold; chips release on confirmation.</option>
          <option value="reversible">Reversible — card, PayPal, bank. Holds before release.</option>
        </select>
        <div className="field-hint">
          Get this right. Marking a chargeback-able method as irreversible removes the only
          defence you have against a depositor pulling their money back after taking the chips.
        </div>
      </div>

      <div className="field">
        <label htmlFor="settlement">Settlement</label>
        <select id="settlement" name="settlement" defaultValue={method?.settlement ?? 'club'}>
          <option value="p2p">Peer-to-peer — matched to a cash-out.</option>
          <option value="club">Company-settled — you pay / receive from your own account.</option>
        </select>
        <div className="field-hint">
          <strong>Peer-to-peer</strong>: a deposit is matched to a waiting cash-out (FIFO) and the
          depositor pays that player directly, using the amount tiers below. Set a club account /
          backstop for when nobody is queued. <strong>Company-settled</strong>: every deposit goes to
          your club account and each cash-out is paid by an admin.
        </div>
      </div>

      <div className="field-row">
        <DollarField name="min_amount" label="Min ($)" def={method?.min_amount ?? null} />
        <DollarField name="max_amount" label="Max ($)" def={method?.max_amount ?? null} />
        <DollarField name="amount_step" label="Step ($)" def={method?.amount_step ?? null}
                     hint="Amounts must be whole multiples of this. Blank = use the global step." />
      </div>
      <div className="field-row">
        <div className="field">
          <label htmlFor="hold_seconds">Hold override (secs)</label>
          <input id="hold_seconds" name="hold_seconds" type="number" defaultValue={method?.hold_seconds ?? ''} />
        </div>
      </div>

      <div className="field-row">
        <div className="field">
          <label htmlFor="processor_fee_bps">Processor fee (bps)</label>
          <input id="processor_fee_bps" name="processor_fee_bps" type="number"
                 defaultValue={method?.processor_fee_bps ?? 0} />
          <div className="field-hint">PayPal ≈ 349 (3.49%)</div>
        </div>
        <DollarField name="processor_fee_flat" label="Processor fee flat ($)" def={method?.processor_fee_flat ?? 0} />
      </div>

      <div className="field">
        <label htmlFor="club_handle">Club account (where money goes/comes from)</label>
        <input id="club_handle" name="club_handle" defaultValue={method?.club_handle ?? ''} />
        <div className="field-hint">
          ⚠️ Where a depositor pays YOU when nobody is in the queue. Triple-check it — this string
          is shown to players and real money is sent to it. Leave blank to refuse unmatched
          deposits on this method entirely.
        </div>
      </div>

      <div className="field">
        <label htmlFor="club_handle_daily_max">Club account — max deposits per day</label>
        <input id="club_handle_daily_max" name="club_handle_daily_max" type="number" min="1" step="1"
               defaultValue={method?.club_handle_daily_max ?? ''} placeholder="no limit" style={{ width: 120 }} />
        <div className="field-hint">
          Stops a personal account getting flagged for too many payments. Once it has taken this many in
          the last 24 hours, players get <strong>Staff Provide</strong> instead (staff send them a tag) until the
          oldest one ages out.
          {method?.club_handle && <> Last 24h: <strong>{usesOf(method, method.club_handle)}</strong>.</>}
        </div>
      </div>

      <div className="field">
        <label htmlFor="withdraw_payout_mode">Withdrawal payout (company-settled)</label>
        <select id="withdraw_payout_mode" name="withdraw_payout_mode"
                defaultValue={method?.withdraw_payout_mode ?? 'admin_paid'}>
          <option value="admin_paid">Admin pays &amp; uploads a screenshot</option>
          <option value="request">Money request — the player requests, an admin approves</option>
        </select>
        <div className="field-hint">
          How a cash-out on this method is settled by an admin. Only used for{' '}
          <strong>Company-settled</strong> methods — a <em>Peer-to-peer</em> cash-out joins the
          matching queue and is paid by a depositor, so this is ignored there.
        </div>
      </div>

      <TiersEditor initial={method?.handle_tiers ?? null} uses={method?.uses_24h ?? {}} />

      <div className="field-row">
        <div className="field">
          <label htmlFor="handle_hint">Handle hint (shown to withdrawers)</label>
          <input id="handle_hint" name="handle_hint" defaultValue={method?.handle_hint ?? ''}
                 placeholder="your USDT TRC-20 address (starts with T)" />
        </div>
        <div className="field">
          <label htmlFor="handle_pattern">Handle regex (optional)</label>
          <input id="handle_pattern" name="handle_pattern" defaultValue={method?.handle_pattern ?? ''} />
          <div className="field-hint">Catches typos, not fraud.</div>
        </div>
        <div className="field">
          <label htmlFor="sort_order">Sort order</label>
          <input id="sort_order" name="sort_order" type="number" defaultValue={method?.sort_order ?? 0} />
        </div>
      </div>

      <div className="field">
        <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <input type="checkbox" name="enabled" defaultChecked={method?.enabled ?? true} />
          Enabled — shown to players
        </label>
      </div>

      <div className="field">
        <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <input type="checkbox" name="split_eligible" defaultChecked={method?.split_eligible ?? false} />
          Split-eligible — can be one half of a <strong>/withdraw2</strong> split cash-out
        </label>
        <div className="field-hint">
          Only peer-to-peer methods work in a split (a shared pool filled by whoever deposits).
          Turn this on for the methods you want players to combine — e.g. Venmo and Zelle.
        </div>
      </div>

      <div className="field">
        <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <input type="checkbox" name="allow_skip_payee" defaultChecked={method?.allow_skip_payee ?? false} />
          Allow “can’t send → next tag” — depositor can swap to the next payee in line
        </label>
        <div className="field-hint">
          If a depositor can’t send to the tag they were given, a button hands the slice back and gives
          them the next queued payee (or the club backstop). Peer-to-peer only; capped at 3 swaps per deposit.
        </div>
      </div>

      {msg && <div className={`alert ${msg.ok ? 'ok' : 'err'}`}>{msg.text}</div>}
      <div className="btn-row">
        <button type="submit" className="primary" disabled={pending}>
          {pending ? 'Saving…' : 'Save method'}
        </button>
        {onDone && <button type="button" className="ghost" onClick={onDone}>Cancel</button>}
      </div>
    </form>
  );
}

/** Amount-based deposit handles. Each row: "up to $X → handle". A deposit uses the
 *  first row whose ceiling is >= the amount; blank ceiling = "everything above".
 *  Serializes to a hidden input (cents) that the form submits as handle_tiers. */
type TierTarget = 'handle' | 'peerpay' | 'stripe' | 'staff';
type TierRow = { up_to: string; target: TierTarget; handle: string; backupKind: 'handle' | 'staff'; backup: string; daily_max: string };

/** Deposits a tag was handed in the last 24h (config page's uses_24h). */
function usesOf(method: any, handle: string): number {
  return Number(method?.uses_24h?.[handle.trim().toLowerCase()] ?? 0);
}

function tierFromInitial(t: { up_to: number | null; handle: string; backup?: string; daily_max?: number }): TierRow {
  const target: TierTarget =
    t.handle === 'PEERPAY' ? 'peerpay' : t.handle === 'STRIPE' ? 'stripe' : t.handle === 'STAFF' ? 'staff' : 'handle';
  return {
    up_to: t.up_to == null ? '' : String(t.up_to / 100),
    target,
    handle: target === 'handle' ? (t.handle ?? '') : '',
    backupKind: t.backup === 'STAFF' ? 'staff' : 'handle',
    backup: t.backup && t.backup !== 'STAFF' ? t.backup : '',
    daily_max: t.daily_max ? String(t.daily_max) : '',
  };
}

function TiersEditor({ initial, uses }: { initial: Array<{ up_to: number | null; handle: string; backup?: string; daily_max?: number }> | null; uses: Record<string, number> }) {
  const [tiers, setTiers] = useState<TierRow[]>((initial ?? []).map(tierFromInitial));

  const set = (i: number, patch: Partial<TierRow>) =>
    setTiers((ts) => ts.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  const serialized = JSON.stringify(
    tiers
      .filter((t) => (t.target === 'handle' ? t.handle.trim() : true))
      .map((t) => {
        const up_to = t.up_to.trim() === '' ? null : Math.round(parseFloat(t.up_to) * 100);
        if (t.target === 'peerpay') {
          const backup = t.backupKind === 'staff' ? 'STAFF' : t.backup.trim();
          return { up_to, handle: 'PEERPAY', ...(backup ? { backup } : {}) };
        }
        if (t.target === 'stripe') return { up_to, handle: 'STRIPE' };
        if (t.target === 'staff') return { up_to, handle: 'STAFF' };
        const daily_max = parseInt(t.daily_max, 10);
        return { up_to, handle: t.handle.trim(), ...(daily_max > 0 ? { daily_max } : {}) };
      }),
  );

  return (
    <div className="field">
      <label>Amount-based deposit handles (optional)</label>
      <div className="field-hint">
        Route the deposit by amount — e.g. <em>Up to $300 → @dvbdvb77</em>, then a blank-amount row for
        everything above. A deposit uses the first row whose limit is ≥ the amount. Targets:
        <em> Handle</em> (a tag/address), <em>PeerPay</em>, <em>Stripe</em> (card / Apple Pay link), or
        <em> Staff Provide</em> (a staff member sends the player a handle from the admin group). Leave
        empty to always use the single club account above.
      </div>
      {tiers.map((t, i) => (
        <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>Up to $</span>
          <input value={t.up_to} onChange={(e) => set(i, { up_to: e.target.value })} placeholder="no limit" style={{ width: 78 }} />
          <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>→</span>
          <select value={t.target} onChange={(e) => set(i, { target: e.target.value as TierTarget })} style={{ width: 118 }}>
            <option value="handle">Handle</option>
            <option value="peerpay">PeerPay</option>
            <option value="stripe">Stripe</option>
            <option value="staff">Staff Provide</option>
          </select>
          {t.target === 'handle' && (
            <>
              <input value={t.handle} onChange={(e) => set(i, { handle: e.target.value })} placeholder="@handle / address" style={{ flex: 1, minWidth: 150 }} />
              <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>max/day</span>
              <input value={t.daily_max} onChange={(e) => set(i, { daily_max: e.target.value.replace(/\D/g, '') })} placeholder="∞" style={{ width: 52 }}
                     title="Once this tag has taken this many deposits in 24h, players get Staff Provide instead" />
              {t.handle.trim() && (
                <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>
                  {uses[t.handle.trim().toLowerCase()] ?? 0} today
                </span>
              )}
            </>
          )}
          {t.target === 'peerpay' && (
            <>
              <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>backup:</span>
              <select value={t.backupKind} onChange={(e) => set(i, { backupKind: e.target.value as 'handle' | 'staff' })} style={{ width: 110 }}>
                <option value="handle">Handle/Link</option>
                <option value="staff">Staff Provide</option>
              </select>
              {t.backupKind === 'handle' && (
                <input value={t.backup} onChange={(e) => set(i, { backup: e.target.value })} placeholder="backup tag / link" style={{ flex: 1, minWidth: 120 }} />
              )}
            </>
          )}
          <button type="button" className="sm ghost" onClick={() => setTiers((ts) => ts.filter((_, j) => j !== i))}>✕</button>
        </div>
      ))}
      <button type="button" className="sm" style={{ marginTop: 6 }}
              onClick={() => setTiers((ts) => [...ts, { up_to: '', target: 'handle', handle: '', backupKind: 'handle', backup: '', daily_max: '' }])}>
        + Add tier
      </button>
      <input type="hidden" name="handle_tiers" value={serialized} />
    </div>
  );
}

const NUM = new Set(['min_amount', 'max_amount', 'amount_step', 'hold_seconds', 'processor_fee_bps', 'processor_fee_flat', 'sort_order', 'club_handle_daily_max']);

/** A money field shown in DOLLARS but submitted (via a hidden input) in cents,
 *  so nothing downstream changes — the name stays in NUM and reads the cents. */
function DollarField({ name, label, def, hint }: { name: string; label: string; def: number | null; hint?: string }) {
  const [val, setVal] = useState<string>(def != null ? String(Number(def) / 100) : '');
  const cents = val.trim() === '' ? '' : String(Math.round(parseFloat(val) * 100));
  return (
    <div className="field">
      <label htmlFor={name}>{label}</label>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ color: 'var(--text-faint)', fontWeight: 600 }}>$</span>
        <input id={name} type="number" min="0" step="0.01" value={val} onChange={(e) => setVal(e.target.value)} style={{ flex: 1 }} />
      </div>
      <input type="hidden" name={name} value={cents} />
      {hint && <div className="field-hint">{hint}</div>}
    </div>
  );
}
