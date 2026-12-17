-- ═══════════════════════════════════════════════════════════════════════════
-- 0131 — early rakeback / early lossback claimed by players
-- ═══════════════════════════════════════════════════════════════════════════
--
-- Players sometimes claim part of their rakeback (poker) or lossback (sports)
-- before it is paid out. Staff log it from the player's chat (/addearlyrb,
-- /subtractearlyrb, /setearlyrb, /resetearlyrb and the …lb twins) and the panel
-- shows each player's running totals. This is bookkeeping only: it never touches
-- a deposit, a cash-out or a balance.
--
-- early_bonus_totals is the current figure; early_bonus_log is every change, with
-- who made it. source_ref is the chat message / interaction that asked, so a
-- redelivered Telegram update can't count twice.

create table if not exists early_bonus_totals (
  player_id   uuid not null references players(id) on delete cascade,
  kind        text not null check (kind in ('rakeback', 'lossback')),
  total       bigint not null default 0 check (total >= 0),
  updated_at  timestamptz not null default now(),
  primary key (player_id, kind)
);

create table if not exists early_bonus_log (
  id            bigint generated always as identity primary key,
  player_id     uuid not null references players(id) on delete cascade,
  kind          text not null check (kind in ('rakeback', 'lossback')),
  action        text not null check (action in ('add', 'subtract', 'set', 'reset')),
  total_before  bigint not null,
  total_after   bigint not null,
  admin_id      uuid references admins(id),
  source_ref    text unique,
  created_at    timestamptz not null default now()
);
create index if not exists early_bonus_log_player on early_bonus_log (player_id, created_at desc);

create or replace function early_bonus_apply(
  p_player uuid, p_kind text, p_action text, p_amount bigint, p_admin uuid, p_source text default null
) returns early_bonus_log language plpgsql as $$
declare
  v_before bigint;
  v_after  bigint;
  l        early_bonus_log;
begin
  if p_action in ('add', 'subtract') and coalesce(p_amount, 0) <= 0 then
    raise exception 'the amount has to be more than zero' using errcode = 'invalid_parameter_value';
  end if;
  if p_action = 'set' and (p_amount is null or p_amount < 0) then
    raise exception 'the amount can''t be negative' using errcode = 'invalid_parameter_value';
  end if;

  insert into early_bonus_totals (player_id, kind) values (p_player, p_kind)
  on conflict do nothing;
  -- The row lock makes two staff logging at once queue up instead of losing one.
  select total into v_before from early_bonus_totals
   where player_id = p_player and kind = p_kind for update;

  -- Same message delivered again → hand back what it did the first time.
  if p_source is not null then
    select * into l from early_bonus_log where source_ref = p_source;
    if found then return l; end if;
  end if;

  v_after := case p_action
    when 'add'      then v_before + p_amount
    when 'subtract' then v_before - p_amount
    when 'set'      then p_amount
    when 'reset'    then 0 end;
  if v_after < 0 then
    raise exception 'that''s more than their early % — it''s only $% right now',
      p_kind, to_char(v_before / 100.0, 'FM999,999,990.00')
      using errcode = 'invalid_parameter_value';
  end if;

  update early_bonus_totals set total = v_after, updated_at = now()
   where player_id = p_player and kind = p_kind;
  insert into early_bonus_log (player_id, kind, action, total_before, total_after, admin_id, source_ref)
  values (p_player, p_kind, p_action, v_before, v_after, p_admin, p_source)
  returning * into l;
  perform audit(p_admin, 'early_' || p_kind || '.' || p_action, 'player', p_player,
    jsonb_build_object('before', v_before, 'after', v_after));
  return l;
end $$;
