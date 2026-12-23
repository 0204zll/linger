-- +goose Up
ALTER TABLE memory_index.tracking_items
    ADD COLUMN notified_message_ids text[] NOT NULL DEFAULT '{}';

-- The same creation key may return after a retraction. Never let a
-- previously issued (id, revision) authorize a different incarnation.
CREATE SEQUENCE memory_index.tracking_item_revision_seq
    OWNED BY memory_index.tracking_items.revision;
SELECT setval('memory_index.tracking_item_revision_seq',
    COALESCE(max(revision), 0) + 1, false)
FROM memory_index.tracking_items;

-- +goose StatementBegin
CREATE FUNCTION memory_index.assign_tracking_item_revision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.revision := nextval('memory_index.tracking_item_revision_seq');
    RETURN NEW;
END;
$$;
-- +goose StatementEnd

-- Old and new writers both update revision on business changes. Appending
-- a notification does not touch revision and must not invalidate other sends.
CREATE TRIGGER assign_tracking_item_revision
    BEFORE INSERT OR UPDATE OF revision ON memory_index.tracking_items
    FOR EACH ROW EXECUTE FUNCTION memory_index.assign_tracking_item_revision();

-- +goose Down
DROP TRIGGER assign_tracking_item_revision ON memory_index.tracking_items;
DROP FUNCTION memory_index.assign_tracking_item_revision();
DROP SEQUENCE memory_index.tracking_item_revision_seq;
ALTER TABLE memory_index.tracking_items DROP COLUMN notified_message_ids;
