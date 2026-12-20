-- Jeff, 2026-12-21: Staff Information sensitive data is kept 14 days at most, or until payroll has been
-- calculated from OT Portal data and submitted -- whichever comes first. Email, name, phone, date of
-- birth, hire date and roster name are NOT touched.
--
--   Staff Information (profiles / user_documents):
--     * Bank details (name / BSB / account number): 14 days, or earlier when the person is on a submitted
--       payroll sheet that was imported from OT Portal AND PR already holds the same values.
--     * Tax File Number: same rule as bank details.
--     * Address: 14 days, or earlier when the person is on such a submitted sheet.
--     * Uploaded TFN / Super / Parent-consent files: 14 days, or earlier when uploaded before such a submit.
--   Payroll program (payroll_employees): TFN + bank fields cleared once the employee is on a submitted sheet
--   imported from OT Portal (and the data was saved before that submit).
--
-- "Imported from OT Portal" = payroll_calc_sheets.data->'otPortalImport' is set (public/payroll/index.html,
-- ingestParsedStores(..., { fromOtPortal: true })). Sheets submitted before this migration have no such
-- flag, so they do not trigger early deletion; only the 14-day limit applies to them.
--
-- Run order: deploy the app (index.html + retention.js) first, then this file in the Supabase SQL Editor.
-- Preview what would go (read-only) with the queries at the bottom BEFORE running section 3 and 4.

-- ============================================================================
-- 1. Save-time columns / trigger for TFN and Address (bank already has bank_saved_at, migration 0155)
-- ============================================================================
alter table public.profiles add column if not exists tfn_saved_at timestamptz;
alter table public.profiles add column if not exists address_saved_at timestamptz;

-- Existing values start their 14 days now.
update public.profiles set tfn_saved_at = now()
where tfn_saved_at is null and nullif(trim(coalesce(tax_file_number, '')), '') is not null;
update public.profiles set address_saved_at = now()
where address_saved_at is null and nullif(trim(coalesce(address, '')), '') is not null;

create or replace function public.profiles_set_personal_saved_at()
returns trigger
language plpgsql
as $$
begin
  if nullif(trim(coalesce(new.tax_file_number, '')), '') is null then
    new.tfn_saved_at := null;
  elsif tg_op = 'INSERT' or new.tax_file_number is distinct from old.tax_file_number then
    new.tfn_saved_at := now();
  end if;
  if nullif(trim(coalesce(new.address, '')), '') is null then
    new.address_saved_at := null;
  elsif tg_op = 'INSERT' or new.address is distinct from old.address then
    new.address_saved_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists trg_profiles_personal_saved_at on public.profiles;
create trigger trg_profiles_personal_saved_at
before insert or update of address, tax_file_number on public.profiles
for each row execute function public.profiles_set_personal_saved_at();

-- ============================================================================
-- 2. "Has this person been paid?" helpers (only submitted sheets imported from OT Portal count)
-- ============================================================================
create or replace function public.payroll_submitted_at(p_profile uuid)
returns timestamptz
language sql
stable
security definer
set search_path = public
as $$
  select max((cs.data->>'submittedAt')::timestamptz)
  from payroll_calc_sheets cs
  cross join lateral jsonb_each(coalesce(cs.data->'stores', '{}'::jsonb)) as st(k, v)
  cross join lateral jsonb_array_elements(coalesce(st.v->'rows', '[]'::jsonb)) as r
  join payroll_employees pe on pe.data->>'id' = r->>'employeeId'
  where cs.data->>'status' = 'completed'
    and cs.data->>'submittedAt' is not null
    and cs.data->'otPortalImport' is not null
    and pe.data->>'profileId' = p_profile::text;
$$;

create or replace function public.payroll_employee_submitted_at(p_emp_id text)
returns timestamptz
language sql
stable
security definer
set search_path = public
as $$
  select max((cs.data->>'submittedAt')::timestamptz)
  from payroll_calc_sheets cs
  cross join lateral jsonb_each(coalesce(cs.data->'stores', '{}'::jsonb)) as st(k, v)
  cross join lateral jsonb_array_elements(coalesce(st.v->'rows', '[]'::jsonb)) as r
  where cs.data->>'status' = 'completed'
    and cs.data->>'submittedAt' is not null
    and cs.data->'otPortalImport' is not null
    and r->>'employeeId' = p_emp_id;
$$;

revoke all on function public.payroll_submitted_at(uuid) from public, anon, authenticated;
revoke all on function public.payroll_employee_submitted_at(text) from public, anon, authenticated;

