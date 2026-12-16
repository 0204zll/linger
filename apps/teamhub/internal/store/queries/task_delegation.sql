-- name: GetDelegatedTaskForCoordinator :one
-- Only the Meta of the Task's origin Room sees and manages it, so
-- a Task is addressed by its Agent and its origin Room together.
SELECT item.id AS task_id,item.tenant_id,item.title,item.created_at,
       item.task_execution_generation::bigint AS generation,
       sqlc.arg(origin_room_id)::text AS origin_room_id,
       COALESCE(work_room.room_id,'')::text AS work_room_id
FROM work_items item
JOIN task_execution_generations generation
  ON generation.task_id=item.id AND generation.tenant_id=item.tenant_id
 AND generation.generation=item.task_execution_generation
 AND generation.result_agent_actor_id=sqlc.arg(agent_actor_id)::text

LEFT JOIN work_item_room_links work_room
  ON work_room.work_item_id=item.id AND work_room.tenant_id=item.tenant_id
 AND work_room.link_type='work'
WHERE item.id=sqlc.arg(task_id)::text
  AND item.tenant_id=sqlc.arg(tenant_id)::text
  AND item.kind='task'
  AND item.archived_at IS NULL
  AND (EXISTS (SELECT 1 FROM work_item_room_links origin WHERE origin.work_item_id=item.id AND origin.link_type='origin' AND origin.room_id=sqlc.arg(origin_room_id)::text)
   OR EXISTS (SELECT 1 FROM voice_live_tasks voice WHERE voice.work_item_id=item.id AND voice.home_room_id=sqlc.arg(origin_room_id)::text));

-- name: ListDelegatedTasksForCoordinator :many
SELECT item.id AS task_id,item.title,item.created_at,
       COALESCE(item.task_execution_status,'')::text AS status,
       COALESCE(item.task_execution_reason_code,'')::text AS reason_code,
       item.task_execution_updated_at::timestamptz AS updated_at
FROM work_items item
JOIN task_execution_generations generation
  ON generation.task_id=item.id AND generation.tenant_id=item.tenant_id
 AND generation.generation=item.task_execution_generation
 AND generation.result_agent_actor_id=sqlc.arg(agent_actor_id)::text

WHERE item.tenant_id=sqlc.arg(tenant_id)::text
  AND item.kind='task'
  AND item.archived_at IS NULL
  AND (EXISTS (SELECT 1 FROM work_item_room_links origin WHERE origin.work_item_id=item.id AND origin.link_type='origin' AND origin.room_id=sqlc.arg(origin_room_id)::text)
   OR EXISTS (SELECT 1 FROM voice_live_tasks voice WHERE voice.work_item_id=item.id AND voice.home_room_id=sqlc.arg(origin_room_id)::text))
ORDER BY item.created_at DESC,item.id DESC
LIMIT 50;

-- name: ListDelegatedTaskPendingApprovals :many
-- Approvals the Task's AlterEgo is waiting on: Runtime permission cards of
-- its Context and the other approvals it asked for. Connection, computer
-- permission, web search key and Document access cards are not approvals.
SELECT CASE WHEN decision.kind='runtime_permission' THEN 'permission' ELSE 'connector' END::text AS kind,
       decision.id,
       COALESCE(decision.view->>'title','')::text AS title,
       decision.created_at,decision.expires_at
FROM decisions decision
WHERE decision.tenant_id=sqlc.arg(tenant_id)::text
  AND decision.alter_ego_task_id=sqlc.arg(task_id)::text
  AND decision.status='pending'
  AND decision.kind NOT IN ('connection_auth','provider_key','browser_connection','computer_permission','document_access','search_key','web_site_auth')
  AND (decision.kind<>'runtime_permission' OR decision.request->>'context_key'=sqlc.arg(context_key)::text)
ORDER BY decision.created_at,decision.id;

-- name: GetAgentLocalRunFinalResponse :one
SELECT COALESCE(terminal->>'finalResponse','')::text AS final_response
FROM agent_local_runs
WHERE run_id=sqlc.arg(run_id)::text
  AND context_key=sqlc.arg(context_key)::text;

-- name: GetLatestTaskMetaCallbackMessage :one
SELECT body,created_at
FROM task_meta_callback_messages
WHERE task_id=sqlc.arg(task_id)::text
  AND tenant_id=sqlc.arg(tenant_id)::text
ORDER BY meta_seq DESC
LIMIT 1;

-- name: SetDelegatedTaskStatus :execrows
-- A Meta input or stop changes a Task outside the Worker lease, so it
-- releases any lease and makes the Task due at once.
UPDATE work_items
SET task_execution_status=sqlc.arg(next_status)::text,
    task_execution_reason_code=sqlc.narg(reason_code)::text,
    task_execution_revision=task_execution_revision+1,
    task_execution_updated_at=clock_timestamp(),
    task_next_reconcile_at=clock_timestamp(),
    task_worker_id=NULL,
    task_lease_token_hash=NULL,
    task_lease_expires_at=NULL
