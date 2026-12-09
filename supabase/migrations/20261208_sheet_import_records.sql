-- Item 18, part B: read-only campaign records from the Campaign Overview sheet ("CAMPAIGN OVERVIEW 2026"
-- and "CAMPAIGN OVERVIEW FY26/27"), e-conomic's invoice list, and the invoice matching between them.
-- Schema only: the data is loaded outside the repo (the repo is public). These tables live apart from
-- campaigns / invoice_requests: nothing here creates invoice requests or credit notes, reaches finance,
-- sends anything, or changes what Analytics or any existing screen shows.

-- e-conomic invoice list (one row per invoice or credit note, as e-conomic lists it).
create table if not exists public.economic_invoices (
  invoice_no integer primary key,
  order_ref text,
  other_ref text,
  invoice_date date not null,
  customer_no text,
  customer text not null,
  title text,
  currency text,                                   -- as listed; blank in the list = null here
  currency_assumed boolean not null default false, -- blank currency: counted as DKK and flagged
  amount numeric(14,2) not null,                   -- negative = credit note
  external_id text,
  loaded_at timestamptz not null default now(),
  load_note text
);
alter table public.economic_invoices enable row level security;
create policy economic_invoices_team_read on public.economic_invoices for select to authenticated using (private.is_team_member());
grant select on public.economic_invoices to authenticated;

