-- Real money per invoice and per campaign (to-do 17, Sam 2026-12-02). Both views are security_invoker, so the
-- tables' own RLS applies (team only). Never read by `share` or anything client-facing.
--
-- invoice_money: one row per non-cancelled invoice request (kind 'invoice') and per non-cancelled credit note
-- (kind 'credit_note', negative signed_amount/usd).
--   counts      = true when the row is real money in a quarter: invoice status invoiced/paid; credit note issued.
--   money_date  = the date that places it in a quarter:
--                 invoice: invoice_date, else invoiced_at (Copenhagen date), else paid_on, else requested_at
--                 (date_source says which); credit note: credit_note_date (set when finance marks it made).
--                 Null when counts = false (requested/returned invoices, credit notes not made yet).
--   quarter_label / quarter_start / fy_label from money_date ("Q2 FY26/27", 2026-10-01, "FY26/27").
--   rate_per_usd = ECB rate (fx_rate_history) on money_date (latest working day on or before it); rows that
--                 don't count yet use today's rate (fx_rates). usd = signed_amount / rate_per_usd, null when there is
--                 no rate ("couldn't convert": never shown as 0).
--   A credit note counts in the quarter it was made (like the books); credit_invoice_date/quarter give the
--   original invoice's date if a screen wants to show it against that quarter instead.
--
-- campaign_money: one row per campaign. Native amounts (budget, requested, invoiced, ...) are in the campaign's
-- currency and only add rows in that currency (mixed_currency = true when some row is in another one: use the USD
-- columns then). USD: invoices at their invoice date, credit notes at their credit note date, creator costs at the
-- payment date when paid (payout_rows.paid_on / creator_costs.paid_on) or today's rate when not paid yet, PayPal fees at
-- the payment date, budget and requested-but-not-invoiced at today's rate. usd_missing lists currencies that
-- couldn't be converted (those amounts are left out of the USD totals; usd_complete = false).
-- Quarter of a campaign (costs and margin) = quarter of its first invoice (first_invoice_date); none =
-- "Not invoiced yet" (quarter_group).

create or replace view public.invoice_money with (security_invoker = true) as
with inv as (
  select r.*,
    case when r.status in ('invoiced', 'paid') then coalesce(r.invoice_date, (r.invoiced_at at time zone 'Europe/Copenhagen')::date,
                                                             r.paid_on, (r.requested_at at time zone 'Europe/Copenhagen')::date) end as money_date,
    case when r.status not in ('invoiced', 'paid') then null
         when r.invoice_date is not null then 'invoice_date'
         when r.invoiced_at is not null then 'invoiced_at'
         when r.paid_on is not null then 'paid_on'
         else 'requested_at' end as date_source
  from public.invoice_requests r
  where r.status <> 'cancelled'
), x as (
  select 'invoice'::text as kind, i.id, i.id as invoice_request_id, i.ref, i.campaign_id, i.status,
         i.status in ('invoiced', 'paid') as counts,
         i.amount, i.amount as signed_amount, i.currency, i.money_date, i.date_source,
         i.invoice_number as doc_number, i.client_entity_id, i.requested_at as created_at, i.due_date, i.paid_on, i.paid_amount,
         null::text as reason, null::date as credit_invoice_date
    from inv i
  union all
  select 'credit_note', n.id, n.invoice_request_id, i.ref, n.campaign_id, n.status,
         n.status = 'issued',
         n.amount, -n.amount, n.currency,
         case when n.status = 'issued' then n.credit_note_date end,
         case when n.status = 'issued' then 'credit_note_date' end,
         n.credit_note_number, i.client_entity_id, n.sent_at, null::date, null::date, null::numeric,
         n.reason, i.money_date
    from public.credit_notes n
    join inv i on i.id = n.invoice_request_id
   where n.status <> 'cancelled'
)
select x.kind, x.id, x.invoice_request_id, x.ref, x.campaign_id, x.status, x.counts,
       x.amount, x.signed_amount, x.currency,
       x.money_date, x.date_source,
       private.fy_quarter(x.money_date) as quarter_label,
       private.fy_quarter_start(x.money_date) as quarter_start,
       private.fy_label(x.money_date) as fy_label,
       r.rate as rate_per_usd,
       case when x.money_date is null then 'today' else 'money_date' end as rate_from,
       round(x.signed_amount / r.rate, 2) as usd,
       x.doc_number, x.client_entity_id, x.created_at, x.due_date, x.paid_on, x.paid_amount, x.reason,
       x.credit_invoice_date, private.fy_quarter(x.credit_invoice_date) as credit_invoice_quarter,
       c.artist, c.song, c.client, c.client_id,
       nullif(regexp_replace(coalesce(c.client_market, ''), '^Stellar\s+', ''), '') as market,
       c.comms_owner as dri, c.status as campaign_status, c.outcome
  from x
  join public.campaigns c on c.id = x.campaign_id
  cross join lateral (select private.usd_per(x.currency, x.money_date) as rate) r;

