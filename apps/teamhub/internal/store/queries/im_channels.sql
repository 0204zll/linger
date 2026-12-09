-- name: ListIMChannelBindingsForActor :many
SELECT id, tenant_id, account_id, human_actor_id, provider, enabled,
       sealed_credentials, config_json, adapter_state_json,
       outbound_room_id, outbound_room_seq, pending_card_json,
       runtime_status, runtime_error_code, cooldown_until,
       last_inbound_at, last_outbound_at, created_at, updated_at
FROM im_channel_bindings
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND human_actor_id = sqlc.arg(human_actor_id)::text
ORDER BY created_at ASC;

-- name: GetIMChannelBindingForActor :one
SELECT id, tenant_id, account_id, human_actor_id, provider, enabled,
       sealed_credentials, config_json, adapter_state_json,
       outbound_room_id, outbound_room_seq, pending_card_json,
       runtime_status, runtime_error_code, cooldown_until,
       last_inbound_at, last_outbound_at, created_at, updated_at
FROM im_channel_bindings
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND human_actor_id = sqlc.arg(human_actor_id)::text
  AND provider = sqlc.arg(provider)::text;

-- name: GetIMChannelBindingByID :one
SELECT id, tenant_id, account_id, human_actor_id, provider, enabled,
       sealed_credentials, config_json, adapter_state_json,
       outbound_room_id, outbound_room_seq, pending_card_json,
       runtime_status, runtime_error_code, cooldown_until,
       last_inbound_at, last_outbound_at, created_at, updated_at
FROM im_channel_bindings
WHERE id = sqlc.arg(id)::text;

-- name: ListEnabledIMChannelBindings :many
SELECT b.id, b.tenant_id, b.account_id, b.human_actor_id, b.provider, b.enabled,
       b.sealed_credentials, b.config_json, b.adapter_state_json,
       b.outbound_room_id, b.outbound_room_seq, b.pending_card_json,
       b.runtime_status, b.runtime_error_code, b.cooldown_until,
       b.last_inbound_at, b.last_outbound_at, b.created_at, b.updated_at,
       reg.actor_id AS another_me_actor_id,
       room.id AS another_me_room_id
FROM im_channel_bindings b
LEFT JOIN agent_registrations reg
  ON reg.tenant_id = b.tenant_id
 AND reg.represented_human_actor_id = b.human_actor_id
 AND reg.agent_type = 'anotherme'
 AND reg.status = 'active'
LEFT JOIN rooms room
  ON room.tenant_id = reg.tenant_id
 AND room.channel_kind = b.provider
 AND room.channel_human_actor_id = reg.represented_human_actor_id
 AND room.channel_agent_actor_id = reg.actor_id
 AND room.deletion_started_at IS NULL
WHERE b.enabled = true
ORDER BY b.created_at ASC;

-- name: ListEnabledIMChannelWakeRoomIDs :many
SELECT DISTINCT COALESCE(room.id, b.outbound_room_id)::text AS room_id
FROM im_channel_bindings b
LEFT JOIN agent_registrations reg
  ON reg.tenant_id = b.tenant_id
 AND reg.represented_human_actor_id = b.human_actor_id
 AND reg.agent_type = 'anotherme'
 AND reg.status = 'active'
LEFT JOIN rooms room
  ON room.tenant_id = reg.tenant_id
 AND room.channel_kind = b.provider
 AND room.channel_human_actor_id = reg.represented_human_actor_id
 AND room.channel_agent_actor_id = reg.actor_id
 AND room.deletion_started_at IS NULL
WHERE b.enabled = true
  AND COALESCE(room.id, b.outbound_room_id) IS NOT NULL
  AND COALESCE(room.id, b.outbound_room_id) <> '';

-- name: HasEnabledIMChannelBindingForRoom :one
SELECT (
    EXISTS (
        SELECT 1
        FROM im_channel_bindings b
        WHERE b.enabled = true
          AND b.outbound_room_id = sqlc.arg(room_id)::text
    )
    OR EXISTS (
        SELECT 1
        FROM rooms r
        JOIN im_channel_bindings b
          ON b.tenant_id = r.tenant_id
         AND b.human_actor_id = r.channel_human_actor_id
         AND b.provider = r.channel_kind
         AND b.enabled = true
        WHERE r.id = sqlc.arg(room_id)::text
          AND r.channel_kind IS NOT NULL
          AND r.deletion_started_at IS NULL
    )
)::boolean AS has_binding;

