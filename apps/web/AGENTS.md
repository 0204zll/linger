# Web: Vite React Product Client for TeamHub

React Router Data Mode and TanStack Query power the active Room-first UI.

## Common Commands

- `pnpm --filter @linger/web test <test-file>`: run one test. Use the script, not `exec vitest`: it disables Node's experimental Web Storage, which hides jsdom's `localStorage`.
- `pnpm --filter @linger/web typecheck`: typecheck Web.
- `pnpm --filter @linger/web test:build`: run real Vite build configuration tests (`*.build.test.ts`, also run by `make check-web-build`).
- `make check-web`: run Web types, tests, and React diagnostics. Run this
  before opening a pull request. If the change adds a static import on the
  Room or app initial graph, also run `pnpm --filter @linger/web run
build:assets` to check the initial JS budget.
  CI runs it as `make check-web-static` plus `make check-web-tests` in two
  shards (`SHARD=1/2` and `SHARD=2/2`).

## Structure

- Connector authorization uses the Web completion route or, when the desktop
  bridge is available, its one-time browser callback. The signed-in desktop
  page asks TeamHub to verify the return and refreshes its connector queries.

- `src/app`: routes, providers, route error boundaries, and global CSS.
- `src/features/desktop-update`: lazy-loaded v12 bottom-left porcelain update orb and centered luminous porcelain macOS-style single-version Software Update sheet (plus `openDesktopUpdatePanel()` / `linger:open-desktop-update-panel` bridge for `AccountMenu`). Mounted only when `window.lingerDesktop.update` is present so browsers pay zero JS/CSS beyond the entry gate.
- `src/features/teamhub`: Human API, Session, error, and realtime adapters.
- `src/features/rooms`: Room routes, Chat, Timeline, the right sidebar (Agent Info, Activity, Thread, Document) and membership UI.
- `src/features/web-search`: web search backend queries, bundled provider
  logos and the key field. The chat's search key card reads the backend list
  with `include_quota=false`, so it never makes TeamHub call a provider; the
  Connectors Web search group reads it with live quota. Saving a key or the
  default from either refreshes both.
