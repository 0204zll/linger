-- +goose Up
-- Remove retired You.com and DuckDuckGo web search backends, add the opt-in
-- provider page-open setting (default off), and register the skippable
-- profile_setup_web_search onboarding card kind.
DELETE FROM web_search_keys WHERE backend IN ('you', 'duckduckgo');

UPDATE web_search_settings
SET default_backend = NULL, updated_at = now()
WHERE default_backend IN ('you', 'duckduckgo');

ALTER TABLE web_search_keys DROP CONSTRAINT web_search_keys_backend_check;
ALTER TABLE web_search_keys ADD CONSTRAINT web_search_keys_backend_check
    CHECK (backend IN ('tavily', 'brave', 'firecrawl', 'exa'));

ALTER TABLE web_search_settings DROP CONSTRAINT web_search_settings_default_backend_check;
ALTER TABLE web_search_settings ADD CONSTRAINT web_search_settings_default_backend_check
    CHECK (default_backend IN ('tavily', 'brave', 'firecrawl', 'exa'));

ALTER TABLE web_search_settings
    ADD COLUMN allow_provider_open boolean NOT NULL DEFAULT false;

ALTER TABLE decisions DROP CONSTRAINT decisions_kind_check;
ALTER TABLE decisions ADD CONSTRAINT decisions_kind_check CHECK (kind = ANY (ARRAY[
    'connector_write', 'agent_change', 'question', 'runtime_permission', 'profile_setup_apps',
    'profile_setup_web_search', 'profile_setup_sources', 'connection_auth', 'provider_key',
    'browser_connection', 'room_creation', 'computer_permission', 'search_key'
]));

-- +goose Down
DELETE FROM decisions WHERE kind = 'profile_setup_web_search';
ALTER TABLE decisions DROP CONSTRAINT decisions_kind_check;
ALTER TABLE decisions ADD CONSTRAINT decisions_kind_check CHECK (kind = ANY (ARRAY[
    'connector_write', 'agent_change', 'question', 'runtime_permission', 'profile_setup_apps',
    'profile_setup_sources', 'connection_auth', 'provider_key', 'browser_connection',
    'room_creation', 'computer_permission', 'search_key'
]));

ALTER TABLE web_search_settings DROP COLUMN allow_provider_open;

ALTER TABLE web_search_settings DROP CONSTRAINT web_search_settings_default_backend_check;
ALTER TABLE web_search_settings ADD CONSTRAINT web_search_settings_default_backend_check
    CHECK (default_backend IN ('you', 'tavily', 'brave', 'firecrawl', 'exa', 'duckduckgo'));

ALTER TABLE web_search_keys DROP CONSTRAINT web_search_keys_backend_check;
ALTER TABLE web_search_keys ADD CONSTRAINT web_search_keys_backend_check
    CHECK (backend IN ('you', 'tavily', 'brave', 'firecrawl', 'exa'));