-- name: GetChannelRoomForActor :one
SELECT r.id AS room_id, r.channel_agent_actor_id AS agent_actor_id
FROM rooms r
JOIN agent_registrations reg
  ON reg.tenant_id = r.tenant_id
 AND reg.actor_id = r.channel_agent_actor_id
 AND reg.represented_human_actor_id = r.channel_human_actor_id
 AND reg.agent_type = 'anotherme'
 AND reg.status = 'active'
WHERE r.tenant_id = sqlc.arg(tenant_id)::text
  AND r.channel_human_actor_id = sqlc.arg(human_actor_id)::text
  AND r.channel_kind = sqlc.arg(channel_kind)::text
  AND r.deletion_started_at IS NULL
LIMIT 1;

-- name: GetIMChannelDecisionState :one
SELECT room_id,
       status,
       (status = 'pending' AND (expires_at IS NULL OR expires_at > clock_timestamp()))::boolean AS open
FROM decisions
WHERE id = sqlc.arg(decision_id)::text;

-- name: IsDocumentBoundToRoom :one
SELECT EXISTS (
    SELECT 1
    FROM document_context_bindings
    WHERE document_id = sqlc.arg(document_id)::text
      AND binding_kind = 'room'
      AND room_id = sqlc.arg(room_id)::text
      AND status = 'active'
)::boolean AS bound;

-- name: UpsertIMChannelBinding :one
INSERT INTO im_channel_bindings (
    id, tenant_id, account_id, human_actor_id, provider, enabled,
    sealed_credentials, config_json, adapter_state_json,
    outbound_room_id, outbound_room_seq, pending_card_json,
    runtime_status, runtime_error_code, cooldown_until
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(account_id)::text,
    sqlc.arg(human_actor_id)::text,
    sqlc.arg(provider)::text,
    true,
    sqlc.arg(sealed_credentials)::bytea,
    sqlc.arg(config_json)::jsonb,
    '{}'::jsonb,
    sqlc.narg(outbound_room_id)::text,
    sqlc.arg(outbound_room_seq)::bigint,
    NULL,
    'starting',
    NULL,
    NULL
)
ON CONFLICT (tenant_id, human_actor_id, provider) DO UPDATE SET
    id = EXCLUDED.id,
    account_id = EXCLUDED.account_id,
    enabled = true,
    sealed_credentials = EXCLUDED.sealed_credentials,
    config_json = EXCLUDED.config_json,
    adapter_state_json = '{}'::jsonb,
    outbound_room_id = EXCLUDED.outbound_room_id,
    outbound_room_seq = EXCLUDED.outbound_room_seq,
    pending_card_json = NULL,
    runtime_status = 'starting',
    runtime_error_code = NULL,
    cooldown_until = NULL,
    last_inbound_at = NULL,
    last_outbound_at = NULL,
    updated_at = now()
RETURNING id, tenant_id, account_id, human_actor_id, provider, enabled,
          sealed_credentials, config_json, adapter_state_json,
          outbound_room_id, outbound_room_seq, pending_card_json,
          runtime_status, runtime_error_code, cooldown_until,
          last_inbound_at, last_outbound_at, created_at, updated_at;

-- name: SetIMChannelBindingEnabled :one
UPDATE im_channel_bindings
SET id = CASE
        WHEN NOT enabled AND sqlc.arg(enabled)::boolean AND btrim(COALESCE(sqlc.narg(new_id)::text, '')) <> ''
        THEN sqlc.narg(new_id)::text
        ELSE id
    END,
    enabled = sqlc.arg(enabled)::boolean,
    runtime_status = CASE WHEN sqlc.arg(enabled)::boolean THEN 'starting' ELSE 'disconnected' END,
    runtime_error_code = NULL,
    cooldown_until = NULL,
    outbound_room_id = CASE WHEN sqlc.arg(enabled)::boolean THEN sqlc.narg(outbound_room_id)::text ELSE NULL END,
    outbound_room_seq = CASE WHEN sqlc.arg(enabled)::boolean THEN sqlc.arg(outbound_room_seq)::bigint ELSE 0 END,
    pending_card_json = NULL,
    updated_at = now()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND human_actor_id = sqlc.arg(human_actor_id)::text
  AND provider = sqlc.arg(provider)::text
  -- Optimistic guard: a stale or concurrent toggle never rewinds a live cursor.
  AND id = sqlc.arg(expected_id)::text
  AND enabled <> sqlc.arg(enabled)::boolean