- `src/features/local-models`: Settings › Models & Keys (`settings/models?computer=<id>`).
  Its tabs read and switch the Computer's model source (Local model, BYOK)
  plus the orthogonal Voice tab and API keys tab (`?tab=keys`, hosting
  `ApiKeysSettings` even when no Computer is connected)
  through TeamHub's `model-source` API, which asks the Computer live; the page
  offers no switch to Subscription, and a Computer already on one opens on
  Local model; the page never holds a saved API key (reusing a saved key only
  for the saved endpoint's origin, clearing entered keys after saving, offering
  manual model ID entry even when endpoints list models, and disabling BYOK
  edits while offline). BYOK addresses requests as base URL + path + endpoint
  and sends the format the address's ending names (else the Runtime's own);
  it lists models only on request and shows a Test result as a floating
  message, with the Computer's own message for endpoint refusals; switch
  failures also surface the Computer's diagnostic detail for
  `BYOK_GATEWAY_FAILED` (from the `gateway` detail entry) and BYOK endpoint
  refusals. A switch
  refused with `AGENT_HAS_ACTIVE_RUNS` retries with `force_terminate` only
  after the owner confirms. The Local model
  tab is one Computer's model library as TeamHub last stored it. The Computer
  decides fit, availability, placement, the recommendation and memory; the page
  only orders and labels them, picks the Make room default (including
  external-app cleanup & `Recheck memory` prompts when other apps occupy pool
  memory or unified memory is constrained), keeps memory in each model row and
  `Details` rather than a page-level summary, offers a header `Recheck memory`
  button (`POST .../local-models`), keeps the per-row `Switch` action to switch
  the active local model (returning from BYOK on both direct-Pi and legacy
  Bifrost Daemons) alongside `Load` / `Unload`, enables cross-mode per-agent
  assignment when `status.direct_pi` is true, marks downloaded unloaded local
  models with a `Standby` badge in Pi model pickers, highlights Thinking
  Machines' Inkling 2
  Mini in a featured spotlight frame (`featured-model-spotlight.tsx`) wrapping
  its grouped `ModelRow` so status, sibling quantizations and actions stay in
  one place (matched via `@linger/service-kit/featured-models`, preferring a
  hardware-fitting `DRIVER_UPDATE_REQUIRED` variant over a
  `MEMORY_INSUFFICIENT` one, moving below `Available to download` when
  unavailable while other models fit, degrading to a partner highlight with
  external links when absent from a non-empty catalog, hiding when the catalog
  is empty or a host blocker is active, and supporting persistent localStorage
  dismissal while keeping its catalog row unframed), guides owners through
  outdated NVIDIA drivers via `UpdateDriverDialog`
  (`local-model-driver-dialog.tsx`) with engine-scoped driver guidance, signed
  one-click Windows installation with live progress and post-reboot resume
  banners (`window.lingerDesktop.driverUpdate`), desktop NVIDIA App launch,
  copyable Linux commands with WAI-ARIA keyboard-navigable distro tabs, and
  focus-triggered rechecks, preserves unsaved BYOK edits across tab switches on
  the same Computer (with an API key reveal toggle and a route-leave
  confirmation dialog via `useBlocker`), groups sibling quantizations of
  the same logical model (preferring `localmodels`'s structured `group_id` and
  falling back to `source_url`) into a single card with
  a clean base title (`display_name` when reported), a structured
  `quant_fidelity` badge, a `baseline_comparison` savings cue, an accented
  `PolyStrata` engine pill with keyboard-focusable hover detail, a 1-line
  spotlight recommendation strip (`recommendation_reasons` + `quant_fidelity` +
  savings), a softer `Recommended · Loaded` badge when `best_for_host` stays
  true post-load, and a right-aligned quantization pill (interactive pill
  switcher grouping engine buckets by each engine's top-ranked variant on the
  host and marking only the bucket with an available `best_for_host` /
  `recommended` build as `{engine} · Recommended` when multiple engines exist,
  or a matching static pill for a single version)
  while ordering variants by the catalog's per-tier `best_for_tier` pick, then
  host `best_for_host` / `recommended` / `suitability_rank`, and keeping any
  extra active on-computer variants visible; `localSwitchTargets`
  likewise prefers `loaded -> best_for_host/recommended -> suitability_rank ->
PolyStrata` over largest footprint, `ModelFacts` surfaces `model.description`,
  quantization bits, `offload_mode`, and pre-download estimated speed, the Room
  composer pill displays `display_name` with a full runtime tooltip, and Pi
  model pickers (`EditAgentRuntimeDialog`, `QuickCreateLocalAgentDialog`) show
  compact quant + engine pills and loaded/standby indicators; splits the list
  into `On this computer`, `Available to download`, and a collapsible
  unavailable/needs-more-memory disclosure (auto-expanded when nothing fits),
  renders tinted family icon tiles, download + memory/VRAM (and hybrid
  VRAM + RAM for non-unified PolyStrata) footprints on available and loaded rows,
  explicit VRAM vs RAM shortfall copy (`memory_kind`), Agent usage counts,
  structured engine pills (`PolyStrata` / `llama.cpp` / `Strata`, hiding
  redundant `llama.cpp` pills on single-engine hosts while keeping multi-engine
  version switcher pills compact when quantizations are distinct and carrying
  engine pills into `Make room`, `Unload`, and `Remove` dialogs as well as
  multi-engine Room Pi model pickers),
  capability/parameter/context badges (never matched against
  `name` or `description`), state-distinct cards (`loaded`, `recommended`,
  `download_only` gated strictly on `availability.downloadable === true` when
  `fit === "none"` or `MEMORY_INSUFFICIENT` with an amber warning and
  `Download only` CTA so older kits that report `downloadable: false` stay
  blocked, `standby_no_room` for on-disk `idle` models awaiting VRAM/RAM with
  amber shortfall guidance, `Load` retry, and `Remove`, `failed` with short
  failure reasons and direct `Remove` for damaged/missing files, `unavailable`),
  download speed/ETA, live direct-Pi `Connection`
  readiness, and top diagnostic callouts with a two-column model-card facts
  grid (including `Engine` with unified-memory Apple Silicon Metal hints,
  `Concurrency`, and hybrid `System memory` only for non-unified fits) from
  structured `LocalModel` fields in `local-models-rules.ts`, resolves
  Sponsor-owned Agent eligibility and `Pi` runtime switch payloads in
  `local-model-agents.ts` (`Use with <Another Me>`, `Open chat`,
  `Switch Agent…` in `Used by`, `Switch` on an idle model opening `Make room`
  when memory is full and switching the model source once loaded, and `Make room`
  automatic Agent handoff once
  the replacement model loads when `Pi` is ready), and maps every code and enum
  label to English in `local-models-copy.ts`. Without `?computer=` the page
  reopens the last owned Computer chosen in this browser
  (`last-models-computer.ts`, cleared on logout), else the desktop app opens its
  own Computer and a browser prefers an online Computer. The header
  `ComputerPicker` (`computer-picker.tsx`) shows connection dots and orders
  online Computers first, and once more than 10 Computers exist it adds
  in-popover search plus `All` / `Online` / `Offline` status filtering. Only the
  Computer's owner can act; actions return at once and progress arrives as
  `local-models` invalidation hints (while `directory` hints and model-source
  switches keep `Used by` and Agent registrations synchronized). From the click
  until a snapshot with another status, error code, or observation time, or a
  refusal (or while offline), the row shows a requested load or download as
  started, labels a cancel, unload or remove under way (Cancelling, Unloading,
  Removing), and spins that action's button, with the row's actions off; a
  download the Computer accepted can be cancelled before its first progress. A
  `loading` row with `concurrency_probing: true` labels its status
  `Probing max concurrency` (`statusProbingConcurrency`) until the one-time
  concurrency probe finishes and publishes `loaded` with the verified
  `concurrency`.
  Make room filters stale unloaded IDs out of `unload_first`, lists what else
  holds the pool (components and other apps) when unloading models cannot free
  enough, and says a model cannot fit only when it needs more than the pool's
  total. When the pool reports `external_holders`, only those apps count as
  Other apps and the rest of the `used_bytes` no holder accounts for shows as
  System & engine; without the field, all of that rest counts as Other apps.
  For the Computer's owner (`viewer_is_owner`), `model-storage-location.tsx`
  shows the global `host.models_dir` path in `AdvancedDialog -> Hardware` plus
  per-model `model.storage` paths and file lists in `ModelFacts` (preferring
  `storage.disk_bytes` for `On disk`), with Copy path on every shown path and
  OS-labelled local Open/Reveal controls only when `isLocalDesktop` and
  `window.lingerDesktop.localModelsStorage` are present. The Models page itself
  shows only a `Model storage` row that opens the folder, and only on the local
  Desktop once the folder exists. Manual download source selection is hidden on
  Settings › Models so users always use automatic mirror selection; when an
  online owner opens a Computer with an available library that still holds a
  legacy non-`auto` preference (and `env_forced` is false),
  `useAutoDownloadSource` silently resets its preference to `auto` once per
  Computer per session without surfacing transient errors. Decoupled `localmodels` kit updates live entirely inside
  lazy-loaded `local-models-kit-update.tsx` (adding zero bytes to the initial
  bundle): `LocalModelsKitUpdateBanner` mounts on the `Local model` tab for
  online owners when a supported Computer reports an actionable state
  (`available`, `incompatible`, `downloading`, `verifying`, `waiting_for_jobs`,
  `activating`, `rolled_back`, `failed`), using a recessed single-row strip with
  human-readable copy (no raw build string or engine hash list on the main
  surface), a restrained light `Update` pill, and a collapsed-by-default
  `Details` disclosure revealing the kit version and 2-column runtime component
  grid; `LocalModelsKitDetailsSection` mounts inside `AdvancedDialog` with
  version, origin badge, a collapsed-by-default `Runtime engines` drawer
  grouping installed text/voice engine versions from `current_engines` (with
  `current → target` diff when an update is available and one-click plain-text
  Copy, omitted gracefully when older Daemons do not report `current_engines`),
  manual update check, and owner-confirmed rollback when running an `active`
  override. Its
  query key nests under `localModelsQueryKey(tenantId, computerId)` so existing
  `local-models` and `computers` SSE hints refresh it automatically. Per-model
  in-place inference engine upgrades live in lazy-loaded
  `local-model-engine-upgrade.tsx` (`0 B` initial bundle impact): collapsed
  installed rows show only a subtle indicator dot inside the existing engine
  pill for online owners when `engine_update.available` is true, expanded
  details mount `LocalModelEngineUpgradeSection` (incremental download size,
  weights-preserved reassurance, NVIDIA driver dialog link when blocked by CUDA
  driver, live `staging`/`waiting_for_idle`/`restarting` progress, and
  non-destructive `rolled_back` warning with Retry while keeping the model
  `Loaded`), idle models upgrade immediately without a modal, and loaded models
  confirm via `UpgradeEngineDialog` with busy-deferral (_Upgrade after current
  reply_) and force-stop (_Stop active tasks & upgrade now_) paths on `409`
  `AGENT_HAS_ACTIVE_RUNS` / `MODEL_BUSY`.
  Opening the page or
  reconnecting an offline Computer auto-refreshes `model-source` and triggers a
  fresh `POST .../local-models` memory snapshot for the owner, while
  `LOCAL_COMPUTER_OFFLINE` disables BYOK edits immediately. A Computer's detail
  on the Computers page links here, reads `model-source` for its active runtime
  pill, and reads no local model library state itself.
