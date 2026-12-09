-- ═══════════════════════════════════════════════════════════════════════════
-- 0130 — cap how many deposits a club tag takes per day
-- ═══════════════════════════════════════════════════════════════════════════
--
-- A personal Zelle / Venmo used as the club's backup tag gets flagged or banned if
-- it receives too many payments from strangers. Each tag can now carry a daily
-- maximum: payment_methods.club_handle_daily_max for the club account, and a
-- `daily_max` key on a plain-handle tier in handle_tiers.
--
-- "Per day" is a rolling 24 hours. A deposit counts once it is handed the tag
-- (a locked fill reserves the slot) unless it was cancelled or expired unpaid.
-- When a tag is full, club_handle_for hands out 'STAFF' instead (a staff member
-- gives the player a tag from the admin group) until the oldest deposit ages out.

alter table payment_methods
  add column if not exists club_handle_daily_max int
    check (club_handle_daily_max is null or club_handle_daily_max > 0);

create index if not exists fills_club_handle_recent
  on fills (method_id, lower(btrim(payout_handle)), created_at)
  where withdraw_id is null and deposit_id is not null;

-- Deposits handed this tag on this method in the last 24 hours.
create or replace function club_handle_uses_24h(p_method uuid, p_handle text)
returns int language sql stable as $$
  select count(*)::int from fills f
   where f.method_id = p_method
     and f.withdraw_id is null and f.deposit_id is not null
     and lower(btrim(f.payout_handle)) = lower(btrim(p_handle))
     and f.created_at > now() - interval '24 hours'
     and f.status not in ('cancelled', 'expired')
$$;

-- p_cap null/0 = no limit. Full → 'STAFF'.
create or replace function club_handle_capped(p_method uuid, p_handle text, p_cap int)
returns text language sql stable as $$
  select case when coalesce(p_cap, 0) > 0 and club_handle_uses_24h(p_method, p_handle) >= p_cap
              then 'STAFF' else p_handle end
$$;

create or replace function club_handle_for(p_method uuid, p_amount bigint)
returns text language plpgsql stable as $fn$
declare
  m payment_methods;
  t jsonb;
begin
  select * into m from payment_methods where id = p_method;
  if m.handle_tiers is null or jsonb_array_length(coalesce(m.handle_tiers, '[]'::jsonb)) = 0 then
    return club_handle_capped(m.id, m.club_handle, m.club_handle_daily_max);
  end if;
  for t in
    select value from jsonb_array_elements(m.handle_tiers) value
    order by (case when nullif(value->>'up_to', '') is null then null else (value->>'up_to')::bigint end) asc nulls last
  loop
    if nullif(t->>'up_to', '') is null or p_amount <= (t->>'up_to')::bigint then
      if coalesce(nullif(trim(t->>'handle'), ''), '') <> '' then
        return club_handle_capped(m.id, t->>'handle', nullif(t->>'daily_max', '')::int);
      end if;
    end if;
  end loop;
  -- amount fell past every tier → fall back
  return club_handle_capped(m.id, m.club_handle, m.club_handle_daily_max);
end $fn$;
