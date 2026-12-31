#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runAutomaticUpdate } from "../lib/automatic-update.mjs";
import { stagePackagedClientHookRuntime } from "../lib/client-hook-runtime.mjs";
import { unsupportedNodeVersionMessage } from "../lib/node-version.mjs";
import { installPackageUpdate, withPackageUpdateLock } from "../lib/package-update.mjs";
import { reportUpdateFailure } from "../lib/update-diagnostics.mjs";
import { ensureNpmPackageRuntimeEnv, explicitClientSelection, runBackendEntrypoint } from "../lib/run-entrypoint.mjs";
import { readSetupApiKey } from "../lib/setup-api-key-input.mjs";
import { ensureWindowsNpmGlobalPath } from "../lib/windows-user-path.mjs";

const nodeVersionError = unsupportedNodeVersionMessage();
if (nodeVersionError) {
  console.error(`memorax-code: ${nodeVersionError}`);
  process.exit(1);
}

function packageRoot() {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

function readPackageJson() {
  return JSON.parse(readFileSync(join(packageRoot(), "package.json"), "utf8"));
}

function printUpdateHelp() {
  console.log(`Usage: memorax-code update [--preview | --latest] [--force] [--home DIR] [--dry-run]
       memorax-code update --recover [--home DIR]

Update the globally installed MemoraX Code npm package.

Options:
  --preview   Follow the npm preview dist-tag
  --latest    Follow the npm latest dist-tag
  --force     Reinstall the selected channel with npm install --force
  --home DIR  Update the Backend managed under this MemoraX Code home
  --dry-run   Print the npm command without running it
  --recover   Restore and verify the installed package after a failed transition
  -h, --help  Show this help message`);
}

function printMainHelp() {
  console.log(`Usage: memorax-code [command] [options]

Commands:
  setup       Run or repair setup
  account     Manage local MemoraX account information
  attribution Manage WorkBuddy attribution consent and view pending events
  start       Reconcile selected integrations and start the Backend
  status      Show Backend/integration status and recent failures
  stop        Stop the Backend and selected integrations
  restart     Restart the Backend and selected integrations
  update      Update the globally installed npm package
  uninstall   Remove managed integrations and the npm package
  logs        Show Backend logs; use --diagnostics or --id ID for failure reports
  token       Manage the local Backend token

Run \`memorax-code setup\` to complete first-time setup or repair an installation.
Use the --lightweight option with setup for a separate memory-only account.
Run \`memorax-code\` with no command to show setup guidance or current status.
Run \`memorax-code <command> --help\` for command-specific options.
To inspect a single client, use \`--clients\`, for example \`memorax-code status --clients pi\`.`);
}

function printAccountHelp() {
  console.log(`Usage: memorax-code account --show-mark-id [--home DIR]

Show the Mark ID for the ready local trial identity. Run this command directly
in your local terminal and keep its output private.

Options:
  --show-mark-id  Show the complete local trial Mark ID
  --home DIR      Read the specified MemoraX Code home
  -h, --help      Show this help message`);
}

function printSetupHelp() {
  console.log(`Usage: memorax-code setup [--existing-account | --reconfigure] [--non-interactive] [--home DIR]
       memorax-code setup --lightweight [--replace] [--home DIR]

Configure or repair MemoraX Code interactively, or use --existing-account
--non-interactive with an API Key on stdin. Plain setup reuses a complete configuration.

Options:
  --lightweight       Verify an existing account in a terminal without Hooks, service or automatic writeback
  --replace           Replace the lightweight account after successful verification
  --existing-account  Configure an existing account instead of anonymous access
  --non-interactive   With --existing-account, read the API Key from stdin and use defaults without prompting
  --reconfigure       Re-detect memory preferences instead of reusing configuration
  --home DIR           Configure the specified MemoraX Code home
  -h, --help           Show this help message`);
}

function printCommand(command, args) {
  console.log([command, ...args].join(" "));
}

async function runAccountCommand(args) {
  let memoraxCodeHome;
  try {
    memoraxCodeHome = requestedMemoraxCodeHome(args);
    if (helpRequested(args)) {
      printAccountHelp();
      return 0;
    }
    assertAccountArgs(args);
  } catch (error) {
    console.error(`memorax-code account: ${error instanceof Error ? error.message : String(error)}`);
    printAccountHelp();
    return 2;
  }

  try {
    const { loadReadyTrialSetupCredential } = await loadTrialSetupApi();
    const credential = await loadReadyTrialSetupCredential({
      memoraxCodeHome,
      env: process.env,
    });
    if (!credential) {
      console.error("memorax-code account: no ready local trial identity was found");
      return 1;
    }
    console.log(`Mark ID: ${credential.markId}`);
    return 0;
  } catch {
    console.error("memorax-code account: unable to read the secure local trial identity");
    return 1;
  }
}

async function runUpdateCommand(args) {
  let automatic = false;
  let recover = false;
  let dryRun = false;
  let force = false;
  let requestedChannel;
  let memoraxCodeHome;
  try {
    memoraxCodeHome = requestedMemoraxCodeHome(args);
  } catch (error) {
    console.error(`memorax-code update: ${error.message}`);
    printUpdateHelp();
    return 2;
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--home") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--home=")) continue;
    if (arg === "--automatic") {
      automatic = true;
    } else if (arg === "--recover") {
      recover = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--preview" || arg === "--latest") {
      const channel = arg.slice(2);
      if (requestedChannel && requestedChannel !== channel) {
        console.error("memorax-code update: --preview and --latest cannot be used together");
        printUpdateHelp();
        return 2;
      }
      requestedChannel = channel;
    } else if (arg === "--help" || arg === "-h") {
      printUpdateHelp();
      return 0;
    } else {
      console.error(`memorax-code update: unknown option ${arg}`);
      printUpdateHelp();
      return 2;
    }
  }

  if (recover) {
    if (automatic || dryRun || force || requestedChannel) {
      console.error("memorax-code update: --recover cannot be combined with automatic, channel, force, or dry-run options");
      return 2;
    }
    return await runUpdateRecoveryCommand(memoraxCodeHome);
  }

  const pkg = readPackageJson();
  if (automatic) {
    if (dryRun || force || requestedChannel) {
      console.error("memorax-code update: --automatic cannot be combined with channel, force, or dry-run options");
      return 2;
    }
    return await runAutomaticUpdateCommand({
      pkg,
      memoraxCodeHome,
    });
  }

  const channel = requestedChannel ?? (pkg.version.includes("-") ? "preview" : "latest");
  const npmArgs = ["install", "-g", `${pkg.name}@${channel}`];
  if (force) npmArgs.push("--force");

  if (dryRun) {
    printCommand("npm", npmArgs);
    return 0;
  }

  // npm lifecycle scripts change cwd; keep the caller's state root absolute.
  console.error(`memorax-code update: running ${["npm", ...npmArgs].join(" ")}`);
  let npmResult;
  let npmFailure;
  try {
    npmResult = await installPackageUpdate({
      memoraxCodeHome, packageRoot: packageRoot(), packageName: pkg.name, npmArgs,
      env: process.env, stdio: "inherit",
    });
    npmFailure = npmResult.failure;
  } catch (error) {
    reportUpdateFailure(error, { home: memoraxCodeHome, version: pkg.version, code: "UPDATE_INSTALL_FAILED", stage: "install" });
    return 1;
  }
  if (npmResult.exitCode !== 0) {
    reportUpdateFailure(npmFailure, {
      home: memoraxCodeHome, version: pkg.version,
    });
    return npmResult.exitCode;
  }

  if (!setupCanPrompt()) {
    console.error("memorax-code update: package updated; run `memorax-code setup` from a terminal to reconcile clients and verify Hook changes");
    return 0;
  }
  return await runSetupCommand(["--home", memoraxCodeHome], {
    updateMode: true,
    reuseRestoredBackend: npmResult.restored === true,
  });
}

