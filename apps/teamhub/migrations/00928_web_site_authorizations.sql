-- +goose Up
-- Add per-site signed-in browsing authorizations (Human + Agent + registrable
-- domain), per-Run Room access receipts, and the web_site_auth decision kind.
CREATE TABLE web_site_authorizations (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    human_actor_id text NOT NULL,
    agent_actor_id text NOT NULL,
    site_domain text NOT NULL,
    scope text NOT NULL CHECK (scope IN ('once', 'always')),
    status text NOT NULL CHECK (status IN ('active', 'revoked')),
    expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz,
    CHECK (
        (scope = 'always' AND expires_at IS NULL)
        OR (scope = 'once' AND expires_at IS NOT NULL)
    )
);

CREATE UNIQUE INDEX web_site_authorizations_active_unique
    ON web_site_authorizations (tenant_id, human_actor_id, agent_actor_id, lower(site_domain))
    WHERE status = 'active';

CREATE INDEX web_site_authorizations_human_active_idx
    ON web_site_authorizations (tenant_id, human_actor_id, created_at DESC)
    WHERE status = 'active';

CREATE TABLE web_site_access_receipts (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    room_id text NOT NULL,
    agent_actor_id text NOT NULL,
    run_key text NOT NULL,
    site_domain text NOT NULL,
    page_count integer NOT NULL DEFAULT 1 CHECK (page_count >= 1),
    message_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX web_site_access_receipts_run_site_unique
    ON web_site_access_receipts (tenant_id, room_id, agent_actor_id, run_key, lower(site_domain));

ALTER TABLE decisions DROP CONSTRAINT decisions_kind_check;
ALTER TABLE decisions ADD CONSTRAINT decisions_kind_check CHECK (kind = ANY (ARRAY[
    'connector_write', 'agent_change', 'question', 'runtime_permission', 'profile_setup_apps',
    'profile_setup_web_search', 'profile_setup_sources', 'connection_auth', 'provider_key',
    'browser_connection', 'room_creation', 'computer_permission', 'search_key', 'web_site_auth'
]));

ALTER TABLE messages DROP CONSTRAINT messages_room_notice_shape;
ALTER TABLE messages ADD CONSTRAINT messages_room_notice_shape CHECK (
    ((message_kind = 'room_notice'::text) = (notice IS NOT NULL))
    AND ((notice IS NULL) OR ((notice ->> 'type'::text) = ANY (ARRAY[
        'agent_created'::text, 'member_added'::text, 'agent_profile_changed'::text, 'web_site_access'::text
    ])))
);

ALTER TABLE room_events DROP CONSTRAINT room_events_event_type_check;
ALTER TABLE room_events ADD CONSTRAINT room_events_event_type_check CHECK (
    event_type = ANY (ARRAY[
        'room.participation.changed'::text, 'room.created'::text, 'room.updated'::text,
        'room.deleted'::text, 'room.history.compacted'::text, 'message.created'::text,
        'message.thread_summary.updated'::text, 'message.reactions.changed'::text,
        'message.notice.updated'::text, 'card.changed'::text, 'room.member.added'::text,
        'room.member.role_changed'::text, 'room.member.removed'::text, 'work_item.changed'::text,
        'document.comment.changed'::text, 'document.created'::text, 'routine.changed'::text,
        'capture.session.changed'::text, 'agent_run.status_changed'::text, 'team_md.published'::text
    ])
);

-- +goose Down
DELETE FROM room_events WHERE event_type = 'message.notice.updated';
ALTER TABLE room_events DROP CONSTRAINT room_events_event_type_check;
ALTER TABLE room_events ADD CONSTRAINT room_events_event_type_check CHECK (
    event_type = ANY (ARRAY[
        'room.participation.changed'::text, 'room.created'::text, 'room.updated'::text,
        'room.deleted'::text, 'room.history.compacted'::text, 'message.created'::text,
        'message.thread_summary.updated'::text, 'message.reactions.changed'::text,
        'card.changed'::text, 'room.member.added'::text, 'room.member.role_changed'::text,
        'room.member.removed'::text, 'work_item.changed'::text, 'document.comment.changed'::text,
        'document.created'::text, 'routine.changed'::text, 'capture.session.changed'::text,
        'agent_run.status_changed'::text, 'team_md.published'::text
    ])
);
DELETE FROM messages WHERE message_kind = 'room_notice' AND notice ->> 'type' = 'web_site_access';
ALTER TABLE messages DROP CONSTRAINT messages_room_notice_shape;
ALTER TABLE messages ADD CONSTRAINT messages_room_notice_shape CHECK (
    ((message_kind = 'room_notice'::text) = (notice IS NOT NULL))
    AND ((notice IS NULL) OR ((notice ->> 'type'::text) = ANY (ARRAY[
        'agent_created'::text, 'member_added'::text, 'agent_profile_changed'::text
    ])))
);

DELETE FROM decisions WHERE kind = 'web_site_auth';
ALTER TABLE decisions DROP CONSTRAINT decisions_kind_check;
ALTER TABLE decisions ADD CONSTRAINT decisions_kind_check CHECK (kind = ANY (ARRAY[
    'connector_write', 'agent_change', 'question', 'runtime_permission', 'profile_setup_apps',
    'profile_setup_web_search', 'profile_setup_sources', 'connection_auth', 'provider_key',
    'browser_connection', 'room_creation', 'computer_permission', 'search_key'
]));

DROP TABLE web_site_access_receipts;
DROP TABLE web_site_authorizations;
