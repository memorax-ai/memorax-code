import { deploymentFailure } from "../../../memorax-code-adapter-common/src/deployment-failure.mjs";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BackendConnectionAuthorityError, normalizedManagedBackendUrl, readBackendConnectionAuthority, resolveBackendConnection,
} from "../../../memorax-code-adapter-common/src/backend-connection.mjs";
import { RuntimeRecordError } from "../../../memorax-code-adapter-common/src/runtime-record.mjs";
import {
  PACKAGE_TRANSITION_ID_ENV,
  PACKAGE_STOP_REVISION_ENV,
  packageRecoveryTransitionId,
  assertPackageRecoveryRevision,
  writePackageRecoveryPermit,
  assertPackageRecoveryPermit,
  clearPackageRecoveryPermit,
} from "../../../memorax-code-adapter-common/src/package-recovery.mjs";
import { withSetupCompletionLock } from "../../../memorax-code-adapter-common/src/setup-completion.mjs";
import { runBackendStatus } from "./backend/status.js";
import { backendServiceFailureFields, backendServicePreflightFailureFields } from "./backend/result.js";
import {
  readBackendServiceState,
  preflightBackendServiceStart,
  startBackendService,
  stopBackendService,
} from "./backend/service.js";
import type { BackendServiceOptions } from "./contracts.js";
import {
  backendServiceHome,
  BackendLifecycleLockError,
  withBackendLifecycleLock,
} from "./lock.js";
import { seedMissingMemoraxCodeConfig } from "../provider/memorax/config.js";
import { jevConfigStatus, type JevConfigStatus } from "../provider/jev/config.js";
import { runProcessWithWindowsNpm } from "../shared/windows-cli-invocation.js";
import { ADAPTER_PARTICIPANTS } from "./adapter-participants.js";
import { argValue, hasFlag, hasOption } from "./cli-args.js";
import { loadManagedClientsConfig, resolveManagedClients, type ManagedClients } from "./client-selection.js";
import { clearActiveManagedClients, readActiveManagedClients, writeActiveManagedClients } from "./active-clients.js";
import {
  LIFECYCLE_CLIENTS, isAdapterReady, isOptionalUnavailableDshAdapter, summarizeStatus,
  type ClientAdapterReports, type LifecycleClientId, type MemoraxCodeStatusSummary,
} from "./client-reports.js";
export { isAdapterReady, isOptionalUnavailableDshAdapter, isOptionalUnconfiguredClaudeAdapter } from "./client-reports.js";
import { resolveCodeBuddyClientSelection } from "../clients/codebuddy/lifecycle.js";
import {
  collectDshAdapterLifecycleStatus,
  withDshAdapterLifecycleLock,
  type DshAdapterLifecycleParticipant,
} from "../clients/dsh/lifecycle.js";
import type { AdapterLifecycleContext, AdapterReport } from "./participant.js";
export type {
  AdapterPluginLifecycleReport,
  AdapterReport,
} from "./participant.js";

export type MemoraxCodeStatusReport = ClientAdapterReports & {
  ok: boolean;
  action: "status";
  degraded?: true;
  backend: Awaited<ReturnType<typeof runBackendStatus>>;
  jev?: JevConfigStatus;
  summary: MemoraxCodeStatusSummary;
};

type NonDshClient = keyof typeof ADAPTER_PARTICIPANTS;

type SeparatePluginReports = {
  [Id in Exclude<NonDshClient, "claude" | "opencode"> as `${Id}Plugin`]?:
    Awaited<ReturnType<(typeof ADAPTER_PARTICIPANTS)[Id]["remove"]>>;
};

export type MemoraxCodeLifecycleReport = ClientAdapterReports & SeparatePluginReports & {
  ok: boolean;
  action: "start" | "stop" | "restart" | "uninstall";
  skipped?: true;
  degraded?: true;
  reason?: string;
  message?: string;
  backend?: Awaited<ReturnType<typeof startBackendService | typeof stopBackendService>>;
  npmPackageRemoval?: NpmPackageRemovalReport;
  removesPlugin?: boolean;
  removesUserState?: false;
};

export type NpmPackageRemovalReport = {
  ok: boolean;
  action: "npm-package-remove";
  skipped?: boolean;
  reason?: string;
  packageRoot?: string;
  packageName?: string;
  stdout?: string;
  stderr?: string;
  error?: string;
};

type MemoraxCodeStopContext = Readonly<{
  memoraxCodeHome: string;
  activeClients: ManagedClients | undefined;
  clients: ManagedClients;
}>;

type MemoraxCodeUninstallContext = MemoraxCodeStopContext & Readonly<{
  configuredClients: ManagedClients;
}>;

type MemoraxCodeStopExecution = Readonly<{
  report: MemoraxCodeLifecycleReport;
  remainingClients: ManagedClients | undefined;
}>;

const PACKAGE_REPLACEMENT_ENV = "MEMORAX_CODE_PACKAGE_REPLACEMENT";
const DSH_OPTIONAL_ENV = "MEMORAX_CODE_DSH_ADAPTER_OPTIONAL";
const DSH_RECOVERY_ENV = "MEMORAX_CODE_DSH_ADAPTER_RECOVERY";
const DSH_RECOVERY_REVISION_ENV = "MEMORAX_CODE_DSH_ADAPTER_EXPECTED_REVISION";


