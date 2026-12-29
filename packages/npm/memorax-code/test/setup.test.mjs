import { linkNodeFixture } from "../../../../test/support/native-cli-fixture.mjs";
import { nativeCliCommand, writeNativeCliFixture } from "../../../../test/support/native-cli-fixture.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import test from "node:test";
import { parse } from "../../../ts/memorax-code-backend/node_modules/smol-toml/dist/index.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { commandOnPath } from "../lib/vscode-extension-command.mjs";
import { stageAdapterCommon } from "./support/stage-package-fixture.mjs";

const setupPath = fileURLToPath(new URL("../bin/memorax-code-setup.mjs", import.meta.url));
const codexAdapterSourceRoot = fileURLToPath(new URL(
  "../../../ts/memorax-code-codex-adapter/",
  import.meta.url,
));
const clientHookRuntimePath = fileURLToPath(new URL("../lib/client-hook-runtime.mjs", import.meta.url));
const setupReconcilePath = fileURLToPath(new URL("../lib/setup-reconcile.mjs", import.meta.url));
const setupApiKeyInputPath = fileURLToPath(new URL("../lib/setup-api-key-input.mjs", import.meta.url));
const codexRuntimeShellPath = fileURLToPath(new URL(
  "../../../ts/memorax-code-codex-adapter/hooks/runtime-shell.json",
  import.meta.url,
));
const claudeCommandResolverPath = fileURLToPath(new URL("../lib/resolve-claude-command.mjs", import.meta.url));
const codexCommandResolverPath = fileURLToPath(new URL("../lib/resolve-codex-command.mjs", import.meta.url));
const codeBuddyCommandResolverPath = fileURLToPath(new URL("../lib/resolve-codebuddy-command.mjs", import.meta.url));
const vscodeExtensionCommandPath = fileURLToPath(new URL("../lib/vscode-extension-command.mjs", import.meta.url));
const windowsCliInvocationPath = fileURLToPath(new URL("../lib/windows-cli-invocation.mjs", import.meta.url));
const smolTomlPath = fileURLToPath(new URL("../../../ts/memorax-code-backend/node_modules/smol-toml", import.meta.url));
const memoraxCodePluginId = "memorax-code-codex-adapter@memorax-code";
const trialApiKey = `sk_${"T".repeat(43)}`;

async function writeMockNodeCommand(command, source, { npmCodeBuddy = false } = {}) {
  const contents = Array.isArray(source) ? source.join("\n") : source;
  if (process.platform === "win32") {
    const client = basename(command);
    if (client === "codex" || client === "claude") {
      await writeNativeCliFixture(nativeCliCommand(dirname(command), client), client, contents);
      return;
    }
    if (npmCodeBuddy) {
      const packageRoot = join(dirname(command), "node_modules", "@tencent-ai", "codebuddy-code");
      const entry = join(packageRoot, "bin", "codebuddy");
      await mkdir(dirname(entry), { recursive: true });
      await writeFile(join(packageRoot, "package.json"), JSON.stringify({ type: "module" }));
      await writeFile(entry, contents);
      await writeFile(`${command}.cmd`, `@echo off\r\n"${process.execPath}" "%~dp0node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*\r\n`);
      return;
    }
    await writeFile(command, contents, { mode: 0o755 });
    await chmod(command, 0o755);
    return;
  }
  const modulePath = `${command}.mjs`;
  await writeFile(modulePath, contents, { mode: 0o755 });
  await chmod(modulePath, 0o755);
  await linkNodeFixture(modulePath, command);
}

function pathWithoutCommand(command, pathValue) {
  return String(pathValue ?? "")
    .split(delimiter)
    .filter((root) => root && !commandOnPath(command, root, process.platform, process.env.PATHEXT))
    .join(delimiter);
}

function codexHook(name, currentHash, overrides = {}) {
  return {
    pluginId: memoraxCodePluginId,
    key: `${memoraxCodePluginId}:hooks/hooks.json:${name}`,
    currentHash,
    trustStatus: "untrusted",
    handlerType: "command",
    eventName: "sessionStart",
    command: `node \"$PLUGIN_ROOT/hooks/${name}.mjs\"`,
    statusMessage: `Running ${name}`,
    ...overrides,
  };
}

function tomlSectionText(text, section) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `[${section}]`);
  if (start === -1) return "";
  const end = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
}

function activeTomlSectionCount(text, section) {
  const escaped = section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...text.matchAll(new RegExp(`^\\s*\\[${escaped}\\]\\s*(?:#.*)?$`, "gm"))].length;
}

