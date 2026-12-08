-- Item 18, part A: moving the live sync from "Copy of CAMPAIGN OVERVIEW FY26/27" to the official tab.
-- Nothing here changes today's behaviour: the target tab stays the copy tab, and on the copy tab every
-- campaign may write exactly as before. Only once private.settings.sheet_sync_tab names another tab do
-- the per-campaign links decide (fail closed: no link for that tab = never writes, never pulls).

-- 1) Target tab (a setting; sheet_sync_config() already hands every sheet_sync_% key to the function).
insert into private.settings (key, value) values ('sheet_sync_tab', 'Copy of CAMPAIGN OVERVIEW FY26/27')
on conflict (key) do nothing;

create or replace function private.sheet_copy_tab() returns text language sql immutable set search_path = '' as $$
  select 'Copy of CAMPAIGN OVERVIEW FY26/27'::text
$$;
create or replace function private.sheet_tab_norm(t text) returns text language sql immutable set search_path = '' as $$
  select lower(regexp_replace(btrim(coalesce(t, '')), '\s+', ' ', 'g'))
$$;
create or replace function private.sheet_target_tab() returns text language sql stable security definer set search_path = '' as $$
  select coalesce(nullif(btrim((select s.value from private.settings s where s.key = 'sheet_sync_tab')), ''), private.sheet_copy_tab())
$$;

-- 2) Per-campaign switch. A row only counts for the tab it names.
create table if not exists public.campaign_sheet_links (
  campaign_id uuid primary key references public.campaigns(id) on delete cascade,
  tab text not null,
  may_write boolean not null default false,
  sheet_row integer,
  linked_at timestamptz,
  linked_by text,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.campaign_sheet_links enable row level security;
create policy campaign_sheet_links_team_read on public.campaign_sheet_links for select to authenticated using (private.is_team_member());
grant select on public.campaign_sheet_links to authenticated;

-- May this campaign write to (and take edits from) the current target tab?
--  * a link row for the target tab decides;
--  * otherwise only the copy tab is open to every campaign (today's behaviour);
--  * any other tab: no.
create or replace function private.sheet_may_write(p_campaign uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select l.may_write from public.campaign_sheet_links l
      where l.campaign_id = p_campaign and private.sheet_tab_norm(l.tab) = private.sheet_tab_norm(private.sheet_target_tab())),
    private.sheet_tab_norm(private.sheet_target_tab()) = private.sheet_tab_norm(private.sheet_copy_tab()))
$$;

-- For the sheet-sync function (service role only): the target tab and who may use it.
create or replace function public.sheet_sync_links() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'tab', private.sheet_target_tab(),
    'copy_tab', private.sheet_copy_tab(),
    'open', private.sheet_tab_norm(private.sheet_target_tab()) = private.sheet_tab_norm(private.sheet_copy_tab()),
    'allowed', coalesce((select jsonb_agg(l.campaign_id) from public.campaign_sheet_links l
       where l.may_write and private.sheet_tab_norm(l.tab) = private.sheet_tab_norm(private.sheet_target_tab())), '[]'::jsonb),
    'blocked', coalesce((select jsonb_agg(l.campaign_id) from public.campaign_sheet_links l
       where not l.may_write and private.sheet_tab_norm(l.tab) = private.sheet_tab_norm(private.sheet_target_tab())), '[]'::jsonb))
$$;
revoke all on function public.sheet_sync_links() from public, anon, authenticated;
grant execute on function public.sheet_sync_links() to service_role;

-- 3) The queue respects the switch: a campaign that may not write is taken off the queue with a note
--    and never handed to the function. On the copy tab (today) every campaign may write, so this is
--    the same as before.
create or replace function public.claim_sheet_sync(n integer default 20) returns setof public.campaign_sheet_sync
language plpgsql security definer set search_path = '' as $$
begin
  update public.campaign_sheet_sync s
     set due_at = null, cost_only = false,
         sheet_note = 'Not linked to the sheet tab "' || private.sheet_target_tab() || '": this change stays in the OS.',
         sheet_note_at = now()
   where s.due_at <= now() and not private.sheet_may_write(s.campaign_id);
  return query
    update public.campaign_sheet_sync s set due_at = null
     where s.campaign_id in (
       select x.campaign_id from public.campaign_sheet_sync x
        where x.due_at <= now() and private.sheet_may_write(x.campaign_id)
        order by x.due_at limit n for update skip locked)
    returning s.*;
end $$;
revoke all on function public.claim_sheet_sync(integer) from public, anon, authenticated;
grant execute on function public.claim_sheet_sync(integer) to service_role;

-- 4) Safety copies (one row per copied row, whole row as JSON).
create table if not exists public.sheet_move_backups (
  id bigserial primary key,
  label text not null,
  taken_at timestamptz not null default now(),
  source_table text not null,
  source_id text,
  data jsonb not null
);
alter table public.sheet_move_backups enable row level security;
create policy sheet_move_backups_team_read on public.sheet_move_backups for select to authenticated using (private.is_team_member());
grant select on public.sheet_move_backups to authenticated;

