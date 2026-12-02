-- Quarterly check (to-do 14 phase 4, Sam 2026-12-02). At the end of each financial-year quarter (in September,
-- December, March and June) each DRI confirms each of their campaigns that ran in the quarter (or was invoiced in
-- it): no changes / didn't run / stopped early / budget changed / on hold / other. In-app alerts only (no email).
-- Reminders on day 3 and 7, deadline the 10th, recap due for finance on the 11th or as soon as all are answered.
-- An answer NEVER edits the campaign: it only records what the DRI said (the snapshot keeps the money at opening).
--
-- Switch: private.settings 'quarter_check' = 'off' | 'on'. OFF until Sam's OK (the pending note: quarterly
-- reminders wait for the privacy page's team section and Sam's OK) and until the screens exist. The daily job is
-- scheduled but does nothing while the switch is off, and outside the dates above it only looks at open checks.

insert into private.settings (key, value) values ('quarter_check', 'off') on conflict (key) do nothing;

create table if not exists public.quarter_checks (
  id uuid primary key default gen_random_uuid(),
  quarter_start date not null unique,
  quarter_end date not null,
  quarter_label text not null,
  opened_on date not null,
  reminded_1_at timestamptz,
  reminded_2_at timestamptz,
  recap_due_at timestamptz,
  recap_done_at timestamptz,
  recap_done_by text,
  created_at timestamptz not null default now()
);

create table if not exists public.quarter_check_items (
  id uuid primary key default gen_random_uuid(),
  check_id uuid not null references public.quarter_checks(id) on delete cascade,
  campaign_id uuid not null references public.campaigns(id) on delete cascade,
  dri text,
  dri_email text,
  snapshot jsonb not null default '{}'::jsonb,
  answer text check (answer is null or answer in ('no_changes', 'didnt_run', 'stopped_early', 'budget_changed', 'on_hold', 'other')),
  note text check (note is null or length(note) <= 2000),
  answered_by text,
  answered_at timestamptz,
  created_at timestamptz not null default now(),
  unique (check_id, campaign_id),
  constraint quarter_check_items_answered check ((answer is null) = (answered_at is null)),
  constraint quarter_check_items_other_note check (answer is distinct from 'other' or nullif(btrim(note), '') is not null)
);
create index if not exists quarter_check_items_campaign_idx on public.quarter_check_items (campaign_id);
create index if not exists quarter_check_items_open_idx on public.quarter_check_items (dri_email) where answer is null;

alter table public.quarter_checks enable row level security;
alter table public.quarter_check_items enable row level security;
revoke all on public.quarter_checks from anon, authenticated;
revoke all on public.quarter_check_items from anon, authenticated;
grant select on public.quarter_checks to authenticated;
grant select on public.quarter_check_items to authenticated;
create policy "team reads quarter checks" on public.quarter_checks for select to authenticated
  using ((select private.is_team_member()));
create policy "team reads quarter check items" on public.quarter_check_items for select to authenticated
  using ((select private.is_team_member()));
-- Writes only through the RPCs below and the daily job.

