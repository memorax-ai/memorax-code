import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withJsonFileLockAsync } from "../../memorax-code-adapter-common/src/config-utils.mjs";
import {
  activateClientHookRuntimeGeneration,
  stageClientHookRuntimeGeneration,
} from "../../memorax-code-adapter-common/src/hooks/hook-runtime-generation.mjs";
import { disableCodexAdapter, enableCodexAdapter, readCodexAdapterStatus } from "../src/config.mjs";

const pluginRoot = fileURLToPath(new URL("..", import.meta.url));
const adapterCommonRoot = fileURLToPath(new URL("../../memorax-code-adapter-common/", import.meta.url));
const claudeAdapterRoot = fileURLToPath(new URL("../../memorax-code-claude-adapter/", import.meta.url));
const hookPath = join(pluginRoot, "hooks", "runtime-hook.mjs");

async function fixture(prefix = "memorax-code-ensure-hooks-") {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const codexHome = join(root, "codex-home");
  const memoraxCodeHome = join(root, "memorax-code-home");
  await mkdir(codexHome, { recursive: true });
  await mkdir(memoraxCodeHome, { recursive: true });
  return { root, codexHome, memoraxCodeHome };
}

async function healthyBackend(healthy = () => true) {
  const server = createServer((request, response) => {
    if (request.url === "/health") {
      response.writeHead(healthy() ? 200 : 503, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, service: "memorax-code-backend" }));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function fakeMemoraxCode(root) {
  const command = join(root, "fake-memorax-code.mjs");
  await writeFile(command, [
    'import { appendFileSync, writeFileSync } from "node:fs";',
    'appendFileSync(process.env.MEMORAX_CODE_TEST_ARGS_PATH, `${JSON.stringify(process.argv.slice(2))}\\n`);',
    'if (process.env.MEMORAX_CODE_TEST_NPM_PATH) writeFileSync(process.env.MEMORAX_CODE_TEST_NPM_PATH, process.env.MEMORAX_CODE_NPM_EXEC_PATH ?? "");',
  ].join("\n"));
  return command;
}

async function hangingMemoraxCode(root) {
  const command = join(root, "hanging-memorax-code.mjs");
  const startedPath = join(root, "recovery-started");
  await writeFile(command, [
    'import { writeFileSync } from "node:fs";',
    `writeFileSync(${JSON.stringify(startedPath)}, "started");`,
    "setTimeout(() => process.exit(99), 10_000);",
  ].join("\n"));
  return { command, startedPath };
}

function runHook({
  env = {},
  path = hookPath,
  input = {
    hook_event_name: "SessionStart",
    session_id: "ensure-backend-session",
  },
} = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path, "ensure-backend"], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(`${JSON.stringify(input)}\n`);
  });
}

