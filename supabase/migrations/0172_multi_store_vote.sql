-- Multi-store votes (Jeff, 2026-12-01).
--
-- A vote announcement posted to several stores is N rows (one per store) tied
-- by broadcast_group_id. Until now each store's copy had its own options and
-- its own tally. announcements.vote_scope adds a second mode:
--   'store' : (default, unchanged) every store's copy is its own vote — each
--             store sees only its own results.
--   'multi' : the copies are one vote — everyone sees the COMBINED results of
--             all the stores, and a person who belongs to more than one of
--             those stores can only vote once across all of them.
--
-- How the copies line up: every question / option of a 'multi' vote carries a
-- link_key that is identical across the sibling copies, so "Option A" at
-- store 1 and "Option A" at store 2 are counted together.
--
-- Rule 3 (both modes): once anyone has voted, questions/options are locked
-- (title, content and deadline stay editable) so tallies can't be wiped or
-- silently mismatched.

alter table public.announcements
  add column if not exists vote_scope text not null default 'store';
alter table public.announcements drop constraint if exists announcements_vote_scope_check;
alter table public.announcements
  add constraint announcements_vote_scope_check check (vote_scope in ('store', 'multi'));

alter table public.announcement_vote_questions add column if not exists link_key uuid;
alter table public.announcement_vote_options add column if not exists link_key uuid;
create index if not exists announcement_vote_options_link_key_idx on public.announcement_vote_options(link_key);

-- The announcement ids that make up ONE vote: all siblings of a 'multi' vote,
-- otherwise just the announcement itself.
create or replace function public.vote_group_ids(p_announcement_id uuid)
returns uuid[]
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select array_agg(a2.id)
       from announcements a
       join announcements a2 on a2.broadcast_group_id = a.broadcast_group_id
      where a.id = p_announcement_id
        and a.vote_scope = 'multi'
        and a.broadcast_group_id is not null
        and a2.vote_scope = 'multi'),
    array[p_announcement_id]
  );
$$;