-- Mark the recap due (once) and tell finance. p_force = the deadline passed; otherwise only when all are answered.
create or replace function private.quarter_check_maybe_recap(p_check uuid, p_force boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
declare ch public.quarter_checks; n int; n_ok int; n_open int;
begin
  update public.quarter_checks q set recap_due_at = now()
   where q.id = p_check and q.recap_due_at is null and q.recap_done_at is null
     and (p_force or not exists (select 1 from public.quarter_check_items i where i.check_id = q.id and i.answer is null))
  returning * into ch;
  if ch.id is null then return false; end if;
  select count(*), count(*) filter (where answer = 'no_changes'), count(*) filter (where answer is null)
    into n, n_ok, n_open from public.quarter_check_items where check_id = ch.id;
  begin
    perform private.notify((select array_agg(email) from public.team_members where role = 'finance'),
      'quarter_check_recap', null,
      'Quarter check ready: ' || ch.quarter_label,
      concat_ws(' · ', n || ' campaign' || case when n = 1 then '' else 's' end,
                n_ok || ' with no changes',
                case when n - n_ok - n_open > 0 then (n - n_ok - n_open) || ' with changes' end,
                case when n_open > 0 then n_open || ' not answered' end),
      '#/quarter-check', null);
  exception when others then raise warning 'quarter check recap alert: %', sqlerrm;
  end;
  return true;
end $$;

-- Remind each DRI who still has unanswered items (in-app only).
create or replace function private.quarter_check_remind(p_check uuid, p_first boolean)
returns integer language plpgsql security definer set search_path = '' as $$
declare ch public.quarter_checks; r record; sent int := 0;
begin
  select * into ch from public.quarter_checks where id = p_check;
  for r in
    select coalesce(i.dri_email, '') as email, count(*) as n
      from public.quarter_check_items i where i.check_id = p_check and i.answer is null group by 1
  loop
    begin
      sent := sent + private.notify(
        case when r.email = '' then (select array_agg(email) from public.team_members where role = 'admin') else array[r.email] end,
        'quarter_check', null,
        case when p_first then 'Quarter check ' else 'Reminder: quarter check ' end || ch.quarter_label || ': '
          || r.n || ' campaign' || case when r.n = 1 then '' else 's' end || ' to confirm'
          || case when r.email = '' then ' (no DRI)' else '' end,
        'Did each one run as planned? Answer by the 10th.', '#/quarter-check', null);
    exception when others then raise warning 'quarter check reminder: %', sqlerrm;
    end;
  end loop;
  return sent;
end $$;

-- The daily job. Safe to run any day: does nothing while switched off; opens a check only on days 1–10 of
-- Sep/Dec/Mar/Jun (once per quarter, unique quarter_start); reminders and the recap fire once each (guarded by
-- their timestamps), so running it twice on a day changes nothing.
create or replace function private.run_quarter_check(p_today date default ((now() at time zone 'Europe/Copenhagen'))::date)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_mode text := coalesce((select value from private.settings where key = 'quarter_check'), 'off');
  qs date; qe date; v_id uuid; ch record; v_ms date; n_items int := 0;
  opened text; reminded int := 0; recaps int := 0;
begin
  if v_mode <> 'on' then return jsonb_build_object('skipped', 'off'); end if;

  if extract(month from p_today)::int in (3, 6, 9, 12) and extract(day from p_today)::int <= 10 then
    qs := private.fy_quarter_start(p_today);
    qe := (qs + interval '3 months' - interval '1 day')::date;
    insert into public.quarter_checks (quarter_start, quarter_end, quarter_label, opened_on)
    values (qs, qe, private.fy_quarter(qs), p_today)
    on conflict (quarter_start) do nothing
    returning id into v_id;
    if v_id is not null then
      insert into public.quarter_check_items (check_id, campaign_id, dri, dri_email, snapshot)
      select v_id, c.id, c.comms_owner,
             (select t.email from public.team_members t
               where coalesce(t.name, '') <> '' and lower(btrim(t.name)) = lower(btrim(coalesce(c.comms_owner, ''))) limit 1),
             coalesce((select to_jsonb(m) from public.campaign_money m where m.campaign_id = c.id), '{}'::jsonb)
        from public.campaigns c
       where c.status <> 'draft'
         and ((coalesce(c.start_date, (c.created_at at time zone 'Europe/Copenhagen')::date) <= qe
               and coalesce(c.end_date, case when c.status = 'finished' then (c.status_since at time zone 'Europe/Copenhagen')::date end, 'infinity'::date) >= qs)
              or exists (select 1 from public.invoice_money im where im.campaign_id = c.id and im.counts and im.quarter_start = qs))
      on conflict (check_id, campaign_id) do nothing;
      get diagnostics n_items = row_count;
      opened := private.fy_quarter(qs);
      reminded := reminded + private.quarter_check_remind(v_id, true);
    end if;
  end if;

  for ch in select * from public.quarter_checks where recap_due_at is null and recap_done_at is null order by quarter_start loop
    v_ms := date_trunc('month', ch.quarter_end)::date;              -- the 1st of the quarter's last month
    if p_today >= greatest(v_ms + 10, ch.opened_on + 7)             -- the 11th (at least a week after opening)
       or not exists (select 1 from public.quarter_check_items i where i.check_id = ch.id and i.answer is null) then
      if private.quarter_check_maybe_recap(ch.id, true) then recaps := recaps + 1; end if;
    elsif p_today >= greatest(v_ms + 6, ch.opened_on + 4) then      -- day 7
      update public.quarter_checks set reminded_2_at = now(), reminded_1_at = coalesce(reminded_1_at, now())
       where id = ch.id and reminded_2_at is null;
      if found then reminded := reminded + private.quarter_check_remind(ch.id, false); end if;
    elsif p_today >= greatest(v_ms + 2, ch.opened_on + 2) then      -- day 3
      update public.quarter_checks set reminded_1_at = now() where id = ch.id and reminded_1_at is null;
      if found then reminded := reminded + private.quarter_check_remind(ch.id, false); end if;
    end if;
  end loop;

  return jsonb_build_object('opened', opened, 'items', n_items, 'alerts', reminded, 'recaps', recaps);
end $$;
revoke all on function private.run_quarter_check(date) from public, anon, authenticated;
revoke all on function private.quarter_check_maybe_recap(uuid, boolean) from public, anon, authenticated;
revoke all on function private.quarter_check_remind(uuid, boolean) from public, anon, authenticated;

-- RPC: the DRI (or an admin) answers one item. p_answer null clears the answer. Never touches the campaign.
create or replace function public.quarter_check_answer(p_item uuid, p_answer text, p_note text default null)
returns public.quarter_check_items language plpgsql security definer set search_path = '' as $$
declare v_email text := private.signed_in_member(); it public.quarter_check_items; ch public.quarter_checks; v_admin boolean;
begin
  if v_email is null then raise exception 'Please sign in again.' using errcode = '42501'; end if;
  select * into it from public.quarter_check_items where id = p_item for update;
  if not found then raise exception 'That quarter check item doesn''t exist.' using errcode = 'P0001'; end if;
  select * into ch from public.quarter_checks where id = it.check_id;
  if ch.recap_done_at is not null then
    raise exception 'The % check is closed.', ch.quarter_label using errcode = 'P0001';
  end if;
  v_admin := exists (select 1 from public.team_members where email = v_email and role = 'admin');
  if it.dri_email is distinct from v_email and not v_admin then
    raise exception 'Only the campaign''s DRI or an admin can answer this.' using errcode = '42501';
  end if;
  if p_answer is not null and p_answer not in ('no_changes', 'didnt_run', 'stopped_early', 'budget_changed', 'on_hold', 'other') then
    raise exception 'Unknown answer.' using errcode = 'P0001';
  end if;
  if p_answer = 'other' and nullif(btrim(coalesce(p_note, '')), '') is null then
    raise exception 'Add a short note.' using errcode = 'P0001';
  end if;
  update public.quarter_check_items
     set answer = p_answer,
         note = nullif(btrim(coalesce(p_note, '')), ''),
         answered_by = case when p_answer is null then null else v_email end,
         answered_at = case when p_answer is null then null else now() end
   where id = p_item
  returning * into it;
  perform private.quarter_check_maybe_recap(it.check_id, false);
  return it;
end $$;
revoke all on function public.quarter_check_answer(uuid, text, text) from public, anon;
grant execute on function public.quarter_check_answer(uuid, text, text) to authenticated;

-- RPC: finance (or an admin) marks the recap done; the check closes and answers can't change any more.
create or replace function public.quarter_check_close(p_check uuid)
returns public.quarter_checks language plpgsql security definer set search_path = '' as $$
declare v_email text := private.signed_in_member(); ch public.quarter_checks;
begin
  if v_email is null or not exists (select 1 from public.team_members where email = v_email and role in ('admin', 'finance')) then
    raise exception 'Only finance or an admin can close a quarter check.' using errcode = '42501';
  end if;
  update public.quarter_checks set recap_done_at = coalesce(recap_done_at, now()), recap_done_by = coalesce(recap_done_by, v_email),
         recap_due_at = coalesce(recap_due_at, now())
   where id = p_check returning * into ch;
  if ch.id is null then raise exception 'That quarter check doesn''t exist.' using errcode = 'P0001'; end if;
  return ch;
end $$;
revoke all on function public.quarter_check_close(uuid) from public, anon;
grant execute on function public.quarter_check_close(uuid) to authenticated;

-- Daily at 06:35 UTC (after invoice-plan at 06:15). Inert while private.settings.quarter_check = 'off'.
select cron.schedule('quarter-check', '35 6 * * *', 'select private.run_quarter_check()');
