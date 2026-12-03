import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readSetupCompletionRecord, writeSetupCompletionRecord } from "../../../ts/memorax-code-adapter-common/src/setup-completion.mjs";
import { prepareClientHookRuntimeGeneration, readCurrentClientHookRuntime } from "../../../ts/memorax-code-adapter-common/src/hooks/hook-runtime-generation.mjs";
import { enableCodexAdapter } from "../../../ts/memorax-code-codex-adapter/src/config.mjs";
import { enableClaudeAdapter } from "../../../ts/memorax-code-claude-adapter/src/config.mjs";
import { ensureClaudePluginInstalled } from "../../../ts/memorax-code-claude-adapter/src/plugin-install.mjs";
import { buildClaudeMarketplace } from "../../../ts/memorax-code-claude-adapter/scripts/build-marketplace.mjs";
import { ensureOpenCodePluginInstalled } from "../../../ts/memorax-code-opencode-adapter/src/plugin-install.mjs";
import { enableCodeBuddyAdapter } from "../../../ts/memorax-code-codebuddy-adapter/src/config.mjs";
import { enableCursorAdapter } from "../../../ts/memorax-code-cursor-adapter/src/config.mjs";

import { installCodexPlugin } from "../../../ts/memorax-code-backend/dist/clients/codex/plugin-install.js";

const packages = fileURLToPath(new URL("../../../ts/", import.meta.url));
const version = JSON.parse(await readFile(new URL("../package.json", import.meta.url))).version;
const json = async (path, value) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(value), { mode: 0o600 }); };

