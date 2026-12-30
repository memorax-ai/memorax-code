import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { spawn, spawnSync } from "node:child_process";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "../../../ts/memorax-code-backend/node_modules/smol-toml/dist/index.js";
import { stageAdapterCommon } from "./support/stage-package-fixture.mjs";
import { attachRealBackendRuntime } from "./support/real-package-transition-fixture.mjs";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const transitionRelativePath = join("runtime", "install", "package-transition.json");
const pidRelativePath = join("runtime", "backend", "backend.pid.json");
const dshStateRelativePath = join("adapters", "dsh", "state.json");

test("fresh install and configured-but-stopped install are lifecycle no-ops", async (t) => {
  for (const name of ["fresh", "configured-but-stopped"]) {
    await t.test(name, async () => {
      const fixture = await createFixture();
      const path = join(fixture.home, "config.toml");
      const original = "[clients]\ncodex = true\n";
      try {
        if (name === "configured-but-stopped") {
          await mkdir(fixture.home, { recursive: true });
          await writeFile(path, original);
        }
        assert.equal((await runEntry(fixture, "preinstall")).code, 0);
        if (name === "configured-but-stopped") assert.equal(await readFile(path, "utf8"), original);
        assert.equal((await runEntry(fixture, "postinstall")).code, 0);
        if (name === "fresh") {
          assert.equal(await pathExists(fixture.home), false);
        } else {
          const updated = await readFile(path, "utf8");
          assert.equal(updated.startsWith(original), true);
          assert.deepEqual(parse(updated), { ...parse(original), jev: { enabled: false, api_key: "" } });
          const after = await stat(path);
          assert.equal((await runEntry(fixture, "preinstall")).code, 0);
          assert.equal((await runEntry(fixture, "postinstall")).code, 0);
          assert.equal(await readFile(path, "utf8"), updated);
          const repeated = await stat(path);
          assert.equal(repeated.ino, after.ino);
          assert.equal(repeated.mtimeMs, after.mtimeMs);
        }
        assert.equal(await pathExists(fixture.logPath), false);
        assert.equal(await pathExists(join(fixture.home, "runtime", "install")), false);
      } finally {
        await fixture.cleanup();
      }
    });
  }
});

test("postinstall preserves malformed config and reports a content-free migration failure", async () => {
  const fixture = await createFixture();
  const path = join(fixture.home, "config.toml");
  const original = '[memorax]\napi_key = "malformed-config-key-canary"\nbroken = [\n';
  try {
    await mkdir(fixture.home, { recursive: true });
    await writeFile(path, original);
    assert.equal((await runEntry(fixture, "preinstall")).code, 0);
    const { runUpdateInstallWithDiagnostics } = await import(pathToFileURL(join(fixture.root, "lib", "update-diagnostics.mjs")).href);
    let result;
    const installation = await runUpdateInstallWithDiagnostics(async (env) => {
      result = await runEntry({ ...fixture, env: { ...fixture.env, ...env } }, "postinstall");
      return { exitCode: result.code, signal: null };
    }, {});
    assert.equal(result.code, 1);
    assert.equal(await readFile(path, "utf8"), original);
    assert.match(result.stderr, /INSTALL_CONFIG_MIGRATION_FAILED.*config:/);
    assert.doesNotMatch(result.stdout + result.stderr, /malformed-config-key-canary|broken =|api_key/);
    const diagnostics = await readDiagnostics(fixture);
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].errorCode, "INSTALL_CONFIG_MIGRATION_FAILED");
    assert.equal(diagnostics[0].stage, "config");
    assert.equal(diagnostics[0].recordReason, "invalid_toml");
    assert.equal(diagnostics[0].configStage, "parse_existing");
    assert.equal(diagnostics[0].configState, "preserved");
    assert.equal(diagnostics[0].operation, "install.config");
    assert.equal(installation.failure.children.length, 1);
    assert.equal(installation.failure.children[0].fields.configStage, "parse_existing");
    assert.equal(installation.failure.children[0].fields.configState, "preserved");
    assert.doesNotMatch(JSON.stringify(diagnostics), /malformed-config-key-canary|broken =|api_key/);
    assert.equal(await pathExists(fixture.logPath), false);
  } finally {
    await fixture.cleanup();
  }
});

test("dead or malformed PID authority is cleaned without scheduling a restart", async (t) => {
  for (const [name, pidOptions] of [
    ["dead", { pid: 2_147_483_647 }],
    ["malformed", { pidText: "{not-json\n" }],
  ]) {
    await t.test(name, async () => {
      const fixture = await createFixture(pidOptions);
      try {
        assert.equal((await runEntry(fixture, "preinstall")).code, 0);
        assert.equal(await pathExists(fixture.transitionPath), false);
        assert.equal((await runEntry(fixture, "postinstall")).code, 0);
        const calls = await readCalls(fixture);
        assert.deepEqual(calls.map((call) => call.command), ["stop"]);
      } finally {
        await fixture.cleanup();
      }
    });
  }
});