async function runUpdateRecoveryCommand(memoraxCodeHome) {
  let stage = "install_lock";
  try {
    // Resume restoration under the transition lock; another npm preinstall must
    // still reject pending state because it may belong to an active installation.
    const { runNpmPostinstallPackageTransition } = await import("../lib/package-transition.mjs");
    const result = await withPackageUpdateLock(memoraxCodeHome, async () => {
      stage = "restore";
      const restored = await runNpmPostinstallPackageTransition({
        memoraxCodeHome,
        memoraxCodeBin: join(packageRoot(), "bin", "memorax-code.mjs"),
        recover: true,
      });
      stage = "install_lock";
      return restored;
    });
    if (result.disposition === "restored") {
      console.error("memorax-code update: installed package restored and verified; run `memorax-code setup` with the same --home or MEMORAX_CODE_HOME to reconcile clients and verify Hook changes");
    } else {
      console.error("memorax-code update: no pending package transition to recover");
    }
    return 0;
  } catch (error) {
    reportUpdateFailure(error, { home: memoraxCodeHome, operation: "update.recover", code: "PACKAGE_TRANSITION_FAILED", stage });
    return 1;
  }
}

async function runAutomaticUpdateCommand({ pkg, memoraxCodeHome }) {
  try {
    const result = await runAutomaticUpdate({
      env: process.env,
      memoraxCodeHome,
      packageRoot: packageRoot(),
      packageName: pkg.name,
      packageVersion: pkg.version,
      discoverClients: async (deferredClients) => {
        const { discoverNewClients } = await import("../lib/client-discovery.mjs");
        return discoverNewClients({ memoraxCodeHome, deferredClients });
      },
    });
    if (!result.ok) reportUpdateFailure(result.error, {
      home: memoraxCodeHome, version: pkg.version, operation: "update.automatic",
    });
    for (const failure of result.clientActivationFailures ?? []) {
      reportUpdateFailure(failure, { home: memoraxCodeHome, version: pkg.version, operation: "update.automatic" });
    }
    return result.ok ? 0 : 1;
  } catch (error) {
    reportUpdateFailure(error, { home: memoraxCodeHome, version: pkg.version, operation: "update.automatic" });
    return 1;
  }
}

