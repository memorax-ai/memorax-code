# MemoraX Work for Hermes Agent

[简体中文](./README.zh.md)

Use a dedicated local profile with [Hermes Agent 1.1.1 or later](https://github.com/NousResearch/hermes-agent/releases/tag/v1.1.1). The plugin keeps your current memory provider. Enable `recall` to show a local reminder for a marked query. It defaults to off. The plugin never runs the CLI, sends a query or saves a decision. You run those commands in a terminal.

## Prepare a dedicated connection

1. Start in a trusted Git repository. Use Node.js 20 or later for the CLI. Check `memorax-cli --help` and reuse the installed version. Only if it is missing, run `npm install -g @memorax/memorax-code`. Do not downgrade a shared installation.
2. Set `HERMES_HOME` to the absolute path of this profile (default `~/.hermes`). If the dedicated connection exists, skip creation and check its status below. Never link, overwrite or share another profile’s connection.
3. Lightweight use requires `--lightweight` in `memorax-cli --help` (0.1.31 or later). Set these variables in a dedicated Hermes terminal. Skip setup if already connected. Only for a new lightweight connection, use an existing account at the private prompt. This starts no Backend and leaves other clients unchanged.

```sh
export HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
export MEMORAX_CODE_HOME="$HERMES_HOME/memorax-work-cli"
```

For a new lightweight connection run `memorax-code setup --lightweight`, then verify locally with `memorax-cli --lightweight status --config-only --json`. Keep this dedicated home for every command.

In the trusted project, use one account throughout. Check the workspace, Search, manual Add and writeback settings. Keep status output private.

- Lightweight, including when both accounts are configured — use `memorax-cli --lightweight status`, `memorax-cli --lightweight search` and `memorax-cli --lightweight add`.
- Regular account only or explicitly selected — keep `memorax-cli status`, `memorax-cli search` and `memorax-cli add`. Omit `--lightweight` in the examples. Never switch accounts on failure.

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
MEMORAX_CODE_HOME="$HERMES_HOME/memorax-work-cli" memorax-cli --lightweight search --query 'Which export encoding did we choose?'
```

To save, review the text and reason, replace the example with your decision and run it once.

```sh
MEMORAX_CODE_HOME="$HERMES_HOME/memorax-work-cli" memorax-cli --lightweight add --memory 'Use UTF-8 for exports.' --type procedural --reason 'Support the legacy importer.'
```

Check the CLI receipt. A queued request may still be indexing. If the result is uncertain, verify with a separate search before considering another write.

## Privacy

The plugin checks profile settings, the Git marker and the connection directory locally. Manual commands send the selected text and associated account, project and session metadata to your configured service. Arguments may be visible locally. Exclude secrets, private data and source files. [Privacy notice](https://www.memoraxai.com/privacypolicy/)

## Remove

Remove the entry from `plugins.enabled`, exit the session and stop or restart the profile before moving the plugin folder out. Manage the dedicated CLI configuration, local credentials and stored memories separately.