for (const previous of ["0.1.17", "0.1.18"]) test(`legacy ${previous} registrations, completion, account and personal memory migrate offline`, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memorax-legacy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, "state"), packageRoot = join(root, "package"), home = join(root, "home");
  await mkdir(state, { recursive: true });
  const config = '# Synthetic user configuration\r\n[memorax]\r\napi_key = "fixture-key"\r\nuser_id = "fixture-user"\r\n[custom]\r\nlabel = "保留 空间"\r\n';
  const memory = join(state, "personal-memory/user-profile/preferences.md");
  await mkdir(dirname(memory), { recursive: true }); await writeFile(memory, "Synthetic retained preference.\n");
  await writeFile(join(state, "config.toml"), config, { mode: 0o600 });
  await json(join(state, "runtime/setup/setup-completion.json"), { version: 1, state: "complete",
    completedAt: "2026-01-01T00:00:00.000Z", completedByVersion: previous });
  assert.equal(readSetupCompletionRecord(state).record.completedByVersion, previous);

  // Both historical releases used generation ABI 1. Old immutable generations
  // remain available to in-flight turns while new registrations select the candidate.
  for (const name of ["adapter-common", "codex-adapter", "claude-adapter"]) {
    for (const directory of name === "adapter-common" ? ["src"] : ["src", "runtime-hooks"]) {
      await cp(join(packages, `memorax-code-${name}`, directory), join(packageRoot, `lib/memorax-code-${name}`, directory), { recursive: true });
    }
  }
  await json(join(packageRoot, "package.json"), { name: "@memorax/memorax-code", version: previous });
  const oldRuntime = prepareClientHookRuntimeGeneration({ packageRoot, memoraxCodeHome: state });
  await json(join(packageRoot, "package.json"), { name: "@memorax/memorax-code", version });
  const currentRuntime = prepareClientHookRuntimeGeneration({ packageRoot, memoraxCodeHome: state });
  assert.notEqual(currentRuntime.generation.generationId, oldRuntime.generation.generationId);
  assert.equal(readCurrentClientHookRuntime(state).record.packageVersion, version);
  assert.equal(existsSync(oldRuntime.generation.generationPath), true);

  const codexHome = join(home, ".codex"), plugin = "memorax-code-codex-adapter";
  const codexCache = join(codexHome, "plugins/cache/memorax-code", plugin, previous);
  await json(join(codexCache, ".codex-plugin/plugin.json"), { name: plugin, version: previous });
  await mkdir(join(codexCache, "skills/memorax-code"), { recursive: true }); await writeFile(join(codexCache, "skills/memorax-code/SKILL.md"), "Synthetic old Skill\n");
  await json(join(codexHome, ".memorax-code/marketplaces/memorax-code/.agents/plugins/marketplace.json"),
    { name: "memorax-code", plugins: [{ name: plugin, source: { source: "local", path: "old" } }, { name: "user-plugin", source: { source: "local", path: "user" } }] });
  const codexConfig = 'model = "synthetic-model"\n'; await writeFile(join(codexHome, "config.toml"), codexConfig);
  const codex = await installCodexPlugin({ homeDir: home, codexHome, memoraxCodeHome: state, codexCommand: join(root, "never-executed-codex") });
  assert.equal(codex.registrationMode, "versioned-update");
  assert.equal(JSON.parse(await readFile(join(codexHome, "plugins/cache/memorax-code", plugin, version, ".codex-plugin/plugin.json"))).version, version);
  assert.equal(enableCodexAdapter({ codexHome, memoraxCodeHome: state }).ok, true);
  assert.equal(await readFile(join(codexHome, "config.toml"), "utf8"), codexConfig);

  const claudeHome = join(home, ".claude"), marketplace = join(root, "marketplace"), claudeInstall = join(claudeHome, "plugins/cache/memorax-code-local/memorax-code-claude-adapter", version);
  await buildClaudeMarketplace({ outputDir: marketplace });
  const source = join(marketplace, "plugins/memorax-code-claude-adapter");
  const settings = '{"env":{"SYNTHETIC_PROVIDER":"retained"},"enabledPlugins":{"user-plugin":true}}\n';
  await mkdir(claudeHome, { recursive: true }); await writeFile(join(claudeHome, "settings.json"), settings);
  let registeredVersion = previous; const calls = [];
  // The native CLI boundary is synthetic in L0. Product code still decides
  // update vs install, verifies the actual artifact and writes its real records.
  t.mock.method(childProcess, "spawnSync", (_command, args) => {
    calls.push(args);
    if (args[1] === "update") { mkdirSync(dirname(claudeInstall), { recursive: true }); cpSync(source, claudeInstall, { recursive: true }); registeredVersion = version; }
    const output = args[1] === "list" ? [{ id: "memorax-code-claude-adapter@memorax-code-local", version: registeredVersion, installPath: claudeInstall, enabled: true }]
      : args[1] === "marketplace" && args[2] === "list" ? [{ name: "memorax-code-local", source: "directory", path: marketplace }] : [];
    return { status: 0, stdout: JSON.stringify(output), stderr: "" };
  }); syncBuiltinESMExports();
  try {
    const claude = ensureClaudePluginInstalled({ claudeHome, memoraxCodeHome: state, marketplacePath: marketplace, claudeCommand: process.execPath });
    assert.equal(claude.ok, true, claude.reason); assert.equal(claude.pluginVersion, version);
    assert.ok(calls.some((args) => args[1] === "update"));
    assert.equal(enableClaudeAdapter({ claudeHome, memoraxCodeHome: state, claudePluginSkillsRoot: join(claudeInstall, "skills") }).ok, true);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(await readFile(join(claudeHome, "settings.json"), "utf8"), settings);

  const openCodeConfigDir = join(home, ".config/opencode"), pluginPath = join(openCodeConfigDir, "plugins/memorax-code.js"), skillPath = join(openCodeConfigDir, "skills/memorax-code");
  await mkdir(dirname(pluginPath), { recursive: true }); await writeFile(pluginPath, "// Managed by MemoraX Code. Do not edit.\n// Synthetic legacy loader.\n");
  await mkdir(skillPath, { recursive: true }); await writeFile(join(skillPath, "SKILL.md"), "Synthetic old Skill\n");
  await json(join(state, "adapters/opencode/state.json"), { version: 1, runtime: "opencode", integration: "plugin", enabled: true,
    backendUrl: "http://127.0.0.1:18787", openCodeConfigDir, pluginPath, skillPath, installedAt: "2026-01-01T00:00:00.000Z" });
  const opencode = ensureOpenCodePluginInstalled({ memoraxCodeHome: state, openCodeConfigDir,
    skillSourcePath: join(packages, "memorax-code-codex-adapter/skills/memorax-code"), memoraxCodeCommand: join(root, "never-executed-cli") });
  assert.equal(opencode.ok, true, opencode.reason);
  assert.notEqual(await readFile(pluginPath, "utf8"), "// Managed by MemoraX Code. Do not edit.\n// Synthetic legacy loader.\n");

  const codeBuddyHome = join(home, ".codebuddy");
  await json(join(codeBuddyHome, "plugins/installed_plugins.json"), { version: 2, plugins: { "memorax-code-codebuddy-adapter@memorax-code-local": [{ scope: "user", version: previous, installPath: join(codeBuddyHome, "old-cache") }] } });
  await json(join(codeBuddyHome, "settings.json"), { custom: "retained", enabledPlugins: { "user-plugin": true } });
  const buddy = await enableCodeBuddyAdapter({ memoraxCodeHome: state, codeBuddyHome, codeBuddyCommand: join(root, "never-executed-codebuddy"), memoraxCodeCommand: join(root, "never-executed-cli") });
  assert.equal(buddy.ok, true); assert.equal(JSON.parse(await readFile(join(codeBuddyHome, "settings.json"))).custom, "retained");
  assert.equal(JSON.parse(await readFile(join(buddy.installPath, ".codebuddy-plugin/plugin.json"))).version, version);

  // Cursor was not in either historical release. First installation preserves
  // pre-existing user Hooks; it must not invent an old MemoraX registration.
  const cursorHome = join(home, ".cursor");
  await json(join(cursorHome, "hooks.json"), { version: 1, hooks: { afterFileEdit: [{ command: "synthetic-user-hook" }] } });
  const cursor = await enableCursorAdapter({ cursorHome, memoraxCodeHome: state, memoraxCodeCommand: join(root, "never-executed-cli"),
    skillSourcePath: join(packages, "memorax-code-codex-adapter/skills/memorax-code") });
  assert.equal(cursor.ok, true);
  assert.deepEqual(JSON.parse(await readFile(join(cursorHome, "hooks.json"))).hooks.afterFileEdit, [{ command: "synthetic-user-hook" }]);

  writeSetupCompletionRecord({ memoraxCodeHome: state, completedAt: "2026-02-01T00:00:00.000Z", completedByVersion: version });
  assert.equal(readSetupCompletionRecord(state).record.completedByVersion, version);
  assert.equal(await readFile(join(state, "config.toml"), "utf8"), config);
  assert.equal(await readFile(memory, "utf8"), "Synthetic retained preference.\n");
  if (process.platform !== "win32") assert.equal((await stat(join(state, "config.toml"))).mode & 0o777, 0o600);
});
