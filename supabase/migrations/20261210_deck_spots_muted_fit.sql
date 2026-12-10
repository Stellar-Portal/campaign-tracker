-- Deck videos (Sam, 2026-12-10): a video can be set to always play muted (no sound button for viewers),
-- and how Figma fits the video in its box (FILL / FIT / CROP) is kept so the viewer can match it.
alter table public.deck_spots add column if not exists muted boolean not null default false;
alter table public.deck_spots add column if not exists fit text;
