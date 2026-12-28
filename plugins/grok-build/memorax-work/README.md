# MemoraX Work for the Grok Build Agents window

[简体中文](./README.zh.md)

Save or retrieve decisions only on explicit request. The startup reminder reads no chat history and uploads nothing. Confirm the project and text before the first request. The client controls terminal approval.

## Install and remove

Copy the entire `memorax-work` folder into `~/.cursor/plugins/local/`, including `.cursor-plugin/plugin.json`. Enable local plugin imports and restart or run `Developer: Reload Window`. Check the skill, agent and startup Hook in Customize. To uninstall, move this plugin folder out and reload.

This entry point uses `sessionStart` and `additional_context` without reading Cursor’s managed state. Cursor and the Agents window share a discovery path. Use separate profiles when testing both and keep a single folder of this name in each. The standalone Grok terminal uses different Hooks and needs a separate variant. Install only one variant per environment. [Plugin imports](https://docs.grok.com/build/agents-window/plugins) · [Window Hooks](https://docs.grok.com/build/agents-window/hooks)

## Connect the CLI

If already connected, run `memorax-cli status` in the trusted Git project and check the workspace, Search, manual Add and automatic writeback. Existing managed integrations keep their own settings. Use a separate, empty profile for manual-only operation.

Use Node.js 20 or later. Check `memorax-cli --help` in the client environment and reuse a compatible installation. Only if the CLI is missing, install it with `npm install -g @memorax/memorax-code`. A separate profile still shares the global executable. Do not downgrade it when adding this plugin.

For a new manual-only profile on macOS or Linux, run the helper once in this plugin directory before first setup.

```sh
node ./scripts/prepare-manual.mjs
```

The offline helper writes only to an empty `~/.memorax-code` or absolute `MEMORAX_CODE_HOME`. It turns off the 11 managed integrations and automatic writeback while keeping explicit Add available. If it refuses, stop and inspect the existing configuration. Do not clear the directory.

For an existing account, run `memorax-code setup --existing-account`. Guests can run `memorax-code setup` instead. Enter credentials only in the local CLI. Restart the terminal and client, then check `memorax-cli status` again in the project. For manual-only use, confirm the workspace is bound, Search and Add are enabled and automatic writeback is off. If they differ, check the [configuration guide](https://github.com/memorax-ai/memorax-code/blob/main/docs/configuration.md#writeback-and-explicit-add). The global kill switch also disables manual Add.

An approved lookup or save sends the query or summary and project identity to your configured MemoraX service. Keep secrets, private data and source files out of requests. After a timeout, rate limit or permission error, check the receipt or look up the decision before considering a retry. [Privacy notice](https://www.memoraxai.com/privacypolicy/)

## Verify

1. In project A, ask “Use MemoraX Work to save our decision to export as UTF-8 for the legacy importer.” Review the proposed summary and check the receipt. A queued request may still be indexing.
2. In a new session in A, ask “Use MemoraX Work to look up our export encoding and the reason.” Repeat in project B with a different repository name. Check both workspace identities. B should not return A’s decision.
3. After disabling or removing the plugin, verify it no longer loads. Other integrations, the shared CLI and stored memories remain in place.
