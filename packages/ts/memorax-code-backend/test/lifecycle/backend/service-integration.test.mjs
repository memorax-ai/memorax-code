import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runBackendStatus } from "../../../dist/lifecycle/backend/status.js";
import { backendServiceLogs, isProcessAlive, readBackendToken, startBackendService, stopBackendService, writeBackendToken } from "../../../dist/lifecycle/backend/service.js";
import { freePort, listen } from "../../support/helpers.mjs";

import {
  pathExists,
  restoreEnv,
  runCli,
  terminateFixtureBackends,
} from "../support/backend-service-fixtures.mjs";

test("Backend service manager can start, report logs, and stop a local Backend", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-service-home-"));
  const port = await freePort();
  try {
    const started = await startBackendService({ home, port, timeoutMs: 5000 });
    assert.equal(started.ok, true);
    assert.equal(started.state?.port, port);
    const pidPath = join(home, "runtime", "backend", "backend.pid.json");
    assert.equal(JSON.parse(await readFile(pidPath, "utf8")).version, 1);
    if (process.platform !== "win32") {
      assert.equal((await stat(pidPath)).mode & 0o777, 0o600);
    }
    const status = await runBackendStatus(`http://127.0.0.1:${port}`);
    assert.equal(status.ok, true);
    const logs = backendServiceLogs({ home });
    assert.equal(logs.ok, true);
    assert.match(logs.text ?? "", /memorax-code-backend listening/);
  } finally {
    const stopped = await stopBackendService({ home, port, timeoutMs: 5000 });
    assert.equal(stopped.ok, true);
  }
});

test("the detached Backend starts without any one-shot Hook recovery environment", { timeout: 15_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-service-recovery-env-"));
  const port = await freePort();
  const observed = join(home, "observed.json");
  const probe = join(home, "observe-service.mjs");
  const markers = ["MEMORAX_CODE_HOOK_RECOVERY_CLIENT", "MEMORAX_CODE_DSH_ADAPTER_RECOVERY", "MEMORAX_CODE_DSH_ADAPTER_EXPECTED_REVISION", "MEMORAX_CODE_LIFECYCLE_DEADLINE_MS", "MEMORAX_CODE_HOOK_RECOVERY_DIGEST"];
  const previous = markers.map(key => process.env[key]);
  try {
    await writeFile(probe, 'import { writeFileSync } from "node:fs";\n'
      + 'writeFileSync(' + JSON.stringify(observed) + ', JSON.stringify(' + JSON.stringify(markers) + '.map(key => Object.hasOwn(process.env, key))));\n');
    const deadline = String(Date.now() + 10_000);
    [process.env[markers[0]], process.env[markers[1]], process.env[markers[2]], process.env[markers[3]], process.env[markers[4]]] = ["codex", "1", "fixture-revision", deadline, "fixture-digest"];
    const started = await startBackendService({ home, port, timeoutMs: 5000 }, {
      spawnProcess: (command, args, options) => spawn(command, args, {
        ...options, env: { ...options.env, NODE_OPTIONS: "--import=" + pathToFileURL(probe).href },
      }),
    });
    assert.equal(started.ok, true, started.error);
    assert.deepEqual(JSON.parse(await readFile(observed, "utf8")), markers.map(() => false));
    assert.equal(process.env.MEMORAX_CODE_LIFECYCLE_DEADLINE_MS, deadline);
  } finally {
    markers.forEach((key, index) => restoreEnv(key, previous[index]));
    const stopped = await stopBackendService({ home, port, timeoutMs: 5000 });
    assert.equal(stopped.ok, true, stopped.error);
    await rm(home, { recursive: true, force: true });
  }
});

