import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stageAdapterCommon } from "./support/stage-package-fixture.mjs";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

test("transition recovery requires every invocation's independent versioned control proof", async (t) => {
  const { diagnostics } = await fixture(t);
  const transitionId = "123e4567-e89b-42d3-a456-426614174000";
  const retire = { transitionId, operation: "install.retire", invocationId: "123e4567-e89b-42d3-a456-426614174001" };
  const restore = { transitionId, operation: "install.restore", invocationId: "123e4567-e89b-42d3-a456-426614174002" };
  const started = (call) => ({ ...call, phase: "started" });
  const ended = (call, processTreeTerminated = true) => ({ ...call, phase: "ended", processTreeTerminated });
  for (const [name, records, confirmed] of [
    ["retire before postinstall", [started(retire), ended(retire)], true],
    ["retire and restore", [started(retire), ended(retire), started(restore), ended(restore)], true],
    ["no control", [], false],
    ["restore only", [started(restore), ended(restore)], false],
    ["missing retire end", [started(retire)], false],
    ["unconfirmed retire", [started(retire), ended(retire, false)], false],
    ["killed restore owner", [started(retire), ended(retire), started(restore)], false],
    ["unconfirmed restore", [started(retire), ended(retire), started(restore), ended(restore, false)], false],
    ["orphan end", [ended(retire)], false],
    ["duplicate start", [started(retire), started(retire), ended(retire)], false],
    ["duplicate end", [started(retire), ended(retire), ended(retire)], false],
    ["wrong operation", [started(retire), { ...ended(retire), operation: "install.restore" }], false],
    ["wrong invocation", [started(retire), ended(restore)], false],
    ["future protocol", [started(retire), { ...ended(retire), version: 2 }], false],
    ["wrong nonce", [started(retire), { ...ended(retire), nonce: "0".repeat(64) }], false],
    ["wrong transition", [started(retire), { ...ended(retire), transitionId: restore.invocationId }], false],
    ["unknown field", [started(retire), { ...ended(retire), extra: true }], false],
    ["missing nonce", [started(retire), { ...ended(retire), nonce: undefined }], false],
    ["diagnostic cannot grant proof", [{ type: "memorax-code-diagnostic", kind: undefined, processTreeTerminated: true }], false],
    ["malformed tail", [started(retire), ended(retire), "{"], false],
  ]) {
    await t.test(name, async () => {
      const outcome = await diagnostics.runUpdateInstallWithDiagnostics(async (env) => {
        for (const [key, value] of [["nonce", env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_NONCE], ["transitionId", transitionId], ["invocationId", retire.invocationId]]) {
          assert.equal(diagnostics.relayTransitionControl({ ...started(retire), [key]: [value] }, env), false);
          assert.equal(diagnostics.relayTransitionControl({ ...started(retire), [key]: { value } }, env), false);
        }
        const messages = records.map((record) => typeof record === "string" ? record : JSON.stringify({
          kind: "transition_control", version: 1, nonce: env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_NONCE, ...record,
        }));
        await appendFile(env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_PATH, messages.join("\n") + "\n");
        return { exitCode: 23 };
      }, { MEMORAX_CODE_PACKAGE_TRANSITION_ID: transitionId });
      assert.deepEqual(outcome.transitionControl, { transitionId, confirmed });
      assert.equal(outcome.failure.code, "UPDATE_INSTALL_FAILED");
      assert.equal(outcome.failure.commandExitCode, 23);
      assert.equal(JSON.stringify(outcome.failure).includes("processTreeTerminated"), false);
    });
  }
});