export async function collectMemoraxCodeStatus(
  backendUrl: string,
  backendToken: string | undefined,
  serviceOptions: BackendServiceOptions,
  argv: string[],
): Promise<MemoraxCodeStatusReport> {
  const home = memoraxCodeHomeForService(serviceOptions);
  const active = readActiveManagedClients(home);
  const checksActiveClients = active !== undefined && !hasOption(argv, "--clients");
  const clients = checksActiveClients
    ? await resolveCodeBuddyClientSelection(active, home, argv)
    : await managedClientsFor(argv, serviceOptions);
  const buddyHomeOverride = argValue(argv, "--codebuddy-home") ?? argValue(argv, "--workbuddy-home");
  const managedClients = checksActiveClients && buddyHomeOverride === undefined
    ? clients
    : await managedClientsForStatusSummary(home, active);
  let serviceState;
  try {
    serviceState = readBackendServiceState(serviceOptions);
  } catch (error) {
    return statusReport(home, managedClients, {
      ok: false,
      url: backendUrl,
      error: error instanceof Error ? error.message : String(error),
      ...runtimeRecordErrorFields(error),
    });
  }
  const backend = await probeBackendService(backendUrl, backendToken, serviceOptions, serviceState);
  const adapters: ClientAdapterReports = {};
  const context = { argv, serviceOptions, backendUrl };
  for (const { id, reportKey } of LIFECYCLE_CLIENTS) {
    if (!clients[id]) continue;
    const report = id === "dsh"
      ? markOptionalDshAdapter(await collectDshAdapterLifecycleStatus(context), isOptionalDshSelection(argv))
      : await ADAPTER_PARTICIPANTS[id].status(context);
    if (report) adapters[reportKey] = report;
  }
  return statusReport(home, managedClients, backend, adapters);
}

function probeBackendService(
  backendUrl: string,
  backendToken: string | undefined,
  serviceOptions: BackendServiceOptions,
  serviceState: ReturnType<typeof readBackendServiceState>,
) {
  return runBackendStatus(
    backendUrl,
    backendToken,
    serviceOptions.timeoutMs ?? 5000,
    serviceState
      ? {
          url: serviceState.url,
          instanceId: serviceState.instanceId,
          sessionHome: memoraxCodeHomeForService(serviceOptions),
        }
      : undefined,
  );
}

export async function backendConnectionStatusFailure(error: unknown, serviceOptions: BackendServiceOptions): Promise<MemoraxCodeStatusReport> {
  const home = memoraxCodeHomeForService(serviceOptions);
  let state;
  try {
    state = readBackendServiceState(serviceOptions);
  } catch {
    // Keep the first failed preflight when service state is unreadable too.
  }
  const managedClients = await managedClientsForStatusSummary(home, readActiveManagedClients(home));
  return statusReport(home, managedClients, {
    ok: false,
    url: state?.url ?? "",
    error: error instanceof Error ? error.message : String(error),
    ...runtimeRecordErrorFields(error),
  });
}

async function managedClientsForStatusSummary(home: string, active: ManagedClients | undefined): Promise<ManagedClients | undefined> {
  // An unreadable legacy WorkBuddy installation cannot establish the restored
  // client set. Explicitly requested clients still have their own status.
  return active && resolveCodeBuddyClientSelection(active, home).catch(() => undefined);
}

function statusReport(
  home: string,
  managedClients: ManagedClients | undefined,
  backend: MemoraxCodeStatusReport["backend"],
  adapters: ClientAdapterReports = {},
): MemoraxCodeStatusReport {
  const summary = summarizeStatus(backend.ok, adapters, managedClients);
  return {
    ok: backend.ok && Object.values(summary.clients).every((client) => client.accepted),
    action: "status",
    jev: jevConfigStatus({ ...process.env, MEMORAX_CODE_HOME: home }),
    ...(summary.clients.dsh?.optionalUnavailable && { degraded: true }),
    backend,
    ...adapters,
    summary,
  };
}

export async function startMemoraxCodeService(
  serviceOptions: BackendServiceOptions,
  argv: string[],
  commitReadyState?: (report: MemoraxCodeLifecycleReport) => void | Promise<void>,
): Promise<MemoraxCodeLifecycleReport> {
  const recoveryClient = process.env.MEMORAX_CODE_HOOK_RECOVERY_CLIENT || undefined;
  delete process.env.MEMORAX_CODE_HOOK_RECOVERY_CLIENT;
  const recoveryDigest = process.env.MEMORAX_CODE_HOOK_RECOVERY_DIGEST;
  delete process.env.MEMORAX_CODE_HOOK_RECOVERY_DIGEST;
  return withMemoraxCodeLifecycleLock("start", serviceOptions, async () => {
    const report = await startMemoraxCodeServiceLocked(serviceOptions, argv, recoveryClient, recoveryDigest);
    if (report.ok && report.backend?.ok) await commitReadyState?.(report);
    return report;
  });
}

