-- 🔒 /lockwithdraw — staff lock a player's cash-outs (e.g. they owe early
-- rakeback / lossback), so night support can't accidentally let one through.
-- While locked the player can't start a cash-out (/withdraw, /withdraw2, panel)
-- and can't add to one already in the queue. /unlockwithdraw clears it.
-- Enforced in the database, so every path (both bots, the panel) obeys it.

alter table players
  add column if not exists withdraw_locked_at  timestamptz,
  add column if not exists withdraw_locked_by  uuid references admins (id),
  add column if not exists withdraw_lock_reason text;

create or replace function player_withdraw_lock(p_player uuid, p_admin uuid, p_lock boolean, p_reason text default null)
returns players
language plpgsql as $$
declare
  pl players;
begin
  select * into pl from players where id = p_player for update;
  if not found then raise exception 'player not found' using errcode = 'invalid_parameter_value'; end if;
  if p_lock and pl.withdraw_locked_at is not null then
    raise exception 'cash-outs are already locked for this player' using errcode = 'invalid_parameter_value';
  end if;
  if not p_lock and pl.withdraw_locked_at is null then
    raise exception 'cash-outs aren''t locked for this player' using errcode = 'invalid_parameter_value';
  end if;

  update players
     set withdraw_locked_at   = case when p_lock then now() end,
         withdraw_locked_by   = case when p_lock then p_admin end,
         withdraw_lock_reason = case when p_lock then nullif(trim(p_reason), '') end
   where id = p_player
  returning * into pl;

  perform audit(p_admin, case when p_lock then 'withdraw.lock' else 'withdraw.unlock' end,
                'player', p_player, jsonb_build_object('reason', nullif(trim(p_reason), '')));
  return pl;
end $$;

create or replace function assert_withdraw_unlocked() returns trigger
language plpgsql as $$
begin
  if exists (select 1 from players where id = new.player_id and withdraw_locked_at is not null) then
    raise exception 'cash-outs are locked on your account right now — message staff in your chat'
      using errcode = 'invalid_parameter_value';
  end if;
  return new;
end $$;

drop trigger if exists withdraw_lock_check on withdraw_requests;
create trigger withdraw_lock_check
  before insert on withdraw_requests
  for each row execute function assert_withdraw_unlocked();

-- Adding to a cash-out raises a 'withdraw.topup' take-off job — block that too.
drop trigger if exists withdraw_topup_lock_check on loader_orders;
create trigger withdraw_topup_lock_check
  before insert on loader_orders
  for each row when (new.reason = 'withdraw.topup')
  execute function assert_withdraw_unlocked();