test("sealing the install relay rejects a surviving hook's next invocation", async (t) => {
  const { diagnostics, root } = await fixture(t);
  const transitionId = "123e4567-e89b-42d3-a456-426614174000";
  let hookEnv;
  const first = { transitionId, operation: "install.retire", invocationId: "123e4567-e89b-42d3-a456-426614174001" };
  const lateWriter = join(root, "late-control-writer.mjs");
  await writeFile(lateWriter, [
    'import { relayTransitionControl } from "./lib/update-diagnostics.mjs";',
    `console.log(relayTransitionControl(${JSON.stringify({ ...first, operation: "install.restore", invocationId: "123e4567-e89b-42d3-a456-426614174002", phase: "started" })}));`,
  ].join("\n"));
  const open = fs.openSync;
  const unlink = fs.unlinkSync;
  let relayFd;
  let duringSeal;
  let outcome;
  try {
    fs.openSync = (...args) => {
      const fd = open(...args);
      if (args[1] === "wx+") relayFd = fd;
      return fd;
    };
    fs.unlinkSync = (path) => {
      if (path === hookEnv?.MEMORAX_CODE_UPDATE_DIAGNOSTIC_PATH) {
        assert.throws(() => fs.fstatSync(relayFd), { code: "EBADF" }, "close the relay before unlinking on Windows");
      }
      unlink(path);
      if (path === hookEnv?.MEMORAX_CODE_UPDATE_DIAGNOSTIC_PATH) {
        // The parent still holds the relay lock after reading its snapshot
        // and before removing the directory. A hook cannot admit a new start.
        duringSeal = spawnSync(process.execPath, [lateWriter], { env: hookEnv, encoding: "utf8" });
      }
    };
    syncBuiltinESMExports();
    outcome = await diagnostics.runUpdateInstallWithDiagnostics(async (env) => {
      hookEnv = env;
      assert.equal(diagnostics.relayTransitionControl({ ...first, phase: "started" }, env), true);
      assert.equal(diagnostics.relayTransitionControl({ ...first, phase: "ended", processTreeTerminated: true }, env), true);
      return { exitCode: 23 };
    }, { ...process.env, MEMORAX_CODE_PACKAGE_TRANSITION_ID: transitionId });
  } finally { fs.openSync = open; fs.unlinkSync = unlink; syncBuiltinESMExports(); }
  assert.equal(outcome.transitionControl.confirmed, true);
  assert.equal(duringSeal.status, 0, duringSeal.stderr);
  assert.equal(duringSeal.stdout.trim(), "false");
  assert.equal(diagnostics.relayTransitionControl({ ...first, operation: "install.restore",
    invocationId: "123e4567-e89b-42d3-a456-426614174002", phase: "started" }, hookEnv), false);

  const childPath = join(root, "pending-control-writer.mjs");
  await writeFile(childPath, [
    'import { appendFileSync } from "node:fs";',
    'import { withJsonFileLockAsync } from "./lib/memorax-code-adapter-common/src/config-utils.mjs";',
    'const path = process.env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_PATH;',
    'await withJsonFileLockAsync(path, async () => {',
    '  process.send("writer-locked");',
    '  await new Promise(resolve => setTimeout(resolve, 100));',
    `  appendFileSync(path, JSON.stringify({ kind: "transition_control", version: 1, nonce: process.env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_NONCE, ...${JSON.stringify({ ...first, operation: "install.restore", invocationId: "123e4567-e89b-42d3-a456-426614174002", phase: "started" })} }) + "\\n");`,
    '}, { ensurePrivateDirectory: false });',
    'process.disconnect();',
  ].join("\n"));
  let finished;
  const interleaved = await diagnostics.runUpdateInstallWithDiagnostics(async (env) => {
    assert.equal(diagnostics.relayTransitionControl({ ...first, phase: "started" }, env), true);
    assert.equal(diagnostics.relayTransitionControl({ ...first, phase: "ended", processTreeTerminated: true }, env), true);
    const child = spawn(process.execPath, [childPath], { env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    finished = new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
    await new Promise((resolve, reject) => { child.once("error", reject); child.once("message", resolve); });
    // npm has exited while its hook is already admitting another invocation.
    // Sealing must wait for that writer and include its unmatched start.
    return { exitCode: 23 };
  }, { ...process.env, MEMORAX_CODE_PACKAGE_TRANSITION_ID: transitionId });
  assert.equal(await finished, 0);
  assert.equal(interleaved.transitionControl.confirmed, false);
});

test("automatic update checks once per successful eight-hour window", async (t) => {
  const { api, memoraxCodeHome } = await fixture(t);
  const calls = [];
  const handlers = {
    resolveTargetVersion: async () => record(calls, "check", "0.1.9"),
    installVersion: async () => record(calls, "install", true),
    reconcile: async () => record(calls, "reconcile", true),
  };
  const first = await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:00:00", handlers));
  const throttled = await api.runAutomaticUpdateCore(options(memoraxCodeHome, "15:59:59", {
    ...handlers,
    resolveTargetVersion: async () => record(calls, "check", "0.1.10"),
  }));

  assert.equal(first.disposition, "up-to-date");
  assert.equal(throttled.disposition, "throttled");
  assert.deepEqual(calls, ["check"]);
  const state = await readState(api, memoraxCodeHome);
  assert.deepEqual(Object.keys(state).sort(), ["installedVersion", "nextCheckAt", "version"]);
  assert.equal(state.nextCheckAt, "2026-08-30T16:00:00.000Z");
});

test("automatic update installs an exact target and reconciles configured clients", async (t) => {
  const { api, memoraxCodeHome } = await fixture(t);
  const calls = [];
  const result = await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:00:00", {
    resolveTargetVersion: async (channel) => record(calls, ["check", channel], "0.1.10"),
    installVersion: async (version) => record(calls, ["install", version], true),
    reconcile: async (version) => record(calls, ["reconcile", version], true),
  }));

  assert.equal(result.disposition, "updated");
  assert.deepEqual(calls, [
    ["check", "latest"],
    ["install", "0.1.10"],
    ["reconcile", "0.1.10"],
  ]);
  const state = await readState(api, memoraxCodeHome);
  assert.equal(state.installedVersion, "0.1.10");
  assert.deepEqual(Object.keys(state).sort(), ["installedVersion", "nextCheckAt", "version"]);
});

