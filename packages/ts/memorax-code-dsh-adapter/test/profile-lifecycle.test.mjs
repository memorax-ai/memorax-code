import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  collectDshAdapterStatus,
  withDshPluginLifecycleLock,
} from "../src/profile-lifecycle.mjs";

const npmCommand = process.platform === "win32"
  ? [process.execPath, process.env.npm_execpath ?? join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")]
  : ["npm"];

const HEADLESS_BUNDLE_NAME = "@deepseek-ai/dsh-headless";
const LIFECYCLE_DEADLINE_ENV = "MEMORAX_CODE_LIFECYCLE_DEADLINE_MS";

test("DSH lifecycle deadline bounds lock acquisition and rejects expired or invalid budgets", async (t) => {
  const { initialOptions, statePath } = await createReconciliationFixture(t);
  const originalState = readFileSync(statePath, "utf8");
  await withDshPluginLifecycleLock(initialOptions, async () => {
    const started = Date.now();
    await assert.rejects(withDshPluginLifecycleLock({
      ...initialOptions, deadlineMs: started + 80,
    }, () => assert.fail("the held DSH lock must not be entered")), (error) => {
      assert.equal(error.code, "JSON_FILE_LOCK_TIMEOUT");
      assert.equal(error.failure.stage, "lock");
      assert.equal(error.failure.failureReason, "timeout");
      return true;
    });
    assert.ok(Date.now() - started < 1500, "the lifecycle deadline must replace the 600-second lock wait");
  });
  for (const [deadlineMs, code] of [
    [Date.now() - 1, "LIFECYCLE_DEADLINE_EXCEEDED"],
    [Number.NaN, "LIFECYCLE_DEADLINE_INVALID"],
  ]) {
    await assert.rejects(withDshPluginLifecycleLock({ ...initialOptions, deadlineMs }, () => {
      assert.fail("an invalid or exhausted deadline must not enter the lifecycle");
    }), (error) => error.code === code && error.failure.stage === "lock");
  }
  assert.equal(readFileSync(statePath, "utf8"), originalState);
  assert.equal(existsSync(`${statePath}.lock`), false);
});

test("DSH lifecycle rechecks its deadline after acquiring the lock and before each phase", async (t) => {
  const { initialOptions, statePath } = await createReconciliationFixture(t);
  let now = Date.now();
  const deadlineMs = now + 1000;
  t.mock.method(Date, "now", () => now);
  const open = fs.openSync;
  const observer = t.mock.method(fs, "openSync", (path, ...args) => {
    const fd = open(path, ...args);
    if (path === `${statePath}.lock`) now = deadlineMs;
    return fd;
  });
  syncBuiltinESMExports();
  t.after(() => { observer.mock.restore(); syncBuiltinESMExports(); });
  const options = { ...initialOptions, deadlineMs };
  await assert.rejects(withDshPluginLifecycleLock(options, () => assert.fail("late acquisition must not enter")), {
    code: "LIFECYCLE_DEADLINE_EXCEEDED",
  });
  assert.equal(existsSync(`${statePath}.lock`), false);
  observer.mock.restore();
  syncBuiltinESMExports();
  now = deadlineMs - 1000;
  const originalState = readFileSync(statePath, "utf8");
  await assert.rejects(withDshPluginLifecycleLock(options, (lifecycle) => {
    now = deadlineMs;
    return lifecycle.quiesce();
  }), { code: "LIFECYCLE_DEADLINE_EXCEEDED" });
  assert.equal(readFileSync(statePath, "utf8"), originalState);
});

test("DSH serial removal shares one deadline across packages and Profiles", async (t) => {
  const { initialOptions, profilesRoot, statePath, priorState, installAdapter, removeAdapter } = await createReconciliationFixture(t);
  for (const name of ["alpha", "zulu"]) {
    writeProfile(profilesRoot, name);
    installAdapter(name, priorState.runtimeBundleRoot);
  }
  const alphaPath = join(profilesRoot, "alpha", "package.json");
  const alpha = JSON.parse(readFileSync(alphaPath, "utf8"));
  alpha.dependencies["@memorax-code/dsh-adapter"] = "file:legacy";
  alpha.dsh.profile.bundles.push("@memorax-code/dsh-adapter");
  writeJson(alphaPath, alpha);
  writeJson(statePath, { ...priorState, profiles: ["alpha", "web", "zulu"] });
  let now = Date.now();
  const deadlineMs = now + 1000;
  t.mock.method(Date, "now", () => now);
  const calls = [];
  const report = await withDshPluginLifecycleLock({
    ...initialOptions, deadlineMs, commandTimeoutMs: 2000,
    runDsh(invocation) {
      const name = invocation.args[2];
      const packageName = invocation.args[4];
      calls.push({ name, packageName, timeout: invocation.timeout });
      removeAdapter(name, packageName);
      now += 300;
      return { status: 0 };
    },
  }, (lifecycle) => lifecycle.remove());
  assert.equal(report.ok, false);
  assert.deepEqual(calls, [
    { name: "alpha", packageName: "@memorax-code/dsh-memorax-code", timeout: 750 },
    { name: "alpha", packageName: "@memorax-code/dsh-adapter", timeout: 450 },
    { name: "web", packageName: "@memorax-code/dsh-memorax-code", timeout: 150 },
  ]);
  assert.deepEqual(report.failedProfiles.map(({ name }) => name), ["zulu"]);
  assert.equal(report.failure.systemCode, "ETIMEDOUT");
  assert.equal(report.failure.failureReason, "timeout");
  assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")).profiles, ["zulu"]);
});

for (const expiration of ["add", "rollback"]) {
  test(`DSH ${expiration} exhaustion prevents later native mutation and retains disabled cleanup authority`, async (t) => {
    const { root, initialOptions, profilesRoot, statePath, installAdapter, removeAdapter } = await createReconciliationFixture(t);
    for (const name of ["alpha", "zulu"]) writeProfile(profilesRoot, name);
    let now = Date.now();
    const deadlineMs = now + 1000;
    t.mock.method(Date, "now", () => now);
    const calls = [];
    const report = await withDshPluginLifecycleLock({
      ...initialOptions, deadlineMs, commandTimeoutMs: 2000,
      memoraxCodeCommand: join(root, "memorax-code-v2.mjs"),
      runDsh(invocation) {
        if (invocation.args[0] === "--version") return { status: 0, stdout: "0.1.0-rc.6\n" };
        const [, , name, operation, spec] = invocation.args;
        calls.push({ name, operation, timeout: invocation.timeout });
        if (operation === "add" && name !== "zulu") installAdapter(name, spec.slice("file:".length));
        if (operation === "remove") removeAdapter(name, spec);
        now += expiration === "add" ? 400 : operation === "remove" ? 500 : 100;
        return { status: name === "zulu" ? 1 : 0 };
      },
    }, (lifecycle) => lifecycle.ensureInstalled());
    assert.equal(report.ok, false);
    assert.equal(report.enabled, false);
    assert.deepEqual(calls, expiration === "add" ? [
      { name: "alpha", operation: "add", timeout: 750 },
      { name: "web", operation: "add", timeout: 350 },
    ] : [
      { name: "alpha", operation: "add", timeout: 750 },
      { name: "web", operation: "add", timeout: 650 },
      { name: "zulu", operation: "add", timeout: 550 },
      { name: "alpha", operation: "remove", timeout: 450 },
    ]);
    assert.equal(report.rollbackFailedProfiles.some(({ failure }) => failure.systemCode === "ETIMEDOUT"), true);
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")).enabled, false);
    assert.equal(existsSync(`${statePath}.lock`), false);
  });
}

test("DSH strips the lifecycle deadline only from its native child environment", async (t) => {
  const { root, initialOptions, profilesRoot, statePath } = await createReconciliationFixture(t);
  const previous = process.env[LIFECYCLE_DEADLINE_ENV];
  const deadline = String(Date.now() + 10_000);
  process.env[LIFECYCLE_DEADLINE_ENV] = deadline;
  t.after(() => {
    if (previous === undefined) delete process.env[LIFECYCLE_DEADLINE_ENV];
    else process.env[LIFECYCLE_DEADLINE_ENV] = previous;
  });
  const command = join(root, "native-dsh.mjs");
  const observedPath = join(root, "native-env.json");
  const manifestPath = join(profilesRoot, "web", "package.json");
  writeFileSync(command, `import { readFileSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({ deadline: process.env.${LIFECYCLE_DEADLINE_ENV} ?? null }));
const path = ${JSON.stringify(manifestPath)};
const manifest = JSON.parse(readFileSync(path, "utf8"));
delete manifest.dependencies["@memorax-code/dsh-memorax-code"];
manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(name => name !== "@memorax-code/dsh-memorax-code");
writeFileSync(path, JSON.stringify(manifest));\n`);
  const env = { ...initialOptions.env, [LIFECYCLE_DEADLINE_ENV]: deadline };
  const report = await withDshPluginLifecycleLock({
    ...initialOptions, env, dshCommand: command, runDsh: undefined,
    windowsCliResolution: undefined, commandTimeoutMs: 2000,
  }, (lifecycle) => lifecycle.remove());
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.deepEqual(JSON.parse(readFileSync(observedPath, "utf8")), { deadline: null });
  assert.equal(env[LIFECYCLE_DEADLINE_ENV], deadline);
  assert.equal(process.env[LIFECYCLE_DEADLINE_ENV], deadline);
  assert.equal(existsSync(statePath), false);
});

test("DSH loads a safe runtime file list from the lifecycle module's own package", async t => {
  const root = mkdtempSync(join(tmpdir(), "dsh-manifest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapter = join(root, "adapter");
  mkdirSync(join(adapter, "src"), { recursive: true });
  for (const name of ["profile-lifecycle.mjs", "runtime-state.mjs", "dsh-version.mjs"]) {
    cpSync(new URL("../src/" + name, import.meta.url), join(adapter, "src", name));
  }
  cpSync(new URL("../../memorax-code-adapter-common/src/", import.meta.url),
    join(root, "memorax-code-adapter-common", "src"), { recursive: true });
  const moduleUrl = pathToFileURL(join(adapter, "src", "profile-lifecycle.mjs")).href;
  const required = [".memorax-code-package.json", "cordis.patch.yml", "src/index.mjs"];
  const unsafePaths = [0, "", " ", "/absolute", "C:\\absolute", "../outside", "src/../../outside", "src//file",
    "a\0b", "CON", "src/nul.txt", "COM1/file.mjs"];
  const invalid = [undefined, [], ...required.map(missing => required.filter(file => file !== missing)),
    ...unsafePaths.map(file => [...required, file])];
  for (const [index, files] of invalid.entries()) {
    writeJson(join(adapter, "package.json"), { files });
    await assert.rejects(import(moduleUrl + "?invalid=" + index), /invalid runtime bundle file list/);
  }
  writeJson(join(adapter, "package.json"), { files: [...required, "src/added-file.mjs"] });
  assert.equal(typeof (await import(moduleUrl)).withDshPluginLifecycleLock, "function");
});

test("a custom DSH adapter root must match the authority's ordered runtime file list", async t => {
  const { root, initialOptions } = await createReconciliationFixture(t);
  const manifest = JSON.parse(readFileSync(join(initialOptions.adapterRoot, "package.json"), "utf8"));
  const adapterRoot = join(root, "custom-adapter");
  mkdirSync(adapterRoot);
  writeJson(join(adapterRoot, "package.json"), { ...manifest, files: [...manifest.files].reverse() });
  await assert.rejects(
    withDshPluginLifecycleLock({ ...initialOptions, adapterRoot }, lifecycle => lifecycle.ensureInstalled()),
    /adapter source manifest is invalid/,
  );
});

test("CLI and Desktop coexist with separate authority, reject version drift, and reconcile upgrades", async (t) => {
  const fixture = await createReconciliationFixture(t);
  const { root, initialOptions, profilesRoot, installAdapter, removeAdapter, statePath } = fixture;
  const desktop = writeDesktopLauncher(root);
  const cliBin = join(root, "npm-bin");
  mkdirSync(cliBin, { recursive: true });
  writeFileSync(join(cliBin, "dsh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeProfile(profilesRoot, "desktop");
  const mutations = [];
  let desktopVersion = "0.2.0-rc.2";
  const options = {
    ...initialOptions,
    homeDir: root,
    env: { HOME: root, PATH: [cliBin, dirname(desktop)].join(delimiter) },
    windowsCliResolution: { platform: "darwin" },
    runDsh(invocation) {
      if (invocation.args[0] === "--version") {
        return { status: 0, stdout: invocation.command === desktop ? desktopVersion : "0.1.0-rc.6" };
      }
      const [, , name, operation, spec] = invocation.args;
      assert.equal(invocation.command, name === "desktop" ? desktop : "dsh");
      mutations.push({ name, operation, command: invocation.command });
      if (operation === "add") installAdapter(name, spec.slice("file:".length));
      else removeAdapter(name);
      return { status: 0 };
    },
  };
  const installed = await withDshPluginLifecycleLock(options, (lifecycle) => lifecycle.ensureInstalled());
  assert.equal(installed.ok, true, JSON.stringify(installed));
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state.dshCommand, "dsh");
  assert.deepEqual(state.desktopRuntime, { version: 1, command: desktop, dshVersion: "0.2.0-rc.2" });
  assert.deepEqual(mutations.map(({ name }) => name), ["desktop", "web"]);
  assert.deepEqual(
    JSON.parse(readFileSync(join(state.runtimeBundleRoot, ".memorax-code-package.json"), "utf8")).desktopRuntime,
    state.desktopRuntime,
  );
  const noDesktopOnPath = { ...options, env: { HOME: root, PATH: cliBin } };
  const status = collectDshAdapterStatus(noDesktopOnPath);
  assert.equal(status.enabled, true, JSON.stringify(status));
  assert.equal(status.version, "0.1.0-rc.6");
  assert.equal(status.desktopVersion, "0.2.0-rc.2");
  const beforeUpgrade = readFileSync(statePath, "utf8");
  desktopVersion = "0.2.1-alpha.4";
  const drift = collectDshAdapterStatus(noDesktopOnPath);
  assert.equal(drift.ok, false);
  assert.equal(drift.enabled, false);
  assert.equal(drift.reason, "dsh_desktop_version_changed");
  assert.equal(drift.desktopVersion, desktopVersion);
  const activation = await withDshPluginLifecycleLock(noDesktopOnPath, (lifecycle) => lifecycle.activate());
  assert.equal(activation.ok, false);
  assert.equal(activation.reason, "dsh_desktop_version_changed");
  assert.equal(readFileSync(statePath, "utf8"), beforeUpgrade);
  const upgraded = await withDshPluginLifecycleLock(noDesktopOnPath, (lifecycle) => lifecycle.ensureInstalled());
  assert.equal(upgraded.ok, true, JSON.stringify(upgraded));
  for (const report of [installed, status, drift, activation, upgraded]) {
    assert.deepEqual(Object.keys(report).filter((key) => /tested/i.test(key)), []);
  }
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).desktopRuntime.dshVersion, desktopVersion);
  assert.equal(collectDshAdapterStatus(noDesktopOnPath).enabled, true);
  mutations.length = 0;
  const removed = await withDshPluginLifecycleLock(noDesktopOnPath, (lifecycle) => lifecycle.disable());
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.deepEqual(mutations.map(({ name, operation }) => `${operation}:${name}`), [
    "remove:desktop", "remove:web",
  ]);
});

test("Desktop-only installation initializes a regular headless Profile using native bundled config", async (t) => {
  const fixture = await createReconciliationFixture(t);
  const { root, initialOptions, profilesRoot, installAdapter, removeAdapter, statePath, memoraxCodeHome } = fixture;
  rmSync(memoraxCodeHome, { recursive: true, force: true });
  rmSync(profilesRoot, { recursive: true, force: true });
  writeProfile(profilesRoot, "desktop", [HEADLESS_BUNDLE_NAME]);
  rmSync(join(profilesRoot, "node_modules"), { recursive: true, force: true });
  const desktop = writeDesktopLauncher(root);
  const commands = [];
  const options = {
    ...initialOptions,
    homeDir: root,
    env: { HOME: root, PATH: "", MEMORAX_CODE_DSH_DESKTOP_COMMAND: desktop },
    windowsCliResolution: { platform: "darwin" },
    runDsh(invocation) {
      if (invocation.command === "dsh") return { status: 1, error: { code: "ENOENT" } };
      assert.equal(invocation.command, desktop);
      if (invocation.args[0] === "--version") return { status: 0, stdout: "0.2.0-rc.2\n" };
      commands.push(invocation.args);
      if (invocation.args.includes("--dump-default-config")) {
        assert.deepEqual(invocation.args, ["--profile", "headless", "--dump-default-config"]);
        return { status: 0, stdout: `# == ${HEADLESS_BUNDLE_NAME} ==\n` };
      }
      const [, , name, operation, spec] = invocation.args;
      if (operation === "add") {
        if (!existsSync(join(profilesRoot, name))) {
          writeProfile(profilesRoot, name, [HEADLESS_BUNDLE_NAME]);
          rmSync(join(profilesRoot, "node_modules"), { recursive: true, force: true });
        }
        installAdapter(name, spec.slice("file:".length));
      } else removeAdapter(name);
      return { status: 0 };
    },
  };
  const installed = await withDshPluginLifecycleLock(options, (lifecycle) => lifecycle.ensureInstalled());
  assert.equal(installed.ok, true, JSON.stringify(installed));
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state.dshCommand, desktop);
  assert.deepEqual(state.profiles, ["desktop", "headless"]);
  assert.equal(commands.some((args) => args[0] === "--profile" && args[1] === "desktop"), false);
  const persistedOptions = { ...options, env: { HOME: root, PATH: "" } };
  const status = collectDshAdapterStatus(persistedOptions);
  assert.equal(status.installed, true, JSON.stringify(status));
  assert.equal(status.enabled, true, JSON.stringify(status));
  const removed = await withDshPluginLifecycleLock(persistedOptions, (lifecycle) => lifecycle.remove());
  assert.equal(removed.ok, true, JSON.stringify(removed));
});

test("missing or stale Desktop authority fails closed without routing desktop to the npm CLI", async (t) => {
  const fixture = await createReconciliationFixture(t);
  const { root, initialOptions, profilesRoot, statePath, installAdapter, removeAdapter } = fixture;
  writeProfile(profilesRoot, "desktop");
  const desktop = writeDesktopLauncher(root);
  const mutations = [];
  const options = {
    ...initialOptions,
    homeDir: root,
    env: { HOME: root, PATH: "" },
    windowsCliResolution: { platform: "darwin" },
    dshDesktopCommand: desktop,
    runDsh(invocation) {
      if (invocation.args[0] === "--version") return { status: 0, stdout: "0.2.0-rc.2\n" };
      const [, , name, operation, spec] = invocation.args;
      assert.equal(invocation.command, name === "desktop" ? desktop : "dsh");
      mutations.push(`${operation}:${name}`);
      if (operation === "add") installAdapter(name, spec.slice("file:".length));
      else removeAdapter(name);
      return { status: 0 };
    },
  };
  const missing = await withDshPluginLifecycleLock({
    ...options, dshDesktopCommand: join(root, "missing-desktop"),
  }, (lifecycle) => lifecycle.ensureInstalled());
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "dsh_desktop_command_unavailable");
  assert.deepEqual(mutations, []);
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).enabled, false);

  const installed = await withDshPluginLifecycleLock(options, (lifecycle) => lifecycle.ensureInstalled());
  assert.equal(installed.ok, true, JSON.stringify(installed));
  rmSync(desktop);
  const persisted = { ...options, dshDesktopCommand: undefined };
  const status = collectDshAdapterStatus(persisted);
  assert.equal(status.enabled, false);
  assert.equal(status.reason, "dsh_desktop_command_unavailable");
  mutations.length = 0;
  const restarted = await withDshPluginLifecycleLock(persisted, (lifecycle) => lifecycle.ensureInstalled());
  assert.equal(restarted.ok, false);
  assert.equal(restarted.reason, "dsh_desktop_command_unavailable");
  assert.deepEqual(mutations, []);
  const stopped = await withDshPluginLifecycleLock(persisted, (lifecycle) => lifecycle.disable());
  assert.equal(stopped.ok, false);
  assert.deepEqual(stopped.failedProfiles.map(({ name, reason }) => ({ name, reason })), [
    { name: "desktop", reason: "dsh_desktop_command_unavailable" },
  ]);
  assert.deepEqual(mutations, ["remove:web"]);
  assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")).profiles, ["desktop"]);
});