-- ============================================================================
-- 3. Staff Information cleanup (replaces the 30-day versions from 0154 / 0155)
-- ============================================================================
create or replace function public.cleanup_expired_bank_details()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update profiles p
  set bank_account_name = null, bsb = null, account_number = null, bank_saved_at = null
  where p.bank_saved_at is not null
    and (
      p.bank_saved_at < now() - interval '14 days'
      or (
        p.bank_saved_at <= public.payroll_submitted_at(p.id)
        and exists (select 1 from payroll_employees pe
                    where pe.data->>'profileId' = p.id::text
                      and trim(coalesce(pe.data->>'bankBsb', '')) = trim(coalesce(p.bsb, ''))
                      and trim(coalesce(pe.data->>'bankAccountNumber', '')) = trim(coalesce(p.account_number, ''))
                      and trim(coalesce(pe.data->>'bankAccountName', '')) = trim(coalesce(p.bank_account_name, '')))
      )
    );
end;
$$;

create or replace function public.cleanup_expired_personal_info()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update profiles p
  set tax_file_number = null, tfn_saved_at = null
  where p.tfn_saved_at is not null
    and (
      p.tfn_saved_at < now() - interval '14 days'
      or (
        p.tfn_saved_at <= public.payroll_submitted_at(p.id)
        and exists (select 1 from payroll_employees pe
                    where pe.data->>'profileId' = p.id::text
                      and trim(coalesce(pe.data->>'tfn', '')) = trim(coalesce(p.tax_file_number, '')))
      )
    );

  update profiles p
  set address = null, address_saved_at = null
  where p.address_saved_at is not null
    and (
      p.address_saved_at < now() - interval '14 days'
      or p.address_saved_at <= public.payroll_submitted_at(p.id)
    );
end;
$$;

create or replace function public.cleanup_expired_user_documents()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids uuid[];
  v_paths text[];
begin
  select array_agg(d.id), array_agg(d.file_path)
    into v_ids, v_paths
  from user_documents d
  where d.uploaded_at < now() - interval '14 days'
     or d.uploaded_at <= public.payroll_submitted_at(d.profile_id);

  if v_ids is null then
    return;
  end if;

  perform cleanup_sr_notify_delete(v_paths);
  delete from user_documents where id = any(v_ids);
end;
$$;

revoke all on function public.cleanup_expired_personal_info() from public, anon, authenticated;

-- 03:45 UTC daily (= 13:45 Brisbane). Documents (03:30) and bank details (03:40) already have their own jobs.
select cron.schedule('personal-info-14-day-cleanup', '45 3 * * *', 'select public.cleanup_expired_personal_info();');

-- ============================================================================
-- 4. Payroll program's own copy (runs AFTER the Staff Information jobs: they need PR's copy to compare with)
-- ============================================================================
create or replace function public.cleanup_payroll_sensitive()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update payroll_employees pe
  set data = pe.data || jsonb_build_object(
        'tfn', '', 'bankAccountName', '', 'bankBsb', '', 'bankAccountNumber', '')
  where (coalesce(pe.data->>'tfn', '') <> ''
      or coalesce(pe.data->>'bankBsb', '') <> ''
      or coalesce(pe.data->>'bankAccountNumber', '') <> ''
      or coalesce(pe.data->>'bankAccountName', '') <> '')
    and pe.updated_at <= public.payroll_employee_submitted_at(pe.data->>'id');
end;
$$;

revoke all on function public.cleanup_payroll_sensitive() from public, anon, authenticated;

-- 03:50 UTC daily (= 13:50 Brisbane).
select cron.schedule('payroll-sensitive-cleanup', '50 3 * * *', 'select public.cleanup_payroll_sensitive();');

-- ============================================================================
-- Preview queries (read-only; run before sections 3 and 4 if you want to see what tomorrow's jobs will remove)
-- ============================================================================
-- select p.first_name, p.last_name, p.tfn_saved_at, p.address_saved_at, p.bank_saved_at,
--        public.payroll_submitted_at(p.id) as last_payroll_submitted
-- from profiles p
-- where p.tfn_saved_at is not null or p.address_saved_at is not null or p.bank_saved_at is not null
-- order by p.last_name;
--
-- select profile_id, doc_type, uploaded_at,
--        uploaded_at < now() - interval '14 days' as over_14_days,
--        uploaded_at <= public.payroll_submitted_at(profile_id) as before_payroll_submit
-- from user_documents order by uploaded_at;
--
-- select pe.data->>'name' as name, pe.updated_at,
--        public.payroll_employee_submitted_at(pe.data->>'id') as last_submitted
-- from payroll_employees pe
-- where coalesce(pe.data->>'tfn','') <> '' or coalesce(pe.data->>'bankBsb','') <> ''
--    or coalesce(pe.data->>'bankAccountNumber','') <> '' or coalesce(pe.data->>'bankAccountName','') <> ''
-- order by 1;