test("automatic update passes restored Backend state to reconciliation", async (t) => {
  const { api, memoraxCodeHome } = await fixture(t);
  let setupOptions;
  const result = await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:00:00", {
    resolveTargetVersion: async () => "0.1.10",
    installVersion: async () => ({ exitCode: 0, restored: true }),
    reconcile: async (_version, value) => {
      setupOptions = value;
      return true;
    },
  }));

  assert.equal(result.disposition, "updated");
  assert.deepEqual(setupOptions, { reuseRestoredBackend: true });
});

test("automatic update retries failures after fifteen minutes and repairs stale setup", async (t) => {
  const { api, diagnostics, memoraxCodeHome } = await fixture(t);
  let checks = 0;
  let reconciles = 0;
  const base = {
    installedVersion: "0.1.10",
    completedByVersion: "0.1.9",
    resolveTargetVersion: async () => {
      checks += 1;
      return "0.1.10";
    },
    reconcile: async () => {
      reconciles += 1;
      return true;
    },
  };
  const failed = await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:00:00", {
    ...base,
    resolveTargetVersion: async () => {
      checks += 1;
      throw Object.assign(new Error("private-registry-canary"), { cause: Object.assign(new Error("private-cause-canary"), { code: "ENOTFOUND" }) });
    },
  }));
  assert.equal(failed.error.code, "UPDATE_VERSION_CHECK_FAILED");
  assert.equal(failed.error.stage, "version_check");
  assert.equal(failed.error.systemCode, "ENOTFOUND");
  const recorded = diagnostics.reportUpdateFailure(failed.error, { home: memoraxCodeHome, write() {} });
  const text = await readFile(recorded.diagnostic.path, "utf8");
  assert.doesNotMatch(text, /private-registry-canary|private-cause-canary/);
  assert.equal(text.includes(memoraxCodeHome), false);
  const throttled = await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:14:59", base));
  const repaired = await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:15:00", base));

  assert.deepEqual(
    [failed.reason, throttled.disposition, repaired.disposition, checks, reconciles],
    ["check_failed", "throttled", "reconciled", 2, 1],
  );
});

test("a failed retry-state write preserves the original version-check failure", async (t) => {
  const { api, diagnostics, memoraxCodeHome } = await fixture(t);
  let primary;
  await assert.rejects(api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:00:00", {
    resolveTargetVersion: async () => {
      await mkdir(api.automaticUpdateStatePath(memoraxCodeHome));
      throw Object.assign(new Error("private-version-check-canary"), { code: "ENOTFOUND" });
    },
  })), (error) => {
    assert.equal(error.code, "UPDATE_VERSION_CHECK_FAILED");
    assert.equal(error.systemCode, "ENOTFOUND");
    assert.equal(error.recovery.code, "UPDATE_STATE_WRITE_FAILED");
    assert.equal(error.recovery.stage, "update_state");
    primary = error;
    return true;
  });
  const recorded = diagnostics.reportUpdateFailure(primary, { home: memoraxCodeHome, write() {} });
  const text = await readFile(recorded.diagnostic.path, "utf8");
  assert.doesNotMatch(text, /private-version-check-canary/);
  const record = JSON.parse(text);
  assert.equal(record.errorCode, "UPDATE_VERSION_CHECK_FAILED");
  assert.equal(record.recoveryErrorCode, "UPDATE_STATE_WRITE_FAILED");
});

test("automatic update preserves invalid and unsupported setup authority codes", async (t) => {
  const { api, root, memoraxCodeHome } = await fixture(t);
  const path = join(memoraxCodeHome, "runtime", "setup", "setup-completion.json");
  await mkdir(dirname(path), { recursive: true });
  for (const [text, code, reason] of [
    ["{private-malformed-record-canary", "SETUP_COMPLETION_RECORD_INVALID", "malformed_json"],
    [JSON.stringify({ version: 2 }), "SETUP_COMPLETION_RECORD_UNSUPPORTED", undefined],
  ]) {
    await writeFile(path, text);
    const result = await api.runAutomaticUpdate({
      memoraxCodeHome, packageRoot: root, packageName: "@memorax/test", packageVersion: "0.1.9", env: {},
    });
    assert.equal(result.reason, "setup_completion_invalid");
    assert.equal(result.error.code, code);
    assert.equal(result.error.stage, "setup_state");
    assert.equal(result.error.recordReason, reason);
    assert.doesNotMatch(JSON.stringify(result), /private-malformed-record-canary/);
  }
});

