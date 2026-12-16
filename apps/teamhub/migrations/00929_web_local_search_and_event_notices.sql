-- +goose Up
-- Per-human local search preferences (tenant + human scoped), 24-hour notice
-- throttles for lightweight web_search_tip notices, and Room notice shapes for
-- web_search_tip and web_local_search_updated.
CREATE TABLE web_local_search_preferences (
    tenant_id text NOT NULL,
    human_actor_id text NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    sources text[] NOT NULL DEFAULT ARRAY['google', 'bing', 'baidu']::text[],
    free_sources text[] NOT NULL DEFAULT ARRAY['duckduckgo', 'you']::text[],
    result_limit integer NOT NULL DEFAULT 10,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, human_actor_id),
    CONSTRAINT web_local_search_preferences_sources_check CHECK (
        sources <@ ARRAY['google', 'bing', 'baidu', 'brave_web', 'sogou', 'yahoo', 'yandex']::text[]
        AND cardinality(sources) BETWEEN 1 AND 7
    ),
    CONSTRAINT web_local_search_preferences_free_sources_check CHECK (
        free_sources <@ ARRAY['duckduckgo', 'you']::text[]
    ),
    CONSTRAINT web_local_search_preferences_limit_check CHECK (
        result_limit BETWEEN 1 AND 20
    )
);

CREATE TABLE web_search_notice_throttles (
    tenant_id text NOT NULL,
    human_actor_id text NOT NULL,
    notice_kind text NOT NULL CHECK (notice_kind IN ('setup_tip', 'quota_tip')),
    last_posted_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, human_actor_id, notice_kind)
);

ALTER TABLE messages DROP CONSTRAINT messages_room_notice_shape;
ALTER TABLE messages ADD CONSTRAINT messages_room_notice_shape CHECK (
    ((message_kind = 'room_notice'::text) = (notice IS NOT NULL))
    AND ((notice IS NULL) OR ((notice ->> 'type'::text) = ANY (ARRAY[
        'agent_created'::text,
        'member_added'::text,
        'agent_profile_changed'::text,
        'web_site_access'::text,
        'web_search_tip'::text,
        'web_local_search_updated'::text
    ])))
);

-- +goose Down
DELETE FROM messages
WHERE message_kind = 'room_notice'
  AND notice ->> 'type' IN ('web_search_tip', 'web_local_search_updated');

ALTER TABLE messages DROP CONSTRAINT messages_room_notice_shape;
ALTER TABLE messages ADD CONSTRAINT messages_room_notice_shape CHECK (
    ((message_kind = 'room_notice'::text) = (notice IS NOT NULL))
    AND ((notice IS NULL) OR ((notice ->> 'type'::text) = ANY (ARRAY[
        'agent_created'::text,
        'member_added'::text,
        'agent_profile_changed'::text,
        'web_site_access'::text
    ])))
);

DROP TABLE web_search_notice_throttles;
DROP TABLE web_local_search_preferences;
