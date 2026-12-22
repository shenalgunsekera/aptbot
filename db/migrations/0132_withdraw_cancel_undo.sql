-- ↩️ "Back to queue" — the player cancelled a cash-out (/cancelwithdraw), then
-- changed their mind before staff put the chips back on their table.
--
-- Undo the cancel exactly: reverse the escrow refund (wallet → escrow, rake back to
-- the house), give the cash-out its amount back at its ORIGINAL place in the queue,
-- and close the re-load job. Works on a live re-load job (pending / claimed) and on
-- one that was already marked Failed (the money was sitting in their balance).

create or replace function withdraw_cancel_undo(p_order_id uuid, p_admin uuid)
returns jsonb
language plpgsql as $$
declare
  o      loader_orders;
  w      withdraw_requests;
  v_tx   uuid;
  v_new  uuid;
  v_esc  bigint;
  v_paid boolean;
  v_bal  bigint;
  v_need bigint;
begin
  select * into o from loader_orders where id = p_order_id for update;
  if not found then raise exception 'that job no longer exists' using errcode = 'invalid_parameter_value'; end if;
  if o.reason <> 'withdraw.cancel_reload' or o.ref_type <> 'withdraw_request' or o.delta <= 0 then
    raise exception 'only a cancelled cash-out can go back to the queue' using errcode = 'invalid_parameter_value';
  end if;
  if o.status not in ('pending', 'claimed', 'failed') then
    raise exception 'that job is already % — it can''t go back to the queue', o.status using errcode = 'invalid_parameter_value';
  end if;

  select * into w from withdraw_requests where id = o.ref_id for update;
  if not found then raise exception 'that cash-out no longer exists' using errcode = 'invalid_parameter_value'; end if;

  -- The refund this job came from: posted in the same transaction as the job, so
  -- same timestamp. Fall back to the newest un-reversed refund of exactly this size.
  select t.id into v_tx
    from ledger_transactions t
   where t.kind = 'withdraw.cancel_reload' and t.ref_type = 'withdraw_request' and t.ref_id = w.id
     and t.created_at = o.created_at
     and not exists (select 1 from ledger_transactions r where r.kind = 'withdraw.cancel_undo' and r.memo like '%' || t.id::text || '%')
   limit 1;
  if v_tx is null then
    select t.id into v_tx
      from ledger_transactions t
      join ledger_entries e on e.tx_id = t.id
                           and e.account_id = account_of('player_escrow', w.player_id, w.platform_id, w.currency)
     where t.kind = 'withdraw.cancel_reload' and t.ref_type = 'withdraw_request' and t.ref_id = w.id
       and e.amount = -o.delta
       and not exists (select 1 from ledger_transactions r where r.kind = 'withdraw.cancel_undo' and r.memo like '%' || t.id::text || '%')
     order by t.created_at desc
     limit 1;
  end if;
  if v_tx is null then
    raise exception 'could not find the refund for this cancel — fix it by hand in the panel' using errcode = 'invalid_parameter_value';
  end if;

  select -sum(amount) into v_esc from ledger_entries
   where tx_id = v_tx and account_id = account_of('player_escrow', w.player_id, w.platform_id, w.currency);
  if v_esc is distinct from o.delta then
    raise exception 'the refund doesn''t match this job — fix it by hand in the panel' using errcode = 'invalid_parameter_value';
  end if;

  -- Exact mirror of the refund. If they already spent that balance (played it,
  -- cashed it out again) there's nothing to move back — say so instead of failing
  -- at commit on the wallet's never-negative rule.
  select balance into v_bal from accounts
   where id = account_of('player_wallet', w.player_id, w.platform_id, w.currency) for update;
  select amount into v_need from ledger_entries
   where tx_id = v_tx and account_id = account_of('player_wallet', w.player_id, w.platform_id, w.currency);
  if coalesce(v_bal, 0) < coalesce(v_need, 0) then
    raise exception 'their balance only has $% of the $% — it was already used, so this can''t go back to the queue',
      to_char(coalesce(v_bal, 0) / 100.0, 'FM999999990D00'), to_char(v_need / 100.0, 'FM999999990D00')
      using errcode = 'invalid_parameter_value';
  end if;
  v_new := ledger_post('withdraw.cancel_undo', 'withdraw_request', w.id, p_admin,
    'player kept the cash-out — undo of ' || v_tx::text,
    (select jsonb_agg(jsonb_build_object('account_id', account_id, 'amount', -amount))
       from ledger_entries where tx_id = v_tx));

  v_paid := exists (select 1 from fills where withdraw_id = w.id and status <> 'cancelled');

  update withdraw_requests
     set amount           = coalesce(amount, 0) + o.delta,
         gross_amount     = coalesce(gross_amount, 0) + o.delta,
         amount_remaining = coalesce(amount_remaining, 0) + o.delta,
         status           = (case when status in ('cancelled', 'completed')
                                  then (case when v_paid then 'partially_filled' else 'queued' end)
                                  else status::text end)::withdraw_status,
         cancel_requested_at = null,
         cancel_reason       = null,
         completed_at        = null
   where id = w.id
  returning * into w;

  update loader_orders
     set status = 'cancelled', failure_reason = 'player kept the cash-out — back in the queue',
         done_by = p_admin, done_at = now()
   where id = o.id;
  update notifications set status = 'skipped'
   where kind = 'loader.work' and ref_type = 'loader_order' and ref_id = o.id and status = 'pending';

  perform notify_player(w.player_id, 'withdraw.cancel_undone', 'withdraw_request', w.id,
    jsonb_build_object('amount', o.delta, 'total', w.amount_remaining, 'currency', w.currency));
  perform audit(p_admin, 'withdraw.cancel_undo', 'withdraw_request', w.id,
    jsonb_build_object('order_id', o.id, 'amount', o.delta, 'refund_tx', v_tx, 'undo_tx', v_new, 'was', o.status));

  return jsonb_build_object('withdraw_id', w.id, 'amount', o.delta, 'remaining', w.amount_remaining, 'status', w.status);
end $$;
