-- Archived decks (Sam, 2026-12-10): archiving a deck switches all its links off; views and viewers are kept.
alter table public.decks add column if not exists archived_at timestamptz;
alter table public.decks add column if not exists archived_by text;

-- Archiving switches every link of the deck off at once.
create or replace function private.decks_archive_links_off()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.archived_at is not null and old.archived_at is null then
    update public.deck_links set enabled = false where deck_id = new.id and enabled;
  end if;
  return new;
end $$;
drop trigger if exists decks_archive_links_off on public.decks;
create trigger decks_archive_links_off after update of archived_at on public.decks
  for each row execute function private.decks_archive_links_off();

-- A link of an archived deck can't be switched on (or made): unarchive the deck first.
create or replace function private.deck_links_not_archived()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.enabled and exists (select 1 from public.decks d where d.id = new.deck_id and d.archived_at is not null) then
    raise exception 'This deck is archived. Unarchive it first to switch a link on.';
  end if;
  return new;
end $$;
drop trigger if exists deck_links_not_archived on public.deck_links;
create trigger deck_links_not_archived before insert or update of enabled on public.deck_links
  for each row execute function private.deck_links_not_archived();
