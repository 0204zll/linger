-- +goose Up
-- The mobile preview desktop build (0.1.9-mobile.1) recorded its own
-- migrations under versions 00894 to 00896, and earlier builds of this branch
-- under 00895 to 00899, 00897 to 00901, 00898 to 00902, 00899 to 00903 or
-- 00901 to 00905. On such a database goose treats the main-line migrations
-- with those numbers as applied and never runs them, so this does what
-- 00894_room_handoff_reports, 00895_runtime_local_computers,
-- 00896_message_continues, 00897_drop_agent_templates, 00898_voice_settings,
-- 00899_connected_app_write_policy, 00900_local_computer_app_grants,
-- 00901_run_status_visibility and 00902_migrate_agent_avatars_to_animal_icons
-- do where it is missing. Everywhere else it is already done and nothing
-- changes.
CREATE TABLE IF NOT EXISTS room_handoffs (
  id text PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  tenant_id text NOT NULL,
  origin_room_id text NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  room_id text NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  human_actor_id text NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  agent_actor_id text NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'working' CHECK (state IN ('working','waiting_for_user','completed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS room_handoff_reports (
  message_id text PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  handoff_id text NOT NULL REFERENCES room_handoffs(id) ON DELETE CASCADE,
  voice_session_id text REFERENCES voice_sessions(id) ON DELETE SET NULL,
  told_at timestamptz
);
CREATE INDEX IF NOT EXISTS room_handoffs_origin ON room_handoffs(origin_room_id,agent_actor_id,human_actor_id);
CREATE INDEX IF NOT EXISTS room_handoff_reports_handoff ON room_handoff_reports(handoff_id);
CREATE INDEX IF NOT EXISTS room_handoff_reports_voice ON room_handoff_reports(voice_session_id) WHERE told_at IS NULL;

CREATE OR REPLACE VIEW runtime_local_computers WITH (security_invoker = true) AS
SELECT
    computer_id,
    display_name,
    status,
    credential_generation,
    active_operations,
    runtime_inventory,
    workspace_grants,
    runtime_diagnostics,
    last_seen_at,
    removed_at,
    created_at,
    updated_at,
    daemon_id,
    daemon_public_key,
    daemon_identity_version,
    platform,
    daemon_version,
    recommended_version,
    owner_tenant_id,
    owner_actor_id
FROM local_computers;

ALTER TABLE public.messages
    ADD COLUMN IF NOT EXISTS continues boolean DEFAULT false NOT NULL;

-- 00897_drop_agent_templates.
ALTER TABLE agent_registrations
    DROP CONSTRAINT IF EXISTS agent_registrations_template_routines_check,
    DROP CONSTRAINT IF EXISTS agent_registrations_template_shape,
    DROP COLUMN IF EXISTS template_id,
    DROP COLUMN IF EXISTS template_routines,
    DROP COLUMN IF EXISTS template_installed_at;
DROP TABLE IF EXISTS agent_templates;

-- 00898_voice_settings.
CREATE TABLE IF NOT EXISTS public.voice_settings (
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    speech_provider text NOT NULL DEFAULT 'auto'
        CHECK (speech_provider IN ('auto', 'local', 'cloud')),
    local_computer_id text,
    local_model_id text,
    language text NOT NULL DEFAULT 'auto',
    silence_timeout_seconds integer NOT NULL DEFAULT 0
        CHECK (silence_timeout_seconds >= 0 AND silence_timeout_seconds <= 300),
    use_gpu boolean NOT NULL DEFAULT true,
    keep_loaded_seconds integer NOT NULL DEFAULT 900
        CHECK (keep_loaded_seconds >= -1 AND keep_loaded_seconds <= 86400),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (account_id, tenant_id)
);

CREATE TABLE IF NOT EXISTS public.local_computer_speech_snapshots (
    computer_id text PRIMARY KEY REFERENCES public.local_computers(computer_id) ON DELETE CASCADE,
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
    observed_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE public.voice_sessions
    ADD COLUMN IF NOT EXISTS speech_config jsonb CHECK (speech_config IS NULL OR jsonb_typeof(speech_config) = 'object');

-- 00899_connected_app_write_policy.
ALTER TABLE public.external_connection_agent_grants
    ADD COLUMN IF NOT EXISTS write_policy text NOT NULL DEFAULT 'auto'
        CHECK (write_policy IN ('auto', 'always_allow', 'always_ask'));

-- 00900_local_computer_app_grants.
CREATE TABLE IF NOT EXISTS public.local_computer_app_grants (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    computer_id text NOT NULL REFERENCES public.local_computers(computer_id) ON DELETE CASCADE,
    owner_actor_id text NOT NULL,
    agent_actor_id text NOT NULL,
    bundle_id text NOT NULL CHECK (length(btrim(bundle_id)) >= 1 AND length(bundle_id) <= 255),
    app_name text NOT NULL CHECK (length(btrim(app_name)) >= 1 AND length(app_name) <= 200),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    revoked_at timestamp with time zone,
    CHECK ((status = 'active') = (revoked_at IS NULL)),
    FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    FOREIGN KEY (agent_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS local_computer_app_grants_active_unique_idx
    ON public.local_computer_app_grants (tenant_id, computer_id, agent_actor_id, lower(bundle_id))
    WHERE status = 'active';

CREATE INDEX IF NOT EXISTS local_computer_app_grants_computer_owner_idx
    ON public.local_computer_app_grants (tenant_id, computer_id, owner_actor_id, status);

-- 00901_run_status_visibility.
ALTER TABLE public.agent_local_runs
    ADD COLUMN IF NOT EXISTS visibility_kind text,
    ADD COLUMN IF NOT EXISTS queue_ahead integer,
    ADD COLUMN IF NOT EXISTS visibility_title text;
ALTER TABLE public.agent_local_runs DROP CONSTRAINT IF EXISTS agent_local_runs_visibility_kind_check;
ALTER TABLE public.agent_local_runs ADD CONSTRAINT agent_local_runs_visibility_kind_check CHECK (
        visibility_kind IS NULL OR visibility_kind = ANY (ARRAY[
            'foreground'::text,
            'starting'::text,
            'background_callback'::text,
            'background_check'::text,
            'background_proactive'::text,
            'background_routine'::text
        ])
    );
ALTER TABLE public.agent_local_runs DROP CONSTRAINT IF EXISTS agent_local_runs_queue_ahead_check;
ALTER TABLE public.agent_local_runs ADD CONSTRAINT agent_local_runs_queue_ahead_check CHECK (
        queue_ahead IS NULL OR queue_ahead >= 0
    );
ALTER TABLE public.agent_local_runs DROP CONSTRAINT IF EXISTS agent_local_runs_visibility_title_check;
ALTER TABLE public.agent_local_runs ADD CONSTRAINT agent_local_runs_visibility_title_check CHECK (
        visibility_title IS NULL OR (length(visibility_title) >= 1 AND length(visibility_title) <= 500)
    );

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.agent_local_run_visibility_rank(p_kind text) RETURNS integer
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
CREATE OR REPLACE FUNCTION public.agent_runtime_meta_status_room_id(p_context text, p_inbox text) RETURNS text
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
CREATE OR REPLACE FUNCTION public.agent_runtime_input_effective_inbox(p_payload jsonb, p_inbox text) RETURNS text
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
CREATE OR REPLACE FUNCTION public.agent_runtime_input_visibility_kind(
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
CREATE OR REPLACE FUNCTION public.agent_runtime_input_visibility_title(p_context text, p_inbox text) RETURNS text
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
CREATE OR REPLACE FUNCTION public.agent_local_run_effective_visibility_kind(p_run_id text, p_visibility_kind text) RETURNS text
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
CREATE OR REPLACE FUNCTION public.agent_local_run_queue_ahead(p_run_id text) RETURNS integer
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

-- 00902_migrate_agent_avatars_to_animal_icons.
WITH avatar_mapping(old_figure, new_figure, default_color) AS (
  VALUES
    ('dog', 'fox', '5A8F66'),
    ('red_panda', 'fox', 'CAABD8'),
    ('hamster', 'squirrel', '6C986D'),
    ('chipmunk', 'squirrel', '735848'),
    ('mouse', 'hedgehog', '553760'),
    ('guinea_pig', 'rabbit', '161410'),
    ('chinchilla', 'rabbit', '141A1E'),
    ('ferret', 'otter', 'AA4BA1'),
    ('capybara', 'beaver', '865658'),
    ('leopard', 'tiger', '736D4E'),
    ('cheetah', 'lion', '589898'),
    ('wolf', 'fox', 'A74E64'),
    ('arctic_fox', 'fox', '719158'),
    ('fennec', 'fox', '3F3D5A'),
    ('lynx', 'cat', 'AB6683'),
    ('hippo', 'rhino', '221722'),
    ('cow', 'goat', '6B77B2'),
    ('pig', 'boar', 'A8876F'),
    ('donkey', 'horse', '9E5BAE'),
    ('alpaca', 'camel', '7A7B41'),
    ('wombat', 'koala', '61744E'),
    ('monkey', 'gorilla', 'C434AD'),
    ('lemur', 'raccoon', '141A16'),
    ('meerkat', 'otter', '7549AD'),
    ('chick', 'duck', '879A69'),
    ('goose', 'swan', '67363C'),
    ('parrot', 'toucan', 'D2ABD8'),
    ('peacock', 'flamingo', 'DEB7BE'),
    ('sparrow', 'owl', '244059'),
    ('robin', 'toucan', '384559'),
    ('bluebird', 'toucan', 'B73161'),
    ('cockatiel', 'toucan', '6E935C'),
    ('puffin', 'penguin', 'BFB7DE'),
    ('eagle', 'owl', '2E211F'),
    ('woodpecker', 'toucan', '51B048'),
    ('ostrich', 'flamingo', '75508B'),
    ('kiwi', 'penguin', 'A15D47'),
    ('crane', 'flamingo', '5687B4'),
    ('sea_lion', 'seal', 'C5D8AB'),
    ('walrus', 'seal', '16171F'),
    ('orca', 'whale', 'A3B06E'),
    ('hen', 'duck', '523568'),
    ('humpback', 'whale', 'B79931'),
    ('shark', 'dolphin', '31605D'),
    ('stingray', 'whale', '613C59'),
    ('sea_turtle', 'turtle', '9F4E43'),
    ('goldfish', 'dolphin', '5A6E95'),
    ('clownfish', 'crab', '69A7B5'),
    ('pufferfish', 'turtle', '384D37'),
    ('seahorse', 'dolphin', '3E325F'),
    ('squid', 'octopus', '345146'),
    ('jellyfish', 'octopus', '553958'),
    ('lobster', 'crab', '3331B7'),
    ('starfish', 'crab', '24191E'),
    ('salamander', 'frog', 'C3CCE3'),
    ('axolotl', 'frog', '78AE70'),
    ('gecko', 'chameleon', 'A68656'),
    ('snake', 'crocodile', '335458'),
    ('butterfly', 'bee', '7BAE69'),
    ('ladybug', 'bee', 'ABD6D8'),
    ('quokka', 'kangaroo', '315DB9'),
    ('tapir', 'boar', '7CB174'),
    ('platypus', 'beaver', 'DDB5CA'),
    ('echidna', 'hedgehog', '35A9C6'),
    ('pangolin', 'hedgehog', '4E7E95'),
    ('armadillo', 'hedgehog', 'AB2E33'),
    ('anteater', 'sloth', 'C9E2C1'),
    ('tarsier', 'koala', 'E2C1E2'),
    ('sugar_glider', 'squirrel', 'AC655F'),
    ('jerboa', 'kangaroo', '636E9B'),
    ('pika', 'rabbit', '7B65B3'),
    ('binturong', 'raccoon', 'CBD8A9'),
    ('okapi', 'giraffe', '477EAA'),
    ('bison', 'moose', 'B04EA4'),
    ('yak', 'goat', '6C5EB4'),
    ('musk_ox', 'sheep', '66ACA0'),
    ('bushbaby', 'koala', '1D1816'),
    ('manatee', 'seal', '1A2324'),
    ('narwhal', 'whale', 'A49D4D'),
    ('nautilus', 'snail', '66977E'),
    ('dumbo_octopus', 'octopus', '629574'),
    ('moth', 'bat', '316260'),
    ('dragonfly', 'bee', 'AD6A85'),
    ('leaf_insect', 'chameleon', '7F5146'),
    ('alien_mint', 'octopus', '7A5390'),
    ('alien_cyclops', 'owl', '2C1E20'),
    ('alien_three_eye', 'chameleon', '475341'),
    ('alien_antenna', 'snail', '8A9D6E'),
    ('jelly_alien', 'octopus', 'A2A552'),
    ('onehorn_monster', 'rhino', '3C5E40'),
    ('furry_monster', 'gorilla', '4F4164'),
    ('friendly_ghost', 'bat', 'AA957B'),
    ('baby_dragon', 'crocodile', '364F63'),
    ('unicorn', 'horse', '63434C'),
    ('qilin', 'deer', '211F15'),
    ('slime', 'frog', '845891'),
    ('mushroom_sprite', 'hedgehog', '548F54'),
    ('sprout_sprite', 'frog', '19211E'),
    ('cloud_sprite', 'sheep', '614765'),
    ('raindrop_sprite', 'whale', 'B96D31'),
    ('star_sprite', 'bee', '3C3F64'),
    ('moon_sprite', 'owl', '753D61'),
    ('flame_sprite', 'fox', '3F9A80'),
    ('yeti', 'bear', '1D2126'),
    ('pebble_sprite', 'turtle', '544A33'),
    ('cactus_sprite', 'hedgehog', 'AF559A'),
    ('coral_sprite', 'crab', 'B5DDBF'),
    ('robot_buddy', 'penguin', '4E513C'),
    ('mochi_sprite', 'rabbit', '889D74')
)
UPDATE public.agent_registrations AS reg
SET avatar_key = CASE
    WHEN reg.avatar_key = 'figure:' || mapping.old_figure
      THEN 'figure:' || mapping.new_figure || ':' || mapping.default_color
    ELSE 'figure:' || mapping.new_figure || substring(reg.avatar_key FROM length('figure:' || mapping.old_figure) + 1)
  END
FROM avatar_mapping AS mapping
WHERE split_part(reg.avatar_key, ':', 1) = 'figure'
  AND split_part(reg.avatar_key, ':', 2) = mapping.old_figure;

-- +goose Down
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'the mobile preview repair is forward-only'; END $$;
-- +goose StatementEnd
