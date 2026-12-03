-- name: ListPendingPersonalProfileTimelineBackfills :many
SELECT current.tenant_id, current.owner_actor_id, current.revision_id
FROM personal_profile_currents current
JOIN personal_profile_revisions revision
  ON revision.id = current.revision_id
 AND revision.tenant_id = current.tenant_id
 AND revision.owner_actor_id = current.owner_actor_id
WHERE revision.prompt_version <> 'human-edit-v1'
  AND jsonb_typeof(revision.profile->'background'->'timeline') = 'array'
  AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements(revision.profile->'background'->'timeline') AS entry
    WHERE btrim(coalesce(entry->>'kind', '')) = ''
  )
  AND EXISTS (
    SELECT 1
    FROM agent_registrations registration
    JOIN local_computers computer
      ON computer.computer_id = registration.computer_id
     AND computer.owner_tenant_id = registration.tenant_id
     AND computer.owner_actor_id = registration.represented_human_actor_id
     AND computer.status = 'online'
     AND computer.removed_at IS NULL
     AND computer.last_seen_at IS NOT NULL
     AND computer.last_seen_at <= clock_timestamp()
     AND computer.last_seen_at >= clock_timestamp() - make_interval(secs => sqlc.arg(freshness_seconds)::double precision)
    WHERE registration.tenant_id = current.tenant_id
      AND registration.represented_human_actor_id = current.owner_actor_id
      AND registration.agent_type = 'anotherme'
      AND registration.status = 'active'
      AND registration.agent_management_id IS NOT NULL
  )
  AND NOT EXISTS (
    SELECT 1
    FROM personal_profile_builds build
    WHERE build.tenant_id = current.tenant_id
      AND build.owner_actor_id = current.owner_actor_id
      AND build.expires_at > clock_timestamp()
  )
  AND NOT EXISTS (
    SELECT 1
    FROM personal_profile_generations generation
    WHERE generation.tenant_id = current.tenant_id
      AND generation.owner_actor_id = current.owner_actor_id
      AND generation.status IN ('queued', 'running')
  )
  AND NOT EXISTS (
    SELECT 1
    FROM river_job job
    WHERE job.kind = 'personal_profile.timeline_backfill'
      AND job.args->>'tenant_id' = current.tenant_id
      AND job.args->>'owner_actor_id' = current.owner_actor_id
      AND job.args->>'revision_id' = current.revision_id
      AND (
        job.state IN ('available', 'pending', 'retryable', 'running', 'scheduled')
        OR (
          job.state IN ('cancelled', 'completed', 'discarded')
          AND job.finalized_at >= clock_timestamp() - make_interval(secs => sqlc.arg(cooldown_seconds)::double precision)
        )
      )
  )
ORDER BY current.updated_at ASC, current.tenant_id ASC, current.owner_actor_id ASC
LIMIT sqlc.arg(batch_limit)::integer;