test("failed Desktop reconciliation restores each Profile through its prior native authority", async (t) => {
  const fixture = await createReconciliationFixture(t);
  const { root, initialOptions, profilesRoot, statePath, installAdapter } = fixture;
  writeProfile(profilesRoot, "desktop");
  const desktop = writeDesktopLauncher(join(root, "old-install"));
  const replacement = writeDesktopLauncher(join(root, "new-install"));
  const mutations = [];
  let failUpdate = false;
  let desktopVersion = "0.2.0-rc.2";
  const options = {
    ...initialOptions,
    dshDesktopCommand: desktop,
    windowsCliResolution: { platform: "darwin" },
    runDsh(invocation) {
      if (invocation.args[0] === "--version") {
        return { status: 0, stdout: invocation.command === desktop ? desktopVersion : "0.2.0-rc.2" };
      }
      const [, , name, operation, spec] = invocation.args;
      mutations.push({ name, operation, command: invocation.command, spec });
      if (failUpdate && name === "zulu") return { status: 1 };
      installAdapter(name, spec.slice("file:".length));
      return { status: 0 };
    },
  };
  const installed = await withDshPluginLifecycleLock(options, (lifecycle) => lifecycle.ensureInstalled());
  assert.equal(installed.ok, true, JSON.stringify(installed));
  const priorState = JSON.parse(readFileSync(statePath, "utf8"));
  writeProfile(profilesRoot, "zulu");
  mutations.length = 0;
  failUpdate = true;
  const failed = await withDshPluginLifecycleLock({
    ...options, dshDesktopCommand: replacement,
  }, (lifecycle) => lifecycle.ensureInstalled());
  assert.equal(failed.ok, false);
  assert.equal(failed.enabled, true, JSON.stringify(failed));
  assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), priorState);
  assert.deepEqual(mutations.filter(({ name }) => name === "desktop").map(({ command }) => command), [
    replacement, desktop,
  ]);
  assert.equal(mutations.at(-1).spec, `file:${priorState.runtimeBundleRoot}`);

  desktopVersion = "0.2.1-alpha.4";
  const cannotRestore = await withDshPluginLifecycleLock(options, (lifecycle) => lifecycle.ensureInstalled());
  assert.equal(cannotRestore.ok, false);
  assert.equal(cannotRestore.enabled, false);
  assert.equal(cannotRestore.rollbackFailedProfiles[0].reason, "dsh_desktop_version_changed");
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).enabled, false);
});