WHERE id=sqlc.arg(task_id)::text
  AND tenant_id=sqlc.arg(tenant_id)::text
  AND task_execution_generation=sqlc.arg(generation)::bigint
  AND task_execution_revision=sqlc.arg(expected_execution_revision)::bigint
  AND task_execution_status=sqlc.arg(expected_status)::text;

-- name: GetDelegatedTaskForAlterEgo :one
-- The Task an AlterEgo Context belongs to, for routing an approval result
-- back into that Task's input.
SELECT item.id AS task_id,item.tenant_id,generation.result_agent_actor_id
FROM work_items item
JOIN task_execution_generations generation
  ON generation.task_id=item.id AND generation.tenant_id=item.tenant_id
 AND generation.generation=item.task_execution_generation
JOIN task_execution_participants participant
  ON participant.task_id=item.id AND participant.tenant_id=item.tenant_id
 AND participant.generation=item.task_execution_generation
 AND participant.agent_management_id=sqlc.arg(agent_management_id)::text
WHERE item.id=sqlc.arg(task_id)::text
  AND item.kind='task'
  AND item.archived_at IS NULL;

-- name: ListRoomBackgroundTasks :many
-- The background Tasks this Room's Meta delegated that are still running,
-- oldest first. Waiting for an approval counts as running.
SELECT item.id, item.title, item.description, item.created_at, item.task_execution_status
FROM work_item_room_links origin
JOIN work_items item ON item.id=origin.work_item_id AND item.tenant_id=origin.tenant_id
WHERE origin.room_id=sqlc.arg(room_id)::text AND origin.tenant_id=sqlc.arg(tenant_id)::text
  AND origin.link_type='origin' AND item.kind='task' AND item.archived_at IS NULL
  AND item.task_execution_status IN ('running','waiting_for_approval')
ORDER BY item.created_at, item.id
LIMIT 50;

-- name: ListRoomRunningTasks :many
-- The Tasks running for this Room, oldest first: the background Tasks its Meta
-- delegated and the tasks Live started with it as their home Room; live
-- marks the latter, which have no Meta. quiet marks a Task started during a
-- proactive wake or a Routine that serves a Tracking Item.
SELECT item.id, item.title, item.description, item.created_at, item.quiet,
       EXISTS (SELECT 1 FROM voice_live_tasks voice WHERE voice.work_item_id=item.id)::boolean AS live
FROM work_items item
WHERE item.id IN (
    SELECT origin.work_item_id FROM work_item_room_links origin
    WHERE origin.room_id=sqlc.arg(room_id)::text AND origin.tenant_id=sqlc.arg(tenant_id)::text AND origin.link_type='origin'
    UNION
    SELECT live.work_item_id FROM voice_live_tasks live WHERE live.home_room_id=sqlc.arg(room_id)::text
  )
  AND item.tenant_id=sqlc.arg(tenant_id)::text AND item.kind='task' AND item.archived_at IS NULL
  AND item.task_execution_status IN ('running','waiting_for_approval')
ORDER BY item.created_at, item.id
LIMIT 50;

-- name: ListRoomVisibleBackgroundTasks :many
-- Visible (non-quiet) background Tasks active for this Room, oldest first,
-- paired with their primary active Local Run (executing Run first, otherwise
-- next claimable Run in chat-first arrival order).
SELECT item.id, item.title, item.description, item.created_at,
       coalesce(item.task_execution_status,'')::text AS task_execution_status,
       coalesce(active_run.run_id,'')::text AS active_run_id,
       coalesce(active_run.status,'')::text AS active_run_status
FROM work_items item
LEFT JOIN task_execution_generations generation
  ON generation.task_id=item.id AND generation.tenant_id=item.tenant_id
 AND generation.generation=item.task_execution_generation
LEFT JOIN LATERAL (
  SELECT latest.run_id, latest.status
  FROM agent_execution_contexts context
  JOIN agent_local_runs latest ON latest.context_key=context.context_key
  WHERE context.context_kind='alter_ego'
    AND context.tenant_id=item.tenant_id
    AND context.task_id=item.id
    AND (generation.result_agent_actor_id IS NULL OR context.agent_actor_id=generation.result_agent_actor_id)
    AND latest.status IN ('queued','running')
  ORDER BY (latest.status='running') DESC,
           agent_local_run_serves_chat(latest.run_id) DESC,
           latest.created_at ASC,
           latest.run_id ASC
  LIMIT 1
) active_run ON true
WHERE item.id IN (
    SELECT origin.work_item_id FROM work_item_room_links origin
    WHERE origin.room_id=sqlc.arg(room_id)::text AND origin.tenant_id=sqlc.arg(tenant_id)::text AND origin.link_type='origin'
    UNION
    SELECT live.work_item_id FROM voice_live_tasks live WHERE live.home_room_id=sqlc.arg(room_id)::text
  )
  AND item.tenant_id=sqlc.arg(tenant_id)::text AND item.kind='task' AND item.archived_at IS NULL
  AND item.quiet=FALSE
  AND item.task_execution_status IN ('running','waiting_for_approval')