async function runSetupCommand(args, { updateMode = false, reuseRestoredBackend = false } = {}) {
  let memoraxCodeHome;
  let setupMode;
  let apiKey;
  try {
    memoraxCodeHome = requestedMemoraxCodeHome(args);
    if (helpRequested(args)) {
      printSetupHelp();
      return 0;
    }
    setupMode = parseSetupMode(args);
    if (args.includes("--non-interactive")) apiKey = await readSetupApiKey();
  } catch (error) {
    console.error(`memorax-code setup: ${error instanceof Error ? error.message : String(error)}`);
    printSetupHelp();
    return 2;
  }
  if (apiKey === undefined && !setupCanPrompt()) {
    console.error("memorax-code setup: an interactive terminal is required");
    await reportSetupCommandFailure("terminal", memoraxCodeHome);
    return 1;
  }
  if (!updateMode) repairWindowsSetupPath();
  let setupEntered = false;
  try {
    const { withSetupCompletionLock } = await loadSetupCompletionApi();
    return await withSetupCompletionLock(memoraxCodeHome, async (completion) => {
      setupEntered = true;
      if (updateMode && completion.status === "absent") {
        if (hasReadyMemoraxConfiguration(memoraxCodeHome)) {
          console.error("memorax-code update: existing configuration detected; completing the one-time setup migration");
          return await spawnSetupProcess(memoraxCodeHome, { setupMode });
        }
        console.error("memorax-code update: package updated; setup has not been completed; run `memorax-code setup` from an interactive terminal");
        return 0;
      }
      if (updateMode) {
        console.error("memorax-code update: reconciling clients and verified Codex Hook changes in the foreground");
      }
      return await spawnSetupProcess(memoraxCodeHome, {
        updateMode,
        reuseRestoredBackend,
        setupMode,
        apiKey,
      });
    });
  } catch (error) {
    // The shared lock pairs the original operation error with a release error.
    // Keep that ordering without traversing arbitrary aggregate exceptions.
    const cleanupError = error instanceof AggregateError
      && error.code === "JSON_FILE_LOCK_RELEASE_FAILED"
      && error.errors.length === 2
      && error.errors[1]?.code === "JSON_FILE_LOCK_RELEASE_FAILED"
      ? error.errors[1] : undefined;
    const primaryError = cleanupError ? error.errors[0] : error;
    const authority = ["SETUP_COMPLETION_RECORD_INVALID", "SETUP_COMPLETION_RECORD_UNSUPPORTED"].includes(primaryError?.code);
    const lockFailure = ["JSON_FILE_LOCK_TIMEOUT", "JSON_FILE_LOCK_RELEASE_FAILED"].includes(primaryError?.code);
    await reportSetupCommandFailure(authority ? "authority" : setupEntered && !lockFailure ? "spawn" : "lock", memoraxCodeHome, primaryError, undefined, cleanupError);
    return 1;
  }
}

