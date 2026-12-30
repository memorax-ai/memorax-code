#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { freePort, isolatedEnv, readJson } from "../shared/isolated-process-support.mjs";

// Use the public extension handlers without a model. Optionally exercise a local Pi CLI too.
assert.ok(process.argv[2], "Usage: node scripts/ci/pi/pi-npm-package-smoke.mjs PACKAGE_ROOT [PI_CLI_JS]");
const pkg = await realpath(resolve(process.argv[2]));
const manifest = await readJson(join(pkg, "package.json"));
assert.equal(manifest.bin["memorax-code-pi"], "bin/memorax-code-pi");
assert.deepEqual(manifest.pi, { extensions: ["./lib/memorax-code-pi-adapter/src/package-entry.mjs"] });
assert.equal(manifest.keywords.includes("pi-package"), false, "Pi must load the global directory without advertising npm installation");

const root = await realpath(await mkdtemp(join(tmpdir(), "memorax pi package-")));
const workspace = join(root, "workspace");
const env = isolatedEnv(root, 0);
const piHome = env.PI_CODING_AGENT_DIR;
const extension = join(piHome, "extensions", "memorax-code");
const skill = join(piHome, "skills", "memorax-code");
const stateDir = join(env.MEMORAX_CODE_HOME, "adapters", "pi");
const statePath = join(stateDir, "state.json");
const settings = '{ "theme": "dark" }\n';
const requests = [];
const provider = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  requests.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ success: true, data: { task_id: "synthetic-pi-add", status: "completed" } }));
});
const exec = promisify(execFile);
const run = async (name, args) => {
  const { stdout } = await exec(process.execPath, [join(pkg, manifest.bin[name]), ...args, "--json"], {
    env, cwd: workspace, timeout: 30_000,
  });
  return JSON.parse(stdout);
};
const lifecycle = (action, ...args) => run("memorax-code", [action, "--clients", "pi", "--home", env.MEMORAX_CODE_HOME,
  "--pi-home", piHome, "--port", env.MEMORAX_CODE_BACKEND_PORT, ...args]);

