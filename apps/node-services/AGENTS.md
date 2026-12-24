# Node Services Conventions

## Boundary

- This app is one deployable Node process that hosts roles. The roles are `memory`, `llm-wiki`, `agent` (the Agent Service),
  `document`, `voice`, and `channels`.
- `agent`, `memory`, `llm-wiki`, and `channels` share one HTTP listener
  (`src/http-host.ts`, `NODE_SERVICES_HTTP_ADDRESS` as `host:port`,
  default `127.0.0.1:4319`; `DOCUMENT_RUNTIME_HTTP_ADDRESS`, default
  `127.0.0.1:4321`, for the Document Runtime). Each role mounts its own path prefixes: Agent
  `/v1/`, `/internal/v1/voice/local-asr/transcribe`,
  `/internal/v1/voice/local-tts/synthesize`,
  `/internal/v1/voice/local-tts/stream`, and
  `/internal/v1/voice/live-llm/stream` (plus the
  `/v1/runner-gateway` WebSocket upgrade; Voice owns the `/v1/voice-bridge`
  upgrade),
  Channels `/v1/channels`, Memory `/internal/v1/`, LLM Wiki `/v0/document-normalizations`
  and `/internal/v1/wiki-refreshes/`; the longest prefix wins. Prefixes must
  not collide. The host alone answers `/healthz` (process alive), `/startupz`
  (every selected role started), and `/readyz` (started and every mounted
  role's readiness ok); roles must not register their own probes.
  WebSocket upgrades route by exact path through the host's
  `mountUpgrade`; an upgrade no role mounted answers 404.
  When a role closes, it calls the unmount function returned by `mount()`;
  it never closes a shared listener. Only the host owns that listener's
  lifecycle, so other roles remain available and replacements can mount.
  Bounded request-body reads retain their own bytes for each consumed chunk;
  a producer may reuse its backing buffer before delivering the next chunk.
- The `document` role keeps its own port (4321 by default) on its own worker
  thread (`src/document/main.ts`) because it installs jsdom globals and
  replaces the global `Request`/`Response`. The `voice` role supervises separate ASR, recorder and Live child processes, each on a health port the system offers when it starts (`VOICE_WORKER_PORT`); it does not run audio jobs on the main thread. Voice workers follow TeamHub's effective provider keys (`GET /internal/v1/voice/provider-keys` with the `voice-runtime` credential): either a Soniox key or `local_asr_enabled` (never sent while TeamHub's `LINGER_LOCAL_SPEECH` is off) runs ASR and recorder (injecting `NODE_SERVICES_INTERNAL_URL`, `NODE_SERVICES_INTERNAL_TOKEN`, and optional `VOICE_LOCAL_ASR_URL` into the ASR child), while an OpenAI Live key starts a dedicated `--openai-live` worker for `linger-openai-live-runtime`. Only that child receives the OpenAI Live key. An xAI key or Standard cascaded Live readiness (ASR + local TTS) runs the Live worker (receiving `NODE_SERVICES_INTERNAL_URL` and `NODE_SERVICES_INTERNAL_TOKEN` for `/internal/v1/voice/live-llm/stream` and local speech/TTS relays). The role reconciles at startup (retrying a failed initial reconcile with exponential backoff starting at 1 second until the first reconcile succeeds or backoff reaches the 60-second poll interval), on TeamHub's `POST /v1/voice/workers:reconcile` (`node-services-internal` bearer), and every 60 seconds, so workers start, drain, or restart with a new key without restarting node-services. The reconcile route answers `{ready}` only after every wanted worker's health port reports it registered with LiveKit, or after 20 seconds, so TeamHub answers a key save once a voice session can be dispatched. Keys reach a worker only through its environment; a failed key fetch leaves the running workers unchanged. When `LIVEKIT_URL` is a plain loopback `ws:` or `http:` endpoint, worker spawns strip `HTTP_PROXY`, `http_proxy`, `ALL_PROXY`, and `all_proxy` via `@linger/service-kit/node` so the native LiveKit client connects directly while preserving `HTTPS_PROXY`/`NO_PROXY` for outbound cloud providers. The role also runs the Voice Bridge worker (`start --bridge`) whenever it runs, with no provider key: it gets a random per-process `VOICE_BRIDGE_TOKEN`, restarts after a crash like the others, and is not part of readiness or the reconcile answer. The role proxies the `/v1/voice-bridge` WebSocket upgrade, which only the `node-services-internal` bearer opens, to that worker message for message (`src/voice/bridge-proxy.ts`), passing on the Mobile Gateway's `X-Linger-Phone-Id`. Other roles run on the main thread
  and must not install process globals.
