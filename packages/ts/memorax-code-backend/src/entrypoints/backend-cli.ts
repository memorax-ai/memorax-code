import { basename, resolve } from "node:path";
import {
  backendServiceEndpoint,
  backendServiceLogs,
  isProcessAlive,
  readBackendServiceState,
  readBackendToken,
  writeBackendToken,
} from "../lifecycle/backend/service.js";
import type { BackendServiceOptions } from "../lifecycle/contracts.js";
import { argValue, hasFlag, hasOption, homeArgValue } from "../lifecycle/cli-args.js";
import { CLIENT_DESCRIPTORS } from "../../../memorax-code-adapter-common/src/clients/client-descriptors.mjs";
import {
  BackendConnectionAuthorityError,
  resolveBackendConnection,
} from "../../../memorax-code-adapter-common/src/backend-connection.mjs";
import {
  RuntimeRecordError,
  type RuntimeRecordWriteRuntime,
} from "../../../memorax-code-adapter-common/src/runtime-record.mjs";
import {
  activateClientHookRuntimeGeneration,
  CLIENT_HOOK_RUNTIME_ABI,
  type ClientHookRuntimeGeneration,
} from "../../../memorax-code-adapter-common/src/hooks/hook-runtime-generation.mjs";
import { runAttributionCli } from "../attribution/cli.js";
import { createBackendState } from "../app/state.js";
import { createBackendServer, type BackendServer } from "../app/backend-server.js";
import { backendDebug } from "../shared/debug-log.js";
import { prepareClientPluginRemovalCleanup } from "../lifecycle/client-plugin-removal.js";
import {
  resolveBackendInstallWatchdogConfig,
  startBackendInstallWatchdog,
} from "../lifecycle/install-watchdog.js";
import {
  startBackendAutomaticUpdateScheduler,
  type AutomaticUpdateScheduler,
} from "../lifecycle/automatic-update-scheduler.js";
import type { CodexHook } from "../clients/codex/plugin-hooks.js";
import {
  backendConnectionStatusFailure,
  collectMemoraxCodeStatus,
  isOptionalUnavailableDshAdapter,
  isOptionalUnconfiguredClaudeAdapter,
  restartMemoraxCodeService,
  startMemoraxCodeService,
  stopMemoraxCodeService,
  uninstallMemoraxCodeService,
  type AdapterReport,
  type MemoraxCodeLifecycleReport,
  type MemoraxCodeStatusReport,
  type NpmPackageRemovalReport,
} from "../lifecycle/orchestrator.js";
import {
  LIFECYCLE_CLIENTS,
  isAdapterReady,
  lifecycleAdapterReports,
  summarizeAdapterReport,
} from "../lifecycle/client-reports.js";
import { backendEnv } from "../config/backend-env.js";
import {
  backendServiceHome,
  BackendLifecycleLockError,
  withBackendLifecycleLock,
} from "../lifecycle/lock.js";
import {
  startBackendShutdownRequestWatcher,
  type BackendShutdownRequestWatcher,
} from "../lifecycle/backend/shutdown-request.js";
import { runtimeRecordDurabilityWarning } from "../lifecycle/backend/result.js";
import { diagnoseLifecycleReport, lifecycleDiagnosticLines, diagnoseClientDeployment, clientDeploymentDiagnosticLines, type LifecycleCliReport } from "../lifecycle/cli-diagnostics.js";
import { deploymentFailure } from "../../../memorax-code-adapter-common/src/deployment-failure.mjs";
import { readDiagnosticHistory, type DiagnosticHistory } from "../lifecycle/diagnostic-history.js";

