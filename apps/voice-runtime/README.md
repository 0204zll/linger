# Voice Runtime

Voice Runtime is a TypeScript worker package: it subscribes to LiveKit microphone tracks, runs the streaming ASR adapter and reports normalized recognition observations through the generated TeamHub client.

The LiveKit SDK code is mostly Apache-2.0.
The models inside `@livekit/local-inference` are also bound by a proprietary model license:
they may be used only with LiveKit Agents,
and neither the models nor their output may be used to develop other models.
The image keeps the notices and full license texts in `/app/NOTICE` and `/app/third_party/licenses/`.
The components and their sources are listed in the root [NOTICE](../../NOTICE).

Commands, conventions and boundaries are in [AGENTS.md](./AGENTS.md).

## Running and configuration

- Native installations and local development with loopback LiveKit keep one ready job process per enabled ASR, recorder and Live worker while idle. Each worker waits for its last job to exit before warming a replacement. An overlapping session starts its own job immediately on demand, so a quick restart can take longer while the previous recording finishes. Server deployments keep one spare even during a session. The Bridge has no job pool.
- `node dist/main.js start` starts the ASR worker; `start --recorder` starts the recording worker from the same image. Set the log level with the LiveKit CLI's `--log-level`; `start` defaults to `info`.
- Required environment variables: `TEAMHUB_BASE_URL`, `LINGER_SECRET_SEED`. `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` are optional and have defaults. The transcription workers need `SONIOX_API_KEY`, and ASR uses Soniox only; cloud Live needs the selected provider's key and uses that provider's captions. Recording transcripts always separate speakers; dictation does not. `HTTPS_PROXY` (or `https_proxy`) is an HTTP CONNECT proxy for the Soniox, xAI and OpenAI websockets, with the key sent on the connection; `NO_PROXY` exempts hosts (a bare `example.com` also covers its subdomains, as in Go and curl), and loopback is always direct. A `socks5://` proxy is not supported and is ignored. Node verifies TLS against its bundled CA list and `NODE_EXTRA_CA_CERTS`, not the macOS Keychain or the Windows certificate store, so an `https://` proxy whose certificate comes from a corporate CA installed only in the system fails with `network_tls`. LiveKit and TeamHub connections never use the proxy.
- The health port is `VOICE_WORKER_PORT` (`4324` when unset; node-services gives each worker a free port): in the image (`NODE_ENV=production`) it listens on every interface, and when run directly on a machine only on loopback. Each worker takes at most 16 sessions. The LiveKit address and key pair come from `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`; unset, they default to the local deployment in `apps/teamhub/deployments/voice` (`ws://127.0.0.1:17880`, `devkey` and its development secret), the same as TeamHub's defaults. In Compose, `LIVEKIT_URL` is `ws://livekit:7880`. The Soniox model and language hints are code constants.

## Live playback diagnostics

- Compare the same session's `Voice cascaded live TTS clause metrics` and `Voice cascaded live TTS clause capped` entries. `firstVoicedMs` measures time to speech. `maxChunkGapMs` records the largest gap between synthesis chunks, including quiet chunks.
- A playback underrun separates time before the next frame arrived (`arrivalLateMs`) from time spent waiting in the worker (`queuedWaitMs`). Compare these with client audio counters before attributing a gap to the network.
- For MOSS, a long pause inside a sentence can precede more words. After a completed clause, a continuation with speech on both sides of a clause separator gets the same six-second generated silence limit as a multi-sentence request. This follows the voice context across tool calls. After a reset, one completed clause establishes continuity again, while the turn still records the earlier failure. The player still limits audible silence to 500 ms and the stream idle timeout to four seconds. Single-sentence openings and retries keep the tighter tail guard. Numeric separators and trailing punctuation do not grant extra time.
- In Cascaded Live, MOSS counts up to 100 ms of quiet onset against the punctuation pause, retaining soft leading sounds. It never removes an already played tail to force a shorter pause. When another clause is queued and filling the initial 200 ms track prebuffer plus 100 ms of padding takes over 400 ms, the player can wait for up to 1.5 times the measured startup duration (at most one extra second) or until one extra second of audio arrives, whichever comes first. After supply falls behind playback by a frame or more, the same player can buffer more audio before the next reply. This trades a bounded startup delay for fewer repeated gaps. It cannot repair the first stall or sustained synthesis slower than playback.
- MOSS can retry an unheard clause once. If speech was cut short, `incompleteAudio` marks the turn. Playout drains queued frames and the final caption keeps completed clauses. Recording and dictation use separate paths.
- MOSS can split earlier at a prose comma or semicolon when a phrase has switched writing systems twice and the next word switches again. It waits for the next character at an ellipsis so a second mark stays with the same phrase. MOSS speed is applied once before playback buffering, so the release deadline cannot change the speaking rate.
- During an interruption, Live estimates progress from audio sent to the track minus its queued duration. MOSS history keeps only clauses that end at or before that position. If playout stops inside the first clause, the next turn records an interruption with no confirmed words, even after a model session reset. Provisional captions, model completion and sender-side timing do not verify the words heard on the client.

