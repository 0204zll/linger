-- +goose Up
-- Tracks General Agents that inherit their Sponsor's Another Me runtime
-- configuration (such as starter Agents and Agents spawned from Another Me)
-- until the Sponsor explicitly customizes their own Runtime.
ALTER TABLE agent_registrations
    ADD COLUMN IF NOT EXISTS follows_another_me_runtime boolean NOT NULL DEFAULT false;

ALTER TABLE agent_registrations
    DROP CONSTRAINT IF EXISTS agent_registrations_follows_another_me_runtime_check;

ALTER TABLE agent_registrations
    ADD CONSTRAINT agent_registrations_follows_another_me_runtime_check
        CHECK (agent_type = 'general' OR NOT follows_another_me_runtime);

-- Mark existing starter Agents that have not been customized away from their
-- Sponsor's Another Me placement, and bring untouched starter Agents
-- (runtime_configuration_revision = 1) up to their Sponsor's current Another Me
-- runtime when Another Me was already updated.
UPDATE agent_registrations AS reg
SET follows_another_me_runtime = true,
    assignment_revision = CASE
        WHEN reg.runtime_configuration_revision = 1
         AND reg.local_runtime_type IS DISTINCT FROM another_me.local_runtime_type
            THEN reg.assignment_revision + 1
        ELSE reg.assignment_revision
    END,
    local_runtime_type = CASE
        WHEN reg.runtime_configuration_revision = 1
            THEN another_me.local_runtime_type
        ELSE reg.local_runtime_type
    END,
    runtime_model = CASE
        WHEN reg.runtime_configuration_revision = 1
            THEN another_me.runtime_model
        ELSE reg.runtime_model
    END,
    runtime_reasoning_effort = CASE
        WHEN reg.runtime_configuration_revision = 1
            THEN another_me.runtime_reasoning_effort
        ELSE reg.runtime_reasoning_effort
    END,
    configuration_revision = CASE
        WHEN reg.runtime_configuration_revision = 1
         AND (
             reg.local_runtime_type IS DISTINCT FROM another_me.local_runtime_type
             OR reg.runtime_model IS DISTINCT FROM another_me.runtime_model
             OR reg.runtime_reasoning_effort IS DISTINCT FROM another_me.runtime_reasoning_effort
         )
            THEN reg.configuration_revision + 1
        ELSE reg.configuration_revision
    END,
    runtime_configuration_revision = CASE
        WHEN reg.runtime_configuration_revision = 1
         AND (
             reg.local_runtime_type IS DISTINCT FROM another_me.local_runtime_type
             OR reg.runtime_model IS DISTINCT FROM another_me.runtime_model
             OR reg.runtime_reasoning_effort IS DISTINCT FROM another_me.runtime_reasoning_effort
         )
            THEN reg.configuration_revision + 1
        ELSE reg.runtime_configuration_revision
    END,
    updated_at = CASE
        WHEN reg.runtime_configuration_revision = 1
         AND (
             reg.local_runtime_type IS DISTINCT FROM another_me.local_runtime_type
             OR reg.runtime_model IS DISTINCT FROM another_me.runtime_model
             OR reg.runtime_reasoning_effort IS DISTINCT FROM another_me.runtime_reasoning_effort
         )
            THEN now()
        ELSE reg.updated_at
    END
FROM actors AS actor,
     agent_registrations AS another_me
WHERE actor.id = reg.actor_id
  AND actor.tenant_id = reg.tenant_id
  AND another_me.tenant_id = reg.tenant_id
  AND another_me.created_by_actor_id = reg.created_by_actor_id
  AND another_me.agent_type = 'anotherme'
  AND another_me.status = 'active'
  AND reg.agent_type = 'general'
  AND reg.status = 'active'
  AND reg.visibility_scope = 'sponsor'
  AND reg.computer_id IS NOT NULL
  AND reg.computer_id = another_me.computer_id
  AND reg.workspace_grant_id = another_me.workspace_grant_id
  AND (
      (actor.display_name = 'Research Analyst'
       AND reg.description = 'Turns questions and source material into sourced, decision-ready briefs.')
      OR
      (actor.display_name = 'Code Reviewer'
       AND reg.description = 'Reviews changes for correctness, risk, and clarity, and reports actionable findings.')
  )
  AND (
      reg.runtime_configuration_revision = 1
      OR (
          reg.local_runtime_type IS NOT DISTINCT FROM another_me.local_runtime_type
          AND reg.runtime_model IS NOT DISTINCT FROM another_me.runtime_model
          AND reg.runtime_reasoning_effort IS NOT DISTINCT FROM another_me.runtime_reasoning_effort
      )
  );

-- +goose Down
ALTER TABLE agent_registrations
    DROP CONSTRAINT IF EXISTS agent_registrations_follows_another_me_runtime_check,
    DROP COLUMN IF EXISTS follows_another_me_runtime;
