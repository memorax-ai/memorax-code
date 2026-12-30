# MemoraX Work for Codex

English · [简体中文](./README.zh.md)

Recall a decision from an earlier session or save one project rule you choose.
The model already running in Codex selects Skills from the request. Selection is
optional. You can also invoke each Skill directly.

## Install

Use local Codex with `codex plugin` support on macOS and Node.js 20+.
If the managed Codex adapter is enabled, use a separate Codex environment to
avoid handling a request twice. Keep this checkout in place and run these
commands from the repository root.

```sh
codex plugin marketplace add "$PWD"
codex plugin add memorax-work@memorax-plugins
```

## Connect your account

Use a MemoraX account and a stable `@memorax/memorax-code` CLI `>=0.1.31`
with numeric `memoraxCode.lightweightAuth` equal to 1, the lightweight account
module and both command entrypoints. The plugin skips prereleases, incompatible
protocols and incomplete installations.

It prefers the highest compatible release in
`~/.memorax-work/cli-lightweight-<version>/` with a matching package version,
then checks the current Node installation and nvm for global packages.
The plugin ships separately from the CLI. Reuse a compatible installation
without downgrading. If needed, install a published compatible release in a new
prefix from your own terminal. This example uses the minimum version.

```sh
npm install --global --prefix "$HOME/.memorax-work/cli-lightweight-0.1.31" --ignore-scripts @memorax/memorax-code@0.1.31
```

For a newer release, change both version numbers together. Stop if no
compatible release is available. Leave existing installation directories intact.

Ask Codex how to connect MemoraX and run the suggested absolute command in
your own terminal, or run `node connect.mjs` from the plugin directory. With
your consent, the official CLI runs `memorax-code setup --lightweight` and a
read-only connection check. On success it stores **plaintext credentials** in
the private file `~/.memorax-code/lightweight/config.toml`. Enter them only
in the official CLI prompts. Keep them out of chat, command arguments and
screenshots. The plugin does not read your key.

Use `node connect.mjs --replace` to change the lightweight account. This
plugin starts no background service or lifecycle Hooks and leaves automatic
writeback off. Existing managed installations keep their settings.

## Verify

From the plugin directory, run
`node skills/recall-project-memory/scripts/recall.mjs --version` to identify
the selected CLI, then `node connect.mjs --check` for a read-only check.
An authentication failure stops the operation without switching accounts.

- In a test project, try “Save our two-reviewer release rule to MemoraX once.
  I authorize sending just that decision.” Acceptance can precede indexing.
  If the outcome is uncertain, avoid submitting it again.
- Open a new conversation at the same project root and ask “What did we agree
  about release reviews?” Authorize external lookup for this project first.
- To select a Skill directly, use `$memorax-work:recall-project-memory` or
  `$memorax-work:save-project-memory`.

## Remove

Run the second command only if no other plugins use this marketplace.

```sh
codex plugin remove memorax-work@memorax-plugins
codex plugin marketplace remove memorax-plugins
```

Removal leaves the CLI, lightweight profile and remote records in place.
Keep the shared `~/.memorax-code` directory intact.

## Data and support

With permission for external lookup, a question that depends on project
history can trigger a short `dialogue` search without mentioning MemoraX.
An explicit save sends one selected `work` record. The service may also
receive account, project and session identifiers. Non-Git folders with the
same name can share a scope. Use only authorized data. The plugin does not
upload whole conversations or send project files during connection checks.

[Website](https://work.memoraxai.com/) · [Support](https://www.memoraxai.com/aboutus/) · [Privacy](https://www.memoraxai.com/privacypolicy/) · [Terms](https://www.memoraxai.com/termsofservice/)

MIT license.