-- One trial (or, later, the final) run of the import.
create table if not exists public.sheet_import_runs (
  id uuid primary key default gen_random_uuid(),
  kind text not null default 'trial' check (kind in ('trial', 'final')),
  status text not null default 'running' check (status in ('running', 'done', 'failed')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  started_by text,
  sources jsonb not null default '{}'::jsonb,   -- which tab copies (sheet_tab_exports ids) and invoice list were used
  summary jsonb,
  error text
);
alter table public.sheet_import_runs enable row level security;
create policy sheet_import_runs_team_read on public.sheet_import_runs for select to authenticated using (private.is_team_member());
grant select on public.sheet_import_runs to authenticated;

-- One read-only campaign record per sheet row.
create table if not exists public.sheet_records (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.sheet_import_runs(id) on delete cascade,
  source_tab text not null,
  source_row integer not null,
  row_key text not null,                 -- artist|song|po, lower case, spaces collapsed
  row_occurrence integer not null default 1,   -- nth row with the same key in that tab (keeps Sam's decisions across runs)
  disposition text not null check (disposition in ('record', 'becomes_campaign', 'already_in_os', 'duplicate', 'not_a_campaign')),
  disposition_note text,
  os_campaign_id uuid references public.campaigns(id) on delete set null,
  duplicate_of text,
  sheet_status text,
  artist text,
  song text,
  release_type text,
  client_text text,
  client_id uuid references public.clients(id) on delete set null,
  client_match text check (client_match in ('exact', 'alias', 'entity', 'manual', 'unclear', 'none')),
  client_candidates jsonb,
  invoicing_entity_text text,
  client_entity_id uuid references public.client_entities(id) on delete set null,
  client_country text,
  client_market text check (client_market in ('West', 'Central', 'East')),
  client_market_raw text,
  contact_name text,
  contact_email text,
  label_type text,
  under_nda boolean,
  dri text,
  communication text,
  campaign_region text check (campaign_region in ('West', 'Central', 'East', 'Global')),
  campaign_region_raw text,
  campaign_type text,
  start_date date,
  end_date date,
  duration text,
  capcut_eta text,
  deliverables text,
  posts jsonb,
  allocations jsonb,
  price numeric(14,2),
  currency text,
  po_number text,
  campaign_cost numeric(14,2),
  margin_pct numeric,
  sheet_invoice_state text check (sheet_invoice_state in ('invoiced', 'requested', 'not_invoiced')),
  sheet_invoice_status_raw text,
  sheet_invoice_numbers text[],
  sheet_invoice_date date,
  paid_raw text,
  date_paid date,
  notes text,
  notes_before text,
  comments text,
  -- after matching with e-conomic
  invoice_state text check (invoice_state in ('invoiced', 'credited', 'requested', 'not_invoiced')),
  invoiced_net numeric(14,2),
  invoiced_currency text,
  invoice_count integer not null default 0,
  money_date date,
  money_date_source text check (money_date_source in ('invoice', 'sheet_date', 'start_date', 'none')),
  money_estimated boolean not null default false,
  flags text[] not null default '{}',
  raw jsonb,
  created_at timestamptz not null default now()
);
create index if not exists sheet_records_run_idx on public.sheet_records (run_id, source_tab, source_row);
alter table public.sheet_records enable row level security;
create policy sheet_records_team_read on public.sheet_records for select to authenticated using (private.is_team_member());
grant select on public.sheet_records to authenticated;

-- Which e-conomic invoice belongs to which record (or, as a suggestion only, to an OS campaign).
create table if not exists public.sheet_invoice_matches (
  id bigserial primary key,
  run_id uuid not null references public.sheet_import_runs(id) on delete cascade,
  invoice_no integer not null references public.economic_invoices(invoice_no),
  record_id uuid references public.sheet_records(id) on delete cascade,
  campaign_id uuid references public.campaigns(id) on delete cascade,
  role text not null check (role in ('invoice', 'credit_note', 'reissue')),
  method text not null check (method in ('sheet_number', 'title', 'customer_amount', 'manual', 'credit_pair')),
  confidence text not null check (confidence in ('high', 'medium', 'low')),
  score numeric,
  counted boolean not null default true,   -- false = cancelled by a credit note (or the credit note itself)
  shared boolean not null default false,   -- the invoice covers several records (date taken, amount not split)
  note text,
  check (num_nonnulls(record_id, campaign_id) = 1)
);
create index if not exists sheet_invoice_matches_run_idx on public.sheet_invoice_matches (run_id, invoice_no);
create index if not exists sheet_invoice_matches_record_idx on public.sheet_invoice_matches (record_id);
alter table public.sheet_invoice_matches enable row level security;
create policy sheet_invoice_matches_team_read on public.sheet_invoice_matches for select to authenticated using (private.is_team_member());
grant select on public.sheet_invoice_matches to authenticated;

-- Per run, what happened to each invoice (for the lists Sam reviews).
create table if not exists public.sheet_invoice_review (
  run_id uuid not null references public.sheet_import_runs(id) on delete cascade,
  invoice_no integer not null references public.economic_invoices(invoice_no),
  category text not null check (category in ('campaign', 'not_campaign', 'several_campaigns')),
  category_reason text,
  kind text not null check (kind in ('invoice', 'credit_note')),
  state text not null check (state in ('matched', 'unmatched', 'credited', 'not_campaign', 'several_campaigns', 'os_suggestion')),
  pair_no integer,              -- the credit note's invoice (or the invoice's credit note)
  reissue_of integer,           -- this invoice re-issues one that was credited
  records integer not null default 0,
  note text,
  primary key (run_id, invoice_no)
);
alter table public.sheet_invoice_review enable row level security;
create policy sheet_invoice_review_team_read on public.sheet_invoice_review for select to authenticated using (private.is_team_member());
grant select on public.sheet_invoice_review to authenticated;

-- Sam's decisions in the review screen. They are keyed on the sheet row (tab + artist|song|po + occurrence)
-- and the invoice number, so they survive new trial runs and the final run.
create table if not exists public.sheet_import_overrides (
  id bigserial primary key,
  kind text not null check (kind in ('match', 'no_match', 'client', 'disposition', 'category')),
  source_tab text,
  row_key text,
  row_occurrence integer not null default 1,
  invoice_no integer references public.economic_invoices(invoice_no),
  client_id uuid references public.clients(id) on delete cascade,
  value text,
  note text,
  active boolean not null default true,
  set_by text,
  set_at timestamptz not null default now(),
  check (case kind
    when 'match' then source_tab is not null and row_key is not null and invoice_no is not null
    when 'no_match' then source_tab is not null and row_key is not null and invoice_no is not null
    when 'client' then source_tab is not null and row_key is not null and client_id is not null
    when 'disposition' then source_tab is not null and row_key is not null and value in ('record', 'becomes_campaign', 'not_a_campaign', 'duplicate')
    when 'category' then invoice_no is not null and value in ('campaign', 'not_campaign', 'several_campaigns')
  end)
);
create index if not exists sheet_import_overrides_active_idx on public.sheet_import_overrides (kind) where active;
alter table public.sheet_import_overrides enable row level security;
create policy sheet_import_overrides_team_read on public.sheet_import_overrides for select to authenticated using (private.is_team_member());
grant select on public.sheet_import_overrides to authenticated;

-- Review screen writes go through these two RPCs (team only). Taking effect needs a new trial run.
create or replace function public.sheet_import_override_set(
  p_kind text, p_source_tab text default null, p_row_key text default null, p_row_occurrence integer default 1,
  p_invoice_no integer default null, p_client_id uuid default null, p_value text default null, p_note text default null)
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_id bigint;
begin
  if not private.is_team_member() then raise exception 'Sign in as a Stellar team member'; end if;
  -- one active decision per thing: a new one replaces the old one
  update public.sheet_import_overrides o set active = false
   where o.active and o.kind = p_kind
     and o.source_tab is not distinct from p_source_tab and o.row_key is not distinct from p_row_key
     and o.row_occurrence = coalesce(p_row_occurrence, 1)
     and (p_kind in ('client', 'disposition') or o.invoice_no is not distinct from p_invoice_no);
  -- a match and a no-match for the same pair cancel each other
  if p_kind in ('match', 'no_match') then
    update public.sheet_import_overrides o set active = false
     where o.active and o.kind in ('match', 'no_match') and o.source_tab = p_source_tab and o.row_key = p_row_key
       and o.row_occurrence = coalesce(p_row_occurrence, 1) and o.invoice_no = p_invoice_no;
  end if;
  insert into public.sheet_import_overrides (kind, source_tab, row_key, row_occurrence, invoice_no, client_id, value, note, set_by)
  values (p_kind, p_source_tab, p_row_key, coalesce(p_row_occurrence, 1), p_invoice_no, p_client_id, p_value, p_note, lower(auth.jwt() ->> 'email'))
  returning id into v_id;
  return v_id;
end $$;
revoke all on function public.sheet_import_override_set(text, text, text, integer, integer, uuid, text, text) from public, anon;
grant execute on function public.sheet_import_override_set(text, text, text, integer, integer, uuid, text, text) to authenticated;

create or replace function public.sheet_import_override_clear(p_id bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_team_member() then raise exception 'Sign in as a Stellar team member'; end if;
  update public.sheet_import_overrides set active = false where id = p_id;
end $$;
revoke all on function public.sheet_import_override_clear(bigint) from public, anon;
grant execute on function public.sheet_import_override_clear(bigint) to authenticated;

-- Records with their FY quarter and USD value (invoice date's ECB rate; null = couldn't convert).
-- amount = the net of the matched e-conomic invoices when there are any, else the sheet's price.
create or replace view public.sheet_record_money with (security_invoker = true) as
select r.id, r.run_id, r.source_tab, r.source_row, r.row_key, r.row_occurrence, r.disposition, r.os_campaign_id,
       r.artist, r.song, r.po_number, r.client_text, r.client_id, r.client_match, r.client_market, r.campaign_region,
       r.dri, r.sheet_status, r.start_date, r.price, r.currency, r.invoice_state, r.invoiced_net, r.invoiced_currency,
       r.invoice_count, r.money_date, r.money_date_source, r.money_estimated, r.flags,
       private.fy_quarter(r.money_date) as quarter_label,
       private.fy_quarter_start(r.money_date) as quarter_start,
       private.fy_label(r.money_date) as fy_label,
       a.amount, a.amount_currency,
       private.to_usd(a.amount, a.amount_currency, r.money_date) as amount_usd,
       (r.disposition in ('record', 'becomes_campaign') and r.invoice_state <> 'credited') as counts
from public.sheet_records r
cross join lateral (
  select case when r.invoice_state = 'invoiced' and r.invoiced_net is not null and r.invoice_count > 0 then r.invoiced_net else r.price end as amount,
         case when r.invoice_state = 'invoiced' and r.invoiced_net is not null and r.invoice_count > 0 then r.invoiced_currency else r.currency end as amount_currency
) a;
grant select on public.sheet_record_money to authenticated;

-- The trial-run summary the review screen reads (also stored in sheet_import_runs.summary).
create or replace function public.sheet_import_summarize(p_run uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s jsonb;
begin
  with m as (select * from public.sheet_record_money where run_id = p_run),
  tabs as (
    select source_tab, jsonb_build_object(
      'rows', count(*),
      'by_disposition', (select jsonb_object_agg(d, n) from (select disposition d, count(*) n from m m2 where m2.source_tab = m.source_tab group by 1) x),
      'counted', count(*) filter (where counts),
      'date_from_invoice', count(*) filter (where counts and money_date_source = 'invoice'),
      'date_from_sheet', count(*) filter (where counts and money_date_source = 'sheet_date'),
      'date_estimated', count(*) filter (where counts and money_date_source = 'start_date'),
      'no_date', count(*) filter (where counts and money_date_source = 'none'),
      'by_invoice_state', (select jsonb_object_agg(st, n) from (select invoice_state st, count(*) n from m m2 where m2.source_tab = m.source_tab and m2.disposition in ('record', 'becomes_campaign') group by 1) x),
      'couldnt_convert', count(*) filter (where counts and amount is not null and amount_usd is null),
      'no_price', count(*) filter (where counts and amount is null)) j
    from m group by source_tab),
  q as (
    select coalesce(quarter_label, 'No date') quarter_label, min(quarter_start) qs,
      jsonb_build_object(
        'records', count(*),
        'usd', round(coalesce(sum(amount_usd), 0), 2),
        'invoiced_usd', round(coalesce(sum(amount_usd) filter (where invoice_state = 'invoiced'), 0), 2),
        'not_invoiced_usd', round(coalesce(sum(amount_usd) filter (where invoice_state in ('requested', 'not_invoiced')), 0), 2),
        'estimated_records', count(*) filter (where money_estimated),
        'couldnt_convert', count(*) filter (where amount is not null and amount_usd is null),
        'by_tab', (select jsonb_object_agg(t, u) from (select source_tab t, round(coalesce(sum(amount_usd), 0), 2) u from m m2
                    where m2.counts and m2.quarter_label is not distinct from m.quarter_label group by 1) x)) j
    from m where counts group by m.quarter_label),
  os as (
    select quarter_label, jsonb_build_object('invoiced_usd', round(sum(usd) filter (where counts), 2), 'rows', count(*)) j
    from public.invoice_money group by quarter_label)
  select jsonb_build_object(
    'run_id', p_run,
    'tabs', (select jsonb_object_agg(source_tab, j) from tabs),
    'quarters', (select jsonb_agg(jsonb_build_object('quarter', quarter_label) || j order by qs nulls last) from q),
    'analytics_money_today', (select jsonb_object_agg(coalesce(quarter_label, 'Not invoiced yet'), j) from os),
    'unclear_clients', (select jsonb_agg(x order by x->>'client') from (
        select jsonb_build_object('client', client_text, 'match', client_match, 'records', count(*),
               'candidates', (array_agg(client_candidates))[1]) x
          from public.sheet_records where run_id = p_run and client_match in ('unclear', 'none') and client_text is not null
         group by client_text, client_match) y),
    'several_campaign_invoices', (select jsonb_agg(jsonb_build_object('invoice_no', v.invoice_no, 'date', e.invoice_date, 'customer', e.customer, 'title', e.title,
        'amount', e.amount, 'currency', coalesce(e.currency, 'DKK'), 'records', v.records, 'note', v.note) order by v.invoice_no)
        from public.sheet_invoice_review v join public.economic_invoices e using (invoice_no) where v.run_id = p_run and v.category = 'several_campaigns'),
    'not_campaign_invoices', (select jsonb_agg(jsonb_build_object('invoice_no', v.invoice_no, 'date', e.invoice_date, 'customer', e.customer, 'title', e.title,
        'amount', e.amount, 'currency', coalesce(e.currency, 'DKK'), 'reason', v.category_reason) order by v.invoice_no)
        from public.sheet_invoice_review v join public.economic_invoices e using (invoice_no) where v.run_id = p_run and v.category = 'not_campaign'),
    'unmatched_invoices', (select jsonb_agg(jsonb_build_object('invoice_no', v.invoice_no, 'date', e.invoice_date, 'customer', e.customer, 'title', e.title,
        'amount', e.amount, 'currency', coalesce(e.currency, 'DKK'), 'kind', v.kind, 'note', v.note) order by v.invoice_no)
        from public.sheet_invoice_review v join public.economic_invoices e using (invoice_no) where v.run_id = p_run and v.state = 'unmatched'),
    'os_suggestions', (select jsonb_agg(jsonb_build_object('invoice_no', x.invoice_no, 'campaign_id', x.campaign_id, 'confidence', x.confidence, 'note', x.note))
        from public.sheet_invoice_matches x where x.run_id = p_run and x.campaign_id is not null),
    'invoices', (select jsonb_build_object('total', count(*), 'credit_notes', count(*) filter (where kind = 'credit_note'),
        'matched', count(*) filter (where state = 'matched'), 'credited_pairs', count(*) filter (where state = 'credited'),
        'unmatched', count(*) filter (where state = 'unmatched'), 'not_campaign', count(*) filter (where category = 'not_campaign'),
        'several_campaigns', count(*) filter (where category = 'several_campaigns'), 'blank_currency', (select count(*) from public.economic_invoices where currency_assumed))
        from public.sheet_invoice_review where run_id = p_run)
  ) into s;
  update public.sheet_import_runs set summary = s where id = p_run;
  return s;
end $$;
revoke all on function public.sheet_import_summarize(uuid) from public, anon, authenticated;
grant execute on function public.sheet_import_summarize(uuid) to service_role;

-- 2026-12-09: part of a shared invoice that belongs to each record (split by price in USD at the invoice date).
alter table public.sheet_invoice_matches add column if not exists share numeric;
comment on column public.sheet_invoice_matches.share is 'Part of a shared invoice that belongs to this record (by its price in USD at the invoice date); null = all of it.';
