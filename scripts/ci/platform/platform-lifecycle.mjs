import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifyBackendReplacementState } from "../shared/backend-replacement-assertions.mjs";
import { assertPortFree, CLIENTS, DISABLED_CLIENTS, readJson, requireCheck, terminate, waitForExit } from "./platform-support.mjs";
import { fixture } from "./platform-storage.mjs";
import { shellInvocation } from "./platform-hooks.mjs";
import { downloadNpm } from "./platform-npm-download.mjs";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const script = (name) => join(repo, "scripts", name);
const configPath = (context) => join(context.env.MEMORAX_CODE_HOME, "config.toml");
export async function prepareCandidateDependencies(context, options) {
  const result = await context.run("tar", ["-xOf", options.tarball, "package/package.json"]);
  const manifest = JSON.parse(result.stdout);
  assert.equal(manifest.name, "@memorax/memorax-code");
  assert.equal(manifest.version, options.expectedVersion);
  // Download before installation: all candidate lifecycle installs use --offline.
  for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
    await downloadNpm(["cache", "add", `${name}@${version}`], { env: context.env, cwd: context.workspace,
      start: context.start, operation: "candidate-dependency", summaryPath: context.summaryPath });
  }
}
export async function replacement(context, before) {
  const after = await readJson(context.statePath());
  context.pids.add(after.pid);
  if (after.pid !== before.pid) await waitForExit(before.pid);
  return verifyBackendReplacementState(before, { readAfter: async () => after, expectedUrl: `http://127.0.0.1:${context.port}` });
}
export async function stop(context) {
  const before = existsSync(context.statePath()) ? await readJson(context.statePath()) : undefined;
  await context.lifecycle("stop");
  if (before) await waitForExit(before.pid);
  await assertPortFree(context.port);
}
export async function checkInstall(context, options) {
  await context.install(options.tarball);
  const manifest = await readJson(join(context.packageRoot, "package.json"));
  assert.equal(manifest.name, "@memorax/memorax-code");
  assert.equal(manifest.version, options.expectedVersion);
  for (const path of [context.env.MEMORAX_CODE_HOME, ...CLIENTS.map((client) => context.env[`${client.toUpperCase()}_HOME`]).filter(Boolean),
    context.env.CLAUDE_CONFIG_DIR, context.env.OPENCODE_CONFIG_DIR, context.env.QODER_CONFIG_DIR, context.env.ANTIGRAVITY_CONFIG_DIR, context.env.PI_CODING_AGENT_DIR,
    join(context.env.HOME, ".agents/plugins/marketplace.json")]) assert.equal(existsSync(path), false);
  await assertPortFree(context.port);
  assert.ok(existsSync(join(context.packageRoot, "node_modules/smol-toml/package.json")));
  assert.equal(existsSync(join(context.packageRoot, "node_modules/typescript/package.json")), false);
  return manifest.version;
}
export async function checkShims(context) {
  const manifest = await readJson(join(context.packageRoot, "package.json"));
  for (const name of Object.keys(manifest.bin)) {
    const shim = join(context.prefix, process.platform === "win32" ? `${name}.cmd` : `bin/${name}`);
    assert.ok(existsSync(shim));
    if (process.platform === "win32") {
      const { file, args, ...options } = shellInvocation({ command: `"${shim}" --help` }, context.env);
      await context.run(file, args, options);
    } else await context.run(shim, ["--help"]);
  }
}
export async function checkInstalledPackage(context) {
  await context.check("installed_license_and_docs", async () => {
    const normalizeEol = (buffer) => buffer.toString("utf8").replaceAll("\r\n", "\n");
    assert.equal(normalizeEol(await readFile(join(context.packageRoot, "LICENSE"))), normalizeEol(await readFile(join(repo, "LICENSE"))));
    await context.run(process.execPath, [script("npm-package-check-helpers.mjs"), "installed-docs",
      join(context.packageRoot, "docs"), join(repo, "packages/npm/memorax-code/shipped-docs.json")]);
    const lifecycle = await import(pathToFileURL(join(context.packageRoot, "lib/dsh-plugin-install.mjs")).href);
    for (const name of ["collectDshAdapterStatus", "discoverDshProfiles", "withDshPluginLifecycleLock"]) assert.equal(typeof lifecycle[name], "function");
  });
  // Cursor's existing package smoke imports node:sqlite. Its three Node 24
  // units retain the full smoke; the Node 20 capability case is checked below.
  for (const client of ["cursor", "qoder", "antigravity", "pi"]) {
    if (client === "cursor" && Number(process.versions.node.split(".")[0]) === 20) continue;
    await context.check(`installed_${client}_package`, () => context.run(process.execPath,
      [script(`ci/${client}/${client}-npm-package-smoke.mjs`), context.packageRoot], { timeoutMs: 240000 }));
  }
}
export async function checkCliContracts(context, options) {
  const unconfigured = await context.product([], { allowFailure: true });
  requireCheck(unconfigured.code !== 0 && !unconfigured.timedOut, "INCOMPLETE_SETUP_ACCEPTED");
  assert.match(unconfigured.stderr, /setup has not been completed/);
  assert.equal((await context.product(["--version"])).stdout.trim(), `memorax-code ${options.expectedVersion}`);
  const channel = options.expectedVersion.includes("-") ? "preview" : "latest";
  for (const [args, selected, suffix] of [[[], channel, ""], [["--preview"], "preview", ""], [["--latest"], "latest", ""],
    [["--force"], channel, " --force"], [["--latest", "--force"], "latest", " --force"]]) {
    const result = await context.product(["update", ...args, "--dry-run"]);
    assert.equal(result.stdout.trim(), `npm install -g @memorax/memorax-code@${selected}${suffix}`);
  }
  const conflict = await context.product(["update", "--preview", "--latest", "--dry-run"], { allowFailure: true });
  requireCheck(conflict.code !== 0 && !conflict.timedOut, "CONFLICTING_UPDATE_CHANNELS_ACCEPTED");
  assert.match(conflict.stdout + conflict.stderr, /--preview and --latest cannot be used together/);
  const memory = join(context.packageRoot, "bin/memorax-cli.mjs");
  assert.equal((await context.run(process.execPath, [memory, "--version"])).stdout.trim(), `memorax-cli ${options.expectedVersion}`);
  const result = await context.run(process.execPath, [memory, "status", "--json", "--config-only"], {
    env: { ...context.env, MEMORAX_CODE_HOME: join(context.root, "config-only"), MEMORAX_CODE_MEMORAX_ENDPOINT: "https://platform.memorax.net",
      MEMORAX_CODE_MEMORAX_API_KEY: "fixture-key", MEMORAX_CODE_MEMORAX_USER_ID: "fixture-user" },
  });
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true); assert.equal(report.action, "memory.status"); assert.equal(report.provider, "memory.memorax");
  assert.equal(report.config.baseUrl, "https://platform.memoraxai.com");
}
export async function checkDeletedCwd(context, options) {
  const root = join(context.root, "deleted cwd"), gone = join(root, "gone"), bin = join(root, "bin"), home = join(root, "custom home");
  await mkdir(gone, { recursive: true }); await mkdir(bin);
  await writeFile(join(bin, "npm"), '#!/bin/sh\nprintf "%s\\n" "$PWD" > "$CWD_RESULT"\nprintf "%s\\n" "$*" > "$ARGS_RESULT"\nprintf "%s\\n" "$MEMORAX_CODE_HOME" > "$HOME_RESULT"\n', { mode: 0o755 });
  await context.run("/bin/sh", ["-c", 'cd "$1" && rmdir "$1" && exec "$2" "$3" update --home "$4"', "platform-cwd",
    gone, process.execPath, context.entrypoint, home], { env: { ...context.env, PATH: `${bin}:${context.env.PATH}`,
      MEMORAX_CODE_HOME: join(root, "wrong-home"), CWD_RESULT: join(root, "cwd"), ARGS_RESULT: join(root, "args"), HOME_RESULT: join(root, "home") } });
  assert.equal((await readFile(join(root, "cwd"), "utf8")).trim(), context.env.HOME);
  assert.equal((await readFile(join(root, "args"), "utf8")).trim(), `install -g @memorax/memorax-code@${options.expectedVersion.includes("-") ? "preview" : "latest"}`);
  assert.equal((await readFile(join(root, "home"), "utf8")).trim(), home);
}
export async function checkLegacyConfig(context, options) {
  const home = join(context.root, "legacy stopped"), path = join(home, "config.toml");
  await mkdir(home, { recursive: true });
  const before = ['# Synthetic existing configuration.', '[memorax]', 'api_key = "fixture-existing-key"', 'user_id = "fixture-user"',
    '[memory.writeback]', 'enabled = false', '[custom]', 'label = "preserved 空间"', ''].join("\r\n");
  await writeFile(path, before, { mode: 0o600 });
  await context.install(options.tarball, { env: { ...context.env, MEMORAX_CODE_HOME: home } });
  const after = await readFile(path, "utf8");
  assert.ok(after.startsWith(before), "LEGACY_CONFIG_PREFIX_CHANGED"); assert.doesNotMatch(after, /(?<!\r)\n/, "LEGACY_CRLF_CHANGED");
  const { parse } = createRequire(join(context.packageRoot, "package.json"))("smol-toml");
  const expected = parse(before);
  expected.jev = parse('enabled = false\napi_key = ""\n');
  assert.deepEqual(parse(after), expected, "LEGACY_CONFIG_VALUES_CHANGED");
  assert.deepEqual(await readdir(home), ["config.toml"], "LEGACY_UNEXPECTED_STATE");
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600, "LEGACY_CONFIG_PERMISSIONS_CHANGED");
}
export async function checkSetup(context) {
  await mkdir(context.env.MEMORAX_CODE_HOME, { recursive: true });
  await writeFile(configPath(context), `${DISABLED_CLIENTS}\n[jev]\nenabled = false\napi_key = ""\n`, { mode: 0o600 });
  const input = JSON.stringify({ username: "platform-fixture", apiKey: `sk_${"P".repeat(43)}` });
  const pty = async (mode) => {
    const result = await context.run(process.execPath, [script("ci/codex/codex-setup-pty.mjs"), script("ci/platform"), context.entrypoint, mode], { input, timeoutMs: 130000, allowFailure: true });
    const report = JSON.parse(result.stdout);
    requireCheck(result.code === 0 && report.status === "PASS", /^[A-Z][A-Z0-9_]{0,95}$/.test(report.error ?? "") ? report.error : "PTY_CHECK_FAILED");
    assert.equal(report.exitObserved, true);
    assert.equal(report.credentialNotEchoed, true);
    assert.equal(report.terminalDisposal.exitObserved, true);
  };
  const before = await readFile(configPath(context));
  await pty("cancel");
  assert.deepEqual(await readFile(configPath(context)), before, "CANCEL_CHANGED_CONFIGURATION");
  assert.equal(existsSync(context.statePath()), false);
  await pty("complete");
  const configured = await readFile(configPath(context));
  await pty("cancel");
  assert.deepEqual(await readFile(configPath(context)), configured, "SAVED_CONFIGURATION_CHANGED");
  await pty("reuse");
  assert.deepEqual(await readFile(configPath(context)), configured, "SAVED_CONFIGURATION_CHANGED");
  const healthy = await context.lifecycle("status");
  assert.equal(healthy.backend.ok, true);
}
export async function checkLifecycle(context, options) {
  await stop(context);
  const occupied = createServer((_request, response) => response.writeHead(503).end());
  await new Promise((done, reject) => { occupied.once("error", reject); occupied.listen(context.port, "127.0.0.1", done); });
  try {
    const result = await context.product(["start", "--clients", "none", "--port", String(context.port), "--json"], { allowFailure: true });
    assert.notEqual(result.code, 0); assert.equal(result.timedOut, false);
    const failure = JSON.parse(result.stdout);
    assert.equal(failure.ok, false);
    requireCheck(JSON.stringify(failure).includes("BACKEND_"), "PORT_CONFLICT_DIAGNOSTIC_MISSING");
  } finally { await new Promise((done) => occupied.close(done)); }
  await context.lifecycle("start");
  let before = await readJson(context.statePath());
  await context.lifecycle("restart"); await replacement(context, before);
  const config = await readFile(configPath(context));
  before = await readJson(context.statePath());
  await context.install(options.tarball); await replacement(context, before);
  assert.deepEqual(await readFile(configPath(context)), config);
  await stop(context);
  await context.install(options.tarball);
  assert.equal(existsSync(context.statePath()), false);
  assert.deepEqual(await readFile(configPath(context)), config);
  await context.lifecycle("start");
}
export async function checkInstalledE2E(context) {
  for (const name of ["memory", "lifecycle", "setup"]) {
    await context.check(`installed_${name}_cli`, () => context.run(process.execPath,
      [script(`${name}-cli-npm-package-e2e.mjs`), context.packageRoot], { timeoutMs: 240000 }));
  }
}
export async function registry(context, options) {
  const bytes = await readFile(options.tarball), manifest = await readJson(join(context.packageRoot, "package.json"));
  let url;
  const server = createServer((request, response) => {
    if (request.method !== "GET") return response.writeHead(405).end();
    if (request.url === "/candidate.tgz") return response.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
    if (["/@memorax%2fmemorax-code", "/@memorax/memorax-code"].includes(request.url?.toLowerCase())) {
      const version = { ...manifest, dist: { tarball: `${url}/candidate.tgz`, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` } };
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name: manifest.name, "dist-tags": { latest: manifest.version }, versions: { [manifest.version]: version } }));
    }
    response.writeHead(404).end();
  });
  await new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  context.ports.add(server.address().port);
  url = `http://127.0.0.1:${server.address().port}`;
  await writeFile(context.env.npm_config_userconfig, `@memorax:registry=${url}\n`, { mode: 0o600 });
  return async () => { await new Promise((done) => server.close(done)); await writeFile(context.env.npm_config_userconfig, ""); };
}
function faultEnvironment(context, before, mode) {
  return { ...context.env, NODE_OPTIONS: `--import=${pathToFileURL(fileURLToPath(new URL("platform-postinstall-fault.mjs", import.meta.url))).href}`,
    PLATFORM_FAULT_MODE: mode, PLATFORM_FAULT_MARKER: join(context.root, `fault-${mode}.json`), PLATFORM_OLD_PID: String(before.pid) };
}
export async function checkFaultRecovery(context) {
  const before = await readJson(context.statePath()), config = await readFile(configPath(context));
  const env = faultEnvironment(context, before, "fail");
  const result = await context.product(["update", "--latest", "--force"], { env, allowFailure: true, timeoutMs: 240000 });
  assert.notEqual(result.code, 0); assert.equal(result.timedOut, false);
  assert.deepEqual(await readJson(env.PLATFORM_FAULT_MARKER), { stage: "postinstall", state: "retired", oldProcessExited: true });
  const diagnostics = join(context.env.MEMORAX_CODE_HOME, "runtime/diagnostics");
  const records = await Promise.all((await readdir(diagnostics)).filter((name) => name.endsWith(".json")).map((name) => readJson(join(diagnostics, name))));
  const failed = records.find((record) => record.errorCode === "UPDATE_INSTALL_FAILED" && record.commandExitCode === 23);
  requireCheck(failed && ["restored", "failed"].includes(failed.recoveryStatus), "UPDATE_FAILURE_RECOVERY_MISSING");
  if (failed.recoveryStatus === "failed") await context.product(["update", "--recover"], { timeoutMs: 180000 });
  await replacement(context, before);
  assert.deepEqual(await readFile(configPath(context)), config);
  assert.equal(existsSync(join(context.env.MEMORAX_CODE_HOME, "runtime/install/package-transition.json")), false);
}
export async function checkInterruptedInstall(context, options) {
  const before = await readJson(context.statePath()), config = await readFile(configPath(context));
  const env = faultEnvironment(context, before, "hold");
  const pending = context.start(process.execPath, [context.npm, "install", "--offline", "-g", "--prefix", context.prefix, options.tarball], { env, timeoutMs: 180000 });
  try {
    const deadline = Date.now() + 120000;
    while (!existsSync(env.PLATFORM_FAULT_MARKER) && pending.child.exitCode === null && pending.child.signalCode === null && Date.now() < deadline) await delay(100);
    assert.deepEqual(await readJson(env.PLATFORM_FAULT_MARKER), { stage: "postinstall", state: "retired", oldProcessExited: true });
  } finally { await terminate(pending.child); await pending.result; }
  await context.product(["update", "--recover"], { timeoutMs: 180000 });
  await replacement(context, before);
  assert.deepEqual(await readFile(configPath(context)), config);
}
export async function checkContention(context) {
  const before = await readJson(context.statePath()), config = await readFile(configPath(context));
  const diagnostics = join(context.env.MEMORAX_CODE_HOME, "runtime/diagnostics");
  const previousDiagnostics = new Set(await readdir(diagnostics));
  const release = await fixture(context, "holder", context.packageRoot);
  let result;
  try {
    result = await context.product(["update", "--latest", "--force"], { allowFailure: true, timeoutMs: 240000 });
    assert.equal(result.timedOut, false);
    if (result.code !== 0) {
      assert.match(result.stderr, /UPDATE_INSTALL_FAILED/);
      const records = await Promise.all((await readdir(diagnostics)).filter((name) => name.endsWith(".json") && !previousDiagnostics.has(name))
        .map((name) => readJson(join(diagnostics, name))));
      requireCheck(records.some((record) => record.operation === "update" && record.errorCode === "UPDATE_INSTALL_FAILED"
        && (record.commandExitCode === undefined || (Number.isSafeInteger(record.commandExitCode) && record.commandExitCode > 0))
        && ["restored", "failed", "not-attempted"].includes(record.recoveryStatus)), "CONTENTION_DIAGNOSTIC_MISSING");
    }
    assert.deepEqual(await readFile(configPath(context)), config);
  } finally { await release(); }
  if (result.code !== 0) {
    if (existsSync(join(context.env.MEMORAX_CODE_HOME, "runtime/install/package-transition.json"))) await context.product(["update", "--recover"], { timeoutMs: 180000 });
    await context.product(["update", "--latest", "--force"], { timeoutMs: 240000 });
  }
  await replacement(context, before);
  assert.deepEqual(await readFile(configPath(context)), config);
}
export async function checkUninstall(context) {
  const config = await readFile(configPath(context));
  // State is retained by uninstall. A live file/CWD holder must neither make
  // removal hang nor let it delete the user's retained configuration.
  const release = await fixture(context, "holder", context.env.MEMORAX_CODE_HOME);
  try {
    const result = await context.product(["uninstall", "--clients", "none", "--json", "--port", String(context.port)], { timeoutMs: 180000 });
    requireCheck(JSON.parse(result.stdout).ok === true && !existsSync(context.packageRoot), "UNINSTALL_FAILED");
    requireCheck((await readFile(configPath(context))).equals(config), "UNINSTALL_CONFIGURATION_CHANGED");
  } finally { await release(); }
}
export function windowsPrerequisites(completed) {
  const stages = { "bin-shims-verified": "windows_bin_shims", "cmd-lifecycle-verified": "windows_cmd_lifecycle", "interrupted-install-recovered": "interrupted_install_recovery" };
  requireCheck(Object.values(stages).every((stage) => completed.has(stage)), "WINDOWS_PREREQUISITE_NOT_VERIFIED");
  return Object.entries(stages).flatMap(([flag, stage]) => [`--${flag}`, String(completed.has(stage))]);
}
export async function checkWindows(context, options) {
  if (process.platform !== "win32") return;
  await context.check("windows_state_handle_uninstall", () => checkUninstall(context));
  // A real published predecessor, not a patched or repacked candidate.
  const baseline = "0.1.24";
  await context.check("windows_download_previous", () => downloadNpm(["cache", "add", `@memorax/memorax-code@${baseline}`], {
    env: context.env, cwd: context.workspace, start: context.start, operation: "windows-baseline", summaryPath: context.summaryPath,
  }));
  await context.check("windows_install_previous", async () => {
    await context.install(`@memorax/memorax-code@${baseline}`);
    assert.equal((await readJson(join(context.packageRoot, "package.json"))).version, baseline);
  });
  await context.check("windows_bin_shims", () => checkShims(context));
  await context.check("windows_cmd_lifecycle", async () => {
    for (const action of ["stop", "start", "status", "restart", "stop"]) {
      const shim = join(context.prefix, "memorax-code.cmd");
      const { file, args, ...shellOptions } = shellInvocation({ command: `"${shim}" ${action} --clients none --port ${context.port} --json` }, context.env);
      const result = await context.run(file, args, shellOptions);
      assert.equal(JSON.parse(result.stdout).ok, true);
    }
  });
  const verified = windowsPrerequisites(context.completed);
  const common = ["--prefix", context.prefix, "--workspace", context.workspace, "--port", String(context.port)];
  await context.check("windows_lifecycle_report", async () => {
    const result = await context.run(process.execPath, [script("windows-npm-package-e2e.mjs"), ...common, "--mode", "lifecycle",
      ...verified], { timeoutMs: 300000 });
    assert.equal(JSON.parse(result.stdout).installedVersion, baseline);
    const path = join(context.root, "windows-lifecycle.json"); await writeFile(path, result.stdout);
    await context.run(process.execPath, [script("validate-windows-e2e-report.mjs"), "lifecycle", path]);
  });
  const before = await readJson(context.statePath());
  await context.check("windows_real_upgrade", async () => {
    requireCheck(typeof before?.instanceId === "string" && before.instanceId.trim().length > 0, "WINDOWS_BASELINE_INSTANCE_ID_MISSING");
    await context.install(options.tarball); await replacement(context, before);
  });
  await context.check("windows_updated_report", async () => {
    const result = await context.run(process.execPath, [script("windows-npm-package-e2e.mjs"), ...common, "--mode", "updated", "--old-pid", String(before.pid),
      "--old-instance-id", before.instanceId, "--baseline-version", baseline, "--expected-version", options.expectedVersion], { timeoutMs: 300000 });
    const path = join(context.root, "windows-updated.json"); await writeFile(path, result.stdout);
    await context.run(process.execPath, [script("validate-windows-e2e-report.mjs"), "updated", path]);
  });
}