test("npm registry JSON preserves recognized causes without retaining response text", async (t) => {
  const { diagnostics } = await fixture(t);
  assert.deepEqual(diagnostics.npmRegistryFailureFields(JSON.stringify({
    error: { code: "E401", detail: "private-npm-response-canary" },
  })), { systemCode: "E401", httpStatus: 401 });
  assert.deepEqual(diagnostics.npmRegistryFailureFields(JSON.stringify({
    error: { code: "ENOTFOUND", detail: "private-npm-response-canary" },
  })), { systemCode: "ENOTFOUND" });
  assert.deepEqual(diagnostics.npmRegistryFailureFields(JSON.stringify({
    error: { code: "private-npm-code-canary", detail: "E401" },
  })), {});
});

test("update diagnostics relay all ten client failures including Antigravity within the input bound", async (t) => {
  const { diagnostics, memoraxCodeHome } = await fixture(t);
  const clients = ["codex", "claude", "dsh", "opencode", "codebuddy", "workbuddy", "trae", "cursor", "qoder", "antigravity"];
  const clientFailures = clients.map((client, index) => ({
    client,
    failure: { errorCode: "CLIENT_HOOKS_WRITE_FAILED", stage: "hooks-write", systemCode: "EACCES",
      error: "private-client-failure-canary" },
    diagnostic: { id: `mc-1000000000000-11111111-1111-4111-8111-${String(index + 1).padStart(12, "0")}`, recorded: true },
  }));
  const failure = new diagnostics.UpdateFailure("UPDATE_RECONCILE_FAILED", "reconcile", {
    commandResult: { exitCode: 7, stdout: JSON.stringify({
      backend: { ok: true }, clientFailures: [...clientFailures, clientFailures[0]],
    }) },
  });
  assert.deepEqual(failure.children.map(child => child.fields.client), clients);
  assert.deepEqual(failure.children.map(child => child.diagnostic.id), clientFailures.map(child => child.diagnostic.id));
  const output = [];
  diagnostics.reportUpdateFailure(failure, { home: memoraxCodeHome, write: line => output.push(line) });
  assert.equal(output.filter(line => line.startsWith("Diagnostic:")).length, clients.length);
  assert.match(output.join("\n"), /CLIENT_HOOKS_WRITE_FAILED.*antigravity\.hooks-write/);
  assert.doesNotMatch(output.join("\n"), /private-client-failure-canary|UPDATE_RECONCILE_FAILED/);
});

test("automatic setup reuses a child diagnostic and deduplicates IPC messages", async (t) => {
  const { api, diagnostics, root, memoraxCodeHome } = await fixture(t);
  const completionPath = join(memoraxCodeHome, "runtime", "setup", "setup-completion.json");
  await mkdir(dirname(completionPath), { recursive: true });
  await writeFile(completionPath, JSON.stringify({
    version: 1, state: "complete", completedAt: "2026-08-30T08:00:00.000Z", completedByVersion: "0.1.9",
  }));
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin", "memorax-code-setup.mjs"), [
    'import { reportSetupFailure } from "../lib/setup-diagnostics.mjs";',
    'const result = reportSetupFailure("credential", {',
    '  home: process.env.MEMORAX_CODE_HOME, version: "0.1.9", write() {},',
    '  details: { errorCode: "TRIAL_PROVISION_CLIENT_FAILED", stage: "provision", failureReason: "rate_limit_exceeded", httpStatus: 429, retryAfterMs: 3000 },',
    '});',
    'const message = { type: "memorax-code-diagnostic", version: 1, fields: result.failure, diagnostic: result.diagnostic };',
    'process.send({ ...message, fields: { errorCode: "private-ipc-canary", stage: "private-ipc-canary" } });',
    'process.send(message);',
    'process.send(message, () => process.exit(7));',
  ].join("\n"));
  let failure;
  await assert.rejects(api.runAutomaticSetup({
    env: process.env, memoraxCodeHome, packageRoot: root, targetVersion: "0.1.10",
  }), (error) => {
    failure = error;
    assert.equal(error.commandExitCode, 7);
    assert.equal(error.children.length, 1);
    assert.equal(error.children[0].fields.httpStatus, 429);
    assert.equal(error.children[0].fields.retryAfterMs, 3000);
    return true;
  });
  const output = [];
  diagnostics.reportUpdateFailure(failure, { home: memoraxCodeHome, write: (line) => output.push(line) });
  const records = await readdir(join(memoraxCodeHome, "runtime", "diagnostics"));
  assert.equal(records.length, 1);
  assert.ok(output.join("\n").includes(failure.children[0].diagnostic.id));
  assert.match(output.join("\n"), /TRIAL_PROVISION_CLIENT_FAILED.*credential\.provision/);
  assert.match(output.join("\n"), /Retry after: 3000 ms/);
  assert.doesNotMatch(output.join("\n"), /private-ipc-canary|UPDATE_RECONCILE_FAILED/);
});