// Keep process-facing CLI orchestration outside the HTTP server module.
// This preserves server.ts as the importable route factory used by tests and tools.
export function runBackendCli(argv = process.argv): void {
  const program = basename(argv[1] ?? "memorax-code-backend");
  const usageName = program === "memorax-code" || program === "memorax-code.js" ? "memorax-code" : "memorax-code-backend";
  const command = argv[2];
  const helpRequested = argv.some((arg, index) => (arg === "--help" || arg === "-h") && argv[index - 1] !== "--home");
  if (usageName === "memorax-code" && command === "attribution" && !helpRequested) {
    Promise.resolve().then(() => runAttributionCli(argv.slice(3), backendServiceHome({ home: homeArgValue(argv) }))).then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.ok === true ? 0 : 1;
    }).catch(() => {
      console.error("Attribution command failed. Check local permissions, consent, activation and Backend configuration.");
      process.exitCode = 1;
    });
    return;
  }
  if (command === "logs" && !helpRequested && ["--diagnostics", "--id", "--limit"].some((name) => hasOption(argv, name))) {
    runDiagnosticLogs(argv);
    return;
  }
  let serviceOptions: BackendServiceOptions;
  try {
    serviceOptions = parseServiceOptions(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (helpRequested) {
    const commands = usageName === "memorax-code"
      ? "start|stop|restart|uninstall|logs|token|status|attribution"
      : "status|logs";
    console.log([
      `Usage: ${usageName} [${commands}] [--backend-url URL] [--backend-token TOKEN] [--home DIR]`,
      "[--host HOST] [--port PORT] [--rotate] [--show]",
      "[--codex-command CMD]",
      "[--codex-home DIR] [--claude-home DIR] [--dsh-home DIR] [--opencode-config-dir DIR] [--codebuddy-home DIR] [--workbuddy-home DIR] [--trae-home DIR] [--cursor-home DIR] [--qoder-home DIR] [--antigravity-home DIR] [--pi-home DIR]",
      "[--dsh-command CMD] [--dsh-adapter-root DIR] [--memorax-code-command CMD]",
      `[--clients ${LIFECYCLE_CLIENTS.map(({ id }) => id).join("|")}|CLIENT,...|all|none]`,
      "[--json]",
      "Diagnostics: logs --diagnostics [--limit 1..1000] [--id ID] [--json] [--home DIR]",
      "logs --id ID or --limit N also selects diagnostics; plain logs preserves Backend log output.",
      "status includes recent failure history independently of current service health.",
      "[--marketplace-path FILE] [--plugin-source-path DIR] [--claude-command CMD] [--help]",
      "[--yes]",
      "",
      "Common local flow: memorax-code start, memorax-code status, memorax-code logs, memorax-code stop",
      "Uninstall flow: memorax-code uninstall stops the backend, removes only selected client integrations, and removes the npm package when applicable",
      "Codex plugin flow: memorax-code codex-plugin install; memorax-code codex-plugin activate --yes; memorax-code codex-plugin trust-hooks",
      "Memory CLI: memorax-cli status, memorax-cli search --query TEXT [--session-id ID], memorax-cli add --memory TEXT --type TYPE --reason REASON [--session-id ID] [--content-type code]",
      "Attribution: memorax-code attribution status|enable [--yes]|disable|pair [--workbuddy-home DIR]",
      "Adapter flow: lifecycle commands use --clients when provided, otherwise persisted [clients] config; client provider settings stay client-owned.",
      "",
      "Environment: MEMORAX_CODE_BACKEND_HOST=127.0.0.1 MEMORAX_CODE_BACKEND_PORT=8787",
      "MEMORAX_CODE_BACKEND_TOKEN=<optional local token>",
    ].join("\n"));
    process.exit(0);
  }
  if (usageName === "memorax-code-backend"
    && command !== undefined
    && command !== "status"
    && command !== "logs") {
    console.error(`${usageName}: unknown command '${command}'. Run '${usageName} --help' for usage.`);
    process.exit(1);
  }
  let pendingClientHookRuntime: PendingClientHookRuntime | undefined;
  try {
    pendingClientHookRuntime = takePendingClientHookRuntime(command, argv, serviceOptions);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (command === "status") {
    collectCliStatus(argv, serviceOptions).then((status) => {
      printStatusWithDiagnostics(status, serviceOptions, argv);
      process.exitCode = status.ok ? 0 : 1;
    }).catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
  } else if (command === "codex-plugin") {
    runCodexPluginCommand(argv, serviceOptions.home).then((result) => {
      if (hasFlag(argv, "--json")) console.log(JSON.stringify(result, null, 2));
      else printCodexPluginInstallResult(result);
      process.exit(result.ok ? 0 : 1);
    }).catch((error) => {
      const stage = argv[3] === "activate" ? "plugin-enable"
        : argv[3] === "trust-hooks" ? "hooks-write"
          : ["hooks", "registration"].includes(argv[3] ?? "") ? "verify-native" : "plugin-install";
      const detail = diagnoseClientDeployment("codex", deploymentFailure(error, stage), "deploy", serviceOptions);
      if (hasFlag(argv, "--json")) console.log(JSON.stringify({ ok: false, action: "codex-plugin", clientFailures: [detail] }, null, 2));
      else for (const line of clientDeploymentDiagnosticLines(detail)) console.error(`${BACKEND_PREFIX} ${line}`);
      process.exit(1);
    });
  } else if (command === "start") {
    startMemoraxCodeService(serviceOptions, argv, () => {
      activatePendingClientHookRuntime(pendingClientHookRuntime);
    }).then((result) => {
      // Let pending output and child-process handles drain before exiting.
      const report = diagnoseLifecycleReport(result, serviceOptions);
      if (hasFlag(argv, "--json")) console.log(JSON.stringify(report, null, 2));
      else printLifecycleResult(report);
      process.exitCode = result.ok ? 0 : 1;
    }).catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
  } else if (command === "stop") {
    stopMemoraxCodeService(serviceOptions, argv).then((result) => {
      const report = diagnoseLifecycleReport(result, serviceOptions);
      if (hasFlag(argv, "--json")) console.log(JSON.stringify(report, null, 2));
      else printLifecycleResult(report);
      process.exitCode = result.ok ? 0 : 1;
    }).catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
  } else if (command === "restart") {
    restartMemoraxCodeService(serviceOptions, argv, () => {
      activatePendingClientHookRuntime(pendingClientHookRuntime);
    }).then((result) => {
      const report = diagnoseLifecycleReport(result, serviceOptions);
      if (hasFlag(argv, "--json")) console.log(JSON.stringify(report, null, 2));
      else printLifecycleResult(report);
      process.exitCode = result.ok ? 0 : 1;
    }).catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
  } else if (command === "uninstall") {
    uninstallMemoraxCodeService(serviceOptions, argv).then((result) => {
      if (hasFlag(argv, "--json")) console.log(JSON.stringify(result, null, 2));
      else printLifecycleResult(result);
      process.exitCode = result.ok ? 0 : 1;
    }).catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
  } else if (command === "logs") {
    const result = backendServiceLogs(serviceOptions);
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  } else if (command === "token") {
    runBackendTokenCommand(serviceOptions, argv).then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(result.ok ? 0 : 1);
    }).catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
  } else if (usageName === "memorax-code") {
    // `memorax-code` is the service-management CLI. An unrecognised or missing subcommand
    // is always a user error here; do not fall through to raw-server mode.
    if (command !== undefined) {
      console.error(`memorax-code: unknown command '${command}'. Run 'memorax-code --help' for usage.`);
    } else {
      console.error("memorax-code: no command given. Run 'memorax-code --help' for usage.");
    }
    process.exit(1);
  } else if (command !== undefined) {
    console.error(`${usageName}: unknown command '${command}'. Run '${usageName} --help' for usage.`);
    process.exit(1);
  } else {
    // Raw server mode: invoked directly as `memorax-code-backend` without a subcommand.
    const port = Number(backendEnv("PORT") ?? "8787");
    const host = backendEnv("HOST") ?? "127.0.0.1";
    const state = createBackendState(host);
    void startRawBackendServer(state, host, port, argv).catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
  }
}

function collectCliStatus(argv: string[], serviceOptions: BackendServiceOptions): Promise<MemoraxCodeStatusReport> {
  try {
    const backendUrl = argValue(argv, "--backend-url")
      ?? backendEnv("URL")
      ?? backendServiceEndpoint(serviceOptions).url;
    const backendToken = resolveBackendConnection({
      memoraxCodeHome: serviceOptions.home,
      backendUrl,
      backendToken: argValue(argv, "--backend-token"),
    }).token;
    return collectMemoraxCodeStatus(backendUrl, backendToken, serviceOptions, argv);
  } catch (error) {
    return backendConnectionStatusFailure(error, serviceOptions);
  }
}

