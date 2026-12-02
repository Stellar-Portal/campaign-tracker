-- Credit notes (to-do 14, Sam 2026-12-02). HARD RULE: finance (Søren) never receives an automatic invoice request
-- or credit note that may be wrong. The OS prepares (flags, amounts); a signed-in person checks and sends;
-- only then finance sees it. So a credit note row can only be created by a signed-in team member (the trigger
-- refuses cron, the service role and anyone without an email in the JWT).
--
-- Rules (database backstop, not only UI):
--  * id is supplied by the app (one id per dialog), so a double click or a retry hits the primary key (23505) and
--    can never make two credit notes.
--  * One invoice request per credit note (FK restrict); the request must be invoiced or paid; currency must be the
--    request's; amount > 0; the request row is locked (FOR UPDATE) and the insert is refused if the non-cancelled
--    credit notes would come to more than the invoice.
--  * status: sent (by a person, waiting for finance) → issued (finance/admin only; needs credit_note_number from
--    e-conomic; issued_by/at and credit_note_date set) or cancelled. Issued → cancelled or back to sent: finance/admin.
--    Cancelled is final. Amount/reason/note can change only while sent, by the sender or finance/admin.
--  * Team can read, insert, update; nobody can delete.
--  * An invoice request with live credit notes can't be cancelled, sent back, change currency or drop below the
--    credited amount.
-- Also: the "needs a credit note" chat note on a budget change now tags the DRI instead of finance (the DRI checks
-- and sends it), and campaigns_keep_money_trail counts credit notes.