test("offline npm lifecycle relay preserves original failures and ignores successful install diagnostics", async (t) => {
  const { diagnostics, root, memoraxCodeHome } = await fixture(t);
  const { runNpmCommand } = await import(pathToFileURL(join(root, "lib", "npm-invocation.mjs")).href);
  for (const [phase, exitCode] of [["preinstall", 7], ["postinstall", 7], ["postinstall", 0]]) {
    const prefix = join(root, `${phase}-${exitCode}`);
    const home = join(memoraxCodeHome, `${phase}-${exitCode}`);
    const backendExited = phase === "postinstall" && exitCode !== 0;
    await mkdir(prefix);
    await writeFile(join(prefix, "package.json"), JSON.stringify({
      name: "memorax-offline-diagnostic-fixture", version: "1.0.0", private: true,
      scripts: { [phase]: "node lifecycle.mjs" },
    }));
    await writeFile(join(prefix, "lifecycle.mjs"), [
      'import { appendFileSync, readFileSync } from "node:fs";',
      'import { UpdateFailure, reportUpdateFailure } from "../lib/update-diagnostics.mjs";',
      'import { writeDiagnosticRecord } from "../lib/memorax-code-adapter-common/src/diagnostic-record.mjs";',
      'const backendFailure = { errorCode: "BACKEND_EXITED_BEFORE_READY", stage: "health", processState: "stopped" };',
      backendExited
        ? 'const diagnostic = writeDiagnosticRecord(process.env.MEMORAX_CODE_HOME, { source: "memorax-code", operation: "backend.start", ...backendFailure });'
        : '',
      backendExited
        ? 'const failure = new UpdateFailure("PACKAGE_TRANSITION_COMMAND_FAILED", "restore", { commandResult: { stdout: JSON.stringify({ backend: { ok: false }, failure: backendFailure, diagnostic }) } });'
        : 'const failure = new UpdateFailure("PACKAGE_TRANSITION_COMMAND_FAILED", "retire", { systemCode: "EACCES" });',
      'reportUpdateFailure(failure, {',
      '  home: process.env.MEMORAX_CODE_HOME, operation: "install.retire", version: "1.0.0",',
      '});',
      'const path = process.env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_PATH;',
      'const message = JSON.parse(readFileSync(path, "utf8").trimEnd().split("\\n")[1]);',
      'const unrelated = { ...message, nonce: "0".repeat(64), diagnostic: { id: "mc-1000000000000-11111111-1111-4111-8111-111111111111", recorded: true } };',
      'const invalid = { ...message, fields: { ...message.fields, errorCode: "private-relay-canary", error: "private-relay-canary" } };',
      'appendFileSync(path, [message, unrelated, invalid].map(value => JSON.stringify(value)).join("\\n") + "\\n");',
      `process.exit(${exitCode});`,
    ].join("\n"));
    let relayPath;
    const { result, failure } = await diagnostics.runUpdateInstallWithDiagnostics(async (env) => {
      relayPath = env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_PATH;
      return await runNpmCommand(["install", "--prefix", prefix, "--offline", "--no-audit", "--no-fund", "--package-lock=false"], {
        env: { ...env, MEMORAX_CODE_HOME: home, npm_config_cache: join(root, "npm-cache"), npm_config_update_notifier: "false" },
        stdio: "ignore",
      });
    });
    assert.equal(result.exitCode, exitCode === 0 ? 0 : 7);
    if (exitCode !== 0) {
      assert.equal(failure.children.length, 1);
      assert.equal(failure.children[0].fields.errorCode, backendExited ? "BACKEND_EXITED_BEFORE_READY" : "PACKAGE_TRANSITION_COMMAND_FAILED");
      assert.equal(failure.children[0].fields.systemCode, backendExited ? undefined : "EACCES");
      const output = [];
      diagnostics.reportUpdateFailure(failure, { home, write: (line) => output.push(line) });
      assert.equal(output.filter((line) => line.startsWith("Diagnostic:")).length, 1);
      assert.ok(output.join("\n").includes(failure.children[0].diagnostic.id));
      assert.doesNotMatch(output.join("\n"), /UPDATE_INSTALL_FAILED|private-relay-canary/);
    } else {
      assert.equal(failure, undefined);
    }
    assert.equal((await readdir(join(home, "runtime", "diagnostics"))).length, 1);
    await assert.rejects(readdir(dirname(relayPath)), { code: "ENOENT" });
  }
});