async function startMemoraxCodeServiceLocked(
  serviceOptions: BackendServiceOptions,
  argv: string[],
  recoveryClient?: string,
  recoveryDigest?: string,
): Promise<MemoraxCodeLifecycleReport> {
  const memoraxCodeHome = memoraxCodeHomeForService(serviceOptions);
  let endpoint: ReturnType<typeof preflightBackendServiceStart>;
  try {
    endpoint = preflightBackendServiceStart(serviceOptions);
  } catch (error) {
    return {
      ok: false,
      action: "start",
      backend: {
        ok: false,
        action: "start",
        error: error instanceof Error ? error.message : String(error),
        ...backendServicePreflightFailureFields(error),
      },
    };
  }
  const serviceStateFailure = backendServiceStatePreflight(serviceOptions, "start");
  if (serviceStateFailure) {
    return { ok: false, action: "start", backend: serviceStateFailure };
  }
  const packageReplacement = isPackageReplacement();
  const preserveClients = recoveryClient !== undefined || packageReplacement || hasFlag(argv, "--preserve-clients");
  // Active client intent must not bypass strict lifecycle config validation.
  if (preserveClients) loadManagedClientsConfig(memoraxCodeHome);
  const requestedClients = await managedClientsFor(argv, serviceOptions, {
    preferActive: preserveClients, persistedOnly: recoveryClient !== undefined,
  });
  const clients = isDshAdapterRecovery()
    ? { ...requestedClients, dsh: true }
    : requestedClients;
  const backendUrl = endpoint.url;
  const context = { argv, serviceOptions };
  if (recoveryClient !== undefined) {
    const client = LIFECYCLE_CLIENTS.find(({ id }) => id === recoveryClient)?.id;
    const status = client && client !== "dsh" && clients[client]
      ? await ADAPTER_PARTICIPANTS[client].status({ ...context, backendUrl }).catch(() => undefined)
      : undefined;
    if (status?.ok !== true || status.enabled !== true) return skippedHookRecovery("hook_recovery_not_authorized");
    if (client === "pi" && (!recoveryDigest || status.runtimeDigest !== recoveryDigest)) {
      return skippedHookRecovery("hook_recovery_not_authorized");
    }
    const authority = readBackendConnectionAuthority(memoraxCodeHome);
    if (authority.status === "invalid" || authority.status === "unsupported") return skippedHookRecovery("hook_recovery_not_authorized");
    const state = readBackendServiceState(serviceOptions);
    const requestedUrl = normalizedManagedBackendUrl(backendUrl);
    // The authority reader already canonicalizes its URL with normalizedManagedBackendUrl.
    if (!requestedUrl || (authority.status === "valid" && authority.authority.url !== requestedUrl)
      || (state && normalizedManagedBackendUrl(state.url) !== requestedUrl)) {
      return skippedHookRecovery("hook_recovery_endpoint_changed");
    }
    if (state?.instanceId) {
      let token = endpoint.authToken;
      if (authority.status === "valid") {
        try {
          const current = resolveBackendConnection({ memoraxCodeHome, env: {} });
          if (current.source !== "authority" || current.url !== requestedUrl) return skippedHookRecovery("hook_recovery_endpoint_changed");
          token = current.token;
        } catch (error) {
          if (error instanceof RuntimeRecordError || error instanceof BackendConnectionAuthorityError) {
            return skippedHookRecovery("hook_recovery_not_authorized");
          }
          throw error;
        }
      }
      if ((await probeBackendService(requestedUrl, token, serviceOptions, state)).ok) return skippedHookRecovery("backend_already_healthy");
    }
  }
  const previousClients = await activeClientsFor(memoraxCodeHome, argv);
  const optionalDsh = clients.dsh && isOptionalDshSelection(argv);
  if (clients.dsh || previousClients?.dsh || isDshAdapterRecovery()) {
    try {
      return await withDshAdapterLifecycleLock(context, (dshLifecycle) => (
        executeMemoraxCodeStart(
          serviceOptions,
          argv,
          backendUrl,
          memoraxCodeHome,
          clients,
          previousClients,
          dshLifecycle,
          optionalDsh,
        )
      ));
    } catch (error) {
      return dshLifecycleFailure("start", error);
    }
  }
  return executeMemoraxCodeStart(
    serviceOptions,
    argv,
    backendUrl,
    memoraxCodeHome,
    clients,
    previousClients,
  );
}

function skippedHookRecovery(reason: string): MemoraxCodeLifecycleReport {
  return { ok: true, action: "start", skipped: true, reason };
}

async function executeMemoraxCodeStart(
  serviceOptions: BackendServiceOptions,
  argv: string[],
  backendUrl: string,
  memoraxCodeHome: string,
  clients: ManagedClients,
  previousClients: ManagedClients | undefined,
  dshLifecycle?: DshAdapterLifecycleParticipant,
  optionalDsh = false,
): Promise<MemoraxCodeLifecycleReport> {
  const lifecycleContext = { argv, serviceOptions };
  const lifecycleBackendContext = { ...lifecycleContext, backendUrl };
  if (isDshAdapterRecovery() && dshLifecycle) {
    const status = await dshLifecycle.status(lifecycleBackendContext);
    const expectedRevision = nonEmptyString(process.env[DSH_RECOVERY_REVISION_ENV])
      ? process.env[DSH_RECOVERY_REVISION_ENV]
      : undefined;
    if (!expectedRevision
      || status.ok !== true
      || status.enabled !== true
      || status.revision !== expectedRevision) {
      return {
        ok: true,
        action: "start",
        reason: "dsh_recovery_not_authorized",
        dshAdapter: {
          ...status,
          skipped: true,
          reason: "dsh_recovery_not_authorized",
        },
      };
    }
  }
  const quiescedDsh = dshLifecycle && (clients.dsh || previousClients?.dsh)
    ? await dshLifecycle.quiesce?.(lifecycleContext)
    : undefined;
  if (quiescedDsh?.ok === false && !optionalDsh) {
    return {
      ok: false,
      action: "start",
      backend: preservedBackendResult(serviceOptions, "dsh_adapter_quiesce_failed", "start"),
      dshAdapter: quiescedDsh,
    };
  }
  const recoverPreparationFailure = (reason: string) => recoverStartPreparationFailure(
    serviceOptions,
    reason,
    dshLifecycle,
    lifecycleBackendContext,
    quiescedDsh,
    clients,
  );
  // A failed Backend ownership check must leave the active client generation
  // and its conservative cleanup marker untouched.
  const stopped = await stopBackendService(serviceOptions);
  if (!stopped.ok) {
    const restoredDsh = await reactivatePreviouslyEnabledDsh(
      dshLifecycle,
      lifecycleContext,
      quiescedDsh,
    );
    return {
      ok: false,
      action: "start",
      backend: { ...stopped, action: "start" },
      ...(restoredDsh || quiescedDsh
        ? { dshAdapter: restoredDsh ?? quiescedDsh }
        : {}),
    };
  }
  const deselected = await disableAdapters(lifecycleContext, id => Boolean(previousClients?.[id] && !clients[id]), dshLifecycle);
  if (Object.values(deselected).some(report => report.ok === false)) {
    return {
      ok: false,
      action: "start",
      ...deselected,
      ...await recoverPreparationFailure("adapter_disable_failed"),
    };
  }
  // The marker is a conservative cleanup scope, not a readiness signal. Persist
  // it before later steps can fail so an unqualified stop/uninstall still
  // restores every client integration that this start may touch.
  try {
    writeActiveManagedClients(memoraxCodeHome, clients);
    await seedMissingMemoraxCodeConfig(memoraxCodeHomeForService(serviceOptions));
  } catch (error) {
    return {
      ok: false,
      action: "start",
      reason: "lifecycle_state_prepare_failed",
      message: error instanceof Error ? error.message : String(error),
      ...await recoverPreparationFailure("lifecycle_state_prepare_failed"),
    };
  }
  const adapters: ClientAdapterReports = {};
  // DSH prepares inert Profiles under its lock and activates after Backend readiness.
  const prepared: NonDshClient[] = [];
  const newlyEnabled: NonDshClient[] = [];
  async function prepare(id: NonDshClient) {
    if (!clients[id]) return;
    const participant = ADAPTER_PARTICIPANTS[id];
    let wasDisabled = false;
    try {
      const before = await participant.status(lifecycleBackendContext);
      const previouslyEnabled = before.state?.enabled === true && before.state.installPending !== true;
      wasDisabled = before.ok !== false && before.enabled !== true
        && before.state?.unreadable !== true && !previouslyEnabled;
    } catch {
      // An unavailable status cannot authorize disabling the integration.
    }
    const report = await participant.prepareEnable(lifecycleBackendContext);
    if (report) {
      adapters[`${id}Adapter`] = report;
      prepared.push(id);
      if (wasDisabled && report.ok !== false && report.skipped !== true) newlyEnabled.push(id);
    }
    return report;
  }
  async function disablePrepared(order: NonDshClient[]) {
    for (const id of order) {
      adapters[`${id}Adapter`] = await ADAPTER_PARTICIPANTS[id].disable(lifecycleContext);
    }
  }
  async function failedEnable(id: LifecycleClientId): Promise<MemoraxCodeLifecycleReport> {
    await disablePrepared(newlyEnabled.reverse());
    const recovery = await recoverPreparationFailure(`${id}_adapter_enable_failed`);
    return {
      ok: false,
      action: "start",
      ...(id === "claude" ? { reason: recovery.backend.reason } : {}),
      ...adapters,
      ...recovery,
    };
  }
  // Codex has an independent early-exit contract. The middle group completes
  // preparation in catalog order before its first failure is reported.
  if ((await prepare("codex"))?.ok === false) return failedEnable("codex");
  for (const { id } of LIFECYCLE_CLIENTS) {
    if (id !== "codex" && id !== "dsh") await prepare(id);
  }
  const failed = prepared.find(id => adapters[`${id}Adapter`]?.ok === false);
  if (failed) return failedEnable(failed);
  const preparedDshAdapter = markOptionalDshAdapter(
    quiescedDsh?.ok === false
      ? quiescedDsh
      : clients.dsh && dshLifecycle
        ? await dshLifecycle.prepareEnable(lifecycleBackendContext)
        : undefined,
    optionalDsh,
  );
  if (preparedDshAdapter) adapters.dshAdapter = preparedDshAdapter;
  if (preparedDshAdapter?.ok === false && !optionalDsh) return failedEnable("dsh");

  const backend = await startBackendService(serviceOptions);
  if (!backend.ok) {
    await disablePrepared(prepared);
    return { ok: false, action: "start", backend, ...adapters };
  }
  const dshAdapter = markOptionalDshAdapter(preparedDshAdapter?.installed === true
    ? await dshLifecycle?.activate?.(lifecycleBackendContext)
    : preparedDshAdapter, optionalDsh);
  if (dshAdapter) adapters.dshAdapter = dshAdapter;
  else delete adapters.dshAdapter;
  const optionalDshUnavailable = isOptionalUnavailableDshAdapter(dshAdapter);
  return {
    ok: [adapters.codebuddyAdapter, adapters.workbuddyAdapter, adapters.cursorAdapter, adapters.qoderAdapter, adapters.antigravityAdapter, adapters.piAdapter]
      .every(report => !report || isAdapterReady(report))
      && (!dshAdapter || isAdapterReady(dshAdapter) || optionalDshUnavailable),
    action: "start",
    ...(optionalDshUnavailable ? { degraded: true } : {}),
    backend,
    ...adapters,
  };
}

