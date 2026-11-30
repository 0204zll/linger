-- +goose Up
-- Persist Run presentation visibility, queue position, and context label on
-- agent_local_runs so queued Runs, cold starts, taskmeta callbacks, quiet
-- checks, and proactive/routine wakes keep the Sidebar and Room Dock aligned
-- and upgrade monotonically when a human steers into an active background Run.
ALTER TABLE public.agent_local_runs
    ADD COLUMN visibility_kind text,
    ADD COLUMN queue_ahead integer,
    ADD COLUMN visibility_title text,
    ADD CONSTRAINT agent_local_runs_visibility_kind_check CHECK (
        visibility_kind IS NULL OR visibility_kind = ANY (ARRAY[
            'foreground'::text,
            'starting'::text,
            'background_callback'::text,
            'background_check'::text,
            'background_proactive'::text,
            'background_routine'::text
        ])
    ),
    ADD CONSTRAINT agent_local_runs_queue_ahead_check CHECK (
        queue_ahead IS NULL OR queue_ahead >= 0
    ),
    ADD CONSTRAINT agent_local_runs_visibility_title_check CHECK (
        visibility_title IS NULL OR (length(visibility_title) >= 1 AND length(visibility_title) <= 500)
    );

-- +goose StatementBegin
CREATE FUNCTION public.agent_local_run_visibility_rank(p_kind text) RETURNS integer
    LANGUAGE sql IMMUTABLE
    AS $$
SELECT CASE p_kind
    WHEN 'foreground' THEN 6
    WHEN 'starting' THEN 5
    WHEN 'background_callback' THEN 4
    WHEN 'background_check' THEN 3
    WHEN 'background_proactive' THEN 2
    WHEN 'background_routine' THEN 1
    ELSE 0
END;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE FUNCTION public.agent_runtime_meta_status_room_id(p_context text, p_inbox text) RETURNS text
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE
    v_context agent_execution_contexts%ROWTYPE;
    v_candidate text;
BEGIN
    SELECT * INTO v_context
    FROM agent_execution_contexts
    WHERE context_key = p_context;
    IF NOT FOUND OR v_context.context_kind <> 'meta' OR v_context.room_id IS NULL THEN
        RETURN NULL;
    END IF;
    IF NOT EXISTS (
        SELECT 1
        FROM active_room_members membership
        JOIN rooms room ON room.id = membership.room_id AND room.tenant_id = membership.tenant_id
        WHERE membership.room_id = v_context.room_id
          AND membership.actor_id = v_context.agent_actor_id
          AND membership.membership_epoch_id = v_context.membership_epoch_id
          AND room.tenant_id = v_context.tenant_id
          AND room.deleted_at IS NULL
          AND room.deletion_started_at IS NULL
    ) THEN
        RETURN NULL;
    END IF;

    IF starts_with(coalesce(p_inbox, ''), 'thread:') THEN
        v_candidate := substring(p_inbox FROM 8);
        IF EXISTS (
            SELECT 1 FROM rooms thread
            WHERE thread.id = v_candidate
              AND thread.tenant_id = v_context.tenant_id
              AND thread.parent_room_id = v_context.room_id
              AND thread.deleted_at IS NULL
              AND thread.deletion_started_at IS NULL
        ) THEN
            RETURN v_candidate;
        END IF;
        RETURN NULL;
    END IF;

    IF starts_with(coalesce(p_inbox, ''), 'room:') THEN
        IF substring(p_inbox FROM 6) = v_context.room_id THEN
            RETURN v_context.room_id;
        END IF;
        RETURN NULL;
    END IF;

    IF starts_with(coalesce(p_inbox, ''), 'taskmeta:') THEN
        SELECT origin.room_id INTO v_candidate
        FROM work_item_room_links origin
        JOIN rooms origin_room
          ON origin_room.id = origin.room_id
         AND origin_room.tenant_id = origin.tenant_id
         AND origin_room.deleted_at IS NULL
         AND origin_room.deletion_started_at IS NULL
        WHERE origin.work_item_id = substring(p_inbox FROM 10)
          AND origin.tenant_id = v_context.tenant_id
          AND origin.link_type = 'origin'
          AND (origin_room.id = v_context.room_id OR origin_room.parent_room_id = v_context.room_id)
        LIMIT 1;
        RETURN coalesce(v_candidate, v_context.room_id);
    END IF;

    IF starts_with(coalesce(p_inbox, ''), 'meta:') OR coalesce(p_inbox, '') = '' THEN
        RETURN v_context.room_id;
    END IF;

    RETURN NULL;
