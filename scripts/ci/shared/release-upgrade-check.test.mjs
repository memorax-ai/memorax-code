import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { connect } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { previousRelease, parseUpgradeArgs, prepareUpgrade, runReleaseUpgrade } from "./release-upgrade-check.mjs";
import { cleanupTransition, verifyTransitionReplacement } from "./installed-transition-support.mjs";
import { candidateRegistry } from "./candidate-registry.mjs";
import { alive, assertPortFree, createContext, OS, requireCheck, terminate } from "./isolated-process-support.mjs";
const candidate = { schemaVersion: 1, candidateSha: "a".repeat(40), package: { name: "@memorax/memorax-code", version: "0.1.25" },
  previousRelease: { version: "0.1.24", tag: "v0.1.24", sha: "b".repeat(40) } };
test("release upgrade selects the exact previous formal release, never a fixed version", () => {
  assert.equal(previousRelease(candidate, "0.1.25", candidate.candidateSha), "0.1.24");
  for (const previous of [undefined, {}, { ...candidate.previousRelease, version: "0.1.25", tag: "v0.1.25" },
    { ...candidate.previousRelease, version: "0.1.24-rc.1" }, { ...candidate.previousRelease, tag: "latest" }]) {
    assert.throws(() => previousRelease({ ...candidate, previousRelease: previous }, "0.1.25", candidate.candidateSha));
  }
  assert.throws(() => previousRelease(candidate, "0.1.25", "c".repeat(40)), /UPGRADE_CANDIDATE_INVALID/);
});
test("initial releases require explicit empty verified history", () => {
  const initial = { ...candidate, previousRelease: null, notes: ["PREVIOUS_RELEASE_NOT_FOUND"], npm: { stableVersions: [] }, eligibility: { unconfirmed: [] } };
  assert.equal(previousRelease(initial, "0.1.25", candidate.candidateSha), null);
  for (const changed of [{ notes: [] }, { npm: {} }, { npm: { stableVersions: ["0.1.24"] } }, { eligibility: {} }, { eligibility: { unconfirmed: ["GIT_QUERY_FAILED"] } }]) {
    assert.throws(() => previousRelease({ ...initial, ...changed }, "0.1.25", candidate.candidateSha), /UPGRADE_PREVIOUS_RELEASE_UNCONFIRMED/);
  }
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "release-upgrade-test-"));
  const context = await createContext(root);
  t.after(async () => {
    for (const child of context.children) await terminate(child);
    await rm(root, { recursive: true, force: true });
  });
  return context;
}
test("the upgrade registry serves the candidate archive metadata, not the installed old version", async (t) => {
  const context = await fixture(t), staging = join(context.root, "staging"), tarball = join(context.root, "candidate.tgz");
  await mkdir(join(staging, "package"), { recursive: true });
  await writeFile(join(staging, "package/package.json"), JSON.stringify({ name: "@memorax/memorax-code", version: "1.2.3" }));
  await context.run("tar", ["-czf", tarball, "-C", staging, "package"]);
  await mkdir(context.packageRoot, { recursive: true });
  await writeFile(join(context.packageRoot, "package.json"), JSON.stringify({ name: "@memorax/memorax-code", version: "0.1.18" }));
  const close = await candidateRegistry(context, { tarball, expectedVersion: "1.2.3" });
  try {
    const url = (await readFile(context.env.npm_config_userconfig, "utf8")).trim().slice("@memorax:registry=".length);
    const response = await fetch(`${url}/@memorax%2fmemorax-code`);
    const metadata = await response.json();
    assert.equal(metadata["dist-tags"].latest, "1.2.3");
    assert.deepEqual(Object.keys(metadata.versions), ["1.2.3"]);
    assert.deepEqual(Buffer.from(await (await fetch(metadata.versions["1.2.3"].dist.tarball)).arrayBuffer()), await readFile(tarball));
    assert.equal((await fetch(`${url}/unrelated-package`)).status, 404);
    assert.equal((await fetch(`${url}/candidate.tgz`, { method: "POST" })).status, 405);
    await assert.rejects(candidateRegistry(context, { tarball, expectedVersion: "9.9.9" }), /UPGRADE_CANDIDATE_INVALID/);
  } finally { await close(); }
});
test("registry initialization failure closes the listener rather than leaking it", async (t) => {
  const context = await fixture(t), tarball = join(context.root, "bytes.tgz");
  await writeFile(tarball, "synthetic bytes");
  context.run = async () => ({ stdout: JSON.stringify({ name: "@memorax/memorax-code", version: "1.2.3" }) });
  context.env.npm_config_userconfig = join(context.root, "absent/npmrc");
  await assert.rejects(candidateRegistry(context, { tarball, expectedVersion: "1.2.3" }), { code: "ENOENT" });
  for (const port of context.ports) await assertPortFree(port);
});
test("registry cleanup closes an unfinished HTTP/1.1 keep-alive request without waiting for npm", async (t) => {
  const context = await fixture(t), tarball = join(context.root, "bytes.tgz");
  await writeFile(tarball, "synthetic bytes");
  context.run = async () => ({ stdout: JSON.stringify({ name: "@memorax/memorax-code", version: "1.2.3" }) });
  const close = await candidateRegistry(context, { tarball, expectedVersion: "1.2.3" });
  const url = new URL((await readFile(context.env.npm_config_userconfig, "utf8")).trim().slice("@memorax:registry=".length));
  const socket = connect({ host: url.hostname, port: Number(url.port) });
  let timer, socketError;
  socket.on("error", (error) => { socketError = error; });
  try {
    await once(socket, "connect");
    socket.write("GET /candidate.tgz HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n");
    await once(socket, "data");
    socket.write("GET /candidate.tgz HTTP/1.1\r\nHost: localhost\r\n");
    const disconnected = new Promise((done) => socket.once("close", done));
    await Promise.race([Promise.all([close(), disconnected]), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Registry cleanup hung on an open socket")), 3000);
    })]);
    assert.ok(!socketError || socketError.code === "ECONNRESET", "Forced HTTP cleanup may reset the unfinished request");
    await assertPortFree(Number(url.port));
  } finally { clearTimeout(timer); socket.destroy(); }
});