-- Same result shape as before. For a 'multi' vote the counts (and "did I
-- vote") are summed across every sibling copy via link_key.
create or replace function public.get_vote_results(p_announcement_id uuid)
returns table (
  question_id uuid, question_title text, question_max integer, question_sort integer,
  option_id uuid, label text, option_sort integer, vote_count bigint, voted boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_store uuid;
  v_scope text;
  v_group uuid[];
begin
  select store_id, vote_scope into v_store, v_scope from announcements where id = p_announcement_id;
  if v_store is null then raise exception 'Announcement not found'; end if;
  if not (v_store = any (current_store_ids()) or is_admin()) then
    raise exception 'Not authorized for this store';
  end if;
  v_group := vote_group_ids(p_announcement_id);

  return query
  select q.id, q.title, q.max_choices, q.sort_order,
         o.id, o.label, o.sort_order,
         case when v_scope = 'multi' and o.link_key is not null then
           (select count(*) from announcement_votes v
              join announcement_vote_options o2 on o2.id = v.option_id
             where o2.link_key = o.link_key and o2.announcement_id = any (v_group))
         else
           (select count(*) from announcement_votes v where v.option_id = o.id)
         end,
         case when v_scope = 'multi' and o.link_key is not null then
           exists (select 1 from announcement_votes v
                     join announcement_vote_options o2 on o2.id = v.option_id
                    where o2.link_key = o.link_key and o2.announcement_id = any (v_group)
                      and v.profile_id = auth.uid())
         else
           exists (select 1 from announcement_votes v where v.option_id = o.id and v.profile_id = auth.uid())
         end
  from announcement_vote_questions q
  join announcement_vote_options o on o.question_id = q.id
  where q.announcement_id = p_announcement_id
  order by q.sort_order, q.created_at, o.sort_order, o.created_at;
end;
$$;

-- Replaces the caller's ticks. For a 'multi' vote the caller's earlier ticks
-- in EVERY sibling store are cleared first, so someone who belongs to two of
-- the stores still has exactly one vote (stored on the copy they voted from).
create or replace function public.cast_vote(p_announcement_id uuid, p_option_ids uuid[])
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_store uuid;
  v_type text;
  v_deadline timestamptz;
  v_ids uuid[];
  v_bad record;
  v_group uuid[];
begin
  select store_id, announcement_type, vote_deadline
  into v_store, v_type, v_deadline
  from announcements where id = p_announcement_id;
  if v_type is null then raise exception 'Announcement not found'; end if;
  if v_type <> 'vote' then raise exception 'Not a vote announcement'; end if;
  if not (v_store = any (current_store_ids()) or is_admin()) then
    raise exception 'Not authorized for this store';
  end if;
  if v_deadline is not null and now() > v_deadline then
    raise exception 'Voting has closed';
  end if;
  v_group := vote_group_ids(p_announcement_id);

  select coalesce(array_agg(distinct id), '{}') into v_ids
  from announcement_vote_options
  where announcement_id = p_announcement_id and id = any (coalesce(p_option_ids, '{}'));

  select q.title, q.max_choices into v_bad
  from announcement_vote_questions q
  join announcement_vote_options o on o.question_id = q.id
  where o.id = any (v_ids)
  group by q.id, q.title, q.max_choices
  having count(*) > q.max_choices
  limit 1;
  if found then
    raise exception 'You can choose at most % option(s) for "%"', v_bad.max_choices, v_bad.title;
  end if;

  delete from announcement_votes where announcement_id = any (v_group) and profile_id = auth.uid();
  insert into announcement_votes (option_id, announcement_id, profile_id)
  select unnest(v_ids), p_announcement_id, auth.uid();
end;
$$;

-- Single-store editing: now refuses once voting has started, and refuses on a
-- 'multi' vote (those go through set_vote_questions_multi so every store's
-- copy stays identical).
create or replace function public.set_vote_questions(p_announcement_id uuid, p_questions jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_creator uuid;
  v_type text;
  v_scope text;
  q jsonb;
  o jsonb;
  qi integer := 0;
  oi integer;
  v_qid uuid;
  v_oid uuid;
  v_label text;
  v_keep_q uuid[] := '{}';
  v_keep_o uuid[] := '{}';
  v_nopts integer;
begin
  select created_by, announcement_type, vote_scope into v_creator, v_type, v_scope
  from announcements where id = p_announcement_id;
  if v_type is null then raise exception 'Announcement not found'; end if;
  if v_type <> 'vote' then raise exception 'Not a vote announcement'; end if;
  if not (v_creator = auth.uid() or is_admin()) then raise exception 'Not authorized'; end if;
  if v_scope = 'multi' then
    raise exception 'A multiple-stores vote must be edited with set_vote_questions_multi';
  end if;
  if exists (select 1 from announcement_votes where announcement_id = p_announcement_id) then
    raise exception 'Voting has started — questions and options can no longer be changed';
  end if;

  for q in select * from jsonb_array_elements(coalesce(p_questions, '[]'::jsonb)) loop
    select count(*) into v_nopts
    from jsonb_array_elements(coalesce(q->'options', '[]'::jsonb)) x
    where trim(coalesce(x->>'label', '')) <> '';
    if v_nopts = 0 then continue; end if;

    qi := qi + 1;
    v_qid := nullif(q->>'id', '')::uuid;
    if v_qid is not null and exists (
      select 1 from announcement_vote_questions where id = v_qid and announcement_id = p_announcement_id
    ) then
      update announcement_vote_questions
      set title = trim(coalesce(q->>'title', '')),
          max_choices = least(greatest(coalesce((q->>'max')::int, 1), 1), v_nopts),
          sort_order = qi
      where id = v_qid;
    else
      insert into announcement_vote_questions (announcement_id, title, max_choices, sort_order)
      values (p_announcement_id, trim(coalesce(q->>'title', '')),
              least(greatest(coalesce((q->>'max')::int, 1), 1), v_nopts), qi)
      returning id into v_qid;
    end if;
    v_keep_q := v_keep_q || v_qid;

    oi := 0;
    for o in select * from jsonb_array_elements(coalesce(q->'options', '[]'::jsonb)) loop
      v_label := trim(coalesce(o->>'label', ''));
      if v_label = '' then continue; end if;
      oi := oi + 1;
      v_oid := nullif(o->>'id', '')::uuid;
      if v_oid is not null and exists (
        select 1 from announcement_vote_options where id = v_oid and question_id = v_qid
      ) then
        update announcement_vote_options set label = v_label, sort_order = oi where id = v_oid;
      else
        insert into announcement_vote_options (announcement_id, question_id, label, sort_order)
        values (p_announcement_id, v_qid, v_label, oi) returning id into v_oid;
      end if;
      v_keep_o := v_keep_o || v_oid;
    end loop;
  end loop;

  delete from announcement_vote_options
  where announcement_id = p_announcement_id and id <> all (v_keep_o);
  delete from announcement_vote_questions
  where announcement_id = p_announcement_id and id <> all (v_keep_q);
end;
$$;

-- Admin only. (Re)builds the questions/options of EVERY copy of a 'multi'
-- vote from one definition, giving each question/option a link_key shared by
-- all copies. Used both when the vote is first posted (all copies are empty)
-- and when it's edited before anyone has voted. Refuses once any vote exists
-- anywhere in the group.
-- p_questions = [{"title": text, "max": int, "options": [{"label": text}]}]
create or replace function public.set_vote_questions_multi(p_announcement_id uuid, p_questions jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_type text;
  v_scope text;
  v_group uuid[];
  v_keyed jsonb := '[]'::jsonb;
  q jsonb;
  o jsonb;
  v_opts jsonb;
  v_label text;
  v_qkey uuid;
  v_qid uuid;
  v_ann uuid;
  qi integer;
  oi integer;
begin
  if not is_admin() then raise exception 'Not authorized'; end if;
  select announcement_type, vote_scope into v_type, v_scope from announcements where id = p_announcement_id;
  if v_type is null then raise exception 'Announcement not found'; end if;
  if v_type <> 'vote' or v_scope <> 'multi' then raise exception 'Not a multiple-stores vote'; end if;
  v_group := vote_group_ids(p_announcement_id);
  if exists (select 1 from announcement_votes where announcement_id = any (v_group)) then
    raise exception 'Voting has started — questions and options can no longer be changed';
  end if;

  -- One definition with shared keys…
  for q in select * from jsonb_array_elements(coalesce(p_questions, '[]'::jsonb)) loop
    v_opts := '[]'::jsonb;
    for o in select * from jsonb_array_elements(coalesce(q->'options', '[]'::jsonb)) loop
      v_label := trim(coalesce(o->>'label', ''));
      if v_label = '' then continue; end if;
      v_opts := v_opts || jsonb_build_array(jsonb_build_object('label', v_label, 'key', gen_random_uuid()));
    end loop;
    if jsonb_array_length(v_opts) = 0 then continue; end if;
    v_keyed := v_keyed || jsonb_build_array(jsonb_build_object(
      'title', trim(coalesce(q->>'title', '')),
      'max', least(greatest(coalesce((q->>'max')::int, 1), 1), jsonb_array_length(v_opts)),
      'key', gen_random_uuid(),
      'options', v_opts
    ));
  end loop;

  -- …written to every copy.
  delete from announcement_vote_questions where announcement_id = any (v_group);
  foreach v_ann in array v_group loop
    qi := 0;
    for q in select * from jsonb_array_elements(v_keyed) loop
      qi := qi + 1;
      v_qkey := (q->>'key')::uuid;
      insert into announcement_vote_questions (announcement_id, title, max_choices, sort_order, link_key)
      values (v_ann, q->>'title', (q->>'max')::int, qi, v_qkey)
      returning id into v_qid;
      oi := 0;
      for o in select * from jsonb_array_elements(q->'options') loop
        oi := oi + 1;
        insert into announcement_vote_options (announcement_id, question_id, label, sort_order, link_key)
        values (v_ann, v_qid, o->>'label', oi, (o->>'key')::uuid);
      end loop;
    end loop;
  end loop;
end;
$$;

grant execute on function public.vote_group_ids(uuid) to authenticated;
grant execute on function public.get_vote_results(uuid) to authenticated;
grant execute on function public.cast_vote(uuid, uuid[]) to authenticated;
grant execute on function public.set_vote_questions(uuid, jsonb) to authenticated;
grant execute on function public.set_vote_questions_multi(uuid, jsonb) to authenticated;