END;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE FUNCTION public.agent_runtime_input_effective_inbox(p_payload jsonb, p_inbox text) RETURNS text
    LANGUAGE sql IMMUTABLE
    AS $$
SELECT coalesce(
    nullif(btrim(p_inbox), ''),
    nullif(btrim(p_payload->'acceptedNotification'->>'inboxId'), ''),
    CASE
        WHEN jsonb_typeof(p_payload->'sourceInboxIds') = 'array'
         AND jsonb_array_length(p_payload->'sourceInboxIds') = 1
        THEN nullif(btrim(p_payload->'sourceInboxIds'->>0), '')
        ELSE NULL
    END,
    ''
);
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE FUNCTION public.agent_runtime_input_visibility_kind(
    p_payload jsonb,
    p_inbox text,
    p_source_kind text DEFAULT 'inbox'
) RETURNS text
    LANGUAGE sql IMMUTABLE
    AS $$
WITH effective AS (
    SELECT agent_runtime_input_effective_inbox(p_payload, p_inbox) AS inbox_id
)
SELECT CASE
    WHEN p_payload->>'visibilityKind' = ANY (ARRAY[
        'foreground', 'starting', 'background_callback', 'background_check', 'background_proactive', 'background_routine'
    ]) THEN p_payload->>'visibilityKind'
    WHEN starts_with(effective.inbox_id, 'taskmeta:') THEN 'background_callback'
    WHEN jsonb_typeof(p_payload->'acceptedNotification'->'messages') = 'array' THEN
        CASE
            WHEN EXISTS (
                SELECT 1 FROM jsonb_array_elements(p_payload->'acceptedNotification'->'messages') AS message(value)
                WHERE (message.value->>'messageKind' = 'agent_runtime' AND message.value->>'humanWaiting' = 'true')
                   OR message.value->>'messageKind' = 'conversation'
            ) THEN 'starting'
            WHEN EXISTS (
                SELECT 1 FROM jsonb_array_elements(p_payload->'acceptedNotification'->'messages') AS message(value)
                WHERE message.value->>'messageKind' = 'task_terminal_notice'
            ) THEN 'background_callback'
            WHEN EXISTS (
                SELECT 1 FROM jsonb_array_elements(p_payload->'acceptedNotification'->'messages') AS message(value)
                WHERE message.value->>'messageKind' = 'agent_runtime'
                  AND coalesce(message.value->>'firedRoutine', 'false') <> 'true'
            ) THEN 'background_proactive'
            WHEN EXISTS (
                SELECT 1 FROM jsonb_array_elements(p_payload->'acceptedNotification'->'messages') AS message(value)
                WHERE message.value->>'messageKind' = 'agent_runtime'
                  AND message.value->>'firedRoutine' = 'true'
            ) THEN 'background_routine'
            ELSE 'starting'
        END
    WHEN p_source_kind = 'trusted_turn'
     AND effective.inbox_id = ''
     AND CASE
         WHEN jsonb_typeof(p_payload->'sourceInboxIds') = 'array'
         THEN jsonb_array_length(p_payload->'sourceInboxIds') = 0
         ELSE true
     END
    THEN 'background_check'
    ELSE 'starting'
END
FROM effective;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE FUNCTION public.agent_runtime_input_visibility_title(p_context text, p_inbox text) RETURNS text
    LANGUAGE sql STABLE
    AS $$
SELECT nullif(left(btrim(item.title), 500), '')
FROM agent_execution_contexts context
JOIN work_items item
  ON item.tenant_id = context.tenant_id
 AND item.id = substring(p_inbox FROM 10)
