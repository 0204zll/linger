# Voice, speech recognition, and recording

Verify Linger's speech-to-text (STT), Read aloud (TTS), Voice Mode (dictation and Grok Live), Meeting Recording, Pocket Note dictation, and Settings › Voice workflows across Web, TeamHub, Node Services, Voice Runtime, Computer Daemon, and Desktop.

Read [Voice](../../../../docs/voice.md) alongside [TeamHub AGENTS.md](../../../../apps/teamhub/AGENTS.md) and [Voice Runtime AGENTS.md](../../../../apps/voice-runtime/AGENTS.md) for current backend behavior.

## Voice availability, feature gates, and provider policy

Voice runs only when TeamHub's media prerequisites are present:

- `TEAMHUB_VOICE_MEDIA=on` (default), `LINGER_SECRET_SEED`, and `ffmpeg` + `ffprobe` on `PATH` (or pre-reserved via `TEAMHUB_VOICE_TOOLS_BIN`). When any of these is absent, `GET /v0/tenants/{tenantId}/voice-media-policy` reports `voice_available: false`, `voice_media_supported: false`, `active_speech_provider: "none"`, `local_speech_enabled: false`, `live_supported: false`, and hides Room Voice Mode, sidebar Meetings, Pocket Note dictation, and Account › API keys voice rows.
- `LINGER_LOCAL_SPEECH` defaults to `on` and is gated on active voice media (`TEAMHUB_VOICE_MEDIA=on` with seed and `ffmpeg`/`ffprobe`). Setting `LINGER_LOCAL_SPEECH=off` sets `local_speech_enabled: false`, returns HTTP `503 LOCAL_SPEECH_SERVICE_UNAVAILABLE` on `/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech*` and `503 LOCAL_TTS_SERVICE_UNAVAILABLE` on `/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts*`, degrades a saved `"local"` preference to `"auto"` (cloud Soniox or none), hides the **Voice** tab on Settings › Models, omits the collapsible **Advanced & hardware** section (including **Use GPU**) and the Text-to-speech **Manage…** modal trigger on Settings › Voice, and keeps **System speech** available in Text-to-speech.
- Speech transcription (Meeting Recording, Voice Mode dictation, Pocket Note dictation, and archive recovery) does **not** require `SONIOX_API_KEY` when local speech is ready: either an enrolled online Local Computer (`>= 0.68.0`) running `localmodels` (`>= 0.1.0.dev61`, pinned in `apps/desktop/distribution/*.json`) with a downloaded local speech model, or a direct headless sidecar at `VOICE_LOCAL_ASR_URL`, sets `voice_media_supported: true` and `active_speech_provider: "local"`.
- Under `speech_provider: "auto"` (default), an active Soniox key takes precedence until the user explicitly selects a local model (`local_model_id`) or switches to `"local"`; without Soniox, any downloaded local speech model activates `"local"`.
- Grok Live (`chat_live`) requires `XAI_API_KEY` (`live_supported: true`) and works without `SONIOX_API_KEY` or local speech. Live media sessions also require a reachable LiveKit server (`LIVEKIT_URL` signaling + UDP media ports) and Node Services running the `voice` role.

Check the provider key and policy paths separately:

- Saving keys in the app requires `TEAMHUB_SECRET_ENCRYPTION_KEY` (`can_save: true`); without it, `PUT /v0/voice-provider-keys/{provider}` returns HTTP `503 VOICE_KEY_STORAGE_UNAVAILABLE` and the UI displays the storage-variable notice instead of the key form.
- An environment key (`SONIOX_API_KEY` or `XAI_API_KEY`, or Desktop `user.env`) wins over stored keys (`source: "environment"`, `can_save: false`), hides the edit control, and causes `PUT /v0/voice-provider-keys/{provider}` to return HTTP `409 VOICE_KEY_FROM_ENVIRONMENT`.
- Invalid, rejected, depleted, or non-realtime keys return HTTP `400` (`INVALID_REQUEST`, `VOICE_KEY_REJECTED`, `VOICE_KEY_NO_BALANCE`, `VOICE_KEY_NO_REALTIME_PERMISSION`); upstream failures return `503 VOICE_PROVIDER_UNAVAILABLE`; disabled voice media returns `503 VOICE_MEDIA_OFF`.
- Saved keys are shared across the server and TeamHub exposes only `PUT /v0/voice-provider-keys/{provider}` (no public `DELETE` route). Use a disposable test environment/database and never record API keys in evidence.
- Saving a valid key in the app reconciles Node Services voice workers without a server restart; record `GET /v0/tenants/{tenantId}/voice-media-policy` before and after.