async function disableAdapters(
  context: AdapterLifecycleContext,
  selected: (id: LifecycleClientId) => boolean,
  dshLifecycle?: DshAdapterLifecycleParticipant,
): Promise<ClientAdapterReports> {
  const reports: ClientAdapterReports = {};
  for (const { id, reportKey } of LIFECYCLE_CLIENTS) {
    if (!selected(id)) continue;
    const participant = id === "dsh" ? dshLifecycle : ADAPTER_PARTICIPANTS[id];
    if (participant) reports[reportKey] = await participant.disable(context);
  }
  return reports;
}

function expectedBackendUrl(serviceOptions: BackendServiceOptions): string {
  return preflightBackendServiceStart(serviceOptions).url;
}

export async function stopMemoraxCodeService(
  serviceOptions: BackendServiceOptions,
  argv: string[],
): Promise<MemoraxCodeLifecycleReport> {
  return withMemoraxCodeLifecycleLock("stop", serviceOptions, () =>
    stopMemoraxCodeServiceLocked(serviceOptions, argv));
}

async function stopMemoraxCodeServiceLocked(
  serviceOptions: BackendServiceOptions,
  argv: string[],
): Promise<MemoraxCodeLifecycleReport> {
  const context = await memoraxCodeStopContext(serviceOptions, argv);
  let execution: MemoraxCodeStopExecution;
  try {
    execution = context.clients.dsh
      ? await withDshAdapterLifecycleLock({ argv, serviceOptions }, (dshLifecycle) => (
          executeMemoraxCodeStop(serviceOptions, argv, context, dshLifecycle)
        ))
      : await executeMemoraxCodeStop(serviceOptions, argv, context);
  } catch (error) {
    return dshLifecycleFailure("stop", error);
  }
  if (execution.report.ok) commitActiveManagedClients(context.memoraxCodeHome, execution.remainingClients);
  return execution.report;
}