let needsStop = false;
try {
  await new Promise((accept, reject) => {
    provider.once("error", reject);
    provider.listen(0, "127.0.0.1", accept);
  });
  Object.assign(env, {
    MEMORAX_CODE_BACKEND_PORT: String(await freePort()),
    MEMORAX_CODE_MEMORAX_ENDPOINT: `http://127.0.0.1:${provider.address().port}`,
    MEMORAX_CODE_MEMORAX_USER_ID: "pi-smoke-user", MEMORAX_CODE_MEMORAX_API_KEY: "synthetic-pi-key",
    MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED: "true", MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_ENABLED: "false",
    MEMORAX_CODE_MEMORY_WRITEBACK_CHUNK_ENABLED: "false", MEMORAX_CODE_JEV_ENABLED: "false",
  });
  // The loader runs in this process too: never let it inherit a developer's home or credentials.
  process.env = { ...env };
  await Promise.all([env.HOME, env.TMPDIR, piHome, workspace].map(path => mkdir(path, { recursive: true })));
  const cursor = (action, clients = "cursor") => run("memorax-code", [action, "--clients", clients, "--home", env.MEMORAX_CODE_HOME,
    "--cursor-home", env.CURSOR_HOME, "--port", env.MEMORAX_CODE_BACKEND_PORT]);
  const settingsPath = join(piHome, "settings.json");
  const hooksPath = join(env.CURSOR_HOME, "hooks.json");
  const backendPath = join(env.MEMORAX_CODE_HOME, "runtime/backend/backend.pid.json");
  const discoveryHandlers = new Map();
  let discover;
  try {
    assert.equal((await cursor("start")).cursorAdapter.enabled, true);
    const hooks = await readFile(hooksPath);
    const backend = await readJson(backendPath);
    assert.ok(backend.instanceId);
    const checkCursor = async () => {
      const current = await readJson(backendPath);
      assert.equal(current.pid, backend.pid);
      assert.equal(current.instanceId, backend.instanceId);
      const health = await fetch(new URL("/health", backend.url), { signal: AbortSignal.timeout(5000) });
      assert.equal(health.ok, true);
      assert.equal((await health.json()).instanceId, backend.instanceId);
      assert.deepEqual(await readFile(hooksPath), hooks);
      assert.equal((await cursor("status")).summary.clients.cursor.ready, true);
      await assert.rejects(stat(stateDir), { code: "ENOENT" });
      assert.equal(requests.length, 0);
    };

    // Keep the default install check offline and independent of a native Pi install.
    // With a Pi entrypoint, let its package manager edit the isolated settings.
    const piCli = process.argv[3] && resolve(process.argv[3]);
    const register = async action => {
      if (piCli) {
        await exec(process.execPath, [piCli, action, pkg], {
          cwd: workspace, env: { ...env, PI_OFFLINE: "1", npm_config_offline: "true" }, timeout: 30_000,
        });
      } else {
        const packages = action === "install" ? [pkg] : [];
        await writeFile(settingsPath, JSON.stringify({ ...JSON.parse(settings), packages }));
      }
      const config = await readJson(settingsPath);
      assert.equal(config.theme, "dark");
      assert.equal(config.packages?.length ?? 0, action === "install" ? 1 : 0);
      await checkCursor();
      return config.packages?.[0];
    };
    await writeFile(settingsPath, settings);
    const source = resolve(piHome, await register("install"));
    assert.equal(await realpath(source), pkg);
    const { pi } = await readJson(join(source, "package.json"));
    const entry = await import(pathToFileURL(join(source, pi.extensions[0])).href);
    entry.default({
      on(name, callback) { discoveryHandlers.set(name, callback); },
      registerCommand(name, command) { discoveryHandlers.set(name, command); },
    });
    assert.equal(discoveryHandlers.size, 2);
    assert.ok(discoveryHandlers.has("memorax-work-status"));
    discover = discoveryHandlers.get("resources_discover");
    const { skillPaths } = discover();
    assert.deepEqual(skillPaths, [join(pkg, "lib/memorax-code-pi-adapter/skills/memorax-code/SKILL.md")]);
    assert.ok((await stat(skillPaths[0])).isFile());
    await checkCursor();
    await register("remove");
    console.log("Pi local discovery and removal preserved the running Backend and Cursor hooks.");

    // An explicit start replaces the managed client list. Keep Cursor selected
    // when adding Pi, then verify that stopping only Pi leaves Cursor ready.
    const combined = await cursor("start", "cursor,pi");
    assert.equal(combined.cursorAdapter.enabled, true);
    assert.equal(combined.piAdapter.enabled, true);
    const { clients } = (await cursor("status", "cursor,pi")).summary;
    assert.equal(clients.cursor.ready, true);
    assert.equal(clients.pi.ready, true);
    assert.equal((await lifecycle("stop")).ok, true);
    assert.equal((await cursor("status")).summary.clients.cursor.ready, true);
    console.log("Managed Cursor and Pi started together and Cursor remained ready after stopping Pi.");
  } finally {
    await cursor("stop", "cursor,pi");
  }
  await writeFile(settingsPath, settings);
  needsStop = true;
  const started = await lifecycle("start");
  assert.equal(started.piAdapter.enabled, true);
  assert.deepEqual(discover(), {});
  assert.equal((await lifecycle("status")).summary.clients.pi.ready, true);
  assert.equal((await run("memorax-code-pi", ["doctor"])).ok, true);
  const shell = await readJson(join(extension, "package.json"));
  assert.equal(shell.type, "module");
  assert.deepEqual(shell.pi.extensions, ["./index.mjs"]);
  assert.equal(shell.memoraxCode.owner, "memorax-code-pi-adapter");
  const state = await readJson(statePath);
  assert.equal(state.installPending, false);
  assert.equal(state.piHome, piHome);
  assert.equal(state.runtimePath, join(stateDir, "runtime", "generations", state.runtimeDigest, "src", "extension.mjs"));
  assert.equal(await readFile(join(piHome, "settings.json"), "utf8"), settings);
  const marker = await readJson(join(skill, ".memorax-code-package.json"));
  assert.equal(marker.version, 1);
  assert.equal(marker.owner, shell.memoraxCode.owner);
  assert.equal(marker.skillDigest, state.skillDigest);
  assert.equal(marker.memoraxCodeHome, env.MEMORAX_CODE_HOME);
  assert.equal(marker.memoraxCodeCommand, join(pkg, "bin", "memorax-code.mjs"));
  assert.deepEqual(await readFile(join(skill, "SKILL.md")),
    await readFile(join(pkg, "lib/memorax-code-codex-adapter/skills/memorax-code/SKILL.md")));

  const handlers = new Map();
  const loader = (await import(pathToFileURL(join(extension, "index.mjs")).href)).default;
  await loader({ on: (event, fn) => handlers.set(event, fn) });
  const sessionId = "synthetic-pi-session";
  const transcriptPath = join(workspace, "session.jsonl");
  let leaf = "00000001";
  const ctx = { cwd: workspace, hasUI: false, sessionManager: {
    getSessionId: () => sessionId, getCwd: () => workspace, getLeafId: () => leaf, getSessionFile: () => transcriptPath,
  } };
  const emit = (type, fields = {}) => handlers.get(type)({ type, ...fields }, ctx);
  await emit("session_start", { reason: "startup" });
  const prompt = "Explain the package smoke check.";
  const answer = "It exercised the installed extension.";
  await emit("input", { source: "interactive", text: prompt });
  await emit("before_agent_start", { messageType: "user", prompt, systemPrompt: "", systemPromptOptions: { sections: {} } });
  const now = Date.now();
  const assistant = { role: "assistant", stopReason: "stop", timestamp: now + 1,
    content: [{ type: "thinking", thinking: "private-smoke-thought" }, { type: "text", text: answer }] };
  const entries = [
    { type: "session", version: 3, id: sessionId, cwd: workspace },
    { type: "model_change", id: leaf, parentId: null, provider: "fixture", modelId: "fixture" },
    { type: "message", id: "00000002", parentId: leaf, message: { role: "user", content: prompt, timestamp: now } },
    { type: "message", id: "00000003", parentId: "00000002", message: assistant },
  ];
  await writeFile(transcriptPath, entries.map(entry => JSON.stringify({ timestamp: new Date(now).toISOString(), ...entry })).join("\n") + "\n");
  leaf = "00000003";
  await emit("turn_end", { message: assistant, messageEntryId: leaf });
  await emit("agent_settled", { aborted: false });
  for (let n = 0; requests.length === 0 && n < 100; n++) await delay(50);
  assert.deepEqual(requests.map(r => r.path), ["/v1/memories/add"]);
  assert.equal(requests[0].body.session_id, sessionId);
  assert.deepEqual(requests[0].body.messages.map(({ role, content }) => [role, content]), [["user", prompt], ["assistant", answer]]);
  assert.equal(JSON.stringify(requests[0].body).includes("session.jsonl"), false);
  assert.equal((await run("memorax-code-pi", ["status"])).runtimeObserved, true);
  await emit("session_shutdown", { reason: "quit" });

  assert.equal((await lifecycle("stop")).ok, true);
  needsStop = false;
  assert.equal((await readJson(statePath)).enabled, false);
  for (const path of [extension, skill]) await assert.rejects(stat(path), { code: "ENOENT" });
  await loader({ on() { assert.fail("disabled loader registered handlers"); } });
  assert.equal((await lifecycle("uninstall", "--no-npm-uninstall")).ok, true);
  await assert.rejects(stat(stateDir), { code: "ENOENT" });
  assert.equal(await readFile(join(piHome, "settings.json"), "utf8"), settings);
  console.log("Pi installed-package smoke passed: extension discovery, native QA writeback, doctor, stop and uninstall.");
} finally {
  try {
    if (needsStop) assert.equal((await lifecycle("stop")).ok, true);
  } finally {
    provider.closeAllConnections();
    await new Promise(done => provider.close(done));
    await rm(root, { recursive: true, force: true });
  }
}