- `src/features/voice-settings`: Settings › Voice (`settings/voice`) and the
  shared `VoiceLocalModelsSection` mounted in Settings › Voice, the orthogonal
  `Voice` tab of Settings › Models, and the `Speech-to-text` subsection under
  Settings › Models › Local model. Local voice titles use compact model names
  and tinted inline feature capsules (Accurate, Efficient, Multilingual), keyed
  by model ID. Voice model selectors
  show only the short name while closed; their menus align feature capsules on
  the right and check the selected item. Only downloaded local models appear in
  those menus; absent and downloading models stay in Manage. Soniox setup and
  System speech remain separate trailing options, with dividers outside their
  selectable rows. An unavailable explicitly selected local ASR model does not
  appear as a selected cloud provider. Names and capsules in the
  model library wrap on narrow screens. Information
  hints retain the full model name and description. TTS lists and selectors put
  MOSS first without changing the selected model or default fallback.
  Speech model rows show download size first, followed only by meaningful
  status (such as In use, Loading, or Failed); downloaded idle rows show size
  alone. MOSS and Kokoro use bundled official publisher avatars. Both ASR and TTS
  surfaces resolve selection like TeamHub dispatch: saved model, Computer's
  configured or active model, then the first downloaded model. Idle unloading
  does not clear selection, and an unavailable saved model does not select a
  fallback.
  Settings › Voice renders `Soniox Cloud` and
  local speech models in one unified list without provider tabs (configured
  Soniox Cloud first, unconfigured last), sharing the same 3-part expanded spec
  layout (`SpecTile` / `MetaItem`), `Remove from Computer` inside expanded
  local rows, inline Refresh in the heading row, and shared Language + Use GPU
  controls (silence auto-stop and idle-unload TTL are fixed to defaults of `0`
  and `900s`). Manages local speech models (`local-speech` invalidation hints,
  background `load` prewarm on selection, GPU/CPU badges and fallback notices,
  and the shared `ModelLicenseDialog` pre-download confirmation for
  custom-licensed models reused by `LocalQuickSetupPanel`), Soniox cloud setup, and browser-local microphone selection
  (`localStorage` only) with clash-safe live level testing
  (`use-microphone-test.ts`). Changing speech config or active speech provider
  retires idle live `VoiceControlProvider` sessions so the next recording picks
  up the new provider/model immediately without interrupting active captures. A
  runtime in state `error` shows a danger card naming the model, with the
  Computer's detail folded under Technical details, and Try again (a `load`
  action), Use another downloaded model, Switch to Cloud and Save diagnostics,
  and that model's row reads Failed to load instead of In use; the Models
  `Voice` tab's dot then turns red (Speech-to-text model failed to load) instead of In
  use. The microphone test is labelled as an input level check only (not
  transcription). An accepted download stays Downloading until its model leaves
  the state it was requested from (or 60 seconds pass), reads Starting
  download until the first bytes arrive, and uses `steadyModelDownload` so
  progress never runs backwards: bytes that restart after Verifying keep showing Verifying. A
  download or load answered `LOCAL_SPEECH_ACTION_UNCONFIRMED` (the kit
  started after the answer deadline) waits the same way, and says the
  action was not confirmed only if nothing moved. Progress shows sizes and
  speed in KB below 1 MB, plus the time left, with throttled 25%-step
  `aria-live="polite"` announcements. Every local speech
  entry (the Models `Voice` tab, `Speech-to-text` and `Text-to-speech` under
  `Local model`, the local speech and TTS rows and Use GPU switch in Settings ›
  Voice, and local quick setup in
  the voice key dialog) shows only when the Voice media policy reports
  `local_speech_enabled: true`; otherwise Settings › Voice is cloud setup,
  language and microphone only. Every `useVoiceMediaPolicy` reader and the
  voice backend (`VoiceBackendController`) read the policy again on its
  Tenant's `computers` and `local-speech` hints and on a stream resync, and a
  Voice Mode, Meetings, or Pocket Notes dictation click whose policy offers no
  voice reads it again and, while the saved choice is local speech, waits up
  to 15 seconds for the Computer to report it (the control's hint or status
  says so) before asking for a cloud key, so a Room opened before the Computer
  reconnects after a restart still starts local speech. In activation mode,
  `VoiceKeyDialog` offers direct cloud switching (`Use Soniox`) when a Soniox
  key is already configured while `speech_provider` is `local` and local speech
  is unavailable, and switches `speech_provider` to `cloud` automatically after
  saving a new Soniox key; key-management mode (`preferCloud`) accepts a saved
  key without changing `speech_provider`. Completing Soniox activation from
  `VoiceModeControls` also persists `asr_enabled` as `true`. The voice backend
  loads its engine from the first policy that offers transcription and keeps
  it for the Tenant; later reads change only the capabilities, so a new active
  Room or a Computer dropping mid-meeting never ends a running recording.
  Settings › Voice uses a compact preferences layout with four blocks:
  1. `Voice Mode engine` (`VoiceModeSection`, a 2-way radio card group between
     `Live voice`—disabled without an xAI key, with inline key add/replace—
     and `Standard`, stored per Tenant in
     `localStorage["linger.voice.live_enabled.<tenantId>"]`);
  2. `Speech-to-text` (with scope badge and header toggle stored in
     `linger.voice.asr_enabled.<tenantId>`): a symmetric 3-row card combining a
     compact `Model` selector (installed local models + `Soniox`) and a
     `Manage…` modal (`ModalDialog` hosting `VoiceLocalModelsSection` +
     `CloudSpeechRow`, opening automatically on `?tab=cloud`, and on `?tab=local`
     with local models listed before `Soniox Cloud`), `Language`, and
     browser `Input` microphone testing (which remains undimmed while Live voice is
     active). Choosing an unconfigured Soniox option opens its key setup
     without changing the active provider;
  3. `Text-to-speech` (`VoiceTtsSection`, with scope badge and header toggle
     stored in `linger.voice.tts_enabled.<tenantId>`): a matching 3-row card
     combining a compact `Model` selector (installed local TTS models +
     `System speech`) with a `Manage…` modal (`ModalDialog` hosting
     `VoiceTtsModelRow` with inline `Download` / `Cancel` / `Use`, live `local-tts`
     progress, expandable specs + `Remove`, and `System speech` fallback), `Voice`
     with inline `Preview` via local TTS synthesis or `window.speechSynthesis` plus
     GB 45438-2025 notice on cloning voices, and `Speed`;
  4. collapsible `Advanced & hardware` (shown only when `local_speech_enabled`
     is true), holding the `Computer` picker/status and shared `Use GPU` switch
     (forwarding configure to both local speech and local TTS); local synthesis
     requests carry `use_gpu`. Non-Live Voice Mode (`chat_dictation`) with
     `tts_engine: "local"` speaks replies itself: it subscribes to the runtime's
     `linger-dictation-reply` LiveKit audio track (preserving native WebRTC AEC
     for spoken barge-in), streams newly arriving Agent replies via
     `voice-dictation-reply-watcher.ts` and `linger.voice.dictation.tts`, and
     exposes the reply `soundOff` mute toggle in both `VoiceModeControls` and
     `VoiceModeMiniWindow`.
