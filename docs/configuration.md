# Configuration

MemoraX Code reads persistent configuration from:

```text
$MEMORAX_CODE_HOME/config.toml
```

`MEMORAX_CODE_HOME` defaults to `~/.memorax-code`. There is no separate
configuration-path setting. Treat the whole file as private: it can contain a
MemoraX or Jev API key and must not be committed or pasted into public issues.

## Precedence and reload behavior

Where a setting supports every layer, precedence is:

```text
explicit command/context value > environment variable > config.toml > code fallback
```

Use `config.toml` for durable choices and environment variables for temporary
overrides. Both account-free and existing-account setup write the effective API
key to this private file so the connection can be reused. After editing the
file, run:

```sh
memorax-code start
memorax-code status
memorax-cli status
```

This reconciles client integrations and starts the managed Backend if needed.
Memory operations reread `config.toml`, but environment variables belong to the
process that inherited them: `start` keeps an already-running Backend. After
changing its environment, run `memorax-code restart` from the shell with the
intended overrides. Restart or refresh coding clients when their loaded
integration or inherited environment changes.

TOML booleans are `true` or `false`. Memory and trace environment booleans
normally accept `true/false`, `1/0`, `yes/no`, and `on/off`. The global write
switch `MEMORAX_CODE_MEMORAX_WRITEBACK_ENABLED` is an exception: only the exact
lowercase string `false` disables writes; `0`, `no`, and `off` do not. Use the
documented values for other runtime switches. Unknown fields are ignored and
are not a compatibility contract.

## New configuration