## Local MOSS playback regression

Run `pnpm --filter @linger/voice-runtime acceptance:moss-tts [voice] [case]` with an isolated localmodels TTS sidecar and the downloaded MOSS-TTS-Nano-100M weights. The default voice is Xiaoyu. Omit the case to run all four, or select `xiangsi` (short unspaced verse), `wind` (language switch with a repeated refrain), `ozymandias` (long clauses in English verse) or `story` (continuous prose). For example, `pnpm --filter @linger/voice-runtime acceptance:moss-tts Ava wind` runs a single case. Use the same sidecar settings, CPU thread count and warm-up state when comparing timings.

Use `pnpm --filter @linger/voice-runtime acceptance:moss-tts Ava stress` for all 14 additional cases, or select one of `hey`, `short`, `quote`, `location`, `time`, `switch`, `brief`, `prose`, `long`, `letters`, `question`, `english`, `agenda`, `recap`. They cover brief replies, punctuation, an unbroken sentence, code switching, numbers, acronyms and long enumerations. A transcription mismatch on numbers, names or acronyms needs listening review. The player must complete every planned clause, even when the last caption has already appeared.

Set these variables in the calling process. Use absolute paths. The runner never downloads weights.

| Variable             | Value                                                                      |
| -------------------- | -------------------------------------------------------------------------- |
| `MOSS_TTS_URL`       | The sidecar's HTTP loopback base URL, with a numeric address               |
| `MOSS_TTS_TOKEN`     | The bearer token read from the sidecar's key file                          |
| `MOSS_EVAL_PYTHON`   | Python interpreter with NumPy and sherpa-onnx installed, default `python3` |
| `MOSS_ASR_DIR`       | Local SenseVoice directory with `model.int8.onnx` and `tokens.txt`         |
| `MOSS_SPEAKER_MODEL` | Path to the local CAMPPlus speaker embedding ONNX model                    |

The runner feeds one code point at a time into the Live chunker, then queues all clauses to verify that MOSS preserves the original boundaries. Only the relay HTTP hop is replaced. The production streamer, tempo, silence handling, retry logic and player deliver the audio. The sidecar controls the inference device. No chat, database or LiveKit session is required.

Each run writes 24 kHz WAVs, clause offsets in samples and `report.json` to a fresh private directory under `.linger-runtime/moss-tts/`. Full reference and recognized text stay there. Replay scoring without inference by passing that directory to `apps/voice-runtime/acceptance/moss-tts/score.py` with the configured Python interpreter. Run the scoring unit tests with `python3 -B -m unittest discover -s apps/voice-runtime/acceptance/moss-tts` from the repository root.

