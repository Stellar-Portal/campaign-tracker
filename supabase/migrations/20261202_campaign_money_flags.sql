-- Money flags in the database (to-do 14): the same rules as money.js flagsFor, plus the new ones, one row per open
-- flag. security_invoker (team-only RLS of the tables applies). Flags clear by themselves when the data changes.
--
-- key            who      when
-- company        dri      campaign has no exact invoicing company, or a live request has none (detail.form = open vendor form)
-- invoice        dri      budget > 0, no live request, (not draft or created 7+ days ago), plan doesn't say "later", no plan part due
-- returned       dri      per request that finance sent back (ref_id = request, detail.finance_note)
-- credit         dri      invoiced (minus non-cancelled credit notes) is more than the budget by > 1 → DRI checks and sends a
--                         credit note (was finance before 2026-12-02; Sam: finance never gets an automatic one)
-- more           dri      budget − invoiced(net) − requested − planned > 1
--                         (credit/more only when every invoiced request is in the campaign's currency, like money.js)
-- overdue        finance  per invoiced request past its due date
-- plan           dri      invoice plan parts due without a request (detail.labels, detail.parts: id, label, amount, currency, due_on)
-- credit_to_issue finance per credit note a person sent that finance hasn't made yet (ref_id = credit note)
-- did_it_run     dri      still Active 21+ days after the end date and no result (outcome) yet
-- on_hold_long   dri      On hold for 60+ days (detail: days, budget, invoiced, left = budget − invoiced)
-- "today" = Copenhagen date.

create or replace view public.campaign_money_flags with (security_invoker = true) as
with c as (
  select c.*, coalesce(nullif(c.currency, ''), 'USD') as cur,
         (select t.email from public.team_members t
           where coalesce(t.name, '') <> '' and lower(btrim(t.name)) = lower(btrim(coalesce(c.comms_owner, ''))) limit 1) as dri_email
    from public.campaigns c
),
today as (select (now() at time zone 'Europe/Copenhagen')::date as d),
cred as (
  select n.invoice_request_id, sum(n.amount) as amt from public.credit_notes n where n.status <> 'cancelled' group by 1
),
agg as (
  select c.id as campaign_id,
         count(r.id) as n_live,
         coalesce(bool_or(r.id is not null and r.client_entity_id is null), false) as live_without_company,
         count(r.id) filter (where r.status in ('invoiced', 'paid')) as n_billed,
         coalesce(bool_and(r.currency = c.cur) filter (where r.status in ('invoiced', 'paid')), false) as billed_same_cur,
         coalesce(sum(r.amount - coalesce(cr.amt, 0)) filter (where r.status in ('invoiced', 'paid')), 0) as billed_net,
         coalesce(sum(r.amount) filter (where r.status in ('requested', 'returned')), 0) as pending
    from c
    left join public.invoice_requests r on r.campaign_id = c.id and r.status in ('requested', 'returned', 'invoiced', 'paid')
    left join cred cr on cr.invoice_request_id = r.id
   group by c.id
),
plan as (
  select s.campaign_id, s.invoice_later, coalesce(s.upcoming_total, 0) as upcoming_total from public.campaign_invoice_plan_state s
),
due as (
  select p.campaign_id, jsonb_agg(coalesce(nullif(btrim(p.label), ''), 'a part') order by p.due_on, p.position) as labels,
         jsonb_agg(jsonb_build_object('id', p.id, 'label', p.label, 'amount', p.amount, 'currency', p.effective_currency, 'due_on', p.due_on)
                   order by p.due_on, p.position) as parts,
         min(p.due_on) as first_due
    from public.invoice_plan_part_status p where p.status = 'due' group by 1
),
vform as (
  select distinct on (v.campaign_id) v.campaign_id, v.sent_to, v.created_at, v.opened_at
    from public.vendor_requests v
   where v.submitted_at is null and v.expires_at > now()
   order by v.campaign_id, v.created_at desc
),
f as (
  -- 1. company
  select 'company'::text as key, 'dri'::text as who, c.id as campaign_id, null::uuid as ref_id,
         null::numeric as amount, null::text as currency, c.created_at as since,
         jsonb_build_object('campaign_has_company', c.client_entity_id is not null,
           'form', case when v.campaign_id is not null then jsonb_build_object('sent_to', v.sent_to, 'created_at', v.created_at, 'opened_at', v.opened_at) end) as detail
    from c join agg a on a.campaign_id = c.id left join vform v on v.campaign_id = c.id
   where c.client_entity_id is null or a.live_without_company
  union all
  -- 2. not invoiced yet
  select 'invoice', 'dri', c.id, null, c.budget, c.cur, c.created_at, '{}'::jsonb
    from c join agg a on a.campaign_id = c.id left join plan p on p.campaign_id = c.id left join due d on d.campaign_id = c.id
   where c.budget > 0 and a.n_live = 0
     and (c.status <> 'draft' or c.created_at < now() - interval '7 days')
     and not coalesce(p.invoice_later, false) and d.campaign_id is null
  union all
  -- 3. request sent back by finance
  select 'returned', 'dri', r.campaign_id, r.id, r.amount, r.currency, r.updated_at,
         jsonb_build_object('ref', r.ref, 'finance_note', r.finance_note)
    from public.invoice_requests r where r.status = 'returned'
  union all
  -- 4a. invoiced more than the budget → credit note (DRI checks and sends)
  select 'credit', 'dri', c.id, null, a.billed_net - c.budget, c.cur, null::timestamptz,
         jsonb_build_object('invoiced', a.billed_net, 'budget', c.budget)
    from c join agg a on a.campaign_id = c.id
   where c.budget is not null and a.n_billed > 0 and a.billed_same_cur and a.billed_net - c.budget > 1
  union all
  -- 4b. budget not fully invoiced
  select 'more', 'dri', c.id, null, c.budget - a.billed_net - a.pending - coalesce(p.upcoming_total, 0), c.cur, null::timestamptz,
         jsonb_build_object('invoiced', a.billed_net, 'pending', a.pending, 'planned', coalesce(p.upcoming_total, 0), 'budget', c.budget)
    from c join agg a on a.campaign_id = c.id left join plan p on p.campaign_id = c.id
   where c.budget is not null and a.n_billed > 0 and a.billed_same_cur
     and not (a.billed_net - c.budget > 1)
     and c.budget - a.billed_net - a.pending - coalesce(p.upcoming_total, 0) > 1
  union all
  -- 5. client hasn't paid by the due date
  select 'overdue', 'finance', r.campaign_id, r.id, r.amount, r.currency, r.due_date::timestamptz,
         jsonb_build_object('ref', r.ref, 'invoice_number', r.invoice_number, 'due_date', r.due_date)
    from public.invoice_requests r, today
   where r.status = 'invoiced' and r.due_date is not null and r.due_date < today.d
  union all
  -- 6. invoice plan part due
  select 'plan', 'dri', d.campaign_id, null, null, null, d.first_due::timestamptz, jsonb_build_object('labels', d.labels, 'parts', d.parts)
    from due d
  union all
  -- 7. credit note sent by a person, finance hasn't made it yet
  select 'credit_to_issue', 'finance', n.campaign_id, n.id, n.amount, n.currency, n.sent_at,
         jsonb_build_object('ref', r.ref, 'invoice_number', r.invoice_number, 'reason', n.reason, 'note', n.note, 'sent_by', n.sent_by)
    from public.credit_notes n join public.invoice_requests r on r.id = n.invoice_request_id
   where n.status = 'sent'
  union all
  -- 8. did it run? (3 weeks after the end date, still Active, no result)
  select 'did_it_run', 'dri', c.id, null, null, null, (c.end_date + 21)::timestamptz,
         jsonb_build_object('end_date', c.end_date)
    from c, today
   where c.status = 'active' and c.outcome is null and c.end_date is not null and c.end_date + 21 <= today.d
  union all
  -- 9. on hold for 60+ days: keep the leftover budget or close it and credit the rest
  select 'on_hold_long', 'dri', c.id, null, c.budget - a.billed_net, c.cur, c.status_since,
         jsonb_build_object('days', (now()::date - c.status_since::date), 'budget', c.budget, 'invoiced', a.billed_net,
                            'left', c.budget - a.billed_net)
    from c join agg a on a.campaign_id = c.id
   where c.status = 'on_hold' and c.status_since <= now() - interval '60 days'
)
select f.key, f.who, f.campaign_id, f.ref_id, f.amount, f.currency, f.since, f.detail,
       c.artist, c.song, c.status as campaign_status, c.outcome, c.comms_owner as dri, c.dri_email
  from f join c on c.id = f.campaign_id;

revoke all on public.campaign_money_flags from anon, authenticated;
grant select on public.campaign_money_flags to authenticated;
