import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  antigravityInstallationDetected, antigravityPluginPath,
  defaultAntigravityHome, defaultMemoraxCodeHome,
} from "../src/adapter-paths.mjs";
import { antigravityHookCommand, disableAntigravityAdapter, enableAntigravityAdapter, readAntigravityAdapterStatus, removeAntigravityAdapter } from "../src/config.mjs";
import { fixture, hook, hookInput, json, runNode } from "./support.mjs";

const ADAPTER_ROOT = fileURLToPath(new URL("..", import.meta.url));

test("configuration roots preserve spaces and discovery recognizes the IDE, App, and CLI on each platform", () => {
  const home = process.cwd(), agy = join(home, "native "), gemini = join(home, "cli ");
  assert.equal(defaultAntigravityHome({ ANTIGRAVITY_CONFIG_DIR: agy, GEMINI_CLI_HOME: gemini }, home), agy);
  assert.equal(defaultAntigravityHome({ ANTIGRAVITY_CONFIG_DIR: " ", GEMINI_CLI_HOME: gemini }, home), join(gemini, ".gemini", "config"));
  assert.equal(defaultAntigravityHome({ ANTIGRAVITY_CONFIG_DIR: "\0" }, home), join(home, ".gemini", "config"));
  assert.equal(defaultMemoraxCodeHome({ MEMORAX_CODE_HOME: gemini }, home), gemini);
  for (const [platform, native] of [["darwin", "/Applications/Antigravity.app"], ["linux", "/usr/local/bin/agy"],
    ["win32", win32.join(home, ".local", "bin", "agy.exe")], ["linux", join(home, ".gemini", "antigravity-ide")]]) {
    assert.equal(antigravityInstallationDetected({ env: {}, home, platform, pathExists: path => native === path }), true);
  }
  const localAppData = "C:\\Users\\dev\\AppData\\Local";
  const officialWinCli = win32.join(localAppData, "agy", "bin", "agy.exe");
  assert.equal(antigravityInstallationDetected({
    env: { LOCALAPPDATA: localAppData }, home: "C:\\Users\\dev", platform: "win32",
    pathExists: path => path === officialWinCli,
  }), true);
  assert.equal(antigravityInstallationDetected({ env: {}, home, platform: "linux", pathExists: () => false }), false);
});

