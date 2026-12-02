import assert from "node:assert/strict";
import fs from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBackendState } from "../../dist/app/state.js";
import { codeBuddyAdapterLifecycle, workBuddyAdapterLifecycle } from "../../dist/clients/codebuddy/lifecycle.js";
import { runBackendStatus } from "../../dist/lifecycle/backend/status.js";
import { writeActiveManagedClients } from "../../dist/lifecycle/active-clients.js";
import { collectMemoraxCodeStatus } from "../../dist/lifecycle/orchestrator.js";
import { createBackendServer } from "../../dist/server.js";
import { isProcessAlive } from "../../dist/lifecycle/backend/service.js";
import { freePort, listen } from "../support/helpers.mjs";
import { readSetupCompletionRecord, writeSetupCompletionRecord } from "../../../memorax-code-adapter-common/src/setup-completion.mjs";
import { enableTraeAdapter } from "../../../memorax-code-trae-adapter/src/config.mjs";

import {
  pathExists,
  prepareActiveCodexPlugin,
  prepareClaudePluginCli,
  prepareUnverifiedLifecycleState,
  runCli,
  writeManagedClientsConfig,
} from "./support/backend-service-fixtures.mjs";

test("status uses explicit inline clients before persisted selection and rejects unknown clients", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-inline-selection-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, "config.toml"), "[clients]\nqoder = true\ndsh = false\n");
  const cli = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  const args = ["status", "--json", "--home", home, "--cursor-home", join(home, "cursor"),
    "--qoder-home", join(home, "qoder"), "--backend-url", "http://127.0.0.1:1"];
  for (const [value, expected] of [["cursor", ["cursorAdapter"]], ["none", []]]) {
    const result = await runCli(cli, [...args, `--clients=${value}`]);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(report).filter((key) => key.endsWith("Adapter")), expected);
    assert.deepEqual(Object.keys(report.summary.clients), value === "cursor" ? ["cursor"] : []);
    assert.equal(Object.hasOwn(report.summary, "managedClients"), false);
  }
  const invalid = await runCli(cli, [...args, "--clients=unknown"]);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /invalid --clients value: unknown/);
});

test("status projects only valid active clients and resolves legacy WorkBuddy independently of requested clients", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-summary-ownership-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const activePath = join(home, "runtime", "backend", "managed-clients.json");
  const buddyPath = join(home, "adapters", "workbuddy", "installation.json");
  const cli = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  const status = async () => {
    const result = await runCli(cli, ["status", "--json", "--clients=none", "--home", home, "--backend-url", "http://127.0.0.1:1"], {
      env: { CODEBUDDY_HOME: join(home, "codebuddy-user"), WORKBUDDY_HOME: join(home, "workbuddy-user") },
    });
    assert.equal(result.code, 1);
    return JSON.parse(result.stdout);
  };
  await mkdir(join(home, "runtime", "backend"), { recursive: true });
  await mkdir(join(home, "adapters", "workbuddy"), { recursive: true });
  await writeFile(join(home, "config.toml"), "[clients]\ncursor = true\n");
  await writeFile(activePath, JSON.stringify({ codex: false, claude: false, codebuddy: true }));
  await writeFile(buddyPath, JSON.stringify({
    version: 1, client: "workbuddy", codeBuddyHome: join(home, "workbuddy-user"),
    codeBuddyCommand: "fixture-workbuddy", legacyClientAlias: true,
  }));
  const report = await status();
  assert.equal(report.ok, false);
  assert.deepEqual(report.summary, {
    version: 1, backendReady: false, clients: {},
    managedClients: { codex: false, claude: false, dsh: false, opencode: false, codebuddy: false, workbuddy: true },
  });

  await t.test("ordinary status uses one ownership reading for both the checked and restored clients", async (t) => {
    const codeBuddyDir = join(home, "adapters", "codebuddy");
    await mkdir(codeBuddyDir, { recursive: true });
    await writeFile(join(codeBuddyDir, "installation.json"), JSON.stringify({
      version: 1, client: "codebuddy", codeBuddyHome: join(home, "workbuddy-user"), codeBuddyCommand: "fixture-codebuddy",
    }));
    for (const participant of [codeBuddyAdapterLifecycle, workBuddyAdapterLifecycle]) {
      t.mock.method(participant, "status", async () => ({ ok: true, installed: true, enabled: true, integration: "plugin" }));
    }
    let ownershipReads = 0;
    const read = fs.readFileSync;
    const observer = t.mock.method(fs, "readFileSync", (path, ...args) => {
      if (path === buddyPath) ownershipReads += 1;
      return read(path, ...args);
    });
    syncBuiltinESMExports();
    t.after(() => { observer.mock.restore(); syncBuiltinESMExports(); });

    const ordinary = await collectMemoraxCodeStatus("http://127.0.0.1:1", undefined, { home }, []);
    assert.equal(ownershipReads, 1);
    assert.deepEqual(Object.keys(ordinary.summary.clients), ["workbuddy"]);
    assert.deepEqual(ordinary.summary.managedClients, report.summary.managedClients);

    ownershipReads = 0;
    const overridden = await collectMemoraxCodeStatus("http://127.0.0.1:1", undefined, { home }, [
      "--workbuddy-home", join(home, "other-workbuddy"), "--codebuddy-home", join(home, "other-codebuddy"),
    ]);
    assert.equal(ownershipReads, 2);
    assert.deepEqual(Object.keys(overridden.summary.clients), ["codebuddy"]);
    assert.deepEqual(overridden.summary.managedClients, report.summary.managedClients);
  });

  await writeFile(buddyPath, "{invalid\n");
  assert.equal(Object.hasOwn((await status()).summary, "managedClients"), false);
  await writeFile(activePath, JSON.stringify({ codex: false, claude: false, cursor: "invalid" }));
  assert.equal(Object.hasOwn((await status()).summary, "managedClients"), false);
});