test("a lock-release failure keeps the first follow-up failure", async (t) => {
  const { diagnostics } = await fixture(t);
  const primary = new diagnostics.UpdateFailure("UPDATE_VERSION_CHECK_FAILED", "version_check", { systemCode: "ENOTFOUND" });
  primary.recovery = new diagnostics.UpdateFailure("UPDATE_STATE_WRITE_FAILED", "update_state", { systemCode: "EACCES" });
  const release = Object.assign(new Error("private-lock-canary"), { code: "JSON_FILE_LOCK_RELEASE_FAILED" });
  const aggregate = Object.assign(new AggregateError([primary, release], "private-aggregate-canary", { cause: primary }), { code: "JSON_FILE_LOCK_RELEASE_FAILED" });
  const failure = diagnostics.updateFailure(aggregate, "UPDATE_FAILED", "update_lock");
  assert.equal(failure, primary);
  assert.equal(failure.recovery.code, "UPDATE_STATE_WRITE_FAILED");
  assert.equal(failure.recovery.systemCode, "EACCES");
  assert.doesNotMatch(JSON.stringify(failure), /private-lock-canary|private-aggregate-canary/);
});

test("unavailable and oversized npm diagnostic relays preserve the command failure", async (t) => {
  const { diagnostics, root } = await fixture(t);
  const blockedTemp = join(root, "not-a-directory");
  await writeFile(blockedTemp, "private-relay-canary");
  const previous = new Map(["TMPDIR", "TEMP", "TMP"].map((key) => [key, process.env[key]]));
  try {
    for (const key of previous.keys()) process.env[key] = blockedTemp;
    const { result, failure } = await diagnostics.runUpdateInstallWithDiagnostics(async (env) => {
      assert.equal(env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_PATH, undefined);
      assert.equal(env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_NONCE, undefined);
      return { exitCode: 19 };
    });
    assert.equal(result.exitCode, 19);
    assert.equal(failure.code, "UPDATE_INSTALL_FAILED");
    assert.equal(failure.commandExitCode, 19);
    assert.equal(failure.children, undefined);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  let relayPath;
  const { result, failure } = await diagnostics.runUpdateInstallWithDiagnostics(async (env) => {
    relayPath = env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_PATH;
    await writeFile(relayPath, "x".repeat(256 * 1024 + 1));
    return { exitCode: 23 };
  });
  assert.equal(result.exitCode, 23);
  assert.equal(failure.commandExitCode, 23);
  assert.equal(failure.children, undefined);
  await assert.rejects(readdir(dirname(relayPath)), { code: "ENOENT" });
});

test("pending recovery bypasses the successful-check throttle and schedules a retry", async (t) => {
  const { api, memoraxCodeHome } = await fixture(t);
  const calls = [];
  await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:00:00"));
  const result = await api.runAutomaticUpdateCore(options(memoraxCodeHome, "09:00:00", {
    checkPending: () => { throw Object.assign(new Error("pending transition"), { code: "PACKAGE_TRANSITION_PENDING" }); },
    resolveTargetVersion: async () => record(calls, "check", "0.1.10"),
    installVersion: async () => record(calls, "install", true),
    reconcile: async () => record(calls, "reconcile", true),
  }));
  assert.equal(result.reason, "recovery_required");
  assert.equal(result.ok, false);
  assert.deepEqual(calls, []);
  assert.equal(result.error.code, "PACKAGE_TRANSITION_PENDING");
  assert.equal(result.error.stage, "transition_read");
  assert.equal((await readState(api, memoraxCodeHome)).nextCheckAt, "2026-08-30T09:15:00.000Z");
});


test("recovery diagnostics retain only recognized outcomes and causes", async (t) => {
  const { diagnostics, memoraxCodeHome } = await fixture(t);
  const original = new diagnostics.UpdateFailure("UPDATE_INSTALL_FAILED", "install", {
    error: Object.assign(new Error("private-update-canary"), { code: "ETIMEDOUT" }),
    commandResult: { exitCode: 23, stderr: "private-update-canary" },
  });
  original.recoveryStatus = "restored";
  original.installedVersion = "0.1.10";
  original.targetVersion = "private-update-canary";
  original.causeDiagnosticId = "mc-1000000000000-11111111-1111-4111-8111-111111111111";
  original.causeErrorCode = "PRIVATE_UPDATE_CANARY";
  original.causeStage = "restore";
  const output = [];
  const recorded = diagnostics.reportUpdateFailure(original, {
    home: memoraxCodeHome, version: "0.1.9", write: (line) => output.push(line),
  });
  const record = JSON.parse(await readFile(recorded.diagnostic.path, "utf8"));
  assert.equal(record.commandExitCode, 23);
  assert.equal(record.recoveryStatus, "restored");
  assert.equal(record.installedVersion, "0.1.10");
  assert.equal(record.causeDiagnosticId, undefined);
  assert.match(record.impact, /update remains incomplete/);
  assert.doesNotMatch(JSON.stringify(record) + output.join("\n"), /private.update.canary/i);
  const relayed = diagnostics.projectUpdateDiagnosticMessage({
    type: "memorax-code-diagnostic", version: 1, fields: recorded.failure, diagnostic: recorded.diagnostic,
  });
  assert.equal(relayed.fields.recoveryStatus, "restored");
  const invalid = diagnostics.projectUpdateDiagnosticMessage({
    type: "memorax-code-diagnostic", version: 1, diagnostic: recorded.diagnostic,
    fields: { ...recorded.failure, recoveryStatus: "private-update-canary",
      causeDiagnosticId: original.causeDiagnosticId, causeErrorCode: "PRIVATE_UPDATE_CANARY", causeStage: "restore" },
  });
  assert.equal(invalid.fields.recoveryStatus, undefined);
  assert.equal(invalid.fields.causeDiagnosticId, undefined);
});

test("throttled checks activate new clients without touching the npm schedule", async (t) => {
  const { api, memoraxCodeHome } = await fixture(t);
  await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:00:00"));
  const before = await readState(api, memoraxCodeHome);
  const calls = [];
  const result = await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:15:00", {
    resolveTargetVersion: async () => record(calls, "check", "0.1.10"),
    discoverClients: async (deferred) => record(calls, ["discover", deferred], ["claude", "trae"]),
    reconcile: async (version, setupOptions) => record(calls, ["reconcile", version, setupOptions], true),
  }));

  assert.equal(result.disposition, "throttled");
  assert.equal(result.clientActivationFailures, undefined);
  assert.deepEqual(calls, [
    ["discover", []],
    ["reconcile", "0.1.9", { reuseRestoredBackend: false, newClients: ["claude"] }],
    ["reconcile", "0.1.9", { reuseRestoredBackend: false, newClients: ["trae"] }],
  ]);
  assert.deepEqual(await readState(api, memoraxCodeHome), before);
});

