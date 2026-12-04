-- +goose Up
-- Track dual-channel Personal Profile activity sync watermarks on each owner's
-- current Profile pointer: synced_memory_version records the highest
-- user_memory_revisions.version merged into the Profile, and synced_style_at
-- records the newest Human-authored message timestamp evaluated for style
-- traits. Add a partial index on public.messages for per-owner incremental
-- sampling without retaining a second copy of raw chat messages.
ALTER TABLE public.personal_profile_currents
    ADD COLUMN IF NOT EXISTS synced_memory_version integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS synced_style_at timestamp with time zone;

CREATE INDEX IF NOT EXISTS messages_author_conversation_created_idx
    ON public.messages USING btree (tenant_id, author_actor_id, created_at DESC, id DESC)
    WHERE (message_kind = 'conversation'::text AND card_context_message_id IS NULL);

-- +goose Down
DROP INDEX IF EXISTS public.messages_author_conversation_created_idx;

ALTER TABLE public.personal_profile_currents
    DROP COLUMN IF EXISTS synced_style_at,
    DROP COLUMN IF EXISTS synced_memory_version;