- `src/i18n`: the interface languages (English and Simplified Chinese).
  `messages.ts` re-exports the React-free core from
  `@linger/service-kit/messages`, which the desktop shell shares,
  `language.ts` holds the language on screen and the stored choice,
  `desktop-language.ts` reports a stored choice to the desktop app so its
  menus and pages follow, `use-translation.tsx` is the React side, and
  `locales/` holds one catalog per translated language plus its glossary,
  which the desktop catalog follows too.
- `src/test`: unit-test support, including the in-process TeamHub test server.
- `e2e`: Playwright product workflows; every spec runs on the real TeamHub and
  Document Runtime stack (`make check-e2e-room-document`).

## Important Conventions

- The first-visit Agent introduction uses its display name from TeamHub,
  including the default `Linger` name and any name the Human chooses.
- The login page keeps Linger's headline and day timeline on the left,
  and the sign-in form on the right. A faint white grid fades gently into the
  form's white background without a dark panel, colored glow, or blur. The
  timeline speaks in the first person and uses dark and muted text on white;
  reduced motion holds its first nudge still. Below 64rem the illustration is
  hidden, while remote browser and Thin Client sessions keep the email/password
  sign-in form with visible labels. In pure-local Desktop mode
  (`useDesktopLocalWorkspaceState()` in `src/app/desktop-shell.ts`), `/login`
  silently authenticates through `localAccount` without rendering email/password
  fields (showing a minimal Retry connection + Save diagnostics recovery card if
  local services are not yet ready), `AccountMenu` shows `Local workspace`
  without `Log out`, and **Settings › General** hides the credential plate and
  keeps `Interface language` and `Prevent sleep` as clean single-line rows.