async function executeMemoraxCodeStop(
  serviceOptions: BackendServiceOptions,
  argv: string[],
  context: MemoraxCodeStopContext,
  dshLifecycle?: DshAdapterLifecycleParticipant,
): Promise<MemoraxCodeStopExecution> {
  const { activeClients, clients } = context;
  const serviceStateFailure = backendServiceStatePreflight(serviceOptions, "stop");
  if (serviceStateFailure) {
    return {
      report: {
        ok: false,
        action: "stop",
        backend: serviceStateFailure,
      },
      remainingClients: activeClients,
    };
  }
  const remaining = activeClients && hasOption(argv, "--clients")
    ? Object.fromEntries(LIFECYCLE_CLIENTS.map(({ id }) => [id, activeClients[id] && !clients[id]])) as ManagedClients
    : undefined;
  const hasRemainingClients = LIFECYCLE_CLIENTS.some(({ id }) => remaining?.[id] === true);
  const backendOnlyStop = LIFECYCLE_CLIENTS.every(({ id }) => !clients[id]);
  const packageReplacement = isPackageReplacement();
  const needsBackendStop = packageReplacement || backendOnlyStop || !hasRemainingClients;
  const quiescedDsh = clients.dsh && dshLifecycle
    ? await dshLifecycle.quiesce?.({ argv, serviceOptions })
    : undefined;
  if (packageReplacement ? quiescedDsh?.ok !== true : quiescedDsh?.ok === false) {
    return {
      report: {
        ok: false,
        action: "stop",
        backend: preservedBackendResult(serviceOptions, "dsh_adapter_quiesce_failed"),
        dshAdapter: quiescedDsh,
      },
      remainingClients: activeClients,
    };
  }
  // A true partial stop keeps the shared Backend for remaining clients. DSH
  // publishes its inert sentinel first; when shutdown is required, leave the
  // other adapters unchanged until it is accepted.
  const stoppedBackend = needsBackendStop
    ? await stopBackendService(serviceOptions)
    : undefined;
  if (stoppedBackend?.ok === false) {
    const restoredDsh = await reactivatePreviouslyEnabledDsh(
      dshLifecycle,
      { argv, serviceOptions },
      quiescedDsh,
    );
    return {
      report: {
        ok: false,
        action: "stop",
        backend: stoppedBackend,
        ...(restoredDsh || quiescedDsh
          ? { dshAdapter: restoredDsh ?? quiescedDsh }
          : {}),
      },
      remainingClients: activeClients,
    };
  }
  const adapters: ClientAdapterReports = packageReplacement
    ? { dshAdapter: quiescedDsh }
    : await disableAdapters({ argv, serviceOptions }, id => clients[id] === true, dshLifecycle);
  const adaptersOk = packageReplacement
    ? quiescedDsh?.ok === true
    : Object.values(adapters).every(report => report.ok !== false);
  const backend = stoppedBackend
    ?? (adaptersOk
      ? preservedBackendResult(serviceOptions, "active_clients_remaining")
      : preservedBackendResult(serviceOptions, "adapter_disable_failed"));
  const ok = backend.ok && adaptersOk;
  return {
    report: {
      ok,
      action: "stop",
      backend,
      ...adapters,
    },
    remainingClients: packageReplacement
      ? activeClients
      : remaining && hasRemainingClients ? remaining : undefined,
  };
}

export async function restartMemoraxCodeService(
  serviceOptions: BackendServiceOptions,
  argv: string[],
  commitReadyState?: (report: MemoraxCodeLifecycleReport) => void | Promise<void>,
): Promise<MemoraxCodeLifecycleReport> {
  return withMemoraxCodeLifecycleLock("restart", serviceOptions, async () => {
    const report = await restartMemoraxCodeServiceLocked(serviceOptions, argv);
    if (report.ok && report.backend?.ok) await commitReadyState?.(report);
    return report;
  });
}

async function restartMemoraxCodeServiceLocked(
  serviceOptions: BackendServiceOptions,
  argv: string[],
): Promise<MemoraxCodeLifecycleReport> {
  try {
    expectedBackendUrl(serviceOptions);
  } catch (error) {
    return {
      ok: false,
      action: "restart",
      backend: {
        ok: false,
        action: "restart",
        error: error instanceof Error ? error.message : String(error),
        ...backendServicePreflightFailureFields(error),
      },
    };
  }
  const started = await startMemoraxCodeServiceLocked(serviceOptions, argv);
  return { ...started, action: "restart" };
}