async function reportSetupCommandFailure(kind, home, error, commandResult, cleanupError) {
  const { reportSetupFailure, setupSystemCode } = await import("../lib/setup-diagnostics.mjs");
  const details = {};
  if (["SETUP_COMPLETION_RECORD_INVALID", "SETUP_COMPLETION_RECORD_UNSUPPORTED", "JSON_FILE_LOCK_TIMEOUT", "JSON_FILE_LOCK_RELEASE_FAILED"].includes(error?.code)) details.errorCode = error.code;
  if (["unreadable", "malformed_json", "invalid_record", "unknown_fields", "invalid_version", "invalid_state", "invalid_completed_at", "invalid_completed_by_version"].includes(error?.reason)) details.recordReason = error.reason;
  if (cleanupError) {
    details.cleanupErrorCode = "JSON_FILE_LOCK_RELEASE_FAILED";
    const systemCode = setupSystemCode(cleanupError);
    if (systemCode) details.cleanupSystemCode = systemCode;
  }
  reportSetupFailure(kind, { home, version: readPackageJson().version, error, details, commandResult });
}

function repairWindowsSetupPath() {
  if (readPackageJson().name !== "@memorax/memorax-code") return;
  const repair = ensureWindowsNpmGlobalPath();
  if (repair.userPathChanged) {
    console.error("memorax-code setup: added npm's global command directory to the Windows user PATH");
  }
  if (repair.processPathChanged) {
    console.error("memorax-code setup: npm global commands are available to the setup process");
  }
  if (repair.restartRecommended) {
    console.error("memorax-code setup: restart or refresh coding agents that were already running so they inherit the updated PATH");
  }
  if (repair.status === "warning") {
    const detail = repair.reason === "npm_prefix_unavailable"
      ? "the npm global command directory could not be determined"
      : repair.reason === "global_shims_missing"
        ? "the installed MemoraX Code command shims could not be verified"
        : "the Windows user PATH could not be updated";
    console.error(`memorax-code setup: Windows PATH repair was not completed because ${detail}; setup will continue`);
  }
}

async function routeDefaultCommand() {
  const memoraxCodeHome = requestedMemoraxCodeHome([]);
  try {
    const { readSetupCompletionRecord, setupCompletionPath } = await loadSetupCompletionApi();
    const state = readSetupCompletionRecord(memoraxCodeHome);
    if (state.status === "absent") {
      if (setupCanPrompt() && hasReadyMemoraxConfiguration(memoraxCodeHome)) {
        console.error("memorax-code: existing configuration detected; completing the one-time setup migration");
        return await runSetupCommand(["--home", memoraxCodeHome]);
      }
      console.error("memorax-code: setup has not been completed. Run `memorax-code setup` from an interactive terminal.");
      return 1;
    }
    if (state.status !== "valid") {
      const detail = state.status === "unsupported"
        ? `uses unsupported version ${state.version}`
        : `is invalid (${state.reason})`;
      console.error(`memorax-code: setup completion record ${detail}: ${setupCompletionPath(memoraxCodeHome)}`);
      console.error("Inspect or repair this private record before running setup again.");
      await reportSetupCommandFailure("authority", memoraxCodeHome, {
        code: state.status === "unsupported" ? "SETUP_COMPLETION_RECORD_UNSUPPORTED" : "SETUP_COMPLETION_RECORD_INVALID",
        reason: state.reason,
      });
      return 1;
    }
    process.argv.splice(2, 0, "status");
    return undefined;
  } catch (error) {
    console.error(`memorax-code: unable to inspect setup state: ${error instanceof Error ? error.message : String(error)}`);
    await reportSetupCommandFailure("authority", memoraxCodeHome, error);
    return 1;
  }
}