WHERE context.context_key = p_context
  AND starts_with(coalesce(p_inbox, ''), 'taskmeta:')
LIMIT 1;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE FUNCTION public.agent_local_run_effective_visibility_kind(p_run_id text, p_visibility_kind text) RETURNS text
    LANGUAGE sql STABLE
    AS $$
SELECT CASE
    WHEN p_visibility_kind = 'starting'
     AND EXISTS (
         SELECT 1
         FROM agent_runtime_status_events event
         WHERE event.local_run_id = p_run_id
           AND event.event_type = 'presentation.output_created'
     )
    THEN 'foreground'
    ELSE p_visibility_kind
END;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE FUNCTION public.agent_local_run_queue_ahead(p_run_id text) RETURNS integer
    LANGUAGE sql STABLE
    AS $$
WITH target AS (
    SELECT run.run_id, run.context_key, run.status, run.visibility_kind, run.queue_ahead, run.created_at,
           agent_local_run_serves_chat(run.run_id) AS serves_chat
    FROM agent_local_runs run
    WHERE run.run_id = p_run_id
)
SELECT CASE
    WHEN agent_local_run_effective_visibility_kind(target.run_id, target.visibility_kind) IS DISTINCT FROM 'starting'
      OR target.status NOT IN ('queued', 'running')
    THEN NULL::integer
    WHEN target.status = 'running' THEN target.queue_ahead
    ELSE coalesce(target.queue_ahead, 0) + (
        SELECT count(*)::integer
        FROM agent_local_runs other
        WHERE other.context_key = target.context_key
          AND other.run_id <> target.run_id
          AND (
              other.status = 'running'
              OR (
                  other.status = 'queued'
                  AND (
                      (agent_local_run_serves_chat(other.run_id) AND NOT target.serves_chat)
                      OR (
                          agent_local_run_serves_chat(other.run_id) = target.serves_chat
                          AND (other.created_at, other.run_id) < (target.created_at, target.run_id)
                      )
                  )
              )
          )
    )
END
FROM target;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION place_agent_inbox_input(
 p_context text, p_inbox text, p_message text, p_input text, p_payload jsonb, p_targeted boolean)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
 v_run text;
 v_candidate text;
 v_ordinal bigint := 0;
 v_chat boolean;
 v_tenant_id text;
 v_context_kind text;
 v_status_room_id text;
 v_visibility text;
 v_title text;