create table if not exists public.credit_notes (
  id uuid primary key default gen_random_uuid(),
  invoice_request_id uuid not null references public.invoice_requests(id) on delete restrict,
  campaign_id uuid not null references public.campaigns(id) on delete restrict,
  amount numeric(14,2) not null check (amount > 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  reason text not null check (reason in ('didnt_run', 'stopped_early', 'budget_lowered', 'other')),
  note text check (note is null or length(note) <= 2000),
  status text not null default 'sent' check (status in ('sent', 'issued', 'cancelled')),
  sent_by text not null,
  sent_at timestamptz not null default now(),
  credit_note_number text,
  credit_note_date date,
  issued_by text,
  issued_at timestamptz,
  cancelled_by text,
  cancelled_at timestamptz,
  cancel_note text check (cancel_note is null or length(cancel_note) <= 2000),
  updated_at timestamptz not null default now(),
  constraint credit_notes_issued_complete check (status <> 'issued' or (
    nullif(btrim(credit_note_number), '') is not null and credit_note_date is not null and issued_by is not null and issued_at is not null)),
  constraint credit_notes_other_needs_note check (reason <> 'other' or nullif(btrim(note), '') is not null)
);
create index if not exists credit_notes_request_idx on public.credit_notes (invoice_request_id);
create index if not exists credit_notes_campaign_idx on public.credit_notes (campaign_id);
create index if not exists credit_notes_open_idx on public.credit_notes (status) where status = 'sent';
create unique index if not exists credit_notes_number_uniq on public.credit_notes (credit_note_number)
  where credit_note_number is not null and status <> 'cancelled';

alter table public.credit_notes enable row level security;
revoke all on public.credit_notes from anon, authenticated;
grant select, insert, update on public.credit_notes to authenticated;
create policy "team reads credit notes" on public.credit_notes for select to authenticated
  using ((select private.is_team_member()));
create policy "team sends credit notes" on public.credit_notes for insert to authenticated
  with check ((select private.is_team_member()));
create policy "team updates credit notes" on public.credit_notes for update to authenticated
  using ((select private.is_team_member())) with check ((select private.is_team_member()));
-- No delete policy: credit notes are never deleted (cancel instead).

-- The signed-in team member's email, or null.
create or replace function private.signed_in_member()
returns text language sql stable security definer set search_path = '' as $$
  select t.email from public.team_members t
   where t.email = lower(nullif(btrim(coalesce(auth.jwt() ->> 'email', '')), ''))
$$;

create or replace function private.credit_notes_before_insert()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_email text := private.signed_in_member(); r record; v_used numeric;
begin
  if v_email is null then
    raise exception 'Only a signed-in team member can send a credit note.' using errcode = '42501';
  end if;
  select * into r from public.invoice_requests where id = new.invoice_request_id for update;
  if not found then
    raise exception 'That invoice request doesn''t exist.' using errcode = 'P0001';
  end if;
  if r.status not in ('invoiced', 'paid') then
    raise exception 'A credit note can only be sent for an invoice that was invoiced or paid (request #% is %).', r.ref, r.status using errcode = 'P0001';
  end if;
  new.currency := upper(coalesce(new.currency, r.currency));
  if new.currency is distinct from r.currency then
    raise exception 'The credit note must be in the invoice''s currency (%).', r.currency using errcode = 'P0001';
  end if;
  select coalesce(sum(amount), 0) into v_used from public.credit_notes
   where invoice_request_id = r.id and status <> 'cancelled';
  if v_used + new.amount > r.amount then
    raise exception 'Credit notes on request #% would come to % %, more than the invoice (% %).',
      r.ref, v_used + new.amount, r.currency, r.amount, r.currency using errcode = 'P0001';
  end if;
  new.campaign_id := r.campaign_id;
  new.status := 'sent';
  new.sent_by := v_email;
  new.sent_at := now();
  new.updated_at := now();
  new.credit_note_number := null; new.credit_note_date := null; new.issued_by := null; new.issued_at := null;
  new.cancelled_by := null; new.cancelled_at := null; new.cancel_note := null;
  return new;
end $$;
create trigger credit_notes_before_insert before insert on public.credit_notes
  for each row execute function private.credit_notes_before_insert();

create or replace function private.credit_notes_before_update()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_email text := private.signed_in_member(); v_fin boolean; r record; v_used numeric;
begin
  if v_email is null then
    raise exception 'Only a signed-in team member can change a credit note.' using errcode = '42501';
  end if;
  v_fin := coalesce((select role in ('admin', 'finance') from public.team_members where email = v_email), false);
  if new.id <> old.id or new.invoice_request_id <> old.invoice_request_id or new.campaign_id <> old.campaign_id
     or new.currency <> old.currency or new.sent_by <> old.sent_by or new.sent_at <> old.sent_at then
    raise exception 'The invoice, currency and sender of a credit note can''t be changed.' using errcode = 'P0001';
  end if;
  if old.status = 'cancelled' then
    raise exception 'This credit note was cancelled. Make a new one instead.' using errcode = 'P0001';
  end if;

  -- Amount, reason, note: only while it is waiting for finance, by the sender or finance/admin.
  if new.amount is distinct from old.amount or new.reason is distinct from old.reason or new.note is distinct from old.note then
    if old.status <> 'sent' or new.status <> 'sent' then
      raise exception 'Only a credit note that finance hasn''t made yet can be changed.' using errcode = 'P0001';
    end if;
    if v_email <> old.sent_by and not v_fin then
      raise exception 'Only the person who sent this credit note, or finance, can change it.' using errcode = '42501';
    end if;
    if new.amount > old.amount then
      select * into r from public.invoice_requests where id = old.invoice_request_id for update;
      select coalesce(sum(amount), 0) into v_used from public.credit_notes
       where invoice_request_id = old.invoice_request_id and status <> 'cancelled' and id <> old.id;
      if v_used + new.amount > r.amount then
        raise exception 'Credit notes on request #% would come to % %, more than the invoice (% %).',
          r.ref, v_used + new.amount, r.currency, r.amount, r.currency using errcode = 'P0001';
      end if;
    end if;
  end if;

  if new.status = 'issued' then
    if not v_fin then
      raise exception 'Only finance can mark a credit note as made.' using errcode = '42501';
    end if;
    if nullif(btrim(coalesce(new.credit_note_number, '')), '') is null then
      raise exception 'Add the credit note number from e-conomic.' using errcode = 'P0001';
    end if;
    new.credit_note_number := btrim(new.credit_note_number);
    if old.status = 'sent' then
      new.issued_by := v_email;
      new.issued_at := now();
      new.credit_note_date := coalesce(new.credit_note_date, (now() at time zone 'Europe/Copenhagen')::date);
    else -- issued stays issued: finance may fix the number or date, not who/when
      new.issued_by := old.issued_by;
      new.issued_at := old.issued_at;
      new.credit_note_date := coalesce(new.credit_note_date, old.credit_note_date);
    end if;
  elsif new.status = 'sent' then
    if old.status = 'issued' and not v_fin then
      raise exception 'Only finance can undo a made credit note.' using errcode = '42501';
    end if;
    new.credit_note_number := null; new.credit_note_date := null; new.issued_by := null; new.issued_at := null;
  elsif new.status = 'cancelled' then
    if old.status = 'issued' and not v_fin then
      raise exception 'Only finance can cancel a credit note that was already made.' using errcode = '42501';
    end if;
    if old.status = 'sent' and v_email <> old.sent_by and not v_fin then
      raise exception 'Only the person who sent this credit note, or finance, can cancel it.' using errcode = '42501';
    end if;
    new.cancelled_by := v_email;
    new.cancelled_at := now();
  end if;
  if new.status <> 'cancelled' then
    new.cancelled_by := null; new.cancelled_at := null; new.cancel_note := null;
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger credit_notes_before_update before update on public.credit_notes
  for each row execute function private.credit_notes_before_update();

-- Alerts: a person sent it → finance; finance made it → the sender (+ campaign people); cancelled → the other side.
create or replace function private.notify_credit_note()
returns trigger language plpgsql security definer set search_path = '' as $$
declare lbl text; amt text; r record; fin text[]; why text;
begin
  begin
    lbl := private.campaign_label(new.campaign_id);
    amt := trim(to_char(new.amount, 'FM999G999G999G990D00')) || ' ' || new.currency;
    select ref, invoice_number into r from public.invoice_requests where id = new.invoice_request_id;
    fin := (select array_agg(email) from public.team_members where role = 'finance');
    why := case new.reason when 'didnt_run' then 'Didn''t run' when 'stopped_early' then 'Stopped early'
                           when 'budget_lowered' then 'Budget lowered' else 'Other' end;
    if tg_op = 'INSERT' then
      perform private.notify(fin, 'credit_note', new.campaign_id,
        'Credit note to make · request #' || r.ref || coalesce(' · ' || lbl, ''),
        concat_ws(' · ', amt, why, 'invoice ' || r.invoice_number, nullif(btrim(new.note), ''), 'from ' || private.team_name(new.sent_by)),
        '#/invoices', new.sent_by);
    elsif new.status is distinct from old.status and new.status = 'issued' then
      perform private.notify(array[new.sent_by] || private.campaign_people(new.campaign_id), 'credit_note', new.campaign_id,
        'Credit note ' || new.credit_note_number || ' was made · request #' || r.ref || coalesce(' · ' || lbl, ''),
        amt, '#/invoices', private.actor_email());
    elsif new.status is distinct from old.status and new.status = 'cancelled' then
      perform private.notify(case when old.status = 'issued' or private.actor_email() <> new.sent_by then array[new.sent_by] else fin end,
        'credit_note', new.campaign_id,
        'Credit note cancelled · request #' || r.ref || coalesce(' · ' || lbl, ''),
        concat_ws(' · ', amt, nullif(btrim(new.cancel_note), '')), '#/invoices', private.actor_email());
    end if;
  exception when others then raise warning 'notify_credit_note: %', sqlerrm;
  end;
  return null;
end $$;
create trigger credit_notes_notify after insert or update of status on public.credit_notes
  for each row execute function private.notify_credit_note();

-- Backstop on invoice requests that have live credit notes.
create or replace function private.invoice_requests_keep_credits()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_used numeric;
begin
  select coalesce(sum(amount), 0) into v_used from public.credit_notes
   where invoice_request_id = old.id and status <> 'cancelled';
  if v_used = 0 then return new; end if;
  if new.status not in ('invoiced', 'paid') then
    raise exception 'Request #% has a credit note, so it can only be invoiced or paid. Cancel the credit note first.', old.ref using errcode = 'P0001';
  end if;
  if new.currency is distinct from old.currency then
    raise exception 'Request #% has a credit note, so its currency can''t change.', old.ref using errcode = 'P0001';
  end if;
  if new.amount < v_used then
    raise exception 'Request #% has credit notes of % %, so the amount can''t go below that.', old.ref, v_used, old.currency using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger invoice_requests_keep_credits before update of amount, status, currency on public.invoice_requests
  for each row execute function private.invoice_requests_keep_credits();

-- Money trail now counts credit notes too.
create or replace function private.campaigns_keep_money_trail()
returns trigger language plpgsql security definer set search_path = '' as $function$
begin
  if exists (select 1 from public.invoice_requests where campaign_id = old.id and status <> 'cancelled')
     or exists (select 1 from public.payout_rows where campaign_id = old.id and status = 'paid')
     or exists (select 1 from public.credit_notes where campaign_id = old.id and status <> 'cancelled') then
    raise exception 'This campaign has invoices or paid creators, so it can''t be deleted. Mark it Completed to archive it.'
      using errcode = 'P0001';
  end if;
  return old;
end $function$;

-- Budget changed after invoicing: the chat note now tags the DRI (who checks and sends any credit note), not finance.
create or replace function private.budget_change_note()
returns trigger language plpgsql security definer set search_path = 'public', 'private' as $function$
declare
  v_inv numeric; v_cred numeric; v_n int; v_tags text; v_cur text := coalesce(new.currency, 'USD');
  fmt constant text := 'FM999G999G999G990D00';
begin
  if new.budget is not distinct from old.budget then return new; end if;
  select coalesce(sum(amount), 0), count(*) into v_inv, v_n
    from invoice_requests where campaign_id = new.id and status in ('invoiced', 'paid');
  if v_n = 0 then return new; end if;
  select coalesce(sum(amount), 0) into v_cred
    from credit_notes where campaign_id = new.id and status <> 'cancelled';
  select string_agg('@' || name, ' ' order by name) into v_tags
    from team_members where coalesce(name, '') <> '' and lower(btrim(name)) = lower(btrim(coalesce(new.comms_owner, '')));
  begin
    insert into campaign_messages (campaign_id, author_email, body)
    values (new.id, 'Stellar OS', concat_ws(' ', v_tags,
      format('The budget changed from %s to %s %s after this campaign was invoiced (%s %s invoiced so far%s).',
        trim(to_char(coalesce(old.budget, 0), fmt)), trim(to_char(coalesce(new.budget, 0), fmt)), v_cur,
        trim(to_char(v_inv, fmt)), v_cur,
        case when v_cred > 0 then format(', %s %s already credited', trim(to_char(v_cred, fmt)), v_cur) else '' end),
      case when coalesce(new.budget, 0) < v_inv - v_cred
           then 'If the client gets money back, check the amount and send finance a credit note from Invoices.'
           else 'The difference still needs an invoice request.' end));
  exception when others then null; -- a chat note never blocks a budget save
  end;
  return new;
end $function$;
