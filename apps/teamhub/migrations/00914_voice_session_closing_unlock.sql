-- +goose Up
-- Separate foreground VoiceSession ownership from background closing drain:
-- a closing session finishes LiveKit room cleanup in the background without
-- blocking the login session from starting a new recording, dictation, or
-- Live call. status_changed_at tracks when the session entered its current
-- lifecycle status independently of reconcile updated_at touches so idle and
-- closing TTLs converge regardless of failure code.
DROP INDEX IF EXISTS public.voice_sessions_active_auth_session_idx;
CREATE UNIQUE INDEX voice_sessions_active_auth_session_idx
    ON public.voice_sessions USING btree (auth_session_id)
    WHERE (status = ANY (ARRAY['provisioning'::text, 'connected'::text, 'reconnecting'::text]));

ALTER TABLE public.voice_sessions
    ADD COLUMN IF NOT EXISTS status_changed_at timestamp with time zone NOT NULL DEFAULT clock_timestamp();

CREATE INDEX IF NOT EXISTS voice_sessions_active_local_speech_idx
    ON public.voice_sessions USING btree ((coalesce(speech_config->>'computer_id', '')))
    WHERE (status = 'connected'::text AND purpose = 'chat_dictation'::text AND speech_config->>'provider' = 'local'::text);

-- +goose Down
DROP INDEX IF EXISTS public.voice_sessions_active_local_speech_idx;

ALTER TABLE public.voice_sessions
    DROP COLUMN IF EXISTS status_changed_at;

DROP INDEX IF EXISTS public.voice_sessions_active_auth_session_idx;
CREATE UNIQUE INDEX voice_sessions_active_auth_session_idx
    ON public.voice_sessions USING btree (auth_session_id)
    WHERE (status = ANY (ARRAY['provisioning'::text, 'connected'::text, 'reconnecting'::text, 'closing'::text]));
