import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parseActiveTransitionArgs, runActiveTransition, startForegroundFixture, stopActiveIntegration, updateActiveIntegration } from "./active-client-transition-check.mjs";
import { assertPreservedState, cleanupTransition, installTransitionClient, preservedState, verifyTransitionReplacement } from "./installed-transition-support.mjs";
import { alive, assertPortFree, createContext, OS, readJson, requireCheck, terminate } from "./isolated-process-support.mjs";
import { writeNativeReport } from "./native-acceptance-report.mjs";
import { validateReport, verifyResults } from "./acceptance-result.mjs";
import { expectedL2, planL2 } from "./l2-plan.mjs";

const source = { CANDIDATE_SHA: "a".repeat(40), PACKAGE_SHA256: "b".repeat(64), PACKAGE_ARTIFACT_NAME: "candidate",
  ACCEPTANCE_RUN_ID: "123", ACCEPTANCE_ATTEMPT: "2", PACKAGE_VERSION: "1.2.3" };
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "active-transition-test-")), context = await createContext(root);
  context.detachedFixtures = new Set();
  t.after(async () => {
    for (const child of context.detachedFixtures) await terminate(child);
    for (const child of context.children) await terminate(child);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });
  await mkdir(join(context.packageRoot, "bin"), { recursive: true });
  await writeFile(context.entrypoint, "synthetic entrypoint, never executed");
  await mkdir(context.env.MEMORAX_CODE_HOME, { recursive: true });
  await writeFile(join(context.env.MEMORAX_CODE_HOME, "config.toml"), "synthetic saved account/configuration\r\n", { mode: 0o600 });
  return context;
}

// A synthetic Backend with a real process, listening socket and PID record.
// Tests control only its product-command stub, never publish native evidence.
async function backend(context, instanceId) {
  await mkdir(dirname(context.statePath()), { recursive: true });
  const pending = context.start(process.execPath, ["-e", `
    const fs = require('node:fs'), http = require('node:http');
    const [port, file, instanceId] = process.argv.slice(1);
    const server = http.createServer((_req, response) => {
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ok:true, service:'memorax-code-backend', instanceId:state.instanceId}));
    });
    server.listen(Number(port), '127.0.0.1', () => {
      fs.writeFileSync(file, JSON.stringify({pid:process.pid, instanceId, url:'http://127.0.0.1:'+port}));
      process.stdout.write('ready');
    });
  `, String(context.port), context.statePath(), instanceId], { timeoutMs: 30000 });
  await new Promise((done, reject) => { pending.child.stdout.once("data", done); pending.result.then(() => reject(new Error("fixture exited")), reject); });
  return pending.child;
}
const response = (value) => ({ stdout: JSON.stringify(value) });

test("active transitions require one supported pinned client and reject ambiguous arguments", () => {
  const base = ["--tarball", "candidate.tgz", "--report", "result.json", "--client", "codex", "--client-version", "1.2.3"];
  assert.equal(parseActiveTransitionArgs(base).client, "codex");
  for (const args of [[], base.slice(0, -2), [...base, "--profile", "probe"], [...base, "--client", "claude"],
    base.map((v) => v === "codex" ? "workbuddy" : v), base.map((v) => v === "1.2.3" ? "latest" : v)]) {
    assert.throws(() => parseActiveTransitionArgs(args), /ACTIVE_TRANSITION_ARGUMENTS_INVALID/);
  }
});

test("transition client installation requires frozen integrity and shasum before any download", async (t) => {
  const context = await fixture(t);
  await assert.rejects(installTransitionClient(context, { client: "codex", clientVersion: "1.2.3" }, {}), /TRANSITION_CLIENT_SOURCE_MISSING/);
  assert.equal(context.children.size, 0);
  assert.equal(context.env.OPENAI_API_KEY, undefined);
  assert.equal(context.env.ANTHROPIC_API_KEY, undefined);
  for (const name of ["HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "MEMORAX_CODE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "OPENCODE_CONFIG_DIR", "CODEBUDDY_HOME", "npm_config_prefix", "npm_config_cache"]) {
    assert.ok(context.env[name].startsWith(context.root), name);
  }
});

