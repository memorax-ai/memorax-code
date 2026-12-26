# MemoraX Work

Save a project decision and find it in a later coding session in the same workspace. The plugin contains an on-demand skill. It ships no hooks, background capture, MCP servers or bundled credentials.

## Prerequisites and data

Use a trusted local project, a client with terminal access, Node.js 20 or later and the public MemoraX Code CLI. The package must be able to reach MemoraX. The CLI sends the selected project summary, reason or search query to the service under your configured workspace identity. Keep sensitive content out of requests. See the [privacy notice](https://www.memoraxai.com/privacypolicy/).

If already connected, keep your existing installation. Otherwise, in a terminal in the environment where the client runs, follow the [official setup guide](https://github.com/memorax-ai/memorax-code#quick-start).

```sh
npm install -g @memorax/memorax-code
memorax-code setup
```

Setup can detect and enable integrations for other supported agents, including automatic writeback. Review the [configuration options](https://github.com/memorax-ai/memorax-code/blob/main/docs/configuration.md) before setup. Use `memorax-code setup --existing-account` instead for an existing account. Never put API keys in chat, a plugin or a project file. An administrator can run an already configured backend with `memorax-code start --clients none` in an isolated environment without managing other clients.

## Install this folder

- Copilot CLI — from its parent directory run `copilot plugin install ./copilot` or use the absolute path to the folder containing plugin.json. Check `copilot plugin list`, then start a fresh session.
- Kiro IDE — open Powers, choose Add Custom Power → Import power from a folder, and select the folder containing plugin.json. Confirm the power is installed. For a public release, use the corresponding GitHub folder URL.

## Verify

1. Ask “Use MemoraX Work to save our decision to export invoices as UTF-8 for the legacy importer.” Review the proposed terminal action and its response.
2. Start a new chat in the same project. Ask “Use MemoraX Work to look up our invoice export encoding and why we chose it.”
3. Check that an actual lookup ran. A missing CLI, blocked command or connection problem must be resolved before the memory can be retrieved. Use `memorax-cli status` locally for diagnosis. Keep the output private.

## Remove

Use `copilot plugin uninstall memorax-work` for a direct local install, or select the installed power in Kiro and remove it. Removing the plugin leaves the shared CLI, account and previously stored memories intact.

[MemoraX Work](https://work.memoraxai.com/) · [Source and support](https://github.com/memorax-ai/memorax-code/issues) · MIT