- `NODE_SERVICES_ROLES` selects roles as a comma-separated list. An unset or
  empty value starts every role; an unknown role fails startup. Selected roles
  always start in the order `memory`, `llm-wiki`, `agent`, `voice`, `channels`,
  `document`, except that when `document` is selected, its worker thread
  launches eagerly alongside the earlier roles and is awaited in its normal
  `document` slot (and cleanly stopped if an earlier role fails or startup
  aborts), preserving the exact `running` order so shutdown starts media
  draining immediately while other roles stop in reverse (`document` first).
  Passing `--wait-teamhub` to `src/main.ts` (as `scripts/dev-supervisor.ts
--compiled` does so `dist/main.js` boots immediately alongside TeamHub
  instead of blocking before spawn) waits for TeamHub's `/healthz`
  (`src/teamhub-health.ts`) once, just before the first TeamHub-dependent role
  (`agent`, `voice`, or `channels`), while `memory`, `llm-wiki`, and the eager
  `document` worker start in parallel with TeamHub.
- The `channels` role mounts `/v1/channels` on the shared HTTP listener and
  supervises network IM protocol adapters (currently WeChat ClawBot over iLink
  v2.4.10 long-polling and AES-128-ECB CDN media with allowlisted HTTPS URL
  checks and streaming byte caps). It holds no local state on disk:
  credentials, adapter cursors, outbound Room watermarks, and pending
  question/approval cards live in TeamHub (`im_channel_bindings`) and are read
  over `teamhub-internal` on startup, `POST /v1/channels:reconcile`, and
  periodic fallback polls. Because each enabled binding maintains an active
  upstream long-polling session and interactive QR pairing state lives in the
  supervising process, the `channels` role runs as a single active replica
  (either one `node-services` instance or a dedicated single-replica
  `NODE_SERVICES_ROLES=channels` deployment when scaling stateless roles
  horizontally); TeamHub itself seals pairing tokens statelessly with
  `secretbox` so multiple TeamHub replicas can front that supervisor. Card stepping (`advancePendingCard`) and quoted-reply
  matching (`matchQuotedRoomMessage`) use `@linger/service-kit/channel-bridge`
  as the single source of truth across server and desktop channels. Meta
  contexts for channel Rooms carry `room_channel` from TeamHub so the Agent
  avoids interactive HTML chat cards and reaction-only acknowledgments in
  external messaging channels without altering normal Rooms.
  Background work that uses a later role's seam starts from the role's
  `started()`, which the host calls once every selected role has started, and
  stops from `stopping()`, called before the first role stops: Memory's
  scheduler runs only while the agent role's model call can be there. The shared listener starts only when an HTTP role is selected.
- `src/main.ts` is the only process entrypoint. It owns SIGINT/SIGTERM through
  `src/process-lifecycle.ts`: the first signal aborts startup or starts
  ordered shutdown under the fixed 95-second `SHUTDOWN_TIMEOUT_MS`, later
  signals are ignored, and it is the only caller of `process.exit`.
- A role exports a `start*Service` function that receives the host's seams and
  returns `Promise<{ stop(): Promise<void> }>`. Roles must not register signal
  handlers, call `process.exit`, read `.env` files, or depend on
  `process.cwd()`.
- Role code stays under `src/<role>/`. Do not import another role's runtime
  modules; host-level code shared by roles stays flat under `src/`.
- Roles exchange in-process data only through host-owned seams passed to their
  start functions. The memory role returns its flashback (`src/flashback.ts`),
  and the host passes it to the agent role only when both run in the same
  process; the Agent calls it directly, not over HTTP.

## Text document conversion

Imported code, JSON, XML and YAML remain literal code-block content in the
normalized Markdown. Embedded backtick runs must not close the surrounding
fence, and filename-derived language metadata must not introduce backticks or
line breaks into its opening line.

## Configuration and Paths

- The local supervisor (including the compiled desktop launcher) sets `VOICE_WARM_ONLY_WHEN_IDLE=1` for its child. Voice Runtime applies it only to loopback LiveKit. Direct server launches keep the default spare process during active jobs.
- Roles read only the process environment. Package scripts load the root `.env`
  through `scripts/with-local-env.mjs`; images set environment variables.
- Resolve relative configured paths with `resolveConfiguredPath` from
  `src/paths.ts`, which uses the repository root. The Agent and Memory roles
  both take the Context Host root from `contextHostRoot` there. Locate
  packaged assets from `packageRoot`: `prompts/memory` and `prompts/llm-wiki`
  through `promptsRoot`. Start workers from `serviceModule`, and guard CLI
  entrypoints with `isMainModule`, never with `import.meta.url` directly: the
  desktop's offline runtime bundles each entry into one file
  (`apps/desktop/scripts/bundle-node-services.mjs`), where every module shares
  the entry's URL and relative paths resolve against the directory it runs in.
