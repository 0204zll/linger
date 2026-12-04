-- +goose Up
-- Track dual-channel Personal Profile activity sync watermarks per owner
-- independently of personal_profile_currents so chat-only cold-start owners
-- persist watermarks even when an activity sync produces no Profile Revision.
CREATE TABLE IF NOT EXISTS public.personal_profile_activity_sync_state (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    synced_memory_version integer NOT NULL DEFAULT 0,
    synced_style_at timestamp with time zone,
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, owner_actor_id),
    FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

-- Initialize existing Profile owners past any leading profile-only prefix of
-- user_memory_revisions so upgrading avoids replaying pure profile syncs while
-- never skipping an earlier daily/weekly/rollback revision that predates an
-- unrelated manual Profile edit.
INSERT INTO public.personal_profile_activity_sync_state (
    tenant_id,
    owner_actor_id,
    synced_memory_version,
    updated_at
)
SELECT c.tenant_id,
       c.owner_actor_id,
       coalesce(
         (
           SELECT max(umr.version)
           FROM public.user_memory_revisions umr
           WHERE umr.tenant_id = c.tenant_id
             AND umr.owner_actor_id = c.owner_actor_id
             AND umr.source = 'profile'
             AND NOT EXISTS (
               SELECT 1
               FROM public.user_memory_revisions earlier
               WHERE earlier.tenant_id = umr.tenant_id
                 AND earlier.owner_actor_id = umr.owner_actor_id
                 AND earlier.version < umr.version
                 AND earlier.source <> 'profile'
             )
         ),
         0
       )::integer,
       now()
FROM public.personal_profile_currents c
ON CONFLICT (tenant_id, owner_actor_id) DO NOTHING;

CREATE INDEX IF NOT EXISTS messages_author_conversation_created_idx
    ON public.messages USING btree (tenant_id, author_actor_id, created_at DESC, id DESC)
    WHERE (message_kind = 'conversation'::text AND card_context_message_id IS NULL);

-- +goose Down
DROP INDEX IF EXISTS public.messages_author_conversation_created_idx;
DROP TABLE IF EXISTS public.personal_profile_activity_sync_state;
