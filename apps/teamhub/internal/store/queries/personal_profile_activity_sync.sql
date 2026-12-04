-- name: ListPendingPersonalProfileActivitySyncs :many
SELECT DISTINCT ON (registration.tenant_id, registration.represented_human_actor_id)
       registration.tenant_id,
       coalesce(registration.represented_human_actor_id, '')::text AS owner_actor_id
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
LEFT JOIN personal_profile_currents current
  ON current.tenant_id = registration.tenant_id
 AND current.owner_actor_id = registration.represented_human_actor_id
LEFT JOIN personal_profile_activity_sync_state state
  ON state.tenant_id = registration.tenant_id
 AND state.owner_actor_id = registration.represented_human_actor_id
WHERE registration.agent_type = 'anotherme'
  AND registration.status = 'active'
  AND registration.agent_management_id IS NOT NULL
  AND registration.represented_human_actor_id IS NOT NULL
  AND (
    EXISTS (
      SELECT 1
      FROM user_memory_revisions umr
      WHERE umr.tenant_id = registration.tenant_id
        AND umr.owner_actor_id = registration.represented_human_actor_id
        AND umr.version > coalesce(state.synced_memory_version, 0)
        AND umr.source IN ('daily', 'weekly', 'rollback')
    )
    OR (
      current.revision_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM (
          SELECT count(*)::integer AS msg_count,
                 coalesce(sum(least(octet_length(btrim(message.body)), sqlc.arg(style_max_message_bytes)::integer)), 0)::bigint AS total_bytes
          FROM messages message
          JOIN rooms room
            ON room.id = message.room_id
           AND room.tenant_id = message.tenant_id
          WHERE message.tenant_id = registration.tenant_id
            AND message.author_actor_id = registration.represented_human_actor_id
            AND message.message_kind = 'conversation'
            AND message.card_context_message_id IS NULL
            AND room.deleted_at IS NULL
            AND octet_length(btrim(message.body)) >= sqlc.arg(style_min_message_bytes)::integer
            AND message.created_at > coalesce(
                  state.synced_style_at,
                  clock_timestamp() - make_interval(secs => sqlc.arg(style_initial_lookback_seconds)::double precision)
                )
        ) stats
        WHERE (stats.msg_count >= sqlc.arg(style_min_count)::integer AND stats.total_bytes >= sqlc.arg(style_min_total_bytes)::bigint)
           OR (
                (state.synced_style_at IS NULL OR state.synced_style_at <= clock_timestamp() - make_interval(secs => sqlc.arg(style_weekly_interval_seconds)::double precision))
                AND stats.msg_count >= sqlc.arg(style_weekly_min_count)::integer
                AND stats.total_bytes >= sqlc.arg(style_weekly_min_total_bytes)::bigint
              )
      )
    )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM personal_profile_builds build
    WHERE build.tenant_id = registration.tenant_id
      AND build.owner_actor_id = registration.represented_human_actor_id
      AND build.expires_at > clock_timestamp()
  )
  AND NOT EXISTS (
    SELECT 1
    FROM personal_profile_generations generation
    WHERE generation.tenant_id = registration.tenant_id
      AND generation.owner_actor_id = registration.represented_human_actor_id
      AND generation.status IN ('queued', 'running')
  )
  AND NOT EXISTS (
    SELECT 1
    FROM river_job job
    WHERE job.kind = 'personal_profile.activity_sync'
      AND job.args->>'tenant_id' = registration.tenant_id
      AND job.args->>'owner_actor_id' = registration.represented_human_actor_id
      AND (
        job.state IN ('available', 'pending', 'retryable', 'running', 'scheduled')
        OR (
          job.state IN ('cancelled', 'completed', 'discarded')
          AND job.finalized_at >= clock_timestamp() - make_interval(secs => sqlc.arg(cooldown_seconds)::double precision)
        )
      )
  )
ORDER BY registration.tenant_id ASC, registration.represented_human_actor_id ASC, coalesce(state.updated_at, current.updated_at, to_timestamp(0)) ASC
LIMIT sqlc.arg(batch_limit)::integer;

-- name: GetPersonalProfileActivitySyncState :one
SELECT synced_memory_version, synced_style_at
FROM personal_profile_activity_sync_state
WHERE tenant_id = $1
  AND owner_actor_id = $2;

-- name: GetPersonalProfileCurrentRevisionID :one
SELECT revision_id
FROM personal_profile_currents
WHERE tenant_id = $1
  AND owner_actor_id = $2;

-- name: ListUserMemorySyncSnapshots :many
WITH latest AS (
  SELECT max(version)::integer AS max_version
  FROM user_memory_revisions
  WHERE tenant_id = sqlc.arg(tenant_id)
    AND owner_actor_id = sqlc.arg(owner_actor_id)
),
profile_versions AS (
  SELECT version
  FROM user_memory_revisions
  WHERE tenant_id = sqlc.arg(tenant_id)
    AND owner_actor_id = sqlc.arg(owner_actor_id)
    AND version > sqlc.arg(synced_memory_version)::integer
    AND source = 'profile'
),
boundary_versions AS (
  SELECT sqlc.arg(synced_memory_version)::integer AS version
  WHERE sqlc.arg(synced_memory_version)::integer > 0
  UNION
  SELECT max_version AS version
  FROM latest
  WHERE max_version IS NOT NULL
    AND max_version > sqlc.arg(synced_memory_version)::integer
  UNION
  SELECT version FROM profile_versions
  UNION
  SELECT (
    SELECT max(prev.version)
    FROM user_memory_revisions prev
    WHERE prev.tenant_id = sqlc.arg(tenant_id)
      AND prev.owner_actor_id = sqlc.arg(owner_actor_id)
      AND prev.version < pv.version
  ) AS version
  FROM profile_versions pv
)
SELECT umr.version, umr.source, umr.sections, umr.markdown, umr.created_at
FROM user_memory_revisions umr
JOIN boundary_versions bv
  ON bv.version = umr.version
