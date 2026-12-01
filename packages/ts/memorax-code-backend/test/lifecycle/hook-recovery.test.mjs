import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareClientHookRuntimeGeneration } from "../../../memorax-code-adapter-common/src/hooks/hook-runtime-generation.mjs";
import { freePort } from "../support/helpers.mjs";
import { pathExists, prepareActiveCodexPlugin, prepareClaudePluginCli, runCli, terminateFixtureBackends } from "./support/backend-service-fixtures.mjs";

const cli = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
const ts = fileURLToPath(new URL("../../../", import.meta.url));
const npm = fileURLToPath(new URL("../../../../npm/memorax-code/", import.meta.url));

async function prepareRecoveryPackage(root, home) {
  const pkg = join(root, "package");
  const bundled = join(pkg, "lib");
  await cp(join(npm, "lib"), bundled, { recursive: true });
  await mkdir(join(pkg, "bin"));
  const command = join(pkg, "bin", "memorax-code.mjs");
  await cp(join(npm, "bin", "memorax-code.mjs"), command);
  for (const [adapter, trees] of [
    ["memorax-code-adapter-common", ["src"]], ["memorax-code-codex-adapter", ["src", "runtime-hooks"]],
    ["memorax-code-claude-adapter", ["src", "runtime-hooks"]],
  ]) {
    for (const tree of trees) await cp(join(ts, adapter, tree), join(bundled, adapter, tree), { recursive: true });
  }
  const dist = join(bundled, "memorax-code-backend", "dist");
  await mkdir(dist, { recursive: true });
  await cp(new URL("./support/queued-hook-cli.mjs", import.meta.url), join(dist, "memorax-code.js"));
  const manifest = version => JSON.stringify({ name: "@memorax/memorax-code", type: "module", version });
  await writeFile(join(pkg, "package.json"), manifest("1.0.0"));
  prepareClientHookRuntimeGeneration({ packageRoot: pkg, memoraxCodeHome: home });
  await writeFile(join(pkg, "package.json"), manifest("1.0.1"));
  return command;
}

test("a recovery marker uses persisted intent and only an empty marker permits an ordinary explicit start", { timeout: 15_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memorax-recovery-selection-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(root, "state");
  const codexHome = join(root, "codex");
  await mkdir(home);
  await mkdir(codexHome);
  const config = join(home, "config.toml");
  const clients = value => "[clients]\ncodex = " + value + "\nclaude = false\ndsh = false\nopencode = false\n";
  await writeFile(config, clients(false));
  const port = await freePort();
  const args = ["--home", home, "--port", String(port), "--codex-home", codexHome, "--json"];
  const env = { MEMORAX_CODE_HOME: home, HOME: root, USERPROFILE: root, MEMORAX_CODE_AUTO_UPDATE: "false" };
  try {
    for (const marker of ["codex", "unrecognized", " "]) {
      const selected = await runCli(cli, ["start", "--clients", "codex", ...args], {
        env: { ...env, MEMORAX_CODE_HOOK_RECOVERY_CLIENT: marker },
      });
      assert.equal(selected.code, 0, selected.stderr);
      assert.deepEqual(JSON.parse(selected.stdout), { ok: true, action: "start", skipped: true, reason: "hook_recovery_not_authorized" });
    }
    await writeFile(config, clients(true));
    await mkdir(join(home, "adapters", "codex"), { recursive: true });
    await writeFile(join(home, "adapters", "codex", "state.json"), "{");
    const unreadable = await runCli(cli, ["start", ...args], { env: { ...env, MEMORAX_CODE_HOOK_RECOVERY_CLIENT: "codex" } });
    assert.equal(JSON.parse(unreadable.stdout).reason, "hook_recovery_not_authorized");
    const manual = await runCli(cli, ["start", "--clients", "none", ...args], { env: { ...env, MEMORAX_CODE_HOOK_RECOVERY_CLIENT: "" } });
    assert.equal(manual.code, 0, manual.stderr);
    assert.equal(JSON.parse(manual.stdout).backend.ok, true);
  } finally {
    const stopped = await runCli(cli, ["stop", "--clients", "none", ...args], { env });
    assert.equal(stopped.code, 0, stopped.stderr);
  }
});