test("a live Backend is retired before replacement and restored once afterward", async () => {
  const fixture = await createFixture({ pid: process.pid });
  try {
    const preinstall = await runEntry(fixture, "preinstall");
    assert.equal(preinstall.code, 0, preinstall.stderr);
    const retired = JSON.parse(await readFile(fixture.transitionPath, "utf8"));
    assert.equal(retired.state, "retired");
    const stopCall = (await readCalls(fixture))[0];
    assert.deepEqual(stopCall.args, ["stop", "--home", fixture.home, "--clients", "none", "--json"]);
    assert.equal(stopCall.transitionState, "retiring");
    assert.equal(stopCall.packageReplacement, true);

    const postinstall = await runEntry(fixture, "postinstall");
    assert.equal(postinstall.code, 0, postinstall.stderr);
    const calls = await readCalls(fixture);
    assert.deepEqual(calls.slice(1).map((call) => call.args), [
      ["start", "--home", fixture.home, "--json"],
      ["status", "--home", fixture.home, "--json"],
    ]);
    const lifecycleCwd = await realpath(join(fixture.home, "runtime", "install"));
    assert.ok(calls.every((call) => call.cwd === lifecycleCwd));
    assert.equal(calls[1].packageReplacement, true);
    assert.equal(calls[2].packageReplacement, false);
    assert.ok(calls.slice(1).every((call) => !call.args.includes("--clients")));
    assert.equal(await pathExists(fixture.transitionPath), false);
    assert.equal(await pathExists(fixture.completionPath), false);

    assert.equal((await runEntry(fixture, "postinstall")).code, 0);
    assert.equal((await readCalls(fixture)).length, 3);

    const transition = await import(pathToFileURL(join(fixture.root, "lib", "package-transition.mjs")).href);
    for (const commandTimeoutMs of [undefined, 75_000]) {
      await writeFile(fixture.pidPath, JSON.stringify({ pid: process.pid }));
      const budgets = [];
      const options = {
        memoraxCodeHome: fixture.home,
        memoraxCodeBin: join(fixture.root, "bin", "memorax-code.mjs"),
        packageVersion: "9.8.7-test",
        env: fixture.env,
        commandTimeoutMs,
        spawnImpl: (command, args, spawnOptions) => {
          budgets.push({ command: args[1], deadline: Number(spawnOptions.env.MEMORAX_CODE_LIFECYCLE_DEADLINE_MS), now: Date.now() });
          assert.equal(spawnOptions.detached, process.platform !== "win32");
          return spawn(command, args, spawnOptions);
        },
      };
      await transition.runNpmPreinstallPackageTransition(options);
      await transition.runNpmPostinstallPackageTransition(options);
      assert.deepEqual(budgets.map(({ command }) => command), ["stop", "start", "status"]);
      for (const { deadline, now } of budgets) {
        assert.ok(deadline > now);
        assert.ok(deadline - now <= (commandTimeoutMs ?? 45_000) - 10_000);
      }
      assert.equal(await pathExists(fixture.transitionPath), false);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("postinstall publishes a one-shot marker when an update parent requests it", async () => {
  const fixture = await createFixture({ transitionText: recordText() });
  try {
    const transition = await import(pathToFileURL(join(fixture.root, "lib", "package-transition.mjs")).href);
    await transition.runNpmPostinstallPackageTransition({
      memoraxCodeHome: fixture.home,
      memoraxCodeBin: join(fixture.root, "bin", "memorax-code.mjs"),
      writeRestoreMarker: true,
    });
    assert.equal(
      transition.consumePackageRestoreMarker(fixture.home, "123e4567-e89b-42d3-a456-426614174000"),
      true,
    );
    assert.equal(
      transition.consumePackageRestoreMarker(fixture.home, "123e4567-e89b-42d3-a456-426614174000"),
      false,
    );
  } finally {
    await fixture.cleanup();
  }
});

test("relative MEMORAX_CODE_HOME is resolved before lifecycle commands change cwd", async () => {
  const fixture = await createFixture({ pid: process.pid });
  try {
    const options = { cwd: fixture.root, memoraxCodeHome: "memorax-code-home" };
    const preinstall = await runEntry(fixture, "preinstall", options);
    assert.equal(preinstall.code, 0, preinstall.stderr);
    const postinstall = await runEntry(fixture, "postinstall", options);
    assert.equal(postinstall.code, 0, postinstall.stderr);

    const calls = await readCalls(fixture);
    const resolvedHome = await realpath(fixture.home);
    assert.ok(calls.every((call) => call.args.includes(resolvedHome)));
    assert.ok(calls.every((call) => call.cwd === join(resolvedHome, "runtime", "install")));
  } finally {
    await fixture.cleanup();
  }
});

test("manual update runs both npm install scripts in the selected home including trailing whitespace", async (t) => {
  const fixture = await createFixture({
    pid: process.pid, publicUpdate: true, npmMode: "install-scripts",
    homeName: process.platform === "win32" ? "package = home\u00a0" : "package = home ",
  });
  t.after(fixture.cleanup);
  const configPath = join(fixture.home, "config.toml");
  await writeFile(configPath, "[clients]\ncodex = true\n");
  const result = await runEntry(fixture, "update");
  assert.equal(result.code, 0, result.stderr);
  const calls = await readCalls(fixture);
  assert.deepEqual(calls.map(call => call.command), ["stop", "start", "status"]);
  for (const call of calls) assert.equal(call.args[call.args.indexOf("--home") + 1], fixture.home);
  assert.deepEqual(parse(await readFile(configPath, "utf8")), {
    clients: { codex: true }, jev: { enabled: false, api_key: "" },
  });
  assert.equal(await pathExists(fixture.transitionPath), false);
  assert.equal(await pathExists(fixture.home.trimEnd()), false);
});

test("managed DSH state is quiesced and restored without Backend PID authority", async () => {
  const fixture = await createFixture({ withDshState: true });
  const path = join(fixture.home, "config.toml");
  const original = "[clients]\ncodex = false\n";
  try {
    await writeFile(path, original);
    assert.equal((await runEntry(fixture, "preinstall")).code, 0);
    assert.equal(await readFile(path, "utf8"), original);
    assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retired");
    const stopCall = (await readCalls(fixture))[0];
    assert.equal(stopCall.command, "stop");
    assert.equal(stopCall.packageReplacement, true);

    assert.equal((await runEntry(fixture, "postinstall")).code, 0);
    assert.deepEqual((await readCalls(fixture)).map((call) => call.command), ["stop", "start", "status"]);
    const updated = await readFile(path, "utf8");
    assert.equal(updated.startsWith(original), true);
    assert.deepEqual(parse(updated), { ...parse(original), jev: { enabled: false, api_key: "" } });
    assert.equal(await pathExists(fixture.transitionPath), false);
  } finally {
    await fixture.cleanup();
  }
});

test("explicit update recovery resumes a failed DSH transition and consumes it only after verification", async () => {
  const fixture = await createFixture({ withDshState: true, statusMode: "fail", publicUpdate: true });
  try {
    assert.equal((await runEntry(fixture, "preinstall")).code, 0);
    assert.equal((await runEntry(fixture, "postinstall")).code, 1);
    const retired = await readFile(fixture.transitionPath, "utf8");
    const reinstall = await runEntry(fixture, "preinstall");
    assert.equal(reinstall.code, 1);
    assert.match(reinstall.stderr, /\[PACKAGE_TRANSITION_PENDING\] transition_read:/);
    assert.equal((await runEntry(fixture, "recover")).code, 1);
    assert.equal(await readFile(fixture.transitionPath, "utf8"), retired);

    fixture.env.MEMORAX_CODE_TEST_STATUS_MODE = "ok";
    const recovery = await runEntry(fixture, "recover");
    assert.equal(recovery.code, 0, recovery.stderr);
    assert.match(recovery.stderr, /restored and verified/);
    assert.deepEqual((await readCalls(fixture)).map((call) => call.command), [
      "stop", "start", "status", "status", "start", "status", "start", "status",
    ]);
    assert.equal(await pathExists(fixture.transitionPath), false);
    assert.equal(await pathExists(fixture.completionPath), false);
    assert.equal(await pathExists(join(fixture.home, dshStateRelativePath)), true);

    const repeated = await runEntry(fixture, "recover");
    assert.equal(repeated.code, 0, repeated.stderr);
    assert.match(repeated.stderr, /no pending package transition/);
    assert.equal((await readCalls(fixture)).length, 8);
  } finally {
    await fixture.cleanup();
  }
});

test("manual update restores its failed transition while preserving failure and permits the next update", async () => {
  const fixture = await createFixture({ publicUpdate: true, npmMode: "restore-failure", withDshState: true, statusMode: "fail-once" });
  try {
    const failed = await runEntry(fixture, "update");
    assert.equal(failed.code, 23, failed.stderr);
    const records = await readDiagnostics(fixture);
    const result = records.find((record) => record.operation === "update" && record.errorCode === "UPDATE_INSTALL_FAILED");
    assert.equal(result.commandExitCode, 23);
    assert.equal(result.causeStage, "verify");
    assert.equal(records.find((record) => record.id === result.causeDiagnosticId).commandExitCode, 7);
    if (process.platform === "win32") {
      assert.equal(result.recoveryStatus, "process-tree-unconfirmed");
      assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retired");
      assert.deepEqual((await readCalls(fixture)).map(({ command }) => command), ["stop", "start", "status"]);
      return;
    }
    assert.match(failed.stderr, /restored and verified/);
    assert.equal(await pathExists(fixture.transitionPath), false);
    assert.equal(result.recoveryStatus, "restored");
    assert.match(result.impact, /update remains incomplete/);
    assert.equal(await pathExists(join(fixture.home, "runtime", "install", "update-result.json")), false);
    assert.deepEqual((await readCalls(fixture)).map((call) => call.command), ["stop", "start", "status", "start", "status"]);

    fixture.env.MEMORAX_CODE_TEST_NPM_MODE = "success";
    const next = await runEntry(fixture, "update");
    assert.equal(next.code, 0, next.stderr);
    assert.equal(await pathExists(fixture.transitionPath), false);
    assert.equal((await readFile(fixture.npmLogPath, "utf8")).trim().split("\n").length, 2);
  } finally {
    await fixture.cleanup();
  }
});

test("failed same-attempt recovery keeps the original failure and retired record", async () => {
  const fixture = await createFixture({ publicUpdate: true, npmMode: "restore-failure", withDshState: true, statusMode: "fail" });
  try {
    assert.equal((await runEntry(fixture, "update")).code, 23);
    const retired = JSON.parse(await readFile(fixture.transitionPath, "utf8"));
    const records = await readDiagnostics(fixture);
    const result = records.find((record) => record.operation === "update" && record.errorCode === "UPDATE_INSTALL_FAILED");
    assert.equal(retired.state, "retired");
    assert.equal(result.causeStage, "verify");
    assert.equal(records.find((record) => record.id === result.causeDiagnosticId).commandExitCode, 7);
    assert.equal(result.recoveryStatus, process.platform === "win32" ? "process-tree-unconfirmed" : "failed");
    if (process.platform !== "win32") {
      assert.equal(result.recoveryErrorCode, "PACKAGE_TRANSITION_COMMAND_FAILED");
      assert.equal(result.recoveryStage, "verify");
    }
    assert.equal((await runEntry(fixture, "update")).code, 1);
    assert.equal((await readFile(fixture.npmLogPath, "utf8")).trim().split("\n").length, 1);
  } finally {
    await fixture.cleanup();
  }
});

test("failed npm never restores a transition replaced by another update", async () => {
  const fixture = await createFixture({ publicUpdate: true, npmMode: "foreign-transition", withDshState: true });
  try {
    assert.equal((await runEntry(fixture, "update")).code, 23);
    const result = (await readDiagnostics(fixture)).find((record) => record.operation === "update");
    assert.equal(result.recoveryStatus, "not-attempted");
    assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).transitionId, "123e4567-e89b-42d3-a456-426614174000");
    assert.deepEqual((await readCalls(fixture)).map((call) => call.command), ["stop"]);
  } finally {
    await fixture.cleanup();
  }
});

test("failed replacement preserves retired state when npm restores an older package without recovery support", async () => {
  const fixture = await createFixture({ publicUpdate: true, npmMode: "restore-failure", withDshState: true, statusMode: "fail-once" });
  try {
    const path = join(fixture.root, "package.json");
    const metadata = JSON.parse(await readFile(path, "utf8"));
    delete metadata.memoraxCode;
    await writeFile(path, JSON.stringify(metadata));
    assert.equal((await runEntry(fixture, "update")).code, 23);
    const result = (await readDiagnostics(fixture)).find((record) => record.operation === "update");
    assert.equal(result.recoveryStatus, "unsupported-package");
    assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retired");
    assert.deepEqual((await readCalls(fixture)).map((call) => call.command), ["stop", "start", "status"]);
  } finally {
    await fixture.cleanup();
  }
});

test("pending transitions without PID authority reject npm and preinstall before any command", async () => {
  const text = recordText();
  const fixture = await createFixture({ publicUpdate: true, npmMode: "success", transitionText: text });
  try {
    assert.equal((await runEntry(fixture, "preinstall")).code, 1);
    const update = await runEntry(fixture, "update");
    assert.equal(update.code, 1);
    assert.match(update.stderr, /update --recover/);
    assert.equal(await pathExists(fixture.npmLogPath), false);
    assert.equal(await pathExists(fixture.logPath), false);
    assert.equal(await readFile(fixture.transitionPath, "utf8"), text);
  } finally {
    await fixture.cleanup();
  }
});

test("postinstall never restores another update's transition when npm carries an attempt identity", async () => {
  const text = recordText();
  const fixture = await createFixture({ transitionText: text });
  fixture.env.MEMORAX_CODE_PACKAGE_TRANSITION_ID = "123e4567-e89b-42d3-a456-426614174001";
  try {
    const result = await runEntry(fixture, "postinstall");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /PACKAGE_TRANSITION_REPLACED.*transition_read/);
    assert.equal(await pathExists(fixture.logPath), false);
    assert.equal(await readFile(fixture.transitionPath, "utf8"), text);
  } finally {
    await fixture.cleanup();
  }
});


test("a recovered restoration is recorded without repeating the successful start", async () => {
  const fixture = await createFixture({ transitionText: recordText(), statusMode: "fail-once" });
  try {
    const result = await runEntry(fixture, "postinstall");
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await pathExists(fixture.transitionPath), false);
    assert.deepEqual((await readCalls(fixture)).map((call) => call.command), ["start", "status", "status"]);
    const [record] = await readDiagnostics(fixture);
    assert.equal(record.errorCode, "PACKAGE_TRANSITION_COMMAND_FAILED");
    assert.equal(record.stage, "verify");
    assert.equal(record.commandExitCode, 7);
    assert.equal(record.recoveryStatus, "restored");
    assert.match(result.stderr, /restored and verified/);
  } finally {
    await fixture.cleanup();
  }
});

test("postinstall retries only a confirmed failed stage and preserves the first failure across stages", async () => {
  const fixture = await createFixture({ transitionText: recordText(), startMode: "hang-once", statusMode: "fail" });
  try {
    const api = await import(pathToFileURL(join(fixture.root, "lib", "package-transition.mjs")).href);
    await assert.rejects(api.runNpmPostinstallPackageTransition({
      memoraxCodeHome: fixture.home,
      memoraxCodeBin: join(fixture.root, "bin", "memorax-code.mjs"),
      retryRestore: true,
      // The first start hangs deliberately. Subsequent real Node processes
      // need enough startup time even while other test files are running.
      commandTimeoutMs: 3_000,
      env: fixture.env,
    }), (error) => {
      assert.equal(error.code, "PACKAGE_TRANSITION_COMMAND_FAILED");
      assert.equal(error.stage, "restore");
      assert.equal(error.systemCode, "ETIMEDOUT");
      assert.equal(error.recoveryStatus, "failed");
      assert.equal(error.recovery.stage, "verify");
      assert.equal(error.recovery.commandExitCode, 7);
      return true;
    });
    assert.deepEqual((await readCalls(fixture)).map(({ command }) => command), ["start", "start", "status", "status"]);
    assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retired");
  } finally {
    await fixture.cleanup();
  }
});


test("stop failure, residual PID authority, and timeout retain retiring state", async (t) => {
  for (const scenario of [
    { name: "exit failure", stopMode: "fail" },
    { name: "residual PID", stopMode: "keep-pid" },
    { name: "timeout", stopMode: "hang", timeoutMs: 50 },
  ]) {
    await t.test(scenario.name, async () => {
      const fixture = await createFixture({
        pid: process.pid,
        stopMode: scenario.stopMode,
        timeoutMs: scenario.timeoutMs,
      });
      try {
        const startedAt = Date.now();
        const result = await runEntry(fixture, "preinstall");
        assert.equal(result.code, 1);
        const [diagnostic] = await readDiagnostics(fixture);
        assert.equal(diagnostic.stage, "retire");
        assert.equal(diagnostic.errorCode, scenario.stopMode === "keep-pid"
          ? "PACKAGE_TRANSITION_PID_REMAINS" : "PACKAGE_TRANSITION_COMMAND_FAILED");
        if (scenario.stopMode === "fail") assert.equal(diagnostic.commandExitCode, 7);
        if (scenario.timeoutMs) assert.equal(diagnostic.systemCode, "ETIMEDOUT");
        assert.ok(result.stderr.includes(diagnostic.id));
        assert.equal(JSON.stringify(diagnostic).includes(fixture.home), false);
        if (scenario.timeoutMs) assert.ok(Date.now() - startedAt < 2_000);
        assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retiring");
      } finally {
        await fixture.cleanup();
      }
    });
  }
});

test("postinstall rejects invalid and unsupported transition records without consuming them", async (t) => {
  const scenarios = [
    ["malformed", "{not-json\n"],
    ["invalid version", recordText({ version: 0 })],
    ["unsupported version", recordText({ version: 2 })],
    ["unknown fields", recordText({ extra: true })],
  ];
  for (const [name, text] of scenarios) {
    await t.test(name, async () => {
      const fixture = await createFixture({ transitionText: text, publicUpdate: true });
      const path = join(fixture.home, "config.toml");
      const original = "[clients]\ncodex = false\n";
      try {
        await writeFile(path, original);
        const result = await runEntry(fixture, "postinstall");
        assert.equal(result.code, 1);
        assert.equal(await readFile(path, "utf8"), original);
        const [diagnostic] = await readDiagnostics(fixture);
        assert.equal(diagnostic.stage, "transition_read");
        assert.equal(diagnostic.errorCode, name === "unsupported version"
          ? "PACKAGE_TRANSITION_RECORD_UNSUPPORTED" : "PACKAGE_TRANSITION_RECORD_INVALID");
        if (name === "malformed") assert.equal(diagnostic.recordReason, "malformed_json");
        assert.equal((await runEntry(fixture, "recover")).code, 1);
        assert.equal(await readFile(fixture.transitionPath, "utf8"), text);
        assert.equal(await pathExists(fixture.logPath), false);
      } finally {
        await fixture.cleanup();
      }
    });
  }
});