test("the shell command quotes paths as arguments and preserves UTF-8 Hook input on Windows", async t => {
  const f = await fixture(t, { install: false });
  const path = join(f.root, "read '$ ü.mjs");
  await writeFile(path, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
  if (process.platform !== "win32") {
    const command = antigravityHookCommand(path);
    const child = spawnSync("sh", ["-c", command], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), ["--memorax-code-antigravity-hook-v1"]);
  }
  const windows = antigravityHookCommand(path, "win32", process.execPath, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.match(windows, /^C:\/Windows\/System32\/WindowsPowerShell\/v1\.0\/powershell\.exe .* -EncodedCommand /);
  const script = Buffer.from(windows.split(" ").at(-1), "base64").toString("utf16le");
  assert.ok(script.includes(path.replaceAll("'", "''")));
  assert.ok(script.includes("--memorax-code-antigravity-hook-v1"));
  assert.match(script, /UTF8Encoding/);
});

test("install, reconcile, disable and remove own a native Antigravity plugin bundle and leave global hooks untouched", async t => {
  const f = await fixture(t, { install: false });
  const topLevelHooks = join(f.antigravityHome, "hooks.json");
  const sibling = { "post-compact-rehydrate": { enabled: true, PreInvocation: [{ type: "command", command: "user-hook", timeout: 10 }] } };
  await writeFile(topLevelHooks, JSON.stringify(sibling));
  const installed = await enableAntigravityAdapter(f.options);
  assert.equal(installed.enabled, true, JSON.stringify(installed));
  assert.equal(installed.pluginPath, antigravityPluginPath(f.antigravityHome));
  assert.equal(installed.antigravityPlugin.ok, true);
  assert.equal(installed.antigravityPlugin.status, "installed");
  assert.equal(installed.antigravityPlugin.disabledInClientConfig, false);
  assert.equal(installed.antigravityHooks.runtimeObserved, false);
  assert.deepEqual(await json(topLevelHooks), sibling);

  const pluginManifest = await json(installed.antigravityPlugin.manifestPath);
  assert.equal(pluginManifest.name, "memorax-code");
  assert.equal(pluginManifest.displayName, "MemoraX Code");
  assert.equal(pluginManifest.logo, "assets/logo.png");
  assert.deepEqual(
    await readFile(join(installed.pluginPath, "assets", "logo.png")),
    await readFile(join(ADAPTER_ROOT, "assets", "logo.png")),
  );

  const hooks = installed.hooksPath;
  assert.equal(hooks, join(installed.pluginPath, "hooks.json"));
  const manifest = await json(hooks), bundle = manifest["memorax-code"];
  assert.deepEqual(Object.keys(bundle), ["enabled", "SessionStart", "PreInvocation", "Stop"]);
  const command = antigravityHookCommand(installed.runtimePath);
  for (const [event, timeout] of [["SessionStart", 120], ["PreInvocation", 150], ["Stop", 40]]) {
    assert.deepEqual(bundle[event], [{ type: "command", command, timeout }]);
  }
  assert.equal(await readFile(join(installed.skillPath, "SKILL.md"), "utf8"), await readFile(join(f.options.skillSourcePath, "SKILL.md"), "utf8"));
  const agent = await readFile(installed.antigravityRepoMemoryAgent.path, "utf8");
  assert.match(agent, /subagent: true\r?\nmainAgent: false\r?\ntools: \[read_file, edit_file, write_file, run_command\]/);
  assert.match(agent, /<!-- memorax-code-antigravity-repo-memory-agent-v1 -->/);
  assert.equal((await enableAntigravityAdapter(f.options)).changed, false);

  // Key reordering inside the managed Hook bundle must remain equivalent and idempotent.
  const reordered = {
    "memorax-code": {
      Stop: [{ timeout: 40, command, type: "command" }],
      PreInvocation: [{ timeout: 150, command, type: "command" }],
      SessionStart: [{ timeout: 120, command, type: "command" }],
      enabled: true,
    },
  };
  await writeFile(hooks, JSON.stringify(reordered, null, 2));
  assert.equal((await readAntigravityAdapterStatus(f.options)).enabled, true);
  assert.equal((await enableAntigravityAdapter(f.options)).changed, false);
  if (process.platform !== "win32") assert.equal((await stat(installed.statePath)).mode & 0o777, 0o600);

  assert.equal((await disableAntigravityAdapter(f.options)).ok, true);
  assert.deepEqual(await json(hooks), {});
  assert.equal(existsSync(installed.antigravityPlugin.manifestPath), true);
  assert.equal(existsSync(installed.skillPath), true);

  assert.equal((await removeAntigravityAdapter(f.options)).removed, true);
  assert.deepEqual(await json(topLevelHooks), sibling);
  assert.equal(existsSync(installed.pluginPath), false);
  assert.equal(existsSync(installed.antigravityRepoMemoryAgent.path) || existsSync(installed.skillPath), false);
  assert.equal(existsSync(join(f.antigravityHome, "config.json")), false);
});

test("remove preserves extra user files inside the plugin directory without deleting them", async t => {
  const f = await fixture(t);
  const extraFile = join(f.installed.pluginPath, "notes.txt");
  await writeFile(extraFile, "user note");
  const removed = await removeAntigravityAdapter(f.options);
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);
  assert.equal(await readFile(extraFile, "utf8"), "user note");
  assert.equal(existsSync(f.installed.antigravityPlugin.manifestPath), false);
  assert.equal(existsSync(f.installed.hooksPath), false);
  assert.equal(existsSync(f.installed.skillPath), false);
});

