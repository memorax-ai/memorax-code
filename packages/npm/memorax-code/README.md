# @memorax/memorax-code

MemoraX Code adds persistent coding memory to Codex, Claude Code,
CodeBuddy CLI, WorkBuddy, DeepSeek Harness, OpenCode, Trae, Cursor, Qoder, Antigravity, and Pi.

## Requirements

- Node.js 20 or newer (Node.js 24 LTS recommended) and npm.
- At least one of Codex, Claude Code, CodeBuddy CLI, WorkBuddy, DeepSeek Harness,
  OpenCode Desktop or CLI, Trae, Cursor, Qoder, Antigravity, or Pi.

## Memory-only account

To use explicit memory commands without installing client Hooks or starting
a service, run `memorax-code setup --lightweight` in a private terminal.
Enter the existing MemoraX username and API Key only at the prompts. After
one read-only check the CLI saves a separate private profile. Run
`memorax-cli --lightweight status --config-only --json` to check it locally.
Use the same leading flag for `search` and explicit `add`. Automatic writeback
is off. Full setup remains a separate operation.

## Install

```bash
npm install -g @memorax/memorax-code
```

The official endpoint is `https://platform.memoraxai.com`. Upgrades automatically
support saved configurations using the legacy official endpoint; rerunning
setup or replacing saved account settings is unnecessary. See the MemoraX
connection section in `docs/configuration.md`.

### Connect a MemoraX Account (Recommended)

[Create a MemoraX account](https://platform.memoraxai.com/) or use an existing
one, then run:

```bash
memorax-code setup --existing-account
```

For an agent without an interactive terminal, supply the key through stdin.
This example assumes the caller already provided `MEMORAX_SETUP_API_KEY`:

```bash
printf '%s\n' "$MEMORAX_SETUP_API_KEY" | memorax-code setup --existing-account --non-interactive
```

In Windows PowerShell, use
`$env:MEMORAX_SETUP_API_KEY | memorax-code.cmd setup --existing-account --non-interactive`.
This command replaces the saved key, detects the local username and language,
and checks the saved key without printing it. `API Key match: true` reports a
local match, not cloud authentication. Input requirements and reuse behavior
are described in `docs/configuration.md`.

> Using MemoraX Code across devices? Find the MemoraX username and API key
> needed by setup in the MemoraX Code configuration file on a configured device
> (normally `~/.memorax-code/config.toml`), then enter them locally during setup
> on another device. This file contains your API key—keep it private and never
> paste it into chats or public issues.

### Or Try Without an Account (90-Day Guest Mode)

To start immediately and connect an account later, run:

```bash
memorax-code setup
```

To activate your guest account, first run this command directly in your local
terminal:

```bash
memorax-code account --show-mark-id
```

After obtaining the Mark ID, create your MemoraX account. The platform does
not currently support attaching a Mark ID to an account that has already been
registered.

Both account and guest setup automatically detect supported coding agents.
While the managed Backend is running, an agent you install later is enabled
within about 15 minutes; `docs/configuration.md` explains how to exclude one.
Default setup reuses a complete saved configuration; use
`memorax-code setup --reconfigure` to replace it.

On Windows, setup also verifies npm's global command directory and
adds it to the current setup process and the Windows user `PATH` when needed.
If the current shell cannot find `memorax-code`, bootstrap setup with:

```powershell
$NpmGlobalBin = (npm prefix -g).Trim()
$env:Path = "$NpmGlobalBin;$env:Path"
& (Join-Path $NpmGlobalBin "memorax-code.cmd") setup
```

After the first installation, restart or refresh the detected coding agents
before opening a new session. In Codex, enable **MemoraX Code Codex Adapter**
from Plugins or `/plugins` if it is not already enabled.
For Trae, open Settings and enable **Global Hooks** once before starting a new
Trae session; setup installs the managed Hooks and Skill but cannot switch that
Trae setting reliably.

Antigravity installs a native `memorax-code` plugin bundle (manifest, logo,
named Hook bundle, shared Skill, and native Repo Memory subagent) under
`~/.gemini/config/plugins/memorax-code/`. Set `ANTIGRAVITY_CONFIG_DIR` for a
custom root. Restart the app, IDE, or `agy`, send a prompt in a new conversation,
and run `memorax-code-antigravity status --json` to check activation.
See the Antigravity section in `docs/configuration.md`.

For Pi (`@earendil-works/pi-coding-agent` 1.8.0, Node.js 22.19.0+),
register the global package directory with Pi. Use the same npm prefix as
`memorax-code`. Install the global package only if missing. Direct npm installation
through Pi is unsupported. A second copy can replace the running Backend and
removing it can disrupt other clients such as Cursor. Set `PI_CODING_AGENT_DIR`
first if needed.

```bash
pi install "$(npm root -g)/@memorax/memorax-code"
```

Restart Pi or run `/reload`. Check `/memorax-work-status` and invoke
`/skill:memorax-code`. To unregister this local path, run
`pi remove "$(npm root -g)/@memorax/memorax-code"` with the same prefix
and reload. Leave the global package installed.

Directory registration provides the shared Skill and a status command without
starting a Backend or enabling automatic writeback. For manual use with an
existing account, run `memorax-code setup --lightweight` once if needed.
Use `memorax-cli --lightweight status`, `memorax-cli --lightweight search`
and `memorax-cli --lightweight add`. When both accounts exist, package-only
Pi uses lightweight by default. For a regular account alone or by explicit
choice, omit `--lightweight`.

For the optional managed integration, check `memorax-code status` first.
**`start --clients` replaces the active client list.** Omitted clients are disabled.
If Cursor is already enabled, run `memorax-code start --clients cursor,pi`.
Include every other client you want to keep in the comma-separated list.
Use `memorax-code start --clients pi` only for Pi alone. Reload Pi and check
`memorax-code-pi doctor --json`.

Qoder installs user Hooks in `~/.qoder/settings.json` and the canonical Skill
in `~/.qoder/skills/memorax-code/`; use `QODER_CONFIG_DIR` for a custom root.
Restart Qoder and start a new task. The tested target is Desktop 0.4.3 with
runtime 1.1.64. Search/manual Add use the shared CLI; automatic Add uses the
exact completed native transcript turn. Repo Memory builds and maintenance use
the managed native background subagent with Qoder's normal tool permissions;
no separate Qoder CLI installation or login is required. See the Qoder section
in `docs/configuration.md`.

Cursor installs native user Hooks and the shared Skill under `~/.cursor`,
independently of Claude Code; `CURSOR_HOME` overrides that root. Restart or
refresh Cursor and open a new conversation. Use the Skill for CLI Search and
manual Add. Automatic Add uses verified completed turns from Cursor's native
SQLite database. Automatic prompt retrieval is not enabled for Cursor. See the
Cursor section in
`docs/configuration.md` for writeback conditions.

## Verify

```bash
memorax-code --version
memorax-code status
memorax-cli status
```

In Windows PowerShell, use `memorax-cli.cmd status`.

For configuration or troubleshooting, see the documentation shipped with the
package:

- `docs/configuration.md`
- `docs/troubleshooting.md`

## License

MIT
