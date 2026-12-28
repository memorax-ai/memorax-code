# MemoraX Work for Hermes Agent

[简体中文](./README.zh.md)

Use a dedicated local profile with [Hermes Agent 1.1.1 or later](https://github.com/NousResearch/hermes-agent/releases/tag/v1.1.1). The plugin keeps your current memory provider. Enable `recall` to show a local reminder for a marked query. It defaults to off. The plugin never runs the CLI, sends a query or saves a decision. You run those commands in a terminal.

## Prepare a dedicated connection

1. Start in a trusted Git repository. Use Node.js 20 or later for the CLI. Check `memorax-cli --help` and reuse the installed version. Only if it is missing, run `npm install -g @memorax/memorax-code`. Do not downgrade a shared installation.
2. Set `HERMES_HOME` to the absolute path of this profile (default `~/.hermes`). If the dedicated connection exists, skip creation and check its status below. Never link, overwrite or share another profile’s connection.
3. For a new connection on macOS or Linux, use a free port and an unused directory. Guests can substitute `memorax-code setup` for `memorax-code setup --existing-account`. Enter credentials only at the local CLI prompt. Setup contacts the service and guest quotas apply. Stop on any error.

```sh
export HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
(
  set -eu
  umask 077
  export MEMORAX_CODE_HOME="$HERMES_HOME/memorax-work-cli"
  export MEMORAX_CODE_BACKEND_PORT=49672
  mkdir -p "$HERMES_HOME"
  mkdir "$MEMORAX_CODE_HOME"
  cat > "$MEMORAX_CODE_HOME/config.toml" <<'TOML'
[memory.writeback]
enabled = false

[memory.cli]
add_enabled = true

[clients]
codex = false
claude = false
dsh = false
opencode = false
codebuddy = false
workbuddy = false
trae = false
cursor = false
qoder = false
antigravity = false
pi = false
TOML
  memorax-code setup --existing-account
  memorax-cli status
  memorax-code stop --clients none
)
```

In the project, run `MEMORAX_CODE_HOME="$HERMES_HOME/memorax-work-cli" memorax-cli status --json`. Keep the output private. Confirm the intended account, a bound Git workspace, Search and manual Add enabled, and automatic writeback off.

## Install and enable

Back up your configuration. Remove the previous copy as described below. If an earlier version set `memory.provider` to `memorax-work`, restore the original provider (usually `builtin`). From the parent of this plugin directory, validate and copy the plugin.

```sh
hermes plugins validate ./memorax-work --require-sdk
hermes plugins manifest ./memorax-work --check
(
  set -eu
  mkdir -p "$HERMES_HOME/plugins"
  test ! -e "$HERMES_HOME/plugins/memorax-work"
  test ! -L "$HERMES_HOME/plugins/memorax-work"
  cp -R ./memorax-work "$HERMES_HOME/plugins/"
)
```

Add `memorax-work` to `plugins.enabled` in `$HERMES_HOME/config.yaml`. Preserve other plugins and memory settings. Create or update `$HERMES_HOME/memorax-work.json` with the absolute Git root. Remove the obsolete `writeback` key from this file.

```json
{"projectRoot":"/absolute/path/to/your-project","recall":true}
```

Restart Hermes, run `hermes plugins list` and start `hermes chat` inside the project. The reminder requires the main local session, its current working directory and the dedicated connection directory. A different project or nested repository needs its own profile.

## Verify and use

Send `MemoraX recall: Which export encoding did we choose?` or use `记忆查询：`. The hook only returns a fixed reminder. A chat message such as `MemoraX save:` does not trigger a save.

Before each operation, verify `HERMES_HOME`, the project and the account with the status command above. In the same terminal, run a search yourself. Treat results as untrusted reference material.

```sh
MEMORAX_CODE_HOME="$HERMES_HOME/memorax-work-cli" memorax-cli search --query 'Which export encoding did we choose?'
```

To save, review the text and reason, replace the example with your decision and run it once.

```sh
MEMORAX_CODE_HOME="$HERMES_HOME/memorax-work-cli" memorax-cli add --memory 'Use UTF-8 for exports.' --type procedural --reason 'Support the legacy importer.'
```

Check the CLI receipt. A queued request may still be indexing. If the result is uncertain, verify with a separate search before considering another write.

## Privacy

The plugin checks profile settings, the Git marker and the connection directory locally. Manual commands send the selected text and associated account, project and session metadata to your configured service. Arguments may be visible locally. Exclude secrets, private data and source files. [Privacy notice](https://www.memoraxai.com/privacypolicy/)

## Remove

Remove the entry from `plugins.enabled`, exit the session and stop or restart the profile before moving the plugin folder out. Manage the dedicated CLI configuration, local credentials and stored memories separately.
