import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { antigravityInstallationDetected, defaultAntigravityHome, defaultMemoraxCodeHome } from "../src/adapter-paths.mjs";
import { antigravityHookCommand, disableAntigravityAdapter, enableAntigravityAdapter, readAntigravityAdapterStatus, removeAntigravityAdapter } from "../src/config.mjs";
import { fixture, json, runNode } from "./support.mjs";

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

test("install, reconcile, disable and remove own a single Hook bundle and only their files", async t => {
  const f = await fixture(t, { install: false });
  const hooks = join(f.antigravityHome, "hooks.json");
  const sibling = { "post-compact-rehydrate": { enabled: true, PreInvocation: [{ type: "command", command: "user-hook", timeout: 10 }] } };
  await writeFile(hooks, JSON.stringify(sibling));
  const installed = await enableAntigravityAdapter(f.options);
  assert.equal(installed.enabled, true, JSON.stringify(installed));
  assert.equal(installed.antigravityHooks.runtimeObserved, false);
  const manifest = await json(hooks), bundle = manifest["memorax-code"];
  assert.deepEqual(Object.keys(bundle), ["enabled", "SessionStart", "PreInvocation", "Stop"]);
  const command = antigravityHookCommand(installed.runtimePath);
  for (const [event, timeout] of [["SessionStart", 120], ["PreInvocation", 150], ["Stop", 40]]) {
    assert.deepEqual(bundle[event], [{ type: "command", command, timeout }]);
  }
  assert.deepEqual(manifest["post-compact-rehydrate"], sibling["post-compact-rehydrate"]);
  assert.equal(await readFile(join(installed.skillPath, "SKILL.md"), "utf8"), await readFile(join(f.options.skillSourcePath, "SKILL.md"), "utf8"));
  const agent = await readFile(installed.antigravityRepoMemoryAgent.path, "utf8");
  assert.match(agent, /subagent: true\r?\nmainAgent: false\r?\ntools: \[read_file, edit_file, write_file, run_command\]/);
  assert.match(agent, /<!-- memorax-code-antigravity-repo-memory-agent-v1 -->/);
  assert.equal((await enableAntigravityAdapter(f.options)).changed, false);
  // Key reordering inside the managed Hook bundle must remain equivalent and idempotent.
  const reordered = {
    ...sibling,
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
  assert.deepEqual(await json(hooks), sibling);
  assert.equal(existsSync(installed.skillPath), true);
  assert.equal((await removeAntigravityAdapter(f.options)).removed, true);
  assert.deepEqual(await json(hooks), sibling);
  assert.equal(existsSync(installed.antigravityRepoMemoryAgent.path) || existsSync(installed.skillPath), false);
  assert.equal(existsSync(join(f.antigravityHome, "config.json")), false);
});

test("invalid manifests and unmanaged named bundles are not changed or adopted", async t => {
  const f = await fixture(t, { install: false });
  const path = join(f.antigravityHome, "hooks.json");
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
  if (process.platform !== "win32") {
    const outside = join(f.root, "outside");
    await writeFile(outside, "{}"); await rm(path); await symlink(outside, path);
    assert.equal((await enableAntigravityAdapter(f.options)).ok, false);
    assert.equal(await readFile(outside, "utf8"), "{}");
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

test("user Skill, native agent and installation scope are protected; missing agent keeps rollback authority", async t => {
  const f = await fixture(t);
  const state = await readFile(f.installed.statePath, "utf8");
  assert.equal((await enableAntigravityAdapter({ ...f.options, antigravityHome: join(f.root, "other") })).reason, "state_invalid");
  assert.equal(await readFile(f.installed.statePath, "utf8"), state);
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