RETURNING id, tenant_id, account_id, human_actor_id, provider, enabled,
          sealed_credentials, config_json, adapter_state_json,
          outbound_room_id, outbound_room_seq, pending_card_json,
          runtime_status, runtime_error_code, cooldown_until,
          last_inbound_at, last_outbound_at, created_at, updated_at;

-- name: DeleteIMChannelBinding :execrows
DELETE FROM im_channel_bindings
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND human_actor_id = sqlc.arg(human_actor_id)::text
  AND provider = sqlc.arg(provider)::text;

-- name: UpdateIMChannelRuntimeState :execrows
UPDATE im_channel_bindings
SET runtime_status = COALESCE(sqlc.narg(runtime_status)::text, runtime_status),
    runtime_error_code = CASE
        WHEN sqlc.arg(set_runtime_error_code)::boolean THEN sqlc.narg(runtime_error_code)::text
        ELSE runtime_error_code
    END,
    cooldown_until = CASE
        WHEN sqlc.arg(clear_cooldown)::boolean THEN NULL
        WHEN sqlc.narg(cooldown_until)::timestamptz IS NOT NULL THEN sqlc.narg(cooldown_until)::timestamptz
        ELSE cooldown_until
    END,
    adapter_state_json = CASE
        WHEN sqlc.narg(adapter_state_patch)::jsonb IS NOT NULL THEN
            CASE
                WHEN btrim(COALESCE(adapter_state_json->>'remote_user_id', '')) <> ''
                THEN (adapter_state_json || sqlc.narg(adapter_state_patch)::jsonb)
                     || jsonb_build_object('remote_user_id', adapter_state_json->'remote_user_id')
                WHEN btrim(COALESCE(config_json->>'remote_user_id', '')) <> ''
                THEN (adapter_state_json || sqlc.narg(adapter_state_patch)::jsonb) - 'remote_user_id'
                ELSE adapter_state_json || sqlc.narg(adapter_state_patch)::jsonb
            END
        ELSE adapter_state_json
    END,
    outbound_room_id = COALESCE(sqlc.narg(outbound_room_id)::text, outbound_room_id),
    outbound_room_seq = CASE
        WHEN sqlc.narg(outbound_room_id)::text IS NOT NULL
         AND outbound_room_id IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
        THEN COALESCE(sqlc.narg(outbound_room_seq)::bigint, 0)
        ELSE GREATEST(outbound_room_seq, COALESCE(sqlc.narg(outbound_room_seq)::bigint, 0))
    END,
    pending_card_json = CASE
        WHEN sqlc.narg(outbound_room_id)::text IS NOT NULL
         AND outbound_room_id IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
        THEN sqlc.narg(pending_card_json)::jsonb
        WHEN sqlc.arg(clear_pending_card)::boolean THEN
            CASE
                WHEN sqlc.narg(clear_pending_card_decision_id)::text IS NULL
                  OR pending_card_json->>'decisionId' = sqlc.narg(clear_pending_card_decision_id)::text
                THEN NULL
                ELSE pending_card_json
            END
        WHEN sqlc.narg(pending_card_json)::jsonb IS NOT NULL THEN sqlc.narg(pending_card_json)::jsonb
        ELSE pending_card_json
    END,
    last_inbound_at = CASE
        WHEN sqlc.arg(touch_inbound)::boolean THEN now()
        ELSE last_inbound_at
    END,
    last_outbound_at = CASE
        WHEN sqlc.arg(touch_outbound)::boolean THEN now()
        ELSE last_outbound_at
    END,
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND enabled = true;

-- name: ClearIMChannelPendingCardByDecision :exec
UPDATE im_channel_bindings
SET pending_card_json = NULL,
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND pending_card_json->>'decisionId' = sqlc.arg(decision_id)::text;

-- name: MergeIMChannelAdapterState :exec
UPDATE im_channel_bindings
SET adapter_state_json = CASE
        WHEN sqlc.narg(adapter_state_patch)::jsonb IS NOT NULL THEN
            CASE
                WHEN btrim(COALESCE(adapter_state_json->>'remote_user_id', '')) <> ''
                THEN (adapter_state_json || sqlc.narg(adapter_state_patch)::jsonb)
                     || jsonb_build_object('remote_user_id', adapter_state_json->'remote_user_id')
                WHEN btrim(COALESCE(config_json->>'remote_user_id', '')) <> ''
                THEN (adapter_state_json || sqlc.narg(adapter_state_patch)::jsonb) - 'remote_user_id'
                ELSE adapter_state_json || sqlc.narg(adapter_state_patch)::jsonb
            END
        ELSE adapter_state_json
    END,
    last_inbound_at = now(),
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND enabled = true;
