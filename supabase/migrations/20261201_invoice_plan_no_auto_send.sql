-- Sam, 2026-12-01: finance (Søren) must never get an automatic invoice request; a person checks and sends it.
-- The daily invoice-plan job now only reminds the campaign people (auto_request is always false; the app no longer offers it).
alter table public.invoice_plan_parts alter column auto_request set default false;
update public.invoice_plan_parts set auto_request = false where auto_request;
