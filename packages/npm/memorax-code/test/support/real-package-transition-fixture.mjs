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
export async function attachRealBackendRuntime(fixture, { managedDsh = false } = {}) {
  await cp(join(backendRoot, "dist"), join(fixture.root, "lib", "memorax-code-backend", "dist"), { recursive: true });
  await cp(join(dshRoot, "src"), join(fixture.root, "lib", "memorax-code-dsh-adapter", "src"), { recursive: true });
  await cp(join(dshRoot, "package.json"), join(fixture.root, "lib", "memorax-code-dsh-adapter", "package.json"));
  await cp(join(npmPackageRoot, "bin", "memorax-code.mjs"), join(fixture.root, "bin", "installed-cli.mjs"));

  if (managedDsh) {
    for (const path of ["hooks", "cordis.patch.yml"]) {
      await cp(join(dshRoot, path), join(fixture.root, "lib", "memorax-code-dsh-adapter", path), { recursive: true });
    }
    await cp(join(packagesRoot, "ts", "memorax-code-codex-adapter", "skills", "memorax-code"),
      join(fixture.root, "lib", "memorax-code-dsh-adapter", "skills", "memorax-code"), { recursive: true });
  }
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
    PI_CODING_AGENT_DIR: join(userHome, ".pi", "agent"),
    ...Object.fromEntries(CLIENT_DESCRIPTORS.map(({ id }) => [`MEMORAX_CODE_${id.toUpperCase()}_COMMAND`, forbiddenCommand])),
  };
  if (managedDsh) await configureManagedDsh(fixture);
  fixture.cleanEnv = true;
  const { memoraxConfigFromEnv } = await import(pathToFileURL(join(fixture.root, "lib", "memorax-code-backend", "dist", "provider", "memorax", "config.js")).href);
  const memoryConfig = memoraxConfigFromEnv(fixture.env);
  assert.equal(memoryConfig.ok, true);
  assert.equal(memoryConfig.config.baseUrl, "http://127.0.0.1:1");
  const cleanupFiles = fixture.cleanup;
  fixture.runRealCli = (command, env = {}, clients = "none") => runCli(fixture, [command, "--home", fixture.home, "--clients", clients, "--json"], env);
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
  }, managedDsh ? "dsh" : "none");
  assert.equal(started.code, 0, started.stdout + started.stderr);
  const report = JSON.parse(started.stdout);
  assert.equal(report.ok, true);
  fixture.originalBackend = report.backend.state;
  assert.ok(Number.isSafeInteger(fixture.originalBackend?.pid));
  process.kill(fixture.originalBackend.pid, 0);
  await writeFile(fixture.logPath, "");
  await writeFile(reportsPath, "");
  if (managedDsh) await writeFile(fixture.dshCallsPath, "");
  return fixture;
}

export async function configureManagedDsh(fixture) {
  const dshHome = fixture.env.DSH_HOME;
  const profileRoot = join(dshHome, "profiles", "headless");
  fixture.dshProfilePath = join(profileRoot, "package.json");
  fixture.dshStatePath = join(fixture.home, "adapters", "dsh", "state.json");
  fixture.dshCallsPath = join(fixture.root, "dsh-calls.jsonl");
  const headlessRoot = join(dshHome, "profiles", "node_modules", "@deepseek-ai", "dsh-headless");
  await mkdir(profileRoot, { recursive: true });
  await mkdir(headlessRoot, { recursive: true });
  await writeFile(fixture.dshProfilePath, JSON.stringify({ name: "dsh-profile-headless", private: true,
    dependencies: {}, dsh: { profile: { bundles: ["@deepseek-ai/dsh-headless"] } } }));
  await writeFile(join(headlessRoot, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-headless", version: "0.1.0-test", main: "index.js" }));
  await writeFile(join(headlessRoot, "index.js"), "module.exports = {};\n");
  const command = join(fixture.root, "fake-dsh.mjs");
  await writeFile(command, `#!/usr/bin/env node
import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_DSH_LOG, JSON.stringify(args) + "\\n");
if (args[0] === "--version") { console.log("0.1.0-rc.6"); process.exit(0); }
const [, , profile, operation, spec] = args;
const profileRoot = join(process.env.DSH_HOME, "profiles", profile);
const path = join(profileRoot, "package.json");
const manifest = JSON.parse(readFileSync(path, "utf8"));
const packageName = "@memorax-code/dsh-memorax-code";
const installed = join(profileRoot, "node_modules", ...packageName.split("/"));
if (operation === "add") {
  rmSync(installed, { recursive: true, force: true });
  mkdirSync(dirname(installed), { recursive: true });
  cpSync(spec.slice("file:".length), installed, { recursive: true });
  manifest.dependencies[packageName] = spec;
  if (!manifest.dsh.profile.bundles.includes(packageName)) manifest.dsh.profile.bundles.push(packageName);
} else if (operation === "remove") {
  rmSync(installed, { recursive: true, force: true });
  delete manifest.dependencies[packageName];
  manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(name => name !== packageName);
} else process.exit(99);
writeFileSync(path, JSON.stringify(manifest));
`, { mode: 0o755 });
  fixture.env.MEMORAX_CODE_DSH_COMMAND = command;
  fixture.env.FAKE_DSH_LOG = fixture.dshCallsPath;
  const configPath = join(fixture.home, "config.toml");
  await writeFile(configPath, (await readFile(configPath, "utf8")).replace("dsh = false", "dsh = true"));
}

function observedCliSource(fixture, reportsPath) {
  return `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const dshCalls = () => process.env.FAKE_DSH_LOG && existsSync(process.env.FAKE_DSH_LOG)
  ? readFileSync(process.env.FAKE_DSH_LOG, "utf8").trim().split("\\n").filter(Boolean).map(JSON.parse) : [];
const beforeDshCalls = dshCalls().length;
const readOptional = path => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
const command = process.argv[2];
const npmExit = existsSync(${JSON.stringify(fixture.npmExitPath)})
  ? JSON.parse(readFileSync(${JSON.stringify(fixture.npmExitPath)}, "utf8")) : undefined;
appendFileSync(${JSON.stringify(fixture.logPath)}, JSON.stringify({ command, args: process.argv.slice(2), npmExit }) + "\\n");
let output = "";
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...args) => { output += String(chunk); return write(chunk, ...args); };
process.on("exit", code => {
  if (output.trim()) appendFileSync(${JSON.stringify(reportsPath)}, JSON.stringify({ command, code, report: JSON.parse(output), dshCalls: dshCalls().slice(beforeDshCalls),
    dshState: readOptional(join(process.env.MEMORAX_CODE_HOME, "adapters", "dsh", "state.json")),
    profile: readOptional(join(process.env.DSH_HOME, "profiles", "headless", "package.json")) }) + "\\n");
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
