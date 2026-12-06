-- Availability is now PER STORE (Jeff, 2026-12-06).
--
-- Why: a person who works at more than one shop has different available times at each
-- (Miles changed Sunnybank to unavailable Mon-Fri and Brisbane One changed too, because
-- availability_days / availability_week_locks only knew the PERSON — migration 0063 made that
-- choice on purpose). Each shop now keeps its own copy, and a change is approved by that
-- shop's approver and checked against that shop's roster only.
--
-- What this migration does
--   1. availability_days + availability_week_locks get store_id.
--   2. Existing data is COPIED to every shop the person belongs to (user_stores + primary shop),
--      so nobody sees a change on day one. People with no shop at all lose their old rows (they
--      cannot appear on any roster, so nothing reads them).
--   3. Unique key / primary key now include store_id.
--   4. RLS: managers read the rows of THEIR shops (store_id = any(current_store_ids())).
--   5. Weekly auto-copy job, decide_schedule_change() and the reminder function are rewritten
--      to work per store.
-- Run the whole file once in the Supabase SQL Editor, BEFORE deploying the matching app code.

begin;

-- 1. columns ---------------------------------------------------------------------------------
alter table availability_days add column if not exists store_id uuid references stores(id) on delete cascade;
alter table availability_week_locks add column if not exists store_id uuid references stores(id) on delete cascade;

-- Old uniqueness (profile, date) / (profile, week) would block the per-store copies below.
do $$
declare c record;
begin
  for c in select conname from pg_constraint where conrelid = 'availability_days'::regclass and contype = 'u' loop
    execute format('alter table availability_days drop constraint %I', c.conname);
  end loop;
  for c in select conname from pg_constraint where conrelid = 'availability_week_locks'::regclass and contype = 'p' loop
    execute format('alter table availability_week_locks drop constraint %I', c.conname);
  end loop;
end $$;

-- 2. copy existing rows to every shop the person belongs to -----------------------------------
-- (No temporary tables: the Supabase SQL Editor may run statements on different connections.
--  `_old_id` remembers which old row a copy came from, and is dropped again below.
--  Safe to run again if an earlier run stopped half-way: only rows with store_id IS NULL are copied.)
alter table availability_days add column if not exists _old_id uuid;

insert into availability_days (profile_id, store_id, week_start_date, entry_date, mode, boundary_time, updated_at, _old_id)
select ad.profile_id, ps.store_id, ad.week_start_date, ad.entry_date, ad.mode, ad.boundary_time, ad.updated_at, ad.id
from availability_days ad
join (
  select profile_id, store_id from user_stores
  union
  select id as profile_id, primary_store_id as store_id from profiles where primary_store_id is not null
) ps on ps.profile_id = ad.profile_id
where ad.store_id is null;

insert into availability_windows (availability_day_id, start_time, end_time)
select nd.id, aw.start_time, aw.end_time
from availability_windows aw
join availability_days nd on nd._old_id = aw.availability_day_id and nd.store_id is not null;

-- the old, shop-less rows (their windows go with them via on delete cascade)
delete from availability_days where store_id is null;
alter table availability_days drop column if exists _old_id;

insert into availability_week_locks (profile_id, store_id, week_start_date, created_at)
select l.profile_id, ps.store_id, l.week_start_date, l.created_at
from availability_week_locks l
join (
  select profile_id, store_id from user_stores
  union
  select id as profile_id, primary_store_id as store_id from profiles where primary_store_id is not null
) ps on ps.profile_id = l.profile_id
where l.store_id is null;
delete from availability_week_locks where store_id is null;

-- 3. constraints ------------------------------------------------------------------------------
alter table availability_days alter column store_id set not null;
alter table availability_week_locks alter column store_id set not null;
alter table availability_days drop constraint if exists availability_days_profile_store_date_key;
alter table availability_days add constraint availability_days_profile_store_date_key unique (profile_id, store_id, entry_date);
alter table availability_week_locks add primary key (profile_id, store_id, week_start_date);
create index if not exists idx_availability_days_profile_store_week on availability_days(profile_id, store_id, week_start_date);
create index if not exists idx_availability_days_store_week on availability_days(store_id, week_start_date);

-- 4. RLS: managers read their own shops' rows --------------------------------------------------
drop policy if exists "read own or managed availability_days" on availability_days;
create policy "read own or managed availability_days" on availability_days
  for select using (
    profile_id = auth.uid()
    or is_admin()
    or (is_manager_or_admin() and store_id = any (current_store_ids()))
  );