test("client activation follows a registry check that finds no update", async (t) => {
  const { api, memoraxCodeHome } = await fixture(t);
  const calls = [];
  const result = await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:00:00", {
    discoverClients: async () => ["claude"],
    reconcile: async (version, setupOptions) => record(calls, [version, setupOptions], true),
  }));

  assert.equal(result.disposition, "up-to-date");
  assert.deepEqual(calls, [["0.1.9", { reuseRestoredBackend: false, newClients: ["claude"] }]]);
  assert.equal((await readState(api, memoraxCodeHome)).nextCheckAt, "2026-08-30T16:00:00.000Z");
});

test("a failed client activation does not stop other clients and waits eight hours", async (t) => {
  const { api, memoraxCodeHome } = await fixture(t);
  await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:00:00"));
  const deferred = [];
  const activated = [];
  const pass = (time) => api.runAutomaticUpdateCore(options(memoraxCodeHome, time, {
    discoverClients: async (clients) => {
      deferred.push(clients);
      return ["claude", "trae"].filter((client) => !clients.includes(client));
    },
    reconcile: async (_version, { newClients: [client] }) => {
      activated.push(client);
      if (client === "claude") throw Object.assign(new Error("private-activation-canary"), { code: "EACCES" });
      return true;
    },
  }));

  const failed = await pass("08:15:00");
  assert.equal(failed.ok, true);
  assert.equal(failed.disposition, "throttled");
  assert.equal(failed.clientActivationFailures.length, 1);
  assert.equal(failed.clientActivationFailures[0].code, "UPDATE_RECONCILE_FAILED");
  assert.equal(failed.clientActivationFailures[0].stage, "reconcile");
  assert.doesNotMatch(JSON.stringify(failed), /private-activation-canary/);
  assert.equal((await pass("16:14:59")).clientActivationFailures, undefined);
  assert.equal((await pass("16:15:00")).clientActivationFailures.length, 1);

  assert.deepEqual(activated, ["claude", "trae", "claude", "trae"]);
  assert.deepEqual(deferred, [[], ["claude", "trae"], []]);
});

test("client activation is not attempted when its backoff cannot be saved", async (t) => {
  const { api, memoraxCodeHome } = await fixture(t);
  await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:00:00"));
  await mkdir(join(memoraxCodeHome, "runtime", "install", "client-activation.json"));
  const calls = [];
  const result = await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:15:00", {
    discoverClients: async () => ["claude"],
    reconcile: async () => record(calls, "reconcile", true),
  }));

  assert.equal(result.ok, true);
  assert.equal(result.clientActivationFailures[0].code, "UPDATE_STATE_WRITE_FAILED");
  assert.equal(result.clientActivationFailures[0].stage, "update_state");
  assert.deepEqual(calls, []);
});

test("a failed client discovery is reported without failing the update check", async (t) => {
  const { api, memoraxCodeHome } = await fixture(t);
  await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:00:00"));
  const result = await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:15:00", {
    discoverClients: async () => { throw new Error("private-discovery-canary"); },
  }));

  assert.equal(result.ok, true);
  assert.equal(result.clientActivationFailures[0].code, "UPDATE_RECONCILE_FAILED");
  assert.equal(result.clientActivationFailures[0].stage, "reconcile");
  assert.doesNotMatch(JSON.stringify(result), /private-discovery-canary/);
});

