# Voice

**Record a whole meeting with a live transcript, hand off tasks by voice, or
keep talking to an agent hands-free.**

![A meeting recorder with a live transcript, an Ask tab that answers from what was said and sends requests to Another Me, and the recording, transcript and follow-up draft landing in the Another Me chat](../assets/feature-voice.jpg)

## Turning voice on

Voice runs wherever the deployment can run it: TeamHub's
`TEAMHUB_VOICE_MEDIA` is `on` (the default), `LINGER_SECRET_SEED` is set, and
`ffmpeg` and `ffprobe` are on `PATH`. `TEAMHUB_VOICE_MEDIA=off`, a missing seed,
or missing ffmpeg keep voice off; TeamHub still starts and logs
`voice.media_unavailable` for the last two.

### Speech transcription

Dictation, Pocket notes and meeting recordings can use a speech model on a
connected Computer without a Soniox key. In **Settings → Voice**, go to
**Speech-to-text** and click **Manage…**. Find a local model, click **Download**
if needed, then select **Use** when offered. Downloading requires network
access. The Computer needs to stay connected to Linger while transcribing.

During local transcription, the voice worker sends audio segments to the
selected Computer for recognition. [Soniox](https://soniox.com) provides
speaker separation in cloud transcripts. Archive recovery uses the speech
provider saved when the recording started. For a local recording, recovery
uses the saved Computer and speech model when they are available. If that
local setup is unavailable, missing sections stay unrecovered, even with a
Soniox key configured.

To configure Soniox, open **Manage…** under **Speech-to-text** and add a key
under **Soniox Cloud**. Select **Use** if offered. Use the **Model** selector
under **Speech-to-text** to switch between installed local models and configured
**Soniox Cloud**.

Self-hosted deployments offer local speech by default. Set `LINGER_LOCAL_SPEECH=off` to
hide local speech options and offer cloud transcription when a Soniox key
is configured.

### Cloud keys and deployment

Grok Live voice mode requires an [xAI](https://x.ai) key. Set cloud keys in
`SONIOX_API_KEY` or `XAI_API_KEY`, or save them in the app. Saved keys take
effect without a restart and are shared by everyone on the server. On a
shared server, set the keys in the environment to prevent replacement from
the app.

- The Linger app always runs the LiveKit server and ffmpeg it bundles; save
  the keys in the app. Keys written by hand into `user.env` in the instance
  folder (`~/.simplexai/instances/desktop/`) act as environment keys: they win
  over the app, and changing or removing one means editing that file and
  reopening the app. A computer the app has no bundled voice tools for keeps
  voice off.
- Docker Compose from this checkout always runs LiveKit; save the keys in the
  app, or set them in `.env` and run `docker compose up --detach --wait` again.
- `pnpm dev` always starts a LiveKit server on this computer, with the ports
  and keys `.env` names. Install it first (`brew install livekit` on macOS,
  `curl -sSL https://get.livekit.io | bash` on Linux); recording also needs
  `ffmpeg` and `ffprobe` on `PATH`. Without `livekit-server` on `PATH`,
  `pnpm dev` says so and voice cannot connect.

A Native installation's LiveKit signalling listens on `127.0.0.1` only (one TCP
port for HTTP/WebSocket), with media on one UDP port (`127.0.0.1` only on macOS
and Linux; local interfaces alongside `127.0.0.1` with ICE-Lite on Windows,
where the network stack blocks cross-scope UDP between WebRTC's non-loopback
sockets and `127.0.0.1`, keeping external IP discovery and public STUN off).
Signalling and ICE credentials stay on the computer. Cloud voice features
send audio to the configured service. On Windows, binding non-loopback UDP
interfaces can trigger a first-run Windows Defender Firewall prompt, and
switching networks or coming online after an offline start requires
restarting LiveKit because its single-port UDP mux snapshots local interfaces
at startup.

Browsers allow the microphone only on `localhost` or HTTPS, so voice from
another computer needs an HTTPS proxy in front of port 3000.

## When a recording ends

As soon as a recording stops, Another Me posts the recording and its
transcript in its chat. A meeting summary follows under them a few seconds
later: a title and a few topics with short bullets, written from the transcript
by your Another Me's model. Once ready, that generated title also replaces the
default timestamp name for the meeting in Library › Meetings (and if quick notes
fail or are unavailable, the published full meeting summary's title is used as a
fallback once ready). Grok Live reads
the summaries of the recordings
among the chat's recent messages, so it can answer about a meeting that just
ended without opening its transcript. The full meeting notes (summary,
decisions, action items) take a few minutes more and appear in Library ›
Meetings; the card says so and links to them once they are written. If the
summary cannot be written, the recording and transcript stay as they are.