test("explicit recovery completes retiring transitions and permits expired records", async (t) => {
  const old = new Date(Date.now() - 16 * 60 * 1_000).toISOString();
  const future = new Date(Date.now() + 60_000).toISOString();
  for (const [name, record] of [
    ["stale", validTransition({ startedAt: old, retiredAt: old })],
    ["retiring", validTransition({ state: "retiring" })],
    ["old retiring", validTransition({ state: "retiring", startedAt: old })],
    ["future", validTransition({ startedAt: future, retiredAt: future })],
  ]) {
    await t.test(name, async () => {
      const text = `${JSON.stringify(record, null, 2)}\n`;
      const fixture = await createFixture({ transitionText: text, publicUpdate: true });
      try {
        assert.equal((await runEntry(fixture, "postinstall")).code, 1);
        assert.equal(await readFile(fixture.transitionPath, "utf8"), text);
        assert.equal(await pathExists(fixture.logPath), false);
        const recovery = await runEntry(fixture, "recover");
        if (name !== "future") {
          assert.equal(recovery.code, 0, recovery.stderr);
          assert.equal(await pathExists(fixture.transitionPath), false);
          assert.deepEqual((await readCalls(fixture)).map((call) => call.command), name === "stale" ? ["start", "status"] : ["stop", "start", "status"]);
        } else {
          assert.equal(recovery.code, 1);
          assert.equal(await readFile(fixture.transitionPath, "utf8"), text);
          assert.equal(await pathExists(fixture.logPath), false);
        }
      } finally {
        await fixture.cleanup();
      }
    });
  }
});

test("uncertain retired publication stops recovery without rewriting the published record", async () => {
  const fixture = await createFixture({ transitionText: recordText({ state: "retiring" }) });
  try {
    const api = await import(pathToFileURL(join(fixture.root, "lib", "package-transition.mjs")).href);
    const options = { memoraxCodeHome: fixture.home, memoraxCodeBin: join(fixture.root, "bin", "memorax-code.mjs"), recover: true };
    await assert.rejects(api.runNpmPostinstallPackageTransition({ ...options,
      syncDirectory: () => { throw Object.assign(new Error("fixture directory sync failed"), { code: "EIO" }); },
    }), { code: "PACKAGE_TRANSITION_DURABILITY_UNCERTAIN", stage: "transition_write", systemCode: "EIO" });
    assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retired");
    assert.deepEqual((await readCalls(fixture)).map(({ command }) => command), ["stop"]);
    assert.equal((await api.runNpmPostinstallPackageTransition(options)).disposition, "restored");
    assert.deepEqual((await readCalls(fixture)).map(({ command }) => command), ["stop", "start", "status"]);
  } finally { await fixture.cleanup(); }
});

test("explicit retiring recovery renews intent without borrowing an earlier stop or permit", async (t) => {
  for (const permission of [
    { version: 1, stoppedId: "123e4567-e89b-42d3-a456-426614174009" },
    { version: 1, transitionId: "123e4567-e89b-42d3-a456-426614174009" },
  ]) {
    await t.test(permission.stoppedId ? "stopped revision" : "another permit", async () => {
      const fixture = await createFixture({ transitionText: recordText({ state: "retiring" }), publicUpdate: true });
      fixture.env.MEMORAX_CODE_TEST_ENFORCE_RECOVERY = "1";
      try {
        await writeFile(join(fixture.home, "runtime", "install", "package-recovery.json"), JSON.stringify(permission));
        const result = await runEntry(fixture, "recover");
        assert.equal(result.code, 0, result.stderr);
        const [stop, start, status] = await readCalls(fixture);
        assert.equal(stop.command, "stop");
        assert.equal(stop.transitionId, "");
        assert.equal(stop.stopRevision, "");
        assert.equal(start.command, "start");
        assert.equal(start.transitionId, "");
        assert.equal(status.command, "status");
        assert.equal(await pathExists(fixture.transitionPath), false);
      } finally { await fixture.cleanup(); }
    });
  }
});

test("controlled preinstall rejects every state except a valid nonfuture retiring record", async (t) => {
  for (const [name, transitionText, code] of [
    ["absent", undefined, "PACKAGE_TRANSITION_RECORD_ABSENT"],
    ["malformed", "{", "PACKAGE_TRANSITION_RECORD_INVALID"],
    ["unsupported", recordText({ version: 2, state: "retiring" }), "PACKAGE_TRANSITION_RECORD_UNSUPPORTED"],
    ["future", recordText({ state: "retiring", startedAt: new Date(Date.now() + 60_000).toISOString() }), "PACKAGE_TRANSITION_STALE"],
    ["retired", recordText(), "PACKAGE_TRANSITION_PENDING"],
  ]) {
    await t.test(name, async () => {
      const fixture = await createFixture({ transitionText, publicUpdate: true });
      fixture.env.MEMORAX_CODE_RECOVER_RETIRING = "1";
      try {
        const failed = await runEntry(fixture, "preinstall");
        assert.equal(failed.code, 1, failed.stderr);
        assert.ok(failed.stderr.includes(code), failed.stderr);
        assert.deepEqual(await readCalls(fixture), []);
        if (transitionText !== undefined) assert.equal(await readFile(fixture.transitionPath, "utf8"), transitionText);
        if (name === "absent") assert.equal((await runEntry(fixture, "recover")).code, 0);
      } finally { await fixture.cleanup(); }
    });
  }
});

test("controlled preinstall preserves the transition and postinstall does not inherit its one-shot flag", async () => {
  const fixture = await createFixture({ transitionText: recordText({ state: "retiring" }) });
  fixture.env.MEMORAX_CODE_RECOVER_RETIRING = "1";
  try {
    assert.equal((await runEntry(fixture, "preinstall")).code, 0);
    const retired = JSON.parse(await readFile(fixture.transitionPath, "utf8"));
    assert.equal(retired.state, "retired");
    assert.equal(retired.transitionId, validTransition().transitionId);
    assert.equal((await runEntry(fixture, "postinstall")).code, 0);
    const calls = await readCalls(fixture);
    assert.equal(calls[0].transitionId, retired.transitionId);
    assert.equal(calls[0].stopRevision, "absent");
    assert.deepEqual(calls.slice(1).map(({ recoverRetiring }) => recoverRetiring), [null, null]);
  } finally { await fixture.cleanup(); }
});

test("same-attempt retirement failures recover only with a confirmed tree and unchanged stop authority", async (t) => {
  for (const [name, options, expected] of [
    ["DSH retirement", { withDshState: true, stopMode: "fail-once" }, "restored"],
    ["PID-only retirement", { pid: process.pid, stopMode: "fail-once" }, "restored"],
    ["permit already issued", { withDshState: true, stopMode: "permit-then-fail-once" }, "restored"],
    ["later user stop", { withDshState: true, stopMode: "fail-once", npmMode: "retire-revoked" }, "failed"],
    ["foreign retiring", { withDshState: true, stopMode: "fail-once", npmMode: "retire-foreign" }, "not-attempted"],
    ["unsupported retained package", { withDshState: true, stopMode: "fail-once" }, "unsupported-package"],
    ["npm failed before postinstall", { withDshState: true, npmMode: "before-postinstall" }, "restored"],
  ]) {
    await t.test(name, async () => {
      const fixture = await createFixture({ publicUpdate: true, npmMode: "restore-failure", ...options });
      fixture.env.MEMORAX_CODE_TEST_ENFORCE_RECOVERY = "1";
      try {
        if (name === "unsupported retained package") {
          const metadata = JSON.parse(await readFile(join(fixture.root, "package.json"), "utf8"));
          delete metadata.memoraxCode;
          await writeFile(join(fixture.root, "package.json"), JSON.stringify(metadata));
        }
        const failed = await runEntry(fixture, "update");
        assert.equal(failed.code, 23, failed.stderr);
        const result = (await readDiagnostics(fixture)).find((record) => record.operation === "update");
        if (expected === "not-attempted") assert.equal(result, undefined, "the original child diagnostic remains authoritative");
        else if (process.platform === "win32" && expected !== "unsupported-package") {
          assert.equal(result.recoveryStatus, "process-tree-unconfirmed");
          assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, name === "npm failed before postinstall" ? "retired" : "retiring");
          assert.deepEqual((await readCalls(fixture)).map(({ command }) => command), ["stop"]);
          return;
        }
        else assert.equal(result.recoveryStatus, expected, failed.stderr);
        if (expected === "restored") {
          assert.equal(await pathExists(fixture.transitionPath), false);
          assert.deepEqual((await readCalls(fixture)).map(({ command }) => command), name === "npm failed before postinstall"
            ? ["stop", "start", "status"] : ["stop", "stop", "start", "status"]);
        } else {
          assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retiring");
          assert.deepEqual((await readCalls(fixture)).map(({ command }) => command), ["stop"]);
          if (name === "later user stop") {
            assert.equal(result.recoveryErrorCode, "PACKAGE_RECOVERY_PERMISSION_INVALID");
            assert.equal(result.recoveryStage, "recovery_authority");
          }
        }
      } finally { await fixture.cleanup(); }
    });
  }
});

test("automatic retiring recovery rejects stale time or a changed stop revision before another command", async (t) => {
  for (const scenario of ["stale", "future", "revoked"]) {
    await t.test(scenario, async () => {
      const startedAt = new Date(Date.now() + (scenario === "stale" ? -16 * 60_000 : scenario === "future" ? 60_000 : -1000)).toISOString();
      const fixture = await createFixture({ transitionText: recordText({ state: "retiring", startedAt }) });
      try {
        if (scenario === "revoked") await writeFile(join(fixture.home, "runtime", "install", "package-recovery.json"), JSON.stringify({
          version: 1, stoppedId: "123e4567-e89b-42d3-a456-426614174009",
        }));
        const api = await import(pathToFileURL(join(fixture.root, "lib", "package-transition.mjs")).href);
        await assert.rejects(api.runNpmPostinstallPackageTransition({
          memoraxCodeHome: fixture.home, memoraxCodeBin: join(fixture.root, "bin", "memorax-code.mjs"),
          expectedTransitionId: validTransition().transitionId, recoverRetiring: true, stopRevision: "absent",
        }), scenario === "revoked"
          ? { code: "PACKAGE_RECOVERY_PERMISSION_INVALID", recordReason: "revision_changed", stage: "recovery_authority" }
          : { code: "PACKAGE_TRANSITION_STALE", stage: "transition_read" });
        assert.deepEqual(await readCalls(fixture), []);
        assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retiring");
      } finally { await fixture.cleanup(); }
    });
  }
});

test("concurrent recovery entries reread under the transition lock before any second stop", async (t) => {
  for (const firstEntry of ["preinstall", "recover"]) {
    await t.test(`${firstEntry} then controlled preinstall`, async () => {
      const fixture = await createFixture({ transitionText: recordText({ state: "retiring" }), publicUpdate: true, stopMode: "slow" });
      fixture.env.MEMORAX_CODE_RECOVER_RETIRING = "1";
      try {
        const first = runEntry(fixture, firstEntry);
        for (let attempt = 0; attempt < 200 && !(await readCalls(fixture)).length; attempt += 1) await delay(5);
        assert.equal((await readCalls(fixture))[0]?.command, "stop");
        const second = runEntry(fixture, "preinstall");
        const [firstResult, secondResult] = await Promise.all([first, second]);
        assert.equal(firstResult.code, 0, firstResult.stderr);
        assert.equal(secondResult.code, 1, secondResult.stderr);
        assert.match(secondResult.stderr, firstEntry === "recover" ? /PACKAGE_TRANSITION_RECORD_ABSENT/ : /PACKAGE_TRANSITION_PENDING/);
        assert.equal((await readCalls(fixture)).filter(({ command }) => command === "stop").length, 1);
        if (firstEntry === "preinstall") assert.equal((await runEntry(fixture, "postinstall")).code, 0);
        assert.equal(await pathExists(fixture.transitionPath), false);
        assert.deepEqual((await readCalls(fixture)).map(({ command }) => command), ["stop", "start", "status"]);
      } finally { await fixture.cleanup(); }
    });
  }
});