async function readArgs(path) {
  try {
    return (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

test("healthy Backend reconciles a missing adapter state to shared Hooks", async () => {
  const f = await fixture();
  const backend = await healthyBackend();
  try {
    const result = await runHook({
      env: {
        CODEX_HOME: f.codexHome,
        MEMORAX_CODE_HOME: f.memoraxCodeHome,
        MEMORAX_CODE_BACKEND_URL: backend.url,
        PLUGIN_ROOT: pluginRoot,
      },
    });
    assert.equal(result.code, 0, result.stderr);
    const status = readCodexAdapterStatus({
      codexHome: f.codexHome,
      memoraxCodeHome: f.memoraxCodeHome,
      codexPluginSkillsRoot: join(pluginRoot, "skills"),
    });
    assert.equal(status.enabled, true);
    assert.equal(status.integration, "hooks");
    assert.equal(status.codexSkills.status, "plugin-managed");
  } finally {
    await backend.close();
  }
});

test("healthy Backend does not invoke memorax-code when Hook adapter is already ready", async () => {
  const f = await fixture();
  const backend = await healthyBackend();
  const argsPath = join(f.root, "args.jsonl");
  const command = await fakeMemoraxCode(f.root);
  enableCodexAdapter({
    codexHome: f.codexHome,
    memoraxCodeHome: f.memoraxCodeHome,
    backendUrl: backend.url,
    codexPluginSkillsRoot: join(pluginRoot, "skills"),
  });
  try {
    const result = await runHook({
      env: {
        CODEX_HOME: f.codexHome,
        MEMORAX_CODE_HOME: f.memoraxCodeHome,
        MEMORAX_CODE_BACKEND_URL: backend.url,
        MEMORAX_CODE_CODEX_LIFECYCLE_COMMAND: command,
        MEMORAX_CODE_TEST_ARGS_PATH: argsPath,
        PLUGIN_ROOT: pluginRoot,
      },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(await readArgs(argsPath), []);
  } finally {
    await backend.close();
  }
});

test("Codex health exits and recovery preserve disabled and invalid adapter records", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const home = f.memoraxCodeHome + "\u00a0";
  const statePath = join(home, "adapters", "codex", "state.json");
  await mkdir(dirname(statePath), { recursive: true });
  const argsPath = join(f.root, "calls");
  const command = await fakeMemoraxCode(f.root);
  let healthChecks = 0;
  let healthyAfter;
  const backend = await healthyBackend(() => ++healthChecks >= healthyAfter);
  t.after(backend.close);
  const env = { CODEX_HOME: f.codexHome, MEMORAX_CODE_HOME: home, MEMORAX_CODE_BACKEND_URL: backend.url,
    MEMORAX_CODE_CODEX_LIFECYCLE_COMMAND: command, MEMORAX_CODE_TEST_ARGS_PATH: argsPath };
  for (const state of ['{"version":1,"integration":"hooks","enabled":false}', "{", "null",
    '{"version":2,"integration":"hooks","enabled":true}', '{"version":1,"integration":"unsupported","enabled":true}']) {
    for (healthyAfter of [1, 2, Infinity]) {
      healthChecks = 0;
      await writeFile(statePath, state);
      const result = await runHook({ env });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(await readFile(statePath, "utf8"), state);
      assert.deepEqual(await readArgs(argsPath), []);
      await assert.rejects(access(join(f.memoraxCodeHome, "adapters", "codex", "state.json")), { code: "ENOENT" });
      assert.equal(healthChecks, healthyAfter === 1 ? 1 : 2);
    }
  }
});

test("Codex health reconciliation rereads adapter state after acquiring the lifecycle lock", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const backend = await healthyBackend();
  t.after(backend.close);
  const lock = join(f.memoraxCodeHome, "runtime", "backend", "backend.lifecycle");
  const notified = join(f.root, "waiting");
  const probe = join(f.root, "observe-lock.mjs");
  await writeFile(probe, [
    'import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";',
    'const open = fs.openSync;',
    'fs.openSync = function(path, flags, ...args) {',
    '  if (path === process.env.TEST_LOCK && flags === "wx") fs.writeFileSync(process.env.TEST_WAITING, "waiting");',
    '  return open.call(this, path, flags, ...args);',
    '}; syncBuiltinESMExports();',
  ].join("\n"));
  const options = { codexHome: f.codexHome, memoraxCodeHome: f.memoraxCodeHome };
  enableCodexAdapter({ ...options, backendUrl: "http://127.0.0.1:1" });
  let hook;
  try {
    await withJsonFileLockAsync(lock, async () => {
      hook = runHook({ env: {
        CODEX_HOME: f.codexHome, MEMORAX_CODE_HOME: f.memoraxCodeHome, MEMORAX_CODE_BACKEND_URL: backend.url,
        NODE_OPTIONS: "--import=" + pathToFileURL(probe).href, TEST_LOCK: lock + ".lock", TEST_WAITING: notified,
      } });
      const deadline = Date.now() + 5000;
      while (!await access(notified).then(() => true, () => false)) {
        assert.ok(Date.now() < deadline, "Codex did not wait on the Backend lifecycle lock");
        await delay(10);
      }
      disableCodexAdapter(options);
    });
    const result = await hook;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(readCodexAdapterStatus(options).state.enabled, false);
  } finally {
    await hook;
  }
});

test("unhealthy Backend starts memorax-code for Codex", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const home = f.memoraxCodeHome + "\u00a0";
  const neighborState = join(f.memoraxCodeHome, "adapters", "codex", "state.json");
  await mkdir(dirname(neighborState), { recursive: true });
  await writeFile(neighborState, JSON.stringify({ version: 1, integration: "hooks", enabled: false }));
  const argsPath = join(f.root, "args.jsonl");
  const command = await fakeMemoraxCode(f.root);
  const result = await runHook({
    env: {
      CODEX_HOME: f.codexHome,
      MEMORAX_CODE_HOME: home,
      MEMORAX_CODE_BACKEND_URL: "http://127.0.0.1:9",
      MEMORAX_CODE_CODEX_ENSURE_TIMEOUT_MS: "50",
      MEMORAX_CODE_CODEX_LIFECYCLE_COMMAND: command,
      MEMORAX_CODE_TEST_ARGS_PATH: argsPath,
    },
  });
  assert.equal(result.code, 0, result.stderr);
  const [args] = await readArgs(argsPath);
  assert.deepEqual(args, [
    "start",
    "--home", home,
    "--codex-home", f.codexHome,
    "--host", "127.0.0.1",
    "--port", "9",
    "--preserve-clients",
    "--json",
  ]);
});

test("unhealthy remote Backend does not trigger local lifecycle recovery", async () => {
  const f = await fixture();
  const argsPath = join(f.root, "args.jsonl");
  const command = await fakeMemoraxCode(f.root);
  const result = await runHook({
    env: {
      CODEX_HOME: f.codexHome,
      MEMORAX_CODE_HOME: f.memoraxCodeHome,
      MEMORAX_CODE_BACKEND_URL: "http://backend.example:8877",
      MEMORAX_CODE_CODEX_ENSURE_TIMEOUT_MS: "50",
      MEMORAX_CODE_CODEX_LIFECYCLE_COMMAND: command,
      MEMORAX_CODE_TEST_ARGS_PATH: argsPath,
    },
  });

  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(await readArgs(argsPath), []);
});

test("unhealthy Backend recovery preserves the persisted host and port", async () => {
  const f = await fixture();
  const argsPath = join(f.root, "args.jsonl");
  const command = await fakeMemoraxCode(f.root);
  const runtime = join(f.memoraxCodeHome, "runtime", "backend");
  await mkdir(runtime, { recursive: true });
  await writeFile(join(runtime, "backend-connection.json"), `${JSON.stringify({
    version: 1,
    url: "http://127.0.0.1:9",
  })}\n`);

  const result = await runHook({
    env: {
      CODEX_HOME: f.codexHome,
      MEMORAX_CODE_HOME: f.memoraxCodeHome,
      MEMORAX_CODE_BACKEND_URL: "",
      MEMORAX_CODE_CODEX_ENSURE_TIMEOUT_MS: "50",
      MEMORAX_CODE_CODEX_LIFECYCLE_COMMAND: command,
      MEMORAX_CODE_TEST_ARGS_PATH: argsPath,
    },
  });

  assert.equal(result.code, 0, result.stderr);
  const [args] = await readArgs(argsPath);
  assert.deepEqual(args, [
    "start",
    "--home", f.memoraxCodeHome,
    "--codex-home", f.codexHome,
    "--host", "127.0.0.1",
    "--port", "9",
    "--preserve-clients",
    "--json",
  ]);
});

test("invalid connection authority fails open without local lifecycle recovery", async () => {
  const f = await fixture();
  const argsPath = join(f.root, "args.jsonl");
  const command = await fakeMemoraxCode(f.root);
  const runtime = join(f.memoraxCodeHome, "runtime", "backend");
  await mkdir(runtime, { recursive: true });
  await writeFile(join(runtime, "backend-connection.json"), "{not-json\n");

  const result = await runHook({
    env: {
      CODEX_HOME: f.codexHome,
      MEMORAX_CODE_HOME: f.memoraxCodeHome,
      MEMORAX_CODE_BACKEND_URL: "",
      MEMORAX_CODE_BACKEND_HOST: "",
      MEMORAX_CODE_BACKEND_PORT: "",
      MEMORAX_CODE_CODEX_LIFECYCLE_COMMAND: command,
      MEMORAX_CODE_CODEX_HOOK_DEBUG: "1",
      MEMORAX_CODE_TEST_ARGS_PATH: argsPath,
    },
  });

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /Backend connection authority is invalid/);
  assert.deepEqual(await readArgs(argsPath), []);
});

test("Backend start recovery remains bounded and fails open after its child starts", { timeout: 15_000 }, async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const { command, startedPath } = await hangingMemoraxCode(f.root);
  const startedAt = Date.now();
  const result = await runHook({
    env: {
      CODEX_HOME: f.codexHome,
      MEMORAX_CODE_HOME: f.memoraxCodeHome,
      MEMORAX_CODE_BACKEND_URL: "http://127.0.0.1:9",
      MEMORAX_CODE_CODEX_ENSURE_TIMEOUT_MS: "50",
      MEMORAX_CODE_CODEX_START_TIMEOUT_MS: "2000",
      MEMORAX_CODE_CODEX_LIFECYCLE_COMMAND: command,
      MEMORAX_CODE_CODEX_HOOK_DEBUG: "1",
    },
  });

  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readFile(startedPath, "utf8"), "started");
  assert.match(result.stderr, /MemoraX Code backend start failed with code 124: timed out/);
  assert.ok(Date.now() - startedAt < 10_000);
});

