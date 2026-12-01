import { strict as assert } from "node:assert";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { withJsonFileLockAsync } from "../../memorax-code-adapter-common/src/config-utils.mjs";
import {
  defaultTraeHome,
  traeInstallationDetected,
} from "../src/adapter-paths.mjs";
import {
  defaultWindowsPowerShellPath,
  disableTraeAdapter,
  enableTraeAdapter,
  readTraeAdapterStatus,
  removeTraeAdapterInstallation,
  traeHookCommand,
} from "../src/config.mjs";
import { writeTraeRuntimeObservation } from "../src/runtime-observation.mjs";

test("Trae home and application discovery honor explicit and platform locations", () => {
  const home = join(tmpdir(), "trae-discovery-home");
  const customHome = join(home, "custom-trae");
  assert.equal(defaultTraeHome({ TRAE_CN_HOME: customHome }, home), customHome);
  assert.equal(defaultTraeHome({}, home), join(home, ".trae-cn"));
  assert.equal(traeInstallationDetected({
    env: {},
    home: "/home/user",
    platform: "darwin",
    pathExists: (path) => path === "/Applications/Trae CN.app",
  }), true);
  assert.equal(traeInstallationDetected({
    env: {},
    home: "/home/user",
    platform: "linux",
    pathExists: () => false,
  }), false);
});