test("previous-release preparation forwards the explicit client pin environment", async () => {
  const env = { CLIENT_INTEGRITY: "pinned-integrity", CLIENT_SHASUM: "pinned-shasum" };
  const context = { prefix: "isolated-prefix", packageRoot: "isolated-package", env: { HOME: "isolated-home" } };
  const options = { client: "codex", clientVersion: "1.2.3", previousVersion: "0.1.24" };
  const calls = [];
  const prepare = runInNewContext(`(${prepareUpgrade.toString()})`, {
    installTransitionClient: async (...args) => { calls.push(args); },
    downloadNpm: async () => {}, readJson: async () => ({ version: options.previousVersion }),
    verifyTransitionClient: async () => {}, setupTransition: async () => "ready", join, requireCheck,
  });
  assert.equal(await prepare(context, options, env), "ready");
  assert.deepEqual(calls, [[context, options, env]]);
});

test("real previous-version upgrades use public version comparison without force", async () => {
  const bytes = Buffer.from("synthetic candidate"), calls = [], reports = [];
  const env = { CANDIDATE_SHA: candidate.candidateSha, PACKAGE_VERSION: candidate.package.version,
    PACKAGE_SHA256: createHash("sha256").update(bytes).digest("hex"), CLIENT_INTEGRITY: "pinned-integrity", CLIENT_SHASUM: "pinned-shasum" };
  const context = { product: async (args) => { calls.push([...args]); } };
  let preparedEnv, registryClosed = false, cleaned = false;
  const run = runInNewContext(`(${runReleaseUpgrade.toString()})`, {
    process, OS, Date, createHash, requireCheck, previousRelease, join, tmpdir,
    readJson: async () => candidate, readFile: async () => bytes, mkdtemp: async () => "isolated-fixture",
    createContext: async () => context,
    prepareUpgrade: async (_context, options, suppliedEnv) => { preparedEnv = suppliedEnv; assert.equal(options.previousVersion, "0.1.24"); return {}; },
    preservedState: async () => ({}), verifyTransitionReplacement: async () => {},
    candidateRegistry: async () => async () => { registryClosed = true; },
    cleanupTransition: async () => { cleaned = true; return true; },
    writeNativeReport: (_path, report) => { reports.push(structuredClone(report)); },
  });
  assert.equal(await run({ scope: "client", client: "codex", clientVersion: "1.2.3" }, env), 0);
  assert.deepEqual(calls, [["update", "--latest"]]);
  assert.equal(preparedEnv, env);
  assert.equal(registryClosed && cleaned, true);
  assert.equal(reports.at(-1).firstFailure, null);
  assert.equal(reports.at(-1).cleanupConfirmed, true);
});
test("failed product stop does not skip owned-process and port cleanup", async (t) => {
  const context = await fixture(t);
  const pending = context.start(process.execPath, ["-e", "process.stdout.write('ready');setInterval(() => {}, 1000)"], { timeoutMs: 10000 });
  await new Promise((done, reject) => { pending.child.stdout.once("data", done); pending.child.once("error", reject); });
  await mkdir(join(context.packageRoot, "bin"), { recursive: true });
  await writeFile(context.entrypoint, "synthetic entrypoint");
  context.product = async () => { throw new Error("SYNTHETIC_STOP_FAILURE"); };
  assert.equal(await cleanupTransition(context), false);
  assert.equal(alive(pending.child.pid), false);
  for (const port of context.ports) await assertPortFree(port);
  await assert.rejects(readFile(join(context.root, "npmrc")), { code: "ENOENT" });
  await pending.result;
});
test("upgrade arguments keep platform/client scopes distinct and reject unknown flags", () => {
  const base = ["--candidate", "record.json", "--tarball", "candidate.tgz", "--report", "report.json"];
  assert.equal(parseUpgradeArgs([...base, "--scope", "platform"]).scope, "platform");
  assert.equal(parseUpgradeArgs([...base, "--scope", "client", "--client", "codex", "--client-version", "1.2.3"]).client, "codex");
  for (const suffix of [["--scope", "client"], ["--scope", "platform", "--client", "codex"], ["--scope", "other"], ["--unknown", "true"]]) {
    assert.throws(() => parseUpgradeArgs([...base, ...suffix]), /UPGRADE_ARGUMENTS_INVALID/);
  }
});

