-- +goose Up
ALTER TABLE voice_provider_keys
    DROP CONSTRAINT voice_provider_keys_provider_check,
    ADD CONSTRAINT voice_provider_keys_provider_check CHECK (provider IN ('soniox', 'xai', 'openai'));

-- +goose Down
-- Preserve encrypted keys on rollback. Legacy code reads by provider name.
ALTER TABLE voice_provider_keys
    DROP CONSTRAINT voice_provider_keys_provider_check,
    ADD CONSTRAINT voice_provider_keys_provider_check CHECK (provider IN ('soniox', 'xai')) NOT VALID;