WHERE umr.tenant_id = sqlc.arg(tenant_id)
  AND umr.owner_actor_id = sqlc.arg(owner_actor_id)
ORDER BY umr.version ASC;

-- name: GetLatestUserMemoryRevision :one
SELECT version, markdown, base_profile_revision_id
FROM user_memory_revisions
WHERE tenant_id = $1
  AND owner_actor_id = $2
ORDER BY version DESC
LIMIT 1;

-- name: HasPendingNonActivityProfileRevisionsSince :one
SELECT (
  CASE
    WHEN sqlc.narg(since_revision_id)::text IS NULL THEN EXISTS (
      SELECT 1
      FROM personal_profile_revisions r
      WHERE r.tenant_id = sqlc.arg(tenant_id)
        AND r.owner_actor_id = sqlc.arg(owner_actor_id)
        AND r.prompt_version <> 'activity-sync-v1'
    )
    WHEN NOT EXISTS (
      SELECT 1
      FROM personal_profile_revisions base
      WHERE base.id = sqlc.narg(since_revision_id)::text
        AND base.tenant_id = sqlc.arg(tenant_id)
        AND base.owner_actor_id = sqlc.arg(owner_actor_id)
    ) THEN true
    ELSE EXISTS (
      SELECT 1
      FROM personal_profile_revisions r
      JOIN personal_profile_revisions base
        ON base.id = sqlc.narg(since_revision_id)::text
       AND base.tenant_id = r.tenant_id
       AND base.owner_actor_id = r.owner_actor_id
      WHERE r.tenant_id = sqlc.arg(tenant_id)
        AND r.owner_actor_id = sqlc.arg(owner_actor_id)
        AND r.prompt_version <> 'activity-sync-v1'
        AND r.id <> base.id
        AND r.created_at >= base.created_at
    )
  END
)::boolean;

-- name: CountHumanStyleMessages :one
SELECT count(*)::integer AS msg_count,
       coalesce(sum(least(octet_length(btrim(message.body)), sqlc.arg(max_message_bytes)::integer)), 0)::bigint AS total_bytes,
       max(message.created_at)::timestamptz AS newest_at
FROM messages message
JOIN rooms room
  ON room.id = message.room_id
 AND room.tenant_id = message.tenant_id
WHERE message.tenant_id = sqlc.arg(tenant_id)
  AND message.author_actor_id = sqlc.arg(owner_actor_id)
  AND message.message_kind = 'conversation'
  AND message.card_context_message_id IS NULL
  AND room.deleted_at IS NULL
  AND octet_length(btrim(message.body)) >= sqlc.arg(min_message_bytes)::integer
  AND message.created_at > sqlc.arg(since_at)::timestamptz;

-- name: ListHumanStyleMessages :many
SELECT message.id,
       message.body,
       message.created_at,
       (room.direct_agent_actor_id IS NOT NULL)::boolean AS is_direct
FROM messages message
JOIN rooms room
  ON room.id = message.room_id
 AND room.tenant_id = message.tenant_id
WHERE message.tenant_id = sqlc.arg(tenant_id)
  AND message.author_actor_id = sqlc.arg(owner_actor_id)
  AND message.message_kind = 'conversation'
  AND message.card_context_message_id IS NULL
  AND room.deleted_at IS NULL
  AND octet_length(btrim(message.body)) >= sqlc.arg(min_message_bytes)::integer
  AND message.created_at > sqlc.arg(since_at)::timestamptz
  AND message.created_at <= sqlc.arg(until_at)::timestamptz
ORDER BY message.created_at DESC, message.id DESC
LIMIT sqlc.arg(sample_limit)::integer;

-- name: AdvancePersonalProfileActivityWatermarks :exec
INSERT INTO personal_profile_activity_sync_state (
    tenant_id,
    owner_actor_id,
    synced_memory_version,
    synced_style_at,
    updated_at
)
VALUES (
    sqlc.arg(tenant_id),
    sqlc.arg(owner_actor_id),
    sqlc.arg(synced_memory_version)::integer,
    sqlc.narg(synced_style_at)::timestamptz,
    now()
)
ON CONFLICT (tenant_id, owner_actor_id) DO UPDATE
SET synced_memory_version = greatest(
      personal_profile_activity_sync_state.synced_memory_version,
      EXCLUDED.synced_memory_version
    ),
    synced_style_at = CASE
      WHEN EXCLUDED.synced_style_at IS NULL THEN personal_profile_activity_sync_state.synced_style_at
      WHEN personal_profile_activity_sync_state.synced_style_at IS NULL THEN EXCLUDED.synced_style_at
      ELSE greatest(personal_profile_activity_sync_state.synced_style_at, EXCLUDED.synced_style_at)
    END,
    updated_at = now();

-- name: AdvanceUserMemoryBaseProfileRevision :exec
UPDATE user_memory_revisions
SET base_profile_revision_id = sqlc.arg(base_profile_revision_id)
WHERE tenant_id = sqlc.arg(tenant_id)
  AND owner_actor_id = sqlc.arg(owner_actor_id)
  AND version = sqlc.arg(version)::integer;
