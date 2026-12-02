-- Did it run? (to-do 14, Sam 2026-12-02): "Didn't run" is a result on a campaign, not a status.
-- campaigns.outcome: ran | didnt_run | stopped_early (null = not answered). Meant for Finished campaigns, but it
-- may be set while a campaign is still Active (the "did it run?" question is asked 3 weeks after the end date).
-- campaigns.status_since: when the status last changed (BEFORE trigger), used by "on hold 60+ days".
-- Neither column is in the Overview sheet: both are added to the sheet sync's quiet list, so editing only them
-- never queues a sheet push. The existing quiet fields (wrapup, retainer_*) stay.

alter table public.campaigns add column if not exists outcome text;
alter table public.campaigns add column if not exists status_since timestamptz;
alter table public.campaigns add constraint campaigns_outcome_check
  check (outcome is null or outcome in ('ran', 'didnt_run', 'stopped_early'));

create or replace function private.campaigns_status_since()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.status_since := coalesce(new.status_since, now());
  elsif new.status is distinct from old.status then
    new.status_since := now();
  end if;
  return new;
end $$;
create trigger campaigns_status_since before insert or update of status on public.campaigns
  for each row execute function private.campaigns_status_since();

-- The sheet sync's quiet list, now with outcome and status_since (keep wrapup + retainer_* when replacing this).
create or replace function private.queue_sheet_sync_campaign()
returns trigger language plpgsql security definer set search_path = '' as $function$
declare
  n jsonb; o jsonb;
  quiet constant text[] := array['wrapup', 'retainer_amount', 'retainer_day', 'retainer_until', 'outcome', 'status_since'];
begin
  if tg_op = 'UPDATE' then
    n := to_jsonb(new); o := to_jsonb(old);
    if exists (select 1 from unnest(quiet) k where n -> k is distinct from o -> k)
       and (n - quiet - 'updated_at') = (o - quiet - 'updated_at') then
      return null;
    end if;
  end if;
  insert into public.campaign_sheet_sync (campaign_id, due_at, cost_only) values (new.id, now() + interval '5 seconds', false)
  on conflict (campaign_id) do update set due_at = now() + interval '5 seconds', attempts = 0, cost_only = false;
  return null;
end $function$;

-- Log outcome changes in the campaign history too (the existing edit log doesn't know this column).
create or replace function private.log_campaign_outcome()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  begin
    if new.outcome is distinct from old.outcome then
      insert into public.campaign_activity (campaign_id, actor, kind, detail)
      values (new.id, private.actor_email(), 'edit', jsonb_build_object('fields', jsonb_build_array('result'), 'outcome', new.outcome));
    end if;
  exception when others then raise warning 'campaign outcome log: %', sqlerrm;
  end;
  return null;
end $$;
create trigger campaigns_log_outcome after update of outcome on public.campaigns
  for each row execute function private.log_campaign_outcome();

-- Back-fill status_since: the last logged change to the current status, else updated_at (conservative: the
-- "on hold 60+ days" flag can only show late, never early). The two triggers that would touch updated_at or
-- queue a sheet push are switched off for this one statement only (same transaction).
alter table public.campaigns disable trigger campaigns_updated_at;
alter table public.campaigns disable trigger campaigns_sheet_sync;
update public.campaigns c
   set status_since = coalesce(
     (select max(a.at) from public.campaign_activity a
       where a.campaign_id = c.id and a.kind = 'edit' and a.detail ->> 'status' = c.status),
     c.updated_at, c.created_at)
 where c.status_since is null;
alter table public.campaigns enable trigger campaigns_updated_at;
alter table public.campaigns enable trigger campaigns_sheet_sync;

alter table public.campaigns alter column status_since set default now();

create index if not exists campaigns_status_since_idx on public.campaigns (status, status_since);