for (const client of ["codex", "claude", "opencode", "codebuddy"]) test(`${client}: product stop disables the integration and leaves foreground cleanup to the fixture`, async (t) => {
  const context = await fixture(t), saved = await preservedState(context);
  const managed = await backend(context, "initial"), foreground = await startForegroundFixture(context);
  let enabled = true;
  context.product = async ([action, ...args]) => {
    assert.deepEqual(args, ["--clients", client, "--json"]);
    if (action === "stop") { await terminate(managed); await rm(context.statePath(), { force: true }); enabled = false; }
    return response({ ok: action === "stop" || enabled, backend: { ok: action === "stop" || enabled }, [`${client}Adapter`]: { ok: true, enabled } });
  };
  await stopActiveIntegration(context, client, saved);
  assert.equal(alive(managed.pid), false);
  assert.equal(existsSync(context.statePath()), false);
  assert.equal(alive(foreground.pid), true);
  assert.equal(await cleanupTransition(context, { client }), true);
  assert.equal(alive(foreground.pid), false);
  await assertPortFree(context.port);
});

test("a successful stop response cannot hide an enabled adapter or retained PID record", async (t) => {
  const context = await fixture(t), saved = await preservedState(context), managed = await backend(context, "initial");
  let disabled = false;
  context.product = async ([action]) => {
    if (action === "stop" && disabled) await terminate(managed);
    return response({ ok: true, backend: { ok: true }, codexAdapter: { ok: true, enabled: action === "stop" ? !disabled : true } });
  };
  await assert.rejects(stopActiveIntegration(context, "codex", saved), /ACTIVE_TRANSITION_ADAPTER_NOT_DISABLED/);
  disabled = true;
  await assert.rejects(stopActiveIntegration(context, "codex", saved), /ACTIVE_TRANSITION_PID_STATE_RETAINED/);
});

async function candidateState(context) {
  const adapter = join(context.packageRoot, "lib/memorax-code-codebuddy-adapter");
  await mkdir(adapter, { recursive: true });
  await writeFile(join(context.packageRoot, "package.json"), JSON.stringify({ version: "1.2.3" }));
  const manifest = join(context.env.CODEBUDDY_HOME, "plugins/cache/memorax-code-local/memorax-code-codebuddy-adapter/1.2.3/.codebuddy-plugin/plugin.json");
  await mkdir(dirname(manifest), { recursive: true });
  await writeFile(manifest, JSON.stringify({ version: "1.2.3" }));
}

test("live update restarts a ready selected integration, replaces the Backend and preserves saved state", async (t) => {
  const context = await fixture(t), saved = await preservedState(context), foreground = await startForegroundFixture(context);
  await candidateState(context);
  const actions = []; let managed, before;
  context.product = async (args) => {
    actions.push(args);
    if (args[0] === "start") { managed = await backend(context, "before-update"); before = await readJson(context.statePath()); }
    if (args[0] === "update") {
      await terminate(managed);
      managed = await backend(context, "after-update");
    }
    return response({ ok: true, backend: { ok: true }, codebuddyAdapter: { ok: true, enabled: true } });
  };
  await updateActiveIntegration(context, { client: "codebuddy", expectedVersion: "1.2.3" }, saved);
  assert.deepEqual(actions, [["start", "--clients", "codebuddy", "--json"], ["status", "--clients", "codebuddy", "--json"],
    ["update", "--latest", "--force"], ["status", "--clients", "codebuddy", "--json"]]);
  assert.equal(alive(before.pid), false);
  assert.equal(alive(foreground.pid), true);
  assert.notEqual((await readJson(context.statePath())).instanceId, before.instanceId);
});

