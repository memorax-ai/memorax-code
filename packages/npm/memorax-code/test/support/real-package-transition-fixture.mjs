import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CLIENT_DESCRIPTORS } from "../../../../ts/memorax-code-adapter-common/src/clients/client-descriptors.mjs";

const packagesRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const npmPackageRoot = join(packagesRoot, "npm", "memorax-code");
const backendRoot = join(packagesRoot, "ts", "memorax-code-backend");
const dshRoot = join(packagesRoot, "ts", "memorax-code-dsh-adapter");

// The npm driver and failure injection are synthetic. The installed CLI,
// lifecycle reports, detached Backend and recovery permit are real.
export async function attachRealBackendRuntime(fixture) {
  await cp(join(backendRoot, "dist"), join(fixture.root, "lib", "memorax-code-backend", "dist"), { recursive: true });
  await cp(join(dshRoot, "src"), join(fixture.root, "lib", "memorax-code-dsh-adapter", "src"), { recursive: true });
  await cp(join(dshRoot, "package.json"), join(fixture.root, "lib", "memorax-code-dsh-adapter", "package.json"));
  await cp(join(npmPackageRoot, "bin", "memorax-code.mjs"), join(fixture.root, "bin", "installed-cli.mjs"));

  const reportsPath = join(fixture.root, "lifecycle-reports.jsonl");
  await writeFile(join(fixture.root, "bin", "memorax-code.mjs"), observedCliSource(fixture, reportsPath));
  const userHome = join(fixture.root, "user");
  const temporary = join(fixture.root, "tmp");
  const forbiddenCommand = join(fixture.root, "forbidden-client.mjs");
  const nativeCallsPath = join(fixture.root, "native-calls.jsonl");
  await writeFile(forbiddenCommand, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(nativeCallsPath)}, JSON.stringify(process.argv) + "\\n");
