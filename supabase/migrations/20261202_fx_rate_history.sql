-- Financial-year quarters and exchange rates by date (to-dos 14 + 17, Sam 2026-12-02).
-- Financial year = 1 July – 30 June. Q1 Jul–Sep, Q2 Oct–Dec, Q3 Jan–Mar, Q4 Apr–Jun. Label "Q2 FY26/27".
-- fx_rate_history keeps one rate per currency per ECB working day, same units as fx_rates:
-- per_usd = how many units of the currency one US dollar buys (USD = 1). amount_usd = amount / per_usd.
-- Filled going forward by a trigger on fx_rates (the daily fx-rates function upserts there), and back-filled
-- once from Frankfurter (ECB reference rates, the same source the fx-rates function already uses) through
-- pg_net: private.fx_history_request() fires the HTTP call, private.fx_history_load(id) parses the reply.

-- Quarter helpers ------------------------------------------------------------------------------------------
create or replace function private.fy_quarter_start(d date)
returns date language sql immutable set search_path = '' as $$
  select case when d is null then null else
    (make_date(case when extract(month from d) >= 7 then extract(year from d)::int else extract(year from d)::int - 1 end, 7, 1)
      + make_interval(months => 3 * (((extract(month from d)::int + 5) % 12) / 3)))::date end
$$;

create or replace function private.fy_quarter(d date)
returns text language sql immutable set search_path = '' as $$
  select case when d is null then null else
    'Q' || ((((extract(month from d)::int + 5) % 12) / 3) + 1)
    || ' FY' || lpad(((case when extract(month from d) >= 7 then extract(year from d)::int else extract(year from d)::int - 1 end) % 100)::text, 2, '0')
    || '/' || lpad(((case when extract(month from d) >= 7 then extract(year from d)::int else extract(year from d)::int - 1 end + 1) % 100)::text, 2, '0') end
$$;

create or replace function private.fy_label(d date)
returns text language sql immutable set search_path = '' as $$
  select case when d is null then null else
    'FY' || lpad(((case when extract(month from d) >= 7 then extract(year from d)::int else extract(year from d)::int - 1 end) % 100)::text, 2, '0')
    || '/' || lpad(((case when extract(month from d) >= 7 then extract(year from d)::int else extract(year from d)::int - 1 end + 1) % 100)::text, 2, '0') end
$$;

-- Public wrapper so the screens can label any date the same way (no data access).
create or replace function public.fy_quarter(d date)
returns text language sql immutable set search_path = '' as $$ select private.fy_quarter(d) $$;
revoke all on function public.fy_quarter(date) from public, anon;
grant execute on function public.fy_quarter(date) to authenticated;

-- Rate history ---------------------------------------------------------------------------------------------
create table if not exists public.fx_rate_history (
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  rate_date date not null,
  per_usd numeric not null check (per_usd > 0),
  source text not null default 'fx-rates',
  created_at timestamptz not null default now(),
  primary key (currency, rate_date)
);
alter table public.fx_rate_history enable row level security;
revoke all on public.fx_rate_history from anon, authenticated;
grant select on public.fx_rate_history to authenticated;
create policy "team reads rate history" on public.fx_rate_history for select to authenticated
  using ((select private.is_team_member()));
-- No insert/update/delete policies: only the trigger below and the back-fill (as the owner) write here.

create or replace function private.fx_rates_to_history()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  begin
    if new.rate_date is not null and new.per_usd > 0 then
      insert into public.fx_rate_history (currency, rate_date, per_usd, source)
      values (new.currency, new.rate_date, new.per_usd, 'fx-rates')
      on conflict (currency, rate_date) do update set per_usd = excluded.per_usd
        where public.fx_rate_history.per_usd is distinct from excluded.per_usd;
    end if;
  exception when others then raise warning 'fx_rates_to_history: %', sqlerrm; -- never block the daily rates
  end;
  return null;
end $$;
create trigger fx_rates_history after insert or update on public.fx_rates
  for each row execute function private.fx_rates_to_history();

-- Seed with today's rows.
insert into public.fx_rate_history (currency, rate_date, per_usd, source)
select currency, rate_date, per_usd, 'fx-rates' from public.fx_rates where rate_date is not null and per_usd > 0
on conflict (currency, rate_date) do nothing;

-- Rate lookup: per_usd for a currency on a date = the latest rate on or before that date (weekends and
-- holidays take the last working day). d null = today's rate from fx_rates. USD is always 1.
-- Returns null when there is no rate (unknown currency, or a date before the history starts): callers must
-- show "couldn't convert", never 0.
create or replace function private.usd_per(p_currency text, p_date date default null)
returns numeric language sql stable set search_path = '' as $$
  select case
    when p_currency is null then null
    when upper(p_currency) = 'USD' then 1::numeric
    when p_date is null then (select f.per_usd from public.fx_rates f where f.currency = upper(p_currency) and f.per_usd > 0)
    else (select h.per_usd from public.fx_rate_history h
           where h.currency = upper(p_currency) and h.rate_date <= p_date
           order by h.rate_date desc limit 1)
  end
$$;

create or replace function private.to_usd(p_amount numeric, p_currency text, p_date date default null)
returns numeric language sql stable set search_path = '' as $$
  select round(p_amount / private.usd_per(p_currency, p_date), 2)
$$;

-- Back-fill (owner only; not callable by the app) ---------------------------------------------------------
create or replace function private.fx_history_request(p_from date, p_to date)
returns bigint language sql security definer set search_path = '' as $$
  select net.http_get(
    'https://api.frankfurter.dev/v1/' || p_from::text || '..' || p_to::text || '?base=USD',
    timeout_milliseconds := 60000)
$$;

create or replace function private.fx_history_load(p_response_id bigint)
returns integer language plpgsql security definer set search_path = '' as $$
declare j jsonb; n int;
begin
  select (r.content)::jsonb into j from net._http_response r where r.id = p_response_id and r.status_code = 200;
  if j is null or j -> 'rates' is null then raise exception 'No rates in response %', p_response_id; end if;
  insert into public.fx_rate_history (currency, rate_date, per_usd, source)
  select c.key, d.key::date, (c.value #>> '{}')::numeric, 'frankfurter (ECB) back-fill'
    from jsonb_each(j -> 'rates') d
    cross join lateral jsonb_each(d.value) c
   where (c.value #>> '{}')::numeric > 0
  on conflict (currency, rate_date) do nothing;
  get diagnostics n = row_count;
  insert into public.fx_rate_history (currency, rate_date, per_usd, source)
  select 'USD', d.key::date, 1, 'frankfurter (ECB) back-fill' from jsonb_each(j -> 'rates') d
  on conflict (currency, rate_date) do nothing;
  return n;
end $$;
revoke all on function private.fx_history_request(date, date) from public, anon, authenticated;
revoke all on function private.fx_history_load(bigint) from public, anon, authenticated;

-- One-time back-fill done 2026-12-02: 18,336 rates, 2024-07-01 → 2026-12-01 (620 ECB working days, 31 currencies). To redo or fill a gap:
--   select private.fx_history_request('2024-07-01', current_date);   -- returns a request id
--   select private.fx_history_load(<that id>);                        -- a few seconds later
