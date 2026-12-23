-- Stop the outgoing TeamHub workers and keep producers paused through cutover.
-- A running job can deliver all pending wakes in a Room, regardless of its own ID.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT :'rollback'::boolean AS starting_legacy_workers \gset
DO $$
BEGIN
    IF EXISTS (SELECT FROM river_job WHERE kind = 'proactive.quiet_wake' AND state = 'running') THEN
        RAISE EXCEPTION 'Wait for quiet-wake jobs to finish before switching workers';
    END IF;
END $$;

-- New workers can recheck both formats. Legacy workers publish the stored body.
\if :starting_legacy_workers
DO $$
BEGIN
    IF EXISTS (SELECT FROM proactive_pending_wakes WHERE source = 'plan' AND delivered_at IS NULL) THEN
        RAISE EXCEPTION 'Drain pending plans with current TeamHub workers before rollback';
    END IF;
END $$;
\endif
COMMIT;
