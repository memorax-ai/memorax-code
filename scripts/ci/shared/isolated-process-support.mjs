import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const CLIENTS = ["codex", "claude", "dsh", "opencode", "codebuddy", "workbuddy", "trae", "cursor", "qoder", "antigravity", "pi"];
export const DISABLED_CLIENTS = `[clients]\n${CLIENTS.map((client) => `${client} = false`).join("\n")}\n`;
export const OS = { linux: "ubuntu-24.04", darwin: "macos-15", win32: "windows-2025" };
export const readJson = async (path) => JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
export function fail(code) { throw Object.assign(new Error(code), { code }); }
export function requireCheck(condition, code) { if (!condition) fail(code); }
export function npmCli() {
  const node = dirname(process.execPath);
  for (const file of [join(node, "node_modules/npm/bin/npm-cli.js"), join(node, "../lib/node_modules/npm/bin/npm-cli.js"), join(node, "npm")]) {
    if (existsSync(file)) return realpathSync(file);
  }
  fail("NPM_CLI_UNAVAILABLE");
}
export function isolatedEnv(root, port, { asciiPaths = false } = {}) {
  const home = join(root, asciiPaths ? "user" : "user 空间"), state = join(root, asciiPaths ? "state" : "state 测试"), windows = process.env.SystemRoot ?? process.env.WINDIR;
  const paths = [dirname(process.execPath), ...(process.platform === "win32" ? [join(windows, "System32"), join(windows, "System32/WindowsPowerShell/v1.0"),
    join(process.env.ProgramFiles ?? "C:\\Program Files", "Git/cmd")] : ["/usr/bin", "/bin"])];
  const env = {
    HOME: home, USERPROFILE: home, USER: "platform-fixture", USERNAME: "platform-fixture", PATH: paths.join(delimiter),
    APPDATA: join(home, "AppData/Roaming"), LOCALAPPDATA: join(home, "AppData/Local"),
    TMPDIR: join(root, "tmp"), TMP: join(root, "tmp"), TEMP: join(root, "tmp"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"), XDG_STATE_HOME: join(home, ".local/state"),
    XDG_CACHE_HOME: join(home, ".cache"), npm_config_cache: join(root, "npm-cache"), npm_config_prefix: join(root, asciiPaths ? "npm" : "prefix 空间"),
    npm_config_userconfig: join(root, "npmrc"), npm_config_globalconfig: join(root, "global-npmrc"),
    npm_config_audit: "false", npm_config_fund: "false", npm_config_fetch_retries: "2", npm_config_fetch_timeout: "30000",
    npm_config_prefer_offline: "true", npm_config_update_notifier: "false",
    MEMORAX_CODE_HOME: state, MEMORAX_CODE_AUTO_UPDATE: "false", MEMORAX_CODE_INSTALL_WATCHDOG: "0",
    MEMORAX_CODE_BACKEND_HOST: "127.0.0.1", MEMORAX_CODE_BACKEND_PORT: String(port),
    MEMORAX_CODE_MEMORAX_ENDPOINT: "http://127.0.0.1:9", MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED: "false",
    CODEX_HOME: join(home, ".codex"), DSH_HOME: join(home, ".dsh"), CLAUDE_CONFIG_DIR: join(home, ".claude"), CLAUDE_HOME: join(home, ".claude"),
    OPENCODE_CONFIG_DIR: join(home, ".config/opencode"), CODEBUDDY_HOME: join(home, ".codebuddy"), CODEBUDDY_CONFIG_DIR: join(home, ".codebuddy"),
    WORKBUDDY_HOME: join(home, ".workbuddy"), WORKBUDDY_CONFIG_DIR: join(home, ".workbuddy"),
    TRAE_CN_HOME: join(home, ".trae-cn"), TRAE_HOME: join(home, ".trae-cn"), CURSOR_HOME: join(home, ".cursor"),
    QODER_CONFIG_DIR: join(home, ".qoder"), QODER_CLI_HOME: join(home, ".qoder"),
    ANTIGRAVITY_CONFIG_DIR: join(home, ".gemini/config"), GEMINI_CLI_HOME: home,
    PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
  };
  for (const client of CLIENTS) {
    env[`MEMORAX_CODE_${client.toUpperCase()}_COMMAND`] = join(root, "absent-client");
    env[`MEMORAX_CODE_SKIP_${client.toUpperCase()}_ADAPTER_INSTALL`] = "1";
    env[`MEMORAX_CODE_${client.toUpperCase()}_TRACE_ENABLED`] = "false";
    env[`MEMORAX_CODE_${client.toUpperCase()}_ENSURE_BACKEND`] = "false";
  }
  env.MEMORAX_CODE_SKIP_CODEX_PLUGIN_INSTALL = "1";
  if (process.platform === "win32") env.PATHEXT = ".COM;.EXE;.BAT;.CMD";
  if (process.platform === "win32") for (const key of ["SystemRoot", "WINDIR", "COMSPEC", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "NUMBER_OF_PROCESSORS", "OS", "PROCESSOR_ARCHITECTURE"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}
export async function freePort() {
  const server = createServer();
  await new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  return port;
}
export async function assertPortFree(port) {
  const server = createServer();
  await new Promise((done, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", done); });
  await new Promise((done) => server.close(done));
}
export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === "ESRCH") return false;
    // A denied existence probe is not proof of exit. Keep waiting; actual
    // termination signals still propagate permission errors.
    if (error.code === "EPERM") return true;
    throw error;
  }
}
export async function waitForExit(pid, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (alive(pid) && Date.now() < end) await delay(100);
  requireCheck(!alive(pid), "PLATFORM_PROCESS_DID_NOT_EXIT");
}
const terminations = new WeakMap();
export function terminate(child) {
  if (!terminations.has(child)) terminations.set(child, terminateOwnedChild(child));
  return terminations.get(child);
}
async function terminateOwnedChild(child) {
  if (!Number.isSafeInteger(child.pid) || child.pid <= 1 || child.pid === process.pid) return;
  if (process.platform === "win32") {
    // An exited Windows leader may already have had its PID reused.
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((done) => {
      const killer = spawn(join(process.env.SystemRoot, "System32/taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 20000 });
      killer.once("error", done); killer.once("close", done);
    });
    await waitForExit(child.pid);
  } else {
    // The leader can exit before its descendants. The owned detached group,
    // rather than child.exitCode, is the POSIX cleanup authority.
    const group = -child.pid;
    try { process.kill(group, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    const deadline = Date.now() + 2000;
    while (alive(group) && Date.now() < deadline) await delay(50);
    if (alive(group)) {
      try { process.kill(group, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    await waitForExit(group);
  }
}
export const removeFixture = (root) => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
export function launch(file, args, { env, cwd, input = "", timeoutMs = 90000, windowsVerbatimArguments = false } = {}) {
  const child = spawn(file, args, { env, cwd, windowsHide: true, windowsVerbatimArguments,
    detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
  const stdout = [], stderr = [];
  let bytes = 0, timedOut = false;
  const result = new Promise((done, reject) => {
    const timer = setTimeout(async () => {
      timedOut = true;
      try { await terminate(child); } catch { /* Cleanup independently verifies the process tree. */ }
      finally { reject(Object.assign(new Error("PLATFORM_COMMAND_TIMEOUT"), { code: "PLATFORM_COMMAND_TIMEOUT" })); }
    }, timeoutMs);
    let outputExceeded = false;
    const collect = (stream, part) => {
      if (outputExceeded) return;
      bytes += part.length;
      if (bytes > 4 * 1024 * 1024) {
        outputExceeded = true;
        clearTimeout(timer);
        void terminate(child).catch(() => {});
        reject(Object.assign(new Error("PLATFORM_OUTPUT_LIMIT"), { code: "PLATFORM_OUTPUT_LIMIT" }));
      } else (stream === "stdout" ? stdout : stderr).push(part);
    };
    child.stdout.on("data", (part) => collect("stdout", part));
    child.stderr.on("data", (part) => collect("stderr", part));
    child.stdin.on("error", () => {}); child.stdin.end(input);
    child.once("error", () => { clearTimeout(timer); reject(Object.assign(new Error("PLATFORM_SPAWN_FAILED"), { code: "PLATFORM_SPAWN_FAILED" })); });
    child.once("close", (code, signal) => { clearTimeout(timer); done({ code, signal,
      stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), timedOut }); });
  });
  return { child, result };
}
export async function createContext(root, { asciiPaths = false } = {}) {
  const port = await freePort(), env = isolatedEnv(root, port, { asciiPaths }), prefix = env.npm_config_prefix;
  const workspace = join(root, asciiPaths ? "workspace" : "workspace 空间"), packageRoot = join(prefix, process.platform === "win32" ? "node_modules" : "lib/node_modules", "@memorax/memorax-code");
  await Promise.all([env.HOME, env.TMPDIR, workspace].map((path) => mkdir(path, { recursive: true })));
  const children = new Set(), ports = new Set([port]), pids = new Set();
  const context = { root, env, port, prefix, workspace, packageRoot, ports, pids, children, summaryPath: process.env.GITHUB_STEP_SUMMARY,
    entrypoint: join(packageRoot, "bin/memorax-code.mjs"), npm: npmCli(),
    statePath: () => join(env.MEMORAX_CODE_HOME, "runtime/backend/backend.pid.json"),
  };
  context.start = (file, args, options = {}) => {
    const pending = launch(file, args, { env, cwd: workspace, ...options });
    children.add(pending.child); return pending;
  };
  context.run = async (file, args, options = {}) => {
    const result = await context.start(file, args, options).result;
    if (!options.allowFailure) requireCheck(result.code === 0 && !result.signal && !result.timedOut, "PLATFORM_COMMAND_FAILED");
    return result;
  };
  context.product = async (args, options = {}) => context.run(process.execPath, [context.entrypoint, ...args], options);
  context.lifecycle = async (action) => {
    const output = await context.product([action, "--clients", "none", "--port", String(port), "--json"]);
    const result = JSON.parse(output.stdout);
    requireCheck(result.ok === true, "PLATFORM_LIFECYCLE_FAILED");
    if (result.backend?.state?.pid) pids.add(result.backend.state.pid);
    return result;
  };
  context.install = (specifier, options = {}) => context.run(process.execPath,
    [context.npm, "install", "--offline", "--global", "--prefix", prefix, "--no-audit", "--no-fund", specifier], { timeoutMs: 180000, ...options });
  return context;
}
export async function readProcessInventory(context) {
  let records;
  if (process.platform === "win32") {
    const shell = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
    const output = await context.run(shell, ["-NoProfile", "-NonInteractive", "-Command",
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"], { timeoutMs: 90000 });
    const value = JSON.parse(output.stdout || "[]");
    records = (Array.isArray(value) ? value : [value]).map((item) => ({ pid: item.ProcessId, command: item.CommandLine ?? "" }));
  } else {
    // The C locale escapes non-ASCII paths on macOS, defeating command-path
    // ownership checks. Keep the full command and decode it as UTF-8.
    const output = await context.run("/bin/ps", ["-ww", "-eo", "pid=,args="],
      { env: { ...context.env, LC_ALL: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" } });
    records = output.stdout.split("\n").map((line) => /^\s*(\d+)\s+(.*)$/.exec(line)).filter(Boolean)
      .map(([, pid, command]) => ({ pid: Number(pid), command }));
  }
  return records;
}
export async function assertNoOwnedProcesses(context) {
  const records = await readProcessInventory(context);
  assert.ok(!records.some((item) => item.pid !== process.pid && item.command.toLowerCase().includes(context.root.toLowerCase())), "PLATFORM_PROCESS_LEAK");
}