function writeDesktopLauncher(root, platform = "darwin") {
  const resources = platform === "win32"
    ? join(root, "DeepSeek Harness", "resources")
    : join(root, "DeepSeek Harness.app", "Contents", "Resources");
  const command = join(resources, "runtime", "cli", "bin", platform === "win32" ? "dsh.cmd" : "dsh");
  const executable = platform === "win32"
    ? resolve(resources, "..", "DeepSeek Harness.exe")
    : resolve(resources, "..", "MacOS", "DeepSeek Harness");
  mkdirSync(dirname(command), { recursive: true });
  mkdirSync(dirname(executable), { recursive: true });
  writeFileSync(command, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(executable, "");
  writeFileSync(join(resources, "app.asar"), "");
  return realpathSync(command);
}

test("failed reconciliation restores the prior authority and removes newly installed Profiles", async (t) => {
  const fixture = await createReconciliationFixture(t);
  const {
    root,
    memoraxCodeHome,
    profilesRoot,
    statePath,
    initialOptions,
    installAdapter,
    removeAdapter,
    priorState,
  } = fixture;

  writeProfile(profilesRoot, "alpha");
  writeProfile(profilesRoot, "zulu");
  const mutations = [];
  const failed = await withDshPluginLifecycleLock({
    ...initialOptions,
    memoraxCodeCommand: join(root, "memorax-code-v2.mjs"),
    runDsh(invocation) {
      if (invocation.args[0] === "--version") return { status: 0, stdout: "0.1.0-rc.6\n" };
      const profileName = invocation.args[2];
      const operation = invocation.args[3];
      mutations.push(`${operation}:${profileName}`);
      if (operation === "add" && profileName === "zulu") return { status: 1 };
      if (operation === "add") {
        installAdapter(profileName, invocation.args[4].slice("file:".length));
      } else {
        removeAdapter(profileName);
      }
      return { status: 0 };
    },
  }, (lifecycle) => lifecycle.ensureInstalled());

  assert.equal(failed.ok, false);
  assert.deepEqual(failed.failedProfiles.map(({ failure, ...profile }) => profile), [
    { name: "zulu", reason: "dsh_command_failed", status: 1 },
  ]);
  assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), priorState);
  assert.deepEqual(mutations, [
    "add:alpha",
    "add:web",
    "add:zulu",
    "remove:alpha",
    "add:web",
  ]);
  const webManifest = JSON.parse(readFileSync(join(profilesRoot, "web", "package.json"), "utf8"));
  assert.equal(
    webManifest.dependencies["@memorax-code/dsh-memorax-code"],
    `file:${priorState.runtimeBundleRoot}`,
  );
  const alphaManifest = JSON.parse(readFileSync(join(profilesRoot, "alpha", "package.json"), "utf8"));
  assert.equal(Object.hasOwn(alphaManifest.dependencies, "@memorax-code/dsh-memorax-code"), false);
  assert.equal(alphaManifest.dsh.profile.bundles.includes("@memorax-code/dsh-memorax-code"), false);
  assert.equal(existsSync(join(
    profilesRoot,
    "alpha",
    "node_modules",
    "@memorax-code",
    "dsh-memorax-code",
  )), false);
  const generations = readdirSync(join(
    memoraxCodeHome,
    "adapters",
    "dsh",
    "runtime",
    "generations",
  ));
  assert.equal(generations.length, 2);
  assert.equal(generations.includes(priorState.runtimeBundleRoot.split(/[/\\]/).at(-1)), true);

  const status = await withDshPluginLifecycleLock(initialOptions, (lifecycle) => lifecycle.status());
  assert.equal(status.ok, true);
  assert.equal(status.enabled, true);
  assert.equal(status.installed, true);
  assert.deepEqual(status.profiles.map(({ name }) => name), ["web"]);
});


test("Windows DSH plugin installation and rollback preserve pnpm arguments without a shell", async (t) => {
  const fixture = await createReconciliationFixture(t);
  const {
    root, profilesRoot, statePath, initialOptions, installAdapter, removeAdapter,
  } = fixture;
  const dshEntrypoint = join(root, "dsh bin.mjs");
  const nodePath = "C:\\test node\\node.exe";
  const preloads = [];
  const mutations = [];
  let failUpdate = false;
  const options = {
    ...initialOptions,
    dshCommand: dshEntrypoint,
    windowsCliResolution: { platform: "win32", nodePath },
    runDsh(invocation) {
      assert.equal(invocation.command, nodePath);
      if (invocation.args.at(-1) === "--version") {
        assert.deepEqual(invocation.args, [dshEntrypoint, "--version"]);
        return { status: 0, stdout: "0.1.5-rc.1\n" };
      }
      assert.equal(invocation.args[0], "--import");
      assert.match(invocation.args[1], /^data:text\/javascript;base64,/);
      assert.equal(invocation.args[2], dshEntrypoint);
      preloads.push(invocation.args[1]);
      const args = invocation.args.slice(3);
      const profileName = args[2];
      const operation = args[3];
      mutations.push({ operation, profileName, spec: args[4] });
      if (failUpdate && operation === "add" && profileName === "zulu") return { status: 1 };
      if (operation === "add") installAdapter(profileName, args[4].slice("file:".length));
      else removeAdapter(profileName);
      return { status: 0 };
    },
  };
  const installed = await withDshPluginLifecycleLock(options, (lifecycle) => (
    lifecycle.ensureInstalled()
  ));
  assert.equal(installed.ok, true, JSON.stringify(installed));
  assert.equal(preloads.length, 1);
  const priorState = JSON.parse(readFileSync(statePath, "utf8"));

  writeProfile(profilesRoot, "alpha");
  writeProfile(profilesRoot, "zulu");
  mutations.length = 0;
  failUpdate = true;
  const failed = await withDshPluginLifecycleLock({
    ...options,
    memoraxCodeCommand: join(root, "memorax-code-v2.mjs"),
  }, (lifecycle) => lifecycle.ensureInstalled());
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.failedProfiles.map(({ name }) => name), ["zulu"]);
  assert.deepEqual(mutations.map(({ operation, profileName }) => operation + ":" + profileName), [
    "add:alpha", "add:web", "add:zulu", "remove:alpha", "add:web",
  ]);
  assert.equal(mutations.at(-1).spec, "file:" + priorState.runtimeBundleRoot);
  assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), priorState);
  assert.equal(preloads.length, 6);
  assert.equal(new Set(preloads).size, 1);

  const scriptPath = join(root, "verify-windows-pnpm-preload.mjs");
  writeFileSync(scriptPath, "await (" + verifyWindowsDshPnpmPreload.toString() + ")(process.argv[2]);\n");
  const checked = spawnSync(process.execPath, [scriptPath, preloads[0]], {
    cwd: root,
    env: { HOME: root, MEMORAX_CODE_HOME: initialOptions.memoraxCodeHome },
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(checked.status, 0, checked.stderr || checked.error?.message);
});