ORDER BY item.created_at, item.id
LIMIT 50;

-- name: ListBackgroundTaskRunLiveEvents :many
-- Latest status.changed event, highest event ordinal, latest progress
-- watermark (activity start, plan, or output proving resumed progress even
-- after a started activity finishes, without letting pre-wait tool completions
-- break waiting_background), and still-open activity.started events after the
-- latest queued transition for each active background Task Run.
WITH latest_queued AS (
  SELECT event.local_run_id, max(event.event_ordinal)::bigint AS queued_ordinal
  FROM agent_runtime_status_events event
  WHERE event.local_run_id = ANY(sqlc.arg(run_ids)::text[])
    AND event.event_type = 'status.changed'
    AND event.payload->>'status' = 'queued'
  GROUP BY event.local_run_id
),
latest_status AS (
  SELECT DISTINCT ON (event.local_run_id)
         event.local_run_id, event.event_ordinal, event.event_type, event.payload
  FROM agent_runtime_status_events event
  WHERE event.local_run_id = ANY(sqlc.arg(run_ids)::text[])
    AND event.event_type = 'status.changed'
  ORDER BY event.local_run_id, event.event_ordinal DESC
),
latest_ordinal AS (
  SELECT event.local_run_id,
         max(event.event_ordinal)::bigint AS event_ordinal,
         'ordinal.watermark'::text AS event_type,
         '{}'::jsonb AS payload
  FROM agent_runtime_status_events event
  WHERE event.local_run_id = ANY(sqlc.arg(run_ids)::text[])
  GROUP BY event.local_run_id
),
latest_progress AS (
  SELECT DISTINCT ON (event.local_run_id)
         event.local_run_id,
         event.event_ordinal,
         'progress.watermark'::text AS event_type,
         '{}'::jsonb AS payload
  FROM agent_runtime_status_events event
  WHERE event.local_run_id = ANY(sqlc.arg(run_ids)::text[])
    AND event.event_type IN ('activity.started', 'plan.updated', 'presentation.output_created')
  ORDER BY event.local_run_id, event.event_ordinal DESC
),
open_activities AS (
  SELECT started.local_run_id, started.event_ordinal, started.event_type, started.payload
  FROM agent_runtime_status_events started
  LEFT JOIN latest_queued queued ON queued.local_run_id = started.local_run_id
  WHERE started.local_run_id = ANY(sqlc.arg(run_ids)::text[])
    AND started.event_type = 'activity.started'
    AND started.event_ordinal > coalesce(queued.queued_ordinal, 0)
    AND NOT EXISTS (
      SELECT 1
      FROM agent_runtime_status_events finished
      WHERE finished.local_run_id = started.local_run_id
        AND finished.activity_id = started.activity_id
        AND finished.event_type = 'activity.finished'
    )
)
SELECT local_run_id, event_ordinal, event_type, payload
FROM (
  SELECT local_run_id, event_ordinal, event_type, payload FROM latest_status
  UNION ALL
  SELECT local_run_id, event_ordinal, event_type, payload FROM latest_ordinal
  UNION ALL
  SELECT local_run_id, event_ordinal, event_type, payload FROM latest_progress
  UNION ALL
  SELECT local_run_id, event_ordinal, event_type, payload FROM open_activities
) combined
ORDER BY local_run_id, event_ordinal;

-- name: ListTaskOriginRoomIDs :many
-- Rooms whose background Task indicator displays this visible (non-quiet) Task.
SELECT DISTINCT room_id::text AS room_id
FROM (
  SELECT origin.room_id
  FROM work_items item
  JOIN work_item_room_links origin
    ON origin.work_item_id=item.id
   AND origin.tenant_id=item.tenant_id
   AND origin.link_type='origin'
  WHERE item.id=sqlc.arg(task_id)::text
    AND item.tenant_id=sqlc.arg(tenant_id)::text
    AND item.quiet=FALSE
  UNION
  SELECT live.home_room_id AS room_id
  FROM work_items item
  JOIN voice_live_tasks live ON live.work_item_id=item.id
  WHERE item.id=sqlc.arg(task_id)::text
    AND item.tenant_id=sqlc.arg(tenant_id)::text
    AND item.quiet=FALSE
) origin_rooms
ORDER BY room_id;
