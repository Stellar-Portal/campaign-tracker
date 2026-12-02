-- Applied 2026-12-02. "Not clients yet" (Sam): companies Stellar has talked to or sent a deck to, but never invoiced.
-- They become a client when they get an invoicing company (vendor form or the e-conomic list).
alter table public.clients add column if not exists prospect boolean not null default false;

create or replace function private.client_entity_makes_client() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.clients set prospect = false where prospect and (id = new.client_id or id = any(coalesce(new.also_clients, '{}')));
  return new;
end $$;

drop trigger if exists client_entities_makes_client on public.client_entities;
create trigger client_entities_makes_client after insert or update of client_id, also_clients on public.client_entities
  for each row execute function private.client_entity_makes_client();