BEGIN
 SELECT context.tenant_id, context.context_kind INTO v_tenant_id, v_context_kind
 FROM agent_execution_contexts context
 WHERE context.context_key=p_context;

 v_chat := agent_runtime_input_is_chat(p_payload) AND v_context_kind='meta';
 v_status_room_id := agent_runtime_meta_status_room_id(p_context, p_inbox);
 IF v_status_room_id IS NOT NULL THEN
  v_visibility := agent_runtime_input_visibility_kind(p_payload, p_inbox, 'inbox');
  IF v_visibility = 'background_callback' THEN
   v_title := agent_runtime_input_visibility_title(p_context, agent_runtime_input_effective_inbox(p_payload, p_inbox));
  END IF;
 END IF;

 IF p_targeted OR v_chat THEN
  SELECT run.run_id INTO v_run
  FROM agent_local_runs run
  WHERE run.context_key=p_context AND run.status='running' AND NOT run.cancellation_requested
   AND (v_chat OR EXISTS (
    SELECT 1 FROM agent_local_run_inputs relation
    JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
    WHERE relation.run_id=run.run_id AND input.payload->'sourceInboxIds' @> jsonb_build_array(p_inbox)));
  IF v_run IS NOT NULL THEN
   INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,source_message_id,source_inbox_id,
    status,selection_result,steer_group_id)
   VALUES(p_context,p_input,p_payload,sha256(convert_to(p_payload::text,'UTF8')),'inbox',p_message,p_inbox,
    'steering','{"selected":"trusted_inbox_notification"}'::jsonb,'steer-'||replace(gen_random_uuid()::text,'-',''));
   PERFORM publish_teamhub_realtime_wake('agent-inbox:all','run.steered',p_context,0,0);
   RETURN;
  END IF;
 END IF;

 SELECT run.run_id INTO v_candidate FROM agent_local_runs run
 WHERE run.context_key=p_context AND run.status='queued'
 ORDER BY run.created_at DESC,run.run_id DESC LIMIT 1;
 IF v_candidate IS NOT NULL AND (NOT v_chat OR agent_local_run_serves_chat(v_candidate)) AND NOT EXISTS (
  SELECT 1 FROM agent_local_run_inputs relation
  JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
  WHERE relation.run_id=v_candidate AND (input.source_kind<>'inbox' OR input.source_inbox_id IS DISTINCT FROM p_inbox
   OR input.selection_result->>'selected' IS DISTINCT FROM 'trusted_inbox_notification')) THEN
  -- A Run being claimed or canceled keeps its Inputs; this Message starts the next one.
  SELECT run.run_id INTO v_run FROM agent_local_runs run
  WHERE run.run_id=v_candidate AND run.context_key=p_context AND run.status='queued' AND NOT run.cancellation_requested
  FOR NO KEY UPDATE SKIP LOCKED;
 END IF;
 IF v_run IS NULL THEN
  v_run := 'local-run-'||replace(gen_random_uuid()::text,'-','');
  INSERT INTO agent_local_runs(run_id,context_key,status,status_room_id,visibility_kind,visibility_title)
  VALUES(v_run,p_context,'queued',v_status_room_id,v_visibility,v_title);
 ELSE
  SELECT coalesce(max(relation.ordinal)+1,0) INTO v_ordinal FROM agent_local_run_inputs relation
  WHERE relation.run_id=v_run AND relation.relation='initial';
  IF v_status_room_id IS NOT NULL THEN
   UPDATE agent_local_runs
   SET status_room_id = coalesce(status_room_id, v_status_room_id),
       visibility_kind = CASE
        WHEN agent_local_run_visibility_rank(v_visibility) > agent_local_run_visibility_rank(visibility_kind) THEN v_visibility
        ELSE visibility_kind
       END,
       visibility_title = CASE
        WHEN agent_local_run_visibility_rank(v_visibility) > agent_local_run_visibility_rank(visibility_kind) THEN coalesce(v_title, visibility_title)
        ELSE coalesce(visibility_title, v_title)
       END,
       updated_at = clock_timestamp()
   WHERE run_id = v_run
     AND (status_room_id IS NULL OR agent_local_run_visibility_rank(v_visibility) > agent_local_run_visibility_rank(visibility_kind));
  END IF;
 END IF;
 INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,source_message_id,source_inbox_id,
  status,selection_result,local_run_id)
 VALUES(p_context,p_input,p_payload,sha256(convert_to(p_payload::text,'UTF8')),'inbox',p_message,p_inbox,
  'handled','{"selected":"trusted_inbox_notification","effective":"enqueue"}'::jsonb,v_run);
 INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal)
 VALUES(v_run,p_context,p_input,'initial',v_ordinal);
 IF v_status_room_id IS NOT NULL AND v_tenant_id IS NOT NULL THEN
  PERFORM publish_teamhub_realtime_wake('tenant:'||v_tenant_id,'invalidate.room-run-status',v_status_room_id,0,0);
 END IF;
 PERFORM publish_teamhub_realtime_wake('agent-inbox:all','run.queued',p_context,0,0);
END;
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION place_agent_inbox_input(
 p_context text, p_inbox text, p_message text, p_input text, p_payload jsonb, p_targeted boolean)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
 v_run text;
 v_candidate text;
 v_ordinal bigint := 0;
 v_chat boolean;