test("memorax-code status reports needs attention when Codex adapter is not enabled", async () => {
  const sessionHome = await mkdtemp(join(tmpdir(), "memorax-code-status-adapter-home-"));
  const codexHome = await mkdtemp(join(tmpdir(), "memorax-code-status-adapter-codex-"));
  await writeFile(join(codexHome, "config.toml"), [
    'model_provider = "custom"',
    'model = "gpt-5.5"',
    "",
    "[model_providers.custom]",
    'name = "Custom"',
    'base_url = "http://127.0.0.1:9999/openai"',
    'wire_api = "responses"',
    "",
  ].join("\n"));
  const server = createBackendServer(createBackendState("127.0.0.1", {
    sessionHome,
  }));
  const backendUrl = await listen(server);
  try {
    const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
    const result = await runCli(cliPath, ["status", "--backend-url", backendUrl, "--home", sessionHome, "--codex-home", codexHome, "--clients", "codex"]);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /^\[MemoraX Code Backend\]: MemoraX Code Backend status: .*Unavailable/m);
    assert.match(result.stdout, /^\[MemoraX Code Backend\]: Backend status: .*Enabled/m);
    assert.match(result.stdout, /^\[MemoraX Code Backend\]: Codex adapter: not enabled/m);
    assert.match(result.stdout, /Run `memorax-code start`, restart or refresh Codex/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Backend status exposes minimal state and the CLI prints a concise summary", async () => {
  const sessionHome = await mkdtemp(join(tmpdir(), "memorax-code-status-human-home-"));
  await writeFile(join(sessionHome, "index.json"), JSON.stringify({
    schema_version: "session-index.v1",
    sessions: [{ id: "unrelated_session" }],
    branches: [{ id: "unrelated_branch" }],
  }, null, 2));
  const server = createBackendServer(createBackendState("127.0.0.1", {
    sessionHome,
  }));
  const backendUrl = await listen(server);
  try {
    const status = await runBackendStatus(backendUrl);
    assert.equal(status.ok, true);
    assert.equal(status.service, "memorax-code-backend");
    assert.equal(status.state?.sessionHome, sessionHome);
    assert.deepEqual(Object.keys(status.state ?? {}).sort(), ["sessionHome"]);

    const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
    const checked = await runCli(cliPath, ["status", "--json", "--backend-url", backendUrl, "--home", sessionHome,
      "--clients=cursor", "--cursor-home", join(sessionHome, "cursor")]);
    const report = JSON.parse(checked.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.backend.ok, true);
    assert.equal(report.summary.backendReady, true);
    assert.equal(report.summary.clients.cursor.ready, false);
    assert.equal(report.summary.clients.cursor.accepted, false);
    assert.ok(report.cursorAdapter);
    const result = await runCli(cliPath, [
      "status",
      "--backend-url", backendUrl,
      "--home", sessionHome,
      "--clients", "none",
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^\[MemoraX Code Backend\]: MemoraX Code Backend status: .*Enabled/m);
    assert.match(result.stdout, /^\[MemoraX Code Backend\]: Backend status: .*Enabled/m);
    assert.doesNotMatch(result.stdout, /^\[MemoraX Code Backend\]: Provider:/m);
    assert.match(result.stdout, /sessions with the stable plugin shell use the active Hook runtime on their next user prompt/i);
    assert.match(result.stdout, /Restart or refresh a client only if its plugin shell was installed, changed, or newly enabled/);
    assert.doesNotMatch(result.stdout, /^\{/m);
    assert.doesNotMatch(result.stdout, /Runtime index:/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("status reports Jev configuration separately from readiness and never exposes its key", { timeout: 15_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-status-jev-"));
  const configPath = join(home, "config.toml");
  const server = createBackendServer(createBackendState("127.0.0.1", { sessionHome: home }));
  const backendUrl = await listen(server);
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  const args = ["status", "--home", home, "--backend-url", backendUrl, "--clients", "none"];
  for (const entry of [
    { config: '[jev]\nenabled = false\napi_key = "fixture-private-jev-key"\n', state: "disabled", enabled: false },
    { config: '[jev]\nenabled = true\n', state: "missing_key", enabled: true },
    { config: '[jev]\nenabled = true\napi_key = "fixture-private-jev-key"\n', state: "configured", enabled: true },
  ]) {
    await writeFile(configPath, entry.config);
    const result = await runCli(cliPath, [...args, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, true);
    assert.deepEqual(report.jev, { enabled: entry.enabled, state: entry.state });
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-private-jev-key|apiKey|api_key/);
    assert.equal(await readFile(configPath, "utf8"), entry.config);
  }
  const human = await runCli(cliPath, args);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /Jev configuration: configured \(API key not validated\)/);
  assert.doesNotMatch(human.stdout + human.stderr, /fixture-private-jev-key/);
});

test("memorax-code lifecycle rejects an invalid connection authority without blocking stop", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-stop-invalid-connection-home-"));
  const authorityDir = join(home, "runtime", "backend");
  const activeClientsPath = join(authorityDir, "managed-clients.json");
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  try {
    await mkdir(authorityDir, { recursive: true });
    await writeFile(join(authorityDir, "backend-connection.json"), "{not-json\n");

    const status = await runCli(cliPath, [
      "status",
      "--json",
      "--home", home,
      "--clients", "none",
    ]);
    assert.equal(status.code, 1);
    assert.equal(status.stderr, "");
    const statusReport = JSON.parse(status.stdout);
    assert.equal(statusReport.ok, false);
    assert.deepEqual(statusReport.summary, { version: 1, backendReady: false, clients: {} });
    assert.equal(statusReport.action, "status");
    assert.equal(statusReport.backend.errorCode, "BACKEND_CONNECTION_AUTHORITY_INVALID");
    assert.match(statusReport.backend.error, /Backend connection authority is invalid/);

    const start = await runCli(cliPath, [
      "start",
      "--json",
      "--home", home,
      "--clients", "none",
    ]);
    assert.equal(start.code, 1, start.stderr);
    const startReport = JSON.parse(start.stdout);
    assert.equal(startReport.ok, false);
    assert.match(startReport.backend.error, /Backend connection authority is invalid/);
    assert.equal(startReport.backend.errorCode, "BACKEND_CONNECTION_AUTHORITY_INVALID");
    assert.equal(await pathExists(activeClientsPath), false);

    const humanStart = await runCli(cliPath, [
      "start",
      "--home", home,
      "--clients", "none",
    ]);
    assert.equal(humanStart.code, 1);
    assert.match(humanStart.stdout, /code=BACKEND_CONNECTION_AUTHORITY_INVALID/);

    const stop = await runCli(cliPath, [
      "stop",
      "--json",
      "--home", home,
      "--clients", "none",
    ]);

    assert.equal(stop.code, 0, stop.stderr);
    const report = JSON.parse(stop.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.action, "stop");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("memorax-code lifecycle reports invalid service state before lifecycle mutation", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-invalid-service-state-home-"));
  const runtimeDir = join(home, "runtime", "backend");
  const pidPath = join(runtimeDir, "backend.pid.json");
  const activeClientsPath = join(runtimeDir, "managed-clients.json");
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  try {
    await mkdir(runtimeDir, { recursive: true });
    await writeFile(pidPath, "{not-json\n");

    for (const command of ["status", "start", "stop", "restart"]) {
      const result = await runCli(cliPath, [
        command,
        "--json",
        "--home", home,
        "--clients", "none",
      ]);
      assert.equal(result.code, 1, `${command}: ${result.stdout}\n${result.stderr}`);
      assert.equal(result.stderr, "");
      const report = JSON.parse(result.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.action, command);
      if (command === "status") assert.deepEqual(report.summary, { version: 1, backendReady: false, clients: {} });
      assert.equal(report.backend.errorCode, "BACKEND_SERVICE_STATE_INVALID");
      assert.match(report.backend.error, /Backend service state is invalid/);
      assert.equal(await readFile(pidPath, "utf8"), "{not-json\n");
      assert.equal(await pathExists(activeClientsPath), false);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Backend stop refusal leaves lifecycle adapters and active clients unchanged", {
  timeout: 90_000,
}, async (t) => {
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  const cases = [
    {
      name: "unqualified full stop",
      command: "stop",
      activeClients: { codex: true, claude: true },
      clientSelection: undefined,
    },
    {
      name: "start with a deselected client",
      command: "start",
      activeClients: { codex: true, claude: true },
      clientSelection: "codex",
    },
    {
      name: "restart with a partial client selection",
      command: "restart",
      activeClients: { codex: true, claude: true },
      clientSelection: "codex",
    },
    {
      name: "partial stop that exhausts the active client set",
      command: "stop",
      activeClients: { codex: true, claude: false },
      clientSelection: "codex",
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, { timeout: 20_000 }, async () => {
      const fixture = await prepareUnverifiedLifecycleState(entry.activeClients);
      const {
        home,
        codexHome,
        claudeHome,
        unrelated,
        port,
        paths,
        contents,
      } = fixture;
      try {
        const result = await runCli(cliPath, [
          entry.command,
          "--json",
          "--home", home,
          "--host", "127.0.0.1",
          "--port", String(port),
          "--codex-home", codexHome,
          "--claude-home", claudeHome,
          ...(entry.clientSelection ? ["--clients", entry.clientSelection] : []),
        ]);

        assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
        assert.equal(result.stderr, "");
        const report = JSON.parse(result.stdout);
        assert.equal(report.ok, false);
        assert.equal(report.action, entry.command);
        assert.match(
          report.backend.error,
          process.platform === "win32"
            ? /refusing to force-stop process/
            : /refusing to stop unverified process/,
        );
        assert.equal(Object.hasOwn(report, "codexAdapter"), false);
        assert.equal(Object.hasOwn(report, "claudeAdapter"), false);
        assert.equal(await readFile(paths.codexStatePath, "utf8"), contents.codexState);
        assert.equal(await readFile(paths.claudeStatePath, "utf8"), contents.claudeState);
        assert.equal(await readFile(paths.activeClientsPath, "utf8"), contents.activeState);
        assert.equal(await readFile(paths.pidPath, "utf8"), contents.pidState);
      } finally {
        await new Promise((resolve) => unrelated.close(resolve));
        await rm(home, { recursive: true, force: true });
        await rm(codexHome, { recursive: true, force: true });
        await rm(claudeHome, { recursive: true, force: true });
      }
    });
  }
});

test("memorax-code token reports invalid token state without a stack trace", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-invalid-token-state-home-"));
  const runtimeDir = join(home, "runtime", "backend");
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  try {
    await mkdir(runtimeDir, { recursive: true });
    await writeFile(join(runtimeDir, "backend-token.json"), "{not-json\n");
    const result = await runCli(cliPath, ["token", "--show", "--home", home]);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "");
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.action, "token");
    assert.equal(report.errorCode, "BACKEND_TOKEN_RECORD_INVALID");
    assert.match(report.error, /Backend token record is invalid/);

    const repaired = await runCli(cliPath, ["token", "--rotate", "--home", home]);
    assert.equal(repaired.code, 0, repaired.stderr);
    const repairedRecord = JSON.parse(
      await readFile(join(runtimeDir, "backend-token.json"), "utf8"),
    );
    assert.equal(repairedRecord.version, 1);
    assert.equal(typeof repairedRecord.token, "string");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("memorax-code start rejects an unpersistable explicit token before stopping the current Backend", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-explicit-token-preflight-home-"));
  const port = await freePort();
  const runtimeDir = join(home, "runtime", "backend");
  const pidPath = join(runtimeDir, "backend.pid.json");
  const tokenPath = join(runtimeDir, "backend-token.json");
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  try {
    const started = await runCli(cliPath, [
      "start",
      "--json",
      "--home", home,
      "--port", String(port),
      "--clients", "none",
    ], { env: { MEMORAX_CODE_BACKEND_TOKEN: "", MEMORAX_CODE_BACKEND_LOOPBACK_AUTH: "0" } });
    assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);
    const stateBefore = JSON.parse(await readFile(pidPath, "utf8"));
    assert.equal(isProcessAlive(stateBefore.pid), true);
    await writeFile(tokenPath, "{not-json\n", { mode: 0o600 });

    for (const [name, extraArgs, env] of [
      ["environment token", [], { MEMORAX_CODE_BACKEND_TOKEN: "explicit-token" }],
      ["command-line token", ["--backend-token", "explicit-token"], { MEMORAX_CODE_BACKEND_TOKEN: "" }],
    ]) {
      await t.test(name, async () => {
        const attempted = await runCli(cliPath, [
          "start",
          "--json",
          "--home", home,
          "--port", String(port),
          "--clients", "none",
          ...extraArgs,
        ], { env });
        assert.equal(attempted.code, 1, attempted.stderr);
        const report = JSON.parse(attempted.stdout);
        assert.equal(report.backend.errorCode, "BACKEND_TOKEN_RECORD_INVALID");
        assert.equal(report.backend.stage, "resolve_token");
        assert.equal(report.backend.recordReason, "malformed_json");
        assert.equal(report.failure.stage, "resolve_token");
        assert.equal(report.failure.error, "Backend authentication configuration could not be used.");
        assert.match(report.failure.userAction, /token/);
        assert.deepEqual(JSON.parse(await readFile(pidPath, "utf8")), stateBefore);
        assert.equal(isProcessAlive(stateBefore.pid), true);
      });
    }
  } finally {
    await runCli(cliPath, ["stop", "--json", "--home", home, "--clients", "none"]);
    await rm(home, { recursive: true, force: true });
  }
});

test("memorax-code restart validates connection authority before stopping a healthy Backend", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-restart-invalid-connection-home-"));
  const port = await freePort();
  const runtimeDir = join(home, "runtime", "backend");
  const pidPath = join(runtimeDir, "backend.pid.json");
  const authorityPath = join(runtimeDir, "backend-connection.json");
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  try {
    const started = await runCli(cliPath, [
      "start",
      "--json",
      "--home", home,
      "--port", String(port),
      "--clients", "none",
    ]);
    assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);
    const stateBefore = JSON.parse(await readFile(pidPath, "utf8"));
    assert.equal(isProcessAlive(stateBefore.pid), true);

    await writeFile(authorityPath, "{not-json\n");
    const restarted = await runCli(cliPath, [
      "restart",
      "--json",
      "--home", home,
      "--clients", "none",
    ]);

    assert.equal(restarted.code, 1, restarted.stderr);
    const report = JSON.parse(restarted.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.action, "restart");
    assert.equal(report.backend.errorCode, "BACKEND_CONNECTION_AUTHORITY_INVALID");
    assert.equal(report.backend.stage, "resolve_connection");
    assert.equal(report.backend.recordReason, "malformed_json");
    assert.deepEqual(JSON.parse(await readFile(pidPath, "utf8")), stateBefore);
    assert.equal(isProcessAlive(stateBefore.pid), true);
  } finally {
    await runCli(cliPath, ["stop", "--json", "--home", home, "--clients", "none"]);
    await rm(home, { recursive: true, force: true });
  }
});

test("persisted clients none keeps lifecycle commands adapter-free", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-clients-none-home-"));
  const codexHome = await mkdtemp(join(tmpdir(), "memorax-code-clients-none-codex-"));
  const claudeHome = await mkdtemp(join(tmpdir(), "memorax-code-clients-none-claude-"));
  const port = await freePort();
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  const claudeCli = await prepareClaudePluginCli(home);
  const originalCodexConfig = "codex sentinel\n";
  const originalClaudeSettings = "{\"sentinel\":true}\n";
  await writeFile(join(home, "config.toml"), [
    "[clients]",
    "codex = false",
    "claude = false",
    "dsh = false",
    "",
    "[model]",
    'base_url = "http://127.0.0.1:9999"',
    'api_key = "local-test-key"',
    "",
  ].join("\n"));
  await writeFile(join(codexHome, "config.toml"), originalCodexConfig);
  await writeFile(join(claudeHome, "settings.json"), originalClaudeSettings);
  const env = {
    CLAUDE_CONFIG_DIR: claudeHome,
    FAKE_CLAUDE_PLUGIN_CALLS: claudeCli.callsPath,
    MEMORAX_CODE_CLAUDE_COMMAND: claudeCli.claudeCommand,
  };
  const commonArgs = ["--home", home, "--port", String(port), "--codex-home", codexHome, "--claude-home", claudeHome];
  try {
    for (const action of ["start", "status", "stop", "uninstall"]) {
      const result = await runCli(cliPath, [
        action,
        "--json",
        ...commonArgs,
        ...(action === "uninstall" ? ["--no-npm-uninstall"] : []),
      ], { env });
      assert.equal(result.code, 0, `${action}: ${result.stdout}\n${result.stderr}`);
      const report = JSON.parse(result.stdout);
      assert.equal(Object.hasOwn(report, "codexAdapter"), false);
      assert.equal(Object.hasOwn(report, "claudeAdapter"), false);
      assert.equal(Object.hasOwn(report, "dshAdapter"), false);
      assert.equal(Object.hasOwn(report, "codexPlugin"), false);
      assert.equal(await pathExists(claudeCli.callsPath), false, `${action} must not invoke Claude CLI`);
      assert.equal(await readFile(join(codexHome, "config.toml"), "utf8"), originalCodexConfig);
      assert.equal(await readFile(join(claudeHome, "settings.json"), "utf8"), originalClaudeSettings);
    }
  } finally {
    await runCli(cliPath, ["stop", "--json", ...commonArgs, "--clients", "none"], { env });
    await rm(home, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
    await rm(claudeHome, { recursive: true, force: true });
  }
});

test("unqualified Backend recovery preserves both configured client integrations", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-clients-shared-recovery-home-"));
  const codexHome = await mkdtemp(join(tmpdir(), "memorax-code-clients-shared-recovery-codex-"));
  const claudeHome = await mkdtemp(join(tmpdir(), "memorax-code-clients-shared-recovery-claude-"));
  const port = await freePort();
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  const claudeCli = await prepareClaudePluginCli(home);
  await writeManagedClientsConfig(home, { codex: true, claude: true });
  await writeFile(join(codexHome, "config.toml"), 'model_provider = "openai"\n');
  await writeFile(join(claudeHome, "settings.json"), "{}\n");
  await prepareActiveCodexPlugin(codexHome);
  const env = {
    CLAUDE_CONFIG_DIR: claudeHome,
    FAKE_CLAUDE_PLUGIN_CALLS: claudeCli.callsPath,
    MEMORAX_CODE_CLAUDE_COMMAND: claudeCli.claudeCommand,
  };
  const commonArgs = [
    "--home", home,
    "--port", String(port),
    "--codex-home", codexHome,
    "--claude-home", claudeHome,
  ];
  const activeClientsPath = join(home, "runtime", "backend", "managed-clients.json");
  try {
    const started = await runCli(cliPath, ["start", "--json", ...commonArgs], { env });
    assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);
    const startReport = JSON.parse(started.stdout);
    assert.equal(startReport.codexAdapter.enabled, true);
    assert.equal(startReport.claudeAdapter.enabled, true);
    assert.deepEqual(JSON.parse(await readFile(activeClientsPath, "utf8")), {
      codex: true,
      claude: true,
      dsh: false,
      opencode: false,
    });

    const backendOnlyStop = await runCli(cliPath, [
      "stop", "--json", ...commonArgs, "--clients", "none",
    ], { env });
    assert.equal(backendOnlyStop.code, 0, `${backendOnlyStop.stdout}\n${backendOnlyStop.stderr}`);
    assert.equal(await pathExists(join(home, "runtime", "backend", "backend.pid.json")), false);
    assert.deepEqual(JSON.parse(await readFile(activeClientsPath, "utf8")), {
      codex: true,
      claude: true,
      dsh: false,
      opencode: false,
    });

    const recovered = await runCli(cliPath, ["start", "--json", ...commonArgs], { env });
    assert.equal(recovered.code, 0, `${recovered.stdout}\n${recovered.stderr}`);
    const recoveryReport = JSON.parse(recovered.stdout);
    assert.equal(recoveryReport.codexAdapter.enabled, true);
    assert.equal(recoveryReport.claudeAdapter.enabled, true);
    assert.deepEqual(JSON.parse(await readFile(activeClientsPath, "utf8")), {
      codex: true,
      claude: true,
      dsh: false,
      opencode: false,
    });
  } finally {
    await runCli(cliPath, ["stop", "--json", ...commonArgs, "--clients", "codex,claude"], { env });
    await rm(home, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
    await rm(claudeHome, { recursive: true, force: true });
  }
});

test("client Hook recovery preserves managed integrations and respects explicit stops", { timeout: 60_000 }, async (t) => {
  for (const client of ["codebuddy", "trae"]) {
    await t.test(client, { timeout: 30_000 }, async () => {
      const root = await mkdtemp(join(tmpdir(), `memorax-code-${client}-shared-recovery-`));
      const home = join(root, "memorax-code-home");
      const clientHome = join(root, `${client}-home`);
      const claudeHome = join(root, "claude-home");
      const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
      const port = await freePort();
      await mkdir(clientHome, { recursive: true });
      await mkdir(claudeHome, { recursive: true });
      const claudeCli = await prepareClaudePluginCli(home);
      await writeFile(join(claudeHome, "settings.json"), "{}\n");
      const configPath = join(home, "config.toml");
      const config = [
        "[clients]", "codex = false", "claude = false", "dsh = false", "opencode = false",
        `${client} = true`, "",
      ].join("\n");
      await writeFile(configPath, config);
      const env = {
        MEMORAX_CODE_HOME: home,
        MEMORAX_CODE_BACKEND_URL: `http://127.0.0.1:${port}`,
        MEMORAX_CODE_COMMAND: cliPath,
        CODEBUDDY_HOME: clientHome,
        TRAE_HOME: clientHome,
        TRAE_CN_HOME: clientHome,
        CLAUDE_CONFIG_DIR: claudeHome,
        FAKE_CLAUDE_PLUGIN_CALLS: claudeCli.callsPath,
        MEMORAX_CODE_CLAUDE_COMMAND: claudeCli.claudeCommand,
      };
      const commonArgs = [
        "--home", home, "--port", String(port),
        `--${client}-home`, clientHome, "--claude-home", claudeHome,
      ];
      const activeClientsPath = join(home, "runtime", "backend", "managed-clients.json");
      try {
        const started = await runCli(cliPath, [
          "start", "--json", ...commonArgs, "--clients", `${client},claude`,
        ], { env });
        assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);
        const startReport = JSON.parse(started.stdout);
        assert.equal(startReport.claudeAdapter.enabled, true);
        const adapter = startReport[`${client}Adapter`];
        assert.equal(adapter.enabled, true);
        const hookPath = client === "codebuddy"
          ? join(adapter.marketplacePath, "hooks", "runtime-hook.mjs")
          : join(adapter.installPath, "runtime-hook.mjs");
        for (const phase of ["active", "stopped", "configured"]) {
          if (phase === "stopped") {
            await writeFile(configPath, config.replace("claude = false", "claude = true"));
            const stopped = await runCli(cliPath, [
              "stop", "--json", ...commonArgs, "--clients", "claude",
            ], { env });
            assert.equal(stopped.code, 0, `${stopped.stdout}\n${stopped.stderr}`);
          }
          const backendOnlyStop = await runCli(cliPath, [
            "stop", "--json", ...commonArgs, "--clients", "none",
          ], { env });
          assert.equal(backendOnlyStop.code, 0, `${backendOnlyStop.stdout}\n${backendOnlyStop.stderr}`);
          if (phase === "configured") await rm(activeClientsPath);
          const recovered = await runCli(hookPath, [], {
            env,
            input: JSON.stringify({
              hook_event_name: "SessionStart", session_id: `${client}-${phase}`,
              transcript_path: join(root, "session.jsonl"), source: "startup", cwd: root,
            }),
          });
          assert.equal(recovered.code, 0, `${recovered.stdout}\n${recovered.stderr}`);
          const status = await runCli(cliPath, [
            "status", "--json", ...commonArgs, "--clients", `${client},claude`,
          ], { env });
          const report = JSON.parse(status.stdout);
          assert.equal(report.backend.ok, true, `${phase}: ${status.stdout}\n${status.stderr}`);
          assert.equal(report[`${client}Adapter`].enabled, true, phase);
          assert.equal(report.claudeAdapter.enabled, phase !== "stopped", phase);
          assert.deepEqual(JSON.parse(await readFile(activeClientsPath, "utf8")), {
            codex: false, claude: phase !== "stopped", dsh: false, opencode: false, [client]: true,
            ...(client === "codebuddy" ? { workbuddy: false } : {}),
          }, phase);
        }
      } finally {
        await runCli(cliPath, [
          "stop", "--json", ...commonArgs, "--clients", `${client},claude`,
        ], { env });
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("partial client stop preserves Backend until an explicit Backend-only stop", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-clients-partial-home-"));
  const codexHome = await mkdtemp(join(tmpdir(), "memorax-code-clients-partial-codex-"));
  const port = await freePort();
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  await writeManagedClientsConfig(home, { codex: true, claude: true });
  await writeFile(join(codexHome, "config.toml"), [
    'model_provider = "custom"',
    'model = "gpt-5.5"',
    "",
    "[model_providers.custom]",
    'name = "Custom"',
    'base_url = "http://127.0.0.1:9999/openai"',
    'wire_api = "responses"',
    "",
  ].join("\n"));
  await prepareActiveCodexPlugin(codexHome);
  const commonArgs = ["--home", home, "--port", String(port), "--codex-home", codexHome];
  try {
    const started = await runCli(cliPath, ["start", "--json", ...commonArgs, "--clients", "codex"]);
    assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);
    await mkdir(join(home, "runtime", "backend"), { recursive: true });
    await writeFile(join(home, "runtime", "backend", "managed-clients.json"), '{"codex":true,"claude":true}\n');

    const stopped = await runCli(cliPath, ["stop", "--json", ...commonArgs, "--clients", "codex"]);
    assert.equal(stopped.code, 0, `${stopped.stdout}\n${stopped.stderr}`);
    const report = JSON.parse(stopped.stdout);
    assert.equal(report.backend.skipped, true);
    assert.equal(report.backend.reason, "active_clients_remaining");
    assert.ok(report.codexAdapter);
    assert.equal(Object.hasOwn(report, "claudeAdapter"), false);

    const status = await runCli(cliPath, ["status", "--json", ...commonArgs, "--clients", "none"]);
    assert.equal(status.code, 0, `${status.stdout}\n${status.stderr}`);
    assert.equal(JSON.parse(status.stdout).backend.ok, true);
    assert.deepEqual(JSON.parse(await readFile(join(home, "runtime", "backend", "managed-clients.json"), "utf8")), {
      codex: false,
      claude: true,
      dsh: false,
      opencode: false,
    });

    const backendOnlyStopped = await runCli(cliPath, ["stop", "--json", ...commonArgs, "--clients", "none"]);
    assert.equal(backendOnlyStopped.code, 0, `${backendOnlyStopped.stdout}\n${backendOnlyStopped.stderr}`);
    const backendOnlyReport = JSON.parse(backendOnlyStopped.stdout);
    assert.equal(backendOnlyReport.backend.skipped, undefined);
    assert.equal(await pathExists(join(home, "runtime", "backend", "backend.pid.json")), false);
    assert.deepEqual(JSON.parse(await readFile(join(home, "runtime", "backend", "managed-clients.json"), "utf8")), {
      codex: false,
      claude: true,
      dsh: false,
      opencode: false,
    });
  } finally {
    await runCli(cliPath, ["stop", "--json", ...commonArgs, "--clients", "none"]);
    await rm(home, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
  }
});

test("partial stop without an active marker does not invent remaining clients", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-clients-no-active-home-"));
  const codexHome = await mkdtemp(join(tmpdir(), "memorax-code-clients-no-active-codex-"));
  const port = await freePort();
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  await writeManagedClientsConfig(home, { codex: true, claude: true });
  try {
    const stopped = await runCli(cliPath, [
      "stop", "--json",
      "--home", home,
      "--port", String(port),
      "--codex-home", codexHome,
      "--clients", "codex",
    ]);
    assert.equal(stopped.code, 0, `${stopped.stdout}\n${stopped.stderr}`);
    const report = JSON.parse(stopped.stdout);
    assert.notEqual(report.backend.reason, "active_clients_remaining");
    assert.equal(await pathExists(join(home, "runtime", "backend", "managed-clients.json")), false);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
  }
});

test("memorax-code lifecycle rejects invalid config before mutating clients or Backend", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-invalid-lifecycle-config-home-"));
  const codexHome = await mkdtemp(join(tmpdir(), "memorax-code-invalid-lifecycle-config-codex-"));
  const claudeHome = await mkdtemp(join(tmpdir(), "memorax-code-invalid-lifecycle-config-claude-"));
  const port = await freePort();
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  const pluginCli = await prepareClaudePluginCli(home);
  const originalCodexConfig = [
    'model_provider = "custom"',
    "",
    "[model_providers.custom]",
    'name = "Custom"',
    'base_url = "http://127.0.0.1:9999/openai"',
    'wire_api = "responses"',
    "",
  ].join("\n");
  const originalClaudeSettings = "{\"sentinel\":true}\n";
  await writeFile(join(home, "config.toml"), [
    "[clients]",
    "codex = false",
    "claude = false",
    "",
    "broken = [",
    "",
  ].join("\n"));
  await writeFile(join(codexHome, "config.toml"), originalCodexConfig);
  await writeFile(join(claudeHome, "settings.json"), originalClaudeSettings);
  await prepareActiveCodexPlugin(codexHome);
  const env = {
    CLAUDE_CONFIG_DIR: claudeHome,
    FAKE_CLAUDE_PLUGIN_CALLS: pluginCli.callsPath,
    MEMORAX_CODE_CLAUDE_COMMAND: pluginCli.claudeCommand,
  };
  const commonArgs = [
    "--home", home,
    "--port", String(port),
    "--codex-home", codexHome,
    "--claude-home", claudeHome,
  ];
  try {
    const started = await runCli(cliPath, ["start", "--json", ...commonArgs], { env });
    assert.equal(started.code, 1, `${started.stdout}\n${started.stderr}`);
    assert.match(started.stderr, /failed to parse MemoraX Code lifecycle config/);
    assert.equal(await pathExists(join(home, "runtime", "backend", "managed-clients.json")), false);
    assert.equal(await pathExists(join(home, "runtime", "backend", "backend.pid.json")), false);
    assert.equal(await readFile(join(codexHome, "config.toml"), "utf8"), originalCodexConfig);
    assert.equal(await readFile(join(claudeHome, "settings.json"), "utf8"), originalClaudeSettings);
    assert.equal(await pathExists(pluginCli.callsPath), false);

    const activeClientsPath = join(home, "runtime", "backend", "managed-clients.json");
    const activeClients = { codex: false, claude: true, dsh: false, opencode: false };
    await mkdir(join(home, "runtime", "backend"), { recursive: true });
    await writeFile(activeClientsPath, `${JSON.stringify(activeClients)}\n`);
    for (const recovery of [
      { args: [], env: { ...env, MEMORAX_CODE_PACKAGE_REPLACEMENT: "1" } },
      { args: ["--preserve-clients"], env },
    ]) {
      const result = await runCli(cliPath, ["start", "--json", ...commonArgs, ...recovery.args], {
        env: recovery.env,
      });
      assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /failed to parse MemoraX Code lifecycle config/);
      assert.deepEqual(JSON.parse(await readFile(activeClientsPath, "utf8")), activeClients);
      assert.equal(await pathExists(join(home, "runtime", "backend", "backend.pid.json")), false);
    }
  } finally {
    await runCli(cliPath, ["stop", "--json", ...commonArgs, "--clients", "none"], { env });
    await rm(home, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
    await rm(claudeHome, { recursive: true, force: true });
  }
});

test("explicit clients none stops the managed Backend without parsing lifecycle config", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-backend-only-stop-home-"));
  const port = await freePort();
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  const commonArgs = ["--home", home, "--port", String(port), "--clients", "none"];
  const invalidConfig = "[clients]\ncodex = [\n";
  try {
    const started = await runCli(cliPath, ["start", "--json", ...commonArgs]);
    assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);
    assert.equal(await pathExists(join(home, "runtime", "backend", "backend.pid.json")), true);

    await writeFile(join(home, "config.toml"), invalidConfig);
    const stopped = await runCli(cliPath, ["stop", "--json", ...commonArgs]);
    assert.equal(stopped.code, 0, `${stopped.stdout}\n${stopped.stderr}`);
    assert.equal(await pathExists(join(home, "runtime", "backend", "backend.pid.json")), false);
    assert.equal(await readFile(join(home, "config.toml"), "utf8"), invalidConfig);
  } finally {
    await runCli(cliPath, ["stop", "--json", ...commonArgs]);
    await rm(home, { recursive: true, force: true });
  }
});

test("failed Backend start preserves selected clients and direct Claude settings for unqualified cleanup", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-clients-failed-start-home-"));
  const claudeHome = await mkdtemp(join(tmpdir(), "memorax-code-clients-failed-start-claude-"));
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  const pluginCli = await prepareClaudePluginCli(home);
  const originalSettings = `${JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
      ANTHROPIC_API_KEY: "deepseek-secret",
    },
  }, null, 2)}\n`;
  await writeManagedClientsConfig(home, { codex: true, claude: false });
  await writeFile(join(claudeHome, "settings.json"), originalSettings);
  const env = {
    CLAUDE_CONFIG_DIR: claudeHome,
    FAKE_CLAUDE_PLUGIN_CALLS: pluginCli.callsPath,
    MEMORAX_CODE_CLAUDE_COMMAND: pluginCli.claudeCommand,
  };
  const commonArgs = ["--home", home, "--host", "192.0.2.1", "--claude-home", claudeHome];
  try {
    const started = await runCli(cliPath, ["start", "--json", ...commonArgs, "--clients", "claude"], { env });
    assert.equal(started.code, 1, `${started.stdout}\n${started.stderr}`);
    assert.deepEqual(JSON.parse(await readFile(join(home, "runtime", "backend", "managed-clients.json"), "utf8")), {
      codex: false,
      claude: true,
      dsh: false,
      opencode: false,
    });
    assert.equal(await readFile(join(claudeHome, "settings.json"), "utf8"), originalSettings);

    const stopped = await runCli(cliPath, ["stop", "--json", ...commonArgs], { env });
    assert.equal(stopped.code, 0, `${stopped.stdout}\n${stopped.stderr}`);
    assert.ok(JSON.parse(stopped.stdout).claudeAdapter);
    const restoredSettings = JSON.parse(await readFile(join(claudeHome, "settings.json"), "utf8"));
    assert.equal(restoredSettings.env.ANTHROPIC_BASE_URL, "https://api.deepseek.com/anthropic");
    assert.equal(restoredSettings.env.ANTHROPIC_API_KEY, "deepseek-secret");
    assert.equal(await pathExists(join(home, "runtime", "backend", "managed-clients.json")), false);
  } finally {
    await runCli(cliPath, ["stop", "--json", ...commonArgs, "--clients", "claude"], { env });
    await rm(home, { recursive: true, force: true });
    await rm(claudeHome, { recursive: true, force: true });
  }
});

test("memorax-code lifecycle CLI prints prefixed user guidance", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-lifecycle-guidance-home-"));
  const port = await freePort();
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  try {
    const started = await runCli(cliPath, [
      "start",
      "--home", home,
      "--port", String(port),
      "--clients", "none",
    ]);
    assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);
    assert.match(started.stdout, /^\[MemoraX Code Backend\]: Start: .*ok/m);
    assert.match(started.stdout, /^\[MemoraX Code Backend\]: Backend: .*ok.*127\.0\.0\.1/m);
    assert.match(started.stdout, /^\[MemoraX Code Backend\]: .*Backend is running/m);
    assert.match(started.stdout, /^\[MemoraX Code Backend\]: Adapters were not changed for this command\./m);

    const stopped = await runCli(cliPath, [
      "stop",
      "--home", home,
      "--port", String(port),
      "--clients", "none",
    ]);
    assert.equal(stopped.code, 0, `${stopped.stdout}\n${stopped.stderr}`);
    assert.match(stopped.stdout, /^\[MemoraX Code Backend\]: Stop: .*ok/m);
    assert.match(stopped.stdout, /^\[MemoraX Code Backend\]: Backend: .*stopped/m);
    assert.match(stopped.stdout, /^\[MemoraX Code Backend\]: .*Backend is stopped\./m);

    const uninstalled = await runCli(cliPath, [
      "uninstall",
      "--home", home,
      "--port", String(port),
      "--clients", "none",
      "--no-npm-uninstall",
    ]);
    assert.equal(uninstalled.code, 0, `${uninstalled.stdout}\n${uninstalled.stderr}`);
    assert.match(uninstalled.stdout, /^\[MemoraX Code Backend\]: Uninstall: .*ok/m);
    assert.match(uninstalled.stdout, /^\[MemoraX Code Backend\]: Backend: .*stopped/m);
    assert.match(uninstalled.stdout, /^\[MemoraX Code Backend\]: npm package: skipped partial_client_uninstall/m);
    assert.doesNotMatch(uninstalled.stdout, /MemoraX Code has been uninstalled/);
    assert.doesNotMatch(uninstalled.stdout, /Restart or refresh (?:Codex|Claude Code)/);
  } finally {
    await runCli(cliPath, ["stop", "--json", "--home", home, "--port", String(port), "--clients", "none"]);
    await rm(home, { recursive: true, force: true });
  }
});

test("memorax-code uninstall guidance names only the selected Claude client", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-uninstall-guidance-home-"));
  const codexHome = await mkdtemp(join(tmpdir(), "memorax-code-uninstall-guidance-codex-"));
  const claudeHome = await mkdtemp(join(tmpdir(), "memorax-code-uninstall-guidance-claude-"));
  const port = await freePort();
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  const pluginCli = await prepareClaudePluginCli(home);
  await writeManagedClientsConfig(home, { codex: true, claude: true });
  await writeFile(join(codexHome, "config.toml"), 'model_provider = "openai"\n');
  await writeFile(join(claudeHome, "settings.json"), "{}\n");
  await prepareActiveCodexPlugin(codexHome);
  const env = {
    CLAUDE_CONFIG_DIR: claudeHome,
    FAKE_CLAUDE_PLUGIN_CALLS: pluginCli.callsPath,
    MEMORAX_CODE_CLAUDE_COMMAND: pluginCli.claudeCommand,
  };
  const commonArgs = [
    "--home", home,
    "--port", String(port),
    "--codex-home", codexHome,
    "--claude-home", claudeHome,
  ];
  try {
    const started = await runCli(cliPath, ["start", "--json", ...commonArgs], { env });
    assert.equal(started.code, 0, `${started.stdout}\n${started.stderr}`);

    const uninstalled = await runCli(cliPath, [
      "uninstall",
      ...commonArgs,
      "--clients", "claude",
      "--no-npm-uninstall",
    ], { env });
    assert.equal(uninstalled.code, 0, `${uninstalled.stdout}\n${uninstalled.stderr}`);
    assert.match(uninstalled.stdout, /^\[MemoraX Code Backend\]: Backend: .*kept running.*127\.0\.0\.1/m);
    assert.match(uninstalled.stdout, /^\[MemoraX Code Backend\]: npm package: skipped partial_client_uninstall/m);
    assert.match(uninstalled.stdout, /MemoraX Code has been uninstalled from Claude Code\./);
    assert.match(uninstalled.stdout, /Restart or refresh Claude Code so it drops the removed adapter plugin\./);
    assert.doesNotMatch(uninstalled.stdout, /uninstalled from this npm installation/);
    assert.doesNotMatch(uninstalled.stdout, /Restart or refresh Codex/);

    const stopped = await runCli(cliPath, ["stop", ...commonArgs, "--clients", "codex"], { env });
    assert.equal(stopped.code, 0, `${stopped.stdout}\n${stopped.stderr}`);
    assert.match(stopped.stdout, /^\[MemoraX Code Backend\]: Backend: .*stopped.*127\.0\.0\.1/m);
  } finally {
    await runCli(cliPath, ["stop", "--json", ...commonArgs, "--clients", "none"], { env });
    await rm(home, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
    await rm(claudeHome, { recursive: true, force: true });
  }
});

for (const entry of [
  { name: "unqualified uninstall includes configured Codex missing from active clients", configured: { codex: true, trae: true }, args: [], codex: true },
  { name: "unqualified uninstall includes active clients disabled in config", configured: { codex: false, trae: false }, args: [] },
  { name: "explicit partial uninstall retains the shared npm package and setup completion", configured: { codex: true, trae: true }, args: ["--clients=trae"], partial: true },
  { name: "explicit full uninstall removes the shared npm package and setup completion", configured: { codex: true, trae: true }, args: ["--clients", "codex,trae"], codex: true },
]) {
  test(entry.name, async (t) => {
    const fixture = await uninstallFixture(t, entry.configured);
    const result = await fixture.run(entry.args);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.traePlugin.removed, true);
    assert.equal(await pathExists(join(fixture.traeHome, "skills", "memorax-code")), false);
    assert.equal(await pathExists(fixture.activePath), false);
    if (entry.codex) {
      assert.equal(report.codexPlugin.ok, true);
      assert.equal(report.codexPlugin.pluginRemove.skipped, true);
      assert.equal(report.codexPlugin.pluginRemove.reason, "codex_cli_unavailable");
    } else {
      assert.equal(report.codexPlugin, undefined);
    }
    if (entry.partial) {
      assert.equal(report.npmPackageRemoval.reason, "partial_client_uninstall");
      assert.deepEqual(await fixture.npmCalls(), []);
      assert.equal(readSetupCompletionRecord(fixture.home).status, "valid");
    } else {
      assert.equal(report.npmPackageRemoval.skipped, undefined);
      assert.deepEqual(await fixture.npmCalls(), [["uninstall", "-g", "@memorax/memorax-code"]]);
      assert.equal(readSetupCompletionRecord(fixture.home).status, "absent");
    }
  });
}