test("supervised lifecycle admission fails closed when its started record cannot be written", async () => {
  const fixture = await createFixture({ withDshState: true });
  fixture.env.MEMORAX_CODE_PACKAGE_UPDATE_PARENT = "1";
  try {
    const result = await runEntry(fixture, "preinstall");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /PACKAGE_TRANSITION_CONTROL_UNAVAILABLE/);
    assert.deepEqual(await readCalls(fixture), []);
    assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retiring");
  } finally { await fixture.cleanup(); }
});

test("successful Windows lifecycle commands proceed without fabricating control proof", async (t) => {
  const fixture = await createFixture({ withDshState: true });
  t.after(fixture.cleanup);
  const api = await import(pathToFileURL(join(fixture.root, "lib", "package-transition.mjs")).href);
  const diagnostics = await import(pathToFileURL(join(fixture.root, "lib", "update-diagnostics.mjs")).href);
  const transitionId = validTransition().transitionId;
  const commands = [];
  const outcome = await diagnostics.runUpdateInstallWithDiagnostics(async (env) => {
    const options = { memoraxCodeHome: fixture.home, memoraxCodeBin: join(fixture.root, "bin", "memorax-code.mjs"),
      packageVersion: "9.8.7-test", platform: "win32", env,
      spawnImpl: (_command, args) => {
        commands.push(args[1]);
        return simulatedLifecycleChild(child => finishSimulatedChild(child, 0, '{"ok":true}'));
      },
    };
    assert.equal((await api.runNpmPreinstallPackageTransition(options)).disposition, "retired");
    assert.equal((await api.runNpmPostinstallPackageTransition(options)).disposition, "restored");
    return { exitCode: 23 };
  }, { MEMORAX_CODE_PACKAGE_TRANSITION_ID: transitionId, MEMORAX_CODE_PACKAGE_UPDATE_PARENT: "1" });
  assert.deepEqual(commands, ["stop", "start", "status"]);
  assert.equal(outcome.transitionControl.confirmed, false);
});

test("Windows clientless replacement stop proof requires every report and invocation condition", async (t) => {
  const { api, options } = await lifecycleRunnerFixture(t);
  const candidate = {
    options: { ...options, platform: "win32", args: ["stop", "--home", options.memoraxCodeHome, "--clients", "none", "--json"] },
    operation: "install.retire",
    env: { MEMORAX_CODE_PACKAGE_REPLACEMENT: "1" },
    outcome: {
      result: { status: 0, signal: null },
      report: clientlessStopReport(),
    },
  };
  const confirms = value => api.isConfirmedWindowsClientlessReplacementStop(value.options, value.operation, value.env, value.outcome);
  assert.equal(confirms(candidate), true);
  for (const [name, mutate] of [
    ["non-Windows", value => { value.options.platform = "linux"; }],
    ["restore operation", value => { value.operation = "install.restore"; }],
    ["uncontrolled operation", value => { delete value.operation; }],
    ["replacement absent", value => { delete value.env.MEMORAX_CODE_PACKAGE_REPLACEMENT; }],
    ["replacement disabled", value => { value.env.MEMORAX_CODE_PACKAGE_REPLACEMENT = "0"; }],
    ["replacement truthy alias", value => { value.env.MEMORAX_CODE_PACKAGE_REPLACEMENT = "true"; }],
    ["replacement non-string", value => { value.env.MEMORAX_CODE_PACKAGE_REPLACEMENT = 1; }],
    ["start command", value => { value.options.args[0] = "start"; }],
    ["status command", value => { value.options.args[0] = "status"; }],
    ["different home", value => { value.options.args[2] = join(options.memoraxCodeHome, "another"); }],
    ["missing selection", value => { value.options.args.splice(3, 2); }],
    ["selected client", value => { value.options.args[4] = "codex"; }],
    ["inline selection", value => { value.options.args.splice(3, 2, "--clients=none"); }],
    ["competing selection", value => { value.options.args.push("--clients", "dsh"); }],
    ["missing JSON flag", value => { value.options.args.pop(); }],
    ["command error", value => { value.outcome.result.error = { code: "EIO" }; }],
    ["signal", value => { value.outcome.result.signal = "SIGTERM"; }],
    ["nonzero exit", value => { value.outcome.result.status = 7; }],
    ["missing exit status", value => { delete value.outcome.result.status; }],
    ["null report", value => { value.outcome.report = null; }],
    ["array report", value => { value.outcome.report = []; }],
    ["wrong action", value => { value.outcome.report.action = "start"; }],
    ["missing action", value => { delete value.outcome.report.action; }],
    ["unsuccessful report", value => { value.outcome.report.ok = false; }],
    ["missing report success", value => { delete value.outcome.report.ok; }],
    ["degraded", value => { value.outcome.report.degraded = true; }],
    ["missing Backend", value => { delete value.outcome.report.backend; }],
    ["failed Backend", value => { value.outcome.report.backend.ok = false; }],
    ["missing Backend success", value => { delete value.outcome.report.backend.ok; }],
    ["skipped Backend", value => { value.outcome.report.backend.skipped = true; }],
    ["missing DSH", value => { delete value.outcome.report.dshAdapter; }],
    ["failed DSH", value => { value.outcome.report.dshAdapter.ok = false; }],
    ["legacy DSH disable", value => { value.outcome.report.dshAdapter.action = "dsh-plugin-disable"; }],
    ["missing DSH action", value => { delete value.outcome.report.dshAdapter.action; }],
    ["missing DSH success", value => { delete value.outcome.report.dshAdapter.ok; }],
    ["DSH executed", value => { value.outcome.report.dshAdapter.skipped = false; }],
    ["missing DSH skipped", value => { delete value.outcome.report.dshAdapter.skipped; }],
    ["managed DSH", value => { value.outcome.report.dshAdapter.managed = true; }],
    ["missing DSH ownership", value => { delete value.outcome.report.dshAdapter.managed; }],
    ["different DSH reason", value => { value.outcome.report.dshAdapter.reason = "unavailable"; }],
    ["missing DSH reason", value => { delete value.outcome.report.dshAdapter.reason; }],
    ["another known adapter", value => { value.outcome.report.codexAdapter = { ok: true }; }],
    ["unknown future adapter", value => { value.outcome.report.futureAdapter = { ok: true, skipped: true }; }],
  ]) {
    const changed = structuredClone(candidate);
    mutate(changed);
    assert.equal(confirms(changed), false, name);
    if (!["DSH executed", "missing DSH skipped", "managed DSH", "different DSH reason", "missing DSH reason"].includes(name)) {
      const managed = structuredClone(candidate);
      managed.outcome.report.dshAdapter = managedQuiesceReport();
      mutate(managed);
      assert.equal(confirms(managed), false, `managed: ${name}`);
    }
  }
  const managed = structuredClone(candidate);
  managed.outcome.report.dshAdapter = managedQuiesceReport();
  assert.equal(confirms(managed), true);
  for (const extras of [{ skipped: false }, { installed: false, previouslyEnabled: false, profiles: [] }]) {
    const changed = structuredClone(managed);
    Object.assign(changed.outcome.report.dshAdapter, extras);
    assert.equal(confirms(changed), true);
  }
  for (const [field, values] of [
    ["skipped", [true]], ["managed", [undefined, false, 1, "true"]],
    ["enabled", [undefined, null, true, 0, "false"]],
    ["authorityEnabled", [undefined, null, true, 0, "false"]],
  ]) {
    for (const value of values) {
      const changed = structuredClone(managed);
      changed.outcome.report.dshAdapter[field] = value;
      assert.equal(confirms(changed), false, `${field}=${value}`);
    }
  }
});

test("Windows retirement relay preserves native-command exclusions and existing taskkill proof", async (t) => {
  for (const scenario of ["clientless", "managed-dsh", "legacy-disable", "failed-dsh", "degraded", "nonzero", "signal", "invalid-json", "not-ok", "timeout-exit", "taskkill"]) {
    await t.test(scenario, async () => {
      const fixture = await createFixture({ withDshState: true });
      t.after(fixture.cleanup);
      const api = await import(pathToFileURL(join(fixture.root, "lib", "package-transition.mjs")).href);
      const diagnostics = await import(pathToFileURL(join(fixture.root, "lib", "update-diagnostics.mjs")).href);
      let leader;
      const installation = await diagnostics.runUpdateInstallWithDiagnostics(async env => {
        const command = api.runNpmPreinstallPackageTransition({
          memoraxCodeHome: fixture.home, memoraxCodeBin: join(fixture.root, "bin", "memorax-code.mjs"),
          packageVersion: "9.8.7-test", platform: "win32", commandTimeoutMs: 50, terminationTimeoutMs: 50,
          env: { ...env, SystemRoot: "C:\\Windows" },
          spawnImpl: (executable) => {
            if (executable === "C:\\Windows\\System32\\taskkill.exe") {
              return simulatedLifecycleChild(child => {
                finishSimulatedChild(child, 0);
                finishSimulatedChild(leader, null, "", "SIGKILL");
              });
            }
            leader = simulatedLifecycleChild(child => {
              if (scenario === "taskkill") return;
              if (scenario === "timeout-exit") {
                child.emit("exit", 0, null);
                return; // A descendant retains the output pipe beyond the deadline.
              }
              const report = clientlessStopReport();
              if (scenario === "managed-dsh") report.dshAdapter = managedQuiesceReport();
              if (scenario === "legacy-disable") report.dshAdapter.action = "dsh-plugin-disable";
              if (scenario === "failed-dsh") report.dshAdapter.ok = false;
              if (scenario === "degraded") report.degraded = true;
              if (scenario === "not-ok") report.ok = false;
              finishSimulatedChild(child, scenario === "nonzero" ? 7 : scenario === "signal" ? null : 0,
                scenario === "invalid-json" ? "invalid-json" : JSON.stringify(report), scenario === "signal" ? "SIGTERM" : null);
            });
            return leader;
          },
        });
        if (["clientless", "managed-dsh", "legacy-disable", "failed-dsh", "degraded"].includes(scenario)) assert.equal((await command).disposition, "retired");
        else await assert.rejects(command);
        return { exitCode: 23 };
      }, { MEMORAX_CODE_PACKAGE_TRANSITION_ID: validTransition().transitionId, MEMORAX_CODE_PACKAGE_UPDATE_PARENT: "1" });
      assert.equal(installation.transitionControl.confirmed, ["clientless", "managed-dsh", "taskkill"].includes(scenario));
    });
  }
});

// Each scenario copies the real runtime, starts and stops a detached Backend,
// then exercises recovery through several CLI processes. Account for macOS
// fixture I/O without changing any product deadline or process-tree assertion.
const realRecoveryTimeout = process.platform === "darwin" ? 60_000 : 30_000;