test("replacement accepts PID reuse only with a different healthy instance and rejects uncleared transition state", async (t) => {
  const context = await fixture(t), saved = await preservedState(context);
  await candidateState(context);
  await backend(context, "new-instance");
  context.product = async () => response({ ok: true, backend: { ok: true }, codebuddyAdapter: { ok: true, enabled: true } });
  const current = await readJson(context.statePath()), before = { ...current, instanceId: "old-instance" };
  const options = { client: "codebuddy", expectedVersion: "1.2.3" };
  await verifyTransitionReplacement(context, options, before, saved);
  await assert.rejects(verifyTransitionReplacement(context, options, current, saved), /BACKEND_REPLACEMENT_INSTANCE_UNCHANGED/);
  const transition = join(context.env.MEMORAX_CODE_HOME, "runtime/install/package-transition.json");
  await mkdir(dirname(transition), { recursive: true }); await writeFile(transition, "{}");
  await assert.rejects(verifyTransitionReplacement(context, options, before, saved), /UPGRADE_TRANSITION_NOT_CLEARED/);
  await rm(transition);
  context.product = async () => response({ ok: true, backend: { ok: true }, codebuddyAdapter: { ok: true, enabled: false } });
  await assert.rejects(verifyTransitionReplacement(context, options, before, saved), /UPGRADE_CLIENT_REGISTRATION_NOT_READY/);
});

test("saved account/configuration and personal memory must remain byte-for-byte intact", async (t) => {
  const context = await fixture(t), saved = await preservedState(context);
  await writeFile(saved.memoryPath, "changed");
  await assert.rejects(assertPreservedState(context, saved), { code: "ERR_ASSERTION" });
  await writeFile(saved.memoryPath, saved.memory);
  await writeFile(join(context.env.MEMORAX_CODE_HOME, "config.toml"), "account lost");
  await assert.rejects(assertPreservedState(context, saved), { code: "ERR_ASSERTION" });
});

test("failed product shutdown still terminates fixture processes and never confirms cleanup", async (t) => {
  const context = await fixture(t), foreground = await startForegroundFixture(context);
  context.product = async () => { throw new Error("synthetic failure"); };
  assert.equal(await cleanupTransition(context, { client: "codex", ephemeral: true, env: { GITHUB_ACTIONS: "true" } }), false);
  assert.equal(alive(foreground.pid), false);
  assert.equal(existsSync(context.root), false);
  await assertPortFree(context.port);
});