Foreground setup creates `config.toml` after checking the installed clients
and determining their selection. If you run `memorax-code start` first, it
seeds a missing file with Codex, Claude Code, DSH and OpenCode enabled.
Both paths enable automatic writeback and coding-session collection, use Chinese (`zh`) for new memories,
set the skill reminder to five turns and the repository-update interval to
72 hours, and enable content-bearing local traces for every supported client.
They also include the disabled [Jev configuration](#jev-provider-configuration).
The tables below list all fallbacks, including tuning fields omitted from the
generated file.

On POSIX systems MemoraX Code creates `$MEMORAX_CODE_HOME` with mode `0700`
and a new `config.toml` with mode `0600`. Windows relies on the current user's
filesystem ACLs.

State and managed client configuration directories must support same-directory
hard links, as APFS, NTFS, and ext4 do. Shared JSON state locks use them to
publish complete owner records atomically. Filesystems without this capability,
including FAT and exFAT, cannot host these locked records; lock acquisition
fails rather than performing an unlocked update.

## Client selection

If `[clients]` is absent, lifecycle commands select Codex, Claude Code, DSH,
and OpenCode; CodeBuddy/WorkBuddy, Trae, Cursor, Qoder, and Antigravity are opt-in unless detected during
foreground setup. If the table is present, `codex`, `claude`, `dsh`,
`opencode`, `codebuddy`, `workbuddy`, `trae`, `cursor`, `qoder`, and `antigravity` are boolean fields. Direct lifecycle
commands treat omitted `codex`, `claude`, `opencode`, `codebuddy`, `workbuddy`, `trae`, `cursor`, `qoder`, or `antigravity`
values as disabled. Setup and update reconciliation retain an omitted field as
an undecided choice, so a client installed or supported after the configuration
was written can still be enabled. An omitted `dsh` value remains enabled so configurations written
before DSH support can discover an existing local Harness. Set `dsh = false`
explicitly to disable that integration. The command-line override accepts a
comma-separated subset:

```text
--clients codex|claude|dsh|opencode|codebuddy|workbuddy|trae|cursor|qoder|antigravity|<comma-separated subset>|all|none
```

The first `memorax-code setup` records `true` for each client available at that
time and leaves the others undecided. OpenCode is available when its explicit, XDG, or
default configuration directory exists, or when `opencode` is on `PATH`.
DSH is available when at least one valid Profile exists under
`$DSH_HOME/profiles`; `DSH_HOME` defaults to `~/.dsh`. An explicit
`[clients].dsh = false` is preserved. Trae is available when its data home or
application is detected. `TRAE_CN_HOME`, then `TRAE_HOME`, overrides its
default `~/.trae-cn` data home.
Cursor is available when its application or a supported installation path is
detected, or when `CURSOR_HOME` explicitly selects its configuration root.
Qoder is available when `QODER_CONFIG_DIR`, `QODER_CLI_HOME`, or
`QODER_CONFIG_DIR_NAME` selects its configuration root, the
default `~/.qoder` directory exists, or its macOS application is detected.
Antigravity is available when its configuration root is explicitly selected,
its default configuration or runtime data directory exists, or a supported app
or `agy` installation is found.

On later setup runs, explicit `true` and `false` client choices are preserved.
This also applies to partial `[clients]` tables that omit `codex` or `claude`.
A detected client whose field is absent is offered for activation with a
default of yes; declining records `false`. An absent client that is not
detected remains absent, while a selected client that is temporarily
unavailable remains selected. Direct npm installation does not detect clients
or modify `[clients]`.
Non-interactive existing-account setup and automatic update reconciliation
preserve explicit choices and silently enable a detected client whose field is
absent. This lets configurations written before an adapter was supported
adopt it when its runtime is already
installed, without overriding an explicit `false`.

Earlier releases wrote `false` for every client that first setup did not find,
which cannot be told apart from an opt-out. For an installation whose earlier
setup completed, the first setup after upgrading, including one started by a
background update, removes that `false` once for clients that are still not
detected, then records the migration in
`$MEMORAX_CODE_HOME/runtime/setup/client-selection-migration.json`. A `false`
for a client that is detected, or found but unable to run, is kept, as is every
`false` in a configuration that has no completed setup; delete the field or set
it to `true` and rerun setup to enable that client.

### Clients installed after setup

While the managed Backend is running, the updater looks for newly installed
clients at most every 15 minutes, using the availability rules above. These
passes do not query npm. A client that is available and has no recorded choice
is enabled by non-interactive reconciliation, one client at a time. Each
activation restarts the Backend once, and `true` is recorded only after
verification. A failed attempt leaves the field absent, does not affect other
clients or update checks, and is retried after eight hours. The retry deadline
is stored in a private record:

```text
$MEMORAX_CODE_HOME/runtime/install/client-activation.json
```

Set `[clients].<client> = false` to keep a client disabled; discovery never
overrides an explicit choice. Discovery runs only after setup has completed and
while the Backend is running, and `MEMORAX_CODE_AUTO_UPDATE=false` turns it off.
It uses the environment the Backend started with. Run `memorax-code setup` from
a terminal to activate a client immediately, or when the client is only on a
newer shell `PATH`. Partial uninstall does not record an opt-out, so set the
field to `false` to keep an uninstalled integration from returning.

A session that was already open needs a restart to load the new integration.
Trae also still needs its one-time Global Hooks setting.

Client selection controls managed client-integration lifecycle only. It does
not change any coding agent's provider settings.
`--clients none` runs the Backend without managing a client integration.

## Existing-account setup without a terminal

`memorax-code setup --existing-account --non-interactive` is the public
non-interactive account setup entrypoint. It reads one raw API key from stdin
until EOF, with a 16 KiB input limit; surrounding whitespace is trimmed.
The value must be non-empty and contain no embedded line breaks or NUL bytes.
The key comes from stdin, not a command-line argument or environment fallback.
A conflicting `MEMORAX_CODE_MEMORAX_API_KEY` override is rejected. The caller
must close stdin; do not send JSON or the interactive setup answers. The flag
is valid only with `--existing-account`, not guest setup or update reconciliation.

The command replaces the saved connection key and uses the detected
operating-system username and system language defaults (`zh` or `en`). If a
safe username cannot be detected, it fails and directs the user to interactive
setup. To reuse an already complete connection, the caller should retain it
instead of invoking this explicit replacement command. Existing explicit
client choices, including `false`, are preserved, apart from the one-time
[client selection](#client-selection) cleanup for older configurations; newly
detected clients with no recorded choice are enabled.

The command uses the same private configuration writes, Hook activation,
Backend reconciliation, and setup-completion authority as interactive setup.
Before recording completion, it checks that the saved key matches stdin and
that local configuration and selected integrations are ready. A successful
run prints `API Key match: true` without printing the key. This is a local
persistence check; only a real MemoraX operation verifies remote authentication.

For shell examples, see the package README.
On Windows PowerShell, use `memorax-code.cmd` without changing execution policy.
The caller owns secure input handling: MemoraX Code does not put the stdin key
in its command-line arguments or output, but cannot prevent a shell or coding
agent from retaining the command or conversation that supplied it.

## Setup, automatic update, and package-transition state

npm installation and foreground setup are separate operations.
`npm install -g @memorax/memorax-code` installs or replaces package files
without reading terminal input. `memorax-code setup` owns client detection,
connection setup, configuration writes, client integration activation or
review, and final readiness checks. Trae setup installs the managed Hook
entries but cannot turn on Trae's application-level Global Hooks setting; the
user must enable that setting once in Trae Settings.

Default setup reuses a complete effective connection. Otherwise it detects the
logged-in operating-system username and maps the system language to `zh` or
`en`, asking only when a value cannot be detected safely. It then creates or
restores an account-free credential and writes its API key to `config.toml`.
`memorax-code setup --existing-account` bypasses automatic reuse and accepts
an existing connection's username and API key. `--reconfigure` bypasses reuse
and follows the account-free path again.

The explicit `--existing-account --non-interactive` mode also works without a
terminal; see [its input and configuration rules](#existing-account-setup-without-a-terminal).

Successful setup writes a private versioned record at:

```text
$MEMORAX_CODE_HOME/runtime/setup/setup-completion.json
```

The record controls no-argument CLI routing and eligibility for background
update reconciliation. When it is valid, the command shows status. When it is
absent and an interactive terminal is available,
`memorax-code` validates and reuses a complete effective configuration, then
runs setup and reconciliation once to write the record. If the configuration
is incomplete or no interactive terminal is available, it points to
`memorax-code setup`. Invalid and unsupported records fail closed. A complete
product uninstall removes this marker while retaining `config.toml`; stop and
partial client uninstall preserve it.

After setup completion, the managed Backend schedules detached update checks
while it remains running. It reads the next deadline from the private update
record, so an active Backend continues checking even when the user stays in one
client session. Stable installations follow npm `latest`; prerelease
installations follow `preview`. A successful result is reused for eight hours,
while a failed check, install, or reconciliation retries after 15 minutes. Local
scheduling checks run at intervals of at most 15 minutes to detect pending package
transitions and [newly installed clients](#clients-installed-after-setup) without
waiting for the eight-hour window. These local checks do not
themselves query npm; when no transition is pending, registry checks follow the
persisted deadline. A Backend started during package restoration defers its
initial check so a normal installation can consume its transition first. Pending
transitions produce recovery guidance rather than an unowned automatic restart. Set
`MEMORAX_CODE_AUTO_UPDATE=false` before starting or restarting the managed
Backend to disable the scheduler. Client startup Hooks only recover an
unavailable Backend and do not schedule updates.

For a manual update using a custom state root, pass its absolute path:

```sh
memorax-code update --home /absolute/path/to/memorax-code-home
```

Manual update resolves `--home` or `MEMORAX_CODE_HOME` relative to the caller's
working directory before npm changes directories, and uses that same absolute
root for package replacement and subsequent setup.

A manual interactive update may offer newly available clients. Without
completed setup, or when a manual update is non-interactive, package
replacement can finish while the command directs you to run
`memorax-code setup` explicitly.

The automatic updater installs an exact published version and runs an internal
non-interactive setup mode. That mode preserves explicit `[clients]` choices,
connection data, and memory preferences. Undecided clients are enabled
separately, as described in [Clients installed after setup](#clients-installed-after-setup).
For Codex, only new or changed Hooks
returned by the incremental check are trusted silently, and the exact Hook
selection is validated again before and after the config write. A changed
marketplace identity or unverifiable Hook set prevents reconciliation from
completing. The standalone `memorax-code codex-plugin trust-hooks` command
still performs explicit review.

Manual setup and update do not block installation on Codex Hook trust. When
Codex Hook activation or that incremental trust does not complete, they finish
the remaining steps, write the completion record, and exit with status 0. The
summary then reports `Backend and selected adapters: Enabled (degraded)` and
`Codex Hooks: Not authorized`; review and authorize the current Hooks with
`memorax-code codex-plugin trust-hooks`.

The installed version and next check deadline are stored in another private
record:

```text
$MEMORAX_CODE_HOME/runtime/install/automatic-update.json
```

Package replacement for a running managed Backend or retained DSH state uses
a separate private record:

```text
$MEMORAX_CODE_HOME/runtime/install/package-transition.json
```

Preinstall records and retires the running installation. Postinstall restores
and verifies it before consuming the record. Retained DSH state also triggers
this sequence, even without a live Backend PID and even when that state is
disabled; restoration invokes `start` with the retained client selection.
Fresh or stopped installations without retained DSH state remain stopped.
Direct npm installation does not run foreground setup. Do not edit these
runtime records by hand.

Postinstall retries a recoverable start or status failure once. A failed start
is retried only after its transient process tree is confirmed stopped; a failed
status check does not repeat a successful start. Each retirement or restoration
command shares its absolute deadline across lifecycle locks, Backend waits,
and native DSH commands. The deadline is not inherited by the long-running Backend or
native DSH process.

Manual and automatic update commands share an installation lock. After their
own npm child exits unsuccessfully, they can recover their matching `retiring`
or `retired` transition only when the installed package supports recovery and
every started retirement or restoration call has a validated termination
result. A prior successful stop does not authorize recovery after an
unconfirmed start. These control results are separate from diagnostics. Missing
or invalid results leave the transition in place for explicit recovery.
Service recovery does not turn a failed package update into success. Recovery
starts a new Backend instance using the package actually left on disk after npm
exits, including after rollback.

On Windows, a clean package-replacement `stop --clients none` can provide the
required confirmation when the Backend stop succeeds and the only adapter
report is skipped, unmanaged DSH (`reason: "not_managed"`). This stop executes
no external client-native commands. If installation then fails before any
restoration starts, the surviving updater can restore service, provided its
control evidence is valid, the installed package supports recovery, permission
has not been revoked, and restoration succeeds.

This exception does not confirm `start` or managed DSH commands that exit on
their own. It does not recover a dead updater, power loss, forced termination,
or a historical pending transition. Existing confirmation from successful
outer `taskkill /T /F` cancellation remains valid; an unconfirmed restoration
still prevents another automatic start even after a confirmed stop.

Automatic restoration requires permission for that exact transition, stored in
`runtime/install/package-recovery.json`. Ordinary stop, restart and uninstall
revoke it under the lifecycle lock. An update observes that revision before
retirement, so its retirement and restoration respect an intervening user stop.
When completing an interrupted retirement, it accepts only that observed
revision or permission already granted to the same transition. Only a successful
Backend-locked stop grants permission; the npm wrapper cannot grant it.
An older installed package without the recovery protocol is not automatically
started by the new updater after a rollback.

Manual and automatic update commands reject a pre-existing transition before
invoking npm, including when there is no Backend PID. Ordinary npm preinstall
also rejects a pending transition, and unattended postinstall accepts only
`retired`, never `retiring`. Record age and an unused update lock do not prove
that an earlier installation exited. Update failures and recovery outcomes use
the shared [default diagnostic storage](#default-searchadd-diagnostics), without
requiring Debug. Recovery summaries link the original diagnostic IDs; these
records are never lifecycle authority.

After confirming that the original installation and native DSH commands have
exited, `memorax-code update --recover [--home DIR]` accepts a valid `retiring`
or `retired` record. Under the transition lock, it completes retirement when
needed, checks that Backend PID authority is gone, publishes `retired`, then
starts and verifies the installed package before consuming the record.
Automatic recovery has a 15-minute freshness limit; explicit recovery also
accepts older records. Both reject malformed, unsupported, or future-dated
records. If publishing `retired` succeeds but crash durability cannot be
confirmed, recovery stops and retains the visible `retired` record rather than
rewriting it as `retiring`.

For an installed version at or below 0.1.25 that cannot recover `retiring`, the
new package provides the explicit, one-installation override
`MEMORAX_CODE_RECOVER_RETIRING=1`. It accepts only a valid, non-future `retiring`
record and preserves its transition identity. It rejects `absent` or `retired`
state instead of proceeding with an ordinary installation. Automatic updates
do not enable this override. See
[package-transition recovery](troubleshooting.md#npm-package-transition-fails)
for prerequisites and commands. Recovery leaves setup completion to
`memorax-code setup`.

## DeepSeek Harness integration paths

DSH Profiles are discovered under:

```text
$DSH_HOME/profiles/<profile-name>/
```

`DSH_HOME` defaults to `~/.dsh`. The managed ownership record lives at
`$MEMORAX_CODE_HOME/adapters/dsh/state.json`. Runtime packages are materialized
under `$MEMORAX_CODE_HOME/adapters/dsh/runtime/generations/` and installed into
Profiles through DSH's native plugin command. The globally installed npm
package remains immutable; do not copy or edit the generated state or runtime
directories by hand. When at least one valid Profile exists but none provides
a loadable `@deepseek-ai/dsh-headless` bundle, MemoraX Code asks the same native
plugin command to initialize the standard `headless` Profile when that name is
available. Stop and uninstall remove the MemoraX Code adapter from this Profile
but preserve the Profile and its native data.

For npm-installed DSH, built-in bundle checks resolve from the selected DSH
installation first, then the Profile module tree for legacy installations.
A first session is not required to create `profiles/node_modules` before setup.

The reserved `desktop` Profile is managed through the installed Desktop
application's own launcher, even when an npm CLI is also available. Open the
Desktop application once to initialize that Profile, then fully quit it before
plugin installation or removal. Desktop supplies its own package manager.
An installation containing only Desktop can also supply the native launcher
for the managed `headless` worker Profile.

Set `MEMORAX_CODE_DSH_COMMAND` for the ordinary CLI and, when Desktop discovery
needs an explicit path, set `MEMORAX_CODE_DSH_DESKTOP_COMMAND` to its bundled
launcher. The lifecycle equivalents are `--dsh-command` and
`--dsh-desktop-command`. Use the actual Desktop launcher, not an npm CLI or
`npx`. The Desktop command and version are recorded separately from the CLI;
changes require lifecycle reconciliation. Do not edit those private records.

Status reports the installed CLI and Desktop versions alongside integration
readiness. An unavailable or malformed `dsh --version` result fails Profile
reconciliation when a Profile exists. Run `memorax-code start --clients dsh`
after changing `DSH_HOME`, DSH, or its Profiles.

Automatic memory handling supports native Session formats 0, 3, and 4. Unknown
formats fail closed. If a Session records a native working-directory change,
automatic memory handling stops for that Session, including after resume; start a
new Session in the intended workspace. The immutable Session header cannot
rebind an existing memory scope to its new effective directory.

## OpenCode integration paths

The managed OpenCode plugin loader and shared skill use OpenCode's automatic
discovery directories:

```text
~/.config/opencode/plugins/memorax-code.js
~/.config/opencode/skills/memorax-code/
```

Set `OPENCODE_CONFIG_DIR` to override the complete OpenCode configuration root.
Otherwise, `XDG_CONFIG_HOME` replaces `~/.config` when set. The managed adapter
record lives at `$MEMORAX_CODE_HOME/adapters/opencode/state.json`. Content-free
plugin runtime evidence lives beside it in `workspaces.json` and records only
the observed event, workspace, optional session identifier, and timestamp.

MemoraX Code does not add entries to or otherwise modify `opencode.json` or
`opencode.jsonc`. Restart or refresh OpenCode after installation or after these
managed assets change.

The managed loader records the exact MemoraX Code home, OpenCode configuration
directory, installed Node runtime, and `memorax-code` entrypoint. When the
enabled plugin loads, it performs a best-effort Backend health check and uses
those installed package paths to restore an unavailable loopback Backend. A
prompt waits no more than the plugin instance's single five-second recovery
budget; if that budget expires, automatic memory handling for that turn is
skipped while recovery continues in the background. This preserves the
configured client selection. Remote Backend URLs, invalid connection
authority, and a removed package command are not recovered automatically.

## CodeBuddy and WorkBuddy integration paths

The managed CodeBuddy/WorkBuddy marketplace plugin and shared Skill use the
native plugin layout:

```text
<CODEBUDDY_HOME>/plugins/marketplaces/memorax-code-local/plugins/memorax-code-codebuddy-adapter/
├── hooks/
└── skills/memorax-code/
```

CodeBuddy CLI and WorkBuddy are separate managed clients that share this plugin
implementation. They can be enabled together with `--clients codebuddy,workbuddy`.
Each client retains its own configuration root and executable for later status,
stop, update, uninstall, and Hook recovery:

| Client | Default root | Root overrides | Runtime discovery |
| --- | --- | --- | --- |
| `codebuddy` | `~/.codebuddy` | `--codebuddy-home`, `CODEBUDDY_HOME`, then `CODEBUDDY_CONFIG_DIR` | Standalone `codebuddy` on PATH, or `MEMORAX_CODE_CODEBUDDY_COMMAND` / `CODEBUDDY_CLI_PATH` |
| `workbuddy` | `~/.workbuddy` | `--workbuddy-home`, `WORKBUDDY_HOME`, then `WORKBUDDY_CONFIG_DIR` | WorkBuddy's bundled runtime, or `MEMORAX_CODE_WORKBUDDY_COMMAND` / `WORKBUDDY_CODEBUDDY_PATH` |

WorkBuddy also exports `CODEBUDDY_CONFIG_DIR` as a compatibility alias. When it
points to the same directory as `WORKBUDDY_CONFIG_DIR`, MemoraX Code uses that
directory for WorkBuddy and leaves CodeBuddy CLI at its default root. A distinct
`CODEBUDDY_CONFIG_DIR` or an explicit `CODEBUDDY_HOME` / `--codebuddy-home` still
overrides the CLI root.

On Windows the default roots are under `%USERPROFILE%`. A proven legacy
WorkBuddy installation may retain its existing `.codebuddy` location; that root
cannot simultaneously belong to the standalone CLI. Choose separate roots before
enabling both. Installation, stop, and removal never clean the other client's
root. Retained installation records live under
`$MEMORAX_CODE_HOME/adapters/<client>/installation.json`.

Older versions represented WorkBuddy as `codebuddy`. When `workbuddy` has no
explicit selection, owned legacy installation metadata identifies that old
choice by its bundled command, `.workbuddy` root, or an explicitly configured
WorkBuddy root during setup and lifecycle reconciliation. A `.codebuddy` root
with a PATH command alone does not distinguish the two clients and retains
the CLI identity. An explicit `workbuddy = true` or `false` takes precedence;
explicit client identity in installation metadata also takes precedence over
legacy inference. Historical traces stay in their original client
namespace; newly installed Hooks use the distinct client identities.

The Skill is materialized from the canonical MemoraX Code Skill. CodeBuddy's
standalone IDE uses a different native transcript format and is not covered by
this adapter.

Setup also merges a managed `UserPromptSubmit` Hook into
`<CODEBUDDY_HOME>/settings.json`. It captures the first prompt even when the
native plugin is still loading; `SessionStart` and `Stop` remain in the plugin.
Other user Hooks and model settings are preserved. Stopping or removing the
integration removes its global Hook, and manually disabling the native plugin
also prevents that Hook from starting the Backend or collecting prompts.

On Windows, setup writes destination-specific native Hook paths so PowerShell
does not receive a `/c/Users/...` plugin path. `memorax-code-codebuddy status
--json` reports `codebuddyHooks.status` as `unverified` until a native client
Hook executes, `observed` afterward, and `invalid` when the installed Hook
manifest, managed prompt Hook, or runtime is incomplete. Restart or refresh
the CLI or WorkBuddy after setup.

## Trae integration paths

The managed Trae Global Hooks and shared Skill use Trae's data home:

```text
~/.trae-cn/hooks.json
~/.trae-cn/skills/memorax-code/
```

`TRAE_CN_HOME`, then `TRAE_HOME`, overrides the default root; lifecycle
commands can override it for one invocation with `--trae-home`. The ownership
record and content-addressed Hook runtime live under
`$MEMORAX_CODE_HOME/adapters/trae/`. Setup merges one marked MemoraX Code Hook
into each of `SessionStart`, `UserPromptSubmit`, and `Stop`, preserves other
Trae Hooks and settings, and refuses to replace an unmanaged
`skills/memorax-code` directory. Stop removes only the managed Hook entries and
retains the Skill; uninstall also removes the managed Skill.

Trae does not expose a reliable programmatic switch for application-level
Global Hooks. After the first setup, enable **Global Hooks** once in Trae
Settings and start a new session. `memorax-code-trae status --json` reports the
Hook runtime as `unverified` until Trae executes a managed Hook, then as
`observed`; it also reports when this one-time activation may still be needed.

Trae does not currently expose a stable raw Session or a headless CLI. The
adapter therefore correlates the prompt from `UserPromptSubmit` with the final
assistant message from `Stop` and uses that closed, validated Hook pair as
Trae's automatic-writeback content authority. It does not guess from another
Turn or maintain a pending queue. The Skill can still perform explicit Repo
Memory work, but automatic background Repo Memory jobs are unavailable in
Trae until the client provides a suitable headless worker.

## Cursor integration paths

The Cursor adapter installs native user Hooks, the shared Skill, and a managed
background subagent:

```text
~/.cursor/hooks.json
~/.cursor/skills/memorax-code/
~/.cursor/agents/memorax-repo-memory.md
```

`CURSOR_HOME` overrides the root; lifecycle commands also accept `--cursor-home`.
Later commands reuse the installed root when neither override is supplied.
Setup merges one marked command for each of `sessionStart`, `beforeSubmitPrompt`,
`preCompact`, `afterAgentResponse`, and `stop`. It preserves unrelated Hooks, refuses to replace
an unmanaged `memorax-code` Skill, and does not change Cursor's third-party
integration setting. This installation is independent of Claude Code. Its private
ownership record and immutable runtime generations live under
`$MEMORAX_CODE_HOME/adapters/cursor/`. Stop removes only managed Hook entries and
retains the Skill and managed subagent; uninstall also removes the managed Skill
and marked subagent definition. Unrelated or user-owned agent definitions are
preserved, and a conflicting user-owned definition is not overwritten.
Readiness checks the complete installed runtime against its recorded content
digest. Missing or changed dependencies make the adapter unavailable; enable
rejects that damaged immutable generation instead of modifying it in place.
An intact older generation remains valid independently of newer package contents.

The native conversation database is separate from `CURSOR_HOME`. Its default
location is:

| Platform | Native database |
| --- | --- |
| macOS | `~/Library/Application Support/Cursor/User/globalStorage/state.vscdb` |
| Linux | `${XDG_CONFIG_HOME:-~/.config}/Cursor/User/globalStorage/state.vscdb` |
| Windows | `%APPDATA%\Cursor\User\globalStorage\state.vscdb`; when `APPDATA` is absent, use `%USERPROFILE%\AppData\Roaming` |

Hooks also honor Cursor's `VSCODE_PORTABLE` (`user-data` beneath that directory)
and `VSCODE_APPDATA` (`Cursor` beneath that directory) when present. For a custom
`--user-data-dir`, set `MEMORAX_CODE_CURSOR_DATABASE_PATH` to the absolute
`User/globalStorage/state.vscdb` path before enabling or restarting the adapter.
The explicit path is saved in the private runtime generation and retained by
later lifecycle commands. A Hook's explicit environment override takes
precedence over that saved path; otherwise it uses the native defaults above.
An invalid override is rejected, without falling back to another database.
Default paths are resolved when the Hook runs rather than saved during setup.

Database reading requires a Backend Node.js runtime with built-in `node:sqlite`;
use Node.js 22.13 or later. The module is available without an experimental
flag from that release ([Node.js SQLite documentation](https://nodejs.org/api/sqlite.html)).
Older runtimes can still run the shared Skill and explicit memory commands,
but skip Cursor's Turn registration, prompt reminders, automatic Add, and
compaction restoration.

Restart or refresh Cursor and open a new conversation after setup.
`memorax-code-cursor status --json` reports `cursorHooks.status` as `unverified`
until a managed Hook runs, then `observed`. Turn-bound memory operations accept
one workspace root for ordinary workspaces or an empty `workspace_roots` array
for the projectless `General` case. The latter does not require a physical root.
Ambiguous or missing roots skip those operations, while session-start guidance
can still be injected. Cursor Hook ingress rejects a projectless identity that
also supplies a `cwd`. Valid workspace, database, and transcript paths retain
their exact bytes, including trailing whitespace.

Managed Cursor Hooks have a 150-second native timeout. Readiness verifies this
value as well as the command; a missing or edited timeout is not configured,
and enabling the adapter restores its managed entries. Backend recovery has a
90-second maximum, with an initial health probe of at most 1.5 seconds; the
remaining budget covers event delivery and local context preparation.
`MEMORAX_CODE_CURSOR_ENSURE_TIMEOUT_MS` and
`MEMORAX_CODE_CURSOR_START_TIMEOUT_MS` may lower the health and recovery limits
respectively. Larger values are capped at 1500 and 90000 milliseconds; invalid
values use those defaults. A healthy Backend does not wait for these deadlines.

`sessionStart` injects the shared Skill rules and explicit CLI context through
Cursor's native `additional_context` and `env` fields. The environment is only
guaranteed to reach later Hooks. When the agent runs `memorax-cli`, it must set
`MEMORAX_CODE_MEMORY_CLI_TRACE_CLIENT=cursor` and
`MEMORAX_CODE_MEMORY_CLI_TRACE_SESSION_ID` to the conversation ID supplied in
that context, using the command's shell environment. Shell inheritance is not
assumed. The Skill provides explicit Search, manual Add, and Repo Memory work. After an
accepted nonempty turn-start with a Backend-authorized Git worktree, Cursor also
prepares a missing-bundle build and supplies its native background delegation to
the foreground agent. The foreground agent launches `memorax-repo-memory` with
the native Task tool and continues its task. The Hook itself does not launch a
Task. Missing native background capability skips this work without selecting a
CLI or foreground authoring fallback.

For read-triggered Repo Memory maintenance, native session context supplies the
Node executable, absolute helper path in the active Cursor runtime generation,
and explicit MemoraX home environment. The shared Skill prefers that entrypoint
even when Cursor imports a second copy from Claude Code. A missing or failed
session-supplied helper skips maintenance without selecting another client's
runner. The same routing context accompanies first-turn, periodic, and proven
post-compaction reminders; shell environment inheritance is not required.

After the Backend confirms turn registration, `beforeSubmitPrompt` returns shared Skill
reminders and local personal-memory context through native `additional_context`.
User Profile preferences are included on the first eligible turn; Procedure
Memory follows the first-turn and configured reminder cadence. Personal contents
are read from `$MEMORAX_CODE_HOME/personal-memory/`, independently of the
current repository and any Backend worktree result.

For compaction, `preCompact` only records a native database baseline; it does not
inject context or prove that compaction succeeded. The Backend compares later
native root-message and summary-archive references with that baseline. New
archives must extend the recorded archive prefix and account for replacement of
the observed root messages. Only then can the next nonempty, registered prompt
restore global User Profile preferences and the personal-memory reminder. Each proven archive replacement permits one local restoration
request; delivery is best-effort, so a lost HTTP response or Hook termination can
lose the reminder, and model receipt is not acknowledged. Procedure Memory
keeps its normal cadence; compaction does not make it due earlier. Empty Continue
prompts do not deliver or consume the pending restoration. Missing database
access or a baseline, incompatible history, and unproven replacement skip this
recovery. There is no immediate-delivery guarantee during the same long-running
task.

Prompt-context delivery requires a Cursor interface that consumes
`beforeSubmitPrompt.additional_context`. Static inspection of Cursor 3.21.9's
desktop Composer confirms the native handling path. A local synthetic Hook
probe also confirmed that the context is persisted in native UserMessage field
21 separately from the unchanged prompt text in field 1. A completed model
response exactly echoed a marker supplied only through the Hook, confirming
model receipt in that synthetic probe. This does not validate the complete
production Backend/MemoraX flow or establish compatibility with older releases
or other interfaces.
A separate local manual-compaction probe verified native root replacement and
archiving, but did not verify model receipt after compaction. The restoration
integration is covered by synthetic tests, not a complete real-client end-to-end
validation.

Automatic Add reads only native database user messages and public assistant steps.
A normal or edited prompt needs an exact native request ID and matching prompt
and final-response digests, plus a completed Stop. A transcript path is optional
local provenance and is not used to reconstruct content. The first turn can be
read after completion even if no transcript existed at submission.

Continue with an empty prompt requires a locally observed terminal predecessor.
Before the new generation starts, the Backend binds its original native user and
captures the preceding turn references and existing step prefix. Completion must
preserve that binding and append a unique final public answer matching the new
response digest. This does not claim that the starting snapshot contains every
previous step. Unbound continuations, branch/prefix rewrites, unknown content,
ambiguous answers, and interrupted runs skip writeback.

Pending database content and local enqueue rejection are retried for up to 30
seconds without another Hook. Restart restores pending retries within that same
deadline. A new prompt makes one last exact read before retiring a pending prior
generation; it never guesses from another turn. Continue baseline capture has a
short bounded wait before prompt submission; if binding remains unavailable it
skips that generation. Acceptance consumes metadata and prevents replay. Native
SQLite/protobuf interpretation is a private-format integration; unknown content
fails closed. Tool, thinking, simulated/steered user, and unsupported external-text
records never become fallback Add content.

## Qoder integration paths

The verified target is Qoder Desktop 0.4.3 with its bundled runtime 1.1.64.
Qoder CLI and IDE compatibility is not covered by that Desktop result.
The integration uses the documented user settings and Skills directories;
a separately installed Qoder CLI is not required.

| Artifact | Path |
| --- | --- |
| User Hook configuration | `$QODER_CONFIG_DIR/settings.json`, default `~/.qoder/settings.json` |
| Shared Skill | `$QODER_CONFIG_DIR/skills/memorax-code/` |
| Repo Memory subagent | `$QODER_CONFIG_DIR/agents/memorax-repo-memory.md` |
| Managed state | `$MEMORAX_CODE_HOME/adapters/qoder/state.json` |
| Private Hook runtime | `$MEMORAX_CODE_HOME/adapters/qoder/runtime/generations/<digest>/` |

`memorax-code start --clients qoder` merges only marker-owned `SessionStart`,
`UserPromptSubmit`, `QueryEnd`, and `PreToolUse` entries. Other settings and
Hooks are preserved; an unmanaged Skill or Agent at the target path is rejected.
`stop` removes managed Hooks and retains the Skill and Agent; `uninstall` also removes
owned Skill, Agent, and runtime artifacts. Qoder's internal plugin registry is not
used. `--qoder-home DIR` overrides the target root for lifecycle commands.
Otherwise, `QODER_CONFIG_DIR` takes precedence. When it is absent, the root is
`QODER_CONFIG_DIR_NAME` (default `.qoder`) beneath `QODER_CLI_HOME` (default the
user home). `QODER_HOME` is not a configuration-root alias. Use the same root
configuration for Qoder and MemoraX Code setup.

SessionStart ensures the local Backend is available. UserPromptSubmit binds
the native session and request-set ID. Completed QueryEnd events trigger
writeback from the matching native JSONL branch; interrupted or failed queries
do not write back. Hook text never substitutes for native transcript content.
PreToolUse supplies client/session identity to explicit MemoraX CLI calls.
Search remains Skill-driven. After accepted turn-start with a Backend-authorized
Git worktree, a missing Repo Memory baseline can produce a native delegation.
The foreground agent launches `memorax-repo-memory` with Qoder's Agent tool and
`run_in_background: true`, then continues its task. Relevant repo-read maintenance
uses the same path. Native context supplies the active generation's helper,
Node executable, and explicit MemoraX home environment. A missing helper or native
background capability skips maintenance; it does not select a Qoder CLI or
foreground authoring fallback. The child uses Qoder's normal tool permissions
and must claim and finalize its job through the helper.

Strict task-notification-shaped submissions defer registration, Jev guidance,
and reminders. QueryEnd permits delayed registration only when the native
completed chain proves the exact original human prompt. Native task notifications
do not enter automatic Add. A user who pastes the same notification shape can
receive delayed automatic Add, but no immediate guidance or reminder for that turn.

Profile context is injected on the first prompt; Procedure context follows the
configured reminder interval. Successful native compaction emits
`SessionStart(source=compact)`, so the next prompt refreshes Profile context and
the personal-memory reminder once without resetting the interval. Resuming the
same session preserves its reminder count.

Pending automatic-writeback correlation is held in Backend memory. A Backend
restart during a turn prevents that turn from writing back; a new accepted
UserPromptSubmit can register the next turn. Backend availability is checked at
SessionStart, not on every prompt, so a Backend that stops during an active task
must be restarted before writeback can resume.

Qoder requires a native workspace path, including for default chats. The current
Desktop default is `~/Documents/Qoder/<YYYY-MM-DD>/<session-key>`. The session
key is the first eight characters of a safe native session ID (the entire ID
if shorter), or Qoder's eight-character hash fallback. Only the exact generated
task directory is recognized; arbitrary descendants are not. The Hook marks a
matching directory as `projectless`, and the Backend independently validates
the directory convention and real-path containment. A verified Git repository
still takes precedence; an eligible non-Git default chat uses
`<base-user-id>@General`. Other non-Git directories retain their ordinary folder
namespace. Recognition does not read Qoder's SQLite database or move native
chat files. See [memory scope](#memory-scope).

Each live Backend session retains up to 4,096 distinct request-set IDs to reject
late replay of completed, aborted, or superseded submissions.
After that limit, new submissions fail with `session_turn_history_full`; the
current accepted turn can still complete. Start a new Qoder task to continue.

Restart Qoder and open a new task after setup. `memorax-code-qoder status --json`
reports configuration and runtime observation separately. See
[Qoder troubleshooting](troubleshooting.md#qoder-hooks-or-skill-is-inactive).

## Antigravity integration paths

The Antigravity app, IDE, and `agy` use the same customization root. To select
it, use `--antigravity-home DIR` or set `ANTIGRAVITY_CONFIG_DIR`. Otherwise
the adapter uses `.gemini/config` beneath `GEMINI_CLI_HOME`, or
`~/.gemini/config` when neither variable is set. Quote paths with spaces;
leading and trailing spaces in a nonblank path are significant.

| Relative to the customization root | Managed content |
| --- | --- |
| `plugins/memorax-code/plugin.json` | Native Antigravity plugin manifest (`MemoraX Code`) |
| `plugins/memorax-code/assets/logo.png` | Plugin icon shown in Antigravity Plugins settings |
| `plugins/memorax-code/hooks.json` | Only the named `memorax-code` bundle: `SessionStart`, `PreInvocation`, and `Stop` |
| `plugins/memorax-code/skills/memorax-code/` | The shared Skill for Search, Add, and local memory |
| `plugins/memorax-code/agents/memorax-repo-memory.md` | The native subagent for supervised Repo Memory jobs |

Setup never writes the language server's `config.json`; status reads
`config.json` read-only to report when `memorax-code` has been disabled in
Antigravity. Use the same customization root for the client and setup. Upgrading
from a prior standalone Antigravity install migrates managed files into
`plugins/memorax-code/` and removes only the old `memorax-code` entries while
preserving unrelated user Hook bundles in top-level `hooks.json`. The installed
Hook runs from a private generation under
`$MEMORAX_CODE_HOME/adapters/antigravity/`. Stop disables recovery before
removing the named Hook bundle. Uninstall removes the managed plugin files and
empty plugin directories while leaving unrelated user files and top-level
`hooks.json` untouched.

For Skill-driven Search and Add, use the command environment supplied in the
conversation: the installation's `MEMORAX_CODE_HOME`,
`MEMORAX_CODE_MEMORY_CLI_TRACE_CLIENT=antigravity`, and
`MEMORAX_CODE_MEMORY_CLI_TRACE_SESSION_ID` set to the exact conversation ID.
When explicit trace variables are absent, `memorax-cli` also binds to the
native `ANTIGRAVITY_CONVERSATION_ID` injected by Antigravity shell tools.
Session-binding precedence is `DSH_SHELL=1` (`DSH_SESSION_ID`), then the
explicit `MEMORAX_CODE_MEMORY_CLI_TRACE_CLIENT` and
`MEMORAX_CODE_MEMORY_CLI_TRACE_SESSION_ID` pair, then `CODEBUDDY_SESSION_ID`,
then `CODEX_THREAD_ID`, and finally `ANTIGRAVITY_CONVERSATION_ID`. Precedence
terminates fail-closed: an incomplete DSH identity (`DSH_SHELL=1` without
`DSH_SESSION_ID`) or an invalid or incomplete explicit trace pair does not fall
through to lower-priority native variables. The CLI can then match its working
directory to that conversation. In a no-folder chat, run the command from a
readable, non-Git directory to use `General`; a Git directory belongs to a
different scope. Shell tools need not inherit the Hook environment. A
standalone CLI without the conversation binding uses its working directory.

A new explicit user step starts a turn. Later model calls in its tool loop
reuse that turn; a subagent transcript without explicit user input starts none.
A checkpoint or `/compact` restores supplemental reminders on the next
eligible prompt. Quota notices appear in the user's Markdown channel, separate
from the model's reminders. Only `NO_TOOL_CALL` completion qualifies for
automatic Add. The Backend matches the user step, prompt, and final model text
in the native log, using the sibling full transcript only for fields marked
truncated in the compact record.
See [Antigravity troubleshooting](troubleshooting.md#antigravity-hooks-or-writeback-is-inactive).

## MemoraX connection

MemoraX is the required remote-memory service:

```toml
[memorax]
endpoint = "https://platform.memoraxai.com"
user_id = "your-username"
api_key = "your-api-key"
# timeout_ms = 5000
```

| Field | Environment override | Fallback |
| --- | --- | --- |
| `endpoint` | `MEMORAX_CODE_MEMORAX_ENDPOINT` | `https://platform.memoraxai.com` |
| `user_id` | `MEMORAX_CODE_MEMORAX_USER_ID` | required username |
| `api_key` | `MEMORAX_CODE_MEMORAX_API_KEY` | required; setup writes it |
| `timeout_ms` | `MEMORAX_CODE_MEMORAX_TIMEOUT_MS` | `5000` ms |

The environment override takes precedence over the saved endpoint, followed by
the packaged default. After selecting that value, MemoraX Code maps the legacy
official HTTPS root endpoint `https://platform.memorax.net` to
`https://platform.memoraxai.com` before sending requests. Equivalent spellings
with scheme or hostname case differences, explicit port `443`, or trailing
slashes are included. This compatibility rule does not change custom hosts,
other schemes or ports, non-root paths, query strings, or fragments.

Upgrading enables this compatibility for both existing `config.toml` values
and environment overrides without rewriting the saved configuration. The
existing API key, base user ID, and other settings remain in place; rerunning
setup is unnecessary. New setup uses the current official endpoint. For older
releases affected by the legacy endpoint's redirect, see
[HTTP 401 recovery](troubleshooting.md#http-401-after-setup-with-the-legacy-official-endpoint).

MemoraX requests send the API key and the query or content required by the
selected memory operation to the HTTPS endpoint. Override `endpoint` only with
a compatible MemoraX service you trust.

Quota reminders keep only a one-way connection fingerprint and the last
notified level for memory write and memory search under the private runtime
directory. They do not store a raw API key, Mark ID, or account-registration
state. The returned quota limit is used only to decide whether to include
conditional anonymous-account guidance.

### Memory scope

`user_id` is the configured base username. MemoraX Code sends
`<base-user-id>@<repository-or-folder-name>` for ordinary Git and non-Git
workspaces. Recognized default chat directories instead share
`<base-user-id>@General`, with `scopeKind: general`:

| Client | Recognized default chat directory or context |
| --- | --- |
| Codex | Its canonical dated-task location, previously named `Codex-General` in MemoraX. |
| WorkBuddy | A valid `YYYY-MM-DD-HH-mm-ss` direct child of `~/WorkBuddy`, or of WorkBuddy's configured `defaultWorkspacePath`. |
| OpenCode | The exact `Default Project` directory under the system Documents directory, including supported Documents redirection. |
| Cursor | A conversation with no selected workspace or folder (`workspace_roots: []`); no physical directory is required. |
| Antigravity | A conversation with an explicitly empty `workspacePaths` list, or with both `workspacePaths` and `cwd` omitted by protojson; the Hook omits `cwd`. Otherwise it requires an absolute workspace path. |
| Qoder | The exact generated `~/Documents/Qoder/<YYYY-MM-DD>/<session-key>` task directory, with a valid date and native session key; real-path containment is required. |

A verified Git repository takes precedence over default-directory detection.
Other selected directories retain the ordinary repository or folder rules;
a directory name alone does not mark it as a default chat. Recognition follows
the directory convention, so a WorkBuddy default directory later kept as a
workspace still uses `General` if its path is unchanged and it remains non-Git.
Claude Code, DSH, and Trae retain their existing scope rules. Claude Cowork is
not included in this integration.

Automatic writeback and Skill Add/Search use the same resolved scope. The CLI
uses the matching current-Turn context when invoked by an integrated client.
A damaged, unreadable, or conflicting record for that session stops the
operation with a workspace scope error. An expired record allows the CLI to
resolve its working directory, as standalone commands do. Local client/session
identity and physical workspace identity remain separate even when remote
memory is shared. Resolution never falls back to the bare base user ID.

The change applies to subsequent writes and queries. Existing memories under
`Codex-General`, WorkBuddy date-directory names, OpenCode's `Default-Project`,
or Qoder task-directory names are not migrated, and Search does not also query
those previous names.

## Jev provider configuration

Jev is an optional hosted semantic-judgment provider from TypeSafe AI. When
enabled and configured with a key, it evaluates whether Coding Memory Search
would help for each eligible distinct user request, independently of the Skill
reminder cadence. Repeated native Turn events are deduplicated. A Search decision
instructs the agent to read the installed `memorax-code` Skill's
`references/memorax-search.md` in full, then follow its query and execution
guidance, even when the generic Skill reminder is not due. A skip decision omits
that retrieval reminder. The agent still constructs and executes Search.
Disabled, unavailable, or failed Jev falls back to the original
Skill reminder cadence: the first eligible turn, then every configured interval
(five turns by default). A failure on another turn does not add a generic
reminder. Profile Memory, Procedure Memory, compaction restoration, and user
notices keep their independent delivery rules. Cursor also omits its generic
session-start Skill-routing hint when the Backend confirms enabled Jev with a
configured key; its subsequent prompts use the same decision flow.
When an adapter reports cancellation before reminder delivery, pending cadence
and first-turn personal context can be delivered on a retry or the next eligible
prompt. Retrying the same Turn does not advance the reminder count again.

Fresh setup includes these defaults. Setup and npm postinstall append them to
existing configuration only when the parsed TOML root has no `jev` entry.
Postinstall runs this after package-transition handling, even if the Backend is stopped.

```toml
[jev]
enabled = false
api_key = ""
```

Existing `jev` definitions, including partial definitions, are left unchanged.
The shared locked atomic writer preserves unrelated text, line endings, and
POSIX file modes; repeated runs make no further changes. Fresh npm installation
creates no state or configuration; backfill itself does not start the Backend.
With `--ignore-scripts`, backfill waits until the next setup.

| Field | Environment override | Fallback |
| --- | --- | --- |
| `enabled` | `MEMORAX_CODE_JEV_ENABLED` | `false` |
| `api_key` | `MEMORAX_CODE_JEV_API_KEY` | unset; required when enabled |

An API key alone does not enable Jev. The environment switch accepts
case-insensitive `true` or `false`; other values make the configuration
invalid instead of falling through to a configured value. Missing keys and
invalid configuration prevent requests. `memorax-code status` exposes only
whether Jev is enabled and its configuration state, never the key. A ready
configuration is not proof of successful remote authentication.

The provider uses TypeSafe's fixed HTTPS endpoint and a pinned model version,
with a Noul question about whether Coding Memory retrieval would help the
current task. Its input consists of fixed retrieval guidance, the current
user request, and an optional previous user request and final assistant
reply. Each text field is trimmed and limited to 4,000 characters; the
remaining original text is sent without content redaction. The external
service's terms and data-handling policy govern the text it receives.
Retained trace and diagnostic records are never input.

The Backend retains bounded current-prompt context and the immediately
preceding observed completed Turn only in memory, isolated by client, session,
and repository scope. Previous content comes from validated native completion
and remains available when automatic Add is disabled. It does not reconstruct
older conversation history. It is not stored in the five-minute writeback
metadata cache and is not persisted. A Backend restart or context eviction
starts with the current request alone. Each cached session also retains up to
256 retired Turn identities to reject recent replayed starts; once that bound
is reached, further new turns use only the current request. An interrupted or
superseded turn is not replaced by an older completed pair. Without a matching registered current
request, evaluation is skipped; the generic reminder is delivered only when
its original cadence is due.
Guidance requests must retain the registered native reference fields and their
values. Explicit native interruption or rollback invalidates the matching
guidance context, including an in-flight result, even when the separate
writeback metadata has already expired.

A valid response returns a successful Search or skip decision: a probability
of at least 0.5 selects Search; a lower probability selects skip. There is no
intermediate decision band. Non-execution, invalid configuration or input,
invalid responses, and request failures return a separate unsuccessful result
with a fixed reason and no decision; the caller follows the original generic
reminder cadence.
A request has a two-second deadline including response reading and is not
retried. Model, endpoint, threshold, and
limits are implementation defaults, not additional user configuration. No
separate runtime, CLI, or SDK installation is required.

## Retrieval

Search is available through the shared Skill or direct `memorax-cli search`.
Hooks do not issue Search requests. The fields below belong in the
`[memory.retrieval]` TOML table and control explicit Search.

| Field | Environment override | Fallback |
| --- | --- | --- |
| `top_k` | `MEMORAX_CODE_MEMORAX_TOP_K` | `6` |
| `k_dense` | `MEMORAX_CODE_MEMORAX_K_DENSE` | effective `top_k` |
| `k_sparse` | `MEMORAX_CODE_MEMORAX_K_SPARSE` | effective `top_k`; `0` disables sparse |
| `min_score` | `MEMORAX_CODE_MEMORAX_MIN_SCORE` | unset; range `0..1` |
| `max_context_chars` | `MEMORAX_CODE_MEMORAX_MAX_CONTEXT_CHARS` | `4000` |
| `max_item_chars` | `MEMORAX_CODE_MEMORAX_MAX_ITEM_CHARS` | `1000` |
| `render_by_memory_type` | `MEMORAX_CODE_MEMORAX_RENDER_BY_MEMORY_TYPE` | `true` |
| `memory_type_order` | `MEMORAX_CODE_MEMORAX_MEMORY_TYPE_ORDER` | `core,episodic,semantic,procedural,unclassified` |

The TOML form of `memory_type_order` is an array of strings; the environment
form is comma-separated. Explicit Search requires credentials and a trusted
workspace scope. Hook delivery of local personal memory, Repo Memory guidance,
and Skill reminders remains available independently of Search.

The removed `[memory.retrieval].enabled` and `[memorax].startup_timeout_ms`
fields, and their former `MEMORAX_CODE_MEMORY_RETRIEVAL_ENABLED` and
`MEMORAX_CODE_MEMORAX_STARTUP_TIMEOUT_MS` environment overrides, are ignored.
They cannot enable Hook Search or change the timeout for explicit Search.

### Document evidence retrieval

`memorax-cli search --query 'question' --sources document --limit 4 --json`
requests original document chunks. Add `--document-ids 'doc-1,doc-2'` to restrict
it to known document IDs; this option requires `--sources document`.
`--sources dialogue` selects conversation memory, while
`--sources dialogue,document` requests both. Omitting sources retains the
existing server search behavior. Source-scoped requests use `mode=fast` and
`output_mode=facts`; top-k and each recall count are capped at the server's 50.
The current document service chooses its internal candidate budget separately.

The remote service owns embedding, hybrid retrieval, RRF, and reranking. The
plugin keeps its order and returns complete evidence in JSON `items`, including
document/chunk IDs and score details. Text output preserves Markdown and whole
document chunks. The `max_context_chars` budget includes the escaped evidence
and its XML tags. When a whole chunk cannot fit, the plugin appends one
truncation notice outside that budget. `max_item_chars` applies to facts.
JSON output preserves all returned items even if text rendering omits
some. The client agent uses this result as reference material and generates
the answer; no second answer model is invoked by the plugin.

Search and Add retain the same workspace-scoped user ID. Documents uploaded
under another scope are not automatically available here. `memorax.timeout_ms`
also bounds remote reranking; its 5000 ms default may be too short for a model
with retries, so configure it from measured latency for the target deployment.
The plugin does not poll an asynchronous Add task or promise immediate Search
visibility after acceptance.

## Writeback and explicit add

New configurations explicitly set automatic completed-turn writeback to enabled.
An existing configuration without `enabled` remains disabled. The fields below
belong in the `[memory.writeback]` TOML table.

| Field | Environment override | Fallback |
| --- | --- | --- |
| `enabled` | `MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED` | `false` when absent |
| `buffer_enabled` | `MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_ENABLED` | `true` |
| `buffer_max_turns` | `MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_MAX_TURNS` | `8`; `-1` disables automatic writeback |
| `buffer_max_age_ms` | `MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_MAX_AGE_MS` | `600000` |
| `buffer_max_chars` | `MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_MAX_CHARS` | `128000` |
| `max_message_chars` | `MEMORAX_CODE_MEMORY_WRITEBACK_MAX_MESSAGE_CHARS` | `64000` (effective maximum `12000` for auto, work, and dialogue) |
| `chunk_enabled` | `MEMORAX_CODE_MEMORY_WRITEBACK_CHUNK_ENABLED` | `true` |
| `chunk_max_chars` | `MEMORAX_CODE_MEMORY_WRITEBACK_CHUNK_MAX_CHARS` | `8000` |
| `chunk_overlap_ratio` | `MEMORAX_CODE_MEMORY_WRITEBACK_CHUNK_OVERLAP_RATIO` | `0.05`; range `0 <= x < 1` |

Automatic writeback and explicit Add have separate configuration gates.
`[memory.writeback].enabled` does not disable explicit `memorax-cli add`;
`[memory.cli].add_enabled` does not disable automatic writeback. Coding-session
collection has an additional gate on automatic writeback. The global
environment switch can disable all memory writes, as described below.

| Field | Environment override | Fallback |
| --- | --- | --- |
| `memory.add.content_type` | `MEMORAX_CODE_MEMORAX_ADD_CONTENT_TYPE` | command-dependent |
| `memory.add.mode` | `MEMORAX_CODE_MEMORAX_ADD_MODE` | command-dependent |
| `memory.add.output_language` | `MEMORAX_CODE_MEMORY_OUTPUT_LANGUAGE` | `zh` |
| `memory.cli.add_enabled` | `MEMORAX_CODE_MEMORY_CLI_ADD_ENABLED` | `true` |
| `memory.cli.max_memory_chars` | `MEMORAX_CODE_MEMORY_CLI_MAX_MEMORY_CHARS` | `2000` |

`output_language` accepts only `zh` or `en`. It is a local user preference,
not a model-controlled request option; every automatic and explicit add sends
the resolved value to MemoraX. Invalid values fail closed instead of silently
selecting another language. The setting affects newly generated content;
`raw` input and client-supplied `pre_summarized` text are not translated.
Command arguments override the other add defaults.

Explicit Add also accepts `--content-type auto` or `--content-type work`, both
with `--mode default`. Auto delegates code/work classification to the server;
work resolves to dialogue. Ordinary `--memory` Add keeps code/pre_summarized
defaults. Automatic native-turn writeback defaults to auto/default and honors
the configured `memory.add.content_type` or its environment override. The route
is frozen when a completed turn is accepted; different routes never share a
buffer or deduplication key.

Auto and dialogue buffer user/assistant pairs, by default up to eight turns.
Auto batches stay within 128000 text characters and 100 messages. Explicit work sends each
completed turn immediately. For auto, work, and dialogue, the plugin keeps the
beginning of each message, up to the smaller of `max_message_chars` and 12000
Unicode code points. A long reply can therefore be saved alongside the user's full question.
The 12000 ceiling matches the server's default `MEMORY.INPUT_MAX_LENGTH`. Set
`max_message_chars` lower if your server uses a lower limit. Only explicit code
uses code chunks and their existing retry behavior. Automatic writeback always
uses default mode, independently of explicit Add's configured mode.

`memorax-cli add --messages-file /path/to/messages.json --type semantic
--reason 'User requested storing the report.'` reads an explicit JSON array of
messages. Do not combine it with `--memory` or `--memory-file`. It defaults to
auto/default and accepts strings or the backend's text/input_text, input_image,
and input_file parts. This is message-shape compatibility, not a complete OpenAI API:
the endpoint remains MemoraX Add and requires its user/session/metadata fields.
For example, the file can contain:

```json
[
  {
    "role": "user",
    "content": [
      {"type": "text", "text": "Remember this report."},
      {"type": "input_file", "filename": "report.pdf", "file_data": "JVBERi0xLjQ="}
    ]
  }
]
```

The Base64 above is illustrative; use real authorized file bytes. Alternatively,
use `{"type": "input_file", "file_id": "<UUID>"}` with a file ID from the same
server/project/user scope. An `input_file` part carries either `file_id` or
`filename` plus `file_data`, and no other fields. The nested
`{"type": "file", "file": {...}}` form from earlier releases is still accepted;
the plugin converts it to `input_file` before sending. MemoraX servers that do
not support `input_file` reject file parts with HTTP 422. File parts require
user messages and dialogue/work/auto with default mode; they go through the
document parser. An `input_image` part retains the separate image-understanding
route. Internal media IDs and unknown part types are rejected. The plugin does
not automatically acquire attachments from native clients.

The JSON file must be a regular file of at most 32 MiB and contain 1–100
messages. The configured `memory.cli.max_memory_chars` still limits text and
captions; encoded attachment bytes do not count as text. Server format and
decoded attachment limits apply independently. This CLI cap is not ParseX's
file-size limit. Attachments are omitted from provider request observability;
accepted Add means submitted for processing, not completed indexing.

### Disabling memory writes

To persistently disable both automatic writeback and explicit Add, update the
existing tables in `config.toml`:

```toml
[memory.writeback]
enabled = false

[memory.cli]
add_enabled = false
```

Remove conflicting environment overrides that enable either feature, then run
`memorax-code restart` and `memorax-cli status` from the intended environment.
Setting only the first table disables automatic writeback while keeping
explicit Add available. Search is independent of both switches.

To disable coding-session attachments while retaining automatic QA writeback,
set `[coding_sessions] enabled = false` and remove any enabling
`MEMORAX_CODE_CODING_SESSIONS_ENABLED` override. Disabling automatic writeback
also stops its attachments; explicit Add never carries them.

For a temporary override, export the global switch before restarting the
Backend and launching any clients that run memory commands. In Bash or Zsh:

```sh
export MEMORAX_CODE_MEMORAX_WRITEBACK_ENABLED=false
memorax-code restart
memorax-cli status
```

In PowerShell:

```powershell
$env:MEMORAX_CODE_MEMORAX_WRITEBACK_ENABLED = "false"
memorax-code restart
memorax-cli.cmd status
```

Only the exact string `false` disables this global switch. A shell assignment
does not change an already-running Backend or coding client's environment;
new CLI processes must inherit the override too. The controls apply to new
write decisions. They do not cancel requests already sent or guarantee that
previously buffered turns are discarded: graceful Backend shutdown can flush
those turns. They also do not delete memories already stored in MemoraX.

### Coding-session collection

New configurations include `[coding_sessions] enabled = true`. Existing
configurations without this field remain disabled. The environment override is
`MEMORAX_CODE_CODING_SESSIONS_ENABLED`; restart the Backend after changing this
startup setting. Collection adds an optional attachment to automatic QA Add;
it does not schedule separate requests. Automatic writeback must also be
enabled. `MEMORAX_CODE_MEMORAX_WRITEBACK_ENABLED=false` disables automatic QA
writeback, its attachments, and explicit Add.

Codex, Claude Code, OpenCode, CodeBuddy, and WorkBuddy collect only matching,
completed native Turns observed by their completion path. There is no discovery
or bulk collection of historical sessions. Interrupted Turns are excluded. DSH and Trae continue
to send QA only. Collection projects selected user text, visible assistant text,
and tool calls/results into a shared `ResponseItem` subset. Codex allowlists
native `response_item` fields; legacy `event_msg` text is used only when the
corresponding native message is absent. The other supported clients convert
their native records to the same subset. Reasoning, internal metadata, binary
attachments, raw session files, native transcript paths, and local trace
provenance are not uploaded. Selected records retain their native file or SDK
order. Multiple genuine user inputs within one Turn are retained; final-answer
text stays in place even when followed by tools. Ordinary QA still selects its
existing single question/answer pair. This is a selected text/tool archive, not a complete
Responses API transcript that can be replayed directly.

Item text uses local best-effort redaction. Each text field is limited to
128,000 characters, each Turn to 512 items and 2 MiB of compact UTF-8 JSON.
Optional Turn metadata `truncation` contains `original_item_count` and
`truncated_text_fields` to report loss while preparing the collected subset; it
does not claim that the native log was fully collected. Redaction and truncation
can also change tool arguments or output. Valid JSON arguments, custom inputs,
outputs, and JSON text inside result wrappers remain parseable after redaction.
Oversized structured tool text is omitted whole instead of cut into invalid
JSON. Selected tool calls and their results are bounded together, preserving
the relative order of retained records. User and final-answer messages are
retained in place; if they cannot fit the bounds, the archive is omitted while
QA continues. These controls are independent of ordinary QA chunking.

Attachments contain whole Turns from one client, session, connection, and
repository scope. Only the **`coding_context` archive object** is capped at
**2 MiB (2,097,152 bytes)** of compact UTF-8 JSON, including its items and
archive metadata. QA messages and other Add fields do not count toward this
budget and retain their existing limits. The complete Add request can therefore
exceed 2 MiB. This is an archive limit, not a separate size-triggered uploader
or a process-wide memory cap.

Attachments follow the existing automatic QA buffer: by default, it flushes
after eight completed Turns, at its QA character limit, after ten minutes
without another accepted QA Turn, or on graceful drain. Configuration overrides
and unbuffered writeback still apply. There is no independent 50-Turn trigger,
30-minute or 24-hour archive timer, cursor scan, or archive-only request.

For `content_type=code`, when an archive would exceed 2 MiB, the planner divides it at whole-Turn
boundaries and then applies the existing QA text chunking. A Turn's complete
archive items travel only with the first QA part containing that Turn; later
QA fragments do not repeat them. If one Turn's archive object, including its
archive metadata, cannot fit on its own, that Turn is sent as QA only and a
content-free local diagnostic reports the omitted attachment. The plugin does
not silently truncate it further or block all later QA behind the oversized
Turn.

The default `auto` route, `work`, and `dialogue` keep their whole-message
dispatch and do not acquire code chunk metadata. Their optional archive covers
the accepted Turns in that request. If the combined archive exceeds 2 MiB or
cannot be assembled, the attachment is omitted with a content-free local
diagnostic; the ordinary QA request still proceeds. `work` keeps its immediate
writeback behavior, while `auto` and `dialogue` use the ordinary QA buffer.

An automatic request to `/v1/memories/add` carries the optional `coding_context`
object alongside the usual QA fields, with no top-level `event`:

```json
{
  "messages": [
    { "role": "user", "content": "Review the module.", "timestamp": 1784160000000 },
    { "role": "assistant", "content": "The module was reviewed.", "timestamp": 1784160003000 }
  ],
  "user_id": "resolved-scoped-user-id",
  "memory_output_language": "zh",
  "content_type": "code",
  "mode": "default",
  "session_id": "native-session-id",
  "async_mode": true,
  "timestamp": 1784160000000,
  "metadata": { "source": "memorax-code", "idempotency_key": "stable-qa-part-id" },
  "coding_context": {
    "schema_version": 1,
    "redaction_version": 1,
    "batch_id": "stable-batch-id",
    "client": "codex",
    "session_id": "native-session-id",
    "repository_slug": "owner/repository",
    "turns": [
      {
        "turn_id": "native-turn-id",
        "turn_index": 1,
        "closed_at": "2026-07-16T00:00:03.000Z",
        "item_count": 4
      }
    ],
    "items": [
      { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "Review the module." }] },
      { "type": "function_call", "call_id": "call-1", "name": "read_file", "arguments": "{\"path\":\"src/main.ts\"}" },
      { "type": "function_call_output", "call_id": "call-1", "output": "Module contents." },
      { "type": "message", "role": "assistant", "phase": "final_answer", "content": [{ "type": "output_text", "text": "The module was reviewed." }] }
    ]
  }
}
```

`turns` is nonempty and sorted by native `turn_index`; its `item_count` values
partition the flat `items` array into contiguous Turn slices in that order.
The first `turn_index` identifies the batch's source position. There is no
process-local chunk counter to restart at zero; `batch_id` is the unique batch
identity and stays fixed across retries. Each Turn includes its completion time
and optional loss metadata; repository identity belongs to the batch envelope.

The subset supports user `message` items with `input_text` content, assistant
`message` items with `output_text` content and `commentary` or `final_answer`
phase, `function_call`/`function_call_output`, and
`custom_tool_call`/`custom_tool_call_output`. These calls and outputs share `call_id`;
function calls carry `name`, string `arguments`, and optional `namespace`, while
custom calls carry `name` and string `input`. Outputs carry string `output`.
An optional native `id` is retained. Items do not acquire custom `index` or
`tool_result` fields.

Codex also retains `web_search_call` with its structured `action`,
`tool_search_call` with native `arguments`, and `tool_search_output` with its
`tools` array. Native `status`, `execution`, and optional or nullable `call_id`
are retained where applicable, not synthesized. Web search does not require a
`call_id`; client-executed tool search does, while hosted tool search may use
`null` or omit it. Search actions, arguments, and loaded tool definitions keep
their JSON structure and order, with nested text subject to the same redaction
and text limits. A structured search item that cannot fit the remaining Turn
byte budget is omitted whole and reflected in `original_item_count`, rather
than emitting a partial JSON object. This list is a collected subset, not an
exhaustive list of every tool supported by Codex or the Responses API.

Archive mapping preserves selected text blocks and their whitespace instead of
reusing QA's joined/trimmed text. Tool strings retain their formatting; objects
and arrays are JSON-encoded in full, subject to the same binary omission,
redaction, and bounds above. Native tool error indicators are encoded inside
the string `output`, not as new item fields: Claude uses `{content, is_error}`
when a boolean `is_error` is present; CodeBuddy/WorkBuddy use `{output, status}`
when a native string status is present; OpenCode errors use `{status, error}`
plus `output` if present. Successful results without those indicators retain
their original output shape. These are source-specific tool-result contents,
not extra Responses API status values.
Text nested in these result objects also passes the existing redaction rules
before JSON escaping, so status wrapping does not hide native credential text.

OpenCode emits each selected text block once. In its terminal assistant message,
the last contiguous text group becomes `final_answer`; earlier groups remain
`commentary` around their tools. The archive contract still requires the final
answer at the end of each Turn, so tools following that final text group are
placed before it. Ordinary QA text extraction is unchanged.

The server must accept this combined contract and split QA extraction from
archive handling internally. The ordinary Add response, including HTTP `202`,
acknowledges **QA acceptance only**, not completed OSS storage. The plugin does
not wait for or poll a `stored` receipt. An event-only server requires a matching
update before this plugin behavior can be deployed. The server owns OSS
credentials and object paths; the plugin does not connect directly to OSS.

For Codex, Claude Code, CodeBuddy, and WorkBuddy, the in-memory QA buffer keeps
only frozen native references and prepared-content digests for attachments.
Those references include exact file-prefix byte boundaries, native identity
and order, and completion time. When QA flushes, the owning
client reader reconstructs and redacts that exact Turn; its digest must match
the completion-time digest. Missing, truncated, rewritten, or scope-mismatched
source data omits the attachment with a local diagnostic while preserving QA.
Native paths and references never enter the remote payload or local Add trace.

OpenCode keeps its prepared SDK items with the buffered QA instead of guessing
a native database location. After preparation, attachment identity, contents,
and QA part identity stay fixed through the existing bounded Add retries.
For a valid coding attachment, deduplication also includes the native Turn ID:
two distinct Turns with equal QA text keep their respective archive data.
Repeated handling of the same accepted Turn is suppressed; QA-only writeback
retains its existing text-based deduplication.
There is no independent archive retry or persistent upload progress. A Backend
crash or exhausted retries can lose pending work; successful QA acceptance also
does not prove later archive completion. Legacy files under
`runtime/coding-sessions/` are not read, replayed, or deleted by this path.

Parsing, projection, serialization, and requests still use transient memory;
the request byte limit is not a process-wide memory cap. Graceful drain follows
the existing QA buffer and the Backend's overall shutdown deadline.

### Automatic writeback timestamps

Automatic QA messages use epoch-millisecond timestamps from the matching
native content records when available. The selected sources are:

| Client | User time | Assistant time |
| --- | --- | --- |
| Codex | Selected rollout user record | Matching `task_complete` event, otherwise the selected final message record |
| Claude Code | Selected transcript user record | Selected terminal assistant record |
| DeepSeek Harness | First included native user-message event | Completed `turn/end` event, otherwise the last included assistant-message event |
| OpenCode | Original SDK user `time.created` | Final SDK assistant `time.completed` |
| CodeBuddy/WorkBuddy | Selected transcript user record, when supplied | Selected completed assistant record, when supplied |
| Trae | Persisted prompt Hook observation | Stop Hook observation |
| Cursor | Persisted prompt Hook observation | Matching response Hook observation |
| Antigravity | Explicit user step’s `created_at` | Final model step’s `created_at` |

A native record timestamp is not necessarily the exact UI submit or last-token
time. Missing or invalid native timestamps use a known Turn-start observation
for the user and a completion-processing observation for the assistant; when
the start observation is unavailable, the user also uses completion processing.
These fallback times are fixed before buffering and provider retries.

Each automatic Add includes `metadata.memorax_code_timestamp_sources`, aligned
with its `messages` array: `native` means a selected native record/event time,
and `observed` means a local observation. Trae and Cursor always use `observed`. Explicit
Add callers that do not supply source information leave this metadata absent;
an unlabelled message in a mixed-source request is `unspecified`.

Buffering, chunking, and retries preserve message times and their sources.
Fragments of the same original message retain the same time; equal or
out-of-order supplied timestamps are not rewritten to impose artificial order.
An Add may contain multiple Turns, and one Turn may span multiple Adds. This
does not add Session/Turn fields to Search or reconstruct timestamps missing
from previously uploaded data.

### Automatic writeback redaction

For auto, work, and dialogue, the local detector can look beyond the cutoff to
recognize a secret crossing it. The outgoing prefix stays within the message limit after
redaction, and a replacement that does not fit is omitted in full. Code
clips at its configured limit and discards an incomplete token at the cutoff.
Hashing, buffering, chunking, and dispatch use the redacted text. The detector
replaces these categories with typed placeholders:

| Category | Placeholder |
| --- | --- |
| Private keys | `[REDACTED:PRIVATE_KEY]` |
| Authorization tokens and JWTs | `[REDACTED:AUTH_TOKEN]` |
| Cookie values | `[REDACTED:COOKIE]` |
| Common API key formats | `[REDACTED:API_KEY]` |
| Credential assignments, CLI arguments, URL query values, and URL passwords | `[REDACTED:CREDENTIAL]` |
| Email addresses | `[REDACTED:EMAIL]` |
| Long numbers, including common spaces, hyphens, and parentheses | `[REDACTED:LONG_NUMBER]` |
| UUIDs, fixed-length hexadecimal strings, and high-entropy alphanumeric identifiers | `[REDACTED:OPAQUE_ID]` |

If either bounded message has no meaningful content after replacement, the
automatic writeback is skipped before network dispatch. The detector is
always active for automatic writeback, but it is not a complete
data-loss-prevention system and may miss unknown or weak-context sensitive
formats. Explicit `memorax-cli add` content and Search queries are sent as
entered and do not pass through this detector.

## Personal memory storage

User Profile and Procedure Memory are global to the user. `MEMORAX_CODE_HOME`
selects their home, defaulting to `~/.memorax-code`. User Profile lives in
`personal-memory/user-profile/preferences.md`; Procedure Memory uses direct
`personal-memory/procedure-memory/*.md` topic files under that home. They work
across repositories and non-Git workspaces. Applicability conditions may still
limit a preference or procedure to a particular task or environment.

`memorax-code user-profile <list|add|update|delete>` uses that default home or an
explicit `--home DIR`; it does not accept a repository argument. Existing
`.repo_memory` personal-memory files are ignored without migration or fallback.
Repo Memory remains repository-local.

## Skill reminder and repository maintenance

`[memory.skill_reminder].interval_turns` defaults to `5`; its environment
override is `MEMORAX_CODE_MEMORY_SKILL_REMINDER_INTERVAL_TURNS`. A positive
value controls the native skill reminder cadence for supported client
sessions, beginning with the first eligible prompt or Turn. The same interval
controls global Procedure Memory (by default on turns 1, 6, and 11). User Profile preferences are
applied on first observation and, in integrations with a native compaction
completion signal, restored with a personal-memory reminder after successful
context compaction. These local contexts remain separate from automatic
writeback content.
Cursor supplies a generic reminder at session start and uses the shared first-turn
and periodic cadence after the Backend confirms turn registration. It injects trusted User
Profile preferences on the first eligible turn and Procedure Memory with that
cadence, and its Skill can also read authorized repository memory explicitly. After
an accepted turn-start with an authorized Git worktree, Cursor schedules the
supervised missing-bundle build described below.

The repository-update fields below belong in `[memory.repo_update]`.

| Field | Environment override | Fallback |
| --- | --- | --- |
| `policy` | `MEMORAX_CODE_REPO_MEMORY_UPDATE_POLICY` | `daily` |
| `commit_threshold` | `MEMORAX_CODE_REPO_MEMORY_STALE_COMMIT_THRESHOLD` | `5` |
| `cooldown_hours` | `MEMORAX_CODE_REPO_MEMORY_UPDATE_COOLDOWN_HOURS` | `72` |

Supported policies are `every-commit`, `commit-count`, `daily`,
`pull-request`, `pull-request-or-daily`, and `adaptive`. Invalid policy values
fall back to `daily`. The `daily` policy uses `cooldown_hours` as its interval;
despite its name, it is not fixed to 24 hours. `commit_threshold` applies only
to `commit-count` and `adaptive`, so it does not bypass the default interval.

In Codex, Claude Code, CodeBuddy/WorkBuddy, DSH, OpenCode, Cursor, Qoder, and Antigravity, an eligible
prompt checks initialization when the Backend has authorized a Git worktree and
its repository has no shared baseline. Backend or workspace-authority failures
skip the attempt. Trae reads through the shared Skill but has no automatic worker.
A relevant repo-read can check maintenance after reading an existing baseline;
commits, merges, and elapsed time do not themselves start a timer or Agent.

One baseline lives under `$MEMORAX_CODE_HOME/repo-memory-bases/<repository-key>/`.
The key comes from the canonical Git common directory, so linked worktrees share
it within one MemoraX home. Independent clones do not share it merely because
remote URLs match. All branches and detached checkouts read the same baseline
through `repo-memory resolve --repo-path PATH`, including dirty worktrees.
Existing local bundles are preserved and used only as a read fallback when no
shared baseline exists. Explicit local builds and updates do not publish shared
memory or participate in automatic per-worktree maintenance.

Both initial builds and updates target only the local `refs/remotes/origin/HEAD`
commit (for example, the locally known `origin/main`). There is no fetch, remote
discovery, branch-name guess, or additional configuration entry. Missing or
unresolvable refs skip automatic maintenance. Any worktree can trigger the job;
it need not be clean or checked out on the default branch. Normal fetch/pull
workflows must first make newly merged mainline commits available locally.

This local snapshot selection preserves the existing Build and Update collection
flow. When enabled by the history policy and provider access is available, the
packaged collector and delta detector still use `gh`/`glab` to retrieve remote
PR, MR, and issue evidence, including branch and commit metadata. Provider
collection does not refresh Git refs or change the selected source snapshot.

The update policy compares the last successful shared commit with that target
and uses the shared publication time, falling back to PROFILE time for legacy
records. The default requires new mainline commits and at least 72 hours since
the last successful publication. More commits do not trigger an earlier update;
without new commits, elapsed time alone does not trigger one. Explicit policy
and interval settings continue to override these defaults. Feature-only commits
and local file changes do not count. Ordinary file deletions, moves, dependency
edits, or large diffs do not automatically
invalidate the map or prohibit incremental updates. An incompatible mainline
history defers automatic update for explicit recovery; readers may still use
supported historical guidance while verifying current source. Repeated attempts
against the same baseline wait for the configured cooldown after dispatch,
including failure and unclaimed native tasks; initial-build retries use 24 hours.

Only when a job is needed, the supervisor creates a private local Git clone at
the fixed target commit under `repo-memory-jobs/<job-id>/source/`. It shares local
objects and does not register a worktree, move user branches, or access Git remotes.
The existing collector and Agent build/update workflow operate in that snapshot.
The Agent reviews affected Wiki pages and enabled history resources. Source and
artifact validation precede publication: `baseline.json` atomically points to
one immutable `versions/<version-id>/.repo_memory` directory. A newer local mainline
commit during execution is allowed if the authored target is still its ancestor.
Failures leave the shared record unchanged. Terminal jobs remove the temporary
source snapshot; published versions are retained without automatic pruning.

Readers resolve once and hold that version throughout retrieval. They use the
map for navigation and verify relevant current files, including uncommitted
changes. Branch divergence and diff size do not trigger another build or copy.
There are no per-worktree borrowed records or fingerprint refreshes. Old local
files and personal sidecars remain untouched. Update all clients together;
older installed runtimes retain their previous local maintenance behavior.

Supervised Repo Memory builds and updates request `medium` reasoning effort
where the native runner exposes a task-scoped control:

- Codex passes `--config 'model_reasoning_effort="medium"'` to `codex exec`.
- Claude Code and CodeBuddy/WorkBuddy pass `--effort medium` to their print
  runners. The installed CLI must support this flag. Claude Code also passes
  a per-process `--settings` override setting `env.CLAUDE_CODE_EFFORT_LEVEL`
  to `medium`, because that environment setting takes precedence over `--effort`.
- OpenCode's plugin checks the resolved background model's native variants,
  including when using a temporary fallback server. It selects `medium` only
  when that variant exists and leaves provider-specific parameter mapping to
  OpenCode. Otherwise, or if model metadata cannot be read, it preserves the
  native model and agent defaults, including any selected variant.
- DSH's managed headless Profile and Cursor's and Qoder's inherited-model subagents retain
  their native reasoning settings. Their current integration paths do not
  expose an independent per-task effort override. Trae has no automatic runner.

These overrides leave model selection to the native client and do not modify
user configuration or foreground conversation settings. Model support and
native client handling determine the effective effort; `medium` is not a fixed
token budget. Explicit foreground Skill execution keeps the foreground agent's
settings.

CodeBuddy/WorkBuddy repository jobs run the headless client under a bounded
worker. `MEMORAX_CODE_REPO_MEMORY_JOB_TIMEOUT_MS` sets the client execution
limit (default `600000` ms); `MEMORAX_CODE_REPO_MEMORY_JOB_KILL_GRACE_MS` sets
the grace period before the worker force-terminates a client that ignores
`SIGTERM` (default `5000` ms). A timeout is recorded as
`codebuddy_timeout` (or `<runner>_timeout`) in the job state, so a stalled
headless client cannot leave an active job and repository marker indefinitely.

A relevant repo-read runs supervised maintenance in the background-capable
client integrations. The configured policy may select a build, update, or
no-op. DSH maintenance requires an enabled, managed Profile that includes
`@deepseek-ai/dsh-headless`. OpenCode executes the job through its active local
server. Desktop-only installations do not require a standalone `opencode`
executable in `PATH`. Trae users can invoke the Skill explicitly, but Trae is
not an automatic maintenance runner. Cursor uses its managed native background
subagent for both initial build and read-triggered maintenance. No standalone
Cursor CLI, additional SDK, or CLI authentication is required; legacy
`MEMORAX_CODE_CURSOR_AGENT_COMMAND` and `CURSOR_AGENT_COMMAND` overrides no longer
select a Repo Memory runner. The subagent inherits the Cursor model and normal
tool permissions, so Cursor may ask for command approval.
Qoder uses its own managed native background subagent and helper, inherits the
session model and normal tool permissions, and needs no Qoder CLI installation
or login.

Antigravity uses `invoke_subagent` with the exact `TypeName`, `Role`, and
`Prompt` supplied by the managed helper. The native client controls tool approval.

The Cursor, Qoder, and Antigravity helpers return a delegation only for a newly reserved job. The child
claims that job before entering the shared build/update workflow and finalizes
it through local snapshot and bundle checks. Repository jobs deduplicate across
clients using the shared marker. Requested and claimed tasks are not completed
jobs; an expired or replaced claim cannot finalize. If a finish helper stops
during validation, the child can retry finish or abort with the same claim
capability. Retrying reruns validation; only one terminal result is accepted,
and a late validator cannot overwrite an abort or replacement. The bounded lease
does not terminate a native task or guarantee progress while the client is closed. Native
subagent sessions and simulated completion notifications do not enter automatic
Add. Parent conversation content retains its ordinary writeback rules.

## Default Search/Add diagnostics

Failed explicit `memorax-cli search` and `memorax-cli add` commands attempt to
save a content-free diagnostic by default, independently of Debug logging and
client trace settings. Successful commands and `memorax-cli status` do not
create these records. There is no diagnostic enablement setting.

Records are created only on failure under:

```text
$MEMORAX_CODE_HOME/runtime/diagnostics/<diagnostic-id>.json
```

The command returns the diagnostic ID and, when saved, its file path. On POSIX
systems, new diagnostic files use mode `0600` and diagnostic directories are
created or tightened to `0700`; Windows uses the current user's filesystem
ACLs. Each successful write attempts to retain the newest 1000 records from
the last 30 days. Cleanup is best-effort and runs when a record is written,
not on a background schedule.

Records retain operational metadata and safe error details, excluding queries,
Add text, response bodies, credentials, and raw local paths. See
[Search/Add recovery](troubleshooting.md#memorax-search-add-or-scope-fails) for
interpreting the output or a diagnostic-storage failure.

## Diagnostic inspection

`memorax-code status` adds the latest three valid retained failure records to its
human summary and JSON `diagnostics` field. Historical failures do not indicate
whether a problem is still active and never change the current status result or
exit code. Failure to read history is reported separately.

`memorax-code logs --diagnostics` lists the latest five valid records;
`--limit N` accepts 1 through 1000. `memorax-code logs --id <diagnostic-id>`
reads one retained record by its exact ID. `--id` and `--limit` each select
diagnostic mode without requiring `--diagnostics`, but cannot be combined.
Add `--json` for the structured projection. Plain `memorax-code logs` continues
to show Backend logs.

Queries use `--home DIR`, then `MEMORAX_CODE_HOME`, then the default home.
They do not require a running Backend or enabled Debug/trace. Lists inspect at
most the newest 1000 candidate records within 30 days; ID lookup can find an
older record if write-time retention has not removed it. Inspection creates no
files and never performs retention cleanup. Unreadable or invalid records are
reported separately from valid results. An empty directory is a successful empty
query. Directory-read or ID-lookup failure returns exit code 1; invalid query
arguments return 2. A list that skips invalid or unreadable files still returns
0 with `skipped` and the first `errorCode` (and known `systemCode`), so inspect
these fields before treating its results as complete. See [reading and sharing a diagnostic](troubleshooting.md#read-and-share-a-diagnostic).

## Hook and automatic-writeback diagnostics

Known Hook execution, Backend delivery, completed-turn validation, and final
automatic Add failures attempt to save content-free records in the same
[diagnostic directory](#default-searchadd-diagnostics), with the same permissions
and retention. Debug and trace do not need to be enabled. Hook reporting remains
silent and preserves existing return values, exit behavior, and conversation
context. Diagnostic-storage failure cannot turn a successful Hook or writeback
into a failure.

The Hook sender records transport and non-success HTTP responses; the Backend
records known failures after a valid command reaches its native-content or
writeback handling. Automatic Add records a terminal failure after the existing
retry policy finishes, rather than recording every retry. Disabled writeback,
normal buffering, duplicate handling, interruption, and empty eligible content
do not create failure records. Cursor keeps bounded diagnostic keys in its
private session state to suppress repeated reports for the same operation, Turn,
and reason across Hooks and Backend restarts. Native classification failures
before registration are deduplicated by session and reason, including across
new Turns; this diagnostic-only state does not register a Turn or bind a workspace.
This is best-effort when local
storage is unavailable and does not alter writeback authority or consume pending
content. Other clients do not persist deduplication keys. Records describe
observed failures; their absence does not prove that a Hook ran or that MemoraX
accepted a turn. See
[background failure recovery](troubleshooting.md#hook-ran-but-automatic-writeback-is-missing).

Cursor automatic-writeback database reads are quiet while matching content is
still being persisted. If the bounded retry window ends without an exact native
match, the Backend writes one `CURSOR_NATIVE_CONTENT_TIMEOUT` record and retains the
pending Turn metadata. A later matching completion Hook, or the final exact read
before a new prompt replaces that Turn, can still enqueue it if the exact native
content becomes available. A Backend restart alone does not extend the retry
deadline. Non-retryable database, correlation, native-format, or workspace
failures are recorded when observed. Compaction reads have no background retry;
their unavailable baseline or restoration reads are recorded at the failed Hook.

## Backend lifecycle diagnostics

Failed Backend reports from `memorax-code start`, `stop`, and `restart` use
the same [diagnostic storage and retention](#default-searchadd-diagnostics),
independently of Debug and trace settings. Each CLI command result writes at
most one Backend record; the Backend service itself does not write these
diagnostics.
`MEMORAX_CODE_BACKEND_SUPPRESS_GUIDANCE=1` does not suppress the default diagnostic.

Client deployment failures have separate records. Lifecycle JSON includes
`clientFailures`, with the affected client, safe failure details, and diagnostic
ID for each failed client. A successful Backend result remains successful even
when client integration fails. Adapters supply the evidence; the CLI writes the
records. See [client deployment recovery](troubleshooting.md#client-deployment-fails)
and [Backend recovery](troubleshooting.md#backend-does-not-start).

Hook execution and automatic writeback use their existing reporting paths.
`status`, `logs`, `token`, and `uninstall` do not create these default lifecycle
records; `status` and `logs` remain separate inspection commands.

Setup also reports configuration, secure credential, local readiness, and
completion-record failures by default. Setup-owned records have
`source: "memorax-code-setup"`, with `operation: "setup"` for setup failures or
`operation: "client.setup"` for client deployment failures detected by setup.
They share the storage, permissions, and retention policy above.
Setup reuses an existing Backend or client deployment diagnostic ID instead of
producing a duplicate record.
Configuration details include the failed write stage and `configState`; neither
configuration content nor credential or device identity values are retained.
See [setup recovery](troubleshooting.md#setup-does-not-complete).

## Update diagnostics

Foreground and background updates, including npm package retirement and
restoration, report failures without requiring Debug. Update-owned records use
`source: "memorax-code-update"` and the same storage, permissions, and retention
above. There is no additional enablement setting. Failed registry version checks,
npm installation, transition state operations, Backend retirement, restoration,
verification, and completed-state consumption retain their own stage.

When a child command has already recorded a Backend, client, or setup failure,
the update process reuses that diagnostic ID. A separate recovery failure retains
`recoveryErrorCode`, `recoveryStage`, and an available `recoverySystemCode` without
replacing the original failure. Records contain neither native command output
nor configuration or response content. See
[update recovery](troubleshooting.md#npm-package-transition-fails).

## Local traces

`[trace.codex]`, `[trace.claude]`, `[trace.dsh]`, `[trace.opencode]`,
`[trace.codebuddy]`, `[trace.workbuddy]`, `[trace.trae]`, `[trace.cursor]`, `[trace.qoder]`, and `[trace.antigravity]` support the same fields:

| Field | Codex environment | Claude environment | DSH environment | OpenCode environment | CodeBuddy CLI environment | Trae environment | Fallback |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `enabled` | `MEMORAX_CODE_CODEX_TRACE_ENABLED` | `MEMORAX_CODE_CLAUDE_TRACE_ENABLED` | `MEMORAX_CODE_DSH_TRACE_ENABLED` | `MEMORAX_CODE_OPENCODE_TRACE_ENABLED` | `MEMORAX_CODE_CODEBUDDY_TRACE_ENABLED` | `MEMORAX_CODE_TRAE_TRACE_ENABLED` | `true` |
| `capture_content` | `MEMORAX_CODE_CODEX_TRACE_CAPTURE_CONTENT` | `MEMORAX_CODE_CLAUDE_TRACE_CAPTURE_CONTENT` | `MEMORAX_CODE_DSH_TRACE_CAPTURE_CONTENT` | `MEMORAX_CODE_OPENCODE_TRACE_CAPTURE_CONTENT` | `MEMORAX_CODE_CODEBUDDY_TRACE_CAPTURE_CONTENT` | `MEMORAX_CODE_TRAE_TRACE_CAPTURE_CONTENT` | `true` |
| `retention_days` | `MEMORAX_CODE_CODEX_TRACE_RETENTION_DAYS` | `MEMORAX_CODE_CLAUDE_TRACE_RETENTION_DAYS` | `MEMORAX_CODE_DSH_TRACE_RETENTION_DAYS` | `MEMORAX_CODE_OPENCODE_TRACE_RETENTION_DAYS` | `MEMORAX_CODE_CODEBUDDY_TRACE_RETENTION_DAYS` | `MEMORAX_CODE_TRAE_TRACE_RETENTION_DAYS` | `7` |
| `max_event_chars` | `MEMORAX_CODE_CODEX_TRACE_MAX_EVENT_CHARS` | `MEMORAX_CODE_CLAUDE_TRACE_MAX_EVENT_CHARS` | `MEMORAX_CODE_DSH_TRACE_MAX_EVENT_CHARS` | `MEMORAX_CODE_OPENCODE_TRACE_MAX_EVENT_CHARS` | `MEMORAX_CODE_CODEBUDDY_TRACE_MAX_EVENT_CHARS` | `MEMORAX_CODE_TRAE_TRACE_MAX_EVENT_CHARS` | `20000` |
| `max_file_bytes` | `MEMORAX_CODE_CODEX_TRACE_MAX_FILE_BYTES` | `MEMORAX_CODE_CLAUDE_TRACE_MAX_FILE_BYTES` | `MEMORAX_CODE_DSH_TRACE_MAX_FILE_BYTES` | `MEMORAX_CODE_OPENCODE_TRACE_MAX_FILE_BYTES` | `MEMORAX_CODE_CODEBUDDY_TRACE_MAX_FILE_BYTES` | `MEMORAX_CODE_TRAE_TRACE_MAX_FILE_BYTES` | `52428800` |

WorkBuddy uses the corresponding `MEMORAX_CODE_WORKBUDDY_TRACE_*` variables,
falling back to the older `MEMORAX_CODE_CODEBUDDY_TRACE_*` variables when absent.
When `[trace.workbuddy]` is absent, its configuration inherits the older
`[trace.codebuddy]` settings so existing trace preferences survive migration.
Cursor uses the corresponding `MEMORAX_CODE_CURSOR_TRACE_*` environment variables.
Qoder and Antigravity use `MEMORAX_CODE_QODER_TRACE_*` and
`MEMORAX_CODE_ANTIGRAVITY_TRACE_*`, respectively. Native transcripts stay local.

Depending on the enabled client capabilities, content capture can include
prompts, responses, recalled memory, writeback content, reminder text, and
local paths. Set `capture_content=false` for
metadata-only local traces, or `enabled=false` to stop a client's event capture.
Trace files stay under `$MEMORAX_CODE_HOME`; MemoraX Code has no trace upload,
export, or public collector.

The current-turn records remain available when event capture is disabled.
They contain client, Session and Turn identity, workspace/native paths, and
Turn status needed for CLI workspace association and exact recovery. They do
not contain prompts, responses, or memory content. Session checks and freshness
rules still apply, and inactive session directories remain subject to retention
cleanup. Disabling event capture does not erase previously retained events.

Changes to trace settings in `config.toml` apply to subsequent events, including
re-enabling capture. Environment overrides still require restarting the process
that inherited them.

DSH trace contains only normalized lifecycle and memory-operation events. Its
native Session Event Log and raw events remain local to DSH; MemoraX Code does
not copy that log into trace.

Trae trace contains only normalized lifecycle and memory-operation events from
the validated Hook pair. Trae does not expose a raw Session authority for
MemoraX Code to copy.

Cursor trace records normalized Hook and memory-operation events. Its native
database remains Cursor-owned and is read only; private writeback state retains
database and optional transcript paths, native identity, reference/digest
boundaries, scope, and retry deadlines. These records do not retain QA text.

## Backend runtime settings

Backend connection and process authority is not stored in `config.toml`.
Common operator settings are:

| Environment | Purpose |
| --- | --- |
| `MEMORAX_CODE_HOME` | Select the state and configuration root |
| `MEMORAX_CODE_AUTO_UPDATE` | Set to `false` before starting or restarting the managed Backend to disable its automatic-update scheduler; see [update behavior](#setup-automatic-update-and-package-transition-state) |
| `MEMORAX_CODE_BACKEND_URL` | Override the Backend URL for one command or Hook |
| `MEMORAX_CODE_BACKEND_HOST` / `MEMORAX_CODE_BACKEND_PORT` | Select the managed bind; default `127.0.0.1:8787` |
| `MEMORAX_CODE_BACKEND_TOKEN` | Supply a transient Backend token |
| `MEMORAX_CODE_BACKEND_MODE` | Select explicit local or server behavior |
| `MEMORAX_CODE_BACKEND_ALLOW_EXTERNAL` | Allow an explicitly intended non-loopback bind |
| `MEMORAX_CODE_BACKEND_LOOPBACK_AUTH` | Control token use on loopback |
| `MEMORAX_CODE_BACKEND_LOG` | Override the managed Backend log path |

External binds fail unless explicitly allowed and protected by a Backend
token. Persistent connection, token, and PID records live under
`$MEMORAX_CODE_HOME/runtime/backend/`; do not hand-edit them.

## Failure behavior and diagnostics

- Missing `config.toml` is treated as an empty configuration and can be seeded
  on startup.
- Malformed TOML, a non-table root, or invalid `[clients]` types block
  lifecycle mutations before adapters or processes are changed.
- Ordinary memory and trace readers use safe fallbacks when the file cannot be
  read or parsed; memory readers may also warn. Unsupported field types are
  ignored.
- Targeted configuration updates preserve unrelated and unknown TOML content.
- Setup writes completion only after Backend, client, and effective local
  MemoraX configuration checks succeed. These checks do not authenticate a
  remote Search/Add request; a completion-write failure can leave the Backend
  running while setup remains incomplete.
- Invalid or unsupported Backend runtime records fail closed instead of
  silently falling back to `127.0.0.1:8787`.

Use these commands before editing state manually:

```sh
memorax-code status
memorax-code status --json
memorax-cli status
memorax-cli status --json
memorax-code-codex doctor
memorax-code-claude doctor
memorax-code status --clients dsh
memorax-code-opencode doctor
memorax-code-codebuddy status --json
memorax-code-trae status --json
memorax-code-cursor status --json
memorax-code-qoder status --json
memorax-code-antigravity status --json
```

The status commands do not print the MemoraX API key or Backend token.


## Server-side Helpful evaluation

Search sends optional `coding_session: {client, session_id}` from its verified native
TraceContext. It uses the same native session ID as Add's archive attachment, normalizes
`claude` to `claude-code`, and supports codex, claude-code, opencode, codebuddy and workbuddy.
It omits the locator for unsupported or unresolved native context; local paths and turn
metadata are not sent in this field. No locator is invented from a CLI run or workspace.
The server registers eligible Search results and, after a configurable delay (default
one hour), reads the corresponding OSS archive to build Helpful evaluation windows.
Add continues to upload `coding_context` but does not directly trigger evaluation.
The existing `coding_sessions.enabled` setting controls whether that attachment is available.
There is no client Helpful switch or window-size configuration. Search returns `search_id`
before its result body, and tool-output redaction preserves valid UUID values under that exact key.
User messages, tool arguments, credentials, and unrelated identifiers retain their existing redaction.
The server can join complete consecutive N through N+2 native Turns across archived batches
within the same authenticated account, project, business user and session. Turns 7 and 8
can use later uploads; if they are still missing at the delayed read, evaluation ends.
Missing, truncated, conflicting or unreadable evidence is skipped, not negative feedback.
Search/Add receipts do not confirm evaluation, and process restarts may lose delayed tasks.