for (const [scenario, client] of [
  ["full stop", "codex"], ["Backend-only stop", "claude"],
  ["configured clients", "codebuddy"], ["configured clients", "trae"],
  ["partial stop", "codex"], ["explicit start", "codex"], ["port change", "codex"],
]) {
  test("queued " + client + " Hook recovery follows a completed user " + scenario, { timeout: 60_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "memorax-queued-hook-"));
    const home = join(root, "home");
    const pid = join(home, "runtime", "backend", "backend.pid.json");
    t.after(async () => {
      if (await pathExists(pid)) await terminateFixtureBackends([JSON.parse(await readFile(pid, "utf8"))]);
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const current = join(home, "runtime", "client-hooks", "current.json");
    const active = join(home, "runtime", "backend", "managed-clients.json");
    const port = await freePort();
    const url = "http://127.0.0.1:" + port;
    let userPort = port;
    const command = await prepareRecoveryPackage(root, home);
    const claude = await prepareClaudePluginCli(home);
    const native = id => join(root, id);
    const other = client === "claude" ? "codex" : "claude";
    const selection = [client, other].join(",");
    const read = async path => JSON.parse(await readFile(path, "utf8"));
    const env = {
      HOME: root, USERPROFILE: root, CODEX_HOME: native("codex"), CLAUDE_CONFIG_DIR: native("claude"),
      CODEBUDDY_HOME: native("codebuddy"), WORKBUDDY_HOME: native("workbuddy"),
      TRAE_HOME: native("trae"), TRAE_CN_HOME: native("trae"), MEMORAX_CODE_HOME: home,
      MEMORAX_CODE_BACKEND_URL: url, MEMORAX_CODE_COMMAND: command,
      MEMORAX_CODE_CLAUDE_COMMAND: claude.claudeCommand, FAKE_CLAUDE_PLUGIN_CALLS: claude.callsPath,
      MEMORAX_CODE_CLAUDE_MARKETPLACE_ROOT: claude.marketplacePath,
      MEMORAX_CODE_CODEX_COMMAND: process.execPath, MEMORAX_CODE_CODEBUDDY_COMMAND: process.execPath,
      MEMORAX_CODE_WORKBUDDY_COMMAND: process.execPath, MEMORAX_CODE_AUTO_UPDATE: "false",
      MEMORAX_CODE_INSTALL_WATCHDOG: "0",
    };
    const user = async (action, ...args) => {
      const result = await runCli(cli, [action, "--home", home, "--port", String(userPort), "--json", ...args], {
        env: { ...env, MEMORAX_CODE_BACKEND_URL: "http://127.0.0.1:" + userPort },
      });
      const report = JSON.parse(result.stdout);
      if (action !== "status") assert.equal(result.code, 0, result.stdout + result.stderr);
      return report;
    };
    let hook;
    try {
      for (const id of ["codex", "claude", client]) await mkdir(native(id), { recursive: true });
      await prepareActiveCodexPlugin(native("codex"));
      await writeFile(join(native("claude"), "settings.json"), "{}");
      const config = ["[clients]", ...["codex", "claude", "dsh", "opencode", "codebuddy", "trae"]
        .map(id => id + " = " + (id === client || (id === other && scenario !== "Backend-only stop")))];
      await writeFile(join(home, "config.toml"), config.join("\n") + "\n");
      const initialSelection = scenario === "configured clients" ? client : selection;
      const initial = await user("start", "--clients", initialSelection);
      assert.equal(initial[client + "Adapter"].enabled, true);
      const hookPath = client === "codex" || client === "claude"
        ? join(ts, "memorax-code-" + client + "-adapter", "hooks", "runtime-hook.mjs")
        : client === "trae"
          ? join(initial.traeAdapter.installPath, "runtime-hook.mjs")
          : join(initial.codebuddyAdapter.marketplacePath, "hooks", "runtime-hook.mjs");
      // Only this Hook process sees transient health failures. The recovery CLI
      // and the concurrent user commands probe the actual instance over loopback.
      const driver = join(root, "run-hook.mjs");
      await writeFile(driver, [
        'import { pathToFileURL } from "node:url";',
        'const fetchBackend = globalThis.fetch;',
        'globalThis.fetch = (url, options) => String(url) === process.env.MEMORAX_CODE_BACKEND_URL + "/health"',
        '  ? Promise.resolve(new Response(null, { status: 503 })) : fetchBackend(url, options);',
        'process.argv.splice(1, 1); await import(pathToFileURL(process.argv[1]).href);',
      ].join("\n"));
      const ready = join(root, "ready.json");
      let exited;
      hook = runCli(driver, [hookPath, "ensure-backend"], {
        env: { ...env, TEST_RECOVERY_BARRIER: JSON.stringify({ gate: root, backend: pathToFileURL(cli).href }) },
        input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "queued", source: "startup", cwd: root,
          transcript_path: join(root, "session.jsonl") }),
      }).then(result => (exited = result));
      const deadline = Date.now() + 20_000;
      while (!await pathExists(ready)) {
        assert.ok(!exited, "Hook exited before reaching the npm staged recovery CLI: " + (exited?.stderr ?? ""));
        assert.ok(Date.now() < deadline, "Hook did not start the recovery CLI");
        await delay(20);
      }
      const candidate = await read(ready);
      assert.equal(candidate.client, client);
      assert.notEqual(candidate.generation, (await read(current)).generationId);
      const userStarts = scenario === "explicit start" || scenario === "port change";
      let expectedInstance;
      if (scenario === "full stop") {
        await user("stop");
      } else if (scenario === "partial stop") {
        await user("stop", "--clients", client);
        expectedInstance = initial.backend.state.instanceId;
      } else if (userStarts) {
        if (scenario === "port change") {
          userPort = await freePort();
          assert.notEqual(userPort, port);
        }
        const started = await user("start", "--clients", selection);
        assert.equal(started.backend.state.port, userPort);
        expectedInstance = started.backend.state.instanceId;
        assert.notEqual(expectedInstance, initial.backend.state.instanceId);
      } else {
        await user("stop", "--clients", "none");
        if (scenario === "configured clients") await rm(active);
      }
      const pointer = await readFile(current, "utf8");
      const connectionPath = join(home, "runtime", "backend", "backend-connection.json");
      const connection = await readFile(connectionPath, "utf8");
      await writeFile(join(root, "release"), "");
      const completed = await hook;
      assert.equal(completed.code, 0, completed.stderr);
      const recovered = await read(join(root, "report.json"));
      assert.equal(recovered.consumed, true);
      assert.equal(recovered.ok, true);
      if (scenario === "partial stop") {
        const healthyHook = await runCli(hookPath, ["ensure-backend"], {
          env, input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "after-partial-stop", cwd: root }),
        });
        assert.equal(healthyHook.code, 0, healthyHook.stderr);
      }
      const status = await user("status", "--clients", selection);
      if (scenario === "full stop" || scenario === "partial stop" || userStarts) {
        assert.equal(recovered.skipped, true);
        const expectedReason = scenario === "port change" ? "hook_recovery_endpoint_changed"
          : userStarts ? "backend_already_healthy" : "hook_recovery_not_authorized";
        assert.equal(recovered.reason, expectedReason);
        assert.equal(recovered.hasBackend, false);
        assert.equal(await readFile(current, "utf8"), pointer);
        assert.equal(await readFile(connectionPath, "utf8"), connection);
        assert.equal(JSON.parse(connection).url, "http://127.0.0.1:" + userPort);
        assert.equal(status[client + "Adapter"].enabled, userStarts);
        assert.equal(status[other + "Adapter"].enabled, scenario !== "full stop");
        if (scenario === "full stop") {
          assert.equal(await pathExists(active), false);
          assert.equal(await pathExists(pid), false);
          assert.equal(status.backend.ok, false);
        } else {
          assert.equal(status.backend.ok, true);
          assert.equal(status.backend.url, "http://127.0.0.1:" + userPort);
          assert.equal(status.backend.instanceId, expectedInstance);
          assert.equal((await read(active))[client], userStarts);
        }
      } else {
        assert.equal(recovered.hasBackend, true);
        assert.equal(status.backend.ok, true);
        assert.equal(status[client + "Adapter"].enabled, true);
        assert.equal(status[other + "Adapter"].enabled, true);
        assert.equal((await read(active))[other], true);
        assert.equal((await read(current)).generationId, candidate.generation);
      }
    } finally {
      try {
        if (hook) {
          await writeFile(join(root, "release"), "");
          await hook;
        }
      } finally {
        await user("stop", "--clients", selection);
      }
    }
  });
}