test("unqualified uninstall locks configured DSH before cleanup and removes its native Profile", async (t) => {
  const fixture = await uninstallFixture(t, { dsh: true, trae: true });
  const dsh = await uninstallDshFixture(fixture);
  const result = await fixture.run(["--dsh-command", dsh.command]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.dshAdapter.action, "dsh-plugin-remove");
  assert.equal(report.dshAdapter.removed, true);
  assert.equal(report.traePlugin.removed, true);
  assert.deepEqual(JSON.parse(await readFile(dsh.callsPath, "utf8")), {
    args: ["plugin", "--profile", "headless", "remove", "@memorax-code/dsh-memorax-code"],
    backendLocked: true, dshLocked: true, enabled: false,
  });
  const profile = JSON.parse(await readFile(dsh.profilePath, "utf8"));
  assert.deepEqual(profile.dependencies, {});
  assert.deepEqual(profile.dsh.profile.bundles, []);
  assert.equal(await pathExists(dsh.statePath), false);
  assert.equal(await pathExists(fixture.activePath), false);
  assert.deepEqual(await fixture.npmCalls(), [["uninstall", "-g", "@memorax/memorax-code"]]);
  assert.equal(readSetupCompletionRecord(fixture.home).status, "absent");
});

test("unqualified uninstall retains npm and completion when native DSH disable fails", async (t) => {
  const fixture = await uninstallFixture(t, { dsh: true, trae: true });
  const dsh = await uninstallDshFixture(fixture);
  const active = await readFile(fixture.activePath, "utf8");
  const result = await fixture.run(["--dsh-command", join(fixture.root, process.platform === "win32" ? "missing-dsh.exe" : "missing-dsh")]);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.dshAdapter.action, "dsh-plugin-disable");
  assert.equal(report.dshAdapter.ok, false);
  assert.equal(report.npmPackageRemoval.reason, "lifecycle_stop_failed");
  assert.deepEqual(await fixture.npmCalls(), []);
  assert.equal(await readFile(fixture.activePath, "utf8"), active);
  assert.equal(await pathExists(dsh.statePath), true);
  assert.equal(readSetupCompletionRecord(fixture.home).status, "valid");
});

