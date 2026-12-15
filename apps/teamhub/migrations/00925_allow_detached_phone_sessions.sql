-- +goose Up
-- Approval belongs to the phone key and survives expiry of its device Session.
ALTER TABLE paired_phones
    DROP CONSTRAINT paired_phones_check,
    ADD CONSTRAINT paired_phones_session_requires_approval
        CHECK (session_id IS NULL OR approved_at IS NOT NULL);

-- +goose Down
ALTER TABLE paired_phones
    DROP CONSTRAINT paired_phones_session_requires_approval,
    ADD CONSTRAINT paired_phones_check
        CHECK ((approved_at IS NULL) = (session_id IS NULL));
