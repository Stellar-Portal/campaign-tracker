-- Applied 2026-12-02. A person can be tied to the exact office (invoicing company) they work at,
-- e.g. when added from a deck viewer with "Add to client list".
alter table public.client_contacts add column if not exists entity_id uuid references public.client_entities(id) on delete set null;
create index if not exists client_contacts_entity_id_idx on public.client_contacts(entity_id);