for (const managedDsh of [false, true]) {
  test(`confirmed Windows retirement with ${managedDsh ? "managed" : "unmanaged"} DSH enables parent recovery before restoration begins`, { timeout: realRecoveryTimeout }, async t => {
    const fixture = await createFixture({ publicUpdate: true, npmMode: "before-postinstall", lifecyclePlatform: "win32" });
    t.after(() => fixture.cleanup());
    await attachRealBackendRuntime(fixture, { managedDsh });
    assert.equal(await pathExists(join(fixture.home, dshStateRelativePath)), managedDsh);
    const originalDshState = managedDsh ? JSON.parse(await readFile(fixture.dshStatePath, "utf8")) : undefined;
    const originalProfile = managedDsh ? JSON.parse(await readFile(fixture.dshProfilePath, "utf8")) : undefined;
    const failed = await runEntry(fixture, "update");
    assert.equal(failed.code, 23, failed.stdout + failed.stderr);
    const summary = (await readDiagnostics(fixture)).find(record => record.operation === "update");
    assert.equal(summary.recoveryStatus, "restored", failed.stderr);
    const control = JSON.parse(await readFile(fixture.controlPath, "utf8"));
    assert.deepEqual(control.map(({ operation, phase, processTreeTerminated }) => ({ operation, phase, processTreeTerminated })), [
      { operation: "install.retire", phase: "started", processTreeTerminated: undefined },
      { operation: "install.retire", phase: "ended", processTreeTerminated: true },
    ]);
    const calls = await readCalls(fixture);
    assert.deepEqual(calls.map(({ command }) => command), ["stop", "start", "status"]);
    assert.equal(calls[0].npmExit, undefined);
    assert.equal(calls[1].npmExit.exitCode, 23, "the real follow-up start runs only after the synthetic npm process has exited");
    const reports = await fixture.readReports();
    const stopped = reports.find(({ command }) => command === "stop").report;
    assert.equal(stopped.ok, true);
    assert.equal(stopped.backend.state.pid, fixture.originalBackend.pid);
    assert.equal(stopped.dshAdapter.action, "dsh-plugin-quiesce");
    assert.equal(stopped.dshAdapter.managed, managedDsh);
    const retirement = reports.find(({ command }) => command === "stop");
    assert.deepEqual(retirement.dshCalls, [], "retirement must never invoke dsh, including version probes");
    if (managedDsh) {
      assert.equal(stopped.dshAdapter.enabled, false);
      assert.equal(stopped.dshAdapter.authorityEnabled, false);
      assert.equal(retirement.dshState.enabled, false);
      assert.equal(retirement.dshState.runtimeBundleRoot, originalDshState.runtimeBundleRoot);
      assert.deepEqual(retirement.dshState.profiles, originalDshState.profiles);
      assert.deepEqual(retirement.profile, originalProfile);
      assert.equal(JSON.parse(await readFile(fixture.dshStatePath, "utf8")).enabled, true);
      assert.deepEqual(JSON.parse(await readFile(fixture.dshProfilePath, "utf8")), originalProfile);
    } else {
      assert.equal(stopped.dshAdapter.reason, "not_managed");
      assert.equal(stopped.dshAdapter.skipped, true);
    }
    assert.deepEqual(Object.keys(stopped).filter(key => key.endsWith("Adapter")), ["dshAdapter"]);
    const restored = JSON.parse(await readFile(fixture.pidPath, "utf8"));
    assert.ok(Number.isSafeInteger(restored.pid));
    assert.notEqual(restored.instanceId, fixture.originalBackend.instanceId);
    const health = await fetch(`${fixture.backendUrl}/health`).then(response => response.json());
    assert.equal(health.instanceId, restored.instanceId);
    assert.equal(reports.find(({ command }) => command === "status").report.ok, true);
    assert.equal(await pathExists(fixture.transitionPath), false);
    assert.equal(await pathExists(fixture.nativeCallsPath), false);
  });
}

test("a confirmed Windows retire never substitutes for an unconfirmed real managed DSH restoration", { timeout: 2 * realRecoveryTimeout }, async t => {
  for (const scenario of ["status-fails", "start-fails", "start-interrupted"]) {
    await t.test(scenario, async subtest => {
      const fixture = await createFixture({ publicUpdate: true, npmMode: "restore-failure", lifecyclePlatform: "win32",
        startMode: scenario === "start-fails" ? "fail" : scenario === "start-interrupted" ? "signal" : "ok",
        statusMode: scenario === "status-fails" ? "fail" : "ok" });
      subtest.after(() => fixture.cleanup());
      await attachRealBackendRuntime(fixture, { managedDsh: true });
      const failed = await runEntry(fixture, "update");
      assert.equal(failed.code, 23, failed.stdout + failed.stderr);
      const summary = (await readDiagnostics(fixture)).find(record => record.operation === "update");
      assert.equal(summary.recoveryStatus, "process-tree-unconfirmed", failed.stderr);
      const control = JSON.parse(await readFile(fixture.controlPath, "utf8"));
      assert.deepEqual(control.filter(({ phase }) => phase === "ended").map(({ operation, processTreeTerminated }) => ({ operation, processTreeTerminated })), [
        { operation: "install.retire", processTreeTerminated: true },
        { operation: "install.restore", processTreeTerminated: false },
      ]);
      const calls = await readCalls(fixture);
      assert.deepEqual(calls.map(({ command }) => command), scenario === "status-fails" ? ["stop", "start", "status"] : ["stop", "start"]);
      assert.ok(calls.every(({ npmExit }) => npmExit === undefined), "the parent must not launch a second start after npm exits");
      assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retired");
      if (scenario === "status-fails") {
        const reports = await fixture.readReports();
        assert.equal(reports.find(({ command }) => command === "start").report.ok, true);
        assert.equal(reports.find(({ command }) => command === "status").report.ok, false);
        const startedBackend = JSON.parse(await readFile(fixture.pidPath, "utf8"));
        assert.ok(Number.isSafeInteger(startedBackend.pid));
        assert.notEqual(startedBackend.instanceId, fixture.originalBackend.instanceId);
      } else {
        assert.equal(await pathExists(fixture.pidPath), false);
      }
      const reports = await fixture.readReports();
      assert.deepEqual(reports.find(({ command }) => command === "stop").dshCalls, []);
      assert.equal(JSON.parse(await readFile(fixture.dshStatePath, "utf8")).enabled, scenario === "status-fails");
      assert.ok(JSON.parse(await readFile(fixture.dshProfilePath, "utf8")).dependencies["@memorax-code/dsh-memorax-code"]);
      assert.equal(await pathExists(fixture.nativeCallsPath), false);
    });
  }
});

test("a user stop after confirmed managed DSH retirement revokes parent restoration", { timeout: realRecoveryTimeout }, async t => {
  const fixture = await createFixture({ publicUpdate: true, npmMode: "user-stop-after-retire", lifecyclePlatform: "win32" });
  t.after(() => fixture.cleanup());
  await attachRealBackendRuntime(fixture, { managedDsh: true });
  const failed = await runEntry(fixture, "update");
  assert.equal(failed.code, 23, failed.stdout + failed.stderr);
  const control = JSON.parse(await readFile(fixture.controlPath, "utf8"));
  assert.equal(control.find(({ phase }) => phase === "ended").processTreeTerminated, true);
  const summary = (await readDiagnostics(fixture)).find(record => record.operation === "update");
  assert.equal(summary.recoveryStatus, "failed");
  assert.match(failed.stderr, /PACKAGE_RECOVERY_PERMISSION_INVALID/);
  assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retired");
  assert.equal(await pathExists(fixture.pidPath), false);
  assert.equal(JSON.parse(await readFile(fixture.dshStatePath, "utf8")).enabled, false);
  assert.equal(JSON.parse(await readFile(fixture.dshProfilePath, "utf8")).dependencies["@memorax-code/dsh-memorax-code"], undefined);
  const permission = JSON.parse(await readFile(join(fixture.home, "runtime", "install", "package-recovery.json"), "utf8"));
  assert.ok(permission.stoppedId);
  assert.equal(permission.transitionId, undefined);
  const reports = await fixture.readReports();
  assert.deepEqual(reports.map(({ command }) => command), ["stop", "stop", "start"]);
  assert.equal(reports.at(-1).report.ok, false);
});

test("invalid DSH state produces no Windows retirement proof and leaves the live Backend intact", { timeout: realRecoveryTimeout }, async t => {
  const fixture = await createFixture({ publicUpdate: true, npmMode: "before-postinstall", lifecyclePlatform: "win32" });
  t.after(() => fixture.cleanup());
  await attachRealBackendRuntime(fixture, { managedDsh: true });
  const originalPidRecord = await readFile(fixture.pidPath, "utf8");
  await writeFile(fixture.dshStatePath, "null\n");
  const failed = await runEntry(fixture, "update");
  assert.equal(failed.code, 23, failed.stdout + failed.stderr);
  const summary = (await readDiagnostics(fixture)).find(record => record.operation === "update");
  assert.equal(summary.recoveryStatus, "process-tree-unconfirmed");
  const control = JSON.parse(await readFile(fixture.controlPath, "utf8"));
  assert.equal(control.find(({ phase }) => phase === "ended").processTreeTerminated, false);
  const reports = await fixture.readReports();
  assert.deepEqual(reports.map(({ command }) => command), ["stop"]);
  assert.equal(reports[0].report.ok, false);
  assert.equal(reports[0].report.dshAdapter.reason, "state_invalid");
  assert.equal(reports[0].report.backend.reason, "dsh_adapter_quiesce_failed");
  assert.deepEqual(reports[0].dshCalls, []);
  assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retiring");
  assert.equal(await readFile(fixture.pidPath, "utf8"), originalPidRecord);
  const health = await fetch(`${fixture.backendUrl}/health`).then(response => response.json());
  assert.equal(health.instanceId, fixture.originalBackend.instanceId);
});

test("the update parent never retries an unconfirmed stop or restore invocation", async (t) => {
  for (const [npmMode, expectedState, expectedCalls, exitCode] of [
    ["unconfirmed-stop", "retiring", ["stop"], 23],
    ["unconfirmed-start", "retired", ["stop", "start"], 23],
    ["killed-restore-owner", "retired", ["stop", "start"], 1],
  ]) {
    await t.test(npmMode, async () => {
      const fixture = await createFixture({ publicUpdate: true, npmMode, withDshState: true,
        stopMode: npmMode === "unconfirmed-stop" ? "fail" : undefined });
      try {
        const result = await runEntry(fixture, "update");
        assert.equal(result.code, exitCode, result.stderr);
        assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, expectedState);
        assert.deepEqual((await readCalls(fixture)).map(({ command }) => command), expectedCalls);
        const summary = (await readDiagnostics(fixture)).find((record) => record.operation === "update");
        assert.equal(summary.recoveryStatus, "process-tree-unconfirmed");
      } finally { await fixture.cleanup(); }
    });
  }
});

test("start failures retain retired state and do not run status", async (t) => {
  for (const mode of ["fail", "invalid-json", "not-ok"]) {
    await t.test(mode, async () => {
      const fixture = await createFixture({ transitionText: recordText(), startMode: mode });
      try {
        assert.equal((await runEntry(fixture, "postinstall")).code, 1);
        assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retired");
        assert.deepEqual((await readCalls(fixture)).map((call) => call.command),
          process.platform === "win32" || mode === "invalid-json" ? ["start"] : ["start", "start"]);
      } finally {
        await fixture.cleanup();
      }
    });
  }
});

test("restoration reuses Backend and client diagnostic IDs without leaking child output", async (t) => {
  for (const mode of ["backend-diagnostic", "backend-exited-diagnostic", "client-diagnostic"]) {
    await t.test(mode, async () => {
      const fixture = await createFixture({ transitionText: recordText(), startMode: mode });
      try {
        const result = await runEntry(fixture, "postinstall");
        assert.equal(result.code, 1);
        const records = await readDiagnostics(fixture);
        const originals = records.filter((record) => record.source === "memorax-code");
        const retried = process.platform !== "win32" && mode !== "client-diagnostic";
        assert.equal(originals.length, retried ? 2 : 1);
        for (const original of originals) {
          assert.ok(result.stderr.includes(`Diagnostic: ${original.id}`));
          assert.ok(result.stderr.includes(original.errorCode));
          assert.ok(result.stderr.includes(original.stage));
          assert.ok(result.stderr.includes(original.systemCode));
        }
        const summary = records.find((record) => record.source === "memorax-code-update");
        if (retried) {
          assert.equal(summary.recoveryStatus, "failed");
          assert.ok(originals.some((record) => record.id === summary.causeDiagnosticId));
          assert.ok(originals.some((record) => record.id === summary.recoveryDiagnosticId));
        } else {
          assert.equal(summary, undefined);
          assert.equal(records.length, 1, "non-retried failures reuse the original diagnostic");
        }
        assert.doesNotMatch(result.stderr, /private-child-error-canary|private-child-action-canary/);
        assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retired");
      } finally {
        await fixture.cleanup();
      }
    });
  }
});

