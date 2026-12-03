-- +goose Up
-- Durable periodic compaction cycle state for Agent Execution Contexts so
-- 20-minute idle suspension and Agent Service restarts keep the 12-hour cycle
-- and any pending post-compaction notice.
ALTER TABLE public.agent_execution_contexts
    ADD COLUMN compaction_state jsonb
    CONSTRAINT agent_execution_contexts_compaction_state_check CHECK (
        compaction_state IS NULL OR jsonb_typeof(compaction_state) = 'object'::text
    );

-- +goose Down
ALTER TABLE public.agent_execution_contexts
    DROP CONSTRAINT IF EXISTS agent_execution_contexts_compaction_state_check,
    DROP COLUMN IF EXISTS compaction_state;
