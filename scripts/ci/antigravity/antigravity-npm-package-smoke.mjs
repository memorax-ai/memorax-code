#!/usr/bin/env node
import assert from "node:assert/strict";
import { exec, execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

assert.ok(process.argv[2], "Usage: node scripts/ci/antigravity/antigravity-npm-package-smoke.mjs PACKAGE_ROOT");
const packageRoot = resolve(process.argv[2]);
const bin = (name) => join(packageRoot, "bin", name + ".mjs");
const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
assert.equal(manifest.bin["memorax-code-antigravity"], "bin/memorax-code-antigravity.mjs");

const root = await realpath(await mkdtemp(join(tmpdir(), "memorax antigravity smoke-")));
const home = join(root, "user");
const stateHome = join(root, "state");
const antigravityHome = join(home, ".gemini", "config");
const conversationId = "synthetic-installed-turn";
const workspace = join(root, "fixture workspace");
const logs = join(home, ".gemini", "antigravity-cli", "brain", conversationId, ".system_generated", "logs");
const transcriptPath = join(logs, "transcript.jsonl");
const requests = [];
const provider = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  requests.push({ path: request.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ success: true, data: { task_id: "fixture-add", status: "completed" } }));
});
const listen = (server) => new Promise((accept, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => accept(server.address().port));
});
const providerPort = await listen(provider);
const backendPortReservation = createServer();
const port = await listen(backendPortReservation);
await new Promise((accept) => backendPortReservation.close(accept));
const env = {
  HOME: home, USERPROFILE: home, TMP: root, TEMP: root, TMPDIR: root,
  APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
  PATH: [dirname(process.execPath), ...(process.platform === "win32"
    ? [join(process.env.SystemRoot, "System32")] : ["/usr/bin", "/bin"])].join(delimiter),
  ...(process.platform === "win32" ? {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT,
  } : {}),
  MEMORAX_CODE_HOME: stateHome, ANTIGRAVITY_CONFIG_DIR: antigravityHome, GEMINI_CLI_HOME: home,
  MEMORAX_CODE_AUTO_UPDATE: "false", MEMORAX_CODE_INSTALL_WATCHDOG: "0",
  MEMORAX_CODE_BACKEND_PORT: String(port), MEMORAX_CODE_ANTIGRAVITY_ENSURE_BACKEND: "false",
  MEMORAX_CODE_MEMORAX_ENDPOINT: `http://127.0.0.1:${providerPort}`,
  MEMORAX_CODE_MEMORAX_USER_ID: "fixture-user", MEMORAX_CODE_MEMORAX_API_KEY: "fixture-key",
  MEMORAX_CODE_JEV_ENABLED: "false", MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED: "true",
  MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_ENABLED: "false", MEMORAX_CODE_MEMORY_WRITEBACK_CHUNK_ENABLED: "false",
};
const options = { env, cwd: workspace, timeout: 30_000, encoding: "utf8" };
const node = promisify(execFile);
const shell = promisify(exec);
const cli = async (name, args) =>
  JSON.parse((await node(process.execPath, [bin(name), ...args, "--json"], options)).stdout);
const lifecycle = (action, ...extra) => cli("memorax-code", [action, "--clients", "antigravity", "--home", stateHome,
  "--antigravity-home", antigravityHome, "--port", String(port), ...extra]);