test("update diagnostics retain Backend deadline failures without using process proof as diagnostic authority", async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const { updateFailure } = await import(pathToFileURL(join(fixture.root, "lib", "update-diagnostics.mjs")).href);
  for (const [errorCode, stage, systemCode] of [
    ["LIFECYCLE_DEADLINE_INVALID", "lock", "EINVAL"],
    ["LIFECYCLE_DEADLINE_EXCEEDED", "health", "ETIMEDOUT"],
  ]) {
    const diagnostic = { id: "mc-1760000000000-123e4567-e89b-42d3-a456-426614174000", recorded: true };
    const failure = updateFailure({
      code: "PACKAGE_TRANSITION_COMMAND_NOT_OK",
      command: { status: 1, processTreeTerminated: true, stdout: JSON.stringify({
        ok: false, backend: { ok: false }, diagnostic,
        failure: { errorCode, stage, systemCode, processTreeTerminated: true },
      }) },
    }, "PACKAGE_TRANSITION_FAILED", "restore");
    assert.equal(failure.children.length, 1);
    assert.deepEqual(failure.children[0].diagnostic, diagnostic);
    assert.equal(failure.children[0].fields.errorCode, errorCode);
    assert.equal(failure.children[0].fields.stage, stage);
    assert.equal(failure.children[0].fields.systemCode, systemCode);
    assert.equal(JSON.stringify(failure).includes("processTreeTerminated"), false);
  }
});

test("status failures retain retired state", async (t) => {
  for (const mode of ["fail", "invalid-json", "not-ok"]) {
    await t.test(mode, async () => {
      const fixture = await createFixture({ transitionText: recordText(), statusMode: mode });
      try {
        assert.equal((await runEntry(fixture, "postinstall")).code, 1);
        assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retired");
        assert.deepEqual((await readCalls(fixture)).map((call) => call.command),
          mode === "invalid-json" ? ["start", "status"] : ["start", "status", "status"]);
      } finally {
        await fixture.cleanup();
      }
    });
  }
});

test("postinstall leaves setup completion exclusively to foreground setup", async (t) => {
  for (const [name, completionText] of [
    ["absent", undefined],
    ["existing invalid record", "{not-json\n"],
  ]) {
    await t.test(name, async () => {
      const fixture = await createFixture({ transitionText: recordText(), completionText });
      try {
        assert.equal((await runEntry(fixture, "postinstall")).code, 0);
        assert.equal(await pathExists(fixture.transitionPath), false);
        if (completionText === undefined) {
          assert.equal(await pathExists(fixture.completionPath), false);
        } else {
          assert.equal(await readFile(fixture.completionPath, "utf8"), completionText);
        }
      } finally {
        await fixture.cleanup();
      }
    });
  }
});

test("transition records use private POSIX permissions", {
  skip: process.platform === "win32",
}, async () => {
  const fixture = await createFixture({ pid: process.pid });
  try {
    assert.equal((await runEntry(fixture, "preinstall")).code, 0);
    assert.equal((await stat(fixture.transitionPath)).mode & 0o777, 0o600);
    assert.equal((await stat(dirname(fixture.transitionPath))).mode & 0o777, 0o700);
    assert.equal((await runEntry(fixture, "postinstall")).code, 0);
    assert.equal(await pathExists(fixture.transitionPath), false);
  } finally {
    await fixture.cleanup();
  }
});

test("absent postinstall never waits for an open stdin pipe", { timeout: 20_000 }, async () => {
  const fixture = await createFixture();
  try {
    const result = await runEntry(fixture, "postinstall", { keepStdinOpen: true });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdinEnded, false, "the parent must not supply EOF to let postinstall finish");
    assert.deepEqual(await readCalls(fixture), []);
  } finally {
    await fixture.cleanup();
  }
});


for (const scenario of [
  { name: "timed-out stop", command: "stop", exit: undefined, stdout: '{"ok":true}' },
  { name: "successful stop whose child exits first", command: "stop", exit: 0, stdout: '{"ok":true}' },
  { name: "failed start whose child exits first", command: "start", exit: 7, stdout: '{"ok":false}' },
  { name: "failed start reporting ok=false with exit zero", command: "start", exit: 0, stdout: '{"ok":false}' },
  { name: "failed start with malformed JSON", command: "start", exit: 0, stdout: 'not-json' },
]) {
  test(`lifecycle supervision confirms the entire group after ${scenario.name}`, {
    skip: process.platform === "win32", timeout: 10_000,
  }, async (t) => {
    const { fixture, api, options } = await lifecycleRunnerFixture(t);
    const grandchildPath = join(fixture.root, "grandchild.mjs");
    const childPidPath = join(fixture.root, "grandchild.pid");
    const lateWritePath = join(fixture.root, "late-profile-write");
    await writeFile(grandchildPath, `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(childPidPath)}, String(process.pid));
process.on("SIGTERM", () => { setTimeout(() => writeFileSync(${JSON.stringify(lateWritePath)}, "late mutation"), 200); });
process.send("ready");
setInterval(() => {}, 1000);
`);
    await writeFile(options.memoraxCodeBin, `import { spawn } from "node:child_process";
const child = spawn(process.execPath, [${JSON.stringify(grandchildPath)}], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
process.on("SIGTERM", () => {});
child.once("message", () => {
  console.log(${JSON.stringify(scenario.stdout)});
  ${scenario.exit === undefined ? "setInterval(() => {}, 1000);" : `process.exit(${scenario.exit});`}
});
`);
    let group;
    let grandchild;
    t.after(() => {
      if (group) { try { process.kill(-group, "SIGKILL"); } catch {} }
      if (grandchild) { try { process.kill(grandchild, "SIGKILL"); } catch {} }
    });
    const run = api.runLifecycleCommand({
      ...options, args: [scenario.command], label: scenario.command,
      commandTimeoutMs: 1_000, terminationGraceMs: 50, terminationTimeoutMs: 1_000,
      spawnImpl: (...args) => {
        const child = spawn(...args);
        group = child.pid;
        assert.equal(args[2].detached, true);
        return child;
      },
    });
    if (scenario.exit === 0 && scenario.command === "stop") {
      assert.equal((await run).result.processTreeTerminated, true);
    } else {
      await assert.rejects(run, error => {
        assert.equal(error.command.processTreeTerminated, true);
        return true;
      });
    }
    grandchild = Number(await readFile(childPidPath, "utf8"));
    assert.throws(() => process.kill(-group, 0), { code: "ESRCH" });
    assert.throws(() => process.kill(grandchild, 0), { code: "ESRCH" });
    await delay(250);
    assert.equal(await pathExists(lateWritePath), false);
  });
}

for (const ok of [true, false]) {
  test(`lifecycle supervision excludes a handed-off detached Backend from ${ok ? "successful" : "failed"} start`, {
    skip: process.platform === "win32",
  }, async (t) => {
    const { fixture, api, options } = await lifecycleRunnerFixture(t);
    const backendPath = join(fixture.root, "detached-backend.mjs");
    const backendPidPath = join(fixture.root, "detached-backend.pid");
    await writeFile(backendPath, `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(backendPidPath)}, String(process.pid));
process.send("ready");
process.disconnect();
setInterval(() => {}, 1000);
`);
    await writeFile(options.memoraxCodeBin, `import { spawn } from "node:child_process";
const backend = spawn(process.execPath, [${JSON.stringify(backendPath)}], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
backend.once("message", () => { backend.unref(); console.log(JSON.stringify({ ok: ${ok} })); process.exit(${ok ? 0 : 7}); });
`);
    let pid;
    t.after(async () => {
      if (!pid && await pathExists(backendPidPath)) pid = Number(await readFile(backendPidPath, "utf8"));
      if (pid) { try { process.kill(-pid, "SIGKILL"); } catch {} }
    });
    const command = api.runLifecycleCommand({ ...options, args: ["start"], label: "start" });
    if (ok) assert.equal((await command).report.ok, true);
    else await assert.rejects(command, error => error.command.processTreeTerminated === true);
    pid = Number(await readFile(backendPidPath, "utf8"));
    assert.doesNotThrow(() => process.kill(pid, 0));
  });
}

test("lifecycle supervision fails closed for an unconfirmed group and never retries that start", async (t) => {
  const { fixture, api, options } = await lifecycleRunnerFixture(t);
  for (const reason of ["permission", "still-alive"]) {
    let calls = 0;
    const signals = [];
    const runtime = {
      ...options, platform: "linux", terminationGraceMs: 1, terminationTimeoutMs: 1,
      spawnImpl: () => {
        calls += 1;
        return simulatedLifecycleChild(child => finishSimulatedChild(child, 7, '{"ok":false}'));
      },
      killImpl: (_pid, signal) => {
        signals.push(signal);
        if (reason === "permission") throw Object.assign(new Error("permission denied"), { code: "EPERM" });
      },
    };
    await assert.rejects(api.runLifecycleCommand({ ...runtime, args: ["start"], label: "start" }), error => {
      assert.equal(error.command.processTreeTerminated, false);
      return true;
    });
    assert.equal(calls, 1);
    if (reason === "still-alive") assert.ok(signals.includes("SIGKILL"));
    else assert.deepEqual(signals, [0]);
    await writeFile(fixture.transitionPath, recordText());
    calls = 0;
    await assert.rejects(api.runNpmPostinstallPackageTransition({ ...runtime, retryRestore: true }));
    assert.equal(calls, 1);
    assert.equal(JSON.parse(await readFile(fixture.transitionPath, "utf8")).state, "retired");
  }
});

test("group exit confirmation distinguishes transient probes from denied termination", async (t) => {
  const { api, options } = await lifecycleRunnerFixture(t);
  for (const scenario of ["transient-probe", "persistent-probe", "denied-signal"]) {
    let signalled = false;
    let probesAfterSignal = 0;
    const run = api.runLifecycleCommand({
      ...options, args: ["stop"], label: "stop", platform: "darwin",
      terminationGraceMs: 60, terminationTimeoutMs: 60,
      spawnImpl: () => simulatedLifecycleChild(child => finishSimulatedChild(child, 0, '{"ok":true}')),
      killImpl: (_pid, signal) => {
        if (signal === "SIGTERM") {
          signalled = true;
          if (scenario === "denied-signal") throw Object.assign(new Error("denied"), { code: "EPERM" });
          return;
        }
        if (signalled) {
          probesAfterSignal += 1;
          throw Object.assign(new Error("group probe"), {
            code: scenario === "transient-probe" && probesAfterSignal > 1 ? "ESRCH" : "EPERM",
          });
        }
      },
    });
    if (scenario === "transient-probe") {
      assert.equal((await run).result.processTreeTerminated, true);
      assert.equal(probesAfterSignal, 2);
    } else {
      await assert.rejects(run, error => error.command.processTreeTerminated === false);
      if (scenario === "denied-signal") assert.equal(probesAfterSignal, 0);
    }
  }
});

test("Windows successful lifecycle reports do not require process-tree termination", async (t) => {
  const { api, options } = await lifecycleRunnerFixture(t);
  for (const command of ["stop", "start", "status"]) {
    const calls = [];
    const { result, report } = await api.runLifecycleCommand({
      ...options, args: [command], label: command, platform: "win32",
      env: { SystemRoot: undefined },
      spawnImpl: (executable, args, spawnOptions) => {
        calls.push({ executable, args, detached: spawnOptions.detached });
        return simulatedLifecycleChild(child => finishSimulatedChild(child, 0, '{"ok":true}'));
      },
    });
    assert.equal(report.ok, true);
    assert.equal(result.processTreeTerminated, undefined);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].detached, false);
  }
});

test("Windows failed lifecycle reports cannot confirm a tree after its leader exits", async (t) => {
  const { api, options } = await lifecycleRunnerFixture(t);
  for (const command of ["stop", "start", "status"]) {
    for (const { status, stdout, signal, errorCode } of [
      { status: 7, stdout: "", errorCode: "PACKAGE_TRANSITION_COMMAND_FAILED" },
      { status: null, stdout: "", signal: "SIGTERM", errorCode: "PACKAGE_TRANSITION_COMMAND_FAILED" },
      { status: 0, stdout: "invalid-json", errorCode: "PACKAGE_TRANSITION_COMMAND_INVALID_JSON" },
      { status: 0, stdout: '{"ok":false}', errorCode: "PACKAGE_TRANSITION_COMMAND_NOT_OK" },
    ]) {
      const calls = [];
      await assert.rejects(api.runLifecycleCommand({
        ...options, args: [command], label: command, platform: "win32",
        env: { SystemRoot: "C:\\Windows" },
        spawnImpl: (executable, args, spawnOptions) => {
          calls.push({ executable, args, detached: spawnOptions.detached });
          return simulatedLifecycleChild(child => finishSimulatedChild(child, status, stdout, signal));
        },
      }), error => {
        assert.equal(error.code, errorCode);
        assert.equal(error.command.processTreeTerminated, false);
        return true;
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].detached, false);
    }
  }
});