test("invalid plugin manifests, unmanaged hook bundles, and symlinked plugin containers are rejected", async t => {
  const f = await fixture(t, { install: false });
  const pluginDir = antigravityPluginPath(f.antigravityHome);
  const path = join(pluginDir, "hooks.json");
  await mkdir(pluginDir, { recursive: true });
  for (const text of ["null", "[]", "{ broken"]) {
    await writeFile(path, text);
    const rejected = await enableAntigravityAdapter(f.options);
    assert.equal(rejected.ok, false);
    assert.deepEqual([rejected.failure.stage, rejected.failure.failureReason], ["config-parse", "invalid_configuration"]);
    assert.equal(await readFile(path, "utf8"), text);
  }
  for (const bundle of [null, "user hook", {}, { PreInvocation: [{ type: "command", command: "user" }] }]) {
    const text = JSON.stringify({ "memorax-code": bundle });
    await writeFile(path, text);
    assert.equal((await enableAntigravityAdapter(f.options)).reason, "hooks_conflict");
    assert.equal(await readFile(path, "utf8"), text);
  }
  await rm(path);
  await writeFile(join(pluginDir, "plugin.json"), '{"name":"user-plugin"}');
  assert.equal((await enableAntigravityAdapter(f.options)).reason, "plugin_conflict");
  assert.equal(await readFile(join(pluginDir, "plugin.json"), "utf8"), '{"name":"user-plugin"}');
  await rm(join(pluginDir, "plugin.json"));

  if (process.platform !== "win32") {
    const outside = join(f.root, "outside");
    await writeFile(outside, "{}");
    await symlink(outside, path);
    assert.equal((await enableAntigravityAdapter(f.options)).ok, false);
    assert.equal(await readFile(outside, "utf8"), "{}");
    await rm(path);

    const outsideDir = join(f.root, "outside-dir");
    await mkdir(outsideDir);
    await rm(pluginDir, { recursive: true, force: true });
    await symlink(outsideDir, pluginDir, "dir");
    assert.equal((await enableAntigravityAdapter(f.options)).reason, "plugin_conflict");
    assert.equal((await readAntigravityAdapterStatus(f.options)).reason, "plugin_conflict");
  }
});

test("disable revokes even pending authority before a conflicting native Hook prevents cleanup", async t => {
  const f = await fixture(t);
  const path = f.installed.hooksPath;
  const manifest = await json(path);
  manifest["memorax-code"].Stop.push({ type: "command", command: "user-hook" });
  await writeFile(path, JSON.stringify(manifest));
  await writeFile(f.installed.statePath, JSON.stringify({ ...await json(f.installed.statePath), installPending: true }));
  assert.equal((await disableAntigravityAdapter(f.options)).reason, "hooks_conflict");
  const state = await json(f.installed.statePath);
  assert.equal(state.enabled, false); assert.equal(state.installPending, undefined);
  assert.deepEqual(await json(path), manifest);
});

test("disable revokes Hook authority before failing on a conflicting plugin container", async t => {
  const f = await fixture(t, { server: true });
  const assetsDir = join(f.installed.pluginPath, "assets");
  const hooksBefore = await readFile(f.installed.hooksPath, "utf8");
  await rm(assetsDir, { recursive: true, force: true });
  await writeFile(assetsDir, "not a directory");
  await writeFile(f.installed.statePath, JSON.stringify({ ...await json(f.installed.statePath), installPending: true }));

  const disabled = await disableAntigravityAdapter(f.options);
  assert.equal(disabled.ok, false);
  assert.equal(disabled.reason, "plugin_conflict");

  const state = await json(f.installed.statePath);
  assert.equal(state.enabled, false);
  assert.equal(state.installPending, undefined);
  assert.equal(await readFile(f.installed.hooksPath, "utf8"), hooksBefore);
  assert.equal(await readFile(assetsDir, "utf8"), "not a directory");

  // A cached Hook must remain inert and never contact or restart the Backend.
  const cachedSessionStart = await hook(f, hookInput(f, { hookEventName: "SessionStart" }));
  assert.equal(cachedSessionStart.status, 0, cachedSessionStart.stderr);
  assert.deepEqual(JSON.parse(cachedSessionStart.stdout), {});
  assert.deepEqual(f.requests, []);
});