test("ensure-backend resolves memorax-code command from plugin metadata", async () => {
  const f = await fixture();
  const argsPath = join(f.root, "args.jsonl");
  const command = await fakeMemoraxCode(f.root);
  const stagedPlugin = join(f.root, "staged-plugin");
  await mkdir(stagedPlugin, { recursive: true });
  await writeFile(join(stagedPlugin, ".memorax-code-package.json"), `${JSON.stringify({ memoraxCodeCommand: command })}\n`);
  const result = await runHook({
    env: {
      CODEX_HOME: f.codexHome,
      MEMORAX_CODE_HOME: f.memoraxCodeHome,
      MEMORAX_CODE_BACKEND_URL: "http://127.0.0.1:9",
      MEMORAX_CODE_CODEX_ENSURE_TIMEOUT_MS: "50",
      MEMORAX_CODE_TEST_ARGS_PATH: argsPath,
      PLUGIN_ROOT: stagedPlugin,
      MEMORAX_CODE_CODEX_LIFECYCLE_COMMAND: "",
      MEMORAX_CODE_COMMAND: "",
    },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal((await readArgs(argsPath)).length, 1);
});

test("durable ensure-backend runtime keeps the plugin metadata command for Backend recovery", async () => {
  const f = await fixture("memorax-code-durable-recovery-command-");
  const argsPath = join(f.root, "recovery-args.jsonl");
  const npmRecordPath = join(f.root, "recovery-npm-path.txt");
  const npmExecPath = join(f.root, "npm-cli.js");
  const command = await fakeMemoraxCode(f.root);
  try {
    await writeFile(npmExecPath, "// test npm entrypoint\n");
    const stagedPlugin = await stageTestPlugin(f.root, command, { npmExecPath });
    const runtimePackage = await stageTestRuntimePackage(f.root);
    const generation = stageClientHookRuntimeGeneration({
      packageRoot: runtimePackage,
      memoraxCodeHome: f.memoraxCodeHome,
    });
    activateClientHookRuntimeGeneration({
      memoraxCodeHome: f.memoraxCodeHome,
      generation,
    });
    const result = await runHook({
      path: join(stagedPlugin, "hooks", "runtime-hook.mjs"),
      env: {
        CODEX_HOME: f.codexHome,
        MEMORAX_CODE_HOME: f.memoraxCodeHome,
        MEMORAX_CODE_BACKEND_URL: "http://127.0.0.1:9",
        MEMORAX_CODE_CODEX_ENSURE_TIMEOUT_MS: "50",
        MEMORAX_CODE_CODEX_LIFECYCLE_COMMAND: "",
        MEMORAX_CODE_COMMAND: "",
        MEMORAX_CODE_NPM_EXEC_PATH: "",
        MEMORAX_CODE_TEST_ARGS_PATH: argsPath,
        MEMORAX_CODE_TEST_NPM_PATH: npmRecordPath,
        PATH: "",
        PLUGIN_ROOT: "",
      },
    });

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(await readArgs(argsPath), [[
      "start",
      "--home", f.memoraxCodeHome,
      "--codex-home", f.codexHome,
      "--host", "127.0.0.1",
      "--port", "9",
      "--preserve-clients",
      "--json",
    ]]);
    assert.equal(await readFile(npmRecordPath, "utf8"), npmExecPath);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("disabled ensure-backend hook exits without state or command changes", async () => {
  const f = await fixture();
  const argsPath = join(f.root, "args.jsonl");
  const command = await fakeMemoraxCode(f.root);
  const result = await runHook({
    env: {
      CODEX_HOME: f.codexHome,
      MEMORAX_CODE_HOME: f.memoraxCodeHome,
      MEMORAX_CODE_CODEX_ENSURE_BACKEND: "0",
      MEMORAX_CODE_CODEX_LIFECYCLE_COMMAND: command,
      MEMORAX_CODE_TEST_ARGS_PATH: argsPath,
    },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(await readArgs(argsPath), []);
  await assert.rejects(access(join(f.memoraxCodeHome, "adapters", "codex", "state.json")), /ENOENT/);
});

test("missing metadata command leaves stale plugin Hook inert after backend removal", async () => {
  const f = await fixture();
  const removedCommand = join(f.root, "removed", "memorax-code.mjs");
  const result = await runHook({
    env: {
      CODEX_HOME: f.codexHome,
      MEMORAX_CODE_HOME: f.memoraxCodeHome,
      MEMORAX_CODE_BACKEND_URL: "http://127.0.0.1:9",
      MEMORAX_CODE_CODEX_ENSURE_TIMEOUT_MS: "50",
      MEMORAX_CODE_CODEX_LIFECYCLE_COMMAND: removedCommand,
    },
  });
  assert.equal(result.code, 0, result.stderr);
});

async function stageTestPlugin(root, command, metadata = {}) {
  const container = join(root, "plugin-cache");
  const stagedPlugin = join(container, "memorax-code-codex-adapter");
  const stagedCommon = join(container, "memorax-code-adapter-common");
  await mkdir(stagedPlugin, { recursive: true });
  for (const entry of ["hooks", "runtime-hooks", "src", "skills", "package.json"]) {
    await cp(join(pluginRoot, entry), join(stagedPlugin, entry), { recursive: true });
  }
  await cp(join(adapterCommonRoot, "src"), join(stagedCommon, "src"), { recursive: true });
  await writeFile(join(stagedPlugin, ".memorax-code-package.json"), `${JSON.stringify({
    version: 1,
    memoraxCodeCommand: command,
    ...metadata,
  })}\n`);
  return stagedPlugin;
}

async function stageTestRuntimePackage(root) {
  const packageRoot = join(root, "runtime-package");
  await mkdir(packageRoot, { recursive: true });
  await writeFile(join(packageRoot, "package.json"), `${JSON.stringify({
    name: "@memorax/memorax-code",
    version: "0.1.9-test",
  })}\n`);
  for (const [sourceRoot, adapter] of [
    [adapterCommonRoot, "memorax-code-adapter-common"],
    [pluginRoot, "memorax-code-codex-adapter"],
    [claudeAdapterRoot, "memorax-code-claude-adapter"],
  ]) {
    await cp(join(sourceRoot, "src"), join(packageRoot, "lib", adapter, "src"), { recursive: true });
    if (adapter !== "memorax-code-adapter-common") {
      await cp(
        join(sourceRoot, "runtime-hooks"),
        join(packageRoot, "lib", adapter, "runtime-hooks"),
        { recursive: true },
      );
    }
  }
  return packageRoot;
}