BEGIN
 v_chat := agent_runtime_input_is_chat(p_payload) AND EXISTS (
  SELECT 1 FROM agent_execution_contexts context WHERE context.context_key=p_context AND context.context_kind='meta');
 IF p_targeted OR v_chat THEN
  SELECT run.run_id INTO v_run FROM agent_local_runs run
  WHERE run.context_key=p_context AND run.status='running' AND NOT run.cancellation_requested
   AND (v_chat OR EXISTS (
    SELECT 1 FROM agent_local_run_inputs relation
    JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
    WHERE relation.run_id=run.run_id AND input.payload->'sourceInboxIds' @> jsonb_build_array(p_inbox)));
  IF v_run IS NOT NULL THEN
   INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,source_message_id,source_inbox_id,
    status,selection_result,steer_group_id)
   VALUES(p_context,p_input,p_payload,sha256(convert_to(p_payload::text,'UTF8')),'inbox',p_message,p_inbox,
    'steering','{"selected":"trusted_inbox_notification"}'::jsonb,'steer-'||replace(gen_random_uuid()::text,'-',''));
   PERFORM publish_teamhub_realtime_wake('agent-inbox:all','run.steered',p_context,0,0);
   RETURN;
  END IF;
 END IF;
 SELECT run.run_id INTO v_candidate FROM agent_local_runs run
 WHERE run.context_key=p_context AND run.status='queued'
 ORDER BY run.created_at DESC,run.run_id DESC LIMIT 1;
 IF v_candidate IS NOT NULL AND (NOT v_chat OR agent_local_run_serves_chat(v_candidate)) AND NOT EXISTS (
  SELECT 1 FROM agent_local_run_inputs relation
  JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
  WHERE relation.run_id=v_candidate AND (input.source_kind<>'inbox' OR input.source_inbox_id IS DISTINCT FROM p_inbox
   OR input.selection_result->>'selected' IS DISTINCT FROM 'trusted_inbox_notification')) THEN
  -- A Run being claimed or canceled keeps its Inputs; this Message starts the next one.
  SELECT run.run_id INTO v_run FROM agent_local_runs run
  WHERE run.run_id=v_candidate AND run.context_key=p_context AND run.status='queued' AND NOT run.cancellation_requested
  FOR NO KEY UPDATE SKIP LOCKED;
 END IF;
 IF v_run IS NULL THEN
  v_run := 'local-run-'||replace(gen_random_uuid()::text,'-','');
  INSERT INTO agent_local_runs(run_id,context_key,status) VALUES(v_run,p_context,'queued');
 ELSE
  SELECT coalesce(max(relation.ordinal)+1,0) INTO v_ordinal FROM agent_local_run_inputs relation
  WHERE relation.run_id=v_run AND relation.relation='initial';
 END IF;
 INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,source_message_id,source_inbox_id,
  status,selection_result,local_run_id)
 VALUES(p_context,p_input,p_payload,sha256(convert_to(p_payload::text,'UTF8')),'inbox',p_message,p_inbox,
  'handled','{"selected":"trusted_inbox_notification","effective":"enqueue"}'::jsonb,v_run);
 INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal)
 VALUES(v_run,p_context,p_input,'initial',v_ordinal);
 PERFORM publish_teamhub_realtime_wake('agent-inbox:all','run.queued',p_context,0,0);
END;
$$;
-- +goose StatementEnd

DROP FUNCTION public.agent_local_run_queue_ahead(text);
DROP FUNCTION public.agent_local_run_effective_visibility_kind(text, text);
DROP FUNCTION public.agent_runtime_input_visibility_title(text, text);
DROP FUNCTION public.agent_runtime_input_visibility_kind(jsonb, text, text);
DROP FUNCTION public.agent_runtime_input_effective_inbox(jsonb, text);
DROP FUNCTION public.agent_runtime_meta_status_room_id(text, text);
DROP FUNCTION public.agent_local_run_visibility_rank(text);

ALTER TABLE public.agent_local_runs
    DROP CONSTRAINT agent_local_runs_visibility_title_check,
    DROP CONSTRAINT agent_local_runs_queue_ahead_check,
    DROP CONSTRAINT agent_local_runs_visibility_kind_check,
    DROP COLUMN visibility_title,
    DROP COLUMN queue_ahead,
    DROP COLUMN visibility_kind;