async function startRawBackendServer(
  state: ReturnType<typeof createBackendState>,
  host: string,
  port: number,
  argv: string[],
): Promise<void> {
  const installWatchdogConfig = resolveBackendInstallWatchdogConfig();
  const clientPluginCleanup = installWatchdogConfig?.enabled
    ? await prepareClientPluginRemovalCleanup({
        memoraxCodeHome: state.sessionHome,
        codexHome: argValue(argv, "--codex-home"),
        claudeHome: argValue(argv, "--claude-home"),
        dshHome: argValue(argv, "--dsh-home"),
        dshAdapterRoot: argValue(argv, "--dsh-adapter-root"),
        openCodeConfigDir: argValue(argv, "--opencode-config-dir"),
        codeBuddyHome: argValue(argv, "--codebuddy-home"),
        workBuddyHome: argValue(argv, "--workbuddy-home"),
        traeHome: argValue(argv, "--trae-home"),
        cursorHome: argValue(argv, "--cursor-home"),
        qoderHome: argValue(argv, "--qoder-home"),
        antigravityHome: argValue(argv, "--antigravity-home"),
        piHome: argValue(argv, "--pi-home"),
        codexCommand: argValue(argv, "--codex-command"),
        claudeCommand: argValue(argv, "--claude-command"),
        dshCommand: argValue(argv, "--dsh-command"),
      })
    : undefined;
  const server = createBackendServer(state);
  let automaticUpdateScheduler: AutomaticUpdateScheduler | undefined;
  let installRemovalStarted = false;
  const installWatchdog = startBackendInstallWatchdog(installWatchdogConfig, async (event) => {
    if (installRemovalStarted) return;
    installRemovalStarted = true;
    backendDebug("install_watchdog.backend_uninstalled", {
      reason: event.reason,
      missingPaths: event.missingPaths,
    });
    const cleanup = await clientPluginCleanup?.();
    if (cleanup?.ok === false) {
      const fields: Record<string, unknown> = {};
      for (const { id } of CLIENT_DESCRIPTORS) {
        const report = cleanup[`${id}Plugin`];
        fields[`${id}Ok`] = report.ok;
        if ("reason" in report) fields[`${id}Reason`] = report.reason;
      }
      backendDebug("install_watchdog.client_plugin_cleanup_failed", fields);
    }
    server.close(() => {
      if (installWatchdogConfig?.exitProcess !== false) {
        setTimeout(() => process.exit(0), 50).unref?.();
      }
    });
  });
  installBackendShutdownControls(server, state);
  server.once("close", () => {
    automaticUpdateScheduler?.close();
    installWatchdog?.close();
  });
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      console.error(`memorax-code-backend failed to listen on http://${host}:${port}: address already in use`);
      console.error("Stop the existing Backend process or set MEMORAX_CODE_BACKEND_PORT to a free port.");
    } else {
      console.error(error instanceof Error ? error.message : String(error));
    }
    process.exit(1);
  });
  server.listen(port, host, () => {
    console.log(`memorax-code-backend listening on http://${host}:${port}`);
    if (backendEnv("INSTANCE_ID")) {
      automaticUpdateScheduler = startBackendAutomaticUpdateScheduler({
        env: process.env,
        memoraxCodeHome: state.sessionHome,
        packageRoot: process.env.MEMORAX_CODE_NPM_PACKAGE_ROOT,
        packageVersion: process.env.MEMORAX_CODE_NPM_PACKAGE_VERSION,
        debug: (message) => backendDebug("automatic_update.scheduler_failed", { message }),
      });
    }
  });
}