test("Codex cross-version replacement verifies upgraded durable Hook runtime while keeping the trusted plugin shell", async (t) => {
  const context = await fixture(t);
  const packages = new URL("../../../packages/ts/", import.meta.url);
  for (const name of ["adapter-common", "codex-adapter", "claude-adapter"]) {
    for (const dir of name === "adapter-common" ? ["src"] : ["src", "runtime-hooks"]) {
      await cp(new URL(`memorax-code-${name}/${dir}`, packages), join(context.packageRoot, `lib/memorax-code-${name}/${dir}`), { recursive: true });
    }
  }
  await writeFile(join(context.packageRoot, "package.json"), JSON.stringify({ name: "@memorax/memorax-code", version: "0.1.25" }));
  const skillsRoot = join(context.env.CODEX_HOME, "plugins/cache/memorax-code/memorax-code-codex-adapter/0.1.24/skills");
  await mkdir(join(skillsRoot, "../.codex-plugin"), { recursive: true });
  await writeFile(join(skillsRoot, "../.codex-plugin/plugin.json"), JSON.stringify({ name: "memorax-code-codex-adapter", version: "0.1.24" }));
  await mkdir(join(context.env.MEMORAX_CODE_HOME, "runtime/backend"), { recursive: true });
  const server = createHttpServer((_request, response) => response.writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ ok: true, service: "memorax-code-backend", instanceId: "after-id" })));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
  context.port = server.address().port;
  const before = { pid: process.pid, instanceId: "before-id", url: `http://127.0.0.1:${context.port}`, startedAt: "2026-01-01T00:00:00.000Z" };
  const after = { pid: process.pid, instanceId: "after-id", url: `http://127.0.0.1:${context.port}`, startedAt: "2026-01-01T00:01:00.000Z" };
  await writeFile(context.statePath(), JSON.stringify(after));
  const saved = { config: Buffer.from("[clients]\ncodex = true\n"), memory: Buffer.from("retained\n"), memoryPath: join(context.env.MEMORAX_CODE_HOME, "memory.md") };
  await writeFile(join(context.env.MEMORAX_CODE_HOME, "config.toml"), saved.config);
  await writeFile(saved.memoryPath, saved.memory);
  context.product = async () => ({ stdout: JSON.stringify({ ok: true, backend: { ok: true }, codexAdapter: { ok: true, enabled: true, codexSkills: { rootPath: skillsRoot } } }) });

  const { prepareClientHookRuntimeGeneration } = await import(new URL("../../../packages/ts/memorax-code-adapter-common/src/hooks/hook-runtime-generation.mjs", import.meta.url));
  await writeFile(join(context.packageRoot, "package.json"), JSON.stringify({ name: "@memorax/memorax-code", version: "0.1.24" }));
  prepareClientHookRuntimeGeneration({ packageRoot: context.packageRoot, memoraxCodeHome: context.env.MEMORAX_CODE_HOME });
  await writeFile(join(context.packageRoot, "package.json"), JSON.stringify({ name: "@memorax/memorax-code", version: "0.1.25" }));
  await assert.rejects(verifyTransitionReplacement(context, { client: "codex", expectedVersion: "0.1.25" }, before, saved));

  prepareClientHookRuntimeGeneration({ packageRoot: context.packageRoot, memoraxCodeHome: context.env.MEMORAX_CODE_HOME });
  await verifyTransitionReplacement(context, { client: "codex", expectedVersion: "0.1.25" }, before, saved);
});