export async function uninstallMemoraxCodeService(
  serviceOptions: BackendServiceOptions,
  argv: string[],
): Promise<MemoraxCodeLifecycleReport> {
  const memoraxCodeHome = memoraxCodeHomeForService(serviceOptions);
  let report: MemoraxCodeLifecycleReport | undefined;
  let lifecycleEntered = false;
  try {
    return await withSetupCompletionLock(memoraxCodeHome, async (_completion, mutation) => {
      lifecycleEntered = true;
      report = await withMemoraxCodeLifecycleLock("uninstall", serviceOptions, () =>
        uninstallMemoraxCodeServiceLocked(serviceOptions, argv));
      if (isCompleteSuccessfulUninstall(report)) mutation.clear();
      return report;
    });
  } catch (error) {
    if (lifecycleEntered && !report) throw error;
    if (!report) {
      return {
        ok: false,
        action: "uninstall",
        reason: "setup_completion_lock_failed",
        message: error instanceof Error ? error.message : String(error),
        npmPackageRemoval: skippedNpmPackageRemoval("setup_completion_lock_failed"),
        removesPlugin: false,
        removesUserState: false,
      };
    }
    return {
      ...report,
      ok: false,
      reason: "setup_completion_clear_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

async function uninstallMemoraxCodeServiceLocked(
  serviceOptions: BackendServiceOptions,
  argv: string[],
): Promise<MemoraxCodeLifecycleReport> {
  const context = await memoraxCodeUninstallContext(serviceOptions, argv);
  if (context.clients.dsh) {
    try {
      return await withDshAdapterLifecycleLock({ argv, serviceOptions }, (dshLifecycle) => (
        executeMemoraxCodeUninstall(serviceOptions, argv, context, dshLifecycle)
      ));
    } catch (error) {
      return dshLifecycleFailure("uninstall", error);
    }
  }
  return executeMemoraxCodeUninstall(serviceOptions, argv, context);
}

async function executeMemoraxCodeUninstall(
  serviceOptions: BackendServiceOptions,
  argv: string[],
  context: MemoraxCodeUninstallContext,
  dshLifecycle?: DshAdapterLifecycleParticipant,
): Promise<MemoraxCodeLifecycleReport> {
  const { activeClients, configuredClients, clients, memoraxCodeHome } = context;
  const canRemoveSharedPackage = includesManagedClients(clients, configuredClients)
    && (!activeClients || includesManagedClients(clients, activeClients));
  const stopExecution = await executeMemoraxCodeStop(serviceOptions, argv, context, dshLifecycle);
  const stopped = stopExecution.report;
  if (!stopped.ok) {
    return {
      ...stopped,
      action: "uninstall",
      npmPackageRemoval: skippedNpmPackageRemoval("lifecycle_stop_failed"),
      removesPlugin: false,
      removesUserState: false,
    };
  }
  const removalContext = { argv, serviceOptions };
  const removals: Partial<MemoraxCodeLifecycleReport> = {};
  let pluginCleanupOk = true;
  let removesPlugin = false;
  for (const { id, reportKey } of LIFECYCLE_CLIENTS) {
    if (!clients[id]) continue;
    let result: { ok?: boolean; skipped?: boolean };
    if (id === "dsh") {
      if (!dshLifecycle) continue;
      result = removals.dshAdapter = await dshLifecycle.remove(removalContext);
    } else {
      const plugin = await ADAPTER_PARTICIPANTS[id].remove(removalContext);
      result = plugin;
      if (id === "claude" || id === "opencode") {
        const adapter = stopped[reportKey];
        if (adapter) removals[reportKey] = { ...adapter, pluginRemove: plugin };
      } else {
        Object.assign(removals, { [`${id}Plugin`]: plugin });
      }
    }
    if (result.ok === false) pluginCleanupOk = false;
    if (result.ok === true && (id !== "dsh" || result.skipped !== true)) removesPlugin = true;
  }
  const npmPackageRemoval = !pluginCleanupOk
    ? skippedNpmPackageRemoval("plugin_cleanup_failed")
    : canRemoveSharedPackage
      ? await removeNpmPackageIfInstalled(argv)
      : skippedNpmPackageRemoval("partial_client_uninstall");
  const ok = pluginCleanupOk && npmPackageRemoval.ok !== false;
  if (ok) commitActiveManagedClients(memoraxCodeHome, stopExecution.remainingClients);
  return {
    ...stopped,
    ok,
    action: "uninstall",
    ...removals,
    npmPackageRemoval,
    removesPlugin,
    removesUserState: false,
  };
}

function skippedNpmPackageRemoval(reason: string): NpmPackageRemovalReport {
  return { ok: true, action: "npm-package-remove", skipped: true, reason };
}

function isCompleteSuccessfulUninstall(report: MemoraxCodeLifecycleReport): boolean {
  return report.ok
    && report.npmPackageRemoval !== undefined
    && report.npmPackageRemoval.reason !== "partial_client_uninstall";
}

async function removeNpmPackageIfInstalled(argv: string[]): Promise<NpmPackageRemovalReport> {
  if (hasFlag(argv, "--no-npm-uninstall")) {
    return { ok: true, action: "npm-package-remove", skipped: true, reason: "disabled_by_flag" };
  }
  const packageRoot = await currentNpmPackageRoot();
  if (!packageRoot) return { ok: true, action: "npm-package-remove", skipped: true, reason: "not_running_from_npm_package" };
  const packageJson = await readPackageJson(packageRoot);
  const packageName = typeof packageJson.name === "string" && packageJson.name.trim() ? packageJson.name : "@memorax/memorax-code";
  const npmExecPath = nonEmptyString(process.env.MEMORAX_CODE_NPM_EXEC_PATH)
    ? process.env.MEMORAX_CODE_NPM_EXEC_PATH
    : process.env.npm_execpath;
  const npmCommandOverride = nonEmptyString(process.env.MEMORAX_CODE_NPM_COMMAND) ? process.env.MEMORAX_CODE_NPM_COMMAND : undefined;
  const directNpmEntrypoint = (
    npmExecPath
    && existsSync(npmExecPath)
    && (npmCommandOverride || process.platform !== "win32")
  ) ? npmExecPath : undefined;
  const npmCommand = npmCommandOverride ?? (directNpmEntrypoint ? process.execPath : "npm");
  const npmArgs = directNpmEntrypoint
    ? [directNpmEntrypoint, "uninstall", "-g", packageName]
    : ["uninstall", "-g", packageName];
  const result = await runProcessWithWindowsNpm(
    npmCommand,
    npmArgs,
    { cwd: homedir(), env: process.env },
  );
  return {
    ok: result.ok,
    action: "npm-package-remove",
    packageRoot,
    packageName,
    stdout: result.stdout,
    stderr: result.stderr,
    ...(result.ok ? {} : { error: result.stderr || result.stdout || "npm uninstall failed" }),
  };
}

async function currentNpmPackageRoot(): Promise<string | undefined> {
  const override = nonEmptyString(process.env.MEMORAX_CODE_NPM_PACKAGE_ROOT) ? resolve(process.env.MEMORAX_CODE_NPM_PACKAGE_ROOT) : undefined;
  if (override && await isMemoraxCodeNpmPackageRoot(override)) return override;
  let current = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    if (await isMemoraxCodeNpmPackageRoot(current)) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

async function isMemoraxCodeNpmPackageRoot(dir: string): Promise<boolean> {
  try {
    const packageJson = await readPackageJson(dir);
    const packageName = typeof packageJson.name === "string" ? packageJson.name : "";
    return packageName.includes("memorax-code") && existsSync(join(dir, "bin", "memorax-code.mjs"));
  } catch {
    return false;
  }
}

async function readPackageJson(dir: string): Promise<Record<string, unknown>> {
  const parsed = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

async function activeClientsFor(memoraxCodeHome: string, argv: string[]): Promise<ManagedClients | undefined> {
  const active = readActiveManagedClients(memoraxCodeHome);
  return active ? resolveCodeBuddyClientSelection(active, memoraxCodeHome, argv) : undefined;
}

async function managedClientsFor(
  argv: string[],
  serviceOptions: BackendServiceOptions,
  options: { preferActive?: boolean; persistedOnly?: boolean } = {},
): Promise<ManagedClients> {
  const memoraxCodeHome = memoraxCodeHomeForService(serviceOptions);
  const selectionArgs = options.persistedOnly ? [] : argv;
  if (hasOption(selectionArgs, "--clients")) return resolveManagedClients(selectionArgs);
  if (options.preferActive) {
    const active = await activeClientsFor(memoraxCodeHome, argv);
    if (active) return active;
  }
  return resolveCodeBuddyClientSelection(resolveManagedClients(selectionArgs, loadManagedClientsConfig(memoraxCodeHome)), memoraxCodeHome, argv);
}

async function configuredClientsForPackageRemoval(
  serviceOptions: BackendServiceOptions,
  argv: string[],
): Promise<ManagedClients> {
  const memoraxCodeHome = memoraxCodeHomeForService(serviceOptions);
  const config = loadManagedClientsConfig(memoraxCodeHome);
  const configured = await resolveCodeBuddyClientSelection(resolveManagedClients([], config), memoraxCodeHome, argv);
  const legacyDshSelection = config.clients !== undefined
    && config.clients.dsh === undefined;
  const ownsDshIntegration = existsSync(join(
    memoraxCodeHome,
    "adapters",
    "dsh",
    "state.json",
  ));
  return legacyDshSelection && !ownsDshIntegration
    ? { ...configured, dsh: false }
    : configured;
}

async function memoraxCodeStopContext(
  serviceOptions: BackendServiceOptions,
  argv: string[],
): Promise<MemoraxCodeStopContext> {
  const memoraxCodeHome = memoraxCodeHomeForService(serviceOptions);
  return {
    memoraxCodeHome,
    activeClients: await activeClientsFor(memoraxCodeHome, argv),
    clients: isPackageReplacement()
      ? { codex: false, claude: false, dsh: true, opencode: false }
      : await managedClientsFor(argv, serviceOptions, { preferActive: true }),
  };
}

async function memoraxCodeUninstallContext(
  serviceOptions: BackendServiceOptions,
  argv: string[],
): Promise<MemoraxCodeUninstallContext> {
  const memoraxCodeHome = memoraxCodeHomeForService(serviceOptions);
  const activeClients = await activeClientsFor(memoraxCodeHome, argv);
  const configuredClients = await configuredClientsForPackageRemoval(serviceOptions, argv);
  const clients = hasOption(argv, "--clients")
    ? resolveManagedClients(argv)
    : Object.fromEntries(LIFECYCLE_CLIENTS.map(({ id }) => [
        id,
        Boolean(activeClients?.[id] || configuredClients[id]),
      ])) as ManagedClients;
  return { memoraxCodeHome, activeClients, configuredClients, clients };
}

function commitActiveManagedClients(memoraxCodeHome: string, clients: ManagedClients | undefined): void {
  if (clients) writeActiveManagedClients(memoraxCodeHome, clients);
  else clearActiveManagedClients(memoraxCodeHome);
}

function isOptionalDshSelection(argv: string[]): boolean {
  return !isDshAdapterRecovery()
    && (!hasOption(argv, "--clients") || truthyEnv(process.env[DSH_OPTIONAL_ENV]));
}

function includesManagedClients(selection: ManagedClients, required: ManagedClients): boolean {
  return LIFECYCLE_CLIENTS.every(({ id }) => !required[id] || selection[id] === true);
}

function isPackageReplacement(): boolean {
  return truthyEnv(process.env[PACKAGE_REPLACEMENT_ENV]);
}

function isDshAdapterRecovery(): boolean {
  return truthyEnv(process.env[DSH_RECOVERY_ENV]);
}

function truthyEnv(value: unknown): boolean {
  return ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

function preservedBackendResult(
  serviceOptions: BackendServiceOptions,
  reason: string,
  action = "stop",
): Awaited<ReturnType<typeof stopBackendService>> {
  const state = readBackendServiceState(serviceOptions);
  return {
    ok: true,
    action,
    skipped: true,
    reason,
    ...(state ? { state, alreadyRunning: true } : { alreadyRunning: false }),
  };
}

async function recoverBackendAfterStartPreparationFailure(
  serviceOptions: BackendServiceOptions,
  reason: string,
): Promise<Awaited<ReturnType<typeof startBackendService>>> {
  try {
    const recovery = await startBackendService(serviceOptions);
    return {
      ...recovery,
      action: "start",
      reason: recovery.ok
        ? `${reason}_backend_recovered`
        : `${reason}_backend_recovery_failed`,
    };
  } catch (error) {
    return {
      ok: false,
      action: "start",
      reason: `${reason}_backend_recovery_failed`,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function recoverStartPreparationFailure(
  serviceOptions: BackendServiceOptions,
  reason: string,
  dshLifecycle: DshAdapterLifecycleParticipant | undefined,
  context: Readonly<{ argv: string[]; serviceOptions: BackendServiceOptions; backendUrl: string }>,
  quiescedDsh: AdapterReport | undefined,
  requestedClients: ManagedClients,
): Promise<{
  backend: Awaited<ReturnType<typeof startBackendService>>;
  dshAdapter?: AdapterReport;
}> {
  const backend = await recoverBackendAfterStartPreparationFailure(serviceOptions, reason);
  if (backend.ok && quiescedDsh?.previouslyEnabled === true) {
    // Recovery can re-enable a deselected DSH after the marker was replaced.
    // Retain it and newly prepared clients in cleanup scope before activation.
    try {
      const memoraxCodeHome = memoraxCodeHomeForService(serviceOptions);
      const activeClients = readActiveManagedClients(memoraxCodeHome);
      if (!activeClients?.dsh) {
        writeActiveManagedClients(memoraxCodeHome, {
          ...(activeClients ?? requestedClients),
          dsh: true,
        });
      }
    } catch (error) {
      return {
        backend,
        dshAdapter: {
          ok: false,
          action: "dsh-plugin-activate",
          integration: "plugin",
          runtime: "dsh",
          reason: "dsh_recovery_cleanup_scope_failed",
          error: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
  const dshAdapter = backend.ok
    ? await restorePreviouslyEnabledDsh(dshLifecycle, context, quiescedDsh)
    : undefined;
  return { backend, ...(dshAdapter ? { dshAdapter } : {}) };
}

async function restorePreviouslyEnabledDsh(
  dshLifecycle: DshAdapterLifecycleParticipant | undefined,
  context: Readonly<{ argv: string[]; serviceOptions: BackendServiceOptions; backendUrl: string }>,
  quiescedDsh: AdapterReport | undefined,
): Promise<AdapterReport | undefined> {
  const activated = await reactivatePreviouslyEnabledDsh(
    dshLifecycle,
    context,
    quiescedDsh,
  );
  if (activated?.ok !== false
    && activated?.enabled === true
    && sameDshProfileSet(activated.profiles, quiescedDsh?.profiles)) return activated;
  if (!dshLifecycle || quiescedDsh?.previouslyEnabled !== true) return undefined;
  const prepared = await dshLifecycle.prepareEnable(context);
  if (prepared.ok === false || prepared.installed !== true) return prepared;
  return await dshLifecycle.activate?.(context) ?? prepared;
}

function sameDshProfileSet(actual: unknown[] | undefined, expected: unknown[] | undefined): boolean {
  if (!actual?.every(nonEmptyString) || !expected?.every(nonEmptyString)) return false;
  const actualNames = new Set(actual);
  const expectedNames = new Set(expected);
  return actualNames.size === actual.length
    && expectedNames.size === expected.length
    && actualNames.size === expectedNames.size
    && [...actualNames].every((name) => expectedNames.has(name));
}

async function reactivatePreviouslyEnabledDsh(
  dshLifecycle: DshAdapterLifecycleParticipant | undefined,
  context: Readonly<{ argv: string[]; serviceOptions: BackendServiceOptions }>,
  quiescedDsh: AdapterReport | undefined,
): Promise<AdapterReport | undefined> {
  if (!dshLifecycle || quiescedDsh?.previouslyEnabled !== true) return undefined;
  return await dshLifecycle.activate?.(context);
}

function backendServiceStatePreflight(
  serviceOptions: BackendServiceOptions,
  action: string,
): NonNullable<MemoraxCodeLifecycleReport["backend"]> | undefined {
  try {
    readBackendServiceState(serviceOptions);
    return undefined;
  } catch (error) {
    return {
      ok: false,
      action,
      error: error instanceof Error ? error.message : String(error),
      ...backendServiceFailureFields(error, "BACKEND_SERVICE_STATE_READ_FAILED", "read_state"),
    };
  }
}

function runtimeRecordErrorFields(error: unknown): { errorCode?: string } {
  return error instanceof BackendConnectionAuthorityError
    || error instanceof RuntimeRecordError
    || error instanceof BackendLifecycleLockError
    ? { errorCode: error.code }
    : {};
}

function memoraxCodeHomeForService(serviceOptions: BackendServiceOptions): string {
  return backendServiceHome(serviceOptions);
}

async function withMemoraxCodeLifecycleLock(
  action: MemoraxCodeLifecycleReport["action"],
  serviceOptions: BackendServiceOptions,
  operation: () => Promise<MemoraxCodeLifecycleReport>,
): Promise<MemoraxCodeLifecycleReport> {
  let checkingRecovery = false;
  try {
    return await withBackendLifecycleLock(serviceOptions, async () => {
      const home = memoraxCodeHomeForService(serviceOptions);
      checkingRecovery = true;
      const transitionId = isPackageReplacement() && (action === "start" || action === "stop")
        ? packageRecoveryTransitionId()
        : undefined;
      const stopRevision = action === "stop" && transitionId
        ? process.env[PACKAGE_STOP_REVISION_ENV] || undefined
        : undefined;
      if (stopRevision) assertPackageRecoveryRevision(home, stopRevision);
      if (action === "start" && transitionId) assertPackageRecoveryPermit(home, transitionId);
      if ((action === "stop" && !isPackageReplacement()) || action === "restart" || action === "uninstall") {
        clearPackageRecoveryPermit(home);
      }
      checkingRecovery = false;
      // A restoration credential belongs to this CLI, never to the Backend it starts.
      const inheritedTransitionId = process.env[PACKAGE_TRANSITION_ID_ENV];
      const inheritedStopRevision = process.env[PACKAGE_STOP_REVISION_ENV];
      delete process.env[PACKAGE_TRANSITION_ID_ENV];
      delete process.env[PACKAGE_STOP_REVISION_ENV];
      try {
        const report = await operation();
        if (action === "stop" && transitionId && stopRevision && report.ok) {
          checkingRecovery = true;
          writePackageRecoveryPermit(home, transitionId);
          checkingRecovery = false;
        }
        return report;
      } finally {
        if (inheritedTransitionId === undefined) delete process.env[PACKAGE_TRANSITION_ID_ENV];
        else process.env[PACKAGE_TRANSITION_ID_ENV] = inheritedTransitionId;
        if (inheritedStopRevision === undefined) delete process.env[PACKAGE_STOP_REVISION_ENV];
        else process.env[PACKAGE_STOP_REVISION_ENV] = inheritedStopRevision;
      }
    });
  } catch (error) {
    if (checkingRecovery) {
      return {
        ok: false, action,
        backend: {
          ok: false, action,
          error: error instanceof Error ? error.message : String(error),
          ...backendServiceFailureFields(error, "PACKAGE_RECOVERY_PERMISSION_FAILED", "recovery_authority"),
        },
      };
    }
    if (!(error instanceof BackendLifecycleLockError)) throw error;
    return {
      ok: false,
      action,
      backend: {
        ok: false,
        action,
        error: error.message,
        ...backendServiceFailureFields(error, error.code, "lock"),
        errorCode: error.code,
      },
    };
  }
}

function markOptionalDshAdapter(
  report: AdapterReport | undefined,
  optional: boolean,
): AdapterReport | undefined {
  return report && optional && !isAdapterReady(report)
    ? { ...report, optional: true }
    : report;
}


function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function dshLifecycleFailure(
  action: MemoraxCodeLifecycleReport["action"],
  error: unknown,
): MemoraxCodeLifecycleReport {
  return {
    ok: false,
    action,
    dshAdapter: {
      ok: false,
      action,
      integration: "plugin",
      runtime: "dsh",
      failure: deploymentFailure(error, "lock"),
      error: error instanceof Error ? error.message : String(error),
    },
  };
}