process.exit(99);
`, { mode: 0o755 });
  await Promise.all([userHome, temporary, fixture.home].map(path => mkdir(path, { recursive: true })));
  const port = await freePort();
  await writeFile(join(fixture.home, "config.toml"), [
    "[clients]", ...CLIENT_DESCRIPTORS.map(({ id }) => `${id} = false`),
    "[memorax]", 'api_key = "transition-fixture-only"', 'user_id = "transition-fixture-user"',
    'endpoint = "http://127.0.0.1:1"', "",
  ].join("\n"));
  fixture.env = {
    ...fixture.env,
    ...Object.fromEntries(["SystemRoot", "SYSTEMROOT", "WINDIR", "ComSpec", "PATHEXT"].filter(key => process.env[key]).map(key => [key, process.env[key]])),
    PATH: [dirname(process.execPath), ...(process.platform === "win32"
      ? [join(process.env.SystemRoot ?? process.env.SYSTEMROOT, "System32")] : ["/usr/bin", "/bin"])].join(delimiter),
    HOME: userHome, USERPROFILE: userHome,
    APPDATA: join(userHome, "AppData", "Roaming"), LOCALAPPDATA: join(userHome, "AppData", "Local"),
    XDG_CONFIG_HOME: join(userHome, ".config"), XDG_DATA_HOME: join(userHome, ".local", "share"),
    TMPDIR: temporary, TEMP: temporary, TMP: temporary,
    npm_config_cache: join(fixture.root, "npm-cache"),
    MEMORAX_CODE_HOME: fixture.home,
    MEMORAX_CODE_AUTO_UPDATE: "0", MEMORAX_CODE_INSTALL_WATCHDOG: "0",
    MEMORAX_CODE_DEFER_CLIENT_HOOK_RUNTIME_ACTIVATION: "1",
    MEMORAX_CODE_BACKEND_HOST: "127.0.0.1", MEMORAX_CODE_BACKEND_PORT: String(port),
    MEMORAX_CODE_BACKEND_TOKEN: "transition-backend-fixture-only",
    CODEX_HOME: join(userHome, ".codex"),
    CLAUDE_HOME: join(userHome, ".claude"), CLAUDE_CONFIG_DIR: join(userHome, ".claude"),
    DSH_HOME: join(userHome, ".dsh"), OPENCODE_CONFIG_DIR: join(userHome, ".opencode"),
    CODEBUDDY_HOME: join(userHome, ".codebuddy"), CODEBUDDY_CONFIG_DIR: join(userHome, ".codebuddy"),
    WORKBUDDY_HOME: join(userHome, ".workbuddy"), WORKBUDDY_CONFIG_DIR: join(userHome, ".workbuddy"),
    TRAE_HOME: join(userHome, ".trae"), TRAE_CN_HOME: join(userHome, ".trae"),
    CURSOR_HOME: join(userHome, ".cursor"),
    QODER_CLI_HOME: join(userHome, ".qoder"), QODER_CONFIG_DIR: join(userHome, ".qoder"),
    QODER_CONFIG_DIR_NAME: ".qoder",
    ANTIGRAVITY_CONFIG_DIR: join(userHome, ".antigravity"), GEMINI_CLI_HOME: join(userHome, ".gemini"),
    ...Object.fromEntries(CLIENT_DESCRIPTORS.map(({ id }) => [`MEMORAX_CODE_${id.toUpperCase()}_COMMAND`, forbiddenCommand])),
  };
  fixture.cleanEnv = true;
  const { memoraxConfigFromEnv } = await import(pathToFileURL(join(fixture.root, "lib", "memorax-code-backend", "dist", "provider", "memorax", "config.js")).href);
  const memoryConfig = memoraxConfigFromEnv(fixture.env);
  assert.equal(memoryConfig.ok, true);
  assert.equal(memoryConfig.config.baseUrl, "http://127.0.0.1:1");
  const cleanupFiles = fixture.cleanup;
  fixture.runRealCli = (command, env = {}) => runCli(fixture, [command, "--home", fixture.home, "--clients", "none", "--json"], env);
  fixture.cleanup = async () => {
    const stopped = await fixture.runRealCli("stop");
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr);
    await cleanupFiles();
  };
  fixture.readReports = async () => (await readFile(reportsPath, "utf8")).trim().split("\n").map(JSON.parse);
  fixture.nativeCallsPath = nativeCallsPath;
  fixture.backendUrl = `http://127.0.0.1:${port}`;
  const started = await fixture.runRealCli("start", {
    MEMORAX_CODE_TEST_START_MODE: "ok", MEMORAX_CODE_TEST_STATUS_MODE: "ok",
  });
  assert.equal(started.code, 0, started.stdout + started.stderr);
  const report = JSON.parse(started.stdout);
  assert.equal(report.ok, true);
  fixture.originalBackend = report.backend.state;
  assert.ok(Number.isSafeInteger(fixture.originalBackend?.pid));
  process.kill(fixture.originalBackend.pid, 0);
  await writeFile(fixture.logPath, "");
  await writeFile(reportsPath, "");
  return fixture;
}

function observedCliSource(fixture, reportsPath) {
  return `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const command = process.argv[2];
const npmExit = existsSync(${JSON.stringify(fixture.npmExitPath)})
  ? JSON.parse(readFileSync(${JSON.stringify(fixture.npmExitPath)}, "utf8")) : undefined;
appendFileSync(${JSON.stringify(fixture.logPath)}, JSON.stringify({ command, args: process.argv.slice(2), npmExit }) + "\\n");
let output = "";
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...args) => { output += String(chunk); return write(chunk, ...args); };
process.on("exit", code => {
  if (output.trim()) appendFileSync(${JSON.stringify(reportsPath)}, JSON.stringify({ command, code, report: JSON.parse(output) }) + "\\n");
});
if (command === "start" && process.env.MEMORAX_CODE_TEST_START_MODE === "fail") {
  process.env.MEMORAX_CODE_LIFECYCLE_DEADLINE_MS = "invalid-fixture-deadline";
}
if (command === "start" && process.env.MEMORAX_CODE_TEST_START_MODE === "signal") {
  process.kill(process.pid, "SIGTERM");
  await new Promise(() => {});
}
if (command === "status" && process.env.MEMORAX_CODE_TEST_STATUS_MODE === "fail") {
  globalThis.fetch = async () => { throw Object.assign(new Error("fixture health probe failed"), { code: "ECONNREFUSED" }); };
}
await import("./installed-cli.mjs");
`;
}

async function runCli(fixture, args, env) {
  const child = spawn(process.execPath, [join(fixture.root, "bin", "memorax-code.mjs"), ...args], {
    env: { ...fixture.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += String(chunk); });
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  return await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}
