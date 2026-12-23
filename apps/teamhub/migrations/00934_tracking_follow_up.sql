-- +goose Up
-- Reload the open items in a pending plan when the Room becomes quiet.
ALTER TABLE proactive_pending_wakes ADD COLUMN plan_item_ids text[];

-- +goose Down
ALTER TABLE proactive_pending_wakes DROP COLUMN plan_item_ids;
