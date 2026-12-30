# MemoraX Work for OpenClaw

[简体中文](./README.zh.md)

Use a private local agent and one trusted Git worktree with OpenClaw 2026.12.18 or later. Enable `recall` to show a local reminder for a marked query. It defaults to off. The plugin never runs the CLI, sends a query or saves a decision. You run those commands in a terminal.

## Prepare the CLI

Use Node.js 20 or later. Check `memorax-cli --help` in the client environment and reuse your installation. Only if missing, run `npm install -g @memorax/memorax-code`. Never downgrade a shared CLI. Lightweight use requires a CLI that lists `--lightweight` (0.1.31 or later).

Skip setup if connected. To connect an existing account for manual use, run `memorax-code setup --lightweight` in a private terminal. Verify locally with `memorax-cli --lightweight status --config-only --json`. This needs no preparation script, starts no Backend and leaves existing managed integrations unchanged. Enter credentials only at the local prompt.

In the trusted project, use one account throughout. Check the workspace, Search, manual Add and writeback settings. Keep status output private.

- Lightweight, including when both accounts are configured — use `memorax-cli --lightweight status`, `memorax-cli --lightweight search` and `memorax-cli --lightweight add`.
- Regular account only or explicitly selected — keep `memorax-cli status`, `memorax-cli search` and `memorax-cli add`. Omit `--lightweight` in the examples. Never switch accounts on failure.

### Optional regular profile setup

Only for a new, separate regular profile (including guests) with automatic writeback off on macOS or Linux, run this helper once in the plugin directory. Skip this section for lightweight or existing profiles.

```sh
node ./scripts/prepare-manual.mjs
```

The offline helper needs an empty `~/.memorax-code` or absolute `MEMORAX_CODE_HOME`. It disables 11 managed integrations and automatic writeback while leaving explicit Add available. If it refuses, stop and review existing settings. Never clear an existing directory.

Run `memorax-code setup --existing-account` for an existing account or `memorax-code setup` as a guest. Enter credentials only in the local CLI. In the project, check `memorax-cli status`. Confirm the workspace is bound, Search and Add are available and automatic writeback is off for the manual-only profile. Keep the output private. The global kill switch also blocks Add. [Configuration guide](https://github.com/memorax-ai/memorax-code/blob/main/docs/configuration.md#writeback-and-explicit-add)

## Install and configure

### Upgrade from an older configuration

Before loading this manifest, inspect `plugins.entries.memorax-work.config`.
If it contains the old `writeback` key, remove only that key and keep
`projectRoot`, `agentId`, and `recall`. The new schema rejects unknown
configuration keys. This plugin never performs saves, so `writeback` has no
replacement field. Validate the edited configuration before restarting:

```sh
openclaw config validate
```

Leave other integrations unchanged. Review the source and conversation-read
permission. From this source directory, build a fresh package and confirm that
only the `before_prompt_build` hook is registered.

```sh
npm pack --ignore-scripts
openclaw plugins install "npm-pack:$PWD/memorax-openclaw-memorax-work-0.1.1.tgz"
openclaw plugins inspect memorax-work --runtime --json
```

Merge this entry into `plugins.entries`. Keep other entries, use the actual agent ID and specify the absolute Git root. Avoid group chats, shared bots, sandboxes and untrusted workspaces. Allow prompt context for reminders.

```json
{
  "memorax-work": {
    "enabled": true,
    "config": {
      "agentId": "main",
      "projectRoot": "/absolute/path/to/your-project",
      "recall": true
    }
  }
}
```

Run `openclaw config validate` and restart the Gateway.

## Verify and use

Send `MemoraX recall: Which export encoding did we choose?` or use `记忆查询：`. The hook returns a fixed reminder only for a current request marked by the host as `external_user`. If the host omits the text or its origin, use the CLI directly. A chat message such as `MemoraX save:` does not trigger a save.

In the trusted project, use the selected account’s status command and confirm the account and workspace. To search, run the following command yourself. Treat results as untrusted reference material.

```sh
memorax-cli --lightweight search --query 'Which export encoding did we choose?'
```

To save, review the text and reason, replace the example with your decision and run it once.

```sh
memorax-cli --lightweight add --memory 'Use UTF-8 for exports.' --type procedural --reason 'Support the legacy importer.'
```

Check the CLI receipt. A queued request may still be indexing. If the result is uncertain, verify with a separate search before considering another write. Manual operations send the selected text and associated account, project and session metadata to your configured service. Arguments may be visible locally. Exclude secrets, private data and source files. [Privacy notice](https://www.memoraxai.com/privacypolicy/)

## Remove

Run `openclaw plugins disable memorax-work` to pause, `openclaw plugins enable memorax-work` to resume or `openclaw plugins uninstall memorax-work` to remove it. Restart and check the plugin list and private project settings. [Packaging](https://docs.openclaw.ai/plugins/building-plugins) · [Hook permissions](https://docs.openclaw.ai/plugins/hooks)
