-- +goose Up
-- Persist a wake's earliest scheduled delivery time and whether an outside event
-- is urgent so overnight non-urgent wakes stay deferred until morning while
-- urgent wakes deliver immediately ahead of ordinary due wakes.
ALTER TABLE public.proactive_pending_wakes
    ADD COLUMN IF NOT EXISTS deliver_at timestamptz,
    ADD COLUMN IF NOT EXISTS urgent boolean NOT NULL DEFAULT false;

-- +goose Down
ALTER TABLE public.proactive_pending_wakes
    DROP COLUMN IF EXISTS urgent,
    DROP COLUMN IF EXISTS deliver_at;