revoke all on public.invoice_money from anon, authenticated;
grant select on public.invoice_money to authenticated;

create or replace view public.campaign_money with (security_invoker = true) as
with c as (
  select c.*, coalesce(nullif(c.currency, ''), 'USD') as cur,
         nullif(regexp_replace(coalesce(c.client_market, ''), '^Stellar\s+', ''), '') as market
    from public.campaigns c
)
select c.id as campaign_id, c.artist, c.song, c.client, c.client_id, c.client_entity_id, c.po_number,
       c.status, c.outcome, c.status_since, c.market, c.comms_owner as dri, c.campaign_runner as runners,
       c.start_date, c.end_date, c.created_at,
       c.cur as currency,
       c.budget,
       coalesce(i.requested, 0) as requested,
       coalesce(i.invoiced_gross, 0) as invoiced_gross,
       coalesce(i.credited_issued, 0) as credited,
       coalesce(i.credited_pending, 0) as credit_pending,
       coalesce(i.invoiced_gross, 0) - coalesce(i.credited_issued, 0) as invoiced,
       coalesce(i.paid_by_client, 0) as paid_by_client,
       coalesce(k.agreed, 0) as creators_agreed,
       coalesce(k.paid, 0) as creators_paid,
       coalesce(k.agreed, 0) - coalesce(k.paid, 0) as creators_to_pay,
       coalesce(f.fees, 0) as paypal_fees,
       coalesce(i.invoiced_gross, 0) - coalesce(i.credited_issued, 0) - coalesce(k.agreed, 0) as margin,
       coalesce(i.invoiced_gross, 0) - coalesce(i.credited_issued, 0) - coalesce(k.agreed, 0) - coalesce(f.fees, 0) as margin_after_fees,
       i.first_invoice_date,
       private.fy_quarter(i.first_invoice_date) as quarter_label,
       private.fy_quarter_start(i.first_invoice_date) as quarter_start,
       coalesce(private.fy_quarter(i.first_invoice_date), 'Not invoiced yet') as quarter_group,
       -- USD
       round(c.budget / b.rate, 2) as budget_usd,
       coalesce(i.requested_usd, 0) as requested_usd,
       coalesce(i.invoiced_gross_usd, 0) as invoiced_gross_usd,
       coalesce(i.credited_usd, 0) as credited_usd,
       coalesce(i.invoiced_usd, 0) as invoiced_usd,
       coalesce(i.paid_by_client_usd, 0) as paid_by_client_usd,
       coalesce(k.agreed_usd, 0) as creators_agreed_usd,
       coalesce(k.paid_usd, 0) as creators_paid_usd,
       coalesce(k.to_pay_usd, 0) as creators_to_pay_usd,
       coalesce(f.fees_usd, 0) as paypal_fees_usd,
       coalesce(i.invoiced_usd, 0) - coalesce(k.agreed_usd, 0) as margin_usd,
       coalesce(i.invoiced_usd, 0) - coalesce(k.agreed_usd, 0) - coalesce(f.fees_usd, 0) as margin_after_fees_usd,
       coalesce(i.mixed, false) or coalesce(k.mixed, false) or coalesce(f.mixed, false) as mixed_currency,
       m.missing as usd_missing,
       cardinality(m.missing) = 0 as usd_complete
  from c
  cross join lateral (select private.usd_per(c.cur, null) as rate) b
  left join lateral (
    select sum(im.amount) filter (where im.kind = 'invoice' and not im.counts and im.currency = c.cur) as requested,
           sum(im.amount) filter (where im.kind = 'invoice' and im.counts and im.currency = c.cur) as invoiced_gross,
           sum(im.amount) filter (where im.kind = 'credit_note' and im.counts and im.currency = c.cur) as credited_issued,
           sum(im.amount) filter (where im.kind = 'credit_note' and not im.counts and im.currency = c.cur) as credited_pending,
           sum(coalesce(im.paid_amount, im.amount)) filter (where im.kind = 'invoice' and im.status = 'paid' and im.currency = c.cur) as paid_by_client,
           sum(im.usd) filter (where im.kind = 'invoice' and not im.counts) as requested_usd,
           sum(im.usd) filter (where im.kind = 'invoice' and im.counts) as invoiced_gross_usd,
           -sum(im.usd) filter (where im.kind = 'credit_note' and im.counts) as credited_usd,
           sum(im.usd) filter (where im.counts) as invoiced_usd,
           sum(round(coalesce(im.paid_amount, im.amount) / im.rate_per_usd, 2)) filter (where im.kind = 'invoice' and im.status = 'paid') as paid_by_client_usd,
           min(im.money_date) filter (where im.kind = 'invoice' and im.counts) as first_invoice_date,
           bool_or(im.currency <> c.cur) as mixed,
           array_agg(distinct im.currency) filter (where im.rate_per_usd is null) as missing
      from public.invoice_money im
     where im.campaign_id = c.id
  ) i on true
  left join lateral (
    select sum(y.amt) filter (where y.cur = c.cur) as agreed,
           sum(y.amt) filter (where y.paid and y.cur = c.cur) as paid,
           sum(round(y.amt / y.rate, 2)) as agreed_usd,
           sum(round(y.amt / y.rate, 2)) filter (where y.paid) as paid_usd,
           sum(round(y.amt / y.rate, 2)) filter (where not y.paid) as to_pay_usd,
           bool_or(y.cur <> c.cur) as mixed,
           array_agg(distinct y.cur) filter (where y.rate is null and y.amt <> 0) as missing
      from (
        select z.*, private.usd_per(z.cur, case when z.paid then z.paid_date end) as rate
          from (
            select coalesce(pr.amount, pr.videos * pr.price_per_video, 0) as amt, c.cur as cur, pr.status = 'paid' as paid,
                   coalesce(pr.paid_on, (pr.updated_at at time zone 'Europe/Copenhagen')::date) as paid_date
              from public.payout_rows pr where pr.campaign_id = c.id
            union all
            select coalesce(cc.agreed_price, 0), coalesce(nullif(cc.currency, ''), c.cur), coalesce(cc.paid, false),
                   coalesce(cc.paid_on, (cc.created_at at time zone 'Europe/Copenhagen')::date)
              from public.creator_costs cc where cc.campaign_id = c.id
          ) z
      ) y
  ) k on true
  left join lateral (
    select sum(p.fee) filter (where p.currency = c.cur) as fees,
           sum(round(p.fee / private.usd_per(p.currency, (p.created_at at time zone 'Europe/Copenhagen')::date), 2)) as fees_usd,
           bool_or(p.currency <> c.cur) as mixed,
           array_agg(distinct p.currency) filter (where private.usd_per(p.currency, (p.created_at at time zone 'Europe/Copenhagen')::date) is null) as missing
      from public.payout_payments p
     where p.campaign_id = c.id and p.env = 'live' and p.status = 'success' and coalesce(p.fee, 0) <> 0
  ) f on true
  cross join lateral (
    select coalesce(array_agg(distinct u) filter (where u is not null), '{}'::text[]) as missing
      from unnest(coalesce(i.missing, '{}') || coalesce(k.missing, '{}') || coalesce(f.missing, '{}')
                  || case when b.rate is null and coalesce(c.budget, 0) <> 0 then array[c.cur] else '{}'::text[] end) u
  ) m;

revoke all on public.campaign_money from anon, authenticated;
grant select on public.campaign_money to authenticated;