- The scorer transcribes the delivered PCM at caption boundaries, including partial clauses. It aligns the combined transcript to the original fixture, independent of the player's completed text. Character error rate uses edit distance after NFKC normalization, case folding and removal of non-alphanumeric characters. The longest loss and insertion estimate the excess characters in a contiguous unmatched span. A suspected repeat must match another recognized passage and contain at least six inserted characters, or four if all are wide or fullwidth.
- Exit status is nonzero on incomplete playback, an estimated supply gap of at least one 20 ms frame, a loss or insertion of at least six characters (four for an entirely wide or fullwidth loss), a suspected repeat, character error rate above 15%, or a speaker review flag. Segments shorter than 0.5 seconds or without a usable speaker embedding keep a null score. Compare the next measurable segment to the last measurable one. Review cosine similarity below 0.55 or a decrease of at least 0.20 from the prior pair. Multiple segments without a single measurable pair also need review. These are provisional triage thresholds. Recognition errors, language switches and prosody can cause alerts. Listen to the WAV before attributing them to the synthesizer.
- `firstMs` measures the first released frame. `maxGapMs` estimates starvation for a consumer starting immediately at that frame. `rtf` divides elapsed synthesis and playback preparation time by delivered audio duration. It excludes offline scoring and physical device latency. Check completeness before comparing speed.

## Cloud Live

In Settings → Voice → Cloud, save an xAI key for Grok (`grok-voice-3.0`, Carina) or an OpenAI project key for GPT-Live (`gpt-live-1.1`, Marin). Server overrides are `XAI_API_KEY` and `OPENAI_LIVE_API_KEY`. The OpenAI key needs access to read the model, start Live sessions and use the Responses backend. Saving checks model visibility. Calls use the project's API credits, including delegated work and web search.

When both keys are available, select a provider row to set the preference for this device and tenant. Grok remains the default. An explicit engine selection never falls back to another cloud provider. Local speech stays local. Unknown explicit engines are rejected.

Apply TeamHub migration `00926_openai_live_key.sql` first, upgrade Node Services and Voice Runtime together, then upgrade TeamHub and Web. Confirm the OpenAI worker registers before enabling GPT-Live calls. Only `--openai-live` registers the LiveKit target `linger-openai-live-runtime`. If that worker is missing during an upgrade, the dispatch waits for reconciliation and cannot be served by a legacy Grok worker. Both providers use the same Live agent code. Each worker receives only the keys its engines require.

The OpenAI adapter opens the socket while fetching room context. Its voice handles short conversation directly and delegates tool work to `gpt-5.6-luna`. Both engines receive the same enabled TeamHub, application and device tools, including confirmation requirements. GPT-Live applies speed changes through voice instructions, so the requested multiplier is approximate.

GPT-Live uses transcript timestamps to keep trailing words together when the user interrupts a reply. Short fragments are grouped for display for up to 360 ms. Partial and final captions share the same chat row. When the email canvas tool is available, a spoken draft request opens an editable canvas. The model delegates tool requests, including prerequisite lookups for a draft and ending the call. When a tool requires confirmation, the voice receives a reminder to delegate the caller's response. Only the caller can authorize the unchanged action. The client exits voice mode after the goodbye plays. A voice-only answer finishes after playback without creating another backend request.

Only a new user utterance grants human tool access. Completing the reply revokes it, and idle context notes cannot restore it. A task report waits for provider acknowledgement or output, even when it reuses a delegation from an earlier turn. A silent task report ends after three seconds of quiet once the backend finishes, allowing the worker to retry. Playback estimates jitter from successive packet arrivals and decays the initial network delay sample.

When the user interrupts, the first new GPT-Live transcript fragment clears old playback even if the local pause has already ended. This leaves the new turn running. An opening caption buffered while the caller was speaking survives quiet packets until the next caption or speech arrives.

GPT-Live matches explicit backend requests by client event ID when available. A newly announced stream without an ID can belong to an interrupted request. In that case the adapter waits up to 350 ms after completion for a separate acknowledgement before dispatching tools. If ownership remains uncertain, it rejects the calls and lets the next request proceed. If an anonymous response matches multiple outstanding commands, the worker reconnects to avoid assigning it to the wrong turn. Superseded turns cannot authorize tools or resume a reply with late results.

For an opt-in billed check, use the fixture context and [audio scenarios](./acceptance/AGENTS.md) with `LIVE_AUDIO_ENGINE=openai` and `LIVE_AUDIO_ONLY=continuity,playback,bargeIn,idleResult,emailDraft,goodbye,shortGoodbye`. The continuity scenario measures time from the last audible microphone sample to first audible playback, checks Mandarin recall, then looks up a meeting time in a simulated room. LiveKit playback and tool results are simulated. Keep credentials out of fixtures and timelines.