function assertAccountArgs(args) {
  let showMarkId = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--show-mark-id") {
      showMarkId = true;
    } else if (arg === "--home") {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error("--home requires a directory");
    } else if (arg.startsWith("--home=")) {
      if (!arg.slice("--home=".length).trim()) throw new Error("--home requires a directory");
    } else {
      throw new Error(`unknown option ${arg}`);
    }
  }
  if (!showMarkId) throw new Error("--show-mark-id is required");
}

function parseSetupMode(args) {
  let setupMode = "automatic";
  let nonInteractive = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--existing-account" || arg === "--reconfigure") {
      const requestedMode = arg === "--existing-account" ? "existing-account" : "reconfigure";
      if (setupMode !== "automatic" && setupMode !== requestedMode) {
        throw new Error("--existing-account and --reconfigure cannot be used together");
      }
      setupMode = requestedMode;
    } else if (arg === "--non-interactive") {
      nonInteractive = true;
    } else if (arg === "--home") {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error("--home requires a directory");
    } else if (arg.startsWith("--home=")) {
      if (!arg.slice("--home=".length).trim()) throw new Error("--home requires a directory");
    } else {
      throw new Error("unknown setup option; see --help for supported input methods");
    }
  }
  if (nonInteractive && setupMode !== "existing-account") {
    throw new Error("--non-interactive requires --existing-account");
  }
  return setupMode;
}

function setupCanPrompt() {
  return truthyEnv(process.env.MEMORAX_CODE_SETUP_ASSUME_INTERACTIVE)
    || (process.stdin.isTTY === true && process.stderr.isTTY === true);
}

async function loadSetupCompletionApi() {
  const modulePath = join(
    packageRoot(),
    "lib",
    "memorax-code-adapter-common",
    "src",
    "setup-completion.mjs",
  );
  return await import(pathToFileURL(modulePath).href);
}

async function loadTrialSetupApi() {
  return await import(pathToFileURL(join(packageRoot(), "lib", "trial-setup.mjs")).href);
}

function hasReadyMemoraxConfiguration(memoraxCodeHome) {
  const result = spawnSync(process.execPath, [
    join(packageRoot(), "bin", "memorax-cli.mjs"),
    "status",
    "--json",
    "--config-only",
  ], {
    encoding: "utf8",
    env: { ...process.env, MEMORAX_CODE_HOME: memoraxCodeHome },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
    windowsHide: true,
  });
  return !result.error && !result.signal && result.status === 0;
}

async function spawnSetupProcess(memoraxCodeHome, {
  updateMode = false,
  reuseRestoredBackend = false,
  setupMode = "automatic",
  apiKey,
} = {}) {
  ensureNpmPackageRuntimeEnv();
  const env = {
    ...process.env,
    MEMORAX_CODE_HOME: memoraxCodeHome,
  };
  delete env.MEMORAX_CODE_SETUP_UPDATE;
  delete env.MEMORAX_CODE_SETUP_MODE;
  delete env.MEMORAX_CODE_SETUP_REUSE_RESTORED_BACKEND;
  if (updateMode) env.MEMORAX_CODE_SETUP_UPDATE = "1";
  if (reuseRestoredBackend) env.MEMORAX_CODE_SETUP_REUSE_RESTORED_BACKEND = "1";
  if (setupMode !== "automatic") env.MEMORAX_CODE_SETUP_MODE = setupMode;
  const child = spawn(process.execPath, [
    join(packageRoot(), "bin", "memorax-code-setup.mjs"),
    ...(apiKey === undefined ? [] : ["--non-interactive"]),
  ], {
    stdio: apiKey === undefined ? "inherit" : ["pipe", "inherit", "inherit"],
    env,
  });
  if (apiKey !== undefined) {
    // The secret travels only through stdin, never child arguments or environment.
    child.stdin.on("error", () => {}); // Early child failure is reported by its exit status.
    child.stdin.end(apiKey);
  }
  return await new Promise((resolve, reject) => {
    let spawnError;
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", async (code, signal) => {
      if (spawnError || signal) {
        try {
          await reportSetupCommandFailure("spawn", memoraxCodeHome, spawnError, { status: code, signal });
        } catch (error) { reject(error); return; }
        resolve(1);
      } else {
        resolve(code ?? 1);
      }
    });
  });
}

