# MemoraX Work

[简体中文](./README.zh.md)

Save a project decision and find it in a later coding session in the same workspace. The plugin contains an on-demand skill. It ships no hooks, background capture, MCP servers or bundled credentials.

## Prerequisites and data

Use a trusted local project, a client with terminal access, Node.js 20 or later and the public MemoraX Code CLI. The package must be able to reach MemoraX. The CLI sends the selected project summary, reason or search query to the service under your configured workspace identity. Keep sensitive content out of requests. See the [privacy notice](https://www.memoraxai.com/privacypolicy/).

Use Node.js 20 or later. Check `memorax-cli --help` in the client environment and reuse your installation. Only if missing, run `npm install -g @memorax/memorax-code`. Never downgrade a shared CLI. Lightweight use requires a CLI that lists `--lightweight` (0.1.31 or later).

Skip setup if connected. To connect an existing account for manual use, run `memorax-code setup --lightweight` in a private terminal. Verify locally with `memorax-cli --lightweight status --config-only --json`. This needs no preparation script, starts no Backend and leaves existing managed integrations unchanged. Enter credentials only at the local prompt.

In the trusted project, use one account throughout. Check the workspace, Search, manual Add and writeback settings. Keep status output private.

- Lightweight, including when both accounts are configured — use `memorax-cli --lightweight status`, `memorax-cli --lightweight search` and `memorax-cli --lightweight add`.
- Regular account only or explicitly selected — keep `memorax-cli status`, `memorax-cli search` and `memorax-cli add`. Omit `--lightweight` in the examples. Never switch accounts on failure.

Guests need the regular `memorax-code setup` flow. Full setup may enable other integrations and automatic writeback. Review [configuration](https://github.com/memorax-ai/memorax-code/blob/main/docs/configuration.md) first.

## Install this folder

- Copilot CLI — from the repository root, run `copilot plugin install ./plugins/memorax-work`. From the `plugins/` directory, use `copilot plugin install ./memorax-work`. You can also pass the absolute path to the folder containing `plugin.json`. Check `copilot plugin list`, then start a fresh session.
- Kiro IDE — open Powers, choose Add Custom Power → Import power from a folder, and select the folder containing plugin.json. Confirm the power is installed. For a public release, use the corresponding GitHub folder URL.

## Verify

1. Ask “Use MemoraX Work to save our decision to export invoices as UTF-8 for the legacy importer.” Review the proposed terminal action and its response.
2. Start a new chat in the same project. Ask “Use MemoraX Work to look up our invoice export encoding and why we chose it.”
3. Check that an actual lookup ran. A missing CLI, blocked command or connection problem must be resolved before the memory can be retrieved. Use the selected account’s status command locally for diagnosis. Keep the output private.

## Remove

Use `copilot plugin uninstall memorax-work` for a direct local install, or select the installed power in Kiro and remove it. Removing the plugin leaves the shared CLI, account and previously stored memories intact.

[MemoraX Work](https://work.memoraxai.com/) · [Source and support](https://github.com/memorax-ai/memorax-code/issues) · MIT