// Execute the emitted preload in a child so builtin and platform mocks cannot
// affect the test runner or other lifecycle tests.
async function verifyWindowsDshPnpmPreload(preload) {
  const { default: assert } = await import("node:assert/strict");
  const { default: childProcess } = await import("node:child_process");
  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");
  const { syncBuiltinESMExports } = await import("node:module");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  path.dirname = path.win32.dirname;
  path.join = path.win32.join;
  path.resolve = path.win32.resolve;
  const calls = [];
  const available = new Set();
  const shims = new Map();
  const result = { status: 17, signal: null, stdout: "native output", stderr: "native error" };
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return result;
  };
  childProcess.spawnSync = spawn;
  fs.existsSync = (candidate) => available.has(candidate);
  fs.statSync = (candidate) => {
    if (available.has(candidate)) return { isFile: () => true };
    throw Object.assign(new Error("missing fixture file"), { code: "ENOENT" });
  };
  const readFile = fs.readFileSync;
  fs.readFileSync = (candidate, ...args) => shims.has(candidate)
    ? shims.get(candidate)
    : readFile(candidate, ...args);
  syncBuiltinESMExports();
  const args = [
    "add",
    "file:C:\\MemoraX home & %MEMORAX_DSH_PATH_PROBE%\\generation",
    "--reporter=append-only",
  ];
  process.argv = [process.execPath, "fake-dsh.js", "plugin", "--profile", "headless", ...args];
  await import(preload);
  const { spawnSync } = await import("node:child_process");
  const originalArgs = [...args];
  const prefix = "C:\\MemoraX Windows 验证 & %MEMORAX_DSH_PATH_PROBE%";
  const nativeCommand = path.join(prefix, "pnpm.exe");
  const shimCommand = path.join(prefix, "pnpm.cmd");
  const pnpmEntrypoint = path.join(prefix, "node_modules", "pnpm", "bin", "pnpm.cjs");
  const options = {
    shell: true,
    cwd: "C:\\DSH 验证 home & %MEMORAX_DSH_PATH_PROBE%",
    env: {
      MEMORAX_DSH_PATH_PROBE: "DECOY",
      Path: '"' + prefix + '";C:\\后备工具',
      Pathext: ".CMD;.EXE",
    },
    stdio: "inherit",
    encoding: "utf8",
    timeout: 1234,
    windowsHide: true,
  };
  for (const fixture of [
    {
      command: shimCommand,
      entrypoint: pnpmEntrypoint,
      shim: '"%_prog%" "%dp0%\\node_modules\\pnpm\\bin\\pnpm.cjs" %*',
    },
    {
      command: shimCommand,
      entrypoint: path.join(prefix, "node_modules", "corepack", "dist", "pnpm.js"),
      shim: '"%_prog%" "%~dp0\\node_modules\\corepack\\dist\\pnpm.js" %*',
      otherEntrypoint: pnpmEntrypoint,
    },
    {
      command: shimCommand,
      entrypoint: path.join(prefix, "node_modules", "pnpm", "pnpm.exe"),
      shim: '"%dp0%\\node_modules\\pnpm\\pnpm.exe" %*',
    },
    { command: nativeCommand },
  ]) {
    calls.length = 0;
    available.clear();
    shims.clear();
    available.add(fixture.command);
    available.add(nativeCommand);
    available.add("C:\\后备工具\\pnpm.exe");
    if (fixture.entrypoint) available.add(fixture.entrypoint);
    if (fixture.otherEntrypoint) available.add(fixture.otherEntrypoint);
    if (fixture.shim) shims.set(fixture.command, fixture.shim);
    assert.equal(spawnSync("pnpm", args, options), result);
    assert.deepEqual(calls, [{
      command: fixture.entrypoint && !/\.exe$/i.test(fixture.entrypoint) ? process.execPath : fixture.entrypoint ?? fixture.command,
      args: fixture.entrypoint && !/\.exe$/i.test(fixture.entrypoint) ? [fixture.entrypoint, ...args] : args,
      options: { ...options, shell: false },
    }]);
    assert.equal(calls[0].options.env, options.env);
    assert.deepEqual(args, originalArgs);
    assert.equal(options.shell, true);
  }

  const cwdCommand = path.join(options.cwd, "pnpm.exe");
  available.add(cwdCommand);
  calls.length = 0;
  assert.equal(spawnSync("pnpm", args, options), result);
  assert.equal(calls[0].command, cwdCommand);
  options.env.NoDefaultCurrentDirectoryInExePath = "1";
  calls.length = 0;
  assert.equal(spawnSync("pnpm", args, options), result);
  assert.equal(calls[0].command, nativeCommand);
  delete options.env.NoDefaultCurrentDirectoryInExePath;

  for (const [command, invocationArgs, invocationOptions] of [
    ["pnpm", args, { ...options, shell: false }],
    ["other-command", args, options],
    ["pnpm", args.map((value) => '"' + value + '"'), options],
  ]) {
    calls.length = 0;
    assert.equal(spawnSync(command, invocationArgs, invocationOptions), result);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, command);
    assert.equal(calls[0].args, invocationArgs);
    assert.equal(calls[0].options, invocationOptions);
  }

  calls.length = 0;
  available.clear();
  const missing = spawnSync("pnpm", args, options);
  assert.equal(missing.error.code, "ENOENT");
  assert.equal(missing.status, null);
  assert.equal(calls.length, 0);

  available.add(shimCommand);
  shims.set(shimCommand, '"node" "unknown-launcher.js" %*');
  const unresolved = spawnSync("pnpm", args, options);
  assert.equal(unresolved.error.code, "ENOEXEC");
  assert.equal(calls.length, 0);

  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  childProcess.spawnSync = spawn;
  syncBuiltinESMExports();
  await import(preload + "#non-windows");
  assert.equal(childProcess.spawnSync, spawn);
}

test("failed rollback removal retains ownership of the residual Profile", async (t) => {
  const fixture = await createReconciliationFixture(t);
  const {
    root,
    profilesRoot,
    statePath,
    initialOptions,
    installAdapter,
    removeAdapter,
    priorState,
  } = fixture;
  writeProfile(profilesRoot, "alpha");
  writeProfile(profilesRoot, "zulu");

  let newRuntimeBundleRoot;
  const failed = await withDshPluginLifecycleLock({
    ...initialOptions,
    memoraxCodeCommand: join(root, "memorax-code-v2.mjs"),
    runDsh(invocation) {
      if (invocation.args[0] === "--version") return { status: 0, stdout: "0.1.0-rc.6\n" };
      const profileName = invocation.args[2];
      const operation = invocation.args[3];
      if (operation === "add" && profileName === "zulu") return { status: 1 };
      if (operation === "remove" && profileName === "alpha") return { status: 1 };
      if (operation === "add") {
        const runtimeBundleRoot = invocation.args[4].slice("file:".length);
        if (profileName === "alpha") newRuntimeBundleRoot = runtimeBundleRoot;
        installAdapter(profileName, runtimeBundleRoot);
      } else {
        removeAdapter(profileName);
      }
      return { status: 0 };
    },
  }, (lifecycle) => lifecycle.ensureInstalled());

  assert.equal(failed.ok, false);
  assert.deepEqual(failed.failedProfiles.map(({ failure, ...profile }) => profile), [
    { name: "zulu", reason: "dsh_command_failed", status: 1 },
  ]);
  assert.deepEqual(failed.rollbackFailedProfiles.map(({ failure, ...profile }) => profile), [
    { name: "alpha", reason: "dsh_command_failed", status: 1 },
  ]);
  assert.equal(failed.failure.cleanupErrorCode, "CLIENT_CLEANUP_FAILED");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state.enabled, true);
  assert.equal(state.runtimeBundleRoot, priorState.runtimeBundleRoot);
  assert.equal(state.memoraxCodeCommand, priorState.memoraxCodeCommand);
  assert.deepEqual(state.profiles, ["alpha", "web"]);
  const alphaManifest = JSON.parse(readFileSync(join(profilesRoot, "alpha", "package.json"), "utf8"));
  assert.equal(
    alphaManifest.dependencies["@memorax-code/dsh-memorax-code"],
    `file:${newRuntimeBundleRoot}`,
  );

  const removedProfiles = [];
  const removed = await withDshPluginLifecycleLock({
    ...initialOptions,
    runDsh(invocation) {
      const profileName = invocation.args[2];
      removedProfiles.push(profileName);
      removeAdapter(profileName);
      return { status: 0 };
    },
  }, (lifecycle) => lifecycle.remove());
  assert.equal(removed.ok, true);
  assert.deepEqual(removedProfiles, ["alpha", "web"]);
  assert.equal(existsSync(statePath), false);
});

for (const value of [null, false, 0, "", [], true, 1, "invalid"]) {
  test(`DSH rejects raw JSON state ${JSON.stringify(value)} rather than treating it as absent`, async (t) => {
    const { initialOptions, statePath } = await createReconciliationFixture(t);
    writeJson(statePath, value);
    const original = readFileSync(statePath, "utf8");
    const options = { ...initialOptions, runDsh: () => assert.fail("invalid state must not invoke DSH") };
    const status = collectDshAdapterStatus(options);
    assert.equal(status.ok, false);
    assert.equal(status.reason, "state_invalid");
    await withDshPluginLifecycleLock(options, (lifecycle) => {
      for (const operation of ["status", "quiesce", "disable", "remove", "ensureInstalled", "activate"]) {
        const report = lifecycle[operation]();
        assert.equal(report.ok, false, operation);
        assert.equal(report.reason, "state_invalid", operation);
        assert.equal(report.skipped, undefined, operation);
        assert.equal(readFileSync(statePath, "utf8"), original, operation);
      }
    });
  });
}

test("DSH treats an absent state file as unmanaged without creating it or invoking DSH", async (t) => {
  const { initialOptions, statePath, profilesRoot } = await createReconciliationFixture(t);
  // Supply Profile-linked version metadata without a discoverable Windows CLI.
  const dshPackageRoot = join(profilesRoot, "node_modules", "@deepseek-ai", "dsh");
  mkdirSync(join(dshPackageRoot, "lib"), { recursive: true });
  writeJson(join(dshPackageRoot, "package.json"), {
    name: "@deepseek-ai/dsh", version: "0.1.0-rc.6", bin: { dsh: "lib/bin.js" },
  });
  writeFileSync(join(dshPackageRoot, "lib", "bin.js"), "#!/usr/bin/env node\n");
  rmSync(statePath);
  assert.equal(existsSync(statePath), false);
  const runDsh = t.mock.fn(() => assert.fail("absent state must not invoke DSH"));
  const options = {
    ...initialOptions,
    windowsCliResolution: { platform: "win32", whereOutput: "" },
    runDsh,
  };
  const status = collectDshAdapterStatus(options);
  assert.equal(status.ok, true);
  assert.equal(status.managed, false);
  assert.equal(status.reason, "not_managed");
  assert.equal(status.skipped, true);
  assert.equal(existsSync(statePath), false);
  await withDshPluginLifecycleLock(options, (lifecycle) => {
    assert.deepEqual(lifecycle.status(), {
      ok: true, action: "dsh-plugin-status", runtime: "dsh",
      installed: false, enabled: false, managed: false, profiles: [],
    });
    assert.equal(existsSync(statePath), false);
    for (const operation of ["quiesce", "disable", "remove", "activate"]) {
      assert.deepEqual(lifecycle[operation](), {
        ok: true, action: `dsh-plugin-${operation}`, runtime: "dsh",
        installed: false, enabled: false, managed: false, skipped: true, reason: "not_managed",
      }, operation);
      assert.equal(existsSync(statePath), false, operation);
    }
  });
  assert.equal(existsSync(statePath), false);
  assert.equal(runDsh.mock.callCount(), 0);
});

for (const unreadable of ["malformed JSON", "directory"]) {
  test(`DSH fails closed on unreadable state (${unreadable})`, async (t) => {
    const { initialOptions, statePath } = await createReconciliationFixture(t);
    const malformed = "{not-valid-json\n";
    if (unreadable === "directory") {
      rmSync(statePath);
      mkdirSync(statePath);
    } else {
      writeFileSync(statePath, malformed);
    }
    const runDsh = t.mock.fn(() => assert.fail("unreadable state must not invoke DSH"));
    const options = { ...initialOptions, runDsh };
    await withDshPluginLifecycleLock(options, (lifecycle) => {
      for (const operation of ["collect", "status", "quiesce", "disable", "remove", "ensureInstalled", "activate"]) {
        const report = operation === "collect" ? collectDshAdapterStatus(options) : lifecycle[operation]();
        assert.equal(report.ok, false, operation);
        assert.equal(report.reason, "state_unreadable", operation);
        assert.equal(report.skipped, undefined, operation);
        if (unreadable === "directory") {
          assert.equal(fs.statSync(statePath).isDirectory(), true, operation);
          assert.deepEqual(readdirSync(statePath), [], operation);
        } else {
          assert.equal(readFileSync(statePath, "utf8"), malformed, operation);
        }
      }
    });
    assert.equal(runDsh.mock.callCount(), 0);
  });
}

