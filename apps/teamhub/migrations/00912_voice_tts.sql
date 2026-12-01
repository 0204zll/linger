-- +goose Up
-- Per-account voice read-aloud (TTS) preferences and per-Computer local TTS
-- snapshots. Existing voice_settings rows inherit safe defaults without
-- migration disruption.
ALTER TABLE public.voice_settings
    ADD COLUMN tts_show_read_button boolean NOT NULL DEFAULT true,
    ADD COLUMN tts_auto_read_reply boolean NOT NULL DEFAULT false,
    ADD COLUMN tts_engine text NOT NULL DEFAULT 'local'
        CHECK (tts_engine IN ('local', 'system', 'cloud')),
    ADD COLUMN tts_model_id text,
    ADD COLUMN tts_voice text,
    ADD COLUMN tts_speed double precision NOT NULL DEFAULT 1.0
        CHECK (tts_speed >= 0.5 AND tts_speed <= 2.0),
    ADD COLUMN tts_volume integer NOT NULL DEFAULT 100
        CHECK (tts_volume >= 0 AND tts_volume <= 100),
    ADD COLUMN tts_coexist_policy text NOT NULL DEFAULT 'yield_to_llm'
        CHECK (tts_coexist_policy IN ('yield_to_llm', 'keep_both', 'unload_chat'));

CREATE TABLE public.local_computer_tts_snapshots (
    computer_id text PRIMARY KEY REFERENCES public.local_computers(computer_id) ON DELETE CASCADE,
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
    observed_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

-- +goose Down
DROP TABLE public.local_computer_tts_snapshots;

ALTER TABLE public.voice_settings
    DROP COLUMN tts_coexist_policy,
    DROP COLUMN tts_volume,
    DROP COLUMN tts_speed,
    DROP COLUMN tts_voice,
    DROP COLUMN tts_model_id,
    DROP COLUMN tts_engine,
    DROP COLUMN tts_auto_read_reply,
    DROP COLUMN tts_show_read_button;