test("user plugin manifest, logo, Skill, native agent and installation scope are protected; missing artifacts keep rollback authority", async t => {
  const f = await fixture(t);
  const state = await readFile(f.installed.statePath, "utf8");
  assert.equal((await enableAntigravityAdapter({ ...f.options, antigravityHome: join(f.root, "other") })).reason, "state_invalid");
  assert.equal(await readFile(f.installed.statePath, "utf8"), state);

  const manifestPath = f.installed.antigravityPlugin.manifestPath;
  const manifestBytes = await readFile(manifestPath);
  await rm(manifestPath);
  const missingManifestStatus = await readAntigravityAdapterStatus(f.options);
  assert.equal(missingManifestStatus.enabled, false);
  assert.deepEqual(missingManifestStatus.state, { enabled: true, installPending: false });
  assert.equal(missingManifestStatus.antigravityPlugin.status, "invalid");
  await writeFile(manifestPath, '{"name":"edited"}');
  assert.equal((await enableAntigravityAdapter(f.options)).reason, "plugin_conflict");
  assert.equal((await removeAntigravityAdapter(f.options)).reason, "plugin_conflict");
  assert.equal(await readFile(manifestPath, "utf8"), '{"name":"edited"}');
  await writeFile(manifestPath, manifestBytes);
  assert.equal((await enableAntigravityAdapter(f.options)).enabled, true);

  const logoPath = join(f.installed.pluginPath, "assets", "logo.png");
  const logoBytes = await readFile(logoPath);
  await writeFile(logoPath, "user-logo");
  assert.equal((await enableAntigravityAdapter(f.options)).reason, "plugin_conflict");
  assert.equal((await removeAntigravityAdapter(f.options)).reason, "plugin_conflict");
  await writeFile(logoPath, logoBytes);
  assert.equal((await enableAntigravityAdapter(f.options)).enabled, true);

  const agent = f.installed.antigravityRepoMemoryAgent.path;
  await rm(agent);
  const status = await readAntigravityAdapterStatus(f.options);
  assert.equal(status.enabled, false);
  assert.deepEqual(status.state, { enabled: true, installPending: false });
  await writeFile(agent, "user agent");
  assert.equal((await enableAntigravityAdapter(f.options)).reason, "agent_conflict");
  assert.equal((await removeAntigravityAdapter(f.options)).reason, "agent_conflict");
  assert.equal(await readFile(agent, "utf8"), "user agent");

  const skill = join(f.installed.skillPath, "SKILL.md");
  await writeFile(skill, "user skill");
  assert.equal((await enableAntigravityAdapter(f.options)).reason, "skill_conflict");
  assert.equal(await readFile(skill, "utf8"), "user skill");
  assert.deepEqual(await json(f.installed.hooksPath), {});
});

test("read-only config.json detection reports client-side plugin disablement without modifying config.json", async t => {
  const f = await fixture(t);
  const configPath = join(f.antigravityHome, "config.json");
  const disabledConfig = JSON.stringify({ plugins: { "memorax-code": { enabled: false } } }, null, 2) + "\n";
  await writeFile(configPath, disabledConfig);

  const disabledStatus = await readAntigravityAdapterStatus(f.options);
  assert.equal(disabledStatus.ok, true);
  assert.equal(disabledStatus.installed, true);
  assert.equal(disabledStatus.enabled, false);
  assert.equal(disabledStatus.reason, "plugin_disabled_in_antigravity");
  assert.equal(disabledStatus.antigravityPlugin.ok, false);
  assert.equal(disabledStatus.antigravityPlugin.status, "disabled_in_client");
  assert.equal(disabledStatus.antigravityPlugin.disabledInClientConfig, true);

  const reenabled = await enableAntigravityAdapter(f.options);
  assert.equal(reenabled.ok, true);
  assert.equal(reenabled.enabled, false);
  assert.equal(reenabled.reason, "plugin_disabled_in_antigravity");
  assert.equal(await readFile(configPath, "utf8"), disabledConfig);

  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const env = { HOME: f.home, USERPROFILE: f.home, MEMORAX_CODE_HOME: f.memoraxCodeHome };
  const cliOut = await runNode([cli, "status", "--antigravity-home", f.antigravityHome], { env });
  assert.equal(cliOut.status, 1);
  assert.match(cliOut.stdout, /agy plugin enable memorax-code/);

  await writeFile(configPath, JSON.stringify({ plugins: { "memorax-code": { enabled: true } } }));
  const restored = await readAntigravityAdapterStatus(f.options);
  assert.equal(restored.enabled, true);
  assert.equal(restored.antigravityPlugin.ok, true);
  assert.equal(restored.antigravityPlugin.status, "installed");
});