test("disabled installed Profiles reuse their generation or replace it with add without removal", async (t) => {
  const { root, initialOptions, statePath, profilesRoot, priorState, installAdapter } = await createReconciliationFixture(t);
  await withDshPluginLifecycleLock(initialOptions, lifecycle => lifecycle.quiesce());
  const mutations = [];
  const options = {
    ...initialOptions,
    runDsh(invocation) {
      if (invocation.args[0] === "--version") return { status: 0, stdout: "0.1.0-rc.6\n" };
      const [, , name, operation, spec] = invocation.args;
      assert.equal(JSON.parse(readFileSync(statePath, "utf8")).enabled, false);
      assert.equal(operation, "add");
      mutations.push({ name, spec });
      installAdapter(name, spec.slice("file:".length));
      return { status: 0 };
    },
  };
  const reused = await withDshPluginLifecycleLock(options, lifecycle => lifecycle.ensureInstalled({ enabled: false }));
  assert.equal(reused.ok, true);
  assert.equal(reused.installed, true);
  assert.equal(reused.enabled, false);
  assert.deepEqual(mutations, []);
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).runtimeBundleRoot, priorState.runtimeBundleRoot);

  const replaced = await withDshPluginLifecycleLock({ ...options, memoraxCodeCommand: join(root, "next-cli.mjs") },
    lifecycle => lifecycle.ensureInstalled({ enabled: false }));
  const current = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(replaced.ok, true);
  assert.equal(replaced.installed, true);
  assert.equal(replaced.enabled, false);
  assert.equal(current.enabled, false);
  assert.notEqual(current.runtimeBundleRoot, priorState.runtimeBundleRoot);
  assert.deepEqual(current.profiles, priorState.profiles);
  assert.deepEqual(mutations, [{ name: "web", spec: `file:${current.runtimeBundleRoot}` }]);
  assert.equal(JSON.parse(readFileSync(join(profilesRoot, "web", "package.json"), "utf8"))
    .dependencies["@memorax-code/dsh-memorax-code"], `file:${current.runtimeBundleRoot}`);
});

test("quiesce publishes the inert authority without invoking DSH or removing Profiles", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "memorax-code-dsh-quiesce-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const memoraxCodeHome = join(root, "memorax-code-home");
  const dshHome = join(root, "dsh-home");
  const statePath = join(memoraxCodeHome, "adapters", "dsh", "state.json");
  const oldAdapterRoot = join(root, "previous-package", "lib", "memorax-code-dsh-adapter");
  const runtimeBundleRoot = join(
    memoraxCodeHome,
    "adapters",
    "dsh",
    "runtime",
    "generations",
    "generation-1",
  );
  const profileManifestPath = join(dshHome, "profiles", "web", "package.json");
  mkdirSync(join(dshHome, "profiles", "web"), { recursive: true });
  mkdirSync(join(memoraxCodeHome, "adapters", "dsh"), { recursive: true });
  writeFileSync(profileManifestPath, `${JSON.stringify({
    dependencies: { "@memorax-code/dsh-memorax-code": `file:${runtimeBundleRoot}` },
    dsh: { profile: { bundles: ["@memorax-code/dsh-memorax-code"] } },
  })}\n`);
  writeFileSync(statePath, `${JSON.stringify({
    version: 1,
    runtime: "dsh",
    integration: "plugin",
    enabled: true,
    dshHome,
    memoraxCodeHome,
    adapterRoot: oldAdapterRoot,
    runtimeBundleRoot,
    memoraxCodeCommand: "memorax-code",
    dshCommand: "dsh",
    dshVersion: "0.1.0-rc.6",
    profiles: ["web"],
    updatedAt: "2026-08-15T12:00:00.000Z",
  })}\n`);

  const report = await withDshPluginLifecycleLock({
    dshHome,
    memoraxCodeHome,
    adapterRoot: join(root, "current-package", "lib", "memorax-code-dsh-adapter"),
    runDsh: () => assert.fail("quiesce must not invoke DSH"),
  }, (lifecycle) => lifecycle.quiesce());

  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(report.ok, true);
  assert.equal(report.action, "dsh-plugin-quiesce");
  assert.equal(report.enabled, false);
  assert.equal(report.managed, true);
  assert.equal(report.authorityEnabled, false);
  assert.equal(report.previouslyEnabled, true);
  assert.equal(report.revision, state.updatedAt);
  assert.deepEqual(report.profiles, ["web"]);
  assert.equal(state.enabled, false);
  assert.equal(state.adapterRoot, oldAdapterRoot);
  assert.deepEqual(state.profiles, ["web"]);
  assert.equal(
    JSON.parse(readFileSync(profileManifestPath, "utf8"))
      .dependencies["@memorax-code/dsh-memorax-code"],
    `file:${runtimeBundleRoot}`,
  );

  let removalInvocation;
  const removed = await withDshPluginLifecycleLock({
    dshHome,
    memoraxCodeHome,
    adapterRoot: join(root, "removed-package", "lib", "memorax-code-dsh-adapter"),
    windowsCliResolution: { resolvedCommand: "fixture-dsh.exe" },
    runDsh: (invocation) => {
      removalInvocation = invocation;
      const manifest = JSON.parse(readFileSync(profileManifestPath, "utf8"));
      delete manifest.dependencies["@memorax-code/dsh-memorax-code"];
      manifest.dsh.profile.bundles = [];
      writeFileSync(profileManifestPath, `${JSON.stringify(manifest)}\n`);
      return { status: 0 };
    },
  }, (lifecycle) => lifecycle.remove());

  assert.equal(removed.ok, true);
  assert.equal(removalInvocation.cwd, dshHome);
  assert.equal(existsSync(statePath), false);
});

test("quiesce preserves the not-managed lifecycle result", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "memorax-code-dsh-quiesce-empty-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const report = await withDshPluginLifecycleLock({
    dshHome: join(root, "dsh-home"),
    memoraxCodeHome: join(root, "memorax-code-home"),
    adapterRoot: join(root, "adapter"),
  }, (lifecycle) => lifecycle.quiesce());

  assert.deepEqual(report, {
    ok: true,
    action: "dsh-plugin-quiesce",
    runtime: "dsh",
    installed: false,
    enabled: false,
    managed: false,
    skipped: true,
    reason: "not_managed",
  });
});

test("restores the persisted DSH home when DSH_HOME is not configured", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "memorax-code-dsh-persisted-home-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, "home");
  const memoraxCodeHome = join(homeDir, ".memorax-code");
  const dshHome = join(root, "persisted-dsh-home");
  const adapterRoot = join(root, "adapter");
  const runtimeBundleRoot = join(
    memoraxCodeHome,
    "adapters",
    "dsh",
    "runtime",
    "generations",
    "generation-1",
  );
  const statePath = join(memoraxCodeHome, "adapters", "dsh", "state.json");
  writeProfile(join(dshHome, "profiles"), "web");
  mkdirSync(dirname(statePath), { recursive: true });
  writeJson(statePath, {
    version: 1,
    runtime: "dsh",
    integration: "plugin",
    enabled: false,
    dshHome,
    memoraxCodeHome,
    adapterRoot,
    runtimeBundleRoot,
    memoraxCodeCommand: "memorax-code",
    dshCommand: "dsh",
    dshVersion: "0.1.0-rc.6",
    profiles: ["web"],
    updatedAt: "2026-08-15T12:00:00.000Z",
  });

  const report = await withDshPluginLifecycleLock({
    adapterRoot,
    env: {},
    homeDir,
    memoraxCodeHome,
  }, (lifecycle) => lifecycle.status());

  assert.equal(report.ok, true);
  assert.equal(report.managed, true);
  assert.deepEqual(report.profiles, [{ name: "web", exists: true, installed: false }]);
});