test("Windows timed-out lifecycle commands require taskkill before leader exit", async (t) => {
  const { api, options } = await lifecycleRunnerFixture(t);
  for (const scenario of ["timeout", "taskkill-failed", "missing-system-root", "relative-system-root"]) {
    const calls = [];
    let leader;
    await assert.rejects(api.runLifecycleCommand({
      ...options, args: ["stop"], label: "stop", platform: "win32",
      commandTimeoutMs: 30, terminationTimeoutMs: 30,
      env: {
        SystemRoot: scenario === "missing-system-root" ? undefined : scenario === "relative-system-root" ? "Windows" : "C:\\Windows",
        PATH: "C:\\untrusted-bin",
      },
      spawnImpl: (command, args, spawnOptions) => {
        calls.push({ command, args, detached: spawnOptions.detached });
        if (command === "C:\\Windows\\System32\\taskkill.exe") {
          assert.equal(spawnOptions.env.SystemRoot, "C:\\Windows");
          return simulatedLifecycleChild(child => {
            finishSimulatedChild(child, scenario === "timeout" ? 0 : 1);
            finishSimulatedChild(leader, null, "", "SIGKILL");
          });
        }
        leader = simulatedLifecycleChild(() => {});
        return leader;
      },
    }), error => {
      assert.equal(error.code, "PACKAGE_TRANSITION_COMMAND_FAILED");
      assert.equal(error.command.error.code, "ETIMEDOUT");
      assert.equal(error.command.processTreeTerminated, scenario === "timeout");
      return true;
    });
    assert.equal(calls[0].detached, false);
    assert.equal(calls.length, ["missing-system-root", "relative-system-root"].includes(scenario) ? 1 : 2);
    if (calls[1]) assert.deepEqual(calls[1].args, ["/PID", "12345", "/T", "/F"]);
  }
});

test("lifecycle capture overflow uses bounded cancellation and verifies the process group", async (t) => {
  const { api, options } = await lifecycleRunnerFixture(t);
  let child;
  let exited = false;
  const signals = [];
  await assert.rejects(api.runLifecycleCommand({
    ...options, args: ["start"], label: "start", platform: "linux",
    spawnImpl: () => {
      child = simulatedLifecycleChild(leader => leader.stdout.write("x".repeat(1024 * 1024 + 1)));
      return child;
    },
    killImpl: (_pid, signal) => {
      signals.push(signal);
      if (exited) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      if (signal === "SIGTERM") {
        exited = true;
        finishSimulatedChild(child, null, "", "SIGTERM");
      }
    },
  }), error => {
    assert.equal(error.command.error.code, "ENOBUFS");
    assert.equal(error.command.processTreeTerminated, true);
    assert.ok(Buffer.byteLength(error.command.stdout) <= 1024 * 1024);
    return true;
  });
  assert.ok(signals.includes("SIGTERM"));
});

test("lifecycle deadline overrides cannot exceed the soft deadline and invalid budgets never spawn", async (t) => {
  const { api, options } = await lifecycleRunnerFixture(t);
  for (const deadlineMs of [0, -1, NaN, Infinity, "invalid", Date.now() - 1]) {
    let calls = 0;
    await assert.rejects(api.runLifecycleCommand({
      ...options, args: ["start"], label: "start", deadlineMs,
      spawnImpl: () => { calls += 1; },
    }));
    assert.equal(calls, 0);
  }
  for (const requested of [Date.now() + 60_000, Date.now() + 1_000]) {
    let observed;
    const startedAt = Date.now();
    await api.runLifecycleCommand({
      ...options, args: ["start"], label: "start", deadlineMs: requested,
      spawnImpl: (_command, _args, spawnOptions) => {
        observed = Number(spawnOptions.env.MEMORAX_CODE_LIFECYCLE_DEADLINE_MS);
        return simulatedLifecycleChild(child => finishSimulatedChild(child, 0, '{"ok":true}'));
      },
    });
    assert.ok(observed <= requested);
    assert.ok(observed <= startedAt + 35_000 + 20);
  }
});

test("a shorter lifecycle deadline also advances the outer hard cancellation", async (t) => {
  const { api, options } = await lifecycleRunnerFixture(t);
  const commandTimeoutMs = 1_000;
  const reserveMs = 250;
  const startedAt = Date.now();
  const deadlineMs = startedAt + 100;
  let child;
  let exited = false;
  let observedDeadline;
  let cancelledAt;
  await assert.rejects(api.runLifecycleCommand({
    ...options, args: ["stop"], label: "stop", platform: "linux", commandTimeoutMs, deadlineMs,
    spawnImpl: (_command, _args, spawnOptions) => {
      observedDeadline = Number(spawnOptions.env.MEMORAX_CODE_LIFECYCLE_DEADLINE_MS);
      child = simulatedLifecycleChild(() => {});
      return child;
    },
    killImpl: (_pid, signal) => {
      if (exited) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      if (signal === "SIGTERM") {
        cancelledAt = Date.now();
        exited = true;
        finishSimulatedChild(child, null, "", "SIGTERM");
      }
    },
  }), error => {
    assert.equal(error.command.error.code, "ETIMEDOUT");
    assert.equal(error.command.processTreeTerminated, true);
    return true;
  });
  assert.equal(observedDeadline, deadlineMs);
  assert.ok(cancelledAt >= deadlineMs + reserveMs - 20);
  assert.ok(cancelledAt < startedAt + 800);
});

async function lifecycleRunnerFixture(t) {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  await mkdir(join(fixture.home, "runtime", "install"), { recursive: true });
  const api = await import(pathToFileURL(join(fixture.root, "lib", "package-transition.mjs")).href);
  return { fixture, api, options: {
    memoraxCodeHome: fixture.home, memoraxCodeBin: join(fixture.root, "bin", "memorax-code.mjs"),
  } };
}

function simulatedLifecycleChild(run) {
  const child = new EventEmitter();
  child.pid = 12345;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.unref = () => {};
  child.kill = () => {};
  process.nextTick(() => run(child));
  return child;
}

function finishSimulatedChild(child, code, stdout = "", signal = null) {
  child.stdout.end(stdout);
  child.stderr.end();
  child.emit("exit", code, signal);
  child.emit("close", code, signal);
}

function managedQuiesceReport() {
  return { ok: true, action: "dsh-plugin-quiesce", managed: true, enabled: false, authorityEnabled: false };
}

function clientlessStopReport() {
  return { ok: true, action: "stop", backend: { ok: true },
    dshAdapter: { ok: true, action: "dsh-plugin-quiesce", skipped: true, managed: false, reason: "not_managed" } };
}