drop policy if exists "read own or managed availability_windows" on availability_windows;
create policy "read own or managed availability_windows" on availability_windows
  for select using (
    exists (
      select 1 from availability_days d
      where d.id = availability_windows.availability_day_id
      and (
        d.profile_id = auth.uid()
        or is_admin()
        or (is_manager_or_admin() and d.store_id = any (current_store_ids()))
      )
    )
  );

drop policy if exists "read own or managed availability_week_locks" on availability_week_locks;
create policy "read own or managed availability_week_locks" on availability_week_locks
  for select using (
    profile_id = auth.uid()
    or is_admin()
    or (is_manager_or_admin() and store_id = any (current_store_ids()))
  );

-- 5. weekly auto-copy of locked patterns, now per (person, shop) --------------------------------
create or replace function copy_locked_availability_patterns()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  this_week date := (date_trunc('week', (now() at time zone 'Australia/Brisbane'))::date);
  next_week date := this_week + 7;
  rec record;
  src_day record;
  new_day_id uuid;
  i int;
begin
  for rec in
    select l.profile_id, l.store_id
    from availability_week_locks l
    join profiles p on p.id = l.profile_id
    where p.is_active and l.week_start_date = this_week
  loop
    -- Chain the lock forward onto next week (no-op if it already has its own row).
    insert into availability_week_locks (profile_id, store_id, week_start_date)
    values (rec.profile_id, rec.store_id, next_week)
    on conflict (profile_id, store_id, week_start_date) do nothing;

    for i in 0..6 loop
      -- Never overwrite a next-week day that already has a row for this shop.
      if exists (
        select 1 from availability_days
        where profile_id = rec.profile_id and store_id = rec.store_id and entry_date = next_week + i
      ) then
        continue;
      end if;

      select * into src_day from availability_days
      where profile_id = rec.profile_id and store_id = rec.store_id and entry_date = this_week + i;
      if not found then
        continue; -- no row = "all day available", nothing to copy
      end if;

      insert into availability_days (profile_id, store_id, week_start_date, entry_date, mode, boundary_time)
      values (rec.profile_id, rec.store_id, next_week, next_week + i, src_day.mode, src_day.boundary_time)
      returning id into new_day_id;

      insert into availability_windows (availability_day_id, start_time, end_time)
      select new_day_id, aw.start_time, aw.end_time
      from availability_windows aw
      where aw.availability_day_id = src_day.id;
    end loop;
  end loop;
end;
$$;

-- 6. approvals: apply an approved availability request to ITS OWN shop only -----------------------
create or replace function decide_schedule_change(p_id uuid, p_approve boolean)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  r schedule_change_requests%rowtype;
  d_key text;
  d_val jsonb;
  w jsonb;
  sid text;
  new_day_id uuid;
  msg_id uuid;
  subj text;
  safe_title text;