test("reports drift and rejects activation when the managed worker loses its headless bundle", async (t) => {
  const fixture = await createReconciliationFixture(t);
  const {
    profilesRoot,
    initialOptions,
  } = fixture;
  const manifestPath = join(profilesRoot, "web", "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.dsh.profile.bundles = manifest.dsh.profile.bundles
    .filter((name) => name !== HEADLESS_BUNDLE_NAME);
  writeJson(manifestPath, manifest);

  const publicStatus = collectDshAdapterStatus(initialOptions);
  assert.equal(publicStatus.ok, true);
  assert.equal(publicStatus.installed, false);
  assert.equal(publicStatus.enabled, false);
  assert.equal(publicStatus.reason, "profile_drift");

  const activation = await withDshPluginLifecycleLock(initialOptions, (lifecycle) => {
    const status = lifecycle.status();
    assert.equal(status.installed, false);
    assert.equal(status.enabled, false);
    return lifecycle.activate();
  });
  assert.equal(activation.ok, false);
  assert.equal(activation.reason, "managed_profiles_not_installed");
});

test("does not accept a stale headless bundle declaration without an installed module", async (t) => {
  const fixture = await createReconciliationFixture(t);
  const {
    profilesRoot,
    initialOptions,
  } = fixture;
  rmSync(join(profilesRoot, "node_modules", ...HEADLESS_BUNDLE_NAME.split("/")), {
    recursive: true,
    force: true,
  });

  const publicStatus = collectDshAdapterStatus(initialOptions);
  assert.equal(publicStatus.ok, true);
  assert.equal(publicStatus.installed, false);
  assert.equal(publicStatus.enabled, false);
  assert.equal(publicStatus.reason, "profile_drift");

  const activation = await withDshPluginLifecycleLock(initialOptions, (lifecycle) => {
    const status = lifecycle.status();
    assert.equal(status.installed, false);
    assert.equal(status.enabled, false);
    return lifecycle.activate();
  });
  assert.equal(activation.ok, false);
  assert.equal(activation.reason, "managed_profiles_not_installed");
});

test("uses the selected DSH installation before the legacy Profile module tree", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "memorax-code-dsh-install-anchor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapterRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const dshHome = join(root, "dsh-home");
  const profilesRoot = join(dshHome, "profiles");
  const installRoot = join(root, "native", "node_modules", "@deepseek-ai", "dsh");
  const entrypoint = join(installRoot, "lib", "bin.js");
  const headlessRoot = join(installRoot, "node_modules", ...HEADLESS_BUNDLE_NAME.split("/"));
  mkdirSync(dirname(entrypoint), { recursive: true });
  writeJson(join(installRoot, "package.json"), {
    name: "@deepseek-ai/dsh", version: "0.1.2-rc.1", bin: { dsh: "lib/bin.js" },
  });
  writeFileSync(entrypoint, "#!/usr/bin/env node\n");
  chmodSync(entrypoint, 0o755);
  mkdirSync(headlessRoot, { recursive: true });
  writeJson(join(headlessRoot, "package.json"), { name: HEADLESS_BUNDLE_NAME, main: "index.js" });
  writeFileSync(join(headlessRoot, "index.js"), "module.exports = {};\n");
  writeProfile(profilesRoot, "web", ["@deepseek-ai/dsh-base"]);
  const binRoot = join(root, "bin");
  mkdirSync(binRoot);
  // Exercise the same symlink resolution as a POSIX npm global command.
  if (process.platform !== "win32") symlinkSync(entrypoint, join(binRoot, "dsh"));
  const calls = [];
  const options = {
    adapterRoot, dshHome, memoraxCodeHome: join(root, "state"),
    dshCommand: process.platform === "win32" ? entrypoint : "dsh",
    env: { PATH: binRoot },
    runDsh(invocation) {
      const args = dshArguments(invocation);
      if (args[0] === "--version") return { status: 0, stdout: "0.1.2-rc.1\n" };
      assert.deepEqual([args[0], args[1], args[3]], ["plugin", "--profile", "add"]);
      calls.push(args[2]);
      const profileRoot = join(profilesRoot, args[2]);
      if (!existsSync(join(profileRoot, "package.json"))) {
        writeProfile(profilesRoot, args[2], []);
        const manifest = JSON.parse(readFileSync(join(profileRoot, "package.json"), "utf8"));
        manifest.dsh.profile.bundles.push(HEADLESS_BUNDLE_NAME);
        writeJson(join(profileRoot, "package.json"), manifest);
      }
      const runtimeRoot = args[4].slice("file:".length);
      const packageName = JSON.parse(readFileSync(join(runtimeRoot, "package.json"), "utf8")).name;
      const installedRoot = join(profileRoot, "node_modules", ...packageName.split("/"));
      mkdirSync(dirname(installedRoot), { recursive: true });
      cpSync(runtimeRoot, installedRoot, { recursive: true });
      const manifest = JSON.parse(readFileSync(join(profileRoot, "package.json"), "utf8"));
      manifest.dependencies[packageName] = args[4];
      manifest.dsh.profile.bundles.push(packageName);
      writeJson(join(profileRoot, "package.json"), manifest);
      return { status: 0 };
    },
  };
  const result = await withDshPluginLifecycleLock(options, (lifecycle) => {
    const installed = lifecycle.ensureInstalled({ enabled: false });
    assert.equal(installed.ok, true, JSON.stringify(installed));
    assert.equal(lifecycle.status().installed, true);
    assert.equal(lifecycle.activate().ok, true);
    return installed;
  });
  assert.deepEqual(result.installedProfiles, ["headless", "web"]);
  assert.equal(existsSync(join(profilesRoot, "node_modules")), false);
  assert.equal(collectDshAdapterStatus(options).enabled, true);
  await withDshPluginLifecycleLock(options, (lifecycle) => {
    assert.equal(lifecycle.ensureInstalled().ok, true);
  });
  assert.deepEqual(calls, ["headless", "web"]);

  // A valid legacy copy must not mask a broken copy selected by modern DSH.
  const legacyRoot = join(profilesRoot, "node_modules", ...HEADLESS_BUNDLE_NAME.split("/"));
  mkdirSync(dirname(legacyRoot), { recursive: true });
  cpSync(headlessRoot, legacyRoot, { recursive: true });
  rmSync(join(headlessRoot, "index.js"));
  assert.equal(collectDshAdapterStatus(options).installed, false);
  await withDshPluginLifecycleLock(options, (lifecycle) => {
    assert.equal(lifecycle.status().installed, false);
    assert.equal(lifecycle.activate().reason, "managed_profiles_not_installed");
  });

  // Older DSH installations expose built-ins only through this shared tree.
  rmSync(headlessRoot, { recursive: true });
  assert.equal(collectDshAdapterStatus(options).installed, true);
  await withDshPluginLifecycleLock(options, (lifecycle) => {
    assert.equal(lifecycle.status().installed, true);
    assert.equal(lifecycle.activate().ok, true);
  });
});

for (const enabled of [true, false]) {
  test(`migrates the managed legacy package identity and restores ${enabled ? "enabled" : "disabled"} authority on failure`, async (t) => {
    const fixture = await createReconciliationFixture(t);
    const {
      profilesRoot,
      statePath,
      initialOptions,
      installAdapter,
      removeAdapter,
      priorState,
    } = fixture;
    const legacyPackageName = "@memorax-code/dsh-adapter";
    const currentPackageName = "@memorax-code/dsh-memorax-code";

    removeAdapter("web", currentPackageName);
    const legacyRuntimeBundleRoot = join(dirname(priorState.runtimeBundleRoot), "legacy-generation");
    cpSync(priorState.runtimeBundleRoot, legacyRuntimeBundleRoot, { recursive: true });
    const legacyRuntimeManifestPath = join(legacyRuntimeBundleRoot, "package.json");
    writeJson(legacyRuntimeManifestPath, {
      ...JSON.parse(readFileSync(legacyRuntimeManifestPath, "utf8")),
      name: legacyPackageName,
    });
    const legacyMetadataPath = join(legacyRuntimeBundleRoot, ".memorax-code-package.json");
    writeJson(legacyMetadataPath, {
      ...JSON.parse(readFileSync(legacyMetadataPath, "utf8")),
      runtimeBundleRoot: legacyRuntimeBundleRoot,
    });
    installAdapter("web", legacyRuntimeBundleRoot);
    writeProfile(profilesRoot, "headless", [HEADLESS_BUNDLE_NAME]);
    installAdapter("headless", legacyRuntimeBundleRoot);
    let legacyState = {
      ...priorState,
      enabled,
      runtimeBundleRoot: legacyRuntimeBundleRoot,
      profiles: ["headless", "web"],
      updatedAt: "2026-08-15T13:00:00.000Z",
    };
    writeJson(statePath, legacyState);

    let failWeb = true;
    const migrationOptions = {
      ...initialOptions,
      runDsh(invocation) {
        if (invocation.args[0] === "--version") return { status: 0, stdout: "0.1.0-rc.6\n" };
        const profileName = invocation.args[2];
        const operation = invocation.args[3];
        if (operation === "add") {
          if (failWeb
            && profileName === "web"
            && invocation.args[4] !== `file:${legacyState.runtimeBundleRoot}`) {
            return { status: 1 };
          }
          installAdapter(profileName, invocation.args[4].slice("file:".length));
        } else {
          removeAdapter(profileName, invocation.args[4]);
        }
        return { status: 0 };
      },
    };

    const statusBeforeMigration = collectDshAdapterStatus(migrationOptions);
    assert.equal(statusBeforeMigration.ok, true);
    assert.equal(statusBeforeMigration.installed, true);
    assert.equal(statusBeforeMigration.enabled, enabled);
    const reactivated = await withDshPluginLifecycleLock(migrationOptions, (lifecycle) => {
      const quiesced = lifecycle.quiesce();
      assert.equal(quiesced.previouslyEnabled, enabled);
      assert.equal(lifecycle.status().installed, true);
      return enabled ? lifecycle.activate() : quiesced;
    });
    assert.equal(reactivated.ok, true);
    assert.equal(reactivated.enabled, enabled);
    legacyState = JSON.parse(readFileSync(statePath, "utf8"));

    const failed = await withDshPluginLifecycleLock(migrationOptions, (lifecycle) => (
      lifecycle.ensureInstalled({ enabled })
    ));
    assert.equal(failed.ok, false);
    assert.deepEqual(failed.failedProfiles.map(({ failure, ...profile }) => profile), [
      { name: "web", reason: "dsh_command_failed", status: 1 },
    ]);
    assert.equal(failed.rollbackFailedProfiles, undefined);
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), legacyState);
    for (const profileName of legacyState.profiles) {
      const manifest = JSON.parse(readFileSync(
        join(profilesRoot, profileName, "package.json"),
        "utf8",
      ));
      assert.equal(Object.hasOwn(manifest.dependencies, legacyPackageName), true);
      assert.equal(Object.hasOwn(manifest.dependencies, currentPackageName), false);
    }

    failWeb = false;
    const migrated = await withDshPluginLifecycleLock(migrationOptions, (lifecycle) => (
      lifecycle.ensureInstalled({ enabled })
    ));
    assert.equal(migrated.ok, true);
    assert.equal(migrated.installed, true);
    assert.equal(migrated.enabled, enabled);
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")).enabled, enabled);
    for (const profileName of legacyState.profiles) {
      const profileRoot = join(profilesRoot, profileName);
      const manifest = JSON.parse(readFileSync(join(profileRoot, "package.json"), "utf8"));
      assert.equal(Object.hasOwn(manifest.dependencies, legacyPackageName), false);
      assert.equal(Object.hasOwn(manifest.dependencies, currentPackageName), true);
      assert.equal(existsSync(join(
        profileRoot,
        "node_modules",
        ...legacyPackageName.split("/"),
      )), false);
      assert.equal(existsSync(join(
        profileRoot,
        "node_modules",
        ...currentPackageName.split("/"),
      )), true);
    }
    const status = await withDshPluginLifecycleLock(initialOptions, (lifecycle) => lifecycle.status());
    assert.equal(status.ok, true);
    assert.equal(status.installed, true);
    assert.equal(status.enabled, enabled);
  });
}

test("managed DSH discovery failures are not optional skips", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "memorax-code-dsh-managed-discovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const memoraxCodeHome = join(root, "memorax-code-home");
  const dshHome = join(root, "dsh-home");
  const adapterRoot = join(root, "adapter");
  const statePath = join(memoraxCodeHome, "adapters", "dsh", "state.json");
  const runtimeBundleRoot = join(
    memoraxCodeHome,
    "adapters",
    "dsh",
    "runtime",
    "generations",
    "generation-1",
  );
  mkdirSync(dirname(statePath), { recursive: true });
  writeJson(statePath, {
    version: 1,
    runtime: "dsh",
    integration: "plugin",
    enabled: true,
    dshHome,
    memoraxCodeHome,
    adapterRoot,
    runtimeBundleRoot,
    memoraxCodeCommand: "memorax-code",
    dshCommand: "dsh",
    dshVersion: "0.1.0-rc.6",
    profiles: ["web"],
    updatedAt: "2026-08-15T12:00:00.000Z",
  });

  const missingProfiles = await withDshPluginLifecycleLock({
    adapterRoot,
    dshHome,
    memoraxCodeHome,
    runDsh: () => assert.fail("missing managed Profiles must fail before probing DSH"),
  }, (lifecycle) => lifecycle.ensureInstalled({ enabled: false }));
  assert.equal(missingProfiles.ok, false);
  assert.equal(missingProfiles.managed, true);
  assert.equal(missingProfiles.skipped, undefined);
  assert.equal(missingProfiles.reason, "no_existing_profiles");

  const profileRoot = join(dshHome, "profiles", "web");
  mkdirSync(profileRoot, { recursive: true });
  writeJson(join(profileRoot, "package.json"), {
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  });
  writeJson(statePath, {
    ...JSON.parse(readFileSync(statePath, "utf8")),
    enabled: true,
    profiles: ["web"],
  });
  const unavailable = await withDshPluginLifecycleLock({
    adapterRoot,
    dshHome,
    memoraxCodeHome,
    windowsCliResolution: { resolvedCommand: "fixture-dsh.exe" },
    runDsh: () => ({ status: 1, error: Object.assign(new Error("missing dsh"), { code: "ENOENT" }) }),
  }, (lifecycle) => lifecycle.ensureInstalled({ enabled: false }));
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.managed, true);
  assert.equal(unavailable.skipped, undefined);
  assert.equal(unavailable.reason, "dsh_version_unavailable");
  assert.deepEqual(unavailable.failure, {
    errorCode: "CLIENT_NATIVE_COMMAND_FAILED", stage: "native-command", systemCode: "ENOENT",
    commandExitCode: 1, failureReason: "not_found",
  });
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).enabled, false);
});