async function detachedBackend(context, outsidePrefix = false) {
  const entrypoint = join(outsidePrefix ? context.root : context.packageRoot, "lib/memorax-code-backend/dist/service-entrypoint.js");
  await mkdir(dirname(entrypoint), { recursive: true });
  await mkdir(dirname(context.statePath()), { recursive: true });
  await writeFile(entrypoint, `
    const fs = require('node:fs'), http = require('node:http');
    const [, instanceId, port, file] = process.argv.slice(2);
    const server = http.createServer((_request, response) => response.end('synthetic backend'));
    server.listen(Number(port), '127.0.0.1', () => {
      fs.writeFileSync(file, JSON.stringify({version:1, pid:process.pid, instanceId, url:'http://127.0.0.1:'+port}));
      process.stdout.write('ready');
    });
  `);
  const child = spawn(process.execPath, [entrypoint, "--memorax-code-backend-instance", "detached-fixture", String(context.port), context.statePath()],
    { env: context.env, cwd: context.workspace, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  context.detachedFixtures.add(child);
  await new Promise((done, reject) => { child.stdout.once("data", done); child.once("error", reject); child.once("exit", () => reject(new Error("fixture exited"))); });
  assert.equal(context.children.has(child), false, "The fixture Backend is detached from the tracked command launcher");
  return child;
}

test("failed product stop recovers a detached Backend only after verifying its installed path and instance", async (t) => {
  const context = await fixture(t), managed = await detachedBackend(context);
  context.product = async () => { throw new Error("synthetic stop failure"); };
  assert.equal(await cleanupTransition(context, { client: "codex" }), false, "Fallback cleanup must not erase the product shutdown failure");
  assert.equal(alive(managed.pid), false);
  await assertPortFree(context.port);
  assert.equal(existsSync(context.root), false, "Verified process and port exit permits fixture removal");
});

for (const mismatch of ["instance", "instance-case", "path"]) test(`unverified detached Backend ${mismatch} preserves identity records and is never signalled`, async (t) => {
  const context = await fixture(t), managed = await detachedBackend(context, mismatch === "path");
  if (mismatch !== "path") await writeFile(context.statePath(), JSON.stringify({ ...await readJson(context.statePath()),
    instanceId: mismatch === "instance" ? "foreign-instance" : "DETACHED-FIXTURE" }));
  context.product = async () => { throw new Error("synthetic stop failure"); };
  assert.equal(await cleanupTransition(context, { client: "codex" }), false);
  assert.equal(alive(managed.pid), true, "Only a command whose path and instance match the fixture may be signalled");
  assert.equal(existsSync(context.root), true);
  assert.equal((await readJson(context.statePath())).pid, managed.pid);
});

test("a lingering listener fails cleanup even on an ephemeral CI runner", async (t) => {
  const context = await fixture(t), listener = createServer();
  await new Promise((done) => listener.listen(context.port, "127.0.0.1", done));
  t.after(() => new Promise((done) => listener.close(done)));
  context.product = async () => response({ ok: true });
  assert.equal(await cleanupTransition(context, { client: "codex", ephemeral: true, env: { GITHUB_ACTIONS: "true" } }), false);
  assert.equal(existsSync(context.root), true, "Recovery state must survive a lingering listener");
});

test("candidate rejection persists a sanitized failed unified report without installing anything", async (t) => {
  const context = await fixture(t), tarball = join(context.root, "candidate.tgz"), reportPath = join(context.root, "report.json");
  await writeFile(tarball, "synthetic invalid archive");
  assert.equal(await runActiveTransition({ client: "codex", clientVersion: "1.2.3", tarball, reportPath }, source), 1);
  const report = validateReport(JSON.parse(await readFile(reportPath, "utf8")));
  assert.equal(report.status, "failed"); assert.equal(report.profile, "active-transition"); assert.equal(report.layer, "L2");
  assert.equal(report.actualVersion, null); assert.equal(report.firstFailure.code, "ACTIVE_TRANSITION_PACKAGE_MISMATCH");
  assert.equal(report.cleanupConfirmed, true);
  assert.equal(JSON.stringify(report).includes(context.root), false);
});

test("a report-write error is not attributed to a completed functional check", async (t) => {
  const context = await fixture(t), tarball = join(context.root, "candidate.tgz"), reportPath = join(context.root, "report.json");
  const bytes = Buffer.from("synthetic candidate"); await writeFile(tarball, bytes);
  let writes = 0;
  const run = runInNewContext(`(${runActiveTransition.toString()})`, {
    process, OS, Date, readFile, requireCheck, createHash,
    writeNativeReport: (...args) => {
      if (++writes === 2) throw Object.assign(new Error("synthetic write failure"), { code: "EIO" });
      return writeNativeReport(...args);
    },
  });
  assert.equal(await run({ client: "codex", clientVersion: "1.2.3", tarball, reportPath },
    { ...source, PACKAGE_SHA256: createHash("sha256").update(bytes).digest("hex") }), 1);
  const report = validateReport(await readJson(reportPath));
  assert.equal(writes, 3);
  assert.equal(report.firstFailure.stage, "report_write");
  assert.equal(report.firstFailure.code, "EIO");
  assert.equal(report.checks.find((check) => check.stage === "candidate").status, "passed");
  assert.equal(report.checks.some((check) => check.stage === report.firstFailure.stage && check.status === "passed"), false);
});

test("active result aggregation accepts partial reruns but never falls back from a newer failed report", () => {
  const rows = planL2(["codex"]).active.include, expected = expectedL2(rows, source);
  const provenance = Object.fromEntries(Object.entries(expected).filter(([key]) => key !== "units"));
  const make = (unit, attempt, passed = true) => ({ ...provenance, ...unit, attempt,
    actualVersion: unit.expectedVersion, status: passed ? "passed" : "failed", cleanupConfirmed: true, durationMs: 1, checks: [{ stage: "transition", status: passed ? "passed" : "failed", durationMs: 1, code: passed ? "OK" : "FAILED" }],
    firstFailure: passed ? null : { stage: "product_owned_stop", code: "ACTIVE_TRANSITION_STOP_FAILED", message: "Check failed." } });
  const reports = [make(expected.units[0], 1), make(expected.units[1], 1, false), make(expected.units[1], 2)];
  assert.equal(verifyResults(expected, reports).ok, true);
  assert.equal(verifyResults(expected, [...reports, make(expected.units[0], 2, false)]).ok, false);
});