begin
  select * into r from schedule_change_requests where id = p_id for update;
  if not found then
    raise exception 'Request not found';
  end if;
  if r.status <> 'pending' then
    raise exception 'This request has already been %', r.status;
  end if;
  if not (is_admin() or current_role_key() = 'developer' or r.approver_id = auth.uid()) then
    raise exception 'You are not allowed to decide this request';
  end if;

  if p_approve then
    if r.kind = 'availability' then
      -- Same wipe-and-rewrite the app's saveWeekAvailability() does — for THIS request's store only
      -- (availability is per store since migration 0175).
      delete from availability_windows
      where availability_day_id in (
        select id from availability_days
        where profile_id = r.profile_id and store_id = r.store_id and week_start_date = r.week_start_date
      );
      delete from availability_days
      where profile_id = r.profile_id and store_id = r.store_id and week_start_date = r.week_start_date;

      for d_key, d_val in select key, value from jsonb_each(r.payload -> 'days') loop
        if d_val ->> 'mode' = 'all_available' then
          continue;
        end if;
        insert into availability_days (profile_id, store_id, week_start_date, entry_date, mode, boundary_time)
        values (
          r.profile_id,
          r.store_id,
          r.week_start_date,
          d_key::date,
          d_val ->> 'mode',
          case when d_val ->> 'mode' in ('before', 'after') then nullif(d_val ->> 'boundaryTime', '')::time else null end
        )
        returning id into new_day_id;

        if d_val ->> 'mode' = 'custom' then
          for w in select * from jsonb_array_elements(coalesce(d_val -> 'windows', '[]'::jsonb)) loop
            if coalesce(w ->> 'start', '') <> '' and coalesce(w ->> 'end', '') <> ''
               and (w ->> 'end')::time > (w ->> 'start')::time then
              insert into availability_windows (availability_day_id, start_time, end_time)
              values (new_day_id, (w ->> 'start')::time, (w ->> 'end')::time);
            end if;
          end loop;
        end if;
      end loop;

    elsif r.kind = 'leave_new' then
      for sid in select jsonb_array_elements_text(r.payload -> 'storeIds') loop
        insert into leave_requests (profile_id, store_id, start_at, end_at, reason)
        values (
          r.profile_id,
          sid::uuid,
          (r.payload ->> 'startAt')::timestamptz,
          (r.payload ->> 'endAt')::timestamptz,
          r.payload ->> 'reason'
        );
      end loop;

    elsif r.kind = 'leave_edit' then
      update leave_requests
      set start_at = (r.payload ->> 'startAt')::timestamptz,
          end_at = (r.payload ->> 'endAt')::timestamptz,
          reason = r.payload ->> 'reason'
      where profile_id = r.profile_id
        and status = 'active'
        and id in (select e::uuid from jsonb_array_elements_text(r.payload -> 'ids') e);
    end if;
  end if;

  update schedule_change_requests
  set status = case when p_approve then 'approved' else 'rejected' end,
      decided_by = auth.uid(),
      decided_at = now()
  where id = p_id;

  -- Tell the requester how it went (a real Message, so it also pushes).
  safe_title := replace(replace(r.title, '<', '&lt;'), '>', '&gt;');
  subj := case when p_approve then 'Approved: ' else 'Not approved: ' end || left(r.title, 120);
  insert into messages (store_id, sender_id, sender_name, subject, content_html)
  values (
    r.store_id,
    null,
    'System',
    subj,
    '<p>' || safe_title || case when p_approve then ' — approved. Your change is now in effect.' else ' — your manager did not approve this change, so nothing was changed.' end || '</p>'
  )
  returning id into msg_id;
  insert into message_recipients (message_id, profile_id) values (msg_id, r.profile_id);

  return case when p_approve then 'approved' else 'rejected' end;
end;
$$;

revoke all on function decide_schedule_change(uuid, boolean) from public;
revoke all on function decide_schedule_change(uuid, boolean) from anon;
grant execute on function decide_schedule_change(uuid, boolean) to authenticated;

-- 7. reminder: "has this person entered availability for that week" is now checked for the shop
--    the reminder is about.
create or replace function send_next_week_availability_reminders()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  today date := (now() at time zone 'Australia/Brisbane')::date;
  today_dow smallint := extract(dow from (now() at time zone 'Australia/Brisbane'))::smallint;
  rec record;
  target date;
  subj text;
  msg_id uuid;
begin
  for rec in
    select
      p.id as profile_id,
      s.id as store_id,
      s.availability_cutoff_weekday as cw,
      s.availability_cutoff_time as ct
    from profiles p
    join stores s
      on s.id = coalesce(p.primary_store_id, (select us.store_id from user_stores us where us.profile_id = p.id limit 1))
    where p.is_active
      and p.role not in ('training', 'qr_code_maker', 'accountant')
      and p.join_store_activity
      and s.availability_cutoff_weekday = ((today_dow + 1) % 7)
  loop
    target := today + 8 - ((rec.cw + 6) % 7);
    subj := 'Availability deadline tomorrow: week of ' || to_char(target, 'DD Mon YYYY');

    if exists (
      select 1 from availability_days ad
      where ad.profile_id = rec.profile_id and ad.store_id = rec.store_id and ad.week_start_date = target
    ) then
      continue;
    end if;
    if exists (
      select 1
      from message_recipients mr
      join messages m on m.id = mr.message_id
      where mr.profile_id = rec.profile_id and m.subject = subj and m.sender_id is null
    ) then
      continue;
    end if;

    insert into messages (store_id, sender_id, sender_name, subject, content_html)
    values (
      rec.store_id,
      null,
      'System',
      subj,
      '<p>You haven''t entered your availability for the week of ' || to_char(target, 'DD Mon YYYY')
        || ' yet. The deadline is tomorrow (' || to_char(today + 1, 'Dy DD Mon') || ' at ' || to_char(rec.ct, 'HH12:MI AM')
        || '). After that, any change needs your manager''s approval.</p>'
    )
    returning id into msg_id;

    insert into message_recipients (message_id, profile_id) values (msg_id, rec.profile_id);
  end loop;
end;
$$;

commit;