## Settings › Voice and speech model management

Entry points: Settings sidebar **Voice** (`/t/:tenantId/settings/voice`), Settings › Account › **API keys** (`Soniox` row **Voice settings** link → `/t/:tenantId/settings/voice?tab=cloud`; `xAI` row **Voice settings** link → `/t/:tenantId/settings/voice`), Settings › Models › **Voice** tab, Settings › Models › **Local model** › `Available` (**Speech-to-text** subsection linking **Voice settings**, alongside **Text-to-speech**), and `VoiceKeyDialog` (**More voice settings**).

1. **Redesigned 4-section Voice page (`/t/:tenantId/settings/voice`):**
   - Renders `Voice` (`h1`) with four focused sections:
     - **Voice Mode engine** (`h2`): chooses between **Live voice** (Grok Live via xAI, with an inline xAI API key control when `can_save` is true; when xAI cannot be edited here, the key button is hidden and storage/server-env notices live on Settings › Account › **API keys**) and **Standard** (dictation + spoken replies via Text-to-speech).
     - **Speech-to-text** (`h2`): **Model** combobox + **Manage…** button (opening the **Manage Speech-to-text models** modal with a header refresh button calling `POST .../local-speech`, listing `Soniox Cloud` `[data-speech-model="soniox-cloud"]` — where storage/server-env notices render — and Computer-reported local speech models; when a Soniox key is configured, `Soniox Cloud` sorts to the top; visiting `?tab=cloud` opens the modal with `Soniox Cloud` expanded `aria-expanded="true"`), **Language** selector, and **Input** microphone selector with clash-safe **Test** level meter.
     - **Text-to-speech** (`h2`, `[data-voice-tts-section]`): **Model** combobox (listing downloaded local TTS models and **System speech**), **Manage…** button opening the Text-to-speech management modal (omitted when `LINGER_LOCAL_SPEECH=off`), **Voice** selector, **Preview** / **Stop** control, and **Speed** (`0.5x`–`2.0x`).
     - **Advanced & hardware** (collapsible disclosure, collapsed by default; omitted when `LINGER_LOCAL_SPEECH=off`): **Computer** (`ComputerPicker`) and **Use GPU** switch. Without a connected Computer, the management modals link to **Settings → Computers**.
2. **Voice settings persistence (`GET/PUT /v0/tenants/{tenantId}/voice-settings`):**
   - Defaults are `speech_provider: "auto"`, `language: "auto"`, `use_gpu: true`, `silence_timeout_seconds: 0`, `keep_loaded_seconds: 900`, `tts_show_read_button: true`, `tts_auto_read_reply: false`, `tts_engine: "local"`, `tts_speed: 1`, `tts_volume: 100`, and `tts_coexist_policy: "yield_to_llm"`.
   - Retired timing controls (`Stop after silence` / `Keep model loaded`) and retired Read aloud UI toggles (`Read-aloud button`, `Auto-read replies`, `TTS engine`, `Keep chat model loaded`, `Volume`) are intentionally absent from the redesigned Settings › Voice UI; legacy payloads carrying timing fields normalize back to `0` and `900`, API reads/writes for the persisted `tts_*` fields remain supported for backwards compatibility, and unknown fields or invalid values return HTTP `400 INVALID_REQUEST`.
   - Changing **Language** (`Auto-detect` or one of 12 languages), selecting **System speech** in Text-to-speech, or expanding **Advanced & hardware** and toggling **Use GPU** persists via `PUT /v0/tenants/{tenantId}/voice-settings`, forwards `action: "configure"` to an owned online local-speech Computer (and to local TTS when available and `tts_engine === "local"`), refreshes `local-speech` / `local-tts` and `voice-media-policy`, and survives reload in a fresh browser context.