function installBackendShutdownControls(
  server: BackendServer,
  state: ReturnType<typeof createBackendState>,
): void {
  let stopping = false;
  let shutdownRequestWatcher: BackendShutdownRequestWatcher | undefined;
  const remove = () => {
    process.off("SIGTERM", onSigterm);
    process.off("SIGINT", onSigint);
    shutdownRequestWatcher?.close();
  };
  const stop = (source: "signal" | "request", signal?: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    remove();
    if (source === "signal") backendDebug("shutdown.signal_received", { signal });
    else backendDebug("shutdown.request_received", { pid: process.pid });
    void server.shutdown().then(
      () => process.exit(0),
      (error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      },
    );
  };
  const onSigterm = () => stop("signal", "SIGTERM");
  const onSigint = () => stop("signal", "SIGINT");
  process.once("SIGTERM", onSigterm);
  process.once("SIGINT", onSigint);
  const instanceId = backendEnv("INSTANCE_ID");
  if (process.platform === "win32" && instanceId) {
    const logWatchFailure = (error: unknown) => {
      backendDebug("shutdown.request_watch_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    };
    try {
      shutdownRequestWatcher = startBackendShutdownRequestWatcher({
        memoraxCodeHome: state.sessionHome,
        pid: process.pid,
        instanceId,
        onShutdown() {
          stop("request");
        },
        onError: logWatchFailure,
      });
    } catch (error) {
      // The verified lifecycle can still fall back to taskkill when the local
      // filesystem does not support the graceful request watcher.
      logWatchFailure(error);
    }
  }
  server.once("close", remove);
}

const PENDING_CLIENT_HOOK_RUNTIME_ENV = "MEMORAX_CODE_PENDING_CLIENT_HOOK_RUNTIME_V1";

type PendingClientHookRuntime = Readonly<{
  memoraxCodeHome: string;
  generation: ClientHookRuntimeGeneration;
}>;

function takePendingClientHookRuntime(
  command: string | undefined,
  _argv: string[],
  serviceOptions: BackendServiceOptions,
): PendingClientHookRuntime | undefined {
  const acceptsPending = command === "start" || command === "restart";
  if (!acceptsPending) return undefined;

  const raw = process.env[PENDING_CLIENT_HOOK_RUNTIME_ENV];
  if (raw === undefined) return undefined;
  delete process.env[PENDING_CLIENT_HOOK_RUNTIME_ENV];

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("pending client Hook runtime is malformed");
  }
  if (!isRecord(value)
    || value.version !== 1
    || typeof value.memoraxCodeHome !== "string"
    || !value.memoraxCodeHome.trim()
    || !isClientHookRuntimeGeneration(value.generation)) {
    throw new Error("pending client Hook runtime is invalid");
  }
  const memoraxCodeHome = resolve(value.memoraxCodeHome);
  if (memoraxCodeHome !== resolve(backendServiceHome(serviceOptions))) {
    throw new Error("pending client Hook runtime targets another MemoraX Code home");
  }
  return { memoraxCodeHome, generation: value.generation };
}

function activatePendingClientHookRuntime(
  pending: PendingClientHookRuntime | undefined,
): void {
  if (!pending) return;
  let activated;
  try {
    activated = activateClientHookRuntimeGeneration(pending);
  } catch (error) {
    throw new Error(
      `client Hook runtime activation failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (activated.durability === "uncertain") {
    console.error(
      "memorax-code: client Hook runtime activated with uncertain crash durability; retry `memorax-code start`.",
    );
  }
}

function isClientHookRuntimeGeneration(
  value: unknown,
): value is ClientHookRuntimeGeneration {
  return isRecord(value)
    && value.version === 1
    && value.runtimeAbi === CLIENT_HOOK_RUNTIME_ABI
    && typeof value.generationId === "string"
    && value.generationId !== "."
    && value.generationId !== ".."
    && /^[a-zA-Z0-9._-]{1,160}$/.test(value.generationId)
    && typeof value.packageVersion === "string"
    && value.packageVersion.trim().length > 0
    && typeof value.contentDigest === "string"
    && /^[a-f0-9]{64}$/.test(value.contentDigest)
    && typeof value.createdAt === "string"
    && Number.isFinite(Date.parse(value.createdAt));
}

type CodexPluginCommandReport = Awaited<ReturnType<typeof runCodexPluginCommand>>;

async function runCodexPluginCommand(argv: string[], memoraxCodeHome: string | undefined) {
  const subcommand = argv[3] ?? "install";
  if (subcommand === "activate") {
    const { activateCodexPlugin } = await import("../clients/codex/plugin-install.js");
    return await activateCodexPlugin({
      codexHome: argValue(argv, "--codex-home"),
      memoraxCodeHome,
      marketplacePath: argValue(argv, "--marketplace-path"),
      pluginSourcePath: argValue(argv, "--plugin-source-path"),
      codexCommand: argValue(argv, "--codex-command"),
      workspace: argValue(argv, "--workspace"),
      yes: hasFlag(argv, "--yes"),
    });
  }
  if (subcommand === "registration") {
    const { inspectCodexPluginRegistration } = await import("../clients/codex/plugin-install.js");
    return await inspectCodexPluginRegistration({
      codexHome: argValue(argv, "--codex-home"),
      codexCommand: argValue(argv, "--codex-command"),
      workspace: argValue(argv, "--workspace"),
    });
  }
  if (subcommand === "hooks") {
    const { inspectCodexPluginHooks } = await import("../clients/codex/plugin-hooks.js");
    return await inspectCodexPluginHooks({
      codexHome: argValue(argv, "--codex-home"),
      codexCommand: argValue(argv, "--codex-command"),
      workspace: argValue(argv, "--workspace"),
    });
  }
  if (subcommand === "trust-hooks") {
    const { trustCodexPluginHooks } = await import("../clients/codex/plugin-hooks.js");
    return await trustCodexPluginHooks({
      codexHome: argValue(argv, "--codex-home"),
      codexCommand: argValue(argv, "--codex-command"),
      workspace: argValue(argv, "--workspace"),
      yes: hasFlag(argv, "--yes"),
      check: hasFlag(argv, "--check"),
      previousHooks: codexHooksFromEnv("MEMORAX_CODE_CODEX_PREVIOUS_HOOKS_JSON"),
      selectedHooks: codexHooksFromEnv("MEMORAX_CODE_CODEX_HOOK_TRUST_SELECTION_JSON"),
    });
  }
  if (subcommand !== "install") throw new Error(`memorax-code codex-plugin: unknown command '${subcommand}'. Run 'memorax-code --help' for usage.`);
  const { installCodexPlugin } = await import("../clients/codex/plugin-install.js");
  return await installCodexPlugin({
    codexHome: argValue(argv, "--codex-home"),
    memoraxCodeHome,
    marketplacePath: argValue(argv, "--marketplace-path"),
    pluginSourcePath: argValue(argv, "--plugin-source-path"),
    codexCommand: argValue(argv, "--codex-command"),
  });
}

function printCodexPluginInstallResult(report: CodexPluginCommandReport): void {
  console.log(`${report.action}: ${report.ok ? "ok" : "needs attention"}`);
  if (report.action === "codex-plugin-hooks") {
    console.log(`codex home: ${report.codexHome}`);
    console.log(`hooks: ${report.hooks.length}`);
    console.log("backend: not started");
    return;
  }
  if (report.action === "codex-plugin-trust-hooks") {
    console.log(`codex home: ${report.codexHome}`);
    console.log(`hooks reviewed: ${report.hooks.length}`);
    console.log(`trusted hooks: ${report.trustedHooks}`);
    if (report.requiresFullReview) console.log("incremental trust: blocked by plugin marketplace identity change");
    console.log(`config: ${report.configPath}`);
    console.log("backend: not started");
    return;
  }
  if (report.action === "codex-plugin-registration") {
    console.log(`codex home: ${report.codexHome}`);
    console.log(`registered: ${report.registered ? "yes" : "no"}`);
    console.log(`enabled: ${report.enabled ? "yes" : "no"}`);
    if (report.version) console.log(`version: ${report.version}`);
    console.log("backend: not started");
    return;
  }
  const install = report.action === "codex-plugin-activate" ? report.install : report;
  console.log(`codex home: ${install.codexHome}`);
  console.log(`plugin source: ${install.pluginSourcePath}`);
  console.log(`personal marketplace: ${install.marketplacePath}`);
  if (report.action === "codex-plugin-activate") {
    console.log(`trusted hooks: ${report.trustedHooks}`);
    console.log(`config: ${report.configPath}`);
  }
  console.log("backend: not started");
}

function codexHooksFromEnv(name: string): CodexHook[] | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${name} must contain a JSON array`);
  }
  if (!Array.isArray(parsed)) throw new Error(`${name} must contain a JSON array`);
  return parsed.map((value, index) => {
    if (!isRecord(value) || typeof value.key !== "string" || typeof value.currentHash !== "string") {
      throw new Error(`${name}[${index}] must contain string key and currentHash fields`);
    }
    return {
      key: value.key,
      currentHash: value.currentHash,
      ...(typeof value.pluginId === "string" ? { pluginId: value.pluginId } : {}),
      ...(typeof value.handlerType === "string" ? { handlerType: value.handlerType } : {}),
      ...(typeof value.eventName === "string" ? { eventName: value.eventName } : {}),
      ...(typeof value.command === "string" ? { command: value.command } : {}),
      ...(typeof value.statusMessage === "string" ? { statusMessage: value.statusMessage } : {}),
      ...(typeof value.trustStatus === "string" ? { trustStatus: value.trustStatus } : {}),
    };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function printMemoraxCodeStatus(report: MemoraxCodeStatusReport): void {
  const backend = report.backend;
  const degraded = report.degraded === true;
  backendLog(`MemoraX Code Backend status: ${report.ok ? blueBold(degraded ? "Enabled (degraded)" : "Enabled") : redBold("Unavailable")}`);
  backendLog(report.ok
    ? green("MemoraX Code is ready for new client sessions.")
    : red("MemoraX Code is not ready for new client sessions."));
  backendLog(`Backend status: ${backend.ok ? blueBold("Enabled") : redBold("Unavailable")} ${backend.url}${backend.status ? ` status=${backend.status}` : ""}${backendIdentityDetail(backend.identity)}${backend.error ? ` error=${backend.error}` : ""}`);
  if (backend.service) backendLog(`Backend service: ${backend.service}`);
  if (typeof backend.authRequired === "boolean") backendLog(`Client auth: ${backend.authRequired ? "required" : "not required"}`);
  printAdapterReports(report, true);
  if (report.jev) {
    const detail = {
      disabled: "disabled",
      missing_key: "enabled; API key missing",
      configured: "configured (API key not validated)",
      invalid_config: "invalid configuration; Jev calls disabled",
    }[report.jev.state];
    backendLog(`Jev configuration: ${detail}`);
  }
  if (!suppressBackendGuidance()) {
    for (const line of statusGuidance(report)) backendLog(line);
  }
}


// Historical failures are a local CLI projection, never a readiness condition.
// Keep the collector and its exit status independent of diagnostic availability.
function printStatusWithDiagnostics(report: MemoraxCodeStatusReport, options: BackendServiceOptions, argv: string[]): void {
  const diagnostics = readDiagnosticHistory(backendServiceHome(options), { limit: 3 });
  if (hasFlag(argv, "--json")) console.log(JSON.stringify({ ...report, diagnostics }, null, 2));
  else {
    printMemoraxCodeStatus(report);
    backendLog("Recent failures (retained history; not current service health):");
    for (const record of diagnostics.records) {
      backendLog(`  ${record.timestamp} | ${record.client ?? record.source} | ${record.operation}/${record.stage} | ${record.errorCode} | ${record.id}`);
    }
    if (diagnostics.ok && diagnostics.records.length === 0 && !diagnostics.skipped) backendLog("  None retained.");
    if (diagnostics.errorCode) backendLog(`  ${diagnostics.errorCode}${diagnostics.systemCode ? ` (${diagnostics.systemCode})` : ""}: ${diagnosticReadGuidance(diagnostics.errorCode)}`);
    if (diagnostics.skipped) backendLog(`  Skipped ${diagnostics.skipped} unreadable or invalid diagnostic record(s).`);
    if (diagnostics.records.length) backendLog("Details: memorax-code logs --id ID (use the same --home or MEMORAX_CODE_HOME).");
  }
}

function runDiagnosticLogs(argv: string[]): void {
  let query: { limit?: number; id?: string };
  let home: string;
  try {
    query = parseDiagnosticQuery(argv);
    home = backendServiceHome(parseServiceOptions(argv));
  }
  catch {
    const failure = { ok: false, action: "diagnostics", errorCode: "DIAGNOSTIC_ARGUMENT_INVALID", error: "Use logs --diagnostics [--limit 1..1000] [--id ID] [--json] [--home DIR]." };
    if (hasFlag(argv, "--json")) console.log(JSON.stringify(failure, null, 2));
    else console.error(`${failure.errorCode}: ${failure.error}`);
    process.exitCode = 2;
    return;
  }
  const result = readDiagnosticHistory(home, query);
  if (hasFlag(argv, "--json")) console.log(JSON.stringify({ action: "diagnostics", ...result }, null, 2));
  else printDiagnosticHistory(result);
  // Large history output can still be buffered in a pipe after console.log.
  // Let Node drain it before exiting so successful exports remain complete.
  process.exitCode = result.ok ? 0 : 1;
}

function parseDiagnosticQuery(argv: string[]): { limit?: number; id?: string } {
  const query: { limit?: number; id?: string } = {};
  const seen = new Set<string>();
  for (let index = 3; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--diagnostics" || arg === "--json") continue;
    const equal = arg.indexOf("=");
    const name = equal < 0 ? arg : arg.slice(0, equal);
    if (name === "--home") {
      if (equal < 0) index += 1;
      continue;
    }
    if (!["--id", "--limit", "--host", "--port", "--clients", "--backend-url", "--backend-token"].includes(name) || seen.has(name)) throw new Error("Invalid diagnostic option");
    seen.add(name);
    const value = equal < 0 ? argv[++index] : arg.slice(equal + 1);
    if (!value?.trim() || value.startsWith("--")) throw new Error("Missing diagnostic option value");
    if (name === "--id") {
      if (!/^mc-\d{13}-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value)) throw new Error("Invalid diagnostic ID");
      query.id = value;
    }
    if (name === "--limit") {
      if (!/^(?:[1-9]\d{0,2}|1000)$/.test(value)) throw new Error("Invalid diagnostic limit");
      query.limit = Number(value);
    }
  }
  if (query.id && query.limit !== undefined) throw new Error("Diagnostic ID and limit cannot be combined");
  return query;
}

function printDiagnosticHistory(history: DiagnosticHistory): void {
  console.log("MemoraX Code diagnostic history (recorded failures and available recovery outcomes; not current service health).");
  if (history.errorCode) console.log(`${history.errorCode}${history.systemCode ? ` (${history.systemCode})` : ""}: ${diagnosticReadGuidance(history.errorCode)}`);
  if (history.skipped) console.log(`Skipped ${history.skipped} unreadable or invalid diagnostic record(s).`);
  if (history.ok && !history.records.length && !history.skipped) console.log("No retained failure records found. This does not confirm Hook execution or writeback success.");
  for (const record of history.records) {
    console.log(`\nDiagnostic ID: ${record.id}`);
    console.log(`Time: ${record.timestamp}\nVersion: ${record.version}\nPlatform: ${record.platform}\nRuntime: ${record.runtimeVersion}`);
    console.log(`Source: ${record.source}`);
    if (record.client) console.log(`Client: ${record.client}`);
    console.log(`Operation: ${record.operation}\nStage: ${record.stage}\nError code: ${record.errorCode}\nError: ${record.error}`);
    for (const key of ["systemCode", "httpStatus", "failureReason", "recordReason", "credentialReason", "configState", "commandExitCode", "commandSignal", "retryAfterMs", "processState", "cleanupErrorCode", "cleanupSystemCode", "recoveryErrorCode", "recoveryStage", "recoverySystemCode", "recoveryStatus", "installedVersion", "targetVersion", "causeDiagnosticId", "causeErrorCode", "causeStage", "recoveryDiagnosticId", "sessionHash", "turnHash"] as const) {
      if (record[key] !== undefined) console.log(`${key}: ${record[key]}`);
    }
    console.log(`Impact: ${record.impact}\nNext step: ${record.userAction}`);
  }
}

function diagnosticReadGuidance(code: string): string {
  switch (code) {
    case "DIAGNOSTIC_NOT_FOUND": return "No retained record has this ID. Check the ID and state home; retention may have removed it.";
    case "DIAGNOSTIC_DIRECTORY_INVALID": return "The diagnostic directory is not a normal directory. Inspect runtime/diagnostics and its parent; symbolic links are not followed.";
    case "DIAGNOSTIC_DIRECTORY_UNREADABLE": return "The diagnostic directory could not be read. Check the reported system code and directory access permissions.";
    case "DIAGNOSTIC_RECORD_UNREADABLE": return "A diagnostic file could not be read. Check the reported system code and file access permissions.";
    case "DIAGNOSTIC_DIRECTORY_CHANGED": return "The diagnostic directory changed during inspection. Retry the read after other local file operations finish.";
    case "DIAGNOSTIC_RECORD_DISAPPEARED": return "A record disappeared during inspection, possibly during retention cleanup. Retry the query.";
    case "DIAGNOSTIC_RECORD_CHANGED": return "A diagnostic file changed during inspection. Retry the query after other local file operations finish.";
    case "DIAGNOSTIC_RECORD_INVALID_FILE": return "A diagnostic entry is not a regular file. Symbolic links and special files are not read.";
    case "DIAGNOSTIC_RECORD_TOO_LARGE": return "A diagnostic exceeds the supported file-size limit. The record was not displayed.";
    case "DIAGNOSTIC_SCHEMA_UNSUPPORTED": return "A diagnostic uses an unsupported schema. Use a compatible MemoraX Code version to inspect it.";
    case "DIAGNOSTIC_RECORD_IDENTITY_MISMATCH": return "A diagnostic ID or timestamp does not match its filename. The record was not displayed.";
    case "DIAGNOSTIC_RECORD_INVALID_JSON": return "A diagnostic contains malformed JSON. Preserve the original file for local inspection.";
    case "DIAGNOSTIC_RECORD_INVALID": return "A diagnostic contains invalid fields. Preserve the original file for local inspection.";
    default: return "Diagnostic history could not be read. Check the query arguments and state directory. Current service health is reported separately.";
  }
}

function runtimeRecordErrorFields(error: unknown): { errorCode?: string } {
  return error instanceof BackendConnectionAuthorityError
    || error instanceof RuntimeRecordError
    || error instanceof BackendLifecycleLockError
    ? { errorCode: error.code }
    : {};
}

export async function runBackendTokenCommand(
  serviceOptions: BackendServiceOptions,
  argv: string[],
  recordWriteRuntime?: RuntimeRecordWriteRuntime,
): Promise<Record<string, unknown> & { ok: boolean; action: "token" }> {
  try {
    return await withBackendLifecycleLock(serviceOptions, () => {
      if (hasFlag(argv, "--rotate")) {
        const state = readBackendServiceState(serviceOptions);
        if (state && isProcessAlive(state.pid)) {
          return {
            ok: false,
            action: "token" as const,
            error: "stop the managed Backend before rotating its token, then run `memorax-code start`",
          };
        }
      }
      const record = hasFlag(argv, "--show")
        ? readBackendToken(serviceOptions)
        : writeBackendToken(
            serviceOptions,
            hasFlag(argv, "--rotate"),
            recordWriteRuntime,
          );
      if (!record) {
        return {
          ok: false,
          action: "token" as const,
          error: "backend token file does not exist",
        };
      }
      const warning = runtimeRecordDurabilityWarning("token", record.persistence);
      return {
        ok: true,
        action: "token" as const,
        ...(warning ? { degraded: true, warnings: [warning] } : {}),
        tokenPath: record.tokenPath,
        token: record.token,
        createdAt: record.createdAt,
        rotatedAt: record.rotatedAt,
        export: `export MEMORAX_CODE_BACKEND_TOKEN=${shellSingleQuote(record.token)}`,
      };
    });
  } catch (error) {
    return {
      ok: false,
      action: "token",
      error: error instanceof Error ? error.message : String(error),
      ...runtimeRecordErrorFields(error),
    };
  }
}

export function printLifecycleResult(report: LifecycleCliReport): void {
  const degraded = report.degraded === true || report.backend?.degraded === true;
  backendLog(`${lifecycleActionLabel(report.action)}: ${report.ok ? green(degraded ? "ok (degraded)" : "ok") : red("needs attention")}`);
  if (report.message) backendLog(report.message);
  if (report.backend) {
    const status = !report.backend.ok
      ? red("not ok")
      : report.backend.action === "stop"
        ? green(report.backend.skipped ? "kept running" : "stopped")
        : green(report.backend.degraded ? "ok (degraded)" : "ok");
    backendLog(`Backend: ${status}${report.backend.state?.url ? ` ${report.backend.state.url}` : ""}${report.backend.errorCode ? ` code=${report.backend.errorCode}` : ""}${report.backend.error ? ` error=${report.backend.error}` : ""}`);
    for (const warning of report.backend.warnings ?? []) {
      backendLog(`Warning: ${warning.message}${warning.errorCode ? ` code=${warning.errorCode}` : ""}`);
    }
  }
  printAdapterReports(report);
  if (report.codexPlugin) {
    const removed = report.codexPlugin.removedPaths.length;
    const marketplace = report.codexPlugin.marketplaceChanged ? " marketplace=updated" : " marketplace=unchanged";
    backendLog(`Codex plugin: ${codexPluginRemoveStatusLine(report.codexPlugin.pluginRemove)} paths=${removed}${marketplace}`);
  }
  if (report.npmPackageRemoval) backendLog(`npm package: ${npmPackageRemovalStatusLine(report.npmPackageRemoval)}`);
  if (report.diagnostic) {
    for (const line of lifecycleDiagnosticLines(report)) console.error(`${BACKEND_PREFIX} ${line}`);
  } else if (!suppressBackendGuidance()) {
    for (const line of lifecycleGuidance(report)) backendLog(line);
  }
  for (const detail of report.clientFailures ?? []) {
    for (const line of clientDeploymentDiagnosticLines(detail)) console.error(`${BACKEND_PREFIX} ${line}`);
  }
}

function printAdapterReports(
  report: MemoraxCodeLifecycleReport | MemoraxCodeStatusReport,
  status = false,
): void {
  for (const { client, report: adapter } of lifecycleAdapterReports(report)) {
    const detail = client.id === "dsh"
      ? dshAdapterStatusLine(adapter)
      : client.id === "claude" && status
        ? claudeAdapterStatusLine(adapter, report.codexAdapter)
        : adapterStatusLine(adapter);
    backendLog(`${client.name} adapter: ${detail}`);
  }
}

const BACKEND_PREFIX = "[MemoraX Code Backend]:";
const GREEN = "\x1b[32m";
const BLUE = "\x1b[34m";
const RED = "\x1b[31m";
const BOLD = "\x1b[1m";
const RESET = "\x1b[0m";

function backendLog(message: string): void {
  console.log(`${BACKEND_PREFIX} ${message}`);
}

function green(value: string): string {
  return `${GREEN}${value}${RESET}`;
}

function blueBold(value: string): string {
  return `${BLUE}${BOLD}${value}${RESET}`;
}

function red(value: string): string {
  return `${RED}${value}${RESET}`;
}

function redBold(value: string): string {
  return `${RED}${BOLD}${value}${RESET}`;
}

function suppressBackendGuidance(): boolean {
  return ["1", "true", "yes"].includes(String(process.env.MEMORAX_CODE_BACKEND_SUPPRESS_GUIDANCE ?? "").toLowerCase());
}

function lifecycleActionLabel(action: MemoraxCodeLifecycleReport["action"]): string {
  if (action === "start") return "Start";
  if (action === "stop") return "Stop";
  if (action === "restart") return "Restart";
  if (action === "uninstall") return "Uninstall";
  return action;
}

function lifecycleGuidance(report: MemoraxCodeLifecycleReport): string[] {
  const adapters = lifecycleAdapterReports(report);
  if (report.action === "start") {
    if (report.backend?.ok === false) {
      return [
        red("Backend did not start cleanly."),
        "Run `memorax-code logs` for details, then retry `memorax-code start`.",
      ];
    }
    if (adapters.length === 0) {
      return [
        green("Backend is running."),
        "Adapters were not changed for this command.",
      ];
    }
    const optionalDshUnavailable = isOptionalUnavailableDshAdapter(report.dshAdapter);
    if (adapters.every(({ client, report: adapter }) => (
      isAdapterReady(adapter) || (client.id === "dsh" && optionalDshUnavailable)
    ))) {
      return [
        green(optionalDshUnavailable && adapters.length === 1
          ? "Backend is running; the optional DSH integration is unavailable."
          : "Backend is running and available client integrations are enabled."),
        ...(optionalDshUnavailable
          ? [`DSH integration is unavailable: ${report.dshAdapter?.reason ?? "not available"}.`]
          : []),
        ...(report.codexAdapter || report.claudeAdapter || report.opencodeAdapter
          ? [
              green("Existing sessions with the stable plugin shell select the active runtime on their next user prompt."),
              ...conditionalClientRefreshGuidance(report, "only if its plugin shell changed or MemoraX Code is not active on the next prompt"),
            ]
          : adapters.some(({ client }) => client.id !== "dsh")
            ? conditionalClientRefreshGuidance(report, "if MemoraX Code is not active on the next prompt")
            : optionalDshUnavailable
              ? []
              : [green("New DSH sessions can use MemoraX Code through the active Profile integration.")]),
        ...activationGuidance(report),
      ];
    }
    return [
      red("Backend may be running, but one or more adapters are not enabled."),
      "Run `memorax-code status` for details. Restart or refresh the client after fixing the adapter.",
    ];
  }
  if (report.action === "stop") {
    const backendKeptRunning = report.backend?.skipped === true
      && report.backend.reason === "active_clients_remaining";
    return report.ok
      ? [
        green(backendKeptRunning
          ? "Backend remains running for the other active client integrations."
          : "Backend is stopped."),
        ...adapters.map(({ client }) => green(client.id === "dsh"
          ? "DSH Profile integration is stopped."
          : `${client.name} ${client.id === "opencode" ? "plugin" : "Hook"} integration is stopped; provider config was not changed.`)),
      ]
      : [
        red("Backend did not stop cleanly."),
        "Run `memorax-code status` and `memorax-code logs` for details.",
      ];
  }
  if (report.action === "restart") {
    return report.ok
      ? [
        green("Backend restarted."),
        green("Available client integrations were reconciled with the restarted Backend."),
        ...activationGuidance(report),
        ...conditionalClientRefreshGuidance(report, "only if MemoraX Code is not active on the next prompt"),
      ]
      : [
        red("Backend restart needs attention."),
        "Run `memorax-code status` and `memorax-code logs` for details.",
      ];
  }
  if (report.action === "uninstall") {
    if (!report.ok) {
      return [
        red("Uninstall needs attention."),
        "Run `memorax-code status` and `memorax-code logs` before retrying.",
      ];
    }
    const clientName = lifecycleClientName(report);
    const npmPackageRemoved = report.npmPackageRemoval?.ok === true
      && report.npmPackageRemoval.skipped !== true;
    const removalNoun = report.dshAdapter
      ? `client integration${selectedLifecycleClientNames(report).length === 1 ? "" : "s"}`
      : `adapter plugin${selectedLifecycleClientNames(report).length === 1 ? "" : "s"}`;
    return [
      ...(npmPackageRemoved
        ? [green("MemoraX Code has been uninstalled from this npm installation.")]
        : clientName
          ? [green(`MemoraX Code has been uninstalled from ${clientName}.`)]
          : []),
      ...(clientName
        ? [green(`Restart or refresh ${clientName} so it drops the removed ${removalNoun}.`)]
        : []),
    ];
  }
  return [];
}

function statusGuidance(report: MemoraxCodeStatusReport): string[] {
  const adapters = lifecycleAdapterReports(report);
  if (report.ok) {
    const optionalDshUnavailable = isOptionalUnavailableDshAdapter(report.dshAdapter);
    if (report.dshAdapter && adapters.length === 1) {
      if (optionalDshUnavailable) {
        return [
          green("Backend is running; the optional DSH integration is unavailable."),
          `DSH integration is unavailable: ${report.dshAdapter.reason ?? "not available"}.`,
        ];
      }
      return [
        green("MemoraX Code is ready for new DSH sessions."),
        "Restart or refresh DSH only if its Profile integration changed or MemoraX Code is not active on the next prompt.",
      ];
    }
    return [
      green(adapters.length === 0 || report.codexAdapter || report.claudeAdapter || report.opencodeAdapter
        ? "MemoraX Code is ready; sessions with the stable plugin shell use the active Hook runtime on their next user prompt."
        : "MemoraX Code is ready for new client sessions."),
      ...activationGuidance(report),
      ...(optionalDshUnavailable
        ? [`DSH integration is unavailable: ${report.dshAdapter?.reason ?? "not available"}.`]
        : []),
      ...conditionalClientRefreshGuidance(report, "only if its plugin shell was installed, changed, or newly enabled, or MemoraX Code is not active on the next prompt"),
    ];
  }
  if (!report.backend.ok) {
    if (report.backend.identity && (
      !report.backend.identity.urlMatches
      || !report.backend.identity.instanceIdMatches
      || !report.backend.identity.sessionHomeMatches
    )) {
      return [
        red("Backend identity does not match the managed connection state."),
        "Run `memorax-code stop`, verify the configured Backend endpoint, then run `memorax-code start`.",
      ];
    }
    return [
      red("Backend is not reachable."),
      "Run `memorax-code start`, then `memorax-code status`.",
    ];
  }
  const unavailable = adapters.find(({ client, report: adapter }) => (
    !isAdapterReady(adapter)
      && !(client.id === "claude" && isOptionalUnconfiguredClaudeAdapter(adapter, report.codexAdapter))
      && !(client.id === "dsh" && isOptionalUnavailableDshAdapter(adapter))
  ));
  if (unavailable) {
    const { client } = unavailable;
    const guidance = client.id === "codex"
      ? "Run `memorax-code start`, restart or refresh Codex, then enable the MemoraX Code Codex Adapter plugin."
      : client.id === "dsh"
        ? "Run `memorax-code start`, then retry `memorax-code status`."
        : client.id === "trae"
          ? "Run `memorax-code start --clients trae`, then enable Global Hooks in Trae Settings if this is the first setup."
          : client.id === "antigravity" && unavailable.report.reason === "plugin_disabled_in_antigravity"
            ? "Enable the MemoraX Code plugin in Antigravity Plugins settings (or run `agy plugin enable memorax-code`), then retry `memorax-code status`."
            : `Run \`memorax-code start\`, then restart or refresh ${client.name}.`;
    return [
      red(`${client.name} adapter is not enabled.`),
      guidance,
    ];
  }
  return [
    red("MemoraX Code needs attention."),
    "Run `memorax-code status` and `memorax-code logs` for details.",
  ];
}

function activationGuidance(report: MemoraxCodeLifecycleReport | MemoraxCodeStatusReport): string[] {
  return [
    ...(report.traeAdapter && summarizeAdapterReport(report.traeAdapter).activationRequired
      ? ["Trae requires one manual step: open Trae Settings and enable Global Hooks, then start a new Trae session."]
      : []),
    ...(nativeSubagentActivationRequired(report.qoderAdapter)
      ? ["Restart Qoder and open a new task to load the managed Hooks, Skill, and background subagent."]
      : []),
    ...(nativeSubagentActivationRequired(report.antigravityAdapter)
      ? ["Open a new Antigravity conversation to load the managed Hooks, Skill, and Repo Memory subagent."]
      : []),
  ];
}

function nativeSubagentActivationRequired(adapter: AdapterReport | undefined): boolean {
  return adapter !== undefined && isAdapterReady(adapter)
    && (adapter.changed === true || summarizeAdapterReport(adapter).runtimeObserved !== true);
}

function conditionalClientRefreshGuidance(
  report: MemoraxCodeLifecycleReport | MemoraxCodeStatusReport,
  condition: string,
): string[] {
  const adapters = lifecycleAdapterReports(report);
  const withHint = adapters.filter(({ client, report: adapter }) =>
    (client.id === "qoder" || client.id === "antigravity") && nativeSubagentActivationRequired(adapter));
  if (withHint.length) {
    return withHint.length < adapters.length
      ? [`Restart or refresh another client ${condition}.`]
      : [];
  }
  return [`Restart or refresh a client ${condition}.`];
}

function backendIdentityDetail(identity: MemoraxCodeStatusReport["backend"]["identity"]): string {
  if (!identity || (identity.urlMatches && identity.instanceIdMatches && identity.sessionHomeMatches)) return "";
  const mismatches = [
    !identity.urlMatches ? "url" : undefined,
    !identity.instanceIdMatches ? "instance" : undefined,
    !identity.sessionHomeMatches ? "home" : undefined,
  ].filter(Boolean);
  return ` identity_mismatch=${mismatches.join(",")}`;
}

function codexPluginRemoveStatusLine(report: { ok: boolean; skipped?: boolean; reason?: string; stderr?: string; stdout?: string }): string {
  if (report.skipped) return `skipped ${report.reason ?? "not-applicable"}`;
  if (!report.ok) return `not ok${report.stderr || report.stdout ? ` error=${report.stderr || report.stdout}` : ""}`;
  return "removed";
}

function npmPackageRemovalStatusLine(report: NpmPackageRemovalReport): string {
  if (report.skipped) return `skipped ${report.reason ?? "not-applicable"}`;
  if (!report.ok) return `not ok${report.packageName ? ` ${report.packageName}` : ""}${report.error ? ` error=${report.error}` : ""}`;
  return `removed ${report.packageName ?? "package"}`;
}

function adapterStatusLine(report: AdapterReport): string {
  if (report.error) return `not ok error=${report.error}`;
  if (report.ok === false) return `not ok ${report.message ?? report.reason ?? "failed"}`;
  if (report.skipped) return `skipped ${report.reason ?? "not-ready"}${report.message ? ` ${report.message}` : ""}`;
  if (report.backendUrlMatches === false) {
    return `not ok endpoint_mismatch configured=${report.configuredBackendUrl ?? "missing"} expected=${report.expectedBackendUrl ?? "unknown"}`;
  }
  const { ready, integration, skillStatus, hookStatus } = summarizeAdapterReport(report);
  const skills = skillStatus ? ` skills=${skillStatus}` : "";
  const hooks = hookStatus ? ` hook-runtime=${hookStatus}` : "";
  const changed = report.changed === true ? " changed" : "";
  return `${ready ? "ok" : "not enabled"} integration=${integration ?? "hooks"}${skills}${hooks}${changed}`;
}

function selectedLifecycleClientNames(report: MemoraxCodeLifecycleReport): string[] {
  return lifecycleAdapterReports(report).map(({ client }) => client.name);
}

function lifecycleClientName(report: MemoraxCodeLifecycleReport): string | undefined {
  const names = selectedLifecycleClientNames(report);
  if (names.length < 2) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
}

function claudeAdapterStatusLine(report: AdapterReport, codexAdapter?: AdapterReport): string {
  if (isOptionalUnconfiguredClaudeAdapter(report, codexAdapter)) {
    return `skipped ${report.reason ?? "not-configured"}`;
  }
  return adapterStatusLine(report);
}

function dshAdapterStatusLine(report: AdapterReport): string {
  if (isOptionalUnavailableDshAdapter(report)) {
    return `unavailable ${report.reason ?? "not-detected"}`;
  }
  const version = report.version ?? report.dshVersion;
  return `${adapterStatusLine(report)}${version ? ` version=${version}` : ""}`;
}

function parseServiceOptions(argv: string[]): BackendServiceOptions {
  return {
    home: homeArgValue(argv),
    host: argValue(argv, "--host"),
    port: argValue(argv, "--port") ? Number(argValue(argv, "--port")) : undefined,
    authToken: argValue(argv, "--backend-token"),
  };
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
