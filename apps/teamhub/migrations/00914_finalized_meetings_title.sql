-- +goose Up
-- Expose the generated quick-notes title on finalized meetings and recording
-- candidates so Library Meetings, Memory search, and Agent workspace files
-- can use the meeting's title once quick notes are ready.
CREATE OR REPLACE VIEW memory_source.finalized_meetings AS
 SELECT capture.id,
    capture.tenant_id,
    capture.room_id,
    capture.created_at AS started_at,
    capture.updated_at,
    audio.document_id AS recording_document_id,
    audio.id AS recording_version_id,
    audio.filename AS recording_filename,
    transcript.document_id AS transcript_document_id,
    transcript.id AS transcript_version_id,
    transcript.sha256 AS transcript_sha256,
    transcript_document.created_at AS transcript_created_at,
    CASE
        WHEN capture.quick_notes_state = 'ready'::text THEN NULLIF(btrim(capture.quick_notes ->> 'title'::text), ''::text)
        ELSE NULL::text
    END AS title
   FROM (((((public.capture_sessions capture
     JOIN public.rooms room ON (((room.id = capture.room_id) AND (room.tenant_id = capture.tenant_id) AND (room.deleted_at IS NULL))))
     JOIN public.document_versions audio ON (((audio.id = capture.document_version_id) AND (audio.document_id = capture.document_id) AND (audio.tenant_id = capture.tenant_id))))
     JOIN public.documents audio_document ON (((audio_document.id = audio.document_id) AND (audio_document.status = 'active'::text))))
     JOIN public.document_versions transcript ON (((transcript.id = capture.transcript_document_version_id) AND (transcript.document_id = capture.transcript_document_id) AND (transcript.tenant_id = capture.tenant_id))))
     JOIN public.documents transcript_document ON (((transcript_document.id = transcript.document_id) AND (transcript_document.status = 'active'::text))))
  WHERE (capture.status = 'finalized'::text);

CREATE OR REPLACE VIEW memory_source.subject_recordings AS
 SELECT subject.agent_management_id,
    capture.id AS capture_id,
    capture.tenant_id,
    capture.room_id,
    room.name AS room_name,
    version.document_id,
    version.id AS version_id,
    version.sha256,
    version.size_bytes,
    capture.created_at AS started_at,
    GREATEST(capture.updated_at, version.created_at) AS ready_at,
    document.created_at AS source_date_at,
    (capture.transcript_end_offset_ms - capture.transcript_start_offset_ms) AS duration_ms,
    creator.id AS creator_id,
    creator.display_name AS creator_name,
    (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = capture.tenant_id) AND (member.room_id = capture.room_id) AND (member.actor_id = subject.agent_actor_id)))) AS agent_is_member,
    (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = capture.tenant_id) AND (member.room_id = capture.room_id) AND (member.actor_id = subject.represented_human_actor_id)))) AS human_is_member,
    capture.requested_transcript_start_offset_ms AS recording_start_offset_ms,
        CASE
            WHEN (capture.created_by_actor_id = subject.represented_human_actor_id) THEN ( SELECT json_agg(json_build_object('kind', question.kind, 'task_sent', (question.sent_message_id IS NOT NULL), 'question', question.question, 'answer', question.answer, 'answered', question.answered, 'cutoff_offset_ms', question.cutoff_offset_ms) ORDER BY question.created_at, question.id) AS json_agg
               FROM public.voice_capture_questions question
              WHERE (question.capture_session_id = capture.id))
            ELSE NULL::json
        END AS private_questions,
        CASE
            WHEN (capture.created_by_actor_id = subject.represented_human_actor_id) THEN ( SELECT max(question.created_at) AS max
               FROM public.voice_capture_questions question
              WHERE (question.capture_session_id = capture.id))
            ELSE NULL::timestamp with time zone
        END AS private_changed_at,
        CASE
            WHEN capture.quick_notes_state = 'ready'::text THEN NULLIF(btrim(capture.quick_notes ->> 'title'::text), ''::text)
            ELSE NULL::text
        END AS title
   FROM (((((memory_source.another_me_subjects subject
     JOIN public.capture_sessions capture ON (((capture.tenant_id = subject.tenant_id) AND (capture.status = 'finalized'::text) AND (capture.transcript_start_offset_ms IS NOT NULL) AND (capture.transcript_end_offset_ms IS NOT NULL))))
     JOIN public.rooms room ON (((room.id = capture.room_id) AND (room.tenant_id = capture.tenant_id) AND (room.deleted_at IS NULL))))
     JOIN public.actors creator ON (((creator.id = capture.created_by_actor_id) AND (creator.tenant_id = capture.tenant_id))))
     JOIN public.document_versions version ON (((version.id = capture.transcript_document_version_id) AND (version.document_id = capture.transcript_document_id) AND (version.tenant_id = capture.tenant_id) AND (version.representation_format = ANY (ARRAY['markdown'::text, 'plain_text'::text])))))
     JOIN public.documents document ON (((document.id = version.document_id) AND (document.tenant_id = version.tenant_id))))
  WHERE (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = capture.tenant_id) AND (member.room_id = capture.room_id) AND (member.actor_id = ANY (ARRAY[subject.agent_actor_id, subject.represented_human_actor_id])))));