- Login body copy uses the Room font and chat body typography tokens. Times,
  dividers, and the footer use the chat metadata tokens. Its titles keep their
  own scale, with desktop content inset toward the middle on both sides and
  the left copy and timeline inset by two additional 40px grid cells. Linger
  uses the fox portrait on its teal tile.
- The login header uses the transparent horizontal Linger wordmark in
  `public/linger-wordmark.svg`, with the proportions of `assets/logo-horizontal.svg`.
- The Another Me Chat shows a collapsed header alert icon while TeamHub's
  Another Me carries `background_failure` (three or more failed background
  model calls in a row), revealing the explanation (naming the configured
  runtime when known), a link to Settings › Computers, and a dismiss action on
  hover, focus, or click. Its dismissal persists in `sessionStorage` per Room for
  the active reason code (cleared on sign-out or when a new session starts) and
  reappears if the reason changes or if TeamHub clears the streak (observed by
  `RoomShell` even while viewing another Room). Ended Agent Runs (failed,
  stopped, or with unconfirmed follow-ups) plus deleted-Agent and left-Room
  notices render as centered timeline pills, while local Runtime notices above
  the composer use the same `sessionStorage`-backed dismissal store and reappear
  on a different issue or after a confirmed healthy state. A Run with
  `cleanup_unconfirmed` asks the reader to check what it did and restart Linger
  on the Computer where it ran before retrying.