test("memorax-code lifecycle serializes concurrent starts without losing PID authority", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-concurrent-start-home-"));
  const port = await freePort();
  const runtimeDir = join(home, "runtime", "backend");
  const pidPath = join(runtimeDir, "backend.pid.json");
  const cliPath = fileURLToPath(new URL("../../../dist/memorax-code.js", import.meta.url));
  const observedBackends = new Map();
  try {
    const args = [
      "start",
      "--json",
      "--home", home,
      "--port", String(port),
      "--clients", "none",
    ];
    const starts = await Promise.all([
      runCli(cliPath, args),
      runCli(cliPath, args),
    ]);
    for (const started of starts) {
      assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);
      const report = JSON.parse(started.stdout);
      if (Number.isSafeInteger(report.backend?.state?.pid)) {
        observedBackends.set(report.backend.state.pid, report.backend.state);
      }
    }
    const state = JSON.parse(await readFile(pidPath, "utf8"));
    observedBackends.set(state.pid, state);
    assert.equal(state.version, 1);
    assert.equal(typeof state.instanceId, "string");
    const health = await fetch(`http://127.0.0.1:${port}/health`).then((response) => response.json());
    assert.equal(health.instanceId, state.instanceId);
    assert.equal(isProcessAlive(state.pid), true);

    const stopped = await runCli(cliPath, [
      "stop",
      "--json",
      "--home", home,
      "--clients", "none",
    ]);
    assert.equal(stopped.code, 0, `${stopped.stdout}\n${stopped.stderr}`);
    assert.equal(await pathExists(pidPath), false);
    assert.equal(isProcessAlive(state.pid), false);
  } finally {
    await runCli(cliPath, ["stop", "--json", "--home", home, "--clients", "none"]);
    try {
      await terminateFixtureBackends(observedBackends.values());
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
});

test("lifecycle resolves relative homes before spawning the Backend", async (t) => {
  const cliPath = fileURLToPath(new URL("../../../dist/memorax-code.js", import.meta.url));
  for (const source of ["argument", "environment"]) {
    await t.test(source, async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "memorax-code-relative-home-")));
      const home = join(root, "state");
      const port = await freePort();
      const options = {
        cwd: root,
        ...(source === "environment" ? { env: { MEMORAX_CODE_HOME: "./state" } } : {}),
      };
      const homeArgs = source === "argument" ? ["--home", "./state"] : [];
      try {
        const started = await runCli(cliPath, [
          "start", "--json", "--clients", "none", "--port", String(port), ...homeArgs,
        ], options);
        assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);
        const status = await runBackendStatus(`http://127.0.0.1:${port}`);
        assert.equal(status.ok, true);
        assert.equal(status.state.sessionHome, home);
        assert.equal(await pathExists(join(home, "config.toml")), true);
      } finally {
        const stopped = await runCli(cliPath, [
          "stop", "--json", "--clients", "none", ...homeArgs,
        ], options);
        assert.equal(stopped.code, 0, `${stopped.stdout}\n${stopped.stderr}`);
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("Backend service rejects an unrelated healthy server and clears its pid file", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-service-health-identity-home-"));
  const unrelated = createServer((_, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, service: "unrelated-service" }));
  });
  const url = await listen(unrelated);
  try {
    const status = await runBackendStatus(url);
    assert.equal(status.ok, false);
    const started = await startBackendService({ home, port: Number(new URL(url).port), timeoutMs: 300 });

    assert.equal(started.ok, false);
    assert.match(started.error, /did not become healthy/);
    assert.equal(await pathExists(join(home, "runtime", "backend", "backend.pid.json")), false);
  } finally {
    await new Promise((resolve) => unrelated.close(resolve));
    await rm(home, { recursive: true, force: true });
  }
});

test("Backend service rejects a healthy MemoraX Code Backend for another session home", async () => {
  const expectedHome = await mkdtemp(join(tmpdir(), "memorax-code-service-expected-home-"));
  const otherHome = await mkdtemp(join(tmpdir(), "memorax-code-service-other-home-"));
  const otherBackend = createServer((_, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      ok: true,
      service: "memorax-code-backend",
      state: { sessionHome: otherHome },
    }));
  });
  const url = await listen(otherBackend);
  try {
    const started = await startBackendService({
      home: expectedHome,
      port: Number(new URL(url).port),
      timeoutMs: 300,
    });

    assert.equal(started.ok, false);
    assert.match(started.error, /did not become healthy/);
    assert.equal(await pathExists(join(expectedHome, "runtime", "backend", "backend.pid.json")), false);
  } finally {
    await new Promise((resolve) => otherBackend.close(resolve));
    await rm(expectedHome, { recursive: true, force: true });
    await rm(otherHome, { recursive: true, force: true });
  }
});