function activeTomlSections(text) {
  return [...text.matchAll(/^\s*\[([^\]\r\n]+)\]\s*(?:#.*)?$/gm)]
    .map((match) => match[1])
    .sort();
}

function assertConfiguredValuesPreserved(expected, actual, path = "config") {
  for (const [key, value] of Object.entries(expected)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      assert.ok(actual?.[key] && typeof actual[key] === "object", `${path}.${key} must remain configured`);
      assertConfiguredValuesPreserved(value, actual[key], `${path}.${key}`);
    } else {
      assert.deepEqual(actual?.[key], value, `${path}.${key} changed`);
    }
  }
}

const clientIds = ["codex", "claude", "dsh", "opencode", "codebuddy", "workbuddy", "trae", "cursor", "qoder", "antigravity", "pi"];
const laterClientFixtures = [
  { client: "opencode", available: { opencodeCliAvailable: true }, detected: /OpenCode CLI: found in PATH/ },
  { client: "codebuddy", available: { codebuddyAvailable: true }, detected: /CodeBuddy CLI: codebuddy 9\.9\.9-test/ },
  { client: "workbuddy", available: { workbuddyAvailable: true }, detected: /WorkBuddy: workbuddy 9\.9\.9-test/ },
  { client: "trae", available: { traeAvailable: true }, detected: /Trae application: detected/ },
  { client: "cursor", available: { cursorAvailable: true }, detected: /Cursor application: detected/ },
  { client: "qoder", available: { qoderAvailable: true }, detected: /Qoder application: detected/ },
  { client: "antigravity", available: { antigravityAvailable: true }, detected: /Antigravity application: detected/ },
  { client: "pi", available: { piAvailable: true }, detected: /Pi application: detected/ },
];

function legacyClientConfig(omitted, selected = "codex") {
  const omittedClients = Array.isArray(omitted) ? omitted : [omitted];
  return ["[clients]", ...clientIds.filter((client) => !omittedClients.includes(client))
    .map((client) => `${client} = ${client === selected}`), ""].join("\n");
}

function setupCompletionPath(memoraxCodeHome) {
  return join(memoraxCodeHome, "runtime", "setup", "setup-completion.json");
}

function clientSelectionMigrationPath(memoraxCodeHome) {
  return join(memoraxCodeHome, "runtime", "setup", "client-selection-migration.json");
}

async function readSetupDiagnostics(run) {
  const directory = join(run.memoraxCodeHome, "runtime", "diagnostics");
  const files = (await readdir(directory)).filter((name) => /^mc-.*\.json$/.test(name));
  return await Promise.all(files.map(async (name) => JSON.parse(await readFile(join(directory, name), "utf8"))));
}

async function assertSetupComplete(run) {
  const completion = JSON.parse(await readFile(setupCompletionPath(run.memoraxCodeHome), "utf8"));
  assert.equal(completion.version, 1);
  assert.equal(completion.state, "complete");
  assert.equal(completion.completedByVersion, "0.0.7-test");
  assert.ok(Number.isFinite(Date.parse(completion.completedAt)));
}

async function assertSetupIncomplete(run) {
  await assert.rejects(
    readFile(setupCompletionPath(run.memoraxCodeHome), "utf8"),
    (error) => error?.code === "ENOENT",
  );
}

// Untrusted Codex Hooks do not block manual setup; the summary names the remedy.
async function assertSetupDegradedByUntrustedCodexHooks(run) {
  assert.equal(run.result.code, 0, run.result.stderr);
  assert.match(run.result.stderr, /Backend and selected adapters: .*Enabled \(degraded\)/);
  assert.match(run.result.stderr, /Codex Hooks: .*Not authorized.*\. Review and authorize them with `memorax-code codex-plugin trust-hooks`\./);
  assert.match(run.log, /^memorax-code start/m);
  await assertSetupComplete(run);
}

async function startMockMemorax({ status = 200, body = { success: true, data: { items: [] } } } = {}) {
  const requests = [];
  const server = createServer((request, response) => {
    let requestBody = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { requestBody += chunk; });
    request.on("end", () => {
      requests.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: requestBody,
      });
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  return {
    requests,
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function runSetup({ existingCache = false, explicitCache = false, codexRegistered, hookRuntimeFailure, failStartOnce = false, adapterStartFailure = false, connectionAuthorityFailure = false, runtimeAuthorityFailureCode, officialMode = false, codexConfig, memoraxCodeConfig, memoraxCodeConfigMode, activeManagedClients, emptyClaudeSettings = false, claudeAvailable = true, claudeVersionFails = false, claudeSettingsText, codexAvailable = true, codexAppOnly = false, vscodeOnly = false, dshProfiles = [], opencodeAvailable = false, opencodeXdgAvailable = false, opencodeCliAvailable = false, codebuddyAvailable = false, codebuddyNativeConfig = false, workbuddyAvailable = false, legacyWorkBuddyInstallation = false, failingBuddyVersion, missingBuddyStatus, traeAvailable = false, cursorAvailable = false, qoderAvailable = false, antigravityAvailable = false, piAvailable = false, skipCodexPluginInstall = false, skipClaudeAdapterInstall = false, skipOpenCodeAdapterInstall = false, skipCodeBuddyAdapterInstall = false, skipWorkBuddyAdapterInstall = false, skipTraeAdapterInstall = false, skipCursorAdapterInstall = false, skipQoderAdapterInstall = false, skipAntigravityAdapterInstall = false, skipPiAdapterInstall = false, unavailableStatus = false, prefixedStatus = false, statusFixture, input = "", nativeSetupArgs = [], interactive = true, npmCommand = "install", updateMode = false, setupMode = "automatic", memoraxVerify, memoraxEnv = {}, memoryStatusFixture, tamperApiKeyAfterStart = false, trialProvisionFailure = false, hookSnapshot = [], hookUpdatePlan = [], hookFullReview = false, hookFullReviewMissing = false, hookSnapshotFails = false, hookCheckFails = false, hookTrustFails = false, detectedUserId = "memory-user", detectedLanguage = "zh", ttyOverride, clientSelectionMigrated = true, earlierSetupCompleted = false, configDuringStart } = {}) {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-setup-"));
  const binDir = join(root, "bin");
  const codexHome = join(root, "codex-home");
  const claudeHome = join(root, "claude-home");
  const opencodeConfigDir = join(root, "opencode-config");
  const xdgConfigHome = join(root, "xdg-config");
  const memoraxCodeHome = join(root, "memorax-code-home");
  const home = join(root, "home");
  const workbuddyHome = join(home, ".workbuddy");
  const codebuddyHome = codebuddyNativeConfig ? join(home, "native-codebuddy-config") : join(home, ".codebuddy");
  const workbuddyCommand = join(home, "Applications", "WorkBuddy.app", "Contents", "Resources", "app.asar.unpacked", "cli", "bin", "codebuddy");
  const traeHome = join(home, ".trae-cn");
  const cursorHome = join(home, ".cursor");
  const qoderHome = join(home, ".qoder");
  const antigravityHome = join(home, ".gemini", "config");
  const piHome = join(home, ".pi", "agent");
  const fakeBin = join(root, "fake-bin");
  const libDir = join(root, "lib");
  const nodeModulesDir = join(root, "node_modules");
  const logPath = join(root, "commands.log");
  const memoraxServer = memoraxVerify ? await startMockMemorax(memoraxVerify) : undefined;
  await mkdir(binDir, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  if (process.platform !== "win32") await symlink(process.execPath, join(fakeBin, "node"));
  await mkdir(libDir, { recursive: true });
  await writeFile(join(libDir, "dsh-plugin-install.mjs"), [
    "export function discoverDshProfiles() {",
    "  const code = process.env.MEMORAX_CODE_TEST_DSH_DISCOVERY_ERROR;",
    "  if (code) throw Object.assign(new Error('profile discovery failed'), { code });",
    "  return JSON.parse(process.env.MEMORAX_CODE_TEST_DSH_PROFILES ?? '[]');",
    "}",
    "",
  ].join("\n"));
  const traeAdapterDir = join(libDir, "memorax-code-trae-adapter", "src");
  await mkdir(traeAdapterDir, { recursive: true });
  await writeFile(join(traeAdapterDir, "adapter-paths.mjs"), [
    "import { homedir } from 'node:os';",
    "import { join, resolve } from 'node:path';",
    "export function defaultTraeHome(env = process.env, home = homedir()) {",
    "  return resolve(env.TRAE_CN_HOME || env.TRAE_HOME || join(home, '.trae-cn'));",
    "}",
    "export function traeInstallationDetected(env = process.env) {",
    "  return env.MEMORAX_CODE_TEST_TRAE_AVAILABLE === '1';",
    "}",
    "",
  ].join("\n"));
  const cursorAdapterDir = join(libDir, "memorax-code-cursor-adapter", "src");
  await mkdir(cursorAdapterDir, { recursive: true });
  await writeFile(join(cursorAdapterDir, "adapter-paths.mjs"), [
    "import { homedir } from 'node:os';",
    "import { join, resolve } from 'node:path';",
    "export function defaultCursorHome(env = process.env, home = homedir()) {",
    "  return resolve(env.CURSOR_HOME || join(home, '.cursor'));",
    "}",
    "export function cursorInstallationDetected(env = process.env) {",
    "  return env.MEMORAX_CODE_TEST_CURSOR_AVAILABLE === '1';",
    "}",
    "",
  ].join("\n"));
  const qoderAdapterDir = join(libDir, "memorax-code-qoder-adapter", "src");
  await mkdir(qoderAdapterDir, { recursive: true });
  await writeFile(join(qoderAdapterDir, "adapter-paths.mjs"), [
    "import { homedir } from 'node:os';",
    "import { join, resolve } from 'node:path';",
    "export function defaultQoderHome(env = process.env, home = homedir()) {",
    "  return resolve(env.QODER_CONFIG_DIR || join(home, '.qoder'));",
    "}",
    "export function qoderInstallationDetected(env = process.env) {",
    "  return env.MEMORAX_CODE_TEST_QODER_AVAILABLE === '1';",
    "}",
    "",
  ].join("\n"));
  const piAdapterDir = join(libDir, "memorax-code-pi-adapter", "src");
  await mkdir(piAdapterDir, { recursive: true });
  await copyFile(new URL("../../../ts/memorax-code-pi-adapter/src/adapter-paths.mjs", import.meta.url), join(piAdapterDir, "adapter-paths.mjs"));
  await copyFile(new URL("../lib/client-discovery.mjs", import.meta.url), join(libDir, "client-discovery.mjs"));
  const antigravityAdapterDir = join(libDir, "memorax-code-antigravity-adapter", "src");
  await mkdir(antigravityAdapterDir, { recursive: true });
  await writeFile(join(antigravityAdapterDir, "adapter-paths.mjs"), [
    "export const defaultAntigravityHome = () => process.env.ANTIGRAVITY_CONFIG_DIR;",
    "export const antigravityInstallationDetected = () => process.env.MEMORAX_CODE_TEST_ANTIGRAVITY_AVAILABLE === '1';",
  ].join("\n"));
  await mkdir(nodeModulesDir, { recursive: true });
  await copyFile(setupPath, join(binDir, "memorax-code-setup.mjs"));
  const adapterCommonDir = await stageAdapterCommon(root);
  for (const file of ["src/config.mjs", "src/hook-manifest.mjs", "src/runtime-observation.mjs", ".codebuddy-plugin/plugin.json"]) {
    const target = join(libDir, "memorax-code-codebuddy-adapter", file);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(new URL(`../../../ts/memorax-code-codebuddy-adapter/${file}`, import.meta.url), target);
  }
  await copyFile(clientHookRuntimePath, join(libDir, "client-hook-runtime.mjs"));
  await copyFile(setupReconcilePath, join(libDir, "setup-reconcile.mjs"));
  await copyFile(setupApiKeyInputPath, join(libDir, "setup-api-key-input.mjs"));
  for (const file of ["setup-diagnostics.mjs", "trial-provision-client.mjs", "trial-provision-flow.mjs", "trial-plugin-mark.mjs"]) {
    await copyFile(new URL(`../lib/${file}`, import.meta.url), join(libDir, file));
  }
  await writeFile(join(libDir, "setup-memory-preferences.mjs"), [
    "export function detectSetupMemoryPreferences() {",
    `  return Object.freeze(${JSON.stringify({
      ...(detectedUserId ? { userId: detectedUserId } : {}),
      ...(detectedLanguage ? { outputLanguage: detectedLanguage } : {}),
    })});`,
    "}",
    "",
  ].join("\n"));
  const trialReadyMarker = join(memoraxCodeHome, "runtime", "credentials", "trial-ready-test");
  await writeFile(join(libDir, "trial-setup.mjs"), [
    "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';",
    "import { dirname } from 'node:path';",
    "import { TrialProvisionFlowError } from './trial-provision-flow.mjs';",
    "export { trialProvisionFailureDetails as trialSetupFailureDetails } from './trial-provision-flow.mjs';",
    "export async function ensureTrialSetupCredential() {",
    `  appendFileSync(${JSON.stringify(logPath)}, 'trial-provision\\n');`,
    `  if (${JSON.stringify(trialProvisionFailure)}) {`,
    "    throw new TrialProvisionFlowError('credential_failure', {",
    "      stage: 'credential_load',",
    "      error: Object.assign(new Error('redacted trial failure'), { code: 'TRIAL_CREDENTIAL_BACKEND_ERROR', reason: 'backend_unavailable' }),",
    "    });",
    "  }",
    `  mkdirSync(dirname(${JSON.stringify(trialReadyMarker)}), { recursive: true });`,
    `  writeFileSync(${JSON.stringify(trialReadyMarker)}, 'ready\\n');`,
    `  return { status: 'ready', provisioned: true, accountId: '9001', projectId: '9002', apiKey: ${JSON.stringify(trialApiKey)} };`,
    "}",
    "export async function loadReadyTrialSetupCredential() {",
    `  appendFileSync(${JSON.stringify(logPath)}, 'trial-load\\n');`,
    `  return { status: 'ready', provisioned: false, accountId: '9001', projectId: '9002', apiKey: ${JSON.stringify(trialApiKey)} };`,
    "}",
    "",
  ].join("\n"));
  const codexAdapterDir = join(libDir, "memorax-code-codex-adapter");
  const claudeAdapterDir = join(libDir, "memorax-code-claude-adapter");
  for (const adapterDir of [codexAdapterDir, claudeAdapterDir]) {
    await mkdir(join(adapterDir, "src"), { recursive: true });
    await mkdir(join(adapterDir, "runtime-hooks"), { recursive: true });
    await writeFile(join(adapterDir, "src", "runtime-marker.mjs"), "export const runtimeMarker = 'A';\n");
    await writeFile(join(adapterDir, "runtime-hooks", "runtime-marker.mjs"), "export const runtimeMarker = 'A';\n");
  }
  for (const file of [
    "adapter-paths.mjs",
    "config.mjs",
    "session-registry.mjs",
  ]) {
    await copyFile(join(codexAdapterSourceRoot, "src", file), join(codexAdapterDir, "src", file));
  }
  await mkdir(join(codexAdapterDir, "hooks"), { recursive: true });
  await copyFile(codexRuntimeShellPath, join(codexAdapterDir, "hooks", "runtime-shell.json"));
  const codexShell = JSON.parse(await readFile(codexRuntimeShellPath, "utf8"));
  await mkdir(join(codexAdapterDir, ".codex-plugin"), { recursive: true });
  await writeFile(join(codexAdapterDir, ".codex-plugin", "plugin.json"), `${JSON.stringify({
    name: "memorax-code-codex-adapter",
    version: codexShell.shellVersion,
  })}\n`);
  for (const file of ["hooks.json", "runtime-hook.mjs", "hook-launcher.mjs"]) {
    await writeFile(join(codexAdapterDir, "hooks", file), "{}\n");
  }
  for (const component of [
    "capture-cwd",
    "ensure-backend",
    "memory-skill-reminder",
    "memory-writeback",
  ]) {
    await writeFile(
      join(codexAdapterDir, "runtime-hooks", `${component}.mjs`),
      `export const component = ${JSON.stringify(component)};\n`,
    );
  }
  for (const component of [
    "capture-cwd",
    "ensure-backend",
    "memory-cli-session",
    "memory-skill-reminder",
    "memory-turn",
  ]) {
    await writeFile(
      join(claudeAdapterDir, "runtime-hooks", `${component}.mjs`),
      `export const component = ${JSON.stringify(component)};\n`,
    );
  }
  await writeFile(join(root, "package.json"), `${JSON.stringify({
    name: "@memorax/memorax-code-test",
    version: "0.0.7-test",
    type: "module",
  }, null, 2)}\n`);
  await copyFile(claudeCommandResolverPath, join(libDir, "resolve-claude-command.mjs"));
  await copyFile(codexCommandResolverPath, join(libDir, "resolve-codex-command.mjs"));
  await copyFile(codeBuddyCommandResolverPath, join(libDir, "codebuddy-command-discovery.mjs"));
  // Only absent runtimes are stubbed, so setup cannot discover a developer app.
  // Present clients still exercise the real resolver and Windows npm layout.
  await writeFile(join(libDir, "resolve-codebuddy-command.mjs"), [
    'export * from "./codebuddy-command-discovery.mjs";',
    'import * as runtime from "./codebuddy-command-discovery.mjs";',
    ...[["CodeBuddy", codebuddyAvailable], ["WorkBuddy", workbuddyAvailable]].map(([name, available]) =>
      `export function ensure${name}CommandEnv() { return ${available ? `runtime.ensure${name}CommandEnv()` : '{ command: "codebuddy", source: "unavailable" }'}; }`),
  ].join("\n"));
  await copyFile(vscodeExtensionCommandPath, join(libDir, "vscode-extension-command.mjs"));
  await copyFile(windowsCliInvocationPath, join(libDir, "windows-cli-invocation.mjs"));
  await symlink(smolTomlPath, join(nodeModulesDir, "smol-toml"), "dir");
  await writeFile(join(binDir, "memorax-code.mjs"), [
    "#!/usr/bin/env node",
    "import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "import { writeDiagnosticRecord } from '../lib/memorax-code-adapter-common/src/diagnostic-record.mjs';",
    `appendFileSync(${JSON.stringify(logPath)}, 'memorax-code ' + process.argv.slice(2).join(' ') + '\\n');`,
    `if (${JSON.stringify(tamperApiKeyAfterStart)} && process.argv[2] === 'start') {`,
    "  const path = join(process.env.MEMORAX_CODE_HOME, 'config.toml');",
    "  writeFileSync(path, readFileSync(path, 'utf8').replace(/^api_key =.*$/m, 'api_key = \"replaced-fixture-key\"'));",
    "}",
    `if (${JSON.stringify(configDuringStart)} !== undefined && process.argv[2] === 'start') writeFileSync(join(process.env.MEMORAX_CODE_HOME, 'config.toml'), ${JSON.stringify(configDuringStart)});`,
    `if (process.env.MEMORAX_CODE_DSH_ADAPTER_OPTIONAL === '1') appendFileSync(${JSON.stringify(logPath)}, 'dsh-adapter-optional ' + process.argv[2] + '\\n');`,
    `if (process.argv[2] === 'codex-plugin') appendFileSync(${JSON.stringify(logPath)}, 'codex-runtime ' + (process.env.CODEX_CLI_PATH ?? '') + '\\n');`,
    "if (process.argv[2] === '--version') { console.log('memorax-code 0.1.1-test'); process.exit(0); }",
    "if (process.argv[2] === 'codex-plugin' && process.argv[3] === process.env.MEMORAX_CODE_TEST_PLUGIN_FAIL_ACTION) {",
    "  console.error('fixture plugin failure: SAFE_DELETE_BULK_CONFIRM_REQUIRED');",
    "  process.exit(7);",
    "}",
    "if (process.argv[2] === 'codex-plugin' && process.argv[3] === 'registration') {",
    "  const delay = Number(process.env.MEMORAX_CODE_TEST_CODEX_REGISTRATION_DELAY_MS ?? 0);",
    "  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));",
    `  const registered = ${JSON.stringify(codexRegistered ?? (existingCache || explicitCache))};`,
    "  console.log(JSON.stringify({ ok: true, action: 'codex-plugin-registration', available: registered, registered, enabled: registered, version: registered ? '0.1.0' : undefined }));",
    "  process.exit(0);",
    "}",
    `const hookSnapshot = ${JSON.stringify(hookSnapshot)};`,
    `const hookUpdatePlan = ${JSON.stringify(hookUpdatePlan)};`,
    "if (process.argv[2] === 'codex-plugin' && process.argv[3] === 'hooks') {",
    `  if (${JSON.stringify(hookSnapshotFails)}) {`,
    "    const failure = { errorCode: 'CLIENT_HOOKS_READ_FAILED', stage: 'hooks-read', failureReason: 'invalid_response', error: 'Hook discovery returned an invalid result.', impact: 'Hook trust could not be checked.', userAction: 'Check the native plugin state.' };",
    "    const diagnostic = writeDiagnosticRecord(process.env.MEMORAX_CODE_HOME, { source: 'memorax-code', operation: 'client.deploy', client: 'codex', ...failure });",
    "    console.log(JSON.stringify({ ok: false, clientFailures: [{ client: 'codex', failure, diagnostic }] }));",
    "    process.exit(7);",
    "  }",
    "  console.log(JSON.stringify({ ok: true, action: 'codex-plugin-hooks', hooks: hookSnapshot }));",
    "  process.exit(0);",
    "}",
    "if (process.argv[2] === 'codex-plugin' && process.argv[3] === 'trust-hooks') {",
    "  if (process.argv.includes('--check')) {",
    `    if (${JSON.stringify(hookCheckFails)}) process.exit(7);`,
    "    const hookCheckReport = { ok: true, action: 'codex-plugin-trust-hooks', hooks: hookUpdatePlan, trustedHooks: 0 };",
    `    if (!${JSON.stringify(hookFullReviewMissing)}) hookCheckReport.requiresFullReview = ${JSON.stringify(hookFullReview)};`,
    "    console.log(JSON.stringify(hookCheckReport));",
    "    process.exit(0);",
    "  }",
    `  appendFileSync(${JSON.stringify(logPath)}, 'hook-trust-selection ' + (process.env.MEMORAX_CODE_CODEX_HOOK_TRUST_SELECTION_JSON ?? '') + '\\n');`,
    `  if (${JSON.stringify(hookTrustFails)}) process.exit(7);`,
    "  console.log(JSON.stringify({ ok: true, action: 'codex-plugin-trust-hooks', hooks: hookUpdatePlan, trustedHooks: hookUpdatePlan.length }));",
    "  process.exit(0);",
    "}",
    `const failMarker = ${JSON.stringify(join(root, "failed-start-once"))};`,
    "if (process.argv[2] === 'start' && process.env.MEMORAX_CODE_TEST_RUNTIME_AUTHORITY_FAILURE) {",
    "  const code = process.env.MEMORAX_CODE_TEST_RUNTIME_AUTHORITY_FAILURE;",
    "  const failure = { source: 'memorax-code', operation: 'start', version: '0.0.7-test', errorCode: code, stage: 'resolve_connection', systemCode: 'EACCES', processState: 'not-started', error: 'Backend runtime authority requires repair', impact: 'Backend was not started.', userAction: 'Inspect the private connection record before retrying.' };",
    "  const diagnostic = writeDiagnosticRecord(process.env.MEMORAX_CODE_HOME, failure);",
    "  console.log(JSON.stringify({ ok: false, action: 'start', backend: { ok: false, errorCode: code }, failure, diagnostic }));",
    "  process.exit(7);",
    "}",
    "if (process.argv[2] === 'start' && process.env.MEMORAX_CODE_TEST_FAIL_START_ONCE === '1' && !existsSync(failMarker)) {",
    "  writeFileSync(failMarker, '1');",
    "  console.error('fake memorax-code start failure');",
    "  process.exit(7);",
    "}",
    "if (process.argv[2] === 'start' && process.env.MEMORAX_CODE_TEST_ADAPTER_START_FAILURE === '1') {",
    "  console.log(JSON.stringify({",
    "    ok: false, action: 'start',",
    "    backend: { ok: true, reason: 'trae_adapter_enable_failed_backend_recovered', warnings: [{ message: 'Backend persistence warning', errorCode: 'EIO' }] },",
    "    traeAdapter: { ok: false, action: 'enable', stage: 'skill-publish', errorCode: 'EPERM', error: 'rename denied' },",
    "  }));",
    "  process.exit(7);",
    "}",
    "if (process.argv[2] === 'start') {",
    "  const preservedGeneration = process.env.MEMORAX_CODE_TEST_PRESERVED_HOOK_GENERATION;",
    "  if (preservedGeneration) {",
    "    const generationsRoot = join(process.env.MEMORAX_CODE_HOME, 'runtime', 'client-hooks', 'generations');",
    "    for (const generationId of readdirSync(generationsRoot)) {",
    "      if (generationId !== preservedGeneration) rmSync(join(generationsRoot, generationId, 'generation.json'), { force: true });",
    "    }",
    "  }",
    "  const pendingHookRuntime = process.env.MEMORAX_CODE_PENDING_CLIENT_HOOK_RUNTIME_V1;",
    "  if (pendingHookRuntime) {",
    "    try {",
    `      const runtime = await import(${JSON.stringify(pathToFileURL(join(
      adapterCommonDir,
      "hooks",
      "hook-runtime-generation.mjs",
    )).href)});`,
    "      const pending = JSON.parse(pendingHookRuntime);",
    "      runtime.activateClientHookRuntimeGeneration({",
    "        memoraxCodeHome: pending.memoraxCodeHome,",
    "        generation: pending.generation,",
    "      });",
    "    } catch (error) {",
    "      console.error('Client Hook runtime activation failed: ' + (error?.message ?? String(error)));",
    "      process.exit(7);",
    "    }",
    "  }",
    "  const optionalDshUnavailable = process.env.MEMORAX_CODE_TEST_DSH_ENABLED !== '1' && process.argv[process.argv.indexOf('--clients') + 1]?.split(',').includes('dsh');",
    "  console.log(JSON.stringify({ ok: true, action: 'start', backend: { ok: true }, ...(optionalDshUnavailable ? { dshAdapter: { ok: false, action: 'enable', optional: true, reason: 'runtime_not_detected' } } : {}) }));",
    "  console.error('fake memorax-code start output');",
    "  if (process.env.MEMORAX_CODE_BACKEND_SUPPRESS_GUIDANCE === '1') console.error('suppressed guidance env seen');",
    "}",
    "if (process.argv[2] === 'stop') console.error('fake memorax-code stop output');",
    "if (process.argv[2] === 'status') {",
    "  const ids = ['codex', 'claude', 'dsh', 'opencode', 'codebuddy', 'workbuddy', 'trae', 'cursor', 'qoder', 'antigravity', 'pi'];",
    "  const selection = process.argv[process.argv.indexOf('--clients') + 1];",
    "  const selected = ids.filter((id) => selection === 'all' || selection.split(',').includes(id));",
    "  const humanStatus = process.env.MEMORAX_CODE_TEST_PREFIXED_STATUS === '1'",
    "    ? '\\x1b[36mClient prêt : LIBELLÉ_DE_TEST\\x1b[0m'",
    "    : ['memorax-code: ok', 'backend: ok', ...selected.map((id) => id + ' adapter: ok')].join('\\n');",
    "  if (!process.argv.includes('--json')) { console.log(humanStatus); process.exit(0); }",
    `  const fixture = ${JSON.stringify(statusFixture)};`,
    "  if (fixture) {",
    "    console.log(fixture.output);",
    "    console.error(fixture.stderr ?? humanStatus);",
    "    process.exit(fixture.exitCode ?? 0);",
    "  }",
    "  const clients = {};",
    "  const adapters = {};",
    "  for (const id of selected) {",
    "    if (id === process.env.MEMORAX_CODE_TEST_MISSING_BUDDY_STATUS) continue;",
    "    const optionalUnavailable = id === 'dsh' && process.env.MEMORAX_CODE_TEST_DSH_ENABLED !== '1';",
    "    const optionalClaude = id === 'claude' && selected.includes('codex') && process.env.MEMORAX_CODE_TEST_UNAVAILABLE_STATUS === '1';",
    "    const ready = !optionalUnavailable && !optionalClaude;",
    "    const integration = ['dsh', 'opencode'].includes(id) ? 'plugin' : 'hooks';",
    "    clients[id] = { ready, accepted: ready || optionalUnavailable || optionalClaude, optionalUnavailable,",
    "      installed: ready, enabled: ready, integration, activationRequired: id === 'trae',",
    "      ...(id === 'trae' ? { hookStatus: 'unverified', configured: true, runtimeObserved: false } : {}) };",
    "    adapters[id + 'Adapter'] = { ok: !optionalUnavailable, installed: ready, enabled: ready, integration };",
    "  }",
    "  let managedClients;",
    "  try { managedClients = JSON.parse(readFileSync(join(process.env.MEMORAX_CODE_HOME, 'runtime', 'backend', 'managed-clients.json'), 'utf8')); } catch {}",
    "  const ok = Object.values(clients).every((client) => client.accepted);",
    "  console.log(JSON.stringify({ ok, action: 'status', backend: { ok: true }, ...adapters,",
    "    summary: { version: 1, backendReady: true, clients, managedClients }, message: humanStatus }));",
    "  process.exit(ok ? 0 : 1);",
    "}",
    "process.exit(0);",
    "",
  ].join("\n"), { mode: 0o755 });
  await writeFile(join(binDir, "memorax-cli.mjs"), [
    "#!/usr/bin/env node",
    "import { appendFileSync, existsSync, readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    `appendFileSync(${JSON.stringify(logPath)}, 'memorax-cli ' + process.argv.slice(2).join(' ') + '\\n');`,
    "if (process.argv[2] !== 'status' || !process.argv.includes('--config-only')) process.exit(2);",
    "if (process.env.MEMORAX_CODE_TEST_MEMORY_STATUS_OUTPUT !== undefined) {",
    "  process.stdout.write(process.env.MEMORAX_CODE_TEST_MEMORY_STATUS_OUTPUT);",
    "  process.exit(Number(process.env.MEMORAX_CODE_TEST_MEMORY_STATUS_EXIT_CODE ?? 0));",
    "}",
    "const { parse } = await import('smol-toml');",
    "let fileConfig = {};",
    "try { fileConfig = parse(readFileSync(join(process.env.MEMORAX_CODE_HOME, 'config.toml'), 'utf8')); } catch {}",
    "const apiKey = String(process.env.MEMORAX_CODE_MEMORAX_API_KEY ?? fileConfig.memorax?.api_key ?? '').trim();",
    "const userId = String(process.env.MEMORAX_CODE_MEMORAX_USER_ID ?? fileConfig.memorax?.user_id ?? '').trim();",
    `const trialReady = existsSync(${JSON.stringify(trialReadyMarker)});`,
    "const configured = Boolean(userId && (apiKey || trialReady));",
    "const globalEnabled = process.env.MEMORAX_CODE_MEMORAX_WRITEBACK_ENABLED !== 'false';",
    "const directValue = process.env.MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED ?? fileConfig.memory?.writeback?.enabled;",
    "const directConfigured = directValue === true || ['1', 'true', 'yes', 'on'].includes(String(directValue ?? '').toLowerCase());",
    "const maxTurns = Number(process.env.MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_MAX_TURNS ?? fileConfig.memory?.writeback?.buffer_max_turns ?? 8);",
    "const writebackEnabled = globalEnabled && directConfigured && maxTurns !== -1;",
    "console.log(JSON.stringify({",
    "  ok: configured,",
    "  action: 'memory.status',",
    "  provider: 'memory.memorax',",
    "  config: { configured, writeback: { globalEnabled, writebackEnabled } },",
    "  ...(configured ? {} : { error: 'MemoraX credentials are required' }),",
    "}));",
    "process.exit(configured ? 0 : 1);",
    "",
  ].join("\n"), { mode: 0o755 });
  if (codexAvailable) {
    await writeMockNodeCommand(join(fakeBin, "codex"), [
      "#!/usr/bin/env node",
      "import { appendFileSync } from 'node:fs';",
      `appendFileSync(${JSON.stringify(logPath)}, 'codex ' + process.argv.slice(2).join(' ') + '\\n');`,
      "if (process.argv[2] === '--version') console.log('codex 9.9.9-test');",
      "process.exit(0);",
      "",
    ]);
  }
  if (codexAppOnly) {
    const appCodex = process.platform === "win32"
      ? join(codexHome, "plugins", ".plugin-appserver", "codex.exe")
      : join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex");
    await mkdir(dirname(appCodex), { recursive: true });
    if (process.platform === "win32") {
      await copyFile(process.execPath, appCodex);
    } else {
      await writeMockNodeCommand(appCodex, [
        "#!/usr/bin/env node",
        "import { appendFileSync } from 'node:fs';",
        `appendFileSync(${JSON.stringify(logPath)}, 'app-codex ' + process.argv.slice(2).join(' ') + '\\n');`,
        "if (process.argv[2] === '--version') console.log('codex-app 9.9.9-test');",
        "process.exit(0);",
        "",
      ]);
    }
  }
  if (vscodeOnly) {
    await writeMockVsCodeRuntimes({ home, logPath });
  }
  if (claudeAvailable) {
    await writeMockNodeCommand(join(fakeBin, "claude"), [
      "#!/usr/bin/env node",
      "import { appendFileSync } from 'node:fs';",
      `appendFileSync(${JSON.stringify(logPath)}, 'claude ' + process.argv.slice(2).join(' ') + '\\n');`,
      `if (process.argv[2] === '--version') { ${claudeVersionFails ? "console.error('broken Claude CLI'); process.exit(7);" : "console.log('claude 9.9.9-test');"} }`,
      "process.exit(0);",
      "",
    ]);
  }
  if (opencodeCliAvailable) {
    const executable = join(fakeBin, process.platform === "win32" ? "opencode.cmd" : "opencode");
    await writeMockNodeCommand(executable, "#!/usr/bin/env node\nprocess.exit(0);\n");
  }
  if (codebuddyAvailable) {
    await mkdir(codebuddyHome, { recursive: true });
    await writeMockNodeCommand(join(fakeBin, "codebuddy"), [
      "#!/usr/bin/env node",
      "import { appendFileSync } from 'node:fs';",
      `appendFileSync(${JSON.stringify(logPath)}, 'codebuddy ' + process.argv.slice(2).join(' ') + '\\n');`,
      `if (${JSON.stringify(failingBuddyVersion === "codebuddy")}) { console.error("fixture runtime version check failed"); process.exit(2); }`,
      "if (process.argv[2] === '--version') console.log('codebuddy 9.9.9-test');",
      "process.exit(0);",
      "",
    ], { npmCodeBuddy: true });
  }
  if (workbuddyAvailable) {
    await mkdir(workbuddyHome, { recursive: true });
    await mkdir(dirname(workbuddyCommand), { recursive: true });
    await writeMockNodeCommand(workbuddyCommand, [
      "#!/usr/bin/env node",
      "import { appendFileSync } from 'node:fs';",
      `appendFileSync(${JSON.stringify(logPath)}, 'workbuddy ' + process.argv.slice(2).join(' ') + '\\n');`,
      `if (${JSON.stringify(failingBuddyVersion === "workbuddy")}) { console.error("fixture runtime version check failed"); process.exit(2); }`,
      "if (process.argv[2] === '--version') console.log('workbuddy 9.9.9-test');",
    ].join("\n"));
  }

  if (legacyWorkBuddyInstallation) {
    const pluginRoot = join(workbuddyHome, "plugins", "marketplaces", "memorax-code-local", "plugins", "memorax-code-codebuddy-adapter");
    await mkdir(pluginRoot, { recursive: true });
    await writeFile(join(pluginRoot, ".memorax-code-package.json"), JSON.stringify({
      version: 1,
      codeBuddyHome: workbuddyHome,
      codeBuddyCommand: workbuddyCommand,
    }));
  }
  if (traeAvailable) await mkdir(traeHome, { recursive: true });
  if (cursorAvailable) await mkdir(cursorHome, { recursive: true });
  if (qoderAvailable) await mkdir(qoderHome, { recursive: true });
  if (antigravityAvailable) await mkdir(antigravityHome, { recursive: true });
  if (piAvailable) await mkdir(piHome, { recursive: true });
  const cacheMarketplace = existingCache ? "personal" : explicitCache ? "memorax-code" : undefined;
  if (cacheMarketplace) {
    const cacheDir = join(codexHome, "plugins", "cache", cacheMarketplace, "memorax-code-codex-adapter", "0.1.0");
    await mkdir(cacheDir, { recursive: true });
  }
  if (officialMode || codexConfig) {
    await mkdir(codexHome, { recursive: true });
    if (officialMode) await writeFile(join(codexHome, "auth.json"), `${JSON.stringify({ OPENAI_API_KEY: "auth-json-key" })}\n`);
    await writeFile(join(codexHome, "config.toml"), codexConfig ?? 'model_provider = "openai"\nmodel = "gpt-5.5"\n');
  }
  const initialMemoraxCodeConfig = memoraxCodeConfig ?? (npmCommand === "update"
    ? "[clients]\ncodex = true\nclaude = true\n"
    : undefined);
  if (initialMemoraxCodeConfig !== undefined) {
    await mkdir(memoraxCodeHome, { recursive: true });
    await writeFile(join(memoraxCodeHome, "config.toml"), initialMemoraxCodeConfig, "utf8");
    if (memoraxCodeConfigMode !== undefined) await chmod(join(memoraxCodeHome, "config.toml"), memoraxCodeConfigMode);
    if (clientSelectionMigrated) {
      await mkdir(dirname(clientSelectionMigrationPath(memoraxCodeHome)), { recursive: true });
      await writeFile(clientSelectionMigrationPath(memoraxCodeHome), '{ "version": 1 }\n');
    }
    if (earlierSetupCompleted) {
      await mkdir(dirname(setupCompletionPath(memoraxCodeHome)), { recursive: true });
      await writeFile(setupCompletionPath(memoraxCodeHome), `${JSON.stringify({
        version: 1,
        state: "complete",
        completedAt: "2026-10-01T00:00:00.000Z",
        completedByVersion: "0.1.22",
      })}\n`);
    }
  }
  if (activeManagedClients !== undefined) {
    await mkdir(join(memoraxCodeHome, "runtime", "backend"), { recursive: true });
    await writeFile(
      join(memoraxCodeHome, "runtime", "backend", "managed-clients.json"),
      `${JSON.stringify(activeManagedClients)}\n`,
      { mode: 0o600 },
    );
  }
  await mkdir(claudeHome, { recursive: true });
  const claudeSettings = emptyClaudeSettings
    ? {}
    : { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com", ANTHROPIC_API_KEY: "test-key" } };
  await writeFile(join(claudeHome, "settings.json"), claudeSettingsText ?? `${JSON.stringify(claudeSettings, null, 2)}\n`);
  if (opencodeAvailable) await mkdir(opencodeConfigDir, { recursive: true });
  if (opencodeXdgAvailable) await mkdir(join(xdgConfigHome, "opencode"), { recursive: true });

  let activeHookRuntimeBefore;
  if (hookRuntimeFailure) {
    await writeFile(join(root, "package.json"), `${JSON.stringify({
      name: "@memorax/memorax-code-test",
      version: "0.0.6-test",
      type: "module",
    }, null, 2)}\n`);
    const runtime = await import(pathToFileURL(join(
      adapterCommonDir,
      "hooks",
      "hook-runtime-generation.mjs",
    )).href);
    const generation = runtime.stageClientHookRuntimeGeneration({
      packageRoot: root,
      memoraxCodeHome,
    });
    activeHookRuntimeBefore = runtime.activateClientHookRuntimeGeneration({
      memoraxCodeHome,
      generation,
    });
    await writeFile(join(root, "package.json"), `${JSON.stringify({
      name: "@memorax/memorax-code-test",
      version: "0.0.7-test",
      type: "module",
    }, null, 2)}\n`);
    await writeFile(
      join(codexAdapterDir, "runtime-hooks", "runtime-marker.mjs"),
      "export const runtimeMarker = 'B';\n",
    );
    if (hookRuntimeFailure === "stage") {
      await rm(join(claudeAdapterDir, "runtime-hooks"), { recursive: true, force: true });
    }
  }

  const setupEntrypoint = ttyOverride
    ? join(root, "setup-runner.mjs")
    : join(binDir, "memorax-code-setup.mjs");
  if (ttyOverride) {
    await writeFile(setupEntrypoint, [
      `Object.defineProperty(process.stdin, "isTTY", { value: ${JSON.stringify(ttyOverride.stdin)} });`,
      `Object.defineProperty(process.stderr, "isTTY", { value: ${JSON.stringify(ttyOverride.stderr)} });`,
      'await import("./bin/memorax-code-setup.mjs");',
      "",
    ].join("\n"));
  }
  const childEnv = {
    ...process.env,
    ...(memoraxServer ? {
      MEMORAX_CODE_MEMORAX_ENDPOINT: memoraxServer.url,
    } : {}),
    CODEX_HOME: codexHome,
    HOME: home,
    ...(process.platform === "win32" ? {
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
    } : {}),
    CLAUDE_CONFIG_DIR: claudeHome,
    OPENCODE_CONFIG_DIR: opencodeAvailable ? opencodeConfigDir : "",
    XDG_CONFIG_HOME: opencodeXdgAvailable ? xdgConfigHome : "",
    CODEBUDDY_HOME: "",
    WORKBUDDY_HOME: workbuddyHome,
    CODEBUDDY_CONFIG_DIR: codebuddyNativeConfig ? codebuddyHome : "",
    TRAE_CN_HOME: traeHome,
    CURSOR_HOME: cursorHome,
    QODER_CONFIG_DIR: qoderHome,
    ANTIGRAVITY_CONFIG_DIR: antigravityHome,
    PI_CODING_AGENT_DIR: piHome,
    MEMORAX_CODE_PI_COMMAND: join(fakeBin, "unavailable-pi"),
    GEMINI_CLI_HOME: home,
    TRAE_HOME: "",
    MEMORAX_CODE_HOME: memoraxCodeHome,
    PATH: codexAppOnly || vscodeOnly
      ? fakeBin
      : `${fakeBin}${delimiter}${pathWithoutCommand("opencode", process.env.PATH)}`,
    npm_command: npmCommand,
    MEMORAX_CODE_SETUP_UPDATE: updateMode ? "1" : "0",
    MEMORAX_CODE_SETUP_MODE: setupMode,
    MEMORAX_CODE_SETUP_VERBOSE: "1",
    MEMORAX_CODE_SETUP_ASSUME_INTERACTIVE: interactive ? "1" : "0",
    MEMORAX_CODE_SKIP_CODEX_PLUGIN_INSTALL: skipCodexPluginInstall ? "1" : "0",
    MEMORAX_CODE_SKIP_CLAUDE_ADAPTER_INSTALL: skipClaudeAdapterInstall ? "1" : "0",
    MEMORAX_CODE_SKIP_OPENCODE_ADAPTER_INSTALL: skipOpenCodeAdapterInstall ? "1" : "0",
    MEMORAX_CODE_SKIP_CODEBUDDY_ADAPTER_INSTALL: skipCodeBuddyAdapterInstall ? "1" : "0",
    MEMORAX_CODE_SKIP_WORKBUDDY_ADAPTER_INSTALL: skipWorkBuddyAdapterInstall ? "1" : "0",
    MEMORAX_CODE_TEST_MISSING_BUDDY_STATUS: missingBuddyStatus ?? "",
    MEMORAX_CODE_SKIP_TRAE_ADAPTER_INSTALL: skipTraeAdapterInstall ? "1" : "0",
    MEMORAX_CODE_SKIP_CURSOR_ADAPTER_INSTALL: skipCursorAdapterInstall ? "1" : "0",
    MEMORAX_CODE_SKIP_QODER_ADAPTER_INSTALL: skipQoderAdapterInstall ? "1" : "0",
    MEMORAX_CODE_SKIP_PI_ADAPTER_INSTALL: skipPiAdapterInstall ? "1" : "0",
    MEMORAX_CODE_SKIP_ANTIGRAVITY_ADAPTER_INSTALL: skipAntigravityAdapterInstall ? "1" : "0",
    MEMORAX_CODE_TEST_TRAE_AVAILABLE: traeAvailable ? "1" : "0",
    MEMORAX_CODE_TEST_CURSOR_AVAILABLE: cursorAvailable ? "1" : "0",
    MEMORAX_CODE_TEST_QODER_AVAILABLE: qoderAvailable ? "1" : "0",
    MEMORAX_CODE_TEST_ANTIGRAVITY_AVAILABLE: antigravityAvailable ? "1" : "0",
    MEMORAX_CODE_TEST_FAIL_START_ONCE: failStartOnce ? "1" : "0",
    MEMORAX_CODE_TEST_ADAPTER_START_FAILURE: adapterStartFailure ? "1" : "0",
    MEMORAX_CODE_TEST_RUNTIME_AUTHORITY_FAILURE: runtimeAuthorityFailureCode
      ?? (connectionAuthorityFailure ? "BACKEND_CONNECTION_AUTHORITY_INVALID" : ""),
    MEMORAX_CODE_TEST_UNAVAILABLE_STATUS: unavailableStatus ? "1" : "0",
    MEMORAX_CODE_TEST_PREFIXED_STATUS: prefixedStatus ? "1" : "0",
    MEMORAX_CODE_TEST_DSH_PROFILES: JSON.stringify(dshProfiles.map((name) => ({ name }))),
    MEMORAX_CODE_TEST_DSH_ENABLED: dshProfiles.length > 0 ? "1" : "0",
    MEMORAX_CODE_TEST_PRESERVED_HOOK_GENERATION: hookRuntimeFailure === "activation"
      ? activeHookRuntimeBefore.generationId
      : "",
  };
  delete childEnv.CODEX_CLI_PATH;
  delete childEnv.MEMORAX_CODE_CODEX_COMMAND;
  delete childEnv.MEMORAX_CODE_CLAUDE_COMMAND;
  delete childEnv.MEMORAX_CODE_CODEBUDDY_COMMAND;
  delete childEnv.CODEBUDDY_CLI_PATH;
  delete childEnv.WORKBUDDY_CODEBUDDY_PATH;
  delete childEnv.MEMORAX_CODE_WORKBUDDY_COMMAND;
  if (workbuddyAvailable) childEnv.MEMORAX_CODE_WORKBUDDY_COMMAND = workbuddyCommand;
  delete childEnv.MEMORAX_CODE_MEMORAX_API_KEY;
  delete childEnv.MEMORAX_CODE_MEMORAX_USER_ID;
  delete childEnv.MEMORAX_CODE_MEMORAX_WRITEBACK_ENABLED;
  delete childEnv.MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED;
  delete childEnv.MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_MAX_TURNS;
  delete childEnv.MEMORAX_CODE_TEST_MEMORY_STATUS_OUTPUT;
  delete childEnv.MEMORAX_CODE_TEST_MEMORY_STATUS_EXIT_CODE;
  Object.assign(childEnv, memoraxEnv);
  if (memoryStatusFixture) {
    childEnv.MEMORAX_CODE_TEST_MEMORY_STATUS_OUTPUT = memoryStatusFixture.output;
    childEnv.MEMORAX_CODE_TEST_MEMORY_STATUS_EXIT_CODE = String(memoryStatusFixture.exitCode);
  }
  if (!claudeAvailable && !vscodeOnly) {
    childEnv.MEMORAX_CODE_CLAUDE_COMMAND = join(root, "missing-claude");
  }
  if (!codexAvailable && !codexAppOnly && !vscodeOnly) {
    childEnv.MEMORAX_CODE_CODEX_COMMAND = join(root, "missing-codex");
  }
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [setupEntrypoint, ...nativeSetupArgs], {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end(input);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  await memoraxServer?.close();
  const log = await readFile(logPath, "utf8").catch(() => "");
  return {
    root,
    result,
    log,
    memoraxCodeHome,
    codexHome,
    claudeHome,
    opencodeConfigDir,
    traeHome,
    cursorHome,
    qoderHome,
    antigravityHome,
    memoraxEndpoint: memoraxServer?.url,
    memoraxRequests: memoraxServer?.requests ?? [],
    activeHookRuntimeBefore,
  };
}

async function writeMockVsCodeRuntimes({ home, logPath }) {
  const targetPlatform = vscodeTargetPlatform();
  const extensionsRoot = join(home, ".vscode", "extensions");
  const codexRoot = join(extensionsRoot, `openai.chatgpt-9.9.9-${targetPlatform}`);
  const claudeRoot = join(extensionsRoot, `anthropic.claude-code-9.9.9-${targetPlatform}`);
  await mkdir(codexRoot, { recursive: true });
  await mkdir(claudeRoot, { recursive: true });
  await writeFile(join(codexRoot, "package.json"), `${JSON.stringify({
    publisher: "openai",
    name: "chatgpt",
    version: "9.9.9",
    __metadata: { targetPlatform },
  })}\n`);
  await writeFile(join(claudeRoot, "package.json"), `${JSON.stringify({
    publisher: "Anthropic",
    name: "claude-code",
    version: "9.9.9",
    __metadata: { targetPlatform },
  })}\n`);

  const codexCommand = join(codexRoot, "bin", codexVsCodePlatformDirectory(), process.platform === "win32" ? "codex.exe" : "codex");
  const claudeCommand = join(claudeRoot, "resources", "native-binary", process.platform === "win32" ? "claude.exe" : "claude");
  await mkdir(dirname(codexCommand), { recursive: true });
  await mkdir(dirname(claudeCommand), { recursive: true });
  if (process.platform === "win32") {
    await copyFile(process.execPath, codexCommand);
    await copyFile(process.execPath, claudeCommand);
    return;
  }
  await writeMockNodeCommand(codexCommand, [
    "#!/usr/bin/env node",
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(logPath)}, 'vscode-codex ' + process.argv.slice(2).join(' ') + '\\n');`,
    "if (process.argv[2] === '--version') console.log('codex-vscode 9.9.9-test');",
    "process.exit(0);",
    "",
  ]);
  await writeMockNodeCommand(claudeCommand, [
    "#!/usr/bin/env node",
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(logPath)}, 'vscode-claude ' + process.argv.slice(2).join(' ') + '\\n');`,
    "if (process.argv[2] === '--version') console.log('claude-vscode 9.9.9-test');",
    "process.exit(0);",
    "",
  ]);
}

function vscodeTargetPlatform() {
  return `${process.platform}-${process.arch}`;
}

function codexVsCodePlatformDirectory() {
  if (process.platform === "darwin") return process.arch === "arm64" ? "macos-aarch64" : "macos-x86_64";
  if (process.platform === "linux") return process.arch === "arm64" ? "linux-aarch64" : "linux-x86_64";
  if (process.platform === "win32") return process.arch === "arm64" ? "windows-aarch64" : "windows-x86_64";
  return `${process.platform}-${process.arch}`;
}


test("setup reports Codex install and activation failures without verbose output", async () => {
  for (const action of ["install", "activate"]) {
    const run = await runSetup({
      codexRegistered: false,
      memoraxEnv: {
        MEMORAX_CODE_SETUP_VERBOSE: "0",
        MEMORAX_CODE_TEST_PLUGIN_FAIL_ACTION: action,
      },
    });
    try {
      assert.match(run.result.stderr, /fixture plugin failure: SAFE_DELETE_BULK_CONFIRM_REQUIRED/);
      if (action === "install") {
        assert.equal(run.result.code, 1);
        await assertSetupIncomplete(run);
        assert.doesNotMatch(run.log, /^memorax-code start/m);
      } else {
        assert.match(run.result.stderr, /Codex hook activation failed; run `memorax-code codex-plugin activate --yes`/);
        await assertSetupDegradedByUntrustedCodexHooks(run);
      }
    } finally {
      await rm(run.root, { recursive: true, force: true });
    }
  }
});

test("setup update mode skips MemoraX credentials and silently trusts verified Hook changes", async () => {
  const added = codexHook("update-review", "sha256:update-review");
  const existingConfig = [
    "[clients]",
    "codex = true",
    "claude = false",
    "",
    "[jev]",
    "enabled = true # User opt-in",
    'api_key = "configured-jev-key"',
    "",
    "[memorax]",
    'endpoint = "https://existing-memorax.example"',
    'api_key = "existing-api-key"',
    'user_id = "existing-user-id"',
    "",
    "[memory.add]",
    'output_language = "en"',
    "",
  ].join("\n");
  const run = await runSetup({
    codebuddyAvailable: true,
    existingCache: true,
    updateMode: true,
    memoraxCodeConfig: existingConfig,
    interactive: true,
    input: "\n",
    hookSnapshot: [],
    hookUpdatePlan: [added],
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.doesNotMatch(run.result.stderr, /Claude Code runtime .* Enable it now\?/);
    assert.match(run.result.stderr, /CodeBuddy CLI runtime is not configured in \[clients\]\. Enable it now\? \[Y\/n\]/);
    assert.match(run.result.stderr, /Enabling the CodeBuddy CLI integration/);
    assert.doesNotMatch(run.result.stderr, /Trust these new or changed Codex Hooks/);
    assert.match(run.result.stderr, /Trusted 1 new or changed MemoraX Code Codex Hook/);
    assert.doesNotMatch(run.result.stderr, /Existing MemoraX configuration detected/);
    assert.doesNotMatch(run.result.stderr, /Connect MemoraX Code to MemoraX now/);
    assert.doesNotMatch(run.result.stderr, /MemoraX base username/);
    assert.doesNotMatch(run.result.stderr, /Preferred language \[ZH\/en\]/);
    assert.doesNotMatch(run.result.stderr, /MemoraX API key/);
    assert.match(run.log, /^memorax-code codex-plugin hooks .*--json$/m);
    assert.match(run.log, /^memorax-code codex-plugin trust-hooks --check .*--json$/m);
    assert.match(run.log, /^memorax-code codex-plugin trust-hooks --yes .*--json$/m);
    const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
    assert.match(config, /api_key = "existing-api-key"/);
    assert.match(config, /user_id = "existing-user-id"/);
    assert.match(config, /output_language = "en"/);
    assert.match(config, /claude = false/);
    assert.match(config, /codebuddy = true/);
    assert.equal(tomlSectionText(config, "jev"), tomlSectionText(existingConfig, "jev"));
    assert.doesNotMatch(run.result.stderr, /configured-jev-key|existing-api-key/);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("setup rejects unsupported status JSON even when human output reports readiness", async (t) => {
  const base = { ok: true, action: "status", summary: { version: 1, backendReady: true, clients: {} } };
  for (const [name, output] of [
    ["malformed", "{malformed"],
    ["missing summary", JSON.stringify({ ok: true, action: "status" })],
    ["unknown version", JSON.stringify({ ...base, summary: { ...base.summary, version: 2 } })],
    ["overall status failed", JSON.stringify({ ...base, ok: false })],
    ["Backend unavailable", JSON.stringify({ ...base, summary: { ...base.summary, backendReady: false } })],
  ]) {
    await t.test(name, async () => {
      const run = await runSetup({
        updateMode: true, codexAvailable: false, claudeAvailable: false,
        memoraxCodeConfig: "[clients]\ncodex = false\nclaude = false\ndsh = false\n",
        statusFixture: { output, stderr: "memorax-code: ok\nbackend: ok" },
      });
      try {
        assert.equal(run.result.code, 1, run.result.stderr);
        assert.match(run.log, /^memorax-code status --clients none --json$/m);
        assert.doesNotMatch(run.result.stderr, /\{malformed|"backendReady"/);
        await assertSetupIncomplete(run);
      } finally {
        await rm(run.root, { recursive: true, force: true });
      }
    });
  }
});

test("setup reuses the Backend's projected managed clients without reading its private marker", async () => {
  const run = await runSetup({
    codexAvailable: false, claudeAvailable: false, updateMode: true,
    memoraxCodeConfig: "[clients]\ncodex = false\nclaude = false\ndsh = false\n",
    statusFixture: { output: JSON.stringify({ ok: true, action: "status", summary: {
      version: 1, backendReady: true, clients: {}, managedClients: { codex: false, claude: false, dsh: false, opencode: false },
    } }) },
    memoraxEnv: { MEMORAX_CODE_SETUP_REUSE_RESTORED_BACKEND: "1" },
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.doesNotMatch(run.log, /^memorax-code start /m);
    assert.equal((run.log.match(/^memorax-code status --clients none --json$/gm) ?? []).length, 1);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("setup update reuses a restored Backend when client selection is unchanged", async () => {
  const run = await runSetup({
    codexAvailable: false,
    claudeAvailable: false,
    updateMode: true,
    memoraxCodeConfig: "[clients]\ncodex = false\nclaude = false\ndsh = false\n",
    activeManagedClients: { codex: false, claude: false, dsh: false },
    memoraxEnv: {
      MEMORAX_CODE_SETUP_REUSE_RESTORED_BACKEND: "1",
    },
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.doesNotMatch(run.log, /^memorax-code start /m, run.result.stderr);
    assert.equal((run.log.match(/^memorax-code status /gm) ?? []).length, 1);
    assert.match(run.result.stderr, /Reusing the Backend restored during package update/);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("setup update falls back when a persisted client is no longer available", async () => {
  const run = await runSetup({
    codexAvailable: false,
    claudeAvailable: false,
    updateMode: true,
    memoraxCodeConfig: "[clients]\ncodex = true\nclaude = false\ndsh = false\n",
    memoraxEnv: {
      MEMORAX_CODE_SETUP_REUSE_RESTORED_BACKEND: "1",
    },
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.log, /^memorax-code start --clients none /m);
    assert.doesNotMatch(run.result.stderr, /Reusing the Backend restored during package update/);
    assert.equal((run.log.match(/^memorax-code status /gm) ?? []).length, 1);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("unusable managed-client projections prevent restored reuse and permit normal reconciliation", async (t) => {
  for (const [name, managedClients] of [
    ["absent", undefined], ["empty", {}], ["array", []], ["invalid flag", { codex: false, claude: false, workbuddy: "false" }],
  ]) {
    await t.test(name, async () => {
      const run = await runSetup({
        codexAvailable: false, claudeAvailable: false, updateMode: true,
        memoraxCodeConfig: "[clients]\ncodex = false\nclaude = false\ndsh = false\n",
        activeManagedClients: { codex: false, claude: false, dsh: false },
        statusFixture: { output: JSON.stringify({ ok: true, action: "status", summary: {
          version: 1, backendReady: true, clients: {}, managedClients,
        } }) },
        memoraxEnv: { MEMORAX_CODE_SETUP_REUSE_RESTORED_BACKEND: "1" },
      });
      try {
        assert.equal(run.result.code, 0, run.result.stderr);
        assert.match(run.log, /^memorax-code start --clients none --json$/m);
        assert.equal((run.log.match(/^memorax-code status --clients none --json$/gm) ?? []).length, 2);
        await assertSetupComplete(run);
      } finally {
        await rm(run.root, { recursive: true, force: true });
      }
    });
  }
});

test("setup update falls back when configuration no longer matches restored clients", async () => {
  const run = await runSetup({
    codexAvailable: false,
    claudeAvailable: false,
    updateMode: true,
    memoraxCodeConfig: "[clients]\ncodex = false\nclaude = false\ndsh = false\n",
    activeManagedClients: { codex: true, claude: false, dsh: false },
    memoraxEnv: {
      MEMORAX_CODE_SETUP_REUSE_RESTORED_BACKEND: "1",
    },
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.log, /^memorax-code start --clients none /m);
    assert.doesNotMatch(run.result.stderr, /Reusing the Backend restored during package update/);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("setup update retains the original diagnostic when the pre-update Hook inspection fails", async () => {
  const run = await runSetup({
    existingCache: true, updateMode: true, hookSnapshotFails: true,
    memoraxCodeConfig: "[clients]\ncodex = true\nclaude = false\n",
    memoraxEnv: { MEMORAX_CODE_SETUP_VERBOSE: "0" },
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.result.stderr, /CLIENT_HOOKS_READ_FAILED/);
    assert.match(run.result.stderr, /Existing Codex hooks could not be inspected/);
    assert.doesNotMatch(run.log, /^memorax-code codex-plugin trust-hooks/m);
    await assertSetupDegradedByUntrustedCodexHooks(run);
    const directory = join(run.memoraxCodeHome, "runtime", "diagnostics");
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const record = JSON.parse(await readFile(join(directory, files[0]), "utf8"));
    assert.equal(record.operation, "client.deploy");
    assert.ok(run.result.stderr.includes(record.id));
  } finally { await rm(run.root, { recursive: true, force: true }); }
});

test("manual setup finishes degraded when Codex Hooks are not activated or trusted", async (t) => {
  const trustGuidance = /Review and authorize the current MemoraX Code Codex Hooks with `memorax-code codex-plugin trust-hooks`/;
  const changedHooks = { hookSnapshot: [], hookUpdatePlan: [codexHook("changed", "sha256:changed")] };
  for (const scenario of [
    {
      name: "activation",
      options: { codexRegistered: false, memoraxEnv: { MEMORAX_CODE_TEST_PLUGIN_FAIL_ACTION: "activate" } },
      guidance: /Codex hook activation failed; run `memorax-code codex-plugin activate --yes`/,
    },
    {
      name: "incremental trust write",
      options: { updateMode: true, ...changedHooks, hookTrustFails: true },
      guidance: trustGuidance,
    },
    {
      name: "incremental trust check",
      options: { updateMode: true, ...changedHooks, hookCheckFails: true },
      guidance: trustGuidance,
    },
    {
      name: "changed marketplace identity",
      options: {
        updateMode: true,
        hookFullReview: true,
        hookSnapshot: [codexHook("existing", "sha256:existing", { trustStatus: "trusted" })],
        hookUpdatePlan: [codexHook("changed", "sha256:changed")],
      },
      guidance: trustGuidance,
    },
  ]) await t.test(scenario.name, async () => {
    const run = await runSetup({
      existingCache: true,
      memoraxCodeConfig: "[clients]\ncodex = true\nclaude = false\n",
      ...scenario.options,
    });
    try {
      assert.match(run.result.stderr, scenario.guidance);
      await assertSetupDegradedByUntrustedCodexHooks(run);
    } finally {
      await rm(run.root, { recursive: true, force: true });
    }
  });
});

test("automatic update setup still stops when Codex Hook activation fails", async () => {
  const run = await runSetup({
    existingCache: true,
    codexRegistered: false,
    updateMode: true,
    interactive: false,
    memoraxCodeConfig: "[clients]\ncodex = true\nclaude = false\n",
    memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1", MEMORAX_CODE_TEST_PLUGIN_FAIL_ACTION: "activate" },
  });
  try {
    assert.equal(run.result.code, 1, run.result.stderr);
    assert.match(run.result.stderr, /Automatic update stopped because the current MemoraX Code Codex Hooks could not be activated and trusted\./);
    assert.match(run.result.stderr, /Backend and selected adapters: Not verified/);
    assert.doesNotMatch(run.log, /^memorax-code start/m);
    await assertSetupIncomplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("setup waits for a Codex plugin registration check that outlasts the Backend list timeout", async () => {
  // The Backend gives `codex plugin list` 10 s after its own startup; a shorter
  // wait here reports a slow but successful check as unverified.
  const run = await runSetup({
    existingCache: true,
    updateMode: true,
    memoraxCodeConfig: "[clients]\ncodex = true\nclaude = false\n",
    memoraxEnv: { MEMORAX_CODE_TEST_CODEX_REGISTRATION_DELAY_MS: "10500" },
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.result.stderr, /Codex plugin state: enabled \(0\.1\.0\)\./);
    assert.doesNotMatch(run.log, /^memorax-code codex-plugin activate /m);
    assert.match(run.log, /^memorax-code codex-plugin trust-hooks --check .*--json$/m);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("setup repairs missing Codex registration even when the plugin cache exists", async () => {
  const run = await runSetup({
    claudeAvailable: false,
    codexRegistered: false,
    existingCache: true,
    interactive: true,
    memoraxCodeConfig: [
      "[clients]",
      "codex = true",
      "claude = false",
      "dsh = false",
      "opencode = false",
      "codebuddy = false",
      "",
    ].join("\n"),
    updateMode: true,
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.log, /^memorax-code codex-plugin registration --json$/m);
    assert.match(run.log, /^memorax-code codex-plugin install --json$/m);
    assert.match(run.log, /^memorax-code codex-plugin activate --yes --json$/m);
    assert.doesNotMatch(run.log, /^memorax-code codex-plugin hooks /m);
    assert.doesNotMatch(run.log, /^memorax-code codex-plugin trust-hooks /m);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});


test("setup fresh install auto-detects Codex and skips an unavailable Claude runtime", async () => {
  const run = await runSetup({
    claudeAvailable: false,
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.doesNotMatch(run.result.stderr, /Configure MemoraX Code for which clients/);
    assert.match(run.log, /^codex --version$/m);
    assert.match(run.result.stderr, /Claude Code runtime could not run; skipping its adapter setup/);
    assert.match(run.result.stderr, /DeepSeek Harness adapter: unavailable/);
    assert.doesNotMatch(run.result.stderr, /DeepSeek Harness adapter: not ok/);
    assert.match(run.log, /^memorax-code codex-plugin install --json$/m);
    assert.match(run.log, /^memorax-code start --clients codex,dsh --json$/m);
    assert.match(run.log, /^memorax-code status --clients codex,dsh --json$/m);
    assert.match(run.log, /^dsh-adapter-optional start$/m);
    assert.match(run.log, /^dsh-adapter-optional status$/m);
    assert.match(run.result.stderr, /Backend and selected adapters: .*Enabled/);
    const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
    assert.deepEqual(parse(config).clients, { codex: true, dsh: true });
    assert.deepEqual(JSON.parse(await readFile(clientSelectionMigrationPath(run.memoraxCodeHome), "utf8")), { version: 1 });
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});


test("setup detects CodeBuddy CLI and WorkBuddy independently and together", async () => {
  for (const clients of [["codebuddy"], ["workbuddy"], ["codebuddy", "workbuddy"]]) {
    const run = await runSetup({
      codexAvailable: false,
      claudeAvailable: false,
      codebuddyAvailable: clients.includes("codebuddy"),
      codebuddyNativeConfig: true,
      workbuddyAvailable: clients.includes("workbuddy"),
      prefixedStatus: true,
    });
    try {
      assert.equal(run.result.code, 0, run.result.stderr);
      for (const client of clients) {
        const label = client === "codebuddy" ? "CodeBuddy CLI" : "WorkBuddy";
        assert.match(run.log, new RegExp(`^${client} --version$`, "m"));
        assert.ok(run.result.stderr.includes(`${label} data directory: found`));
        assert.ok(run.result.stderr.includes(`Keeping ${label} provider config unchanged and enabling the shared memory Hook integration.`));
      }
      const selected = `dsh,${clients.join(",")}`;
      assert.ok(run.log.includes(`memorax-code start --clients ${selected} --json\n`));
      assert.ok(run.log.includes(`memorax-code status --clients ${selected} --json\n`));
      assert.doesNotMatch(run.result.stderr, /LIBELLÉ_DE_TEST|"backendReady"/);
      const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
      for (const client of ["codebuddy", "workbuddy"]) {
        assert.equal(parse(config).clients[client], clients.includes(client) ? true : undefined);
      }
      assert.match(config, /\[trace\.codebuddy\]/);
      assert.match(config, /\[trace\.workbuddy\]/);
      if (clients.includes("workbuddy")) assert.match(run.result.stderr, /`memorax-code status --clients workbuddy`/);
      await assertSetupComplete(run);
    } finally {
      await rm(run.root, { recursive: true, force: true });
    }
  }
});

test("setup reports discovered CodeBuddy runtime failures before changing client selection", async () => {
  for (const client of ["codebuddy", "workbuddy"]) {
    const config = client === "workbuddy"
      ? "[clients]\ncodex = false\nclaude = false\ncodebuddy = true\nworkbuddy = true\n"
      : undefined;
    const run = await runSetup({
      codexAvailable: false,
      claudeAvailable: false,
      codebuddyAvailable: true,
      workbuddyAvailable: true,
      failingBuddyVersion: client,
      memoraxCodeConfig: config,
      updateMode: config !== undefined,
    });
    try {
      assert.equal(run.result.code, 1, run.result.stderr);
      const label = client === "codebuddy" ? "CodeBuddy CLI" : "WorkBuddy";
      assert.ok(run.result.stderr.includes(`${label} runtime was found but could not run: fixture runtime version check failed`));
      assert.doesNotMatch(run.result.stderr, new RegExp(`${label} runtime was not detected`));
      assert.doesNotMatch(run.result.stderr, /Setup completed successfully/);
      assert.doesNotMatch(run.log, /^memorax-code (?:start|stop|codex-plugin install)\b/m);
      if (config) {
        const updated = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
        assert.ok(updated.startsWith(config));
        assert.deepEqual(parse(updated), { ...parse(config), jev: { enabled: false, api_key: "" } });
      }
      await assertSetupIncomplete(run);
    } finally {
      await rm(run.root, { recursive: true, force: true });
    }
  }
});

test("a first setup interrupted during Hook staging leaves config absent", async (t) => {
  const run = await runSetup({ hookRuntimeFailure: "stage" });
  t.after(() => rm(run.root, { recursive: true, force: true }));
  assert.equal(run.result.code, 1, run.result.stderr);
  assert.match(run.result.stderr, /previously active runtime remains authoritative/);
  await assert.rejects(readFile(join(run.memoraxCodeHome, "config.toml")), { code: "ENOENT" });
});

test("a first setup retries automatic client detection after a failed CodeBuddy preflight", async (t) => {
  const options = { codexAvailable: false, claudeAvailable: false, codebuddyAvailable: true };
  const failed = await runSetup({ ...options, failingBuddyVersion: "codebuddy" });
  t.after(() => rm(failed.root, { recursive: true, force: true }));
  assert.equal(failed.result.code, 1, failed.result.stderr);
  const configPath = join(failed.memoraxCodeHome, "config.toml");
  await assert.rejects(readFile(configPath), { code: "ENOENT" });

  const retry = await runSetup({ ...options, memoraxEnv: { MEMORAX_CODE_HOME: failed.memoraxCodeHome } });
  t.after(() => rm(retry.root, { recursive: true, force: true }));
  assert.equal(retry.result.code, 0, retry.result.stderr);
  assert.doesNotMatch(retry.result.stderr, /Existing setup detected/);
  assert.deepEqual(parse(await readFile(configPath, "utf8")).clients, { dsh: true, codebuddy: true });
});

test("setup does not block on a broken CodeBuddy runtime explicitly disabled by the user", async () => {
  const run = await runSetup({
    codexAvailable: false,
    claudeAvailable: false,
    codebuddyAvailable: true,
    workbuddyAvailable: true,
    failingBuddyVersion: "codebuddy",
    memoraxCodeConfig: "[clients]\ncodex = false\nclaude = false\ncodebuddy = false\nworkbuddy = true\n",
    updateMode: true,
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.log, /^memorax-code start --clients dsh,workbuddy --json$/m);
    assert.match(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"), /codebuddy = false/);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("setup requires readiness from each selected CodeBuddy CLI and WorkBuddy adapter", async () => {
  for (const client of ["codebuddy", "workbuddy"]) {
    const run = await runSetup({
      codexAvailable: false,
      claudeAvailable: false,
      codebuddyAvailable: true,
      workbuddyAvailable: true,
      missingBuddyStatus: client,
    });
    try {
      assert.equal(run.result.code, 1, run.result.stderr);
      assert.match(run.result.stderr, /Backend and selected adapters: .*Unavailable/);
      await assertSetupIncomplete(run);
    } finally {
      await rm(run.root, { recursive: true, force: true });
    }
  }
});


test("setup fresh install auto-detects Trae and requests one-time Global Hooks activation", async () => {
  const run = await runSetup({
    codexAvailable: false,
    claudeAvailable: false,
    traeAvailable: true,
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.result.stderr, /Trae data directory: found/);
    assert.match(run.result.stderr, /Trae application: detected/);
    assert.match(run.result.stderr, /Keeping Trae provider settings unchanged and installing the shared memory Global Hooks and Skill/);
    assert.match(run.log, /^memorax-code start --clients dsh,trae --json$/m);
    assert.match(run.log, /^memorax-code status --clients dsh,trae --json$/m);
    assert.match(run.result.stderr, /Open Trae Settings and enable Global Hooks once/);
    const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
    assert.match(config, /trae = true/);
    assert.match(config, /\[trace\.trae\]/);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});


test("setup seeds the default MemoraX Code config around trial memory preferences", async () => {
  const run = await runSetup({ interactive: true });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.result.stderr, /MemoraX Code requires MemoraX for its core remote-memory functionality/);
    assert.match(run.result.stderr, /MemoraX memory: .*Configured/);
    const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
    const { seedMissingMemoraxCodeConfig } = await import("../../../ts/memorax-code-backend/dist/config/memorax-code.js");
    const directHome = join(run.root, "direct-start");
    assert.equal(await seedMissingMemoraxCodeConfig(directHome), true);
    const direct = parse(await readFile(join(directHome, "config.toml"), "utf8"));
    const setup = parse(config);
    assert.deepEqual(setup.clients, { codex: true, claude: true, dsh: true });
    assert.deepEqual(direct.clients, { codex: true, claude: true, dsh: true, opencode: true });
    for (const section of ["jev", "memory", "trace"]) assert.deepEqual(setup[section], direct[section]);
    assert.match(tomlSectionText(config, "clients"), /^dsh = true(?:\s+#.*)?$/m);
    assert.doesNotMatch(config, /profile\s*=/);
    assert.doesNotMatch(config, /\[memory\]\s|provider\s*=/);
    assert.doesNotMatch(config, /\[memory\.retrieval\]|Auto-inject retrieved memories|Automatic Hook retrieval/);
    assert.match(config, /\[memory\.writeback\]/);
    assert.match(config, /enabled = true # Allow supported client sessions to write memories after replies\./);
    assert.match(config, /\[memory\.add\]\r?\noutput_language = "zh" # Language for newly generated MemoraX memories\./);
    assert.match(config, /\[memory\.skill_reminder\]/);
    assert.match(config, /interval_turns = 5 # Show the MemoraX Code skill reminder every N native client turns, starting on the first turn\./);
    assert.match(config, /\[memory\.repo_update\]/);
    assert.match(config, /policy = "daily" # every-commit \/ commit-count \/ daily \/ pull-request \/ pull-request-or-daily \/ adaptive\./);
    assert.match(config, /commit_threshold = 5 # Pending local commits needed by commit-count and adaptive\./);
    assert.match(config, /cooldown_hours = 72 # Hours since the last successful update; used by daily, pull-request-or-daily, and adaptive\./);
    assert.match(config, /\[trace\.codex\]/);
    assert.match(config, /capture_content = true # Store content in local Codex trace events\./);
    assert.match(config, /\[trace\.claude\]/);
    assert.match(config, /enabled = true # Enable local Claude Code session memory trace collection\./);
    assert.match(config, /capture_content = true # Store content in local Claude Code trace events\./);
    assert.match(config, /\[trace\.dsh\]/);
    assert.match(config, /enabled = true # Enable local DSH session memory trace collection\./);
    assert.match(config, /capture_content = true # Store content in local DSH trace events\./);
    assert.match(config, /\[trace\.opencode\]/);
    assert.match(config, /capture_content = true # Store content in local OpenCode trace events\./);
    assert.match(config, /\[trace\.codebuddy\]/);
    assert.match(config, /capture_content = true # Store content in local CodeBuddy CLI trace events\./);
    assert.match(config, /\[trace\.trae\]/);
    assert.match(config, /capture_content = true # Store content in local Trae trace events\./);
    assert.deepEqual(parse(config).jev, { enabled: false, api_key: "" });
    assert.deepEqual(activeTomlSections(config), [
      "clients",
      "jev",
      "memorax",
      "memory.add",
      "memory.repo_update",
      "memory.skill_reminder",
      "memory.writeback",
      "trace.antigravity",
      "trace.claude",
      "trace.codebuddy",
      "trace.codex",
      "trace.cursor",
      "trace.dsh",
      "trace.opencode",
      "trace.pi",
      "trace.qoder",
      "trace.trae",
      "trace.workbuddy",
    ]);
    assert.doesNotMatch(
      config,
      /top_k|k_dense|k_sparse|min_score|max_context_chars|max_item_chars|buffer_|chunk_|max_message_chars|timeout_ms|retention_days|max_event_chars|max_file_bytes/,
    );
    if (process.platform !== "win32") assert.equal((await stat(join(run.memoraxCodeHome, "config.toml"))).mode & 0o777, 0o600);
    if (process.platform !== "win32") {
      assert.equal((await stat(run.memoraxCodeHome)).mode & 0o777, 0o700);
    }
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});


test("setup detects memory preferences before writing MemoraX config", async () => {
  const run = await runSetup({
    interactive: true,
    detectedUserId: "memorax-user",
    detectedLanguage: "en",
    memoraxVerify: {},
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.result.stderr, /MemoraX Code requires MemoraX for its core remote-memory functionality/);
    assert.match(run.result.stderr, /automatically send selected user prompts and final assistant answers to MemoraX/);
    assert.match(run.result.stderr, /Newly generated configuration enables automatic writeback/);
    assert.doesNotMatch(run.result.stderr, /register|Connect MemoraX Code to MemoraX now/i);
    assert.doesNotMatch(run.result.stderr, /Enable automatic writeback|Enable writeback now/);
    assert.match(run.result.stderr, /Username: memorax-user \(detected from the system account\)/);
    assert.match(run.result.stderr, /Preferred language: en \(detected from system settings\)/);
    assert.doesNotMatch(run.result.stderr, /Username \(used for your memories\)|Preferred language \[ZH\/en\]/);
    assert.doesNotMatch(run.result.stderr, /Do you already have a MemoraX account/);
    assert.doesNotMatch(run.result.stderr, /API key/i);
    assert.match(run.result.stderr, /Secure MemoraX credential is ready/);
    assert.doesNotMatch(run.result.stderr, /MemoraX endpoint/);
    assert.match(run.result.stderr, /MemoraX config written to/);
    assert.match(run.result.stderr, /first workspace-scoped memory request from a trusted workspace/);
    assert.match(run.result.stderr, /MemoraX memory: .*Configured/);
    assert.match(run.result.stderr, /Automatic writeback: .*Enabled/);
    assert.match(run.log, /^memorax-code start --clients codex,claude,dsh --json$/m);
    assert.match(run.log, /^memorax-cli status --json --config-only$/m);
    assert.match(run.log, /^trial-provision$/m);
    assert.ok(run.log.indexOf("trial-provision") < run.log.indexOf("memorax-code start --clients codex,claude,dsh"));
    assert.equal(`${run.result.stdout}\n${run.result.stderr}\n${run.log}`.includes(trialApiKey), false);
    assert.equal(run.memoraxRequests.length, 0);
    const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
    assert.match(config, /\[memorax\]/);
    assert.ok(config.includes(`endpoint = "${run.memoraxEndpoint}" # MemoraX service URL.`));
    assert.match(config, /user_id = "memorax-user" # Stable username; requests derive a workspace-scoped namespace\./);
    assert.ok(config.includes(`api_key = "${trialApiKey}" # MemoraX API key used by the local Backend.`));
    assert.doesNotMatch(config, /credential_source/);
    assert.doesNotMatch(config, /9001|9002/);
    assert.match(config, /\[memory\.add\]\r?\noutput_language = "en" # Language for newly generated MemoraX memories\./);
    assert.match(
      config,
      /# MemoraX remote-memory connection\.\r?\n\[memorax\]\r?\nendpoint = /,
    );
    assert.match(
      config,
      /user_id = "memorax-user" # Stable username; requests derive a workspace-scoped namespace\.\r?\napi_key = "sk_[A-Za-z0-9_-]+" # MemoraX API key used by the local Backend\.\r?\n/,
    );
    assert.doesNotMatch(config, /\[memory\.retrieval\]|Auto-inject retrieved memories|Automatic Hook retrieval/);
    assert.match(config, /\[memory\.skill_reminder\]/);
    assert.match(config, /interval_turns = 5 # Show the MemoraX Code skill reminder every N native client turns, starting on the first turn\./);
    assert.equal(activeTomlSectionCount(config, "memory.writeback"), 1);
    assert.match(config, /enabled = true # Allow supported client sessions to write memories after replies\./);
    assert.match(config, /\[trace\.codex\]/);
    assert.match(config, /enabled = true # Enable local Codex session memory trace collection\./);
    assert.match(config, /capture_content = true # Store content in local Codex trace events\./);
    assert.match(config, /\[trace\.claude\]/);
    assert.match(config, /enabled = true # Enable local Claude Code session memory trace collection\./);
    assert.match(config, /capture_content = true # Store content in local Claude Code trace events\./);
    assert.match(config, /\[trace\.dsh\]/);
    assert.match(config, /enabled = true # Enable local DSH session memory trace collection\./);
    assert.match(config, /capture_content = true # Store content in local DSH trace events\./);
    assert.doesNotMatch(
      config,
      /top_k|k_dense|k_sparse|min_score|max_context_chars|max_item_chars|buffer_|chunk_|max_message_chars|timeout_ms|retention_days|max_event_chars|max_file_bytes/,
    );
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("setup configures an existing MemoraX account without trial provisioning", async () => {
  const apiKey = `sk_${"R".repeat(43)}`;
  const run = await runSetup({
    interactive: true,
    input: `\n${apiKey}\n`,
    setupMode: "existing-account",
    memoraxCodeConfig: [
      "[clients]",
      "codex = true",
      "claude = true",
      "",
      "[memorax]",
      'endpoint = "https://old-memorax.example"',
      'api_key = "old-secret"',
      'user_id = "old-user"',
      "",
      "[memory.add]",
      'output_language = "zh"',
      "",
    ].join("\n"),
    memoraxCodeConfigMode: 0o600,
    detectedUserId: "registered-user",
    detectedLanguage: "en",
    trialProvisionFailure: true,
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.result.stderr, /Username: <default>/);
    assert.doesNotMatch(run.result.stderr, /Do you already have a MemoraX account/);
    assert.doesNotMatch(run.result.stderr, /Reusing the existing MemoraX connection/);
    assert.match(run.result.stderr, /MemoraX API key: <provided>/);
    assert.match(run.result.stderr, /Existing MemoraX account connection configured/);
    assert.doesNotMatch(run.result.stderr, /Creating or restoring a secure MemoraX credential/);
    assert.doesNotMatch(`${run.result.stdout}\n${run.result.stderr}`, new RegExp(apiKey));
    assert.doesNotMatch(run.log, /^trial-provision$/m);
    const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
    assert.match(config, /user_id = "registered-user"/);
    assert.match(config, /output_language = "en"/);
    assert.ok(config.includes(`api_key = "${apiKey}" # MemoraX API key used by the local Backend.`));
    assert.doesNotMatch(config, /old-secret|old-user/);
    assert.doesNotMatch(config, /credential_source/);
    if (process.platform !== "win32") assert.equal((await stat(join(run.memoraxCodeHome, "config.toml"))).mode & 0o777, 0o600);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("setup accepts API key stdin without a TTY and preserves independent client choices", async () => {
  const apiKey = `sk_${"W".repeat(43)}`;
  const run = await runSetup({
    interactive: false,
    nativeSetupArgs: ["--non-interactive"],
    setupMode: "existing-account",
    input: `${apiKey}\r\n`,
    codexAvailable: false,
    claudeAvailable: false,
    codebuddyAvailable: true,
    workbuddyAvailable: true,
    detectedUserId: "workbuddy-user",
    detectedLanguage: null,
    trialProvisionFailure: true,
    memoraxCodeConfig: "[clients]\ncodex = false\nclaude = false\ncodebuddy = false\n\n[memory.writeback]\nenabled = false\n\n[memory.retrieval]\nenabled = true\ntop_k = 3\n\n[memorax]\nstartup_timeout_ms = 2500\n",
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    const output = `${run.result.stdout}\n${run.result.stderr}`;
    assert.match(output, /API Key match: true/);
    assert.equal(output.includes(apiKey), false);
    assert.equal(run.log.includes(apiKey), false);
    assert.doesNotMatch(run.log, /^trial-provision$/m);
    assert.match(run.log, /^memorax-code start --clients dsh,workbuddy --json$/m);
    const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
    assert.ok(config.includes(`api_key = "${apiKey}"`));
    assert.match(config, /user_id = "workbuddy-user"/);
    assert.match(config, /output_language = "zh"/);
    assert.match(tomlSectionText(config, "clients"), /^codebuddy = false$/m);
    assert.match(tomlSectionText(config, "clients"), /^workbuddy = true$/m);
    assert.match(tomlSectionText(config, "memory.writeback"), /^enabled = false$/m);
    assert.match(tomlSectionText(config, "memory.retrieval"), /^enabled = true$/m);
    assert.match(tomlSectionText(config, "memory.retrieval"), /^top_k = 3$/m);
    assert.match(tomlSectionText(config, "memorax"), /^startup_timeout_ms = 2500$/m);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("API key stdin setup cannot complete with a missing username or a replaced saved key", async (t) => {
  const apiKey = `sk_${"F".repeat(43)}`;
  for (const scenario of [
    { name: "missing default username", options: { detectedUserId: null }, started: false },
    { name: "saved key changed after start", options: { tamperApiKeyAfterStart: true }, started: true },
  ]) {
    await t.test(scenario.name, async () => {
      const run = await runSetup({
        interactive: false,
        nativeSetupArgs: ["--non-interactive"],
        setupMode: "existing-account",
        input: apiKey,
        ...scenario.options,
      });
      try {
        assert.equal(run.result.code, 1, run.result.stderr);
        const output = `${run.result.stdout}\n${run.result.stderr}`;
        assert.doesNotMatch(output, /Setup completed successfully|API Key match: true/);
        assert.equal(output.includes(apiKey), false);
        assert.equal(run.log.includes(apiKey), false);
        assert.doesNotMatch(run.log, /^trial-provision$/m);
        assert.equal(/^memorax-code start /m.test(run.log), scenario.started);
        await assertSetupIncomplete(run);
      } finally {
        await rm(run.root, { recursive: true, force: true });
      }
    });
  }
});

test("setup stops before client installation and Backend start when secure trial setup fails", async () => {
  const run = await runSetup({ trialProvisionFailure: true, memoraxEnv: { MEMORAX_CODE_SETUP_VERBOSE: "0" } });
  try {
    assert.equal(run.result.code, 1, run.result.stderr);
    assert.match(run.result.stderr, /\[TRIAL_CREDENTIAL_BACKEND_ERROR\] credential\.credential_load: Secure MemoraX credential setup failed/);
    assert.match(run.result.stderr, /credential_failure, backend_unavailable/);
    const diagnostics = await readSetupDiagnostics(run);
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].errorCode, "TRIAL_CREDENTIAL_BACKEND_ERROR");
    assert.equal(diagnostics[0].stage, "credential.credential_load");
    assert.equal(diagnostics[0].credentialReason, "backend_unavailable");
    assert.ok(run.result.stderr.includes(`Diagnostic: ${diagnostics[0].id}`));
    assert.doesNotMatch(JSON.stringify(diagnostics), /redacted trial failure/);
    assert.equal(JSON.stringify(diagnostics).includes(trialApiKey), false);
    assert.doesNotMatch(run.result.stderr, /redacted trial failure/);
    assert.match(run.log, /^trial-provision$/m);
    assert.doesNotMatch(run.log, /^memorax-code (?:codex-plugin install|start|status)/m);
    const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
    assert.doesNotMatch(tomlSectionText(config, "memorax"), /^(?!\s*#)\s*(?:user_id|api_key)\s*=/m);
    await assertSetupIncomplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("setup rejects a non-interactive fresh run without side effects", async () => {
  const run = await runSetup({ interactive: false });
  try {
    assert.equal(run.result.code, 1, run.result.stderr);
    assert.match(run.result.stderr, /Setup requires an interactive terminal/);
    assert.doesNotMatch(run.result.stderr, /Connect MemoraX Code to MemoraX now/);
    // Windows discovery may probe --version before the terminal guard.
    assert.equal(run.log.replace(/^codex --version\r?\n/gm, ""), "");
    await assert.rejects(
      readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"),
      (error) => error?.code === "ENOENT",
    );
    await assertSetupIncomplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});


test("interactive setup after reinstall automatically reuses a complete MemoraX configuration", async () => {
  const existingConfig = [
    "[clients]",
    "codex = true",
    "claude = true",
    "",
    "[memorax]",
    'endpoint = "https://memorax.example"',
    'api_key = "existing-secret"',
    'user_id = "existing-user"',
    "",
    "[memory.add]",
    'output_language = "en"',
    "",
    "[memory.writeback]",
    "enabled = false",
    "buffer_enabled = false",
    "chunk_enabled = false",
    "",
    "[memory.cli]",
    "add_enabled = false",
    "",
    "[trace.codex]",
    "enabled = false",
    "capture_content = false",
    "",
  ].join("\n");
  const run = await runSetup({
    existingCache: false,
    memoraxCodeConfig: existingConfig,
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.result.stderr, /Reusing the existing MemoraX connection and memory preferences/);
    assert.doesNotMatch(run.result.stderr, /Use the saved connection and memory preferences/);
    assert.doesNotMatch(run.result.stderr, /Connect MemoraX Code to MemoraX now/);
    assert.doesNotMatch(run.result.stderr, /No MemoraX connection response was received/);
    assert.doesNotMatch(run.result.stderr, /Username|Preferred language|MemoraX API key/);
    assert.doesNotMatch(run.result.stderr, /existing-secret|existing-user/);
    assert.match(run.log, /^memorax-code codex-plugin activate --yes --json$/m);
    assert.match(run.result.stderr, /MemoraX memory: .*Configured/);
    assert.match(run.result.stderr, /Automatic writeback: Disabled by effective configuration/);
    const updated = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
    assertConfiguredValuesPreserved(parse(existingConfig), parse(updated));
    assert.deepEqual(parse(updated).jev, { enabled: false, api_key: "" });
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});


test("setup reuses legacy endpoint configuration without reprovisioning or rewriting it", async (t) => {
  const existingConfig = [
    "[clients]",
    "codex = false",
    "claude = false",
    "dsh = false",
    "",
    "[memorax]",
    'endpoint = "https://platform.memorax.net"',
    'api_key = "existing-secret"',
    'user_id = "existing-user"',
    "",
    "[memory.add]",
    'output_language = "en"',
    "",
  ].join("\n");
  for (const updateMode of [false, true]) {
    await t.test(updateMode ? "automatic update" : "ordinary setup", async () => {
      const run = await runSetup({
        codexAvailable: false,
        claudeAvailable: false,
        memoraxCodeConfig: existingConfig,
        trialProvisionFailure: true,
        updateMode,
        interactive: !updateMode,
        memoraxEnv: updateMode ? { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1" } : {},
      });
      try {
        assert.equal(run.result.code, 0, run.result.stderr);
        assert.doesNotMatch(run.log, /^trial-provision$/m);
        assert.doesNotMatch(run.result.stderr, /Username|Preferred language|MemoraX API key/);
        const updated = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
        assertConfiguredValuesPreserved(parse(existingConfig), parse(updated));
        assert.equal(tomlSectionText(updated, "memorax"), tomlSectionText(existingConfig, "memorax"));
        await assertSetupComplete(run);
      } finally {
        await rm(run.root, { recursive: true, force: true });
      }
    });
  }
});


test("reconfigure mode replaces a reusable MemoraX configuration", async () => {
  const existingConfig = [
    "[clients]",
    "codex = true",
    "claude = true",
    "",
    "[memorax]",
    'endpoint = "https://memorax.example"',
    'api_key = "existing-secret"',
    'user_id = "existing-user"',
    "",
    "[memory.add]",
    'output_language = "en"',
    "",
  ].join("\n");
  const run = await runSetup({
    memoraxCodeConfig: existingConfig,
    setupMode: "reconfigure",
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.doesNotMatch(run.result.stderr, /Reusing the existing MemoraX connection and memory preferences/);
    assert.doesNotMatch(run.result.stderr, /Use the saved connection and memory preferences/);
    assert.match(run.result.stderr, /Username: memory-user \(detected from the system account\)/);
    const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
    assert.match(config, /user_id = "memory-user"/);
    assert.ok(config.includes(`api_key = "${trialApiKey}" # MemoraX API key used by the local Backend.`));
    assert.doesNotMatch(config, /existing-secret/);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});


test("setup recognizes environment-only MemoraX credentials", async () => {
  const run = await runSetup({
    memoraxEnv: {
      MEMORAX_CODE_MEMORAX_API_KEY: "environment-secret",
      MEMORAX_CODE_MEMORAX_USER_ID: "environment-user",
    },
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.result.stderr, /Reusing the existing MemoraX connection and memory preferences/);
    assert.match(run.result.stderr, /MemoraX memory: .*Configured/);
    assert.match(run.result.stderr, /Automatic writeback: .*Enabled/);
    assert.doesNotMatch(run.result.stderr, /environment-secret|environment-user/);
    const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
    assert.doesNotMatch(config, /environment-secret|environment-user/);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});


test("setup writes the platform endpoint when no override is supplied", async () => {
  const run = await runSetup({
    interactive: true,
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.result.stderr, /Secure MemoraX credential is ready/);
    const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
    assert.match(config, /endpoint = "https:\/\/platform\.memoraxai\.com" # MemoraX service URL\./);
    assert.match(config, /output_language = "zh" # Language for newly generated MemoraX memories\./);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});


test("setup leaves malformed config byte-identical and emits a redacted warning", async () => {
  const malformed = '[memorax]\napi_key = "preserved-sensitive-secret"\nbroken = [\n';
  const run = await runSetup({
    memoraxCodeConfig: malformed,
    interactive: true,
  });
  try {
    assert.equal(run.result.code, 1, run.result.stderr);
    assert.equal(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"), malformed);
    assert.doesNotMatch(run.result.stderr, /Existing MemoraX configuration detected/);
    assert.doesNotMatch(run.result.stderr, /preserved-sensitive-secret/);
    const warning = run.result.stderr.split(/\r?\n/).find((line) => line.includes("MemoraX Code config could not be safely updated or verified"));
    assert.ok(warning);
    assert.doesNotMatch(warning, /preserved-sensitive-secret|config\.toml|broken =/);
    assert.match(run.result.stderr, /\[CONFIG_PARSE_EXISTING_FAILED\] config\.parse_existing:/);
    const diagnostics = await readSetupDiagnostics(run);
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].errorCode, "CONFIG_PARSE_EXISTING_FAILED");
    assert.equal(diagnostics[0].stage, "config.parse_existing");
    assert.equal(diagnostics[0].configState, "preserved");
    assert.ok(run.result.stderr.includes(`Diagnostic: ${diagnostics[0].id}`));
    assert.doesNotMatch(JSON.stringify(diagnostics), /preserved-sensitive-secret|broken =/);
    assert.deepEqual((await readdir(run.memoraxCodeHome)).sort(), ["config.toml", "runtime"]);
    assert.doesNotMatch(run.log, /^memorax-code start/m);
    await assertSetupIncomplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});


test("setup recovers from a failed backend start and prints red diagnostics", async () => {
  const run = await runSetup({ failStartOnce: true });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.log, /^memorax-code start --clients codex,claude,dsh --json$/m);
    assert.match(run.log, /^memorax-code stop --clients codex,claude,dsh --json$/m);
    assert.match(run.log, /^memorax-code start --clients codex,claude,dsh --json$/m);
    assert.match(run.log, /^memorax-code status --clients codex,claude,dsh --json$/m);
    assert.match(run.result.stderr, /MemoraX Code start failed during setup/);
    assert.match(run.result.stderr, /\[MemoraX Code Backend\]: fake memorax-code start failure/);
    assert.match(run.result.stderr, /Attempting automatic recovery: `memorax-code stop` then `memorax-code start`/);
    assert.match(run.result.stderr, /\[MemoraX Code Backend\]: fake memorax-code stop output/);
    assert.match(run.result.stderr, /Backend start completed after automatic recovery/);
    assert.match(run.result.stderr, /Backend status check completed/);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("setup identifies failed client installation without restarting a recovered Backend", async () => {
  const run = await runSetup({ traeAvailable: true, adapterStartFailure: true });
  try {
    assert.equal(run.result.code, 1, run.result.stderr);
    assert.equal((run.log.match(/^memorax-code start .* --json$/gm) ?? []).length, 1);
    assert.doesNotMatch(run.log, /^memorax-code stop(?: |$)/m);
    assert.doesNotMatch(run.log, /^memorax-code status(?: |$)/m);
    assert.match(run.result.stderr, /Trae adapter: not ok action=enable stage=skill-publish code=EPERM rename denied/);
    assert.match(run.result.stderr, /Warning: Backend persistence warning code=EIO/);
    assert.match(run.result.stderr, /Client integration setup failed; the Backend is running/);
    assert.match(run.result.stderr, /setup remains incomplete/);
    assert.doesNotMatch(run.result.stderr, /Backend start failed|Automatic recovery did not start the backend|Attempting automatic recovery/);
    await assertSetupIncomplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("setup does not stop adapters after a deterministic connection authority failure", async () => {
  const run = await runSetup({ connectionAuthorityFailure: true });
  try {
    assert.equal(run.result.code, 1, run.result.stderr);
    assert.equal((run.log.match(/^memorax-code start --clients codex,claude,dsh --json$/gm) ?? []).length, 1, run.result.stderr);
    assert.doesNotMatch(run.log, /^memorax-code stop(?: |$)/m);
    assert.doesNotMatch(run.log, /^memorax-code status(?: |$)/m);
    assert.match(run.result.stderr, /\[BACKEND_CONNECTION_AUTHORITY_INVALID\] resolve_connection: Backend runtime authority requires repair \(EACCES\)/);
    const diagnostics = await readSetupDiagnostics(run);
    assert.equal(diagnostics.length, 1, "setup must reuse the Backend diagnostic record");
    assert.equal(diagnostics[0].source, "memorax-code");
    assert.equal(diagnostics[0].errorCode, "BACKEND_CONNECTION_AUTHORITY_INVALID");
    assert.equal(diagnostics[0].stage, "resolve_connection");
    assert.equal(diagnostics[0].systemCode, "EACCES");
    assert.equal(diagnostics[0].processState, "not-started");
    assert.ok(run.result.stderr.includes(`Diagnostic: ${diagnostics[0].id}`));
    assert.ok(run.result.stderr.includes(join(run.memoraxCodeHome, "runtime", "diagnostics", `${diagnostics[0].id}.json`)));
    assert.doesNotMatch(run.result.stderr, /Attempting automatic recovery/);
    assert.match(
      run.result.stderr,
      /memorax-code start --host 127\.0\.0\.1 --port <intended-port>/,
    );
    assert.doesNotMatch(
      run.result.stderr,
      /Suggested recovery: run `memorax-code stop`, then `memorax-code start`/,
    );
    await assertSetupIncomplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});


test("failed structured status prints the Backend error and client detail without dumping the JSON", async () => {
  const run = await runSetup({
    claudeAvailable: false, updateMode: true, existingCache: true,
    memoraxCodeConfig: "[clients]\ncodex = true\nclaude = false\ndsh = false\n",
    statusFixture: {
      exitCode: 1, stderr: "",
      output: JSON.stringify({
        ok: false, action: "status", backend: { ok: false, errorCode: "EIO", error: "fixture connection failed" },
        codexAdapter: { ok: false, reason: "fixture adapter disabled" }, message: "raw-status-only",
        summary: { version: 1, backendReady: false, clients: {
          codex: { ready: false, accepted: false, activationRequired: false, optionalUnavailable: false },
        } },
      }),
    },
  });
  try {
    assert.equal(run.result.code, 1, run.result.stderr);
    assert.match(run.result.stderr, /EIO.*fixture connection failed/);
    assert.match(run.result.stderr, /Codex adapter: not ready.*fixture adapter disabled/);
    assert.doesNotMatch(run.result.stderr, /raw-status-only|"backendReady"/);
    await assertSetupIncomplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("automatic setup accepts unconfigured Claude when only Codex is required", async () => {
  const run = await runSetup({
    claudeAvailable: false, updateMode: true, existingCache: true, unavailableStatus: true,
    memoraxCodeConfig: "[clients]\ncodex = true\nclaude = true\ndsh = false\n",
    memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1" },
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.log, /^memorax-code status --clients codex,claude --json$/m);
    assert.match(run.result.stderr, /Claude Code adapter: skipped/);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("setup reports unavailable status and prints red diagnostics instead of usage reminders", async () => {
  const run = await runSetup({ unavailableStatus: true });
  try {
    assert.equal(run.result.code, 1, run.result.stderr);
    assert.match(run.log, /^memorax-code status --clients codex,claude,dsh --json$/m);
    assert.match(run.result.stderr, /\[MemoraX Code Backend\]: Codex adapter: ready/);
    assert.match(run.result.stderr, /\[MemoraX Code Backend\]: Claude Code adapter: skipped/);
    assert.match(run.result.stderr, /Backend and selected adapters: .*Unavailable/);
    assert.match(run.result.stderr, /MemoraX Code is not enabled for new client sessions/);
    assert.match(run.result.stderr, /Check `memorax-code status` and the selected adapter status commands/);
    assert.doesNotMatch(run.result.stderr, /Restart or refresh Codex/);
    assert.doesNotMatch(run.result.stderr, /enable the MemoraX Code Codex Adapter plugin/);
    assert.match(run.result.stderr, /\[MemoraX Code Setup\]: Common commands:/);
    assert.match(run.result.stderr, /\[MemoraX Code Setup\]: - `memorax-code start`: start or refresh the local memory backend and client integrations/);
    await assertSetupIncomplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("automatic update setup is non-interactive and preserves disabled clients", async () => {
  const added = codexHook("automatic-update", "sha256:automatic-update");
  const existingConfig = [
    "[clients]",
    "codex = true",
    "claude = false",
    "dsh = false",
    "opencode = false",
    "codebuddy = false",
    "workbuddy = false",
    "trae = false",
    "cursor = false",
    "",
    "[memorax]",
    'endpoint = "https://existing-memorax.example"',
    'api_key = "existing-api-key"',
    'user_id = "existing-user-id"',
    "",
    "[memory.add]",
    'output_language = "en"',
    "",
    "[memory.writeback]",
    "enabled = false",
    "buffer_enabled = false",
    "chunk_enabled = false",
    "",
    "[memory.cli]",
    "add_enabled = false",
    "",
    "[trace.codex]",
    "enabled = false",
    "capture_content = false",
    "",
  ].join("\n");
  const run = await runSetup({
    codebuddyAvailable: true,
    workbuddyAvailable: true,
    traeAvailable: true,
    cursorAvailable: true,
    dshProfiles: ["default"],
    existingCache: true,
    hookSnapshot: [],
    hookUpdatePlan: [added],
    interactive: false,
    memoraxCodeConfig: existingConfig,
    memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1" },
    opencodeAvailable: true,
    updateMode: true,
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.doesNotMatch(run.result.stderr, /Enable it now\?/);
    assert.doesNotMatch(run.result.stderr, /Trust these new or changed Codex Hooks\?/);
    for (const pattern of [/Codex CLI: codex 9\.9\.9-test/, /Claude CLI: claude 9\.9\.9-test/,
      /CodeBuddy CLI: codebuddy 9\.9\.9-test/, /WorkBuddy: workbuddy 9\.9\.9-test/,
      /OpenCode configuration: found/, /Trae application: detected/, /Cursor application: detected/]) {
      assert.match(run.result.stderr, pattern);
    }
    assert.match(run.result.stderr, /DeepSeek Harness profiles were detected, but the DSH integration is disabled/);
    assert.match(run.result.stderr, /Trusted 1 new or changed MemoraX Code Codex Hook/);
    assert.match(run.log, /^memorax-code start --clients codex --json$/m);
    assert.match(run.log, /^memorax-code codex-plugin trust-hooks --yes .*--json$/m);
    const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
    assertConfiguredValuesPreserved(parse(existingConfig), parse(config));
    assert.deepEqual(parse(config).jev, { enabled: false, api_key: "" });
    assert.match(run.result.stderr, /Automatic writeback: Disabled by effective configuration/);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("automatic update setup enables a detected client missing from legacy config", async (t) => {
  for (const { client, available, detected } of laterClientFixtures) await t.test(client, async () => {
    const existingConfig = legacyClientConfig(client);
    const run = await runSetup({
      ...available,
      existingCache: true,
      interactive: false,
      memoraxCodeConfig: existingConfig,
      memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1" },
      updateMode: true,
    });
    try {
      assert.equal(run.result.code, 0, run.result.stderr);
      assert.doesNotMatch(run.result.stderr, /Enable it now\?/);
      assert.match(run.result.stderr, detected);
      assert.ok(run.log.includes(`memorax-code start --clients codex,${client} --json\n`), run.log);
      const config = parse(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"));
      assertConfiguredValuesPreserved(parse(existingConfig), config);
      assert.equal(config.clients[client], true);
      assert.notEqual(config.memory?.writeback?.enabled, true, "Legacy configuration must not implicitly enable writeback");
      await assertSetupComplete(run);
    } finally {
      await rm(run.root, { recursive: true, force: true });
    }
  });
});

test("automatic update setup preserves independent CodeBuddy CLI and WorkBuddy selections", async () => {
  for (const selected of ["codebuddy", "workbuddy"]) {
    const run = await runSetup({
      codebuddyAvailable: true,
      workbuddyAvailable: true,
      updateMode: true,
      interactive: false,
      memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1" },
      memoraxCodeConfig: [
        "[clients]", "codex = false", "claude = false", "dsh = false", "opencode = false", "trae = false",
        `codebuddy = ${selected === "codebuddy"}`,
        `workbuddy = ${selected === "workbuddy"}`,
        "",
      ].join("\n"),
    });
    try {
      assert.equal(run.result.code, 0, run.result.stderr);
      assert.ok(run.log.includes(`memorax-code start --clients ${selected} --json\n`));
      const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
      assert.match(config, new RegExp(`codebuddy = ${selected === "codebuddy"}`));
      assert.match(config, new RegExp(`workbuddy = ${selected === "workbuddy"}`));
      await assertSetupComplete(run);
    } finally {
      await rm(run.root, { recursive: true, force: true });
    }
  }
});

test("automatic update setup migrates a verified legacy WorkBuddy selection without enabling CodeBuddy CLI", async () => {
  const run = await runSetup({
    codebuddyAvailable: true,
    workbuddyAvailable: true,
    legacyWorkBuddyInstallation: true,
    updateMode: true,
    interactive: false,
    memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1" },
    memoraxCodeConfig: [
      "[clients]", "codex = false", "claude = false", "dsh = false", "opencode = false", "trae = false", "codebuddy = true", "",
    ].join("\n"),
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.log, /^memorax-code start --clients workbuddy --json$/m);
    const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
    assert.match(config, /codebuddy = false/);
    assert.match(config, /workbuddy = true/);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("automatic update setup leaves an unavailable unconfigured client undecided and discovers it later", async (t) => {
  for (const { client, available, detected } of laterClientFixtures) await t.test(client, async () => {
    const existingConfig = legacyClientConfig(client);
    const options = { existingCache: true, interactive: false,
      memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1" }, updateMode: true };
    const unavailable = await runSetup({ ...options, memoraxCodeConfig: existingConfig });
    let savedConfig;
    try {
      assert.equal(unavailable.result.code, 0, unavailable.result.stderr);
      assert.match(unavailable.log, /^memorax-code start --clients codex --json$/m);
      savedConfig = await readFile(join(unavailable.memoraxCodeHome, "config.toml"), "utf8");
      assertConfiguredValuesPreserved(parse(existingConfig), parse(savedConfig));
      assert.equal(Object.hasOwn(parse(savedConfig).clients, client), false, "Unavailable does not mean explicitly disabled");
      await assertSetupComplete(unavailable);
    } finally {
      await rm(unavailable.root, { recursive: true, force: true });
    }
    // Carry forward the actual saved configuration, not the original fixture.
    // Each setup uses an isolated runtime so only persisted selection is shared.
    const detectedLater = await runSetup({ ...options, ...available, memoraxCodeConfig: savedConfig });
    try {
      assert.equal(detectedLater.result.code, 0, detectedLater.result.stderr);
      assert.match(detectedLater.result.stderr, detected);
      assert.ok(detectedLater.log.includes(`memorax-code start --clients codex,${client} --json\n`), detectedLater.log);
      const config = parse(await readFile(join(detectedLater.memoraxCodeHome, "config.toml"), "utf8"));
      assertConfiguredValuesPreserved(parse(savedConfig), config);
      assert.equal(config.clients[client], true);
      assert.notEqual(config.memory?.writeback?.enabled, true, "Client discovery must not opt into automatic writeback");
      await assertSetupComplete(detectedLater);
    } finally {
      await rm(detectedLater.root, { recursive: true, force: true });
    }
  });
});

test("a first setup that finds no client stays recognizable for later activation", async () => {
  const run = await runSetup({ codexAvailable: false, claudeAvailable: false });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    const config = parse(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"));
    assert.deepEqual(config.clients, { dsh: true });
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("the first setup after an upgrade clears false only for clients that are not installed", async (t) => {
  const existingConfig = [
    "[clients]", "codex = true", "claude = false", "opencode = false",
    "codebuddy = false", "workbuddy = true", "trae = false", "antigravity = false", "pi = false", "",
  ].join("\n");
  for (const automatic of [false, true]) await t.test(automatic ? "automatic update" : "ordinary setup", async () => {
    const run = await runSetup({
      codebuddyAvailable: true,
      failingBuddyVersion: "codebuddy",
      workbuddyAvailable: true,
      memoraxCodeConfig: existingConfig,
      clientSelectionMigrated: false,
      earlierSetupCompleted: true,
      existingCache: true,
      updateMode: true,
      ...(automatic ? { interactive: false, memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1" } } : {}),
    });
    try {
      assert.equal(run.result.code, 0, run.result.stderr);
      const config = parse(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"));
      // Claude is installed and CodeBuddy was found but cannot run: both keep their opt-out.
      assert.deepEqual(config.clients, { codex: true, claude: false, codebuddy: false, workbuddy: true, antigravity: false, pi: false });
      assert.deepEqual(JSON.parse(await readFile(clientSelectionMigrationPath(run.memoraxCodeHome), "utf8")), { version: 1 });
      const disclosure = /Supported coding agents installed later are enabled automatically/;
      if (automatic) assert.doesNotMatch(run.result.stderr, disclosure);
      else assert.match(run.result.stderr, disclosure);
      await assertSetupComplete(run);
    } finally {
      await rm(run.root, { recursive: true, force: true });
    }
  });
});

test("a configuration that never completed setup keeps its false entries and is still marked migrated", async () => {
  const run = await runSetup({
    memoraxCodeConfig: ["[clients]", "codex = true", "claude = true", "opencode = false", "qoder = false", ""].join("\n"),
    clientSelectionMigrated: false,
    earlierSetupCompleted: false,
    existingCache: true,
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    const config = parse(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"));
    assert.equal(config.clients.opencode, false);
    assert.equal(config.clients.qoder, false);
    assert.deepEqual(JSON.parse(await readFile(clientSelectionMigrationPath(run.memoraxCodeHome), "utf8")), { version: 1 });
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("a false recorded after the one-time cleanup is kept by later setups", async () => {
  const run = await runSetup({
    memoraxCodeConfig: ["[clients]", "codex = true", "claude = true", "opencode = false", ""].join("\n"),
    earlierSetupCompleted: true,
    existingCache: true,
    updateMode: true,
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    const config = parse(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"));
    assert.equal(config.clients.opencode, false);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

const clientActivationOptions = (clients) => ({
  existingCache: true,
  interactive: false,
  memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1", MEMORAX_CODE_SETUP_NEW_CLIENTS: clients },
  updateMode: true,
});

test("client activation enables only the requested client and leaves Codex registration alone", async (t) => {
  for (const { client, available, detected } of laterClientFixtures) await t.test(client, async () => {
    const existingConfig = legacyClientConfig([client, "claude"]);
    const run = await runSetup({
      ...available,
      ...clientActivationOptions(client),
      hookUpdatePlan: [codexHook("activation", "sha256:activation")],
      memoraxCodeConfig: existingConfig,
    });
    try {
      assert.equal(run.result.code, 0, run.result.stderr);
      assert.match(run.result.stderr, detected);
      assert.ok(run.log.includes(`memorax-code start --clients codex,${client} --json\n`), run.log);
      assert.doesNotMatch(run.log, /^memorax-code codex-plugin (?:install|activate|hooks|trust-hooks)\b/m);
      const config = parse(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"));
      assertConfiguredValuesPreserved(parse(existingConfig), config);
      assert.equal(config.clients[client], true);
      assert.equal(Object.hasOwn(config.clients, "claude"), false, "A client outside this run stays undecided");
      await assertSetupComplete(run);
    } finally {
      await rm(run.root, { recursive: true, force: true });
    }
  });
});

test("client activation registers Codex when Codex is the requested client", async () => {
  const run = await runSetup({
    ...clientActivationOptions("codex"),
    memoraxCodeConfig: legacyClientConfig("codex", "claude"),
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.log, /^memorax-code codex-plugin install --json$/m);
    assert.ok(run.log.includes("memorax-code start --clients codex,claude --json\n"), run.log);
    const config = parse(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"));
    assert.equal(config.clients.codex, true);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("a failed client activation stays undecided so it can be retried", async () => {
  const run = await runSetup({
    ...clientActivationOptions("trae"),
    adapterStartFailure: true,
    memoraxCodeConfig: legacyClientConfig("trae"),
    traeAvailable: true,
  });
  try {
    assert.equal(run.result.code, 1, run.result.stderr);
    assert.ok(run.log.includes("memorax-code start --clients codex,trae --json\n"), run.log);
    const config = parse(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"));
    assert.equal(Object.hasOwn(config.clients, "trae"), false);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("a selection changed during client activation is kept", async (t) => {
  for (const [name, configDuringStart] of [
    ["opted out", legacyClientConfig([])],
    ["selection removed", ""],
  ]) await t.test(name, async () => {
    const run = await runSetup({
      ...clientActivationOptions("trae"),
      configDuringStart,
      memoraxCodeConfig: legacyClientConfig("trae"),
      traeAvailable: true,
    });
    try {
      assert.equal(run.result.code, 0, run.result.stderr);
      assert.ok(run.log.includes("memorax-code start --clients codex,trae --json\n"), run.log);
      assert.equal(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"), configDuringStart);
      await assertSetupComplete(run);
    } finally {
      await rm(run.root, { recursive: true, force: true });
    }
  });
});

test("a version reconcile from the current updater leaves new clients to client activation", async () => {
  const run = await runSetup({
    ...clientActivationOptions(""),
    memoraxCodeConfig: legacyClientConfig("trae"),
    traeAvailable: true,
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.log, /^memorax-code start --clients codex --json$/m);
    const config = parse(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"));
    assert.equal(Object.hasOwn(config.clients, "trae"), false);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("client activation does not restart the Backend when the client no longer needs it", async (t) => {
  for (const [name, existingConfig, available] of [
    ["opted out", legacyClientConfig([]), { traeAvailable: true }],
    ["already enabled", legacyClientConfig([], "trae"), { traeAvailable: true }],
    ["no longer installed", legacyClientConfig("trae"), {}],
  ]) await t.test(name, async () => {
    const run = await runSetup({ ...available, ...clientActivationOptions("trae"), memoraxCodeConfig: existingConfig });
    try {
      assert.equal(run.result.code, 0, run.result.stderr);
      assert.match(run.result.stderr, /No requested client still needs activation/);
      assert.doesNotMatch(run.log, /^memorax-code (?:start|stop)\b/m);
      const config = parse(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"));
      assert.deepEqual(config.clients, parse(existingConfig).clients);
    } finally {
      await rm(run.root, { recursive: true, force: true });
    }
  });
});

test("partial legacy client selections preserve explicit exclusions during update and reinstall", async (t) => {
  for (const missing of [["codex"], ["claude"], ["codex", "claude"]]) for (const mode of ["automatic update", "ordinary reinstall"]) {
    await t.test(`${mode}: missing ${missing.join(" and ")}`, async () => {
      const selected = missing.length === 2 ? "opencode" : missing[0];
      const existingConfig = `${legacyClientConfig(missing, selected)}\n[memorax]\nendpoint = "https://memorax.example"\napi_key = "existing-secret"\nuser_id = "existing-user"\n`;
      const run = await runSetup({
        memoraxCodeConfig: existingConfig,
        opencodeAvailable: true, traeAvailable: true, cursorAvailable: true, dshProfiles: ["default"],
        ...(mode === "automatic update" ? { existingCache: true, interactive: false, updateMode: true,
          memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1" } } : {}),
      });
      try {
        assert.equal(run.result.code, 0, run.result.stderr);
        const config = parse(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"));
        assertConfiguredValuesPreserved(parse(existingConfig), config);
        for (const client of missing) assert.equal(config.clients[client], true);
        const expectedClients = clientIds.filter((client) => missing.includes(client) || client === selected);
        assert.ok(run.log.includes(`memorax-code start --clients ${expectedClients.join(",")} --json\n`), run.log);
        await assertSetupComplete(run);
      } finally {
        await rm(run.root, { recursive: true, force: true });
      }
    });
  }
});

test("setup preserves DSH-only intent without Codex or Claude runtimes", async () => {
  const existingConfig = "[clients]\ndsh = false\n";
  const run = await runSetup({
    memoraxCodeConfig: existingConfig, codexAvailable: false, claudeAvailable: false,
    dshProfiles: ["default"], existingCache: true, interactive: false, updateMode: true,
    memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1" },
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    const config = parse(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"));
    assertConfiguredValuesPreserved(parse(existingConfig), config);
    assert.equal(Object.hasOwn(config.clients, "codex"), false);
    assert.equal(Object.hasOwn(config.clients, "claude"), false);
    assert.match(run.log, /^memorax-code start --clients none --json$/m);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("automatic update still requires an explicit known client choice", async (t) => {
  for (const existingConfig of ["", "[clients]\n", "[clients]\nfuture_client = false\n"]) {
    await t.test(existingConfig || "no clients table", async () => {
      const run = await runSetup({
        memoraxCodeConfig: existingConfig, existingCache: true, interactive: false, updateMode: true,
        memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1" },
      });
      try {
        assert.equal(run.result.code, 1, run.result.stderr);
        assert.match(run.result.stderr, /Automatic update setup requires an existing \[clients\] selection/);
        assert.equal(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"), existingConfig);
        assert.doesNotMatch(run.log, /^memorax-code start/m);
        await assertSetupIncomplete(run);
      } finally {
        await rm(run.root, { recursive: true, force: true });
      }
    });
  }
});

test("setup rejects invalid client choices without rewriting configuration", async (t) => {
  for (const existingConfig of [
    'clients = "invalid"\n', "clients = []\n", "clients = 1979-05-27T07:32:00Z\n",
    '[clients]\ncodex = "false"\nclaude = false\n',
    "[clients]\ncodex = false\nclaude = 1\n", '[clients]\nopencode = "false"\n',
  ]) for (const automatic of [false, true]) {
    await t.test(`${automatic ? "automatic update" : "ordinary setup"}: ${existingConfig.trim()}`, async () => {
      const run = await runSetup({
        memoraxCodeConfig: existingConfig,
        ...(automatic ? { existingCache: true, interactive: false, updateMode: true,
          memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1" } } : {}),
      });
      try {
        assert.equal(run.result.code, 1, run.result.stderr);
        assert.match(run.result.stderr, /\[SETUP_CONFIG_FAILED\]/);
        assert.equal(await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8"), existingConfig);
        const diagnostics = await readSetupDiagnostics(run);
        assert.equal(diagnostics.length, 1);
        assert.equal(diagnostics[0].configState, "preserved");
        assert.doesNotMatch(run.log, /^memorax-code start/m);
        await assertSetupIncomplete(run);
      } finally {
        await rm(run.root, { recursive: true, force: true });
      }
    });
  }
});

test("automatic update setup preserves configured and legacy DSH client intent", async () => {
  const existingConfig = [
    "[clients]",
    "codex = true",
    "claude = true",
    "opencode = true",
    "codebuddy = true",
    "",
  ].join("\n");
  const run = await runSetup({
    claudeAvailable: false,
    dshProfiles: ["default"],
    existingCache: true,
    interactive: false,
    memoraxCodeConfig: existingConfig,
    memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1" },
    updateMode: true,
  });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.result.stderr, /DeepSeek Harness profiles: found \(default\)/);
    assert.match(run.result.stderr, /Claude Code runtime could not run; skipping its adapter setup/);
    assert.match(run.result.stderr, /OpenCode runtime or configuration was not detected; skipping its adapter setup/);
    assert.match(run.result.stderr, /CodeBuddy CLI runtime was not detected; skipping its adapter setup/);
    assert.match(run.log, /^memorax-code start --clients codex,claude,dsh,opencode,codebuddy --json$/m);
    assert.match(run.log, /^memorax-code status --clients codex,claude,dsh,opencode,codebuddy --json$/m);
    await assertSetupComplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("automatic update setup refuses a changed Codex marketplace identity", async () => {
  const existingConfig = [
    "[clients]",
    "codex = true",
    "claude = false",
    "dsh = false",
    "opencode = false",
    "codebuddy = false",
    "",
    "[memorax]",
    'endpoint = "https://existing-memorax.example"',
    'api_key = "existing-api-key"',
    'user_id = "existing-user-id"',
    "",
    "[memory.add]",
    'output_language = "en"',
    "",
  ].join("\n");
  const run = await runSetup({
    existingCache: true,
    hookFullReview: true,
    hookSnapshot: [codexHook("existing", "sha256:existing", { trustStatus: "trusted" })],
    hookUpdatePlan: [codexHook("changed", "sha256:changed")],
    interactive: false,
    memoraxCodeConfig: existingConfig,
    memoraxEnv: { MEMORAX_CODE_SETUP_AUTOMATIC_UPDATE: "1" },
    updateMode: true,
  });
  try {
    assert.equal(run.result.code, 1, run.result.stderr);
    assert.match(run.result.stderr, /marketplace identity changed/);
    assert.match(run.result.stderr, /Automatic update stopped because the current MemoraX Code Codex Hooks could not be verified and trusted/);
    assert.doesNotMatch(run.log, /^memorax-code codex-plugin trust-hooks --yes/m);
    assert.doesNotMatch(run.log, /^memorax-code start/m);
    await assertSetupIncomplete(run);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});


test("Cursor-only setup succeeds without Claude and preserves later explicit exclusion", async () => {
  for (const excluded of [false, true]) {
    const run = await runSetup({
      codexAvailable: false,
      claudeAvailable: false,
      cursorAvailable: true,
      ...(excluded ? { updateMode: true, memoraxCodeConfig: "[clients]\ncodex = false\nclaude = false\ndsh = false\nopencode = false\ncodebuddy = false\nworkbuddy = false\ntrae = false\ncursor = false\n" } : {}),
    });
    try {
      assert.equal(run.result.code, 0, run.result.stderr);
      assert.match(run.result.stderr, /Cursor application: detected/);
      const mode = excluded ? "none" : "dsh,cursor";
      assert.ok(run.log.includes("memorax-code start --clients " + mode + " --json"), run.log);
      assert.ok(run.log.includes("memorax-code status --clients " + mode), run.log);
      assert.doesNotMatch(run.result.stderr, /Open Cursor Settings and enable Global Hooks/);
      const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
      assert.match(config, excluded ? /cursor = false/ : /cursor = true/);
      if (!excluded) {
        assert.match(config, /\[trace\.cursor\]/);
        assert.match(run.result.stderr, /memorax-code-cursor status/);
        await assertSetupComplete(run);
      }
    } finally {
      await rm(run.root, { recursive: true, force: true });
    }
  }
});

test("Qoder, Antigravity and Pi can each be the only installed client and retain explicit exclusion", async (t) => {
  for (const [client, name] of [["qoder", "Qoder"], ["antigravity", "Antigravity"], ["pi", "Pi"]]) await t.test(client, async () => {
    for (const scenario of ["fresh", "update", "excluded"]) {
      const excluded = scenario === "excluded";
      const run = await runSetup({
        codexAvailable: false,
        claudeAvailable: false,
        [`${client}Available`]: true,
        ...(scenario !== "fresh" ? { updateMode: true,
          memoraxCodeConfig: legacyClientConfig([], excluded ? "none" : client) } : {}),
      });
      try {
        assert.equal(run.result.code, 0, run.result.stderr);
        assert.ok(run.result.stderr.includes(`${name} application: detected`));
        const mode = excluded ? "none" : scenario === "fresh" ? `dsh,${client}` : client;
        assert.ok(run.log.includes("memorax-code start --clients " + mode + " --json"), run.log);
        assert.ok(run.log.includes("memorax-code status --clients " + mode), run.log);
        assert.equal(run.result.stderr.includes(`Open ${name} Settings and enable Global Hooks`), false);
        const config = await readFile(join(run.memoraxCodeHome, "config.toml"), "utf8");
        assert.equal(parse(config).clients[client], !excluded);
        if (!excluded) {
          if (scenario === "fresh") assert.ok(config.includes(`[trace.${client}]`));
          assert.ok(run.result.stderr.includes(`memorax-code-${client} status`));
          if (scenario === "update") {
            assert.ok(run.result.stderr.includes(client === "pi" ? "Reload Pi with /reload" : `Restart ${name} and open a new task`));
            assert.doesNotMatch(run.result.stderr, /existing sessions with the stable shell|client adapters were skipped/);
          }
          await assertSetupComplete(run);
        }
      } finally {
        await rm(run.root, { recursive: true, force: true });
      }
    }
  });
});