test("legacy standalone Antigravity installation migrates cleanly to the native plugin bundle and preserves sibling hooks", async t => {
  const f = await fixture(t);
  const state = await json(f.installed.statePath);
  const legacyHooks = join(f.antigravityHome, "hooks.json");
  const legacySkill = join(f.antigravityHome, "skills", "memorax-code");
  const legacyAgent = join(f.antigravityHome, "agents", "memorax-repo-memory.md");
  const sibling = { "post-compact-rehydrate": { enabled: true, PreInvocation: [{ type: "command", command: "user-hook", timeout: 10 }] } };

  // Convert the freshly installed fixture into an exact legacy standalone layout.
  const pluginHooks = await json(f.installed.hooksPath);
  await writeFile(legacyHooks, JSON.stringify({ ...sibling, ...pluginHooks }, null, 2));
  await mkdir(legacySkill, { recursive: true });
  await writeFile(join(legacySkill, "SKILL.md"), await readFile(join(f.installed.skillPath, "SKILL.md")));
  await writeFile(join(legacySkill, ".memorax-code-package.json"), await readFile(join(f.installed.skillPath, ".memorax-code-package.json")));
  await mkdir(dirname(legacyAgent), { recursive: true });
  await writeFile(legacyAgent, await readFile(f.installed.antigravityRepoMemoryAgent.path));
  await rm(f.installed.pluginPath, { recursive: true, force: true });

  const legacyState = { ...state, hooksPath: legacyHooks, skillPath: legacySkill, agentPath: legacyAgent };
  delete legacyState.pluginPath;
  delete legacyState.manifestPath;
  delete legacyState.manifestDigest;
  delete legacyState.logoPath;
  delete legacyState.logoDigest;
  await writeFile(f.installed.statePath, JSON.stringify(legacyState, null, 2));

  const before = await readAntigravityAdapterStatus(f.options);
  assert.equal(before.ok, true);
  assert.equal(before.enabled, false);
  assert.equal(before.reason, "plugin_migration_required");
  assert.deepEqual(before.state, { enabled: true, installPending: false });
  assert.equal(before.antigravityPlugin.status, "legacy");

  // User edits to the legacy Skill must stop migration before modifying files.
  const originalSkill = await readFile(join(legacySkill, "SKILL.md"));
  await writeFile(join(legacySkill, "SKILL.md"), "user modified legacy skill");
  assert.equal((await enableAntigravityAdapter(f.options)).reason, "skill_conflict");
  assert.equal(existsSync(f.installed.pluginPath), false);
  await writeFile(join(legacySkill, "SKILL.md"), originalSkill);

  const migrated = await enableAntigravityAdapter(f.options);
  assert.equal(migrated.ok, true, JSON.stringify(migrated));
  assert.equal(migrated.enabled, true);
  assert.equal(migrated.changed, true);
  assert.equal(migrated.antigravityPlugin.status, "installed");
  assert.deepEqual(await json(legacyHooks), sibling);
  assert.equal(existsSync(legacySkill), false);
  assert.equal(existsSync(legacyAgent), false);
  assert.equal(existsSync(join(migrated.pluginPath, "plugin.json")), true);
  assert.equal(existsSync(join(migrated.pluginPath, "assets", "logo.png")), true);
  assert.equal((await enableAntigravityAdapter(f.options)).changed, false);
});