test("Backend status bounds response consumption to its timeout budget", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-service-health-timeout-home-"));
  const timers = new Set();
  const slowBackend = createServer((_, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.flushHeaders();
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!response.destroyed) {
        response.end(JSON.stringify({
          ok: true,
          service: "memorax-code-backend",
          state: { sessionHome: home },
        }));
      }
    }, 800);
    timers.add(timer);
    response.on("close", () => {
      clearTimeout(timer);
      timers.delete(timer);
    });
  });
  const url = await listen(slowBackend);
  try {
    const statusStartedAt = Date.now();
    const status = await runBackendStatus(url, undefined, 100);
    const statusElapsedMs = Date.now() - statusStartedAt;

    assert.equal(status.ok, false);
    assert.ok(statusElapsedMs < 500, `status probe exceeded budget: ${statusElapsedMs}ms`);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    slowBackend.closeAllConnections?.();
    await new Promise((resolve) => slowBackend.close(resolve));
    await rm(home, { recursive: true, force: true });
  }
});

test("Backend startup aborts a pending health body and clears its process state", { timeout: 5000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-service-health-body-home-"));
  let alive = true;
  let bodyAborted = false;
  let terminated = false;
  try {
    const started = await startBackendService({ home, timeoutMs: 100 }, {
      spawnProcess: () => {
        const child = new EventEmitter();
        child.pid = 4242;
        child.unref = () => undefined;
        process.nextTick(() => child.emit("spawn"));
        return child;
      },
      isProcessAlive: () => alive,
      terminateProcessTree: () => { terminated = true; alive = false; return true; },
      fetch: async (_url, { signal }) => ({
        ok: true,
        status: 200,
        json: () => new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            bodyAborted = true;
            reject(signal.reason);
          }, { once: true });
        }),
      }),
    });
    assert.equal(bodyAborted, true);
    assert.equal(started.ok, false);
    assert.equal(started.failureReason, "timeout");
    assert.equal(started.httpStatus, 200);
    assert.equal(terminated, true);
    assert.equal(started.processState, "stopped");
    assert.equal(await pathExists(join(home, "runtime", "backend", "backend.pid.json")), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Backend service can use persisted local token", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-service-token-home-"));
  const port = await freePort();
  const token = writeBackendToken({ home });
  assert.equal(readBackendToken({ home })?.token, token.token);
  const rotated = writeBackendToken({ home }, true);
  assert.notEqual(rotated.token, token.token);
  assert.equal(readBackendToken({ home })?.token, rotated.token);
  const previousLoopbackAuth = process.env.MEMORAX_CODE_BACKEND_LOOPBACK_AUTH;
  process.env.MEMORAX_CODE_BACKEND_LOOPBACK_AUTH = "1";

  try {
    const started = await startBackendService({ home, port, timeoutMs: 5000 });
    assert.equal(started.ok, true);
    const status = await runBackendStatus(`http://127.0.0.1:${port}`);
    assert.equal(status.ok, true);
    assert.equal(status.authRequired, true);
    const cliPath = fileURLToPath(new URL("../../../dist/memorax-code.js", import.meta.url));
    const blockedRotation = await runCli(cliPath, ["token", "--rotate", "--home", home]);
    assert.equal(blockedRotation.code, 1);
    assert.match(blockedRotation.stdout, /stop the managed Backend before rotating its token/);
    assert.equal(readBackendToken({ home })?.token, rotated.token);

    const memoryHookUrl = new URL("/memory/turn-start", `http://127.0.0.1:${port}`);
    const memoryHookBody = JSON.stringify({
      version: 1,
      client: "codex",
      sessionId: "authenticated-memory-hook",
      prompt: "Authenticate this memory Hook command.",
      transcriptPath: "/tmp/authenticated-memory-hook.jsonl",
    });
    const rejected = await fetch(memoryHookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: memoryHookBody,
    });
    assert.equal(rejected.status, 401);
    const authorized = await fetch(memoryHookUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.token}`,
        "content-type": "application/json",
      },
      body: memoryHookBody,
    });
    assert.equal(authorized.status, 200);
    const canonicalHeader = await fetch(memoryHookUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-memorax-code-backend-token": rotated.token,
      },
      body: memoryHookBody,
    });
    assert.equal(canonicalHeader.status, 200);
  } finally {
    const stopped = await stopBackendService({ home, port, timeoutMs: 5000 });
    restoreEnv("MEMORAX_CODE_BACKEND_LOOPBACK_AUTH", previousLoopbackAuth);
    assert.equal(stopped.ok, true);
  }
});