test("Trae Hook command hides Windows paths from the sandbox command-line wrapper", () => {
  const command = traeHookCommand(
    win32.join("C:\\", "Users", "Test User", ".memorax-code", "runtime-hook.mjs"),
    "win32",
    win32.join("C:\\", "Program Files", "nodejs", "node.exe"),
    win32.join("C:\\", "Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  );
  assert.match(command, /^C:\/Windows\/System32\/WindowsPowerShell\/v1\.0\/powershell\.exe -NoLogo /);
  assert.equal(command.includes('"'), false);
  assert.equal(command.includes("Program Files"), false);
  assert.equal(command.includes("Test User"), false);
  assert.equal(command.includes("--memorax-code-trae-hook-v1"), false);
  const script = decodePowerShellCommand(command);
  assert.ok(script.includes("$start.FileName='C:\\Program Files\\nodejs\\node.exe'"));
  assert.ok(script.includes(
    "$start.Arguments='\"C:\\Users\\Test User\\.memorax-code\\runtime-hook.mjs\" \"--memorax-code-trae-hook-v1\"'",
  ));
  assert.ok(script.includes("[Console]::In.ReadToEnd()"));
  assert.ok(script.includes("$start.RedirectStandardInput=$true"));
  assert.ok(script.includes("$start.RedirectStandardOutput=$true"));
  assert.ok(script.includes("$start.RedirectStandardError=$true"));
  assert.ok(script.includes("exit $process.ExitCode"));
  assert.equal(
    defaultWindowsPowerShellPath({ SystemRoot: "D:\\Windows" }),
    "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  );
  assert.match(
    traeHookCommand("C:\\runtime.mjs", "win32", "C:\\node.exe", "C:\\Windows Directory\\powershell.exe"),
    /^powershell\.exe /,
  );
});

test("Trae POSIX Hook command quotes shell metacharacters literally", () => {
  const nodePath = "/opt/$node/`node`/node's";
  const runtimePath = "/tmp/$runtime/$(touch marker)/runtime's.mjs";

  assert.equal(
    traeHookCommand(runtimePath, "linux", nodePath),
    "'/opt/$node/`node`/node'\\''s' '/tmp/$runtime/$(touch marker)/runtime'\\''s.mjs' --memorax-code-trae-hook-v1",
  );
});

test("Trae Windows Hook lifecycle recognizes and removes the encoded ownership marker", async () => {
  const fixture = await createFixture("windows-command");
  try {
    const legacy = await enableTraeAdapter({
      ...fixture.options,
      platform: "linux",
      nodePath: fixture.nodePath,
    });
    assert.equal(legacy.ok, true);
    assert.equal(legacy.changed, true);
    const options = {
      ...fixture.options,
      platform: "win32",
      nodePath: fixture.nodePath,
      powershellPath: win32.join("C:\\", "Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    };
    const installed = await enableTraeAdapter(options);
    assert.equal(installed.ok, true);
    assert.equal(installed.changed, true);
    assert.equal(installed.traeHooks.configured, true);
    const hooks = JSON.parse(await readFile(join(fixture.traeHome, "hooks.json"), "utf8"));
    for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
      const commands = hooks.hooks[event]
        .flatMap((group) => group.hooks ?? [])
        .map((hook) => hook.command)
        .filter((command) => command?.includes("-EncodedCommand"));
      assert.equal(commands.length, 1);
      const [command] = commands;
      assert.match(command, / -EncodedCommand [A-Za-z0-9+/=]+$/);
      assert.ok(decodePowerShellCommand(command).includes("--memorax-code-trae-hook-v1"));
    }
    assert.equal(JSON.stringify(hooks).includes("--memorax-code-trae-hook-v1"), false);

    const disabled = await disableTraeAdapter(options);
    assert.equal(disabled.ok, true);
    const disabledHooks = JSON.parse(await readFile(join(fixture.traeHome, "hooks.json"), "utf8"));
    assert.equal(JSON.stringify(disabledHooks).includes("-EncodedCommand"), false);
    assert.equal(disabledHooks.hooks.UserPromptSubmit[0].hooks[0].command, "user-command");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Trae install merges managed Hooks and Skill without changing user Hooks", async () => {
  const fixture = await createFixture("install");
  try {
    const installed = await enableTraeAdapter(fixture.options);
    assert.equal(installed.ok, true);
    assert.equal(installed.installed, true);
    assert.equal(installed.enabled, true);
    assert.equal(installed.changed, true);
    assert.equal(installed.traeHooks.configured, true);
    assert.equal(installed.traeHooks.runtimeObserved, false);
    assert.equal(installed.globalHooksActivationRequired, true);
    assert.equal(await readFile(join(installed.skillPath, "SKILL.md"), "utf8"), "# MemoraX Code\n");
    assert.deepEqual(
      JSON.parse(await readFile(join(installed.skillPath, ".memorax-code-package.json"), "utf8")),
      { version: 1, memoraxCodeHome: fixture.options.memoraxCodeHome, memoraxCodeCommand: fixture.options.memoraxCodeCommand },
    );

    const hooks = JSON.parse(await readFile(join(fixture.traeHome, "hooks.json"), "utf8"));
    assert.deepEqual(hooks.custom, { preserved: true });
    assert.equal(hooks.hooks.UserPromptSubmit[0].hooks[0].command, "user-command");
    for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
      const managed = hooks.hooks[event]
        .flatMap((group) => group.hooks ?? [])
        .filter((hook) => hookScript(hook.command).includes("--memorax-code-trae-hook-v1"));
      assert.equal(managed.length, 1);
    }

    const unchanged = await enableTraeAdapter(fixture.options);
    assert.equal(unchanged.ok, true);
    assert.equal(unchanged.changed, false);
    const skillMetadataPath = join(installed.skillPath, ".memorax-code-package.json");
    await writeFile(skillMetadataPath, JSON.stringify({ version: 1, memoraxCodeCommand: fixture.options.memoraxCodeCommand }));
    assert.equal((await readTraeAdapterStatus(fixture.options)).traeSkills.ok, false);
    assert.equal((await enableTraeAdapter(fixture.options)).changed, true);
    assert.equal(JSON.parse(await readFile(skillMetadataPath, "utf8")).memoraxCodeHome, fixture.options.memoraxCodeHome);
    assert.equal((await enableTraeAdapter(fixture.options)).changed, false);

    const state = JSON.parse(await readFile(unchanged.statePath, "utf8"));
    await writeTraeRuntimeObservation({
      memoraxCodeHome: fixture.memoraxCodeHome,
      traeHome: fixture.traeHome,
      runtimeDigest: state.runtimeDigest,
    });
    const observed = await readTraeAdapterStatus(fixture.options);
    assert.equal(observed.traeHooks.runtimeObserved, true);
    assert.equal(observed.globalHooksActivationRequired, false);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Trae status and enable verify the whole published generation", async (t) => {
  const common = "memorax-code-adapter-common/src";
  for (const [name, relativePath, change] of [
    ["modified Hook", "hooks/runtime-hook.mjs", path => writeFile(path, "// changed\n")],
    ["missing observation", "src/runtime-observation.mjs", path => rm(path)],
    ["modified dependency", `${common}/shared.mjs`, path => writeFile(path, "// changed\n")],
    ["unexpected dependency", `${common}/extra.mjs`, path => writeFile(path, "// extra\n")],
    ["unexpected file", "extra.txt", path => writeFile(path, "extra\n")],
    ["invalid generation marker", "generation.json", path => writeFile(path, "{}")],
    ["extra generation marker field", "generation.json", async path => {
      const record = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify({ ...record, extra: true }));
    }],
    ["modified recovery command", ".memorax-code-package.json", async path => {
      const metadata = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify({ ...metadata, npmExecPath: process.execPath }));
    }],
    ["symlinked common directory", common, async (path, root) => {
      const target = join(root, "relocated-common");
      await rename(path, target);
      await symlink(target, path, process.platform === "win32" ? "junction" : "dir");
    }],
  ]) await t.test(name, async (t) => {
    const fixture = await createFixture("generation-integrity");
    t.after(() => rm(fixture.root, { recursive: true, force: true }));
    const installed = await enableTraeAdapter(fixture.options);
    assert.equal(installed.enabled, true);
    const before = await readFile(installed.statePath, "utf8");
    const state = JSON.parse(before);
    await change(join(state.runtimeRoot, state.runtimeDigest, relativePath), fixture.root);
    const status = await readTraeAdapterStatus(fixture.options);
    assert.equal(status.installed, false);
    assert.equal(status.enabled, false);
    assert.equal(status.current, false);
    assert.equal(status.reason, "artifacts_missing");
    const repeated = await enableTraeAdapter(fixture.options);
    assert.equal(repeated.ok, false);
    assert.equal(repeated.failure.failureReason, "invalid_record");
    assert.equal(await readFile(installed.statePath, "utf8"), before);
  });
});

test("Trae runtime generations track recovery metadata without mutating previous generations", async () => {
  const fixture = await createFixture("recovery-metadata");
  const npmEnvironment = {
    MEMORAX_CODE_NPM_EXEC_PATH: process.env.MEMORAX_CODE_NPM_EXEC_PATH,
    npm_execpath: process.env.npm_execpath,
  };
  try {
    for (const key of Object.keys(npmEnvironment)) delete process.env[key];
    const movedCommand = join(fixture.root, "moved-memorax-code.mjs");
    const npmPath = join(fixture.root, "npm-cli.js");
    const movedNpmPath = join(fixture.root, "moved-npm-cli.js");
    await Promise.all([movedCommand, npmPath, movedNpmPath]
      .map((path) => writeFile(path, "// Package path fixture; never executed.\n")));
    const generations = [];
    for (const [memoraxCodeCommand, npmExecPath] of [
      [fixture.options.memoraxCodeCommand, npmPath],
      [movedCommand, npmPath],
      [movedCommand, movedNpmPath],
    ]) {
      const options = { ...fixture.options, platform: "linux", memoraxCodeCommand, npmExecPath };
      const installed = await enableTraeAdapter(options);
      assert.equal(installed.ok, true);
      assert.equal(installed.changed, true);
      const state = JSON.parse(await readFile(installed.statePath, "utf8"));
      for (const previous of generations) {
        assert.notEqual(state.runtimeDigest, previous.digest, "changed recovery paths require a new generation");
      }
      const metadataPath = join(state.runtimeRoot, state.runtimeDigest, ".memorax-code-package.json");
      const metadata = await readFile(metadataPath, "utf8");
      assert.deepEqual(JSON.parse(metadata), {
        version: 1,
        memoraxCodeCommand,
        npmExecPath,
        memoraxCodeHome: fixture.memoraxCodeHome,
        traeHome: fixture.traeHome,
        runtimeDigest: state.runtimeDigest,
      });
      const hooks = JSON.parse(await readFile(join(fixture.traeHome, "hooks.json"), "utf8"));
      assert.ok(state.hookCommand.includes(state.runtimePath));
      for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
        const commands = hooks.hooks[event]
          .flatMap((group) => group.hooks ?? [])
          .map((hook) => hook.command)
          .filter((command) => command?.includes("--memorax-code-trae-hook-v1"));
        assert.deepEqual(commands, [state.hookCommand]);
      }

      const unchanged = await enableTraeAdapter(options);
      assert.equal(unchanged.ok, true);
      assert.equal(unchanged.changed, false);
      const unchangedState = JSON.parse(await readFile(unchanged.statePath, "utf8"));
      assert.equal(unchangedState.runtimeDigest, state.runtimeDigest);
      assert.equal(unchangedState.runtimePath, state.runtimePath);
      generations.push({ digest: state.runtimeDigest, metadataPath, metadata });
    }

    const recoveryOptions = { ...fixture.options, platform: "linux", memoraxCodeCommand: movedCommand };
    const retained = await enableTraeAdapter(recoveryOptions);
    assert.equal(retained.ok, true);
    assert.equal(retained.changed, false);
    const retainedState = JSON.parse(await readFile(retained.statePath, "utf8"));
    assert.equal(retainedState.runtimeDigest, generations[2].digest);

    process.env.MEMORAX_CODE_NPM_EXEC_PATH = npmPath;
    process.env.npm_execpath = movedNpmPath;
    const recovered = await enableTraeAdapter(recoveryOptions);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.changed, true);
    const recoveredState = JSON.parse(await readFile(recovered.statePath, "utf8"));
    assert.equal(recoveredState.runtimeDigest, generations[1].digest);

    for (const generation of generations) {
      assert.equal(await readFile(generation.metadataPath, "utf8"), generation.metadata);
    }
  } finally {
    for (const [key, value] of Object.entries(npmEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Trae directory publication retries Windows contention and reports exhausted failures", async () => {
  const fixture = await createFixture("directory-contention");
  const options = { ...fixture.options, platform: process.platform };
  const skillPath = join(fixture.traeHome, "skills", "memorax-code");
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalRename = fs.renameSync;
  const originalRemove = fs.rmSync;
  const publishError = Object.assign(new Error("directory publication denied"), { code: "EPERM" });
  let persistent = false;
  let runtimeRenames = 0;
  let skillRenames = 0;
  let skillRemovals = 0;
  fs.renameSync = (source, destination) => {
    if (basename(source).startsWith(".staging-") && ++runtimeRenames === 1) throw publishError;
    if (destination === skillPath && (++skillRenames === 1 || persistent)) throw publishError;
    return originalRename(source, destination);
  };
  fs.rmSync = (target, ...args) => {
    if (target === skillPath && ++skillRemovals === 1) {
      throw Object.assign(new Error("directory removal busy"), { code: "EBUSY" });
    }
    if (persistent && target.startsWith(`${skillPath}.tmp-`) && fs.existsSync(target)) {
      throw Object.assign(new Error("stage cleanup failed"), { code: "EIO" });
    }
    return originalRemove(target, ...args);
  };
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  syncBuiltinESMExports();
  try {
    const installed = await enableTraeAdapter(options);
    assert.equal(installed.ok, true, installed.error);
    assert.equal(await readFile(join(skillPath, "SKILL.md"), "utf8"), "# MemoraX Code\n");
    assert.deepEqual([runtimeRenames, skillRenames, skillRemovals], [2, 2, 2]);
    assert.equal((await enableTraeAdapter(options)).changed, false);
    assert.deepEqual([runtimeRenames, skillRenames, skillRemovals], [2, 2, 2]);

    await writeFile(join(options.skillSourcePath, "SKILL.md"), "# Updated Skill\n");
    persistent = true;
    const failed = await enableTraeAdapter(options);
    assert.equal(failed.ok, false);
    assert.equal(failed.action, "enable");
    assert.equal(failed.reason, "install_failed");
    assert.equal(failed.stage, "skill-publish");
    assert.equal(failed.errorCode, "EPERM");
    assert.equal(failed.error, publishError.message);
    assert.deepEqual(failed.failure, {
      errorCode: "CLIENT_SKILL_PUBLISH_FAILED", stage: "skill-publish", systemCode: "EPERM",
      cleanupErrorCode: "CLIENT_CLEANUP_FAILED", cleanupSystemCode: "EIO",
    });
    assert.equal(JSON.stringify(failed.failure).includes(fixture.root), false);
    assert.equal(skillRenames, 7, "persistent contention must stop after the bounded retries");
    assert.equal((await readTraeAdapterStatus(options)).reason, "install_incomplete");
    const state = JSON.parse(await readFile(installed.statePath, "utf8"));
    assert.equal(state.enabled, false);
    assert.equal(state.installPending, true);

    persistent = false;
    assert.equal((await enableTraeAdapter(options)).ok, true);
    assert.equal(await readFile(join(skillPath, "SKILL.md"), "utf8"), "# Updated Skill\n");
  } finally {
    Object.defineProperty(process, "platform", platform);
    fs.renameSync = originalRename;
    fs.rmSync = originalRemove;
    syncBuiltinESMExports();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Trae install resumes from a persisted ownership intent", async () => {
  const fixture = await createFixture("install-recovery");
  try {
    const installed = await enableTraeAdapter(fixture.options);
    const state = JSON.parse(await readFile(installed.statePath, "utf8"));
    await writeFile(installed.statePath, `${JSON.stringify({
      ...state,
      enabled: false,
      installPending: true,
    }, null, 2)}\n`);
    await rm(installed.skillPath, { recursive: true, force: true });

    const incomplete = await readTraeAdapterStatus(fixture.options);
    assert.equal(incomplete.enabled, false);
    assert.equal(incomplete.reason, "install_incomplete");

    const recovered = await enableTraeAdapter(fixture.options);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.enabled, true);
    assert.equal(recovered.changed, true);
    const recoveredState = JSON.parse(await readFile(recovered.statePath, "utf8"));
    assert.equal(recoveredState.installPending, undefined);
    assert.equal(await readFile(join(recovered.skillPath, "SKILL.md"), "utf8"), "# MemoraX Code\n");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Trae install leaves shared artifacts unchanged when ownership intent cannot be persisted", async () => {
  const fixture = await createFixture("state-write-failure");
  try {
    const blockedStateParent = join(fixture.root, "blocked-state");
    const hooksPath = join(fixture.traeHome, "hooks.json");
    const beforeHooks = await readFile(hooksPath, "utf8");
    await writeFile(blockedStateParent, "not a directory\n");

    const result = await enableTraeAdapter({
      ...fixture.options,
      statePath: join(blockedStateParent, "state.json"),
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, "install_failed");
    assert.equal(result.failure.errorCode, "CLIENT_STATE_WRITE_FAILED");
    assert.equal(result.failure.stage, "state-write");
    assert.ok(["EEXIST", "ENOTDIR"].includes(result.failure.systemCode));
    assert.equal(await readFile(hooksPath, "utf8"), beforeHooks);
    await assert.rejects(
      readFile(join(fixture.traeHome, "skills", "memorax-code", "SKILL.md")),
      /ENOENT/,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Trae lifecycle mutations wait for the shared cross-process lock", async () => {
  const fixture = await createFixture("lifecycle-lock");
  const originalHooks = await readFile(join(fixture.traeHome, "hooks.json"), "utf8");
  let releaseLock;
  let holder;
  let pendingInstall;
  try {
    let markLocked;
    const locked = new Promise((resolve) => { markLocked = resolve; });
    const released = new Promise((resolve) => { releaseLock = resolve; });
    holder = withJsonFileLockAsync(fixture.options.lifecycleLockTarget, async () => {
      markLocked();
      await released;
    });
    await locked;

    pendingInstall = enableTraeAdapter(fixture.options);
    await delay(50);
    const blockedHooks = await readFile(join(fixture.traeHome, "hooks.json"), "utf8");
    assert.equal(blockedHooks, originalHooks);

    releaseLock();
    releaseLock = undefined;
    await holder;
    const installed = await pendingInstall;
    assert.equal(installed.ok, true);
    assert.equal(installed.enabled, true);
  } finally {
    releaseLock?.();
    await Promise.allSettled([holder, pendingInstall].filter(Boolean));
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Trae disable and removal delete only MemoraX-managed content", async () => {
  const fixture = await createFixture("remove");
  try {
    const installed = await enableTraeAdapter(fixture.options);
    assert.equal(installed.ok, true);
    const unrelatedSkill = join(fixture.traeHome, "skills", "user-skill", "SKILL.md");
    await mkdir(join(fixture.traeHome, "skills", "user-skill"), { recursive: true });
    await writeFile(unrelatedSkill, "# User Skill\n");

    const disabled = await disableTraeAdapter(fixture.options);
    assert.equal(disabled.ok, true);
    assert.equal(disabled.enabled, false);
    const disabledHooks = JSON.parse(await readFile(join(fixture.traeHome, "hooks.json"), "utf8"));
    assert.equal(Object.values(disabledHooks.hooks).flatMap((groups) => groups)
      .flatMap((group) => group.hooks ?? [])
      .some((hook) => hookScript(hook.command).includes("--memorax-code-trae-hook-v1")), false);
    assert.equal(disabledHooks.hooks.UserPromptSubmit[0].hooks[0].command, "user-command");
    assert.equal(await readFile(join(installed.skillPath, "SKILL.md"), "utf8"), "# MemoraX Code\n");

    const removed = await removeTraeAdapterInstallation(fixture.options);
    assert.equal(removed.ok, true);
    assert.equal(removed.removed, true);
    await assert.rejects(readFile(join(installed.skillPath, "SKILL.md")), /ENOENT/);
    assert.equal(await readFile(unrelatedSkill, "utf8"), "# User Skill\n");
    const finalHooks = JSON.parse(await readFile(join(fixture.traeHome, "hooks.json"), "utf8"));
    assert.equal(finalHooks.hooks.UserPromptSubmit[0].hooks[0].command, "user-command");
    assert.deepEqual(finalHooks.custom, { preserved: true });
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Trae install refuses to overwrite an unmanaged memorax-code Skill", async () => {
  const fixture = await createFixture("skill-conflict");
  try {
    const target = join(fixture.traeHome, "skills", "memorax-code");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "SKILL.md"), "# User-owned Skill\n");

    const result = await enableTraeAdapter(fixture.options);

    assert.equal(result.ok, false);
    assert.equal(result.reason, "skill_conflict");
    assert.equal(await readFile(join(target, "SKILL.md"), "utf8"), "# User-owned Skill\n");
    const hooks = JSON.parse(await readFile(join(fixture.traeHome, "hooks.json"), "utf8"));
    assert.equal(JSON.stringify(hooks).includes("--memorax-code-trae-hook-v1"), false);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Trae install fails closed for an invalid user Hook manifest", async () => {
  const fixture = await createFixture("invalid-hooks");
  try {
    const hooksPath = join(fixture.traeHome, "hooks.json");
    await writeFile(hooksPath, "{ invalid json\n");

    const result = await enableTraeAdapter(fixture.options);

    assert.equal(result.ok, false);
    assert.equal(result.reason, "hooks_invalid");
    assert.deepEqual(result.failure, {
      errorCode: "CLIENT_CONFIG_PARSE_FAILED", stage: "config-parse", failureReason: "invalid_configuration",
    });
    assert.equal(JSON.stringify(result.failure).includes("invalid json"), false);
    assert.equal(await readFile(hooksPath, "utf8"), "{ invalid json\n");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Trae revokes the generation even when its Hook manifest cannot be cleaned", async (t) => {
  const fixture = await createFixture("disable-authority");
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const installed = await enableTraeAdapter(fixture.options);
  assert.equal(installed.enabled, true);
  const hooksPath = join(fixture.options.traeHome, "hooks.json");
  await writeFile(hooksPath, "{");
  const result = await disableTraeAdapter(fixture.options);
  assert.equal(result.ok, false);
  assert.equal(result.action, "disable");
  assert.equal(result.failure.stage, "config-parse");
  const state = JSON.parse(await readFile(installed.statePath, "utf8"));
  assert.equal(state.enabled, false);
  assert.equal(Object.hasOwn(state, "installPending"), false);
  assert.equal(await readFile(hooksPath, "utf8"), "{");
});

async function createFixture(name) {
  const root = await mkdtemp(join(tmpdir(), `memorax-code-trae-${name}-`));
  const traeHome = join(root, "Trae Home With Spaces");
  const memoraxCodeHome = join(root, "MemoraX Home");
  const lifecycleLockTarget = join(root, "locks", "trae-lifecycle");
  const sourceRoot = join(root, "sources");
  const runtimeHookSourcePath = join(sourceRoot, "runtime-hook.mjs");
  const runtimeObservationSourcePath = join(sourceRoot, "runtime-observation.mjs");
  const commonSourcePath = join(sourceRoot, "common");
  const skillSourcePath = join(sourceRoot, "skill");
  const memoraxCodeCommand = join(root, "Package With Spaces", "bin", "memorax-code.mjs");
  const nodePath = join(root, "Program Files", "nodejs", "node.exe");
  await mkdir(traeHome, { recursive: true });
  await mkdir(commonSourcePath, { recursive: true });
  await mkdir(join(skillSourcePath, "references"), { recursive: true });
  await mkdir(join(root, "Package With Spaces", "bin"), { recursive: true });
  await mkdir(join(root, "Program Files", "nodejs"), { recursive: true });
  await writeFile(runtimeHookSourcePath, "console.log('runtime');\n");
  await writeFile(runtimeObservationSourcePath, "export const observation = true;\n");
  await writeFile(join(commonSourcePath, "shared.mjs"), "export const shared = true;\n");
  await writeFile(join(skillSourcePath, "SKILL.md"), "# MemoraX Code\n");
  await writeFile(join(skillSourcePath, "references", "search.md"), "search\n");
  await writeFile(memoraxCodeCommand, "#!/usr/bin/env node\n");
  await writeFile(nodePath, "node fixture\n");
  await writeFile(join(traeHome, "hooks.json"), `${JSON.stringify({
    custom: { preserved: true },
    hooks: {
      UserPromptSubmit: [{ matcher: "user", hooks: [{ type: "command", command: "user-command", timeout: 5 }] }],
      Notification: [{ hooks: [{ type: "command", command: "notify-user", timeout: 5 }] }],
    },
  }, null, 2)}\n`);
  return {
    root,
    traeHome,
    memoraxCodeHome,
    nodePath,
    options: {
      traeHome,
      memoraxCodeHome,
      lifecycleLockTarget,
      runtimeHookSourcePath,
      runtimeObservationSourcePath,
      commonSourcePath,
      skillSourcePath,
      memoraxCodeCommand,
    },
  };
}

function decodePowerShellCommand(command) {
  const encoded = / -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(command)?.[1];
  assert.ok(encoded, command);
  return Buffer.from(encoded, "base64").toString("utf16le");
}

function hookScript(command = "") {
  return command.includes("-EncodedCommand") ? decodePowerShellCommand(command) : command;
}