test("unqualified uninstall retains npm and completion when registered Claude cleanup lacks its CLI", async (t) => {
  const fixture = await uninstallFixture(t, { claude: true, trae: true });
  await mkdir(fixture.claudeHome, { recursive: true });
  await writeFile(join(fixture.claudeHome, "settings.json"), JSON.stringify({
    enabledPlugins: { "memorax-code-claude-adapter@memorax-code-local": true },
  }));
  const active = await readFile(fixture.activePath, "utf8");
  const result = await fixture.run([]);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.claudeAdapter.ok, true);
  assert.equal(report.claudeAdapter.pluginRemove.ok, false);
  assert.equal(report.claudeAdapter.pluginRemove.reason, "plugin_uninstall_failed");
  assert.equal(report.npmPackageRemoval.reason, "plugin_cleanup_failed");
  assert.deepEqual(await fixture.npmCalls(), []);
  assert.equal(await readFile(fixture.activePath, "utf8"), active);
  assert.equal(readSetupCompletionRecord(fixture.home).status, "valid");
});

async function uninstallFixture(t, configured) {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-uninstall-selection-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "backend");
  const userHome = join(root, "user");
  const traeHome = join(root, "trae");
  const claudeHome = join(root, "claude");
  const dshHome = join(root, "dsh");
  const packageRoot = join(root, "npm-package");
  const npmScript = join(root, "npm-fixture.mjs");
  const callsPath = join(root, "npm-calls.jsonl");
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  await mkdir(home);
  await mkdir(userHome);
  await mkdir(join(packageRoot, "bin"), { recursive: true });
  await writeFile(join(packageRoot, "package.json"), '{"name":"@memorax/memorax-code"}\n');
  await writeFile(join(packageRoot, "bin", "memorax-code.mjs"), "// Isolated package fixture.\n");
  await writeFile(npmScript, `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
  await writeFile(join(home, "config.toml"), "[clients]\n" + Object.entries({
    codex: false, claude: false, dsh: false, opencode: false, ...configured,
  }).map(([id, selected]) => `${id} = ${selected}\n`).join(""));
  const installed = await enableTraeAdapter({ memoraxCodeHome: home, traeHome, memoraxCodeCommand: cliPath });
  assert.equal(installed.enabled, true, installed.error);
  writeActiveManagedClients(home, { codex: false, claude: false, dsh: false, opencode: false, trae: true });
  writeSetupCompletionRecord({ memoraxCodeHome: home, completedAt: new Date().toISOString(), completedByVersion: "0.1.25" });
  const args = ["uninstall", "--json", "--home", home, "--port", String(await freePort()),
    "--trae-home", traeHome, "--codex-home", join(root, "codex"), "--claude-home", claudeHome, "--dsh-home", dshHome,
    "--codex-command", join(root, process.platform === "win32" ? "missing-codex.exe" : "missing-codex"),
    "--claude-command", join(root, process.platform === "win32" ? "missing-claude.exe" : "missing-claude")];
  const env = {
    HOME: userHome, MEMORAX_CODE_HOME: home,
    MEMORAX_CODE_NPM_PACKAGE_ROOT: packageRoot, MEMORAX_CODE_NPM_EXEC_PATH: npmScript, MEMORAX_CODE_NPM_COMMAND: process.execPath,
  };
  return {
    root, home, traeHome, claudeHome, dshHome, cliPath,
    activePath: join(home, "runtime", "backend", "managed-clients.json"),
    run: (selection) => runCli(cliPath, [...args, ...selection], { env }),
    npmCalls: async () => await pathExists(callsPath) ? (await readFile(callsPath, "utf8")).trim().split("\n").map(JSON.parse) : [],
  };
}

async function uninstallDshFixture(fixture) {
  const statePath = join(fixture.home, "adapters", "dsh", "state.json");
  const profileRoot = join(fixture.dshHome, "profiles", "headless");
  const profilePath = join(profileRoot, "package.json");
  const command = join(fixture.root, "dsh-fixture.mjs");
  const callsPath = join(fixture.root, "dsh-calls.json");
  await mkdir(join(fixture.home, "adapters", "dsh"), { recursive: true });
  await mkdir(profileRoot, { recursive: true });
  await writeFile(statePath, JSON.stringify({
    version: 1, runtime: "dsh", integration: "plugin", enabled: true,
    dshHome: fixture.dshHome, memoraxCodeHome: fixture.home,
    adapterRoot: fileURLToPath(new URL("../../../memorax-code-dsh-adapter", import.meta.url)),
    runtimeBundleRoot: join(fixture.home, "adapters", "dsh", "runtime", "generations", "fixture"),
    memoraxCodeCommand: fixture.cliPath, dshCommand: command, dshVersion: "0.1.0-rc.6",
    updatedAt: new Date().toISOString(), profiles: ["headless"],
  }));
  await writeFile(profilePath, JSON.stringify({
    name: "dsh-profile-headless", private: true,
    dependencies: { "@memorax-code/dsh-memorax-code": "file:fixture" },
    dsh: { profile: { bundles: ["@memorax-code/dsh-memorax-code"] } },
  }));
  await writeFile(command, `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.join(" ") !== "plugin --profile headless remove @memorax-code/dsh-memorax-code") process.exit(2);
writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify({
  args,
  backendLocked: existsSync(${JSON.stringify(join(fixture.home, "runtime", "backend", "backend.lifecycle.lock"))}),
  dshLocked: existsSync(${JSON.stringify(`${statePath}.lock`)}),
  enabled: JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8")).enabled,
}));
const profile = JSON.parse(readFileSync(${JSON.stringify(profilePath)}, "utf8"));
delete profile.dependencies["@memorax-code/dsh-memorax-code"];
profile.dsh.profile.bundles = [];
writeFileSync(${JSON.stringify(profilePath)}, JSON.stringify(profile));
`);
  await chmod(command, 0o755);
  return { statePath, profilePath, command, callsPath };
}

test("memorax-code-backend rejects management commands", async () => {
  const cliPath = fileURLToPath(new URL("../../dist/server.js", import.meta.url));
  for (const command of [
    "start",
    "token",
    "uninstall",
    "codex-plugin",
    "enable",
    "disable",
    "install",
  ]) {
    const result = await runCli(cliPath, [command]);
    assert.equal(result.code, 1, command);
    assert.match(result.stderr, new RegExp(`memorax-code-backend: unknown command '${command}'`));
  }
});

test("lifecycle reports drain buffered stdout before the CLI exits", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-lifecycle-output-"));
  const home = join(root, "home");
  const cliPath = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
  const port = await freePort();
  const args = ["--json", "--home", home, "--port", String(port), "--clients", "none"];
  const preload = join(root, "slow-stdout.mjs");
  await writeFile(preload, `
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (...args) => {
      setTimeout(() => write(...args), 25);
      return true;
    };
  `);
  try {
    for (const command of ["start", "restart", "stop", "uninstall"]) {
      const result = await runCli(cliPath, [command, ...args], {
        env: { NODE_OPTIONS: "--import=" + pathToFileURL(preload).href },
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).ok, true, command);
    }
  } finally {
    await runCli(cliPath, ["stop", ...args]);
    await rm(root, { recursive: true, force: true });
  }
});