test("an unmanaged existing Profile does not hide an unavailable DSH command", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "memorax-code-dsh-unmanaged-discovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dshHome = join(root, "dsh-home");
  const profileRoot = join(dshHome, "profiles", "web");
  mkdirSync(profileRoot, { recursive: true });
  writeJson(join(profileRoot, "package.json"), {
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  });

  const report = await withDshPluginLifecycleLock({
    adapterRoot: join(root, "adapter"),
    dshHome,
    memoraxCodeHome: join(root, "memorax-code-home"),
    windowsCliResolution: { resolvedCommand: "fixture-dsh.exe" },
    runDsh: () => ({ status: 1, error: Object.assign(new Error("missing dsh"), { code: "ENOENT" }) }),
  }, (lifecycle) => lifecycle.ensureInstalled({ enabled: false }));
  assert.equal(report.ok, false);
  assert.equal(report.managed, false);
  assert.equal(report.skipped, undefined);
  assert.equal(report.reason, "dsh_version_unavailable");
});

test("reports pnpm missing from DSH's native Profile plugin manager", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "memorax-code-dsh-pnpm-missing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapterRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const dshHome = join(root, "dsh-home");
  const memoraxCodeHome = join(root, "memorax-code-home");
  writeProfile(join(dshHome, "profiles"), "web", [HEADLESS_BUNDLE_NAME]);

  const report = await withDshPluginLifecycleLock({
    adapterRoot,
    dshHome,
    memoraxCodeHome,
    windowsCliResolution: { resolvedCommand: "fixture-dsh.exe" },
    runDsh(invocation) {
      return invocation.args[0] === "--version"
        ? { status: 0, stdout: "0.1.0-rc.6\n" }
        : {
            status: 127,
            stderr: "dsh: pnpm not found on PATH — install pnpm to manage profile plugins\n",
          };
    },
  }, (lifecycle) => lifecycle.ensureInstalled({ enabled: false }));

  assert.equal(report.ok, false);
  assert.equal(report.reason, "pnpm_not_found");
  assert.deepEqual(report.failedProfiles.map(({ failure, ...profile }) => profile), [
    { name: "web", reason: "pnpm_not_found", status: 127 },
  ]);
  assert.deepEqual(report.failure, {
    errorCode: "CLIENT_NATIVE_COMMAND_FAILED", stage: "native-command", commandExitCode: 127,
    failureReason: "exit_status",
  });
  assert.equal(JSON.stringify(report.failure).includes("pnpm not found"), false);

  const originalRename = fs.renameSync;
  const originalRemove = fs.rmSync;
  const runtimeRoot = join(memoraxCodeHome, "adapters", "dsh", "runtime", "generations");
  const publishError = Object.assign(new Error(`private publication failure ${root}`), { code: "EPERM" });
  fs.renameSync = (source, destination) => {
    if (dirname(destination) === runtimeRoot && source.endsWith(".tmp")) throw publishError;
    return originalRename(source, destination);
  };
  fs.rmSync = (target, ...args) => {
    if (dirname(target) === runtimeRoot && target.endsWith(".tmp")) {
      throw Object.assign(new Error("private cleanup failure"), { code: "EIO" });
    }
    return originalRemove(target, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(withDshPluginLifecycleLock({
      adapterRoot, dshHome, memoraxCodeHome, memoraxCodeCommand: join(root, "next-cli.mjs"),
      windowsCliResolution: { resolvedCommand: "fixture-dsh.exe" },
      runDsh: () => ({ status: 0, stdout: "0.1.0-rc.6\n" }),
    }, (lifecycle) => lifecycle.ensureInstalled({ enabled: false })), (error) => {
      assert.equal(error, publishError);
      assert.deepEqual(error.failure, {
        errorCode: "CLIENT_RUNTIME_PUBLISH_FAILED", stage: "runtime-publish", systemCode: "EPERM",
        cleanupErrorCode: "CLIENT_CLEANUP_FAILED", cleanupSystemCode: "EIO",
      });
      assert.equal(JSON.stringify(error.failure).includes(root), false);
      return true;
    });
  } finally {
    fs.renameSync = originalRename;
    fs.rmSync = originalRemove;
    syncBuiltinESMExports();
  }
});

test("uses the DSH runtime already linked by Profiles and refreshes it on reconciliation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "memorax-code-dsh-runtime-bundle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapterRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const adapterManifest = JSON.parse(readFileSync(join(adapterRoot, "package.json"), "utf8"));
  const memoraxCodeHome = join(root, "memorax-code-home");
  const dshHome = join(root, "dsh-home");
  const profilesRoot = join(dshHome, "profiles");
  const webRoot = join(profilesRoot, "web");
  const webManifestPath = join(webRoot, "package.json");
  const packRoot = join(root, "packs");
  mkdirSync(webRoot, { recursive: true });
  mkdirSync(packRoot, { recursive: true });
  writeJson(webManifestPath, {
    name: "dsh-profile-web",
    version: "1.0.0",
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
    ] } },
  });
  const dshPackageRoot = join(
    profilesRoot,
    "node_modules",
    "@deepseek-ai",
    "dsh",
  );
  const dshEntrypoint = join(dshPackageRoot, "lib", "bin.js");
  mkdirSync(dirname(dshEntrypoint), { recursive: true });
  writeJson(join(dshPackageRoot, "package.json"), {
    name: "@deepseek-ai/dsh",
    version: "0.1.0-rc.6",
    bin: { dsh: "lib/bin.js" },
  });
  writeFileSync(dshEntrypoint, "#!/usr/bin/env node\n");

  let directDshVersion;
  let directProbeCalls = 0;
  let addCalls = 0;
  let packedFiles;
  const options = {
    adapterRoot,
    dshHome,
    memoraxCodeHome,
    memoraxCodeCommand: join(root, "memorax-code.mjs"),
    windowsCliResolution: { whereOutput: "fixture-dsh.exe" },
    runDsh(invocation) {
      if (invocation.command === "dsh" || invocation.command === "fixture-dsh.exe" && invocation.args[0] === "--version") {
        directProbeCalls += 1;
        assert.deepEqual(invocation.args, ["--version"]);
        if (directDshVersion) {
          return { status: 0, stdout: `${directDshVersion}\n` };
        }
        return {
          status: 1,
          error: Object.assign(new Error("missing dsh"), { code: "ENOENT" }),
        };
      }
      assert.equal(invocation.command, process.execPath);
      const dshArgs = dshArguments(invocation);
      assert(invocation.args.includes(dshEntrypoint));
      assert.deepEqual(
        [dshArgs[0], dshArgs[1], dshArgs[3]],
        ["plugin", "--profile", "add"],
      );
      const profileName = dshArgs[2];
      if (profileName === "headless") {
        writeProfile(profilesRoot, profileName, [
          "@deepseek-ai/dsh-base",
          HEADLESS_BUNDLE_NAME,
        ]);
      }
      const profileRoot = join(profilesRoot, profileName);
      const profileManifestPath = join(profileRoot, "package.json");
      addCalls += 1;
      const runtimeBundleRoot = dshArgs[4].slice("file:".length);
      if (packedFiles === undefined) {
        const pack = spawnSync(npmCommand[0], [
          ...npmCommand.slice(1),
          "pack",
          runtimeBundleRoot,
          "--json",
          `--pack-destination=${packRoot}`,
        ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        assert.equal(pack.status, 0, pack.stderr);
        packedFiles = JSON.parse(pack.stdout)[0].files.map(({ path }) => path).sort();
      }
      const install = spawnSync(npmCommand[0], [
        ...npmCommand.slice(1),
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--package-lock=false",
        dshArgs[4],
      ], { cwd: profileRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      assert.equal(install.status, 0, install.stderr);
      const manifest = JSON.parse(readFileSync(profileManifestPath, "utf8"));
      if (!manifest.dsh.profile.bundles.includes("@memorax-code/dsh-memorax-code")) {
        manifest.dsh.profile.bundles.push("@memorax-code/dsh-memorax-code");
      }
      writeJson(profileManifestPath, manifest);
      return { status: 0 };
    },
  };

  const first = await withDshPluginLifecycleLock(options, (lifecycle) => (
    lifecycle.ensureInstalled({ enabled: false })
  ));
  assert.equal(first.ok, true);
  assert.equal(first.installed, true);
  assert.equal(first.enabled, false);
  assert.deepEqual(first.detectedProfiles, ["web"]);
  assert.deepEqual(first.installedProfiles, ["headless", "web"]);
  assert.equal(addCalls, 2);
  assert.equal(existsSync(join(adapterRoot, ".memorax-code-package.json")), false);

  const statePath = join(memoraxCodeHome, "adapters", "dsh", "state.json");
  const firstState = JSON.parse(readFileSync(statePath, "utf8"));
  assert.deepEqual(firstState.profiles, ["headless", "web"]);
  assert.equal(firstState.dshCommand, dshEntrypoint);
  assert.equal(firstState.dshVersion, "0.1.0-rc.6");
  assert.equal(directProbeCalls, 1);
  assert.match(firstState.runtimeBundleRoot, /[/\\]runtime[/\\]generations[/\\][0-9a-f]{64}$/);
  assert.equal(existsSync(join(firstState.runtimeBundleRoot, "src", "profile-lifecycle.mjs")), false);
  assert.equal(existsSync(join(
    firstState.runtimeBundleRoot,
    "memorax-code-adapter-common",
    "src",
    "windows-cli-invocation.mjs",
  )), true);
  assert.equal(existsSync(join(
    firstState.runtimeBundleRoot,
    "memorax-code-adapter-common",
    "src",
    "backend-command.mjs",
  )), true);
  assert.deepEqual(packedFiles, ["package.json", ...adapterManifest.files].sort());
  const workMemoryReference = "skills/memorax-code/references/work-memory.md";
  assert.ok(packedFiles.includes(workMemoryReference));
  const installedRoot = join(
    profilesRoot,
    "headless",
    "node_modules",
    "@memorax-code",
    "dsh-memorax-code",
  );
  assert.deepEqual(
    readFileSync(join(installedRoot, workMemoryReference)),
    readFileSync(join(adapterRoot, "..", "memorax-code-codex-adapter", workMemoryReference)),
  );
  const installed = await import(pathToFileURL(join(installedRoot, "src", "index.mjs")).href);
  assert.equal(installed.name, "memorax-code");
  await withDshPluginLifecycleLock(options, lifecycle => {
    assert.equal(lifecycle.activate().ok, true);
    assert.equal(lifecycle.quiesce().ok, true);
  });
  let contextRead = false;
  const inactiveContext = new Proxy({}, {
    get() {
      contextRead = true;
      throw new Error("disabled DSH integration must not inspect Cordis context");
    },
  });
  assert.doesNotThrow(() => installed.apply(inactiveContext));
  assert.equal(contextRead, false);

  const installedMetadataPath = join(installedRoot, ".memorax-code-package.json");
  const installedMetadata = readFileSync(installedMetadataPath, "utf8");
  writeFileSync(installedMetadataPath, "{}\n");
  assert.doesNotThrow(() => installed.apply(inactiveContext));
  assert.equal(contextRead, false);
  writeFileSync(installedMetadataPath, installedMetadata);

  const second = await withDshPluginLifecycleLock(options, (lifecycle) => (
    lifecycle.ensureInstalled({ enabled: false })
  ));
  const secondState = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(second.ok, true);
  assert.equal(addCalls, 2);
  assert.equal(secondState.runtimeBundleRoot, firstState.runtimeBundleRoot);
  assert.equal(directProbeCalls, 1);
  assert.deepEqual(
    readdirSync(join(memoraxCodeHome, "adapters", "dsh", "runtime", "generations")),
    [firstState.runtimeBundleRoot.split(/[/\\]/).at(-1)],
  );

  const activated = await withDshPluginLifecycleLock(options, (lifecycle) => (
    lifecycle.activate()
  ));
  assert.equal(activated.ok, true, JSON.stringify(activated));
  assert.equal(activated.enabled, true);
  assert.equal(contextRead, false, "activation must not register listeners for an apply skipped during quiescence");
  const reloadedListeners = new Map();
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, service: "memorax-code-backend" }));
  installed.apply({
    sessions: { flush: async () => true },
    sessionPersistence: { readFrom: async () => ({ events: [] }) },
    on: (name, listener) => reloadedListeners.set(name, listener),
  });
  assert.ok(reloadedListeners.has("agent/pre-step"), "a DSH reload must apply the plugin again");
  directDshVersion = "0.1.1-rc.2";
  rmSync(dshPackageRoot, { recursive: true, force: true });
  const stale = collectDshAdapterStatus(options);
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, "dsh_profile_runtime_stale");
  assert.equal(directProbeCalls, 1);

  mkdirSync(dirname(dshEntrypoint), { recursive: true });
  writeJson(join(dshPackageRoot, "package.json"), {
    name: "@deepseek-ai/dsh",
    version: "0.1.1-rc.1",
    bin: { dsh: "lib/bin.js" },
  });
  writeFileSync(dshEntrypoint, "#!/usr/bin/env node\n");
  const updated = await withDshPluginLifecycleLock(options, (lifecycle) => (
    lifecycle.ensureInstalled({ enabled: false })
  ));
  const updatedState = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(updated.ok, true);
  assert.equal(addCalls, 4);
  assert.equal(directProbeCalls, 1);
  assert.equal(updatedState.dshCommand, dshEntrypoint);
  assert.equal(updatedState.dshVersion, "0.1.1-rc.1");
  assert.notEqual(updatedState.runtimeBundleRoot, firstState.runtimeBundleRoot);
  assert.deepEqual(
    readdirSync(join(memoraxCodeHome, "adapters", "dsh", "runtime", "generations")),
    [updatedState.runtimeBundleRoot.split(/[/\\]/).at(-1)],
  );
});

