-- Applied 2026-12-02 (Sam): a box's draft videos are deleted from storage once its link is posted
-- (creator-portal post_link). The draft row stays as history; file_deleted_at says the file is gone.
alter table public.creator_drafts add column if not exists file_deleted_at timestamptz;
