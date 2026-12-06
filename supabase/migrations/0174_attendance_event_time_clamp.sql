-- Clock in/out: a person's OWN punch can only carry a time from the last 6 hours.
--
-- Jeff, 2026-12-06. Background: a punch's `occurred_at` normally comes from the database default
-- (now()). Since 2026-12-05 the app sends the scan time as `occurred_at` when a request was held
-- up (phone locked / no signal) so the punch keeps the real scan time. The RLS policy "insert own
-- attendance_events" only checks profile_id = auth.uid() and never restricted `occurred_at`, so a
-- modified client could always send any time. This trigger closes that:
--   * someone who can edit attendance logs (admin/developer, or a shop_manager with the
--     can_edit_attendance_logs flag) is not touched — that is the manager "add a missed punch"
--     path, which already leaves a visible audit row in attendance_event_edits;
--   * everyone else: an occurred_at older than 6 hours, or more than 1 minute in the future, is
--     replaced by now() (the punch is still recorded, just at the honest time — never rejected, so
--     nobody loses a real punch);
--   * calls with no signed-in user (SQL Editor, service role, cron) are not touched.
-- The app itself already stops sending a scan time that is older than 6 hours, so normal use never
-- hits the clamp.

create or replace function clamp_attendance_event_time()
returns trigger
language plpgsql
as $$
begin
  if auth.uid() is null then
    return new;
  end if;
  if can_edit_attendance_logs_check() then
    return new;
  end if;
  if new.occurred_at < now() - interval '6 hours'
     or new.occurred_at > now() + interval '1 minute' then
    new.occurred_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists attendance_events_clamp_time on attendance_events;
create trigger attendance_events_clamp_time
  before insert on attendance_events
  for each row execute function clamp_attendance_event_time();