-- +goose Down
DROP VIEW memory_source.subject_recordings;
CREATE VIEW memory_source.subject_recordings AS
 SELECT subject.agent_management_id,
    capture.id AS capture_id,
    capture.tenant_id,
    capture.room_id,
    room.name AS room_name,
    version.document_id,
    version.id AS version_id,
    version.sha256,
    version.size_bytes,
    capture.created_at AS started_at,
    GREATEST(capture.updated_at, version.created_at) AS ready_at,
    document.created_at AS source_date_at,
    (capture.transcript_end_offset_ms - capture.transcript_start_offset_ms) AS duration_ms,
    creator.id AS creator_id,
    creator.display_name AS creator_name,
    (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = capture.tenant_id) AND (member.room_id = capture.room_id) AND (member.actor_id = subject.agent_actor_id)))) AS agent_is_member,
    (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = capture.tenant_id) AND (member.room_id = capture.room_id) AND (member.actor_id = subject.represented_human_actor_id)))) AS human_is_member,
    capture.requested_transcript_start_offset_ms AS recording_start_offset_ms,
        CASE
            WHEN (capture.created_by_actor_id = subject.represented_human_actor_id) THEN ( SELECT json_agg(json_build_object('kind', question.kind, 'task_sent', (question.sent_message_id IS NOT NULL), 'question', question.question, 'answer', question.answer, 'answered', question.answered, 'cutoff_offset_ms', question.cutoff_offset_ms) ORDER BY question.created_at, question.id) AS json_agg
               FROM public.voice_capture_questions question
              WHERE (question.capture_session_id = capture.id))
            ELSE NULL::json
        END AS private_questions,
        CASE
            WHEN (capture.created_by_actor_id = subject.represented_human_actor_id) THEN ( SELECT max(question.created_at) AS max
               FROM public.voice_capture_questions question
              WHERE (question.capture_session_id = capture.id))
            ELSE NULL::timestamp with time zone
        END AS private_changed_at
   FROM (((((memory_source.another_me_subjects subject
     JOIN public.capture_sessions capture ON (((capture.tenant_id = subject.tenant_id) AND (capture.status = 'finalized'::text) AND (capture.transcript_start_offset_ms IS NOT NULL) AND (capture.transcript_end_offset_ms IS NOT NULL))))
     JOIN public.rooms room ON (((room.id = capture.room_id) AND (room.tenant_id = capture.tenant_id) AND (room.deleted_at IS NULL))))
     JOIN public.actors creator ON (((creator.id = capture.created_by_actor_id) AND (creator.tenant_id = capture.tenant_id))))
     JOIN public.document_versions version ON (((version.id = capture.transcript_document_version_id) AND (version.document_id = capture.transcript_document_id) AND (version.tenant_id = capture.tenant_id) AND (version.representation_format = ANY (ARRAY['markdown'::text, 'plain_text'::text])))))
     JOIN public.documents document ON (((document.id = version.document_id) AND (document.tenant_id = version.tenant_id))))
  WHERE (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = capture.tenant_id) AND (member.room_id = capture.room_id) AND (member.actor_id = ANY (ARRAY[subject.agent_actor_id, subject.represented_human_actor_id])))));

DROP VIEW memory_source.finalized_meetings;
CREATE VIEW memory_source.finalized_meetings AS
 SELECT capture.id,
    capture.tenant_id,
    capture.room_id,
    capture.created_at AS started_at,
    capture.updated_at,
    audio.document_id AS recording_document_id,
    audio.id AS recording_version_id,
    audio.filename AS recording_filename,
    transcript.document_id AS transcript_document_id,
    transcript.id AS transcript_version_id,
    transcript.sha256 AS transcript_sha256,
    transcript_document.created_at AS transcript_created_at
   FROM (((((public.capture_sessions capture
     JOIN public.rooms room ON (((room.id = capture.room_id) AND (room.tenant_id = capture.tenant_id) AND (room.deleted_at IS NULL))))
     JOIN public.document_versions audio ON (((audio.id = capture.document_version_id) AND (audio.document_id = capture.document_id) AND (audio.tenant_id = capture.tenant_id))))
     JOIN public.documents audio_document ON (((audio_document.id = audio.document_id) AND (audio_document.status = 'active'::text))))
     JOIN public.document_versions transcript ON (((transcript.id = capture.transcript_document_version_id) AND (transcript.document_id = capture.transcript_document_id) AND (transcript.tenant_id = capture.tenant_id))))
     JOIN public.documents transcript_document ON (((transcript_document.id = transcript.document_id) AND (transcript_document.status = 'active'::text))))
  WHERE (capture.status = 'finalized'::text);