async function createFixture({
  homeName = "memorax-code-home",
  pid,
  pidText,
  transitionText,
  completionText,
  stopMode = "ok",
  startMode = "ok",
  statusMode = "ok",
  timeoutMs,
  withDshState = false,
  publicUpdate = false,
  npmMode,
  lifecyclePlatform,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-package-transition-"));
  const home = join(root, homeName);
  const logPath = join(root, "commands.jsonl");
  const npmLogPath = join(root, "npm-calls.jsonl");
  const transitionPath = join(home, transitionRelativePath);
  const completionPath = join(home, "runtime", "setup", "setup-completion.json");
  const pidPath = join(home, pidRelativePath);
  const dshStatePath = join(home, dshStateRelativePath);
  for (const relativePath of [
    "bin/memorax-code-npm-preinstall.mjs",
    "bin/memorax-code-plugin-postinstall.mjs",
    "lib/node-version.mjs",
    "lib/package-transition.mjs",
    "lib/package-update.mjs",
    "lib/update-diagnostics.mjs",
    "lib/setup-diagnostics.mjs",
  ]) {
    const target = join(root, relativePath);
    await mkdir(dirname(target), { recursive: true });
    let source = await readFile(join(packageRoot, relativePath), "utf8");
    if (relativePath === "lib/package-transition.mjs" && timeoutMs) {
      source = source.replace(
        "export const PACKAGE_TRANSITION_COMMAND_TIMEOUT_MS = 45_000;",
        `export const PACKAGE_TRANSITION_COMMAND_TIMEOUT_MS = ${timeoutMs};`,
      );
    }
    await writeFile(target, source);
  }
  await stageAdapterCommon(root);
  await cp(join(packageRoot, "..", "..", "ts", "memorax-code-backend", "node_modules", "smol-toml"), join(root, "node_modules", "smol-toml"), { recursive: true });
  if (publicUpdate) {
    // Exercise the shipped update CLI and transition module against a fake lifecycle CLI.
    await cp(join(packageRoot, "bin", "memorax-code.mjs"), join(root, "bin", "update-cli.mjs"));
    for (const name of [
      "automatic-update", "client-hook-runtime", "npm-invocation", "run-entrypoint", "setup-api-key-input",
      "resolve-claude-command", "resolve-codex-command", "resolve-codebuddy-command",
      "windows-cli-invocation", "windows-user-path", "vscode-extension-command",
    ]) {
      await cp(join(packageRoot, "lib", `${name}.mjs`), join(root, "lib", `${name}.mjs`));
    }
    // Any accidental npm invocation must fail locally instead of changing the installation.
    await writeFile(join(root, "lib", "npm-invocation.mjs"), [
      'export function runNpmCommand() { throw new Error("Unexpected npm invocation during recovery"); }',
      'export { runNpmCommand as resolveNpmInvocation, runNpmCommand as resolveNpmExecPath,',
      '  runNpmCommand as npmCommandCwd, runNpmCommand as waitForChildProcess };',
      '',
    ].join("\n"));
  }
  if (npmMode) await writeFile(join(root, "lib", "npm-invocation.mjs"), fakeNpmSource({ root, npmLogPath, npmMode, lifecyclePlatform }));
  await writeFile(join(root, "package.json"), `${JSON.stringify({
    name: "@memorax/memorax-code-transition-test",
    version: "9.8.7-test",
    memoraxCode: { updateRecoveryProtocol: 1 },
    type: "module",
  }, null, 2)}\n`);
  await writeFile(join(root, "bin", "memorax-code.mjs"), fakeCliSource({ logPath }), { mode: 0o755 });
  await chmod(join(root, "bin", "memorax-code.mjs"), 0o755);
  if (pid !== undefined || pidText !== undefined) {
    await mkdir(dirname(pidPath), { recursive: true });
    await writeFile(pidPath, pidText ?? `${JSON.stringify({ pid })}\n`);
  }
  if (transitionText !== undefined) {
    await mkdir(dirname(transitionPath), { recursive: true });
    await writeFile(transitionPath, transitionText);
  }
  if (completionText !== undefined) {
    await mkdir(dirname(completionPath), { recursive: true });
    await writeFile(completionPath, completionText);
  }
  if (withDshState) {
    await mkdir(dirname(dshStatePath), { recursive: true });
    await writeFile(dshStatePath, "{}\n");
  }
  return {
    root,
    home,
    logPath,
    npmLogPath,
    controlPath: join(root, "transition-control.json"),
    npmExitPath: join(root, "npm-exit.json"),
    transitionPath,
    completionPath,
    pidPath,
    env: {
      MEMORAX_CODE_TEST_NPM_MODE: npmMode,
      MEMORAX_CODE_TEST_STOP_MODE: stopMode,
      MEMORAX_CODE_TEST_START_MODE: startMode,
      MEMORAX_CODE_TEST_STATUS_MODE: statusMode,
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function fakeNpmSource({ root, npmLogPath, npmMode, lifecyclePlatform }) {
  const runner = npmMode === "install-scripts" ? [
    'import { spawnSync } from "node:child_process";',
    `const scripts = ${JSON.stringify(["memorax-code-npm-preinstall", "memorax-code-plugin-postinstall"].map(name => join(root, "bin", name + ".mjs")))};`,
    'for (const script of scripts) {',
    '  const child = spawnSync(process.execPath, [script], { stdio: "inherit" });',
    '  if (child.status !== 0) process.exit(child.status ?? 1);',
    '}',
  ].join("\n") : [
    'import { readFileSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    `import { runNpmPreinstallPackageTransition, runNpmPostinstallPackageTransition } from ${JSON.stringify(pathToFileURL(join(root, "lib", "package-transition.mjs")).href)};`,
    `import { reportUpdateFailure } from ${JSON.stringify(pathToFileURL(join(root, "lib", "update-diagnostics.mjs")).href)};`,
    `import { clearPackageRecoveryPermit } from ${JSON.stringify(pathToFileURL(join(root, "lib", "memorax-code-adapter-common", "src", "package-recovery.mjs")).href)};`,
    `const options = { memoraxCodeHome: process.env.MEMORAX_CODE_HOME, env: process.env, memoraxCodeBin: ${JSON.stringify(join(root, "bin", "memorax-code.mjs"))}, packageVersion: "9.8.7-test", platform: ${JSON.stringify(lifecyclePlatform)} };`,
    'const cannotConfirm = () => { throw Object.assign(new Error("fixture cannot inspect process group"), { code: "EPERM" }); };',
    'if (process.env.MEMORAX_CODE_TEST_NPM_MODE === "unconfirmed-stop") options.killImpl = cannotConfirm;',
    'try { await runNpmPreinstallPackageTransition(options); }',
    'catch (error) {',
    '  if (process.env.MEMORAX_CODE_TEST_NPM_MODE === "retire-revoked") clearPackageRecoveryPermit(options.memoraxCodeHome);',
    '  if (process.env.MEMORAX_CODE_TEST_NPM_MODE === "retire-foreign") {',
    '    const path = join(options.memoraxCodeHome, "runtime", "install", "package-transition.json");',
    '    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), transitionId: "123e4567-e89b-42d3-a456-426614174000" }));',
    '  }',
    '  reportUpdateFailure(error, { home: options.memoraxCodeHome, operation: "install.retire" });',
    '  process.exit(23);',
    '}',
    'if (process.env.MEMORAX_CODE_TEST_NPM_MODE === "before-postinstall") process.exit(23);',
    'if (process.env.MEMORAX_CODE_TEST_NPM_MODE === "user-stop-after-retire") {',
    '  const { spawnSync } = await import("node:child_process");',
    '  const stopped = spawnSync(process.execPath, [options.memoraxCodeBin, "stop", "--home", options.memoraxCodeHome, "--json"], { stdio: "inherit" });',
    '  if (stopped.status !== 0) throw new Error("fixture user stop failed");',
    '  process.exit(23);',
    '}',
    'if (process.env.MEMORAX_CODE_TEST_NPM_MODE === "unconfirmed-start") { options.killImpl = cannotConfirm; options.retryRestore = true; process.env.MEMORAX_CODE_TEST_START_MODE = "fail"; }',
    'if (process.env.MEMORAX_CODE_TEST_NPM_MODE === "killed-restore-owner") process.env.MEMORAX_CODE_TEST_START_MODE = "kill-owner";',
    'if (process.env.MEMORAX_CODE_TEST_NPM_MODE === "foreign-transition") {',
    '  const path = join(options.memoraxCodeHome, "runtime", "install", "package-transition.json");',
    '  const record = JSON.parse(readFileSync(path, "utf8"));',
    '  writeFileSync(path, JSON.stringify({ ...record, transitionId: "123e4567-e89b-42d3-a456-426614174000" }));',
    '  process.exit(23);',
    '}',
    'try { await runNpmPostinstallPackageTransition(options); }',
    'catch (error) {',
    '  reportUpdateFailure(error, { home: options.memoraxCodeHome, operation: "install.restore" });',
    '  process.exit(23);',
    '}',
  ].join("\n");
  return `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
export async function runNpmCommand(args, { env, stdio }) {
  appendFileSync(${JSON.stringify(npmLogPath)}, JSON.stringify(args) + "\\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(runner)}], {
    env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  if (env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_PATH) {
    const messages = readFileSync(env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_PATH, "utf8").trim().split("\\n").map(JSON.parse);
    writeFileSync(${JSON.stringify(join(root, "transition-control.json"))}, JSON.stringify(messages.filter(message => message.kind === "transition_control")));
  }
  writeFileSync(${JSON.stringify(join(root, "npm-exit.json"))}, JSON.stringify({ exitCode: result.status, signal: result.signal }));
  if (stdio === "inherit") process.stderr.write(result.stderr ?? "");
  return { exitCode: result.status ?? 1, signal: result.signal };
}
export function resolveNpmInvocation() { throw new Error("Unexpected registry lookup"); }
export { resolveNpmExecPath } from "./memorax-code-adapter-common/src/windows-cli-invocation.mjs";
export { resolveNpmInvocation as npmCommandCwd,
  resolveNpmInvocation as waitForChildProcess };
`;
}

function fakeCliSource({ logPath }) {
  return `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeDiagnosticRecord } from "../lib/memorax-code-adapter-common/src/diagnostic-record.mjs";
import { withJsonFileLockAsync } from "../lib/memorax-code-adapter-common/src/config-utils.mjs";
import { assertPackageRecoveryPermit, assertPackageRecoveryRevision, writePackageRecoveryPermit } from "../lib/memorax-code-adapter-common/src/package-recovery.mjs";
const args = process.argv.slice(2);
const command = args[0];
const homeIndex = args.indexOf("--home");
const home = homeIndex >= 0 ? args[homeIndex + 1] : process.env.MEMORAX_CODE_HOME;
const transitionPath = join(home, "runtime", "install", "package-transition.json");
const pidPath = join(home, "runtime", "backend", "backend.pid.json");
let transitionState;
try { transitionState = JSON.parse(readFileSync(transitionPath, "utf8")).state; } catch {}
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  command,
  args,
  cwd: process.cwd(),
  transitionState,
  packageReplacement: process.env.MEMORAX_CODE_PACKAGE_REPLACEMENT === "1",
  transitionId: process.env.MEMORAX_CODE_PACKAGE_TRANSITION_ID ?? null,
  stopRevision: process.env.MEMORAX_CODE_PACKAGE_STOP_REVISION ?? null,
  recoverRetiring: process.env.MEMORAX_CODE_RECOVER_RETIRING ?? null,
}) + "\\n");
const mode = process.env["MEMORAX_CODE_TEST_" + command.toUpperCase() + "_MODE"] ?? "ok";
if (mode === "slow") await new Promise(resolve => setTimeout(resolve, 200));
if (mode === "kill-owner") { process.kill(process.ppid, "SIGKILL"); process.exit(7); }
if (mode === "backend-diagnostic" || mode === "backend-exited-diagnostic" || mode === "client-diagnostic") {
  const client = mode === "client-diagnostic";
  const failure = client
    ? { errorCode: "CLIENT_SKILL_PUBLISH_FAILED", stage: "skill-publish", systemCode: "EPERM", processState: "running" }
    : { errorCode: mode === "backend-exited-diagnostic" ? "BACKEND_EXITED_BEFORE_READY" : "BACKEND_HEALTH_NOT_READY", stage: "health", systemCode: "ECONNREFUSED", processState: "stopped" };
  const diagnostic = writeDiagnosticRecord(home, { source: "memorax-code", operation: client ? "client.start" : "backend.start", ...failure });
  const displayFailure = { ...failure, error: "private-child-error-canary", userAction: "private-child-action-canary" };
  console.log(JSON.stringify(client
    ? { ok: false, backend: { ok: true }, clientFailures: [{ client: "codex", failure: displayFailure, diagnostic }] }
    : { ok: false, backend: { ok: false }, failure: displayFailure, diagnostic }));
  process.exit(7);
}
if (mode === "hang" || (mode === "hang-once" && readFileSync(${JSON.stringify(logPath)}, "utf8").trim().split("\\n").map(JSON.parse).filter((call) => call.command === command).length === 1)) setInterval(() => {}, 1000);
if (mode === "fail-once" && readFileSync(${JSON.stringify(logPath)}, "utf8").trim().split("\\n").map(JSON.parse).filter((call) => call.command === command).length === 1) { console.log(JSON.stringify({ ok: false })); process.exit(7); }
if (mode === "fail") { console.log(JSON.stringify({ ok: false })); process.exit(7); }
if (mode === "invalid-json") { console.log("not-json"); process.exit(0); }
if (mode === "not-ok") { console.log(JSON.stringify({ ok: false })); process.exit(0); }
if (process.env.MEMORAX_CODE_TEST_ENFORCE_RECOVERY === "1") {
  await withJsonFileLockAsync(join(home, "runtime", "backend", "backend.lifecycle"), () => {
    const transitionId = process.env.MEMORAX_CODE_PACKAGE_TRANSITION_ID;
    if (command === "stop" && transitionId) {
      assertPackageRecoveryRevision(home, process.env.MEMORAX_CODE_PACKAGE_STOP_REVISION);
      writePackageRecoveryPermit(home, transitionId);
    }
    if (command === "start" && transitionId) assertPackageRecoveryPermit(home, transitionId);
  });
}
if (command === "stop" && mode !== "keep-pid") rmSync(pidPath, { force: true });
if (mode === "permit-then-fail-once" && readFileSync(${JSON.stringify(logPath)}, "utf8").trim().split("\\n").map(JSON.parse).filter((call) => call.command === command).length === 1) { console.log(JSON.stringify({ ok: false })); process.exit(7); }
console.log(JSON.stringify({ ok: true, command, pidExisted: existsSync(pidPath) }));
`;
}

async function runEntry(fixture, entry, {
  keepStdinOpen = false,
  cwd,
  memoraxCodeHome = fixture.home,
} = {}) {
  const filename = entry === "preinstall"
    ? "memorax-code-npm-preinstall.mjs"
    : entry === "recover" || entry === "update" ? "update-cli.mjs" : "memorax-code-plugin-postinstall.mjs";
  return await new Promise((resolve) => {
    const child = spawn(process.execPath, [join(fixture.root, "bin", filename),
      ...(entry === "recover" || entry === "update"
        ? ["update", ...(entry === "recover" ? ["--recover"] : []), "--home", memoraxCodeHome] : []),
    ], {
      cwd,
      env: {
        ...(fixture.cleanEnv ? {} : process.env),
        ...fixture.env,
        MEMORAX_CODE_HOME: entry === "recover" ? join(fixture.root, "unrelated-home") : memoraxCodeHome,
      },
      stdio: [keepStdinOpen ? "pipe" : "ignore", "pipe", "pipe"],
      // A reader blocked on stdin must fail and be reaped even if the test times out.
      ...(keepStdinOpen ? { timeout: 10_000, killSignal: "SIGKILL" } : {}),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("close", (code) => resolve({
      code,
      stdout,
      stderr,
      stdinEnded: child.stdin?.writableEnded,
    }));
  });
}

async function readDiagnostics(fixture) {
  const directory = join(fixture.home, "runtime", "diagnostics");
  return await Promise.all((await readdir(directory)).map(async (name) => JSON.parse(await readFile(join(directory, name), "utf8"))));
}

async function readCalls(fixture) {
  if (!await pathExists(fixture.logPath)) return [];
  return (await readFile(fixture.logPath, "utf8")).trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
}

function validTransition(overrides = {}) {
  const state = overrides.state ?? "retired";
  const startedAt = overrides.startedAt ?? new Date(Date.now() - 1_000).toISOString();
  const record = {
    version: 1,
    state,
    transitionId: "123e4567-e89b-42d3-a456-426614174000",
    startedAt,
    sourceVersion: "1.2.3-old",
  };
  if (state === "retired") record.retiredAt = overrides.retiredAt ?? new Date().toISOString();
  return { ...record, ...overrides };
}

function recordText(overrides = {}) {
  return `${JSON.stringify(validTransition(overrides), null, 2)}\n`;
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}