test("legacy standalone installation can be disabled and removed directly without prior migration", async t => {
  const f = await fixture(t);
  const state = await json(f.installed.statePath);
  const legacyHooks = join(f.antigravityHome, "hooks.json");
  const legacySkill = join(f.antigravityHome, "skills", "memorax-code");
  const legacyAgent = join(f.antigravityHome, "agents", "memorax-repo-memory.md");
  const sibling = { "user-hook": { enabled: true, Stop: [{ type: "command", command: "echo ok", timeout: 5 }] } };
  const pluginHooks = await json(f.installed.hooksPath);

  await writeFile(legacyHooks, JSON.stringify({ ...sibling, ...pluginHooks }));
  await mkdir(legacySkill, { recursive: true });
  await writeFile(join(legacySkill, "SKILL.md"), await readFile(join(f.installed.skillPath, "SKILL.md")));
  await writeFile(join(legacySkill, ".memorax-code-package.json"), await readFile(join(f.installed.skillPath, ".memorax-code-package.json")));
  await mkdir(dirname(legacyAgent), { recursive: true });
  await writeFile(legacyAgent, await readFile(f.installed.antigravityRepoMemoryAgent.path));
  await rm(f.installed.pluginPath, { recursive: true, force: true });

  const legacyState = { ...state, hooksPath: legacyHooks, skillPath: legacySkill, agentPath: legacyAgent };
  delete legacyState.pluginPath;
  delete legacyState.manifestPath;
  delete legacyState.manifestDigest;
  delete legacyState.logoPath;
  delete legacyState.logoDigest;
  await writeFile(f.installed.statePath, JSON.stringify(legacyState, null, 2));

  assert.equal((await disableAntigravityAdapter(f.options)).ok, true);
  assert.deepEqual(await json(legacyHooks), sibling);
  assert.equal((await removeAntigravityAdapter(f.options)).removed, true);
  assert.deepEqual(await json(legacyHooks), sibling);
  assert.equal(existsSync(legacySkill) || existsSync(legacyAgent), false);
});

test("symlinked Skill package metadata marker is rejected as skill_conflict", async t => {
  if (process.platform === "win32") return t.skip("file symlink creation unavailable");
  const f = await fixture(t);
  const marker = join(f.installed.skillPath, ".memorax-code-package.json");
  const outside = join(f.root, "external-marker.json");
  await writeFile(outside, await readFile(marker, "utf8"));
  await rm(marker);
  await symlink(outside, marker, "file");
  assert.equal((await readAntigravityAdapterStatus(f.options)).enabled, false);
  assert.equal((await enableAntigravityAdapter(f.options)).reason, "skill_conflict");
  assert.equal((await removeAntigravityAdapter(f.options)).reason, "skill_conflict");
});

test("status and doctor inspect space-suffixed homes and reject lifecycle mutations", async t => {
  const f = await fixture(t, { install: false, server: true });
  const options = { ...f.options, memoraxCodeHome: f.memoraxCodeHome + " ", antigravityHome: f.antigravityHome + " " };
  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const env = { HOME: f.home, USERPROFILE: f.home, MEMORAX_CODE_HOME: options.memoraxCodeHome, TEST_TOKEN: "synthetic-token" };
  const args = ["--antigravity-home", options.antigravityHome, "--json"];
  assert.equal((await runNode([cli, "enable", ...args], { env })).status, 1);
  assert.equal((await enableAntigravityAdapter(options)).ok, true);
  assert.equal(JSON.parse((await runNode([cli, "status", ...args], { env })).stdout).enabled, true);
  const doctor = await runNode([cli, "doctor", ...args, "--memorax-code-home", options.memoraxCodeHome,
    "--backend-url", `http://127.0.0.1:${f.server.address().port}`, "--backend-token-env", "TEST_TOKEN"], { env });
  assert.equal(doctor.status, 0, doctor.stderr);
  assert.equal(JSON.parse(doctor.stdout).backend.ok, true);
  assert.equal(doctor.stdout.includes("synthetic-token"), false);
});