test("an unusable activation record does not stop client activation", async (t) => {
  const { api, memoraxCodeHome } = await fixture(t);
  await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:00:00"));
  const path = join(memoraxCodeHome, "runtime", "install", "client-activation.json");
  for (const text of [
    "{private-malformed-record-canary",
    JSON.stringify({ version: 2, nextAttemptAt: { claude: "2099-01-01T00:00:00.000Z" } }),
    JSON.stringify({ version: 1, nextAttemptAt: { claude: "not-a-date" } }),
  ]) {
    await writeFile(path, text);
    const deferred = [];
    await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:15:00", {
      discoverClients: async (clients) => record(deferred, clients, []),
    }));
    assert.deepEqual(deferred, [[]]);
  }
});

test("client activation waits for an unfinished version reconcile", async (t) => {
  const { api, memoraxCodeHome } = await fixture(t);
  await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:00:00"));
  const calls = [];
  const result = await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:15:00", {
    completedByVersion: "0.1.8",
    discoverClients: async () => record(calls, "discover", ["claude"]),
    reconcile: async () => record(calls, "reconcile", true),
  }));

  assert.equal(result.disposition, "throttled");
  assert.deepEqual(calls, []);
});

test("a package update leaves client discovery to the installed package", async (t) => {
  const { api, memoraxCodeHome } = await fixture(t);
  const calls = [];
  const result = await api.runAutomaticUpdateCore(options(memoraxCodeHome, "08:00:00", {
    resolveTargetVersion: async () => "0.1.10",
    discoverClients: async () => record(calls, "discover", ["claude"]),
    reconcile: async (_version, setupOptions) => record(calls, setupOptions, true),
  }));

  assert.equal(result.disposition, "updated");
  assert.deepEqual(calls, [{ reuseRestoredBackend: false }]);
});

test("automatic setup names the clients an activation run may enable", async (t) => {
  const { api, root, memoraxCodeHome } = await fixture(t);
  const completionPath = join(memoraxCodeHome, "runtime", "setup", "setup-completion.json");
  await mkdir(dirname(completionPath), { recursive: true });
  await writeFile(completionPath, JSON.stringify({
    version: 1, state: "complete", completedAt: "2026-08-30T08:00:00.000Z", completedByVersion: "0.1.9",
  }));
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin", "memorax-code-setup.mjs"), [
    'import { appendFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'appendFileSync(join(process.env.MEMORAX_CODE_HOME, "new-clients.jsonl"), JSON.stringify(process.env.MEMORAX_CODE_SETUP_NEW_CLIENTS) + "\\n");',
  ].join("\n"));

  for (const newClients of [undefined, ["claude"]]) {
    assert.equal(await api.runAutomaticSetup({
      env: process.env, memoraxCodeHome, packageRoot: root, targetVersion: "0.1.9", newClients,
    }), true);
  }
  assert.equal(await readFile(join(memoraxCodeHome, "new-clients.jsonl"), "utf8"), '""\n"claude"\n');
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-automatic-update-"));
  const files = [
    ...["automatic-update", "package-update", "package-transition"]
      .map((name) => [join(packageRoot, "lib", name + ".mjs"), "lib/" + name + ".mjs"]),
    [join(packageRoot, "lib", "update-diagnostics.mjs"), "lib/update-diagnostics.mjs"],
    [join(packageRoot, "lib", "setup-diagnostics.mjs"), "lib/setup-diagnostics.mjs"],
    [join(packageRoot, "lib", "npm-invocation.mjs"), "lib/npm-invocation.mjs"],
  ];
  await stageAdapterCommon(root);
  await Promise.all(files.map(async ([source, relativeTarget]) => {
    const target = join(root, relativeTarget);
    await mkdir(dirname(target), { recursive: true });
    await cp(source, target);
  }));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    api: await import(pathToFileURL(join(root, "lib", "automatic-update.mjs")).href),
    diagnostics: await import(pathToFileURL(join(root, "lib", "update-diagnostics.mjs")).href),
    memoraxCodeHome: join(root, "home"),
  };
}

function options(memoraxCodeHome, time, overrides = {}) {
  return {
    memoraxCodeHome,
    installedVersion: "0.1.9",
    completedByVersion: "0.1.9",
    channel: "latest",
    now: () => Date.parse(`2026-08-30T${time}.000Z`),
    resolveTargetVersion: async () => "0.1.9",
    installVersion: async () => true,
    reconcile: async () => true,
    ...overrides,
  };
}

async function readState(api, memoraxCodeHome) {
  return JSON.parse(await readFile(api.automaticUpdateStatePath(memoraxCodeHome), "utf8"));
}

function record(calls, entry, result) {
  calls.push(entry);
  return result;
}