- Switching between Meeting and Voice Mode ends the previous session and
  releases its microphone before the new mode starts. Meeting saving can
  continue in the background. The sidebar Meeting entry spins only while a
  Stop or save is under way: a transcript recovery shows its attempt
  ("Recovering 2/8"), and a Stop that failed three times or a failed recovery
  shows a red dot and opens the window on its Retry without starting a new
  recording. If browser activation expires during the switch in a browser,
  the new mode opens in the page; the desktop app needs no activation.
  During Live, the Meeting entry offers to start a new Meeting even while an
  earlier one is saving. Both in-page voice windows retain a visible, draggable
  bar. The recording window's title bar uses the window's surface colour
  in browsers and the desktop app. Voice Mode's bar is its white
  island: Another Me, a one-line state, four pill bars that follow the
  microphone, and the controls (mute, reply sound, conversation, hang up). It
  says Waking up until the call listens and, in Live, until the runtime's
  `linger.voice_provider_ready` attribute says the live model is connected
  (a runtime without it counts as connected), and in dictation while the
  runtime's `linger.voice_asr_loading` attribute says a local speech model is
  still loading; meanwhile Another Me rests grey and breathes, with every
  control already in place, then it leans in once. A Runtime failure code
  starting `local_asr_` reads, with the
  next steps, as a local speech model that failed to load for the Runtime's
  `local_asr_model_` family, as an offline Computer for
  `local_asr_local_computer_offline`, and otherwise as local speech
  recognition that is not responding.
  Meeting startup separates microphone connection (`Connecting the microphone…`)
  from speech recognition readiness (`Starting speech recognition…`), bounds
  retryable Capture start errors (`requestVoiceCaptureStart`, max 4 retries /
  20 s), never re-prompts the microphone on non-microphone readiness or
  connection timeouts, and fails fast when the LiveKit agent participant or
  TeamHub's `GET /v0/voice-sessions/{id}` (`runtime_failure_code` /
  `runtime_failure_terminal`) reports a terminal ASR failure. During an active
  Meeting capture, `observeVoiceRoom` tracks `linger.voice_asr_failure_*` and
  `linger.voice_asr_loading` as structured `asrFailure` / `asrLoading` state and
  `VoiceFocusNotices` surfaces live ASR failures while keeping the microphone
  published so the separate recorder continues saving meeting audio. When a
  cloud ASR failure (`isCloudAsrSwitchableFailure`) occurs while
  `local_speech_enabled` and `local_speech_available` are true and
  `active_speech_provider !== "local"`, all four voice error surfaces (Meeting
  `VoiceFocusNotices`, chat `VoiceLiveDraftRow`, floating `VoiceModeMiniWindow`
  error banner with PiP auto-expand, and `PocketNotePanel`) offer a gated
  `Switch to Local Speech Model` (`Switch to Local Speech` once ready) CTA:
  in-page non-recording surfaces open `VoiceKeyDialog` with `preferLocal`, while
  active Meeting recordings and floating PiP windows navigate the main window to
  `/t/:tenantId/settings/voice?tab=local` (and restore/focus the main window via
  `window.lingerDesktop.voiceWindow.showMainWindow` + `window.focus()`) without
  interrupting active audio capture.
  In the Room the Human's live words fade in phrase by phrase as in the
  window, and leave the moment the turn shows in the outbox. Active microphone
  capture in Voice Mode (Live and dictation) and Meeting recordings monitors
  raw PCM energy through `observeAudioLevel` / `observeMicrophoneSilence`; if
  unmuted active capture stays strictly at digital zero for ~5.5 s, Voice Mode
  changes its island state to `No mic audio` and both surfaces show a warning
  guiding the Human to check Microphone settings or restart Linger (offering
  direct `Microphone Settings` and `Restart Linger` actions on macOS Desktop,
  and clearing immediately on mute or non-zero audio). Both Meeting and
  Voice Mode stay in the page in browsers: neither opens browser picture-in-picture,
  whose title bar and controls the page cannot hide or style. The desktop app floats
  them in its own always-on-top window, which stays up while the main window
  is minimized or closed to the tray: when the preload offers
  `window.lingerDesktop.voiceWindow.floats` (older apps:
  `voiceWindow.showMainWindow`), `voice-pip.ts` opens it with
  `window.open("")` (the desktop main process allows only that call) and is
  the only place that knows which kind of window it got. In the desktop app
  the voice windows live only there: Meeting opens floating, also when the
  page finds a running recording after a reload, and shows in the page only
  if the app refused the window, so Stop stays within reach; it offers no
  Float button and does not ask again. A desktop app without
  that field keeps voice windows in the page with no float button. Voice Mode
  has no float button: it floats when it starts. Only the floating window's
  title gets a tooltip, and only while it is cut off. In the page on macOS they stay out of the
  window drag strip. In the page both windows resize by any edge or corner
  (`voice-window-resize.tsx`), down to a minimum size and never past the
  viewport; the corner grip also takes arrow keys. Dragging the title bar
  keeps the whole window inside the viewport too, and a window that grows
  where it sits, or whose viewport shrinks, moves back in. Neither window can
  be taller than the viewport leaves room for, so the header stays reachable.
  The size lasts while the window is open and is not stored. Voice Mode opens
  as the island alone; its arrow (and the spoken expand and shrink) opens the
  conversation directly under it with the chat's resize timing
  (`AutoHeight`); a dragged size lasts through closing (its width) and
  opening again (its height), and the window keeps one width either way. Only
  the open conversation resizes by its edges. A floated Voice Mode window
  also opens as the island alone (96px, the desktop app's minimum) and grows
  to show the conversation or shrinks back inside the arrow's click, frame
  by frame with the same timing and easing, the island staying at its top and
  the conversation going once the window has shut over it. It keeps its
  width and the open height the Human gave it. A minimized
  recording resizes in width only. Meeting exposes its collapse arrow from
  startup, before its Capture arrives. Its in-page body uses the same
  `AutoHeight` timing as Voice Mode, preserving the expanded height, transcript
  scroll and Ask draft through collapse. A floated window has no handles: the
  desktop app resizes it.
- The compact primary rail reveals labels on hover and keyboard focus without
  moving link hit areas or neighbouring links. A stationary pointer at an edge
  must not trigger repeated hover enter/leave; sidebar expansion and Chat list
  collapse remain explicit button actions. Pointer movement only resizes during
  an active drag; keyboard resizing and double-click reset remain available.
- Opening Meeting from the sidebar requests the initial floating-window
  size in the desktop app so a new recording opens expanded. In browsers it
  opens the in-page window and offers no Float or Show Linger controls; the
  floating window has none either and is moved by its native title bar.
- Recording desktop-window collapse remembers that window's actual
  expanded outer dimensions and restores both dimensions with an absolute
  resize inside the user's click, bounded by the current screen. A pending
  native resize must not replace the saved expanded size with collapsed
  metrics. Collapse never closes the window or stops the recording; native
  window placement remains under desktop control. Stop preserves the current
  recording view and window dimensions. A minimized window, in the page
  or floated, shows the confirmation
  actions side by side within its control row in place of Pause and Stop, so
  they stay on screen wherever the row sits and never draw over the controls;
  the timer stays beside them while it fits. An open window keeps the vertical
  confirmation card. Escape or Keep recording returns focus to Stop.
- Closing a desktop recording window ends the recording at once; there is no
  way back into the page or to the main window from it. A Stop that fails
  after the close keeps a still-running recording and opens its floating
  window again at full size, showing why Stop did not end it. Nothing sizes a
  window right after `window.open`: it has not laid out yet and reports no
  inner height. Closing a floated Voice Mode window ends the call. Browser visibility or focus changes never decide
  whether a window close ends a session.
  Recording moves one portal host between documents so paused state, Ask
  drafts and transcript scroll survive the move. Hide it while processing a
  native close.
- Pausing a recording mutes the shared microphone for that recording only:
  the microphone track can outlive it, so a new recording turns the
  microphone back on before it starts, and Start on a running paused
  recording keeps it paused.
- Gmail and Outlook message approvals show the subject and recipients once.
  The subject row toggles the preview and owns its hover highlight; the
  recipient line stays outside the control. The shared AutoHeight transition
  and chevron rotation use the chat resize timing and reduced-motion setting.
  Expanding replaces the compact recipient line with read-only
  From/To/Cc/Bcc headers, followed by the full body and attachments. An empty
  Cc row reads None; Bcc appears only when populated. Email
  actions are Send and Don't send; declining does not request a reason.
- Feishu Mail setup in the connection card and app management dialog reads the
  same account-scoped status. Rechecking does not create a connection or
  open OAuth. The connect action starts authorization after setup is ready.
- A mail canvas (`gmail` or `feishu_mail` target) message segment renders as its email card
  (`rooms/chat/message-mail-canvas.tsx`), laid out like a message approval:
  subject row with open-in-panel and expand controls, recipient line, then
  Send and Don't send, or one receipt line once decided; an unknown result
  keeps Send again and Don't send. Only members who can edit see the actions,
  and with several Gmail accounts a Send from picker chooses the sender.
  Expanding mounts the same collaborative editor as the side panel; Send waits
  until it is saved and posts the digest the card last loaded, refreshed after
  each durable save. Clicking Send is what uploads to Gmail; the side-panel
  canvas has no Send.
- Active product data comes from TeamHub, never retired Workspace APIs. Web has
  no fixture backend and no build mode that swaps TeamHub out.
- Unit tests that need TeamHub use `createTestTeamHubRuntime`
  (`src/test/teamhub-test-runtime.ts`): the real typed client against an
  in-process `TeamHubTestServer` that answers seeded reads. Declare every write a
  test depends on with `runtime.server.on(...)` or an `accept*` helper; an
  undeclared request fails with `TEST_ROUTE_MISSING`. Tests of one client call
  may inject `fetchRequest` (`fetchDouble`) instead.
- Unit tests must not depend on machine speed: rely on the global 5s async wait (Testing Library and `vi.waitFor`) instead of per-test `timeout` options, use fake timers for time-based behavior, and put real Vite/Rollup builds in `*.build.test.ts`.
- TanStack Query owns remote state; route loaders only ensure feature-owned queries.
- Components do not handwrite TeamHub endpoints or wire DTOs. Every TeamHub
  request names a generated contract path through the `openapi-fetch` client in
  `src/features/teamhub/teamhub-api.ts`; SSE, XHR upload, and download URLs use
  its `teamHubUrl`.
- Web never serves the Local Computer release. The Agent Service owns
  `/install/`: the production static host forwards `/install/`,
  `/v1/runner-gateway`, `/v1/local-mcp-relay/`, and `/v1/context-content/` to
  `TEAMHUB_NODE_SERVICES_URL` when it is set, and Vite
  development forwards `/install/` to the local Agent Service listener. Both
  hosts forward the Computer `teamhub` CLI's `/api/agent/` to
  `TEAMHUB_BASE_URL`, so a Computer needs only the Web origin.
  Never bundle installers or CLI releases into Web. The desktop app's own local
  server runs with its built-in Computer and ships no `/install/` release, so
  when `window.lingerDesktop.localServer.owned()` (falling back to
  `localAccount.available()` on older desktop builds) reports true
  (`useCliInstallAvailable`), Web hides standalone CLI daemon download, update,
  and terminal troubleshooting entry points across Computers, LocalComputerGate,
  and Agent creation; browsers and desktop windows connected to a remote server
  keep them.
- Effects owning SSE, WebSocket, polling, timers, or subscriptions may depend only on resource identity; UI callbacks and presentation state must not recreate them. Lifecycle changes require a test proving unrelated rerenders do not resubscribe and identity changes clean up exactly once.
- Browser configuration for local Vite reads `import.meta.env.VITE_*`
  through the app config boundary. Production builds follow the page origin
  (same-origin TeamHub `/v0` and Document Runtime `/document-collaboration`)
  so one image works on every gateway, test environment, and deployed
  environment.
- Use Tailwind and local components; do not add a broad UI library. Render UI icons
  only through `Icon` from `src/components/ui/icon.tsx` with
  `@hugeicons/core-free-icons` (14px in rows and menus, 16px in buttons and the
  rail); `lucide-react` remains only in the Runtime activity views
  (`src/features/rooms/task-sidebar/adapters/runtime-history-view.tsx` and
  `src/features/rooms/runtime-status/runtime-tool-presentation.ts`).
- Styling: Tailwind utilities plus design tokens are the standard. Use token
  classes (Town semantic tokens such as `text-muted-foreground`, or
  `--color-app-*` roles such as `text-app-ink`) instead of hex arbitrary values;
  when no token fits, add one to `src/app/visual-theme.css` and the
  `@theme inline` block in `src/app/globals.css`.
- Input hints use `--app-placeholder` / `text-app-placeholder` across native
  fields, chat composers, select prompts, and editable empty states. Keep
  entered text and adjacent labels on their own text tokens.
- Chat Markdown ends bare URLs at CJK prose punctuation without changing
  explicit links, email autolinks, or code spans.
- The Room and Thread composers keep the last 50 sent messages of up to
  2,000 characters per draft scope in this browser's `localStorage`
  (`room-drafts.ts`); a full quota drops older entries, and local sign-out
  clears them with the drafts. From an empty draft, ArrowUp on the first line
  and ArrowDown on the last line step through them, with a `History n/N`
  label, unless a picker is open or an input method is composing; unsent text
  is never replaced. Stepping past the newest message empties the composer;
  editing a recalled message makes it the draft.
- Room avatar stacks give each tile an opaque surface behind the member's
  portrait or initials so overlapping members never show through one another.
- Room and Agent rows in `RoomSecondaryNavigation` expose one trailing `···`
  button plus right-click menu (`Pin/Unpin`, `Rename`, separator, `Delete Room`
  / `Delete Agent` — `Another Me` is never deletable) inside `.room-nav-action-menu`.
  Inline rename (`NavRowInlineRename`, `RoomSettingsPanel`, `AgentInfoContent`)
  guards `Enter` with `isImeComposition` (from `src/lib/ime.ts`), reuses row line 2 for hints/errors
  inside `min-h-14` without shifting row height, and keeps `PanelFooterActions`
  sticky (`sticky bottom-0 bg-card border-t`) while lazy-loading
  `RoomDeleteDialog` and `AgentDeleteDialog` (`.porcelain-confirm-dialog`) so
  delete dialogs stay off the initial JS bundle budget. Place
  `-webkit-backdrop-filter` before `backdrop-filter` in `globals.css` so
  LightningCSS keeps both declarations.
- Published folder segments (`artifact_tree`) render `FolderFanCard` regardless
  of whether `entry_document_id` is set, so pure Markdown/file folders stay
  interactive. Legacy messages lacking `preview_items` degrade to blank
  paper-lines fan sheets and lazy-fetch `/v0/document-publication-groups/{id}/items`
  when expanded. Homogeneous folders keep extension badges neutral gray;
  `FolderFanDeck` is lazy-loaded (with CSS in `src/app/globals.css`) to keep
  the expanded rail and Web directory modal off the initial JS bundle budget.
- Compose conditional class names with `cn` from `src/lib/cn.ts`.
- Do not add CSS Modules or feature-level `.css` files, and do not add new hex
  colors in TSX. Use inline `style` only for runtime-computed values.
- Keep element-level CSS resets (for example `button, input { font: inherit }`) inside
  `@layer base`; unlayered rules beat Tailwind utilities and silently disable `text-*`
  classes. Reference CSS variables for font families with
  `font-(family-name:--var)`, never `font-[var(--var)]`, which Tailwind reads as a
  font-weight.
- Two Tailwind utilities that set the same CSS property are resolved by their order
  in the generated stylesheet, not by their order in the `className` string. Writing
  the one you want last does nothing. Never stack competing `display` or `position`
  utilities on one element, and never pass such a utility to a component that already
  hardcodes one: `.relative` is emitted after `.absolute`, so an `absolute` handed to
  a component whose base classes include `relative` is dropped and the element falls
  back into normal flow; `.block` is emitted after `.line-clamp-*`, so adding `block`
  replaces the `display:-webkit-box` the clamp needs and the clamp stops truncating.
  Put the conflicting utility on a wrapper element instead. Neither typecheck nor
  React Doctor catches this and it renders fine in unit tests, so assert the outcome
  (the wrapper carries the positioning, the clamped node carries no `block`) in a test
  and confirm that test fails when the utility is put back on the same element.
- Interface text on a translated surface comes from a message, not a literal.
  English is the source and the fallback: a string with no translation shows
  its English text.
  - Add a string: declare it in the feature's `*.messages.ts` with
    `defineMessages("<namespace>", { name: "English text" })`, show it with
    `const t = useT()` and `t(messages.name)`, and add the same
    `<namespace>.<name>` to `src/i18n/locales/zh-CN.json` following
    `src/i18n/locales/zh-CN.glossary.md`. `src/i18n/catalog.test.ts` fails when
    a key, a `{placeholder}`, a `<tag>` or a plural form is missing from a
    catalog, or when a catalog keeps a key the source no longer has.
  - Values go in `{name}` placeholders (`t(m.space, { name })`); never join
    translated fragments into a sentence, because word order differs. A count
    is a plural message, `{ one: "{count} file", other: "{count} files" }`,
    called with `count`; a catalog lists the plural forms of its own language.
    An element inside a sentence is a `<name>…</name>` span rendered with
    `RichMessage`, which keeps user-supplied text as text.
  - Outside React (a toast, an error built in a helper) call `translate()`
    when the text is shown, never at module load: a module-level string keeps
    the language it was created in after the Human switches.
  - Dates and numbers inside translated text take `formatLocale(language)`.
    `lib/date-format.ts` stays on `APP_LOCALE` for surfaces that are still
    English, so one screen does not mix an English sentence with a Chinese
    date; a translated surface passes its locale or translation to those
    helpers.
  - A label on a translated surface follows the language, so CSS and DOM
    queries never select by its text. Use a class or a `data-*` marker such as
    `data-voice-area` and `data-chat-composer`, not `[aria-label="…"]`.
  - A translated control tells Voice Mode what clicking it does with a
    marker, never with words in its label: `data-voice-risk="never"` for
    deleting, removing, sending, leaving, signing out, paying, archiving or
    discarding (spoken commands never click it, the live model asks first),
    `data-voice-risk="confirm"` for other decisions such as approve, deny or
    revoke (the live model asks first), and `data-voice-close` on the button
    that closes its panel or dialog. An `ActionMenu` item takes `voiceRisk`.
    `voice-risk-markers.test.ts` fails when a control named by such a message
    lacks its marker.
  - Text this client keeps beyond the screen (the Outbox, saved state) is
    stored as a reason or a key and worded when it is shown, so it follows a
    language switch and a reload. `pending-message-failure.ts` is the pattern:
    the Outbox stores `failure.reason`, the hook words it with `t`.
  - Names and text that people or Agents wrote (Agent names, message
    previews) are data and are shown as they are.
  - TeamHub's own English is worded here from what it means, never translated
    on the server: a status from its stable code
    (`agent-availability-text.ts`), a card's ask from its kind and fields
    (`card-prompts.ts`). A code or kind this client does not know shows
    TeamHub's English.
  - Errors are worded from the code only when TeamHub's message says nothing
    more (`teamhub-error-text.ts`: expired sign-in, rate limit, server error,
    a response without a TeamHub body). `FORBIDDEN`, `CONFLICT`, `NOT_FOUND`,
    `INVALID_REQUEST` and the like keep TeamHub's message, which says what to
    do; a case worth its own wording needs its own code from TeamHub.
  - Fixed catalog text (`web-search-backend-text.ts`, `app-groups.ts`,
    `runtime-model-label.ts`) keeps a copy by id
    for other languages only, through `teamHubCatalogText`: English shows
    TeamHub's text, so a change on the server shows at once.
  - Add a language: add it to `LANGUAGES` and `catalogLoaders` in
    `src/i18n/language.ts` and add `src/i18n/locales/<tag>.json`. Catalogs
    load on demand, so English users download none.
  - The choice is stored on the device (`localStorage["linger.language"]`);
    an absent value means no explicit choice, which is English today. Tests
    start in English: `src/test/setup.ts` resets the language after each test,
    and a test of translated text reads the expected string from the catalog
    instead of writing Chinese, which the repository gate allows only under
    `src/i18n/locales/`.