3. **Microphone selection and clash-safe level test:**
   - **Input** (`System default` or labeled `audioinput` devices, or **Grant microphone access** before permission) is stored in browser `localStorage` only and never sent to TeamHub.
   - Clicking **Test** opens a live `<div role="meter" aria-label="Microphone input level">` explicitly marked as an input-level check (not transcription), auto-stops after 60 seconds, releases tracks on `pagehide`/`visibilitychange`/unmount, and is blocked whenever Recording or Voice Mode is active.
4. **Settings › Account › API keys:**
   - Shows `Composio` always, plus `Soniox` (with **Voice settings** link to `/t/:tenantId/settings/voice?tab=cloud`) and `xAI` (with **Voice settings** link to `/t/:tenantId/settings/voice`) rows only when `voice_available` is true.

## Local speech models (STT)

Prerequisites for live download/load/transcription: an enrolled online Local Computer (`>= 0.68.0`) with `localmodels >= 0.1.0.dev61` (pinned in `apps/desktop/distribution/*.json`), `LINGER_LOCAL_SPEECH=on`, and network access to model mirrors.

- **Supported catalog (`localmodels.speech-status/v1`):**
  - `sensevoice-small` (SenseVoice Small `INT8`, `sherpa-onnx`, CPU-only, 5 languages, `FunASR-MODEL-LICENSE-1.1` — **must** open the **Review model license** / **Agree & download** opt-in modal before downloading).
  - `qwen3-asr-0.6b` (Qwen3-ASR 0.6B, `sherpa-onnx`, CPU-only, ~30 languages + dialects, `Apache-2.0` — downloads directly with no license modal).
  - Retired models are never offered: `localmodels >= 0.1.0.dev106` hides `whisper-large-v3-turbo`, `qwen3-tts-0.6b-customvoice`, and `qwen3-tts-1.7b-customvoice` from `speech`/`tts status` in every state and reports a saved retired config as its default. TeamHub also drops them from speech/TTS views (rows, config, and a runtime serving or failing on one) for older kits, never dispatches to one, refuses `download`/`load`/`configure` and synthesis on them with `LOCAL_SPEECH_MODEL_UNKNOWN` / `LOCAL_TTS_MODEL_UNKNOWN` (cancel/remove still pass), and rejects saving one as `local_model_id` / `tts_model_id`. A saved choice naming one reads as unset (with its local voice; a System speech voice stays). Read aloud without a model names the downloaded model TeamHub would dispatch to (keeping the request's voice only when that model lists it), or answers `LOCAL_TTS_MODEL_UNKNOWN` when none is left so the client falls back to System speech. Downloaded files stay on the Computer.
- **Lifecycle, progress, and failure states:**
  - Accepted actions (`download`, `cancel`, `remove`, `load`, `unload`, `configure` via `POST .../local-speech/actions`, `202`) poll every 1.5 s up to 60 s (including after HTTP `504 LOCAL_SPEECH_ACTION_UNCONFIRMED` on slow kit startup) so pending states do not snap back before the Computer snapshot moves.
  - Download progress shows the mirror-selection message while `done_bytes === 0`, monotonic percent/size/speed/ETA stats (`SteadyDownload`), `Verifying…`, and **Cancel**.
  - Clicking **Use** on a downloaded model saves `speech_provider: "local"` + `local_computer_id` + `local_model_id`, sends `configure`, prewarms via `load`, and refreshes policy.
  - **Runtime error truth:** when `runtime.state === "error"`, the row never shows **In use** (and Settings › Models › **Voice** tab shows a red error dot instead of green **In use**). A runtime failure card (`[data-speech-runtime-error]`, `role="alert"`) surfaces the model name, expandable **Technical details**, **Try again**, **Use {alt} instead** (when another model is idle), **Switch to Cloud** (where offered), and **Save diagnostics…**.
  - **GPU fallback warnings:** non-fatal CPU fallback reasons display a warning banner when GPU is requested, except `cpu_optimal_for_int8` (suppressed intentionally).
  - **Deletion & non-owner boundaries:** removing the active configured model via **Remove from Computer** → **Delete speech-to-text model?** clears `local_model_id` and resets `speech_provider` from `"local"` to `"auto"` (local TTS removal uses **Delete text-to-speech model?**). Non-owner Tenant members see a read-only notice and HTTP `403 LOCAL_SPEECH_ACTION_FORBIDDEN`.
  - **Windows 11 ORT preload & quit cleanup:** on Windows 11 Electron Desktop (`PreferSystem32Images`), verify `speech-preload/sitecustomize.py` and `frontends/speech-sv/Lib/site-packages/_linger_sherpa_ort_preload.pth` load the bundled `sherpa_onnx/lib/onnxruntime.dll` instead of `System32\onnxruntime.dll`, and verify loopback transcription ignores ambient `HTTP_PROXY`. On explicit Desktop Quit / `--stop`, verify `localmodels speech cancel` and `localmodels speech stop` tear down active speech jobs/sidecars cleanly.
- **Quick-setup entry (`VoiceKeyDialog`):**
  - When `voice_media_supported` is false and `local_speech_enabled && local_speech_available` are true (non-`preferCloud` entry from Room Voice Mode, Meetings, or Pocket Note), `VoiceKeyDialog` defaults to **On this computer (Recommended)** with 1-click **Download & enable** (or **Use model**), license disclosure for non-permissive models, inline progress/cancel, and **More voice settings**.

## Voice Mode: dictation and Grok Live

Entry points: empty (or reference-only) Room composer **Start Voice Mode** button (visible whenever `voice_media_supported || live_supported || voice_available`), rendering the white call island (`360×48` collapsed, expandable to `480px` conversation drawer) in browsers or a floating window on Desktop ([Desktop & Installer](desktop-and-installer.md#floating-voice-mode-and-recording-window)).

- **Unconfigured & post-restart startup:**
  - When no local speech model is ready and no provider key is set, clicking **Start Voice Mode** opens `VoiceKeyDialog` (offering **On this computer** when available, plus Cloud tabs); direct `POST /v0/rooms/{roomId}/voice-sessions` returns HTTP `503 VOICE_MEDIA_UNAVAILABLE`.
  - After a restart when saved `voice-settings` selects local speech, clicking **Start Voice Mode** waits up to 15 seconds (`Waiting for speech recognition on this computer…`, polling every 1 s) before falling back to `VoiceKeyDialog`.
- **Dictation (`chat_dictation`) and Standard Voice Mode TTS streaming:**
  - While the local ASR sidecar warms up (`linger.voice_asr_loading: "1"`), the island displays `Loading speech model…` and accepts speech until ready.
  - Speak a known phrase and verify live interim words, turn segmentation (`VOICE_LOCAL_ASR_TURN_END_MS`, default `900 ms` for local ASR; Soniox `max_endpoint_delay_ms: 1800`), one committed Room message per turn without layout jumps or lost drafts, overlapping draft preservation, stop/restart, and released microphone tracks.
  - In **Standard** Voice Mode, verify spoken reply streaming (`linger-dictation-reply`) streams sentences via local TTS (`local_tts_stream`, Computer `>= 0.74.0`) or System speech without blocking the next turn.
- **Grok Live (`chat_live`):**
  - When `live_supported` is true (`XAI_API_KEY`), Voice Mode opens Grok Live (`grok-voice-3.0`, voice `carina`, `linger.voice_provider_ready`) and automatically falls back to dictation if Live fails to open or drops while `voice_media_supported` is true.
  - Verify live subtitles, reply-sound mute toggle, intentional barge-in without echo self-interruption, mute/unmute buffer clearing, client page tools (`read_page`, `page_action`, `end_voice_mode`), and authorized server tools (rooms, agents, meetings, tasks, routines, pocket notes, handoffs).
- **Silent-microphone warning:**
  - If an active unmuted capture produces strictly digital-zero PCM (`peak <= 1e-6`) for 5.5 seconds, verify the `[data-voice-silent-mic]` alert banner appears (expanding a collapsed floating capsule and offering **Microphone Settings** + **Restart Linger** on macOS Desktop) and clears as soon as non-zero audio arrives or the mic is muted.
- **Diagnostic precision:**
  - When the UI shows Listening without a message, distinguish a live input track, outbound packet counts and audio energy, server-accepted turn, and persisted Room message ID. For fixed audio fixtures, record distinct Human and Agent message IDs plus inbound audio energy; for a real microphone, speak a fresh phrase. Do not count mocked LiveKit events as real audio or provider transcripts.

## Meeting recording, Ask, Quick Notes, and archive recovery

- **Entry & Room binding:** Start a recording from the sidebar **Meetings** button (`New Meeting` when switching from Live while saving). When `voice_media_supported` is false and `voice_available` is true, clicking opens `VoiceKeyDialog` and starts automatically once configured. The production entry binds to the Human's Another Me Direct Room (`recording-entry.tsx`) and keeps audio, transcript, and completion messages in that Room while navigating elsewhere.
- **Live capture, Ask, and Stop:**
  - Verify Pause/Resume, Stop confirmation (**Stop & save** / **Keep recording**), **Transcript** and **Ask** tabs, and missed-input/silent-mic notices. Spoken words are transcription, not control commands: saying `"stop"` must not end recording or silently create a Task.
  - Submit two Ask prompts during recording: one factual question answerable only from the confirmed transcript cutoff, and one explicit background Task handoff with a unique file marker. Correlate the receipt with the private Room message and recording-context attachment; mark Task delivery passed only after a distinct Task and usable output exist.
  - When an Agent was just moved between Computers, test Ask before an ordinary Room turn and record any subsequent retry separately.
- **Post-recording outputs & archive recovery:**
  - Stopping posts the recording and transcript to Another Me chat, followed within seconds by a **Quick Notes** summary card (`voice.capture_quick_notes`, `pending` → `ready`/`failed`, readable by Grok Live), and minutes later by full meeting notes under Library › Meetings ([Library](library.md#meetings-and-personal-visibility)).
  - Verify local vs cloud archive recovery routing: recordings started on local speech recover serially in 25 s blocks via `LocalTranscriber` without requiring or falling back to Soniox; cloud sessions recover via Soniox. When recovery pauses on a permanent error, verify `VoiceRecoveryPanel` offers **Download original recording** (`.m4a`) and **Retry transcription** (`POST /v0/voice-captures/{id}/transcript-recovery/retry`).
  - Interrupt the owned network/session during recording and verify local buffering/upload recovery without duplicate transcripts or Tasks. Separately verify one unavailable Agent Direct Room peer cannot block another capture's completion (`TestVoiceCompletionRetriesOneRoomWithoutBlockingAnother`).
  - For immediate stop-then-restart, mode switch from finalizing recording, same-Room Live self-heal, TTL convergence, and local ASR yield under foreground recording, run the [drain lifecycle benchmark](README.md#voice-foregrounddrain-lifecycle-and-recovery-benchmark) (`B1`–`B6`).
- **Pocket Note dictation:** Open Today's Pocket Note and verify the **Dictate** mic button is present when `voice_available` and Another Me exist, opens `VoiceKeyDialog` when `!voice_media_supported`, streams live interim text at the caret when ready, and drains trailing words cleanly on Stop, Escape, or panel close ([Wiki](wiki.md#pocket-notes-and-current-profile)).

## Text-to-speech (Read aloud)

Settings › Voice renders a **Text-to-speech** section (`[data-voice-tts-section]`) backed by `voice_settings` and full-stack `localmodels tts` plumbing (`local_voice_tts` for Daemons `>= 0.73.0` and `local_tts_stream` streaming synthesis for Daemons `>= 0.74.0` while `LINGER_LOCAL_SPEECH=on`):

- **Supported catalog & controls:**
  - Supported local TTS models are `kokoro-v1.0-int8` and `moss-tts-nano-100m` (`kokoro-v1.1-zh` is retired and migrated to `kokoro-v1.0-int8`; Qwen3-TTS models are retired as noted above).
  - The **Model** combobox selects between downloaded local TTS models and **System speech** (`window.speechSynthesis`, zero download/VRAM); **Manage…** opens the local TTS model management modal (omitted when `LINGER_LOCAL_SPEECH=off`), **Voice** selects the voice (displaying the GB 45438-2025 compliance notice for cloning voices), **Preview**/**Stop** plays a sample, and **Speed** adjusts `0.5x`–`2.0x`.
  - Retired UI toggles (`tts_show_read_button`, `tts_auto_read_reply`, `tts_engine`, `tts_coexist_policy`, `tts_volume`) remain supported in `GET/PUT /v0/tenants/{tenantId}/voice-settings` for backwards compatibility while no longer rendered as separate switches in Settings › Voice.
- **Local TTS lifecycle & boundaries:**
  - Requires an enrolled online Computer (`>= 0.73.0`; `>= 0.74.0` for streaming synthesis) with a `localmodels` kit supporting the `tts` subcommand and `LINGER_LOCAL_SPEECH=on`; older kits degrade gracefully to `TTS_UNSUPPORTED`, and `LINGER_LOCAL_SPEECH=off` returns `503 LOCAL_TTS_SERVICE_UNAVAILABLE` on `/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts*`.
  - The **Manage…** modal and Settings › Models (**Voice** tab & `Available › Text-to-speech`) display metadata pills and download/cancel/remove actions (`Delete text-to-speech model?`) driven by `local-tts` invalidations (holding accepted pending state and active polling up to 60 s until the snapshot advances); non-owner Tenant members receive redacted host paths (`models_dir` omitted) and `403 LOCAL_TTS_ACTION_FORBIDDEN`.
  - Loopback synthesis (`POST .../local-tts/synthesize`, carrying `use_gpu`) never logs synthesis input text or instructions, and sanitized `runner.local_tts` snapshots never expose `base_url` or `key_file`.
- **Room read-aloud, `ReadAloudMiniBar`, & voice-input suppression:**
  - Room chat timelines show the read-aloud button on assistant replies (`use-room-read-aloud.ts`, lazy-loading `voice-tts-player.ts` and rendering `ReadAloudMiniBar` while playing) and read newly arriving completed Agent replies when `tts_auto_read_reply` is enabled.
  - Both manual and auto Read aloud are suppressed whenever `audioInputActive` is true (active Voice Mode Live/dictation or Meeting Recording, including cross-room sessions and closing teardown), and unsettled Live Voice replies are retained across the 60-second post-close window so late replies do not replay after call teardown.

## Conditional physical audio and desktop checks

- For physical microphone loopback, record and restore the test speaker mute state, keep separate Human transcript, Agent reply, and inbound/outbound media evidence, and report word errors even when transport succeeds. Prerecorded WAV/synthetic streams verify transport/ASR only, never physical microphone capture, acoustics, or device recovery.
- Verify conferencing-app microphone coexistence (Zoom, Teams, Feishu, Tencent Meeting, or WeChat without hijacking system audio devices), Bluetooth disconnect and HFP sample-rate switches, USB microphone hotplug preserving saved segments, speaker-echo non-looping, and mid-recording OS microphone-permission revocation (recording stops cleanly and surfaces permission loss).
- On Linger Desktop, run the floating Voice Mode capsule / Recording window and macOS Microphone TCC + LaunchServices relaunch checks in [Desktop & Installer](desktop-and-installer.md#floating-voice-mode-and-recording-window).

## Automatic checks to reuse

- **Isolated live Voice Settings, policy, and entry-dialog proof (real TeamHub + PostgreSQL + production Web):**
  - `VERIFY_VOICE=1 .agents/skills/verify-linger/scripts/verify.sh`
  - `LINGER_LOCAL_SPEECH=off VERIFY_VOICE=1 .agents/skills/verify-linger/scripts/verify.sh`
  - Proves `voice-media-policy`, `voice-settings` validation/legacy normalization/fresh-context persistence (including Read aloud settings), redesigned 4-section Settings › Voice (`Voice Mode engine`, `Speech-to-text` + `Manage…`, `Text-to-speech` + `Manage…` + `System speech` persistence, collapsible `Advanced & hardware` with `Use GPU`, and `?tab=cloud` auto-expand), Settings › Account › API keys (`Soniox` and `xAI` `Voice settings` cross-links), Room Voice Mode / Meetings / Pocket Note `Dictate` → `VoiceKeyDialog`, and `LINGER_LOCAL_SPEECH=off` gating (`503 LOCAL_SPEECH_SERVICE_UNAVAILABLE`, `503 LOCAL_TTS_SERVICE_UNAVAILABLE`, and omitted `Advanced & hardware` / TTS `Manage…`). Does **not** prove enrolled local-speech/local-TTS model downloads or synthesis, LiveKit audio, physical microphone capture, or real Soniox/xAI responses.
- **Drain lifecycle benchmark (`B1`–`B6`):**
  - See [Voice foreground/drain lifecycle and recovery benchmark](README.md#voice-foregrounddrain-lifecycle-and-recovery-benchmark).
- **Web unit tests (`pnpm --filter @linger/web test <files>`):**
  - `src/features/voice-settings/voice-settings-page.test.tsx`
  - `src/features/voice-settings/voice-local-models-section.test.tsx`
  - `src/features/voice-settings/voice-tts-section.test.tsx`
  - `src/features/voice-settings/voice-tts-player.test.ts`
  - `src/features/rooms/chat/use-room-read-aloud.test.tsx`
  - `src/features/rooms/chat/room-read-aloud-live-voice.test.tsx`
  - `src/features/local-models/local-models-voice-tab.test.tsx`
  - `src/features/rooms/voice-control/voice-key-dialog.test.tsx`
  - `src/features/rooms/voice-control/use-voice-media-policy.test.tsx`
  - `src/features/rooms/chat/voice-mode/voice-mode-controls.test.tsx`
  - `src/features/rooms/chat/voice-mode/voice-mode-transport.test.ts`
  - `src/features/rooms/pocket-notes/use-pocket-dictation.test.tsx`
- **Voice Runtime & Node Services:**
  - `make check-voice-runtime` (covers `local-asr.test.ts`, `soniox.test.ts`, `dictation-asr.test.ts`, `live-worker.test.ts`, `xai-live.test.ts`, `capture-recorder.test.ts`, `bridge.test.ts`)
  - `pnpm --filter @linger/node-services exec vitest run tests/agent/runner-gateway/runner-gateway-local-speech.test.ts tests/agent/runner-gateway/runner-gateway-local-tts.test.ts tests/agent/executor/http/local-computer-tts-http.test.ts tests/voice-service.test.ts tests/voice/bridge-proxy.test.ts`
  - Opt-in live harnesses under [apps/voice-runtime/acceptance/](../../../../apps/voice-runtime/acceptance/) (`live-scenarios`, `live-audio`, `local-asr-soak`, long-recording smokes)
- **TeamHub & Computer Daemon & Local Installation:**
  - `make -C apps/teamhub test` (`internal/voice/voice_settings_test.go`, `internal/app/handlers_local_speech_test.go`, `internal/app/handlers_local_tts_test.go`, `internal/roomagent/local_tts_test.go`, `internal/app/voice_provider_keys_test.go`, `internal/agentruntimestate/local_speech_test.go`, `internal/voicetranscription/local_test.go`, `internal/voicemedia/local_recovery_test.go`, plus DB integration tests `tests/integration/voice_*` and `livekit_voice_*`)
  - `cd apps/computer/local-daemon && go test -count=1 ./internal/localmodels ./internal/daemon -run 'Test.*(Speech|Tts)'` (also executed by `node .agents/skills/verify-linger/scripts/verify-local-client.mjs`)
  - `packages/local-installation/src/localmodels-tool.test.ts` (speech cancel/stop on quit) and `apps/desktop/src/main/{voice-window,system-permissions,macos-relaunch}.test.ts`
