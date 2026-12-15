-- name: ListRunningRoomIDsForTenantAccount :many
-- Active Meta Local Runs with a visible status Room that have not replied, plus
-- visible non-quiet running background Tasks (delegated from the Room or
-- started by Voice Live for that home Room), light the Room; a Thread lights
-- its parent. Queued Runs and pending background Tasks whose Local Computer is
-- not online stay off the sidebar so an offline Computer never leaves a Room
-- spinning indefinitely, while Cloud Agents and online Computers stay aligned
-- with active work.
SELECT room.id
FROM agent_local_runs run
JOIN agent_execution_contexts context ON context.context_key=run.context_key
JOIN active_room_members agent_member
  ON agent_member.room_id=context.room_id
 AND agent_member.actor_id=context.agent_actor_id
 AND agent_member.membership_epoch_id=context.membership_epoch_id
JOIN rooms status_room
  ON status_room.id=run.status_room_id
 AND status_room.tenant_id=context.tenant_id
JOIN rooms room
  ON room.id=context.room_id
 AND room.tenant_id=context.tenant_id
JOIN actors caller
  ON caller.tenant_id=room.tenant_id
 AND caller.account_id=sqlc.arg(account_id)::text
 AND caller.kind='human'
JOIN active_room_members membership
  ON membership.room_id=room.id
 AND membership.actor_id=caller.id
LEFT JOIN agent_registrations registration
  ON registration.actor_id=context.agent_actor_id
 AND registration.tenant_id=context.tenant_id
LEFT JOIN local_computers computer
  ON computer.computer_id=registration.computer_id
 AND computer.removed_at IS NULL
WHERE context.context_kind='meta'
  AND context.tenant_id=sqlc.arg(tenant_id)::text
  AND (
    run.status='running'
    OR (
      run.status='queued'
      AND (
        coalesce(registration.computer_id,'')=''
        OR computer.status='online'
      )
    )
  )
  AND run.status_room_id IS NOT NULL
  AND NOT agent_local_run_replied(run.run_id)
  AND status_room.deleted_at IS NULL
  AND status_room.deletion_started_at IS NULL
  AND room_actor_participating(status_room.id,caller.id)
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND room_actor_participating(room.id,caller.id)
UNION
SELECT room.id
FROM work_items item
JOIN task_execution_generations generation
  ON generation.task_id=item.id
 AND generation.tenant_id=item.tenant_id
 AND generation.generation=item.task_execution_generation
CROSS JOIN LATERAL (
  SELECT origin.room_id
  FROM work_item_room_links origin
  WHERE origin.work_item_id=item.id
    AND origin.tenant_id=item.tenant_id
    AND origin.link_type='origin'
  UNION
  SELECT live.home_room_id AS room_id
  FROM voice_live_tasks live
  WHERE live.work_item_id=item.id
) task_link
JOIN rooms task_room
  ON task_room.id=task_link.room_id
 AND task_room.tenant_id=item.tenant_id
JOIN rooms room
  ON room.id=COALESCE(task_room.parent_room_id,task_room.id)
 AND room.tenant_id=item.tenant_id
JOIN actors caller
  ON caller.tenant_id=room.tenant_id
 AND caller.account_id=sqlc.arg(account_id)::text
 AND caller.kind='human'
JOIN active_room_members membership
  ON membership.room_id=room.id
 AND membership.actor_id=caller.id
JOIN agent_registrations registration
  ON registration.actor_id=generation.result_agent_actor_id
 AND registration.tenant_id=item.tenant_id
 AND registration.status='active'
LEFT JOIN local_computers computer
  ON computer.computer_id=registration.computer_id
 AND computer.removed_at IS NULL
WHERE item.tenant_id=sqlc.arg(tenant_id)::text
  AND item.kind='task'
  AND item.archived_at IS NULL
  AND NOT item.quiet
  AND item.task_execution_generation IS NOT NULL
  AND item.task_execution_status='running'
  AND (
    coalesce(registration.computer_id,'')=''
    OR computer.status='online'
    OR EXISTS (
      SELECT 1
      FROM agent_execution_contexts alter_ego_context
      JOIN agent_local_runs alter_ego_run
        ON alter_ego_run.context_key=alter_ego_context.context_key
      WHERE alter_ego_context.tenant_id=item.tenant_id
        AND alter_ego_context.context_kind='alter_ego'
        AND alter_ego_context.agent_actor_id=generation.result_agent_actor_id
        AND alter_ego_context.task_id=item.id
        AND alter_ego_run.status='running'
    )
  )
  AND task_room.deleted_at IS NULL
  AND task_room.deletion_started_at IS NULL
  AND room_actor_participating(task_room.id,caller.id)
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND room_actor_participating(room.id,caller.id)
ORDER BY id;

-- name: ListFailedRoomIDsForTenantAccount :many
-- The latest Local Run of a visible Room in the last 7 days failed; a Thread's
-- Runs count for its parent.
SELECT latest.room_id
FROM (
    SELECT DISTINCT ON (room.id) room.id AS room_id, run.status
    FROM room_agent_runs run
    JOIN rooms status_room ON status_room.id=run.room_id AND status_room.tenant_id=run.tenant_id
    JOIN rooms room ON room.id=run.context_room_id AND room.tenant_id=run.tenant_id
    JOIN actors caller ON caller.tenant_id=room.tenant_id
      AND caller.account_id=sqlc.arg(account_id)::text AND caller.kind='human'
    JOIN active_room_members membership ON membership.room_id=room.id AND membership.actor_id=caller.id
    WHERE run.created_at > clock_timestamp() - interval '7 days'
      AND run.tenant_id=sqlc.arg(tenant_id)::text
      AND status_room.deleted_at IS NULL AND status_room.deletion_started_at IS NULL
      AND room_actor_participating(status_room.id,caller.id)
      AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
      AND room_actor_participating(room.id,caller.id)
    ORDER BY room.id, run.created_at DESC, run.run_id DESC
) latest
WHERE latest.status='failed'
ORDER BY latest.room_id;

-- name: GetRoomRunForControl :one
-- Stop finds a Run shown in the Room whatever its state. Such a Run belongs to
-- a Context of the Room or, for a Thread, of its parent.
SELECT run.run_id,run.status,run.context_room_id,run.agent_management_id,run.agent_actor_id,
       ARRAY(
           SELECT DISTINCT message.id
           FROM agent_runtime_inputs input
           LEFT JOIN agent_local_run_inputs link ON input.context_key=link.context_key AND input.input_id=link.input_id
           CROSS JOIN LATERAL (
               SELECT input.source_message_id AS message_id
               UNION
               SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(input.payload->'invocationMessageIds')='array'
                   THEN input.payload->'invocationMessageIds' ELSE '[]'::jsonb END)
           ) source
           JOIN messages message ON message.id=source.message_id AND message.room_id=sqlc.arg(room_id)::text AND message.tenant_id=run.tenant_id
           WHERE input.context_key=run.context_key
             AND (link.run_id=run.run_id OR (input.status='steering' AND run.status='running'))
           ORDER BY message.id
       )::text[] AS message_ids
FROM room_agent_runs run
WHERE run.room_id=sqlc.arg(room_id)::text
  AND run.context_room_id=collaboration_membership_room_id(sqlc.arg(room_id)::text)
  AND run.tenant_id=sqlc.arg(tenant_id)::text
  AND run.run_id=sqlc.arg(run_id)::text;