- Packages that hold model data (the Voice VAD binding)
  resolve through `src/model-packages.ts`: from node_modules in development
  and images, downloaded on first use where the offline runtime lists them in
  `models.json`. The `voice` role starts its download when the role starts,
  before any provider key exists, so the first worker start does not wait for it,
  and keeps `/readyz` ready while those listed model packages are not yet
  installed (`POST /v1/voice/workers:reconcile` still waits for installed models
  and registered workers).
  At process start, downloaded packages `models.json` no longer lists are
  deleted, so a retired feature's model data leaves the machine.
- Roles log through the `JsonLogger` the host passes to `start*Service`
  (`createJsonLogger` from `@linger/service-kit/node`); the `document` role
  creates its own inside its worker thread, and the `agent` role keeps its own
  file-backed Agent log (`src/agent/observability/`), which the host drains
  on exit. Log events are `<area>.<what>` with snake_case fields; CLIs keep
  plain text. Shared guards and hashing (`isRecord`, `isNodeError`, `sleep`,
  `sha256Hex`) come from `@linger/service-kit`; do not redefine them.

## Document normalization

MIME document normalization prefers extractable HTML, then the recorded
plain-text alternative when HTML has no extractable body. Headers alone do
not make an empty message indexable.

## Structure

- `tests/<role>/` mirrors `src/<role>/`; host-level tests such as
  `tests/main.test.ts` and `tests/http-host.test.ts` stay flat under `tests/`.
- Role-specific rules live in `src/agent/AGENTS.md`, `src/llm-wiki/AGENTS.md`,
  and `src/document/AGENTS.md`. Memory's human-facing behavior and commands
  live in `src/memory/README.md`.
- Vitest projects: `roles` and `agent` run in parallel, `document` runs in
  parallel in the next sequence group (`groupOrder: 1`), and `agent-process`
  (`tests/agent/executor/agent-manager-process.test.ts`, the real process)
  runs alone last.
- `scripts/generate-feature-catalog.ts` generates
  `src/agent/agent-features/catalog.generated.ts`; `typecheck` verifies it.

## JSON document conversion

JSON imports validate and pretty-print the source while retaining each numeric
literal. The converter uses Node's source-aware JSON reviver and raw JSON values
so large identifiers, precise decimals and extreme exponents are not rounded or
replaced with `null`. JSON conversion uses the normalizer's queued worker so
per-value revival does not block the shared Node Services event loop, and it
obeys the worker's cancellation, memory and timeout limits. UTF-8 validation
is unchanged. Invalid JSON remains `DOCUMENT_SOURCE_INVALID`.

## Commands

- `pnpm --filter @linger/node-services check`: typecheck and lint
  concurrently, then test. `make check-node-services` runs the same gate.
- `make check-node-services-static`: run `typecheck` and `lint` concurrently.
- `make check-node-services-tests [PROJECTS="<project> ..."]`: run Vitest
  tests, optionally filtered to one or more Vitest projects (`roles`, `agent`,
  `agent-process`, `document`).
- `make check-node-services-postgres`: run the PostgreSQL integration tests
  serially (`--no-file-parallelism --maxWorkers=1`) against dedicated migrated
  databases; fails closed (exit 2) when `MEMORY_CHUNK_TEST_DATABASE_URL` or
  `MEMORY_SOURCE_TEST_DATABASE_URL` is unset or empty.
- In CI, `check (node-services)` runs in one job: static checks
  (`make check-node-services-static`), unit tests
  (`make check-node-services-tests`), and PostgreSQL integration tests
  (`make check-node-services-postgres`). The PostgreSQL integration tests
  also run when TeamHub migrations change.
- `pnpm --filter @linger/node-services exec vitest run <test-file>`: run
  one test.
- `pnpm dev:node-services` (root): start every role through
  `scripts/dev-supervisor.ts`, which waits for TeamHub, regenerates the Agent
  feature catalog, and restarts the process after a crash. In compiled native
  mode (`--compiled`), it spawns `dist/main.js --wait-teamhub` immediately on
  first launch (skipping the pre-spawn TeamHub wait) and waits for TeamHub
  before crash-restarts. It does not watch files, so a source change never
  restarts a running Wiki generation.
- `pnpm --filter @linger/node-services dev`: watch every role during
  focused work; `NODE_SERVICES_ROLES=agent` (or another role) narrows it.
- Memory CLIs: `pnpm --filter @linger/node-services memory:<command>`.

## Large text documents

CSV and TSV normalization accepts large row counts within the existing source
and Markdown byte limits. An output that exceeds its configured byte budget
fails with `DOCUMENT_MARKDOWN_TOO_LARGE`, independently of the number of rows.

## Imported table cells

CSV, TSV and XLSX values are table data. Both table converters use the shared
cell escaping function so backslashes and inline Markdown delimiters remain
visible text after document materialization. CR, LF and CRLF inside a
cell become spaces instead of introducing new Markdown rows.

## Image

- The `Dockerfile` builds one image that runs every role: port 4319 for the
  shared listener and 4321 for the Document Runtime. Its health check uses
  both ports' `/healthz`.
