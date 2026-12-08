# Local Computer

The Local Computer is the resident Daemon on a user's machine, its
`linger-computer` control CLI, the outbound Runner Gateway transport, and the
workspace grants. Both programs are Go binaries built from `local-daemon/`; the
release bundle also ships a pinned Node runtime for the `teamhub` CLI and the
managed Computer tools.

## Install

Install from the Computers page of the Linger Web app, or run the installer
the Web origin serves. On macOS and Linux:

```bash
curl -fsSL "http://localhost:3000/install/linger-computer.sh" | bash
linger-computer login
```

On Windows, in an ordinary (non-elevated) PowerShell:

```powershell
irm "http://localhost:3000/install/linger-computer.ps1" | iex
linger-computer login
```

`linger-computer login` authorizes the computer in the browser and starts the
Daemon. A server connection token from the Web app works too:
`linger-computer login --token-stdin`. Then use `linger-computer daemon status`,
`linger-computer runtime check <codex|claude|pi|antigravity>`, and `linger-computer doctor`;
`linger-computer --help` lists every command.

## Runtimes

The Daemon and the CLI share one Runtime environment and launcher path, so
`linger-computer runtime check` reports what the Daemon will run.
`AUTH_REQUIRED` means the Runtime runs but has no provider yet.
`linger-computer runtime login <codex|claude|antigravity>` opens a subscription
Runtime the way the Daemon starts it and works on every platform, for example:

```bash
linger-computer runtime login codex
```

On Windows this is the way to sign in, because a bare Runtime command may start
on a different Node and launcher. On macOS and Linux the Runtime's own sign-in
command (`codex login` or `claude auth login`) works too. Leaving the Runtime
prints the check again; a configured provider reads `READY`, and the Daemon
reports the same state on its next probe. Pi is managed by Linger exclusively
for Local Models and BYOK — configure a local model or BYOK provider in
**Settings › Models** instead of signing in to a standalone Pi CLI.

On Windows, an npm-installed Codex or Claude Code starts on the Node the bundle
ships in `<install>/runtime/bin`, so a machine Node below a Runtime's engine
requirement cannot fail its startup. `PATH` is unchanged, so the tools a Runtime
runs still resolve through the user's environment. Linger's bundled Pi starts
through its `cli.js` instead of its PowerShell launcher, which drops the empty
`--system-prompt` value the Daemon's probe sends.

### Antigravity

Install the [Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli)
on the Computer that will run the Agent. Linger requires `agy` 1.5.12 or later
and connects to it over ACP (`agy acp`). Open a terminal on that Computer
and check the Runtime:

```bash
linger-computer runtime check antigravity
```

- `READY` means the Computer can use Antigravity for an Agent.
- `AUTH_REQUIRED` means you can run `linger-computer runtime login antigravity`,
  sign in with Google, and exit the CLI to see the updated status.
- `NOT_INSTALLED` or `INCOMPATIBLE` means you need to install or upgrade `agy`.
- `ERROR` means the check failed. Follow the detail and next step in its output.

See [Background Memory and Wiki](../../docs/local-inference.md#background-memory-and-wiki)
for the Daemon version and provider used by background calls.

Conventions and boundaries are in [AGENTS.md](./AGENTS.md).
