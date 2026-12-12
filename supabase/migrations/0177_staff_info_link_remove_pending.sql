-- Jeff, 2026-12-12: "可以讓有staff information權限的人，去delete user跟link pending user to current user嗎"
-- (目前只有admin在user management可以做). Staff Information (Shop Management) gets:
--   * link a Pending staff name to an existing account  -> link_pending_staff()
--   * remove a Pending staff name                        -> remove_pending_staff()
-- Permanently deleting a user stays in the delete-users Edge Function (it needs the service-role key);
-- that function now accepts the same people (see supabase/functions/delete-users/index.ts).
--
-- "Has Staff Information access" = a per-person override for page shop_management.staff_information if
-- one exists, otherwise the role default (admin, developer, shop_manager). Accountant / training /
-- 2D-code accounts never qualify (accountant is view-only there). The row-level policies on
-- roster_pending_staff / roster_entries / user_stores only let shop_manager+ write, so these run as
-- security definer and do their own store check instead.

create or replace function can_manage_staff_info()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
           (select po.allowed from permission_overrides po
             where po.profile_id = auth.uid() and po.page_key = 'shop_management.staff_information'),
           current_role_key() in ('admin', 'developer', 'shop_manager')
         )
         and exists (select 1 from profiles p where p.id = auth.uid() and p.is_active)
         and current_role_key() not in ('accountant', 'training', 'qr_code_maker');
$$;

-- Same steps User Management's "Link to" used to run from the browser (admin only): every roster entry
-- still keyed by the pending name gets pointed at the real account, the account takes over the pending
-- name's roster position / visibility / display name, and the pending entry is removed. Now scoped to
-- this store's rosters only.
create or replace function link_pending_staff(p_pending_id uuid, p_profile_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pending roster_pending_staff%rowtype;
  v_name text;
begin
  if not can_manage_staff_info() then
    raise exception 'You do not have permission to link pending staff.';
  end if;
  select * into v_pending from roster_pending_staff where id = p_pending_id;
  if not found then
    raise exception 'That pending staff entry no longer exists.';
  end if;
  if not (is_admin() or v_pending.store_id = any (current_store_ids())) then
    raise exception 'You do not have access to that store.';
  end if;
  if not exists (select 1 from user_stores us where us.profile_id = p_profile_id and us.store_id = v_pending.store_id) then
    raise exception 'That account is not on this store.';
  end if;

  v_name := coalesce(nullif(v_pending.roster_display_name, ''), v_pending.display_name);

  update roster_entries e
     set profile_id = p_profile_id
   where e.staff_name_raw = v_name
     and e.profile_id is null
     and e.roster_period_id in (select rp.id from roster_periods rp where rp.store_id = v_pending.store_id);

  update user_stores
     set roster_order = v_pending.roster_order,
         hidden_from_roster = v_pending.hidden_from_roster,
         roster_display_name = coalesce(nullif(v_pending.roster_display_name, ''), roster_display_name)
   where profile_id = p_profile_id and store_id = v_pending.store_id;

  delete from roster_pending_staff where id = p_pending_id;
end;
$$;

create or replace function remove_pending_staff(p_pending_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_store uuid;
begin
  if not can_manage_staff_info() then
    raise exception 'You do not have permission to remove pending staff.';
  end if;
  select store_id into v_store from roster_pending_staff where id = p_pending_id;
  if not found then
    return;
  end if;
  if not (is_admin() or v_store = any (current_store_ids())) then
    raise exception 'You do not have access to that store.';
  end if;
  delete from roster_pending_staff where id = p_pending_id;
end;
$$;

revoke all on function can_manage_staff_info() from public, anon;
revoke all on function link_pending_staff(uuid, uuid) from public, anon;
revoke all on function remove_pending_staff(uuid) from public, anon;
grant execute on function can_manage_staff_info() to authenticated;
grant execute on function link_pending_staff(uuid, uuid) to authenticated;
grant execute on function remove_pending_staff(uuid) to authenticated;
