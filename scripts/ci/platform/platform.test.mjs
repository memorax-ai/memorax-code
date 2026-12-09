import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { alive, createContext, isolatedEnv, launch, removeFixture, terminate } from "./platform-support.mjs";
import { cleanupPlatform, parseOptions } from "./platform-lifecycle-check.mjs";
import { downloadNpm } from "./platform-npm-download.mjs";
import { platformExpected, platformMatrix } from "./platform-plan.mjs";
import { posixQuote, powershellQuote, shellInvocation } from "./platform-hooks.mjs";
import { readNodeVersions } from "../shared/client-acceptance.mjs";

test("L1 plans exactly three current-OS Node 24 units and the product Node 20 floor", () => {
  const matrix = platformMatrix(), versions = readNodeVersions();
  assert.deepEqual(matrix.include.map((c) => [c.os, c.node, c.nodeVersion]), [
    ["ubuntu-24.04", "24", versions["24"]], ["macos-15", "24", versions["24"]], ["windows-2025", "24", versions["24"]], ["ubuntu-24.04", "20", versions["20"]],
  ]);
  const source = { candidateSha: "a".repeat(40), packageSha256: "b".repeat(64), packageArtifactName: "candidate", runId: "1", attempt: 1 };
  const manifest = platformExpected(source, "0.1.25", matrix);
  assert.equal(manifest.units.length, 4); assert.ok(manifest.units.every((unit) => unit.layer === "L1" && unit.target === "platform"));
});
test("L1 isolates all client command sources, homes and npm state without inheriting credentials", () => {
  const root = process.platform === "win32" ? "C:\\fixture 空间" : "/tmp/fixture 空间";
  const env = isolatedEnv(root, 12345);
  for (const field of ["HOME", "USERPROFILE", "MEMORAX_CODE_HOME", "CODEX_HOME", "DSH_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_HOME", "OPENCODE_CONFIG_DIR", "CODEBUDDY_HOME", "WORKBUDDY_HOME", "TRAE_HOME", "CURSOR_HOME", "QODER_CONFIG_DIR", "ANTIGRAVITY_CONFIG_DIR", "GEMINI_CLI_HOME", "PI_CODING_AGENT_DIR", "npm_config_prefix", "npm_config_cache", "npm_config_userconfig", "TMPDIR"])
    assert.ok(env[field].startsWith(root), field);
  assert.equal(env.GH_TOKEN, undefined); assert.equal(env.NODE_OPTIONS, undefined); assert.equal(env.MEMORAX_CODE_BACKEND_PORT, "12345");
  assert.equal(env.MEMORAX_CODE_CODEX_COMMAND, join(root, "absent-client"));
});
test("consumer arguments require explicit immutable provenance", () => {
  const env = { PACKAGE_VERSION: "0.1.25", CANDIDATE_SHA: "a".repeat(40), PACKAGE_SHA256: "b".repeat(64), PACKAGE_ARTIFACT_NAME: "candidate", ACCEPTANCE_RUN_ID: "1", ACCEPTANCE_ATTEMPT: "1" };
  assert.equal(parseOptions(["--tarball", "candidate.tgz", "--output", "report.json"], env).source.attempt, 1);
  for (const args of [[], ["--tarball", "a"], ["--tarball", "a", "--output", "b", "--unknown", "c"], ["--tarball", "a", "--output", "b", "--output", "c"]]) assert.throws(() => parseOptions(args, env));
  assert.throws(() => parseOptions(["--tarball", "a", "--output", "b"], { ...env, PACKAGE_SHA256: "bad" }));
  assert.throws(() => parseOptions(["--tarball", "a", "--output", "b"], { ...env, ACCEPTANCE_OS: "wrong-os" }));
  assert.equal(parseOptions(["--tarball", "a", "--output", "b"], env).unit.os, process.platform);
});
test("the fake host preserves POSIX and Windows hook quoting and stdin dispatch", () => {
  assert.equal(posixQuote("a'b 空间"), "'a'\\''b 空间'"); assert.equal(powershellQuote("a'b 空间"), "'a''b 空间'");
  const env = { SystemRoot: "C:\\Windows", PLUGIN_ROOT: "C:\\fixture 空间\\plugin" };
  assert.deepEqual(shellInvocation({ command: 'node "$PLUGIN_ROOT/hook.mjs"' }, {}, "darwin"), { file: "/bin/sh", args: ["-c", 'node "$PLUGIN_ROOT/hook.mjs"'] });
  const cmd = shellInvocation({ command: 'node "${PLUGIN_ROOT}/hook.mjs"' }, env, "win32");
  assert.equal(cmd.args.at(-1), '"node "C:/fixture 空间/plugin/hook.mjs""'); assert.equal(cmd.windowsVerbatimArguments, true);
  const powershell = shellInvocation({ command: "C:/Node 空间/node.exe", args: ["C:/Hook's/hook.mjs", "marker"] }, env, "win32");
  assert.equal(powershell.args.at(-1), "& 'C:/Node 空间/node.exe' 'C:/Hook''s/hook.mjs' 'marker'; exit $LASTEXITCODE");
});
test("the consumer uses the actual installed readers and real npm, never build/pack or synthetic Windows success", async () => {
  const lifecycle = await readFile(new URL("platform-lifecycle.mjs", import.meta.url), "utf8");
  const storage = await readFile(new URL("platform-storage.mjs", import.meta.url), "utf8");
  const runner = await readFile(new URL("platform-lifecycle-check.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(lifecycle + runner, /npm (?:pack|run build)|make npm-package/);
  assert.match(storage, /memorax-code-backend\/dist\/clients\/cursor\/database-snapshot\.js/);
  assert.match(storage, /memorax-code-backend\/dist\/clients\/claude\/transcript-turn\.js/);
  assert.match(runner, /await context\.check\("interrupted_install_recovery"/);
  assert.match(lifecycle, /shellInvocation\(\{ command: `"\$\{shim\}" \$\{action\}/);
  assert.match(lifecycle, /validate-windows-e2e-report\.mjs/);
});

test("Windows reports cannot receive success flags before every real prerequisite completed", async () => {
  const { windowsPrerequisites } = await import("./platform-lifecycle.mjs");
  const stages = ["windows_bin_shims", "windows_cmd_lifecycle", "interrupted_install_recovery"];
  assert.deepEqual(windowsPrerequisites(new Set(stages)), ["--bin-shims-verified", "true", "--cmd-lifecycle-verified", "true", "--interrupted-install-recovered", "true"]);
  for (const stage of stages) assert.throws(() => windowsPrerequisites(new Set(stages.filter((item) => item !== stage))), { code: "WINDOWS_PREREQUISITE_NOT_VERIFIED" });
});
test("subprocess timeouts and excessive output fail closed and reap the controlled process", async () => {
  const { launch, alive, terminate } = await import("./platform-support.mjs");
  const env = { ...process.env };
  for (const [source, options, code] of [["setInterval(() => {}, 1000)", { timeoutMs: 50 }, "PLATFORM_COMMAND_TIMEOUT"],
    ["process.stdout.write('a'.repeat(5 * 1024 * 1024)); setInterval(() => {}, 1000)", { timeoutMs: 10000 }, "PLATFORM_OUTPUT_LIMIT"]]) {
    const pending = launch(process.execPath, ["-e", source], { env, ...options });
    // A close event may win the timeout race; either representation is failure,
    // never an ordinary exit-zero result.
    try {
      const result = await pending.result;
      assert.equal(code, "PLATFORM_COMMAND_TIMEOUT"); assert.equal(result.timedOut, true);
    } catch (error) { assert.equal(error.code, code); }
    finally { await terminate(pending.child); }
    assert.equal(alive(pending.child.pid), false);
  }
  await terminate({ pid: undefined, exitCode: null, signalCode: null });
});
test("the POSIX fake host executes literal quoted argv and forwards synthetic stdin", { skip: process.platform === "win32" }, async () => {
  const { launch } = await import("./platform-support.mjs");
  const input = '{"text":"空间 and quotes"}';
  const hook = { command: process.execPath, args: ["-e", "let data=''; for await (const c of process.stdin) data += c; process.stdout.write(JSON.stringify([process.argv[1], data]));", "a'b 空间"] };
  const shell = shellInvocation(hook, {}, process.platform);
  const result = await launch(shell.file, shell.args, { env: { PATH: "/usr/bin:/bin" }, input }).result;
  assert.equal(result.code, 0); assert.deepEqual(JSON.parse(result.stdout), ["a'b 空间", input]);
});

test("POSIX cleanup reaps an orphan descendant after its group leader exited", { skip: process.platform === "win32", timeout: 20000 }, async (t) => {
  const descendant = "process.on('SIGTERM', () => {}); process.send('ready'); setInterval(() => {}, 1000);";
  const parent = `const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    child.once('message', () => { process.stdout.write(String(child.pid)); child.disconnect(); child.unref(); });`;
  const pending = launch(process.execPath, ["-e", parent], { env: process.env });
  t.after(() => terminate(pending.child));
  const result = await pending.result;
  assert.equal(result.code, 0);
  const descendantPid = Number(result.stdout);
  assert.equal(alive(descendantPid), true);
  assert.equal(pending.child.exitCode, 0);
  await terminate(pending.child);
  assert.equal(alive(descendantPid), false);
  assert.equal(alive(-pending.child.pid), false);
});

test("cleanup continues after stop fails, terminates tracked children and reports unconfirmed cleanup", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "platform-cleanup-"));
  t.after(() => removeFixture(root));
  const context = await createContext(root);
  context.entrypoint = join(root, "synthetic-entry"); context.statePath = () => context.entrypoint;
  await writeFile(context.entrypoint, "synthetic");
  const pending = context.start(process.execPath, ["-e", "process.stdout.write('ready'); setInterval(() => {}, 1000)"]);
  t.after(() => terminate(pending.child));
  await once(pending.child.stdout, "data");
  const report = { status: "passed", firstFailure: null, cleanupConfirmed: false };
  const errors = await cleanupPlatform(context, report, { stopBackend: async () => { throw new Error("synthetic stop failure"); } });
  await pending.result;
  assert.deepEqual(errors.map(({ stage }) => stage), ["stop"]);
  assert.equal(alive(pending.child.pid), false);
  assert.equal(existsSync(root), false);
  assert.equal(report.cleanupConfirmed, false); assert.equal(report.status, "failed");
  assert.equal(report.firstFailure.code, "PLATFORM_CLEANUP_UNCONFIRMED");
});

test("split UTF-8 stdout and stderr chunks preserve Chinese text", async () => {
  const source = "const b=Buffer.from('中文'); process.stdout.write(b.subarray(0,1)); process.stderr.write(b.subarray(0,2)); setTimeout(() => { process.stdout.write(b.subarray(1)); process.stderr.write(b.subarray(2)); }, 30);";
  const pending = launch(process.execPath, ["-e", source], { env: process.env });
  try {
    const result = await pending.result;
    assert.equal(result.code, 0); assert.equal(result.stdout, "中文"); assert.equal(result.stderr, "中文");
  } finally { await terminate(pending.child); }
});

test("npm downloads retry only bounded HTTP requests and record warnings in the summary", { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "platform-download-"));
  t.after(() => removeFixture(root));
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    if (requests < 3) return response.writeHead(503).end();
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name: "fixture-retry", "dist-tags": { latest: "1.0.0" },
      versions: { "1.0.0": { name: "fixture-retry", version: "1.0.0" } } }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => new Promise((done) => server.close(done)));
  const env = isolatedEnv(root, 12345), summaryPath = join(root, "summary.md");
  await mkdir(env.HOME, { recursive: true });
  const result = await downloadNpm(["view", "fixture-retry", "version", "--json", "--registry", `http://127.0.0.1:${server.address().port}`],
    { env, cwd: root, operation: "synthetic-download", summaryPath });
  assert.equal(JSON.parse(result.stdout), "1.0.0"); assert.equal(requests, 3);
  const summary = await readFile(summaryPath, "utf8");
  assert.match(summary, /retry 1\/2/); assert.match(summary, /retry 2\/2/);
  assert.doesNotMatch(summary, /127\.0\.0\.1|fixture-retry/);
});
