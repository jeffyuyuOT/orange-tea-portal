-- Jeff, 2026-12-03: "leave 裡新增Manager's leave，admin跟有被設定分店的manager可以看到此分頁並在這可以看到
-- 其他店manager的leave。leave setting裡最下面新增一個區塊是admin才看的到的，是設置可以看到manager's leave的店，
-- 可以選店新增至名單裡。有被加入店的manager才可以看到manager's leave tab跟裡面內容。"
--
-- manager_leave_stores = the shops admin has put on the "can see Manager's leave" list.
--   * A shop_manager whose shops include at least one listed shop may open Leave > Manager's leave.
--   * They then see the leave of every shop_manager that is registered at a listed shop.
--   * Admin / developer always see the tab and every shop's manager leave.
-- leave_requests' own RLS is store-scoped, so the cross-shop read goes through a security definer RPC.

create table if not exists manager_leave_stores (
  store_id uuid primary key references stores(id) on delete cascade,
  added_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

alter table manager_leave_stores enable row level security;

drop policy if exists "read manager_leave_stores" on manager_leave_stores;
create policy "read manager_leave_stores" on manager_leave_stores
  for select
  using (is_admin() or current_role_key() = 'shop_manager');

drop policy if exists "admin write manager_leave_stores" on manager_leave_stores;
create policy "admin write manager_leave_stores" on manager_leave_stores
  for all
  using (is_admin())
  with check (is_admin());

create or replace function can_view_manager_leave()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select is_admin()
    or (
      current_role_key() = 'shop_manager'
      and exists (select 1 from manager_leave_stores m where m.store_id = any (current_store_ids()))
    );
$$;

create or replace function manager_leave_overview(p_from timestamptz, p_to timestamptz)
returns table (
  id uuid,
  profile_id uuid,
  first_name text,
  last_name text,
  roster_display_name text,
  store_id uuid,
  store_name text,
  start_at timestamptz,
  end_at timestamptz,
  has_time boolean,
  reason text
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not can_view_manager_leave() then
    return;
  end if;
  return query
    select l.id, l.profile_id, p.first_name, p.last_name, us.roster_display_name,
           l.store_id, s.name, l.start_at, l.end_at, l.has_time, l.reason
    from leave_requests l
    join profiles p on p.id = l.profile_id
    join stores s on s.id = l.store_id
    left join user_stores us on us.profile_id = l.profile_id and us.store_id = l.store_id
    where l.status = 'active'
      and p.role = 'shop_manager'
      and l.start_at < p_to
      and l.end_at > p_from
      and (is_admin() or l.store_id in (select m.store_id from manager_leave_stores m))
    order by l.start_at;
end;
$$;

revoke all on function can_view_manager_leave() from public, anon;
revoke all on function manager_leave_overview(timestamptz, timestamptz) from public, anon;
grant execute on function can_view_manager_leave() to authenticated;
grant execute on function manager_leave_overview(timestamptz, timestamptz) to authenticated;