test("an installed DSH plugin reads the selected environment home's personal context", async (t) => {
  const homeName = "selected = env";
  const suffix = process.platform === "win32" ? "\u00a0" : " ";
  const { root, memoraxCodeHome, profilesRoot, statePath, priorState } =
    await createReconciliationFixture(t, homeName + suffix);
  const neighbor = join(root, homeName);
  for (const [home, marker] of [[memoraxCodeHome, "selected procedure"], [neighbor, "neighbor procedure"]]) {
    const directory = join(home, "personal-memory", "procedure-memory");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "fixture.md"), `# Testing\nUse when: ${marker}\nRun the selected checks.\n`);
  }

  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, service: "memorax-code-backend" }));
  const installedRoot = join(profilesRoot, "web", "node_modules", "@memorax-code", "dsh-memorax-code");
  const plugin = await import(pathToFileURL(join(installedRoot, "src", "index.mjs")).href);
  const listeners = new Map();
  const context = {
    sessions: { flush: async () => true },
    sessionPersistence: { readFrom: async () => ({ events: [] }) },
    on: (name, listener) => listeners.set(name, listener),
  };
  plugin.apply(context);
  assert.ok(listeners.has("agent/pre-step"), "the installed generation must accept the selected home");
  const session = { id: "fixture", events: [], header: { version: 0, id: "fixture", createdAt: 1, cwd: root } };
  listeners.get("session/event")(session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  const decision = await listeners.get("agent/pre-step")(
    { agent: { id: session.id, session }, turn: 1, step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [
      { id: "prompt", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "fixture" }] },
    ] }),
  );
  const injected = decision.messages.at(-1).content[0].text;
  assert.ok(injected.includes(`Procedure directory: ${join(memoraxCodeHome, "personal-memory", "procedure-memory")}`));
  assert.ok(injected.includes("- fixture.md — Testing | Use when: selected procedure"));
  assert.doesNotMatch(injected, /neighbor procedure|Run the selected checks/);

  writeJson(statePath, { ...priorState, memoraxCodeHome: neighbor });
  listeners.clear();
  plugin.apply(context);
  assert.equal(listeners.size, 0, "state naming the neighboring home must disable the generation");
});

async function createReconciliationFixture(t, envHomeName) {
  const root = mkdtempSync(join(tmpdir(), "memorax-code-dsh-reconciliation-rollback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapterRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const memoraxCodeHome = join(root, envHomeName ?? "memorax-code-home");
  const dshHome = join(root, "dsh-home");
  const profilesRoot = join(dshHome, "profiles");
  const statePath = join(memoraxCodeHome, "adapters", "dsh", "state.json");
  writeProfile(profilesRoot, "web", [HEADLESS_BUNDLE_NAME]);

  const installAdapter = (profileName, runtimeBundleRoot) => {
    const profileRoot = join(profilesRoot, profileName);
    const packageName = JSON.parse(readFileSync(join(runtimeBundleRoot, "package.json"), "utf8")).name;
    const installedRoot = join(profileRoot, "node_modules", ...packageName.split("/"));
    rmSync(installedRoot, { recursive: true, force: true });
    mkdirSync(dirname(installedRoot), { recursive: true });
    cpSync(runtimeBundleRoot, installedRoot, { recursive: true });
    const manifestPath = join(profileRoot, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.dependencies[packageName] = `file:${runtimeBundleRoot}`;
    if (!manifest.dsh.profile.bundles.includes(packageName)) {
      manifest.dsh.profile.bundles.push(packageName);
    }
    writeJson(manifestPath, manifest);
  };
  const removeAdapter = (profileName, packageName = "@memorax-code/dsh-memorax-code") => {
    const profileRoot = join(profilesRoot, profileName);
    rmSync(join(profileRoot, "node_modules", ...packageName.split("/")), {
      recursive: true,
      force: true,
    });
    const manifestPath = join(profileRoot, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    delete manifest.dependencies[packageName];
    manifest.dsh.profile.bundles = manifest.dsh.profile.bundles
      .filter((name) => name !== packageName);
    writeJson(manifestPath, manifest);
  };
  const initialOptions = {
    adapterRoot,
    dshHome,
    ...(envHomeName ? {} : { memoraxCodeHome }),
    homeDir: root,
    env: { HOME: root, PATH: "", ...(envHomeName ? { MEMORAX_CODE_HOME: memoraxCodeHome } : {}) },
    memoraxCodeCommand: join(root, "memorax-code-v1.mjs"),
    windowsCliResolution: { resolvedCommand: "fixture-dsh.exe" },
    runDsh(invocation) {
      if (invocation.args[0] === "--version") return { status: 0, stdout: "0.1.0-rc.6\n" };
      installAdapter(invocation.args[2], invocation.args[4].slice("file:".length));
      return { status: 0 };
    },
  };
  const installed = await withDshPluginLifecycleLock(initialOptions, (lifecycle) => (
    lifecycle.ensureInstalled()
  ));
  assert.equal(installed.ok, true);
  const priorState = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(priorState.enabled, true);
  assert.deepEqual(priorState.profiles, ["web"]);
  return {
    root,
    memoraxCodeHome,
    profilesRoot,
    statePath,
    initialOptions,
    installAdapter,
    removeAdapter,
    priorState,
  };
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writeProfile(profilesRoot, name, bundles = []) {
  const profileRoot = join(profilesRoot, name);
  mkdirSync(profileRoot, { recursive: true });
  writeJson(join(profileRoot, "package.json"), {
    name: `dsh-profile-${name}`,
    private: true,
    dependencies: {},
    dsh: { profile: { bundles } },
  });
  if (bundles.includes(HEADLESS_BUNDLE_NAME)) {
    const headlessRoot = join(profilesRoot, "node_modules", ...HEADLESS_BUNDLE_NAME.split("/"));
    mkdirSync(headlessRoot, { recursive: true });
    writeJson(join(headlessRoot, "package.json"), {
      name: HEADLESS_BUNDLE_NAME,
      version: "0.1.0-test",
      main: "index.js",
    });
    writeFileSync(join(headlessRoot, "index.js"), "module.exports = {};\n");
  }
}

function dshArguments(invocation) {
  if (invocation.command !== process.execPath) return invocation.args;
  const args = invocation.args;
  if (args[0] === "--import") {
    assert.match(args[1], /^data:text\/javascript;base64,/);
    return args.slice(3);
  }
  return args.slice(1);
}