-- 5) Read-only copies of whole tabs (live export via the script, or Sam's export file), same shape as
--    overview_snapshot: headers, sections, rows [{row, values, cid?}].
create table if not exists public.sheet_tab_exports (
  id uuid primary key default gen_random_uuid(),
  tab text not null,
  source text not null check (source in ('live_sheet', 'export_file')),
  purpose text not null default 'trial' check (purpose in ('trial', 'link_check', 'freeze', 'final')),
  taken_at timestamptz not null default now(),
  taken_by text,
  header_row integer not null default 2,
  sections jsonb,
  headers jsonb not null,
  rows jsonb not null,
  note text
);
create index if not exists sheet_tab_exports_tab_idx on public.sheet_tab_exports (tab, taken_at desc);
alter table public.sheet_tab_exports enable row level security;
create policy sheet_tab_exports_team_read on public.sheet_tab_exports for select to authenticated using (private.is_team_member());
grant select on public.sheet_tab_exports to authenticated;

-- 6) Trial run before linking a campaign to a row of the official tab: one row per field.
create table if not exists public.sheet_link_review (
  id bigserial primary key,
  campaign_id uuid not null references public.campaigns(id) on delete cascade,
  tab text not null,
  export_id uuid references public.sheet_tab_exports(id) on delete set null,
  source text not null check (source in ('live_sheet', 'export_file')),
  checked_at timestamptz not null default now(),
  match_state text not null check (match_state in ('one', 'none', 'several')),
  sheet_rows integer[] not null default '{}',
  position integer not null default 0,
  field text not null,
  label text not null,
  os_value text,
  sheet_value text,
  differs boolean,
  os_writes boolean not null default true,   -- false = a column the OS never writes (shown for information)
  pick text check (pick in ('os', 'sheet')),
  picked_by text,
  picked_at timestamptz,
  unique (campaign_id, tab, field)
);
alter table public.sheet_link_review enable row level security;
create policy sheet_link_review_team_read on public.sheet_link_review for select to authenticated using (private.is_team_member());
grant select on public.sheet_link_review to authenticated;

-- Sam's choice per field ('os' = the OS value goes into the sheet row, 'sheet' = the sheet value goes
-- into the OS campaign, null = clear). Team only; only rows that differ and that the OS writes.
create or replace function public.sheet_link_review_pick(p_id bigint, p_pick text) returns void
language plpgsql security definer set search_path = '' as $$
declare r public.sheet_link_review;
begin
  if not private.is_team_member() then raise exception 'Sign in as a Stellar team member'; end if;
  if p_pick is not null and p_pick not in ('os', 'sheet') then raise exception 'Pick os or sheet'; end if;
  select * into r from public.sheet_link_review where id = p_id for update;
  if not found then raise exception 'Not found'; end if;
  if not r.os_writes then raise exception 'The OS never writes this column; nothing to pick'; end if;
  if r.differs is not true and p_pick is not null then raise exception 'This field is the same on both sides'; end if;
  if r.field = 'cost' and p_pick = 'sheet' then raise exception 'Campaign Cost always comes from the OS payouts'; end if;
  if r.field = 'campaign_market' and p_pick = 'sheet' then raise exception 'Campaign Market comes from the OS budget split'; end if;
  update public.sheet_link_review
     set pick = p_pick, picked_by = case when p_pick is null then null else lower(auth.jwt() ->> 'email') end,
         picked_at = case when p_pick is null then null else now() end
   where id = p_id;
end $$;
revoke all on function public.sheet_link_review_pick(bigint, text) from public, anon;
grant execute on function public.sheet_link_review_pick(bigint, text) to authenticated;

-- Used by the function's link step: refuse unless the review is complete (exactly one row found,
-- every differing OS-written field picked) and the target tab already is the tab being linked.
create or replace function public.sheet_link_ready(p_campaign uuid, p_tab text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'target_ok', private.sheet_tab_norm(private.sheet_target_tab()) = private.sheet_tab_norm(p_tab),
    'reviewed', exists (select 1 from public.sheet_link_review r where r.campaign_id = p_campaign and private.sheet_tab_norm(r.tab) = private.sheet_tab_norm(p_tab)),
    'live', coalesce(bool_and(r.source = 'live_sheet'), false),
    'one_row', coalesce(bool_and(r.match_state = 'one'), false),
    'sheet_row', min(r.sheet_rows[1]),
    'checked_at', min(r.checked_at),
    'unpicked', count(*) filter (where r.os_writes and r.differs and r.pick is null),
    'picks', coalesce(jsonb_object_agg(r.field, r.pick) filter (where r.pick is not null), '{}'::jsonb))
  from public.sheet_link_review r
  where r.campaign_id = p_campaign and private.sheet_tab_norm(r.tab) = private.sheet_tab_norm(p_tab)
$$;
revoke all on function public.sheet_link_ready(uuid, text) from public, anon, authenticated;
grant execute on function public.sheet_link_ready(uuid, text) to service_role;