if (process.argv[2] === "update") {
  process.exit(await runUpdateCommand(process.argv.slice(3)));
}

if (process.argv[2] === "--version" || process.argv[2] === "-v") {
  const pkg = readPackageJson();
  console.log(`memorax-code ${pkg.version}`);
  process.exit(0);
}

if (process.argv.length === 3 && (process.argv[2] === "--help" || process.argv[2] === "-h")) {
  printMainHelp();
  process.exit(0);
}

if (process.argv[2] === "setup") {
  const args = process.argv.slice(3);
  if (args.includes("--lightweight")) {
    if (helpRequested(args)) {
      printSetupHelp();
      process.exit(0);
    }
    try {
      const { setupLightweight } = await import("../lib/lightweight-account.mjs");
      const code = await setupLightweight(args, requestedMemoraxCodeHome(args));
      if (code === 2) printSetupHelp();
      process.exit(code);
    } catch {
      console.error("Lightweight setup failed. Check private profile permissions, account overrides, TLS and terminal input.");
      process.exit(1);
    }
  }
  process.exit(await runSetupCommand(args));
}

if (process.argv[2] === "account") {
  process.exit(await runAccountCommand(process.argv.slice(3)));
}

if (process.argv[2] === "repo-memory") {
  await runBackendEntrypoint("repo-memory.js");
  process.exit(process.exitCode ?? 0);
}

if (process.argv.length === 2) {
  const exitCode = await routeDefaultCommand();
  if (exitCode !== undefined) process.exit(exitCode);
}

if (shouldStageClientHookRuntime(process.argv.slice(2))
  && !truthyEnv(process.env.MEMORAX_CODE_DEFER_CLIENT_HOOK_RUNTIME_ACTIVATION)) {
  try {
    const memoraxCodeHome = requestedMemoraxCodeHome(process.argv.slice(2));
    const generation = await stagePackagedClientHookRuntime({
      packageRoot: packageRoot(),
      memoraxCodeHome,
    });
    process.env.MEMORAX_CODE_PENDING_CLIENT_HOOK_RUNTIME_V1 = JSON.stringify({
      version: 1,
      memoraxCodeHome,
      generation: {
        version: generation.version,
        runtimeAbi: generation.runtimeAbi,
        generationId: generation.generationId,
        packageVersion: generation.packageVersion,
        contentDigest: generation.contentDigest,
        createdAt: generation.createdAt,
      },
    });
  } catch (error) {
    console.error(`memorax-code: failed to stage client Hook runtime: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

await runBackendEntrypoint(process.argv[2] === "user-profile" ? "user-profile.js" : "memorax-code.js");

function shouldStageClientHookRuntime(args) {
  if (args[0] !== "start" && args[0] !== "restart") return false;
  if (helpRequested(args)) return false;
  if (args.includes("--preserve-clients")) return true;
  const clients = explicitClientSelection(args);
  return clients === undefined || clients.has("codex") || clients.has("claude");
}

function helpRequested(args) {
  return args.some((arg, index) => (arg === "--help" || arg === "-h") && args[index - 1] !== "--home");
}

function requestedMemoraxCodeHome(args) {
  let firstSplit;
  let firstInline;
  for (const [index, arg] of args.entries()) {
    if (arg !== "--home" && !arg.startsWith("--home=")) continue;
    const split = arg === "--home";
    const value = split ? args[index + 1] : arg.slice("--home=".length);
    if (!value?.trim() || (split && value.startsWith("--"))) throw new Error("--home requires a directory");
    if (split) firstSplit ??= value;
    else firstInline ??= value;
  }
  const envHome = process.env.MEMORAX_CODE_HOME;
  return resolve(firstSplit ?? firstInline ?? (envHome?.trim() ? envHome : join(homedir(), ".memorax-code")));
}

function truthyEnv(value) {
  return ["1", "true", "yes"].includes(String(value ?? "").trim().toLowerCase());
}