const topLevelHooksPath = join(antigravityHome, "hooks.json");
const pluginDir = join(antigravityHome, "plugins", "memorax-code");
const pluginHooksPath = join(pluginDir, "hooks.json");
const userHooks = { "post-compact-rehydrate": { enabled: true, PreInvocation: [{ type: "command", command: "fixture-user-hook", timeout: 10 }] } };
let needsStop = false;
try {
  await Promise.all([antigravityHome, workspace, logs].map(path => mkdir(path, { recursive: true })));
  await writeFile(topLevelHooksPath, JSON.stringify(userHooks));
  needsStop = true;
  const started = await lifecycle("start");
  assert.equal(started.ok, true);
  assert.equal(started.antigravityAdapter.enabled, true);
  assert.equal(started.antigravityAdapter.antigravityPlugin.status, "installed");
  assert.deepEqual(JSON.parse(await readFile(topLevelHooksPath, "utf8")), userHooks);
  const hooks = JSON.parse(await readFile(pluginHooksPath, "utf8"));
  const bundle = hooks["memorax-code"];
  assert.deepEqual(Object.keys(bundle).sort(), ["PreInvocation", "SessionStart", "Stop", "enabled"]);
  assert.equal(bundle.enabled, true);
  const skill = join(pluginDir, "skills", "memorax-code");
  const agent = join(pluginDir, "agents", "memorax-repo-memory.md");
  const lib = join(packageRoot, "lib");
  assert.deepEqual(
    JSON.parse(await readFile(join(pluginDir, "plugin.json"), "utf8")),
    JSON.parse(await readFile(join(lib, "memorax-code-antigravity-adapter", "plugin.json"), "utf8")),
  );
  assert.deepEqual(
    await readFile(join(pluginDir, "assets", "logo.png")),
    await readFile(join(lib, "memorax-code-antigravity-adapter", "assets", "logo.png")),
  );
  assert.deepEqual(await readFile(join(skill, "SKILL.md")),
    await readFile(join(lib, "memorax-code-codex-adapter", "skills", "memorax-code", "SKILL.md")));
  assert.deepEqual(await readFile(agent), await readFile(join(lib, "memorax-code-antigravity-adapter", "agents", "memorax-repo-memory.md")));
  await assert.rejects(stat(join(antigravityHome, "config.json")), { code: "ENOENT" });

  const hook = async (event, extra = {}) => {
    assert.equal(bundle[event].length, 1);
    const command = shell(bundle[event][0].command, options);
    command.child.stdin.end(JSON.stringify({ conversationId, hookEventName: event,
      workspacePaths: [workspace], cwd: workspace, transcriptPath, ...extra }));
    return JSON.parse((await command).stdout);
  };
  const prompt = "Remember this synthetic package check.";
  const answer = "The installed Hook read this native answer.";
  const line = (step_index, type, source, content) => JSON.stringify({ step_index, type, source, status: "DONE", content }) + "\n";
  await writeFile(transcriptPath, line(0, "USER_INPUT", "USER_EXPLICIT", `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`));
  assert.deepEqual(await hook("SessionStart"), {});
  await hook("PreInvocation", { lastUserInput: prompt });
  assert.deepEqual(await hook("PreInvocation", { lastUserInput: prompt }), {});
  await appendFile(transcriptPath, line(1, "PLANNER_RESPONSE", "MODEL", answer));
  assert.deepEqual(await hook("Stop", { terminationReason: "NO_TOOL_CALL" }), { decision: "stop" });
  for (let attempt = 0; requests.length === 0 && attempt < 100; attempt++) await delay(50);
  assert.deepEqual(requests.map(({ path }) => path), ["/v1/memories/add"]);
  assert.deepEqual(requests[0].body.messages.map(({ role, content }) => [role, content]),
    [["user", prompt], ["assistant", answer]]);
  assert.equal(JSON.stringify(requests[0].body).includes(root), false);
  assert.equal((await cli("memorax-code-antigravity", ["status"])).antigravityHooks.runtimeObserved, true);

  assert.equal((await lifecycle("stop")).ok, true);
  needsStop = false;
  assert.deepEqual(JSON.parse(await readFile(topLevelHooksPath, "utf8")), userHooks);
  assert.deepEqual(JSON.parse(await readFile(pluginHooksPath, "utf8")), {});
  const removed = await lifecycle("uninstall", "--no-npm-uninstall");
  assert.equal(removed.antigravityPlugin.ok, true);
  assert.equal(removed.npmPackageRemoval.skipped, true);
  assert.deepEqual(JSON.parse(await readFile(topLevelHooksPath, "utf8")), userHooks);
  for (const path of [pluginDir, skill, agent, join(stateHome, "adapters", "antigravity"), join(antigravityHome, "config.json")]) {
    await assert.rejects(stat(path), { code: "ENOENT" });
  }
  console.log("Antigravity installed-package smoke passed: native turn writeback, status, stop and uninstall.");
} finally {
  provider.closeAllConnections();
  await new Promise((accept) => provider.close(accept));
  if (needsStop) assert.equal((await lifecycle("stop")).ok, true);
  await rm(root, { recursive: true, force: true });
}
