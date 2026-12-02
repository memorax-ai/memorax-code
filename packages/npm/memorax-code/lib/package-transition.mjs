import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { assertPackageRecoveryRevision, readPackageRecoveryRevision } from "./memorax-code-adapter-common/src/package-recovery.mjs";
import { spawn } from "node:child_process";
import { LIFECYCLE_DEADLINE_ENV, lifecycleTimeoutMs, resolveLifecycleDeadline } from "./memorax-code-adapter-common/src/lifecycle-deadline.mjs";
import { existsSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { relayTransitionControl, reportUpdateFailure, updateFailure } from "./update-diagnostics.mjs";
import { withJsonFileLock, withJsonFileLockAsync } from "./memorax-code-adapter-common/src/config-utils.mjs";
import {
  nonBlankPath,
  readJsonRuntimeRecord,
  RuntimeRecordError,
  writePrivateJsonRecord,
} from "./memorax-code-adapter-common/src/runtime-record.mjs";

export const PACKAGE_TRANSITION_RECORD_VERSION = 1;
export const PACKAGE_TRANSITION_FRESHNESS_MS = 15 * 60 * 1_000;
export const PACKAGE_TRANSITION_COMMAND_TIMEOUT_MS = 45_000;
export const PACKAGE_RESTORE_MARKER_VERSION = 1;

const RETIRING_KEYS = new Set([
  "version",
  "state",
  "transitionId",
  "startedAt",
  "sourceVersion",
]);
const RETIRED_KEYS = new Set([...RETIRING_KEYS, "retiredAt"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export class PackageTransitionRecordError extends RuntimeRecordError {
  constructor(state, path) {
    super({
      name: "Package transition record",
      path,
      state,
      codePrefix: "PACKAGE_TRANSITION_RECORD",
      recovery: state.status === "unsupported"
        ? "upgrade MemoraX Code or restore a supported package transition record"
        : "inspect the package transition record before retrying installation",
    });
    this.name = "PackageTransitionRecordError";
  }
}

export function packageTransitionPath(memoraxCodeHome = defaultMemoraxCodeHome()) {
  return join(memoraxCodeHome, "runtime", "install", "package-transition.json");
}

export function packageRestoreMarkerPath(memoraxCodeHome = defaultMemoraxCodeHome()) {
  return join(memoraxCodeHome, "runtime", "install", "package-restored.json");
}

export function writePackageRestoreMarker({ memoraxCodeHome, transitionId, restoredAt = new Date().toISOString() }) {
  if (!UUID_PATTERN.test(String(transitionId ?? ""))) return false;
  const result = writePrivateJsonRecord(packageRestoreMarkerPath(memoraxCodeHome), {
    version: PACKAGE_RESTORE_MARKER_VERSION,
    transitionId,
    restoredAt,
  }, { durableBoundary: resolve(memoraxCodeHome) });
  return result.durability === "confirmed";
}

export function consumePackageRestoreMarker(memoraxCodeHome, transitionId) {
  const path = packageRestoreMarkerPath(memoraxCodeHome);
  const state = readJsonRuntimeRecord(path);
  let matches = false;
  if (state.status === "present") {
    matches = state.value.version === PACKAGE_RESTORE_MARKER_VERSION
      && state.value.transitionId === transitionId
      && UUID_PATTERN.test(String(state.value.transitionId ?? ""))
      && ISO_TIMESTAMP_PATTERN.test(String(state.value.restoredAt ?? ""));
  }
  try {
    unlinkSync(path);
  } catch (error) {
    if (error?.code !== "ENOENT") return false;
  }
  return matches;
}

export function readPackageTransitionRecord(memoraxCodeHome = defaultMemoraxCodeHome()) {
  const path = packageTransitionPath(memoraxCodeHome);
  const state = readJsonRuntimeRecord(path);
  if (state.status !== "present") return state;
  const value = state.value;
  if (value.version !== PACKAGE_TRANSITION_RECORD_VERSION) {
    if (Number.isSafeInteger(value.version) && value.version > 0) {
      return { status: "unsupported", version: value.version };
    }
    return { status: "invalid", reason: "invalid_version" };
  }
  if (value.state !== "retiring" && value.state !== "retired") {
    return { status: "invalid", reason: "invalid_state" };
  }
  const allowedKeys = value.state === "retiring" ? RETIRING_KEYS : RETIRED_KEYS;
  if (Object.keys(value).length !== allowedKeys.size
    || Object.keys(value).some((key) => !allowedKeys.has(key))) {
    return { status: "invalid", reason: "unknown_or_missing_fields" };
  }
  if (typeof value.transitionId !== "string" || !UUID_PATTERN.test(value.transitionId)) {
    return { status: "invalid", reason: "invalid_transition_id" };
  }
  const startedAt = isoTimestamp(value.startedAt);
  if (!startedAt) return { status: "invalid", reason: "invalid_started_at" };
  const sourceVersion = nonEmptyString(value.sourceVersion);
  if (!sourceVersion) return { status: "invalid", reason: "invalid_source_version" };
  const record = {
    version: PACKAGE_TRANSITION_RECORD_VERSION,
    state: value.state,
    transitionId: value.transitionId,
    startedAt,
    sourceVersion,
  };
  if (value.state === "retired") {
    const retiredAt = isoTimestamp(value.retiredAt);
    if (!retiredAt || Date.parse(retiredAt) < Date.parse(startedAt)) {
      return { status: "invalid", reason: "invalid_retired_at" };
    }
    record.retiredAt = retiredAt;
  }
  return { status: "valid", record };
}

export async function runNpmPreinstallPackageTransition(options = {}) {
  const context = { stage: "transition_read" };
  try {
    return await preinstallPackageTransition(options, context);
  } catch (error) {
    throw updateFailure(error, "PACKAGE_TRANSITION_FAILED", context.stage, { lockStage: "transition_lock" });
  }
}

async function preinstallPackageTransition(options, context) {
  const memoraxCodeHome = resolve(nonBlankPath(options.memoraxCodeHome) ?? defaultMemoraxCodeHome());
  const memoraxCodeBin = requiredString(options.memoraxCodeBin, "memoraxCodeBin");
  const packageVersion = requiredString(options.packageVersion, "packageVersion");
  if ((options.env ?? process.env).MEMORAX_CODE_RECOVER_RETIRING === "1") {
    context.stage = "transition_lock";
    return await withJsonFileLockAsync(packageTransitionPath(memoraxCodeHome), async () => {
      context.stage = "transition_read";
      const current = requireValidTransition(memoraxCodeHome);
      if (current.record.state !== "retiring") throw packageTransitionStateError(current, packageTransitionPath(memoraxCodeHome));
      assertTransitionTime(current.record, options, true);
      context.stage = "recovery_authority";
      const stopRevision = readPackageRecoveryRevision(memoraxCodeHome);
      const retired = await finishRetirement({ ...options, memoraxCodeHome, memoraxCodeBin }, context, current.record, {
        transitionId: current.record.transitionId, stopRevision,
      });
      context.stage = "transition_lock";
      return { disposition: "retired", transition: retired };
    });
  }
  context.stage = "recovery_authority";
  const stopRevision = nonEmptyString((options.env ?? process.env).MEMORAX_CODE_PACKAGE_STOP_REVISION)
    ?? readPackageRecoveryRevision(memoraxCodeHome);
  context.stage = "transition_read";
  const pidPath = backendPidPath(memoraxCodeHome);
  const dshStatePath = join(memoraxCodeHome, "adapters", "dsh", "state.json");
  // Reject pending state here even without a PID, rather than only in postinstall.
  // npm itself owns package-file replacement and rollback around these scripts.
  assertNoPendingPackageTransition(memoraxCodeHome);
  if (!existsSync(pidPath) && !existsSync(dshStatePath)) return { disposition: "noop" };

  const transitionPath = packageTransitionPath(memoraxCodeHome);
  let transition;
  let shouldStop = false;
  context.stage = "transition_lock";
  withJsonFileLock(transitionPath, () => {
    context.stage = "transition_read";
    const existing = readPackageTransitionRecord(memoraxCodeHome);
    if (existing.status !== "absent") throw packageTransitionStateError(existing, transitionPath);
    const pidState = readBackendPidState(pidPath);
    const hasDshState = existsSync(dshStatePath);
    if (pidState.status === "absent" && !hasDshState) return;
    shouldStop = true;
    if (pidState.status !== "alive" && !hasDshState) return;
    transition = {
      version: PACKAGE_TRANSITION_RECORD_VERSION,
      state: "retiring",
      transitionId: requestedTransitionId(options.env ?? process.env) ?? randomUUID(),
      startedAt: nowIso(options),
      sourceVersion: packageVersion,
    };
    context.stage = "transition_write";
    const write = writePrivateJsonRecord(transitionPath, transition, {
      durableBoundary: memoraxCodeHome,
    });
    if (write.durability !== "confirmed") {
      throw transitionError("PACKAGE_TRANSITION_DURABILITY_UNCERTAIN", "durable persistence of the retiring package transition could not be confirmed", { error: { code: write.durabilityErrorCode } });
    }
    context.stage = "transition_lock";
  });

  if (!shouldStop) return { disposition: "noop" };
  context.stage = "retire";
  const stopped = await runTransitionLifecycleCommand({
    ...options,
    memoraxCodeHome,
    memoraxCodeBin,
    args: ["stop", "--home", memoraxCodeHome, "--clients", "none", "--json"],
    env: { ...options.env, MEMORAX_CODE_PACKAGE_REPLACEMENT: "1",
      MEMORAX_CODE_PACKAGE_TRANSITION_ID: transition?.transitionId ?? "",
      MEMORAX_CODE_PACKAGE_STOP_REVISION: stopRevision },
    label: "memorax-code stop",
  }, transition?.transitionId, "install.retire");
  if (existsSync(pidPath)) {
    throw transitionError(
      "PACKAGE_TRANSITION_PID_REMAINS",
      `managed Backend PID authority still exists at ${pidPath}`,
      stopped.result,
    );
  }
  if (!transition) return { disposition: "cleaned" };

  context.stage = "transition_lock";
  const retired = withJsonFileLock(transitionPath, () => {
    context.stage = "transition_read";
    const current = requireValidTransition(memoraxCodeHome);
    if (current.record.state !== "retiring"
      || current.record.transitionId !== transition.transitionId) {
      throw transitionError("PACKAGE_TRANSITION_REPLACED", "package transition changed while the Backend was being retired");
    }
    const record = { ...current.record, state: "retired", retiredAt: nowIso(options) };
    if (Date.parse(record.retiredAt) < Date.parse(record.startedAt)) throw transitionError("PACKAGE_TRANSITION_STALE", "package transition timestamp is in the future");
    context.stage = "transition_write";
    const write = writePrivateJsonRecord(transitionPath, record, {
      durableBoundary: memoraxCodeHome,
    });
    if (write.durability !== "confirmed") {
      throw transitionError("PACKAGE_TRANSITION_DURABILITY_UNCERTAIN", "durable persistence of the retired package transition could not be confirmed", { error: { code: write.durabilityErrorCode } });
    }
    context.stage = "transition_lock";
    return record;
  });
  return { disposition: "retired", transition: retired };
}

export async function runNpmPostinstallPackageTransition(options = {}) {
  const context = { stage: "transition_read" };
  try {
    return await postinstallPackageTransition(options, context);
  } catch (error) {
    const failure = updateFailure(error, "PACKAGE_TRANSITION_FAILED", context.stage, { lockStage: "transition_lock" });
    if (context.firstFailure) {
      if (context.firstFailure !== failure) context.firstFailure.recovery ??= failure;
      if (context.retried) context.firstFailure.recoveryStatus = "failed";
      throw context.firstFailure;
    }
    throw failure;
  }
}

async function postinstallPackageTransition(options, context) {
  const memoraxCodeHome = resolve(nonBlankPath(options.memoraxCodeHome) ?? defaultMemoraxCodeHome());
  const memoraxCodeBin = requiredString(options.memoraxCodeBin, "memoraxCodeBin");
  const transitionPath = packageTransitionPath(memoraxCodeHome);
  if (readJsonRuntimeRecord(transitionPath).status === "absent") {
    return { disposition: "noop" };
  }

  context.stage = "transition_lock";
  return await withJsonFileLockAsync(transitionPath, async () => {
    context.stage = "transition_read";
    const reloaded = readPackageTransitionRecord(memoraxCodeHome);
    if (reloaded.status === "absent") return { disposition: "noop" };
    if (reloaded.status !== "valid") {
      throw new PackageTransitionRecordError(reloaded, transitionPath);
    }
    let current = reloaded;
    if (options.expectedTransitionId && current.record.transitionId !== options.expectedTransitionId) {
      throw transitionError("PACKAGE_TRANSITION_REPLACED", "package transition belongs to another update");
    }
    if (current.record.state === "retiring") {
      if (options.recover !== true && options.recoverRetiring !== true) {
        throw transitionError("PACKAGE_TRANSITION_NOT_RETIRED", "package transition is still retiring");
      }
      assertTransitionTime(current.record, options, options.recover === true);
      let stopRevision = "";
      const transitionId = options.recover === true ? "" : current.record.transitionId;
      if (options.recover !== true) {
        context.stage = "recovery_authority";
        const observed = readPackageRecoveryRevision(memoraxCodeHome);
        stopRevision = observed === "permit:" + current.record.transitionId ? observed : options.stopRevision;
        assertPackageRecoveryRevision(memoraxCodeHome, stopRevision);
      }
      current = { status: "valid", record: await finishRetirement({ ...options, memoraxCodeHome, memoraxCodeBin }, context, current.record, {
        transitionId, stopRevision,
      }) };
    }
    assertTransitionTime(current.record, options, options.recover === true);

    const lifecycleEnv = { ...process.env, ...options.env };
    delete lifecycleEnv.MEMORAX_CODE_RECOVER_RETIRING;
    const startEnv = { ...lifecycleEnv, MEMORAX_CODE_PACKAGE_REPLACEMENT: "1",
      // Explicit recovery renews user intent and also supports legacy records.
      MEMORAX_CODE_PACKAGE_TRANSITION_ID: options.recover === true ? "" : current.record.transitionId };
    const attempts = options.retryRestore === true ? 2 : 1;
    for (const command of ["start", "status"]) {
      context.stage = command === "start" ? "restore" : "verify";
      for (let attempt = 1; ; attempt += 1) {
        try {
          await runTransitionLifecycleCommand({
            ...options, memoraxCodeHome, memoraxCodeBin,
            args: [command, "--home", memoraxCodeHome, "--json"],
            env: command === "start" ? startEnv : { ...lifecycleEnv, MEMORAX_CODE_PACKAGE_TRANSITION_ID: "" },
            label: `memorax-code ${command}`,
          }, current.record.transitionId, command === "start" ? "install.restore" : undefined);
          break;
        } catch (error) {
          const failure = updateFailure(error, "PACKAGE_TRANSITION_FAILED", context.stage);
          context.firstFailure ??= failure;
          if (attempt >= attempts || !retryableRestore(error, command)) throw failure;
          context.retried = true;
          await delay(500);
        }
      }
    }

    context.stage = "consume";
    const finalState = requireValidTransition(memoraxCodeHome);
    if (finalState.record.state !== "retired"
      || finalState.record.transitionId !== current.record.transitionId) {
      throw transitionError("PACKAGE_TRANSITION_REPLACED", "package transition changed before it could be consumed");
    }
    unlinkSync(transitionPath);
    if (options.writeRestoreMarker === true) {
      try {
        writePackageRestoreMarker({
          memoraxCodeHome,
          transitionId: current.record.transitionId,
          restoredAt: nowIso(options),
        });
      } catch {
        // The marker only enables an update fast path; a failed marker must
        // not turn a successfully restored Backend into an install failure.
      }
    }
    if (context.firstFailure) {
      context.firstFailure.recoveryStatus = "restored";
      reportUpdateFailure(context.firstFailure, {
        home: memoraxCodeHome, operation: "install.restore",
      });
    }
    context.stage = "transition_lock";
    return { disposition: "restored", transitionId: current.record.transitionId };
  });
}

function assertTransitionTime(record, options, allowStale) {
  const timestamp = Date.parse(record.state === "retired" ? record.retiredAt : record.startedAt);
  const now = nowMs(options);
  const ageMs = now - timestamp;
  if (Date.parse(record.startedAt) > now || ageMs < 0 || (!allowStale && ageMs > PACKAGE_TRANSITION_FRESHNESS_MS)) {
    throw transitionError("PACKAGE_TRANSITION_STALE", "package transition is outside its recovery window");
  }
}

// Callers hold the transition lock throughout retirement and publication. The
// Backend lifecycle command alone owns revision checks and permit issuance.
async function finishRetirement(options, context, record, { transitionId, stopRevision }) {
  context.stage = "retire";
  const stopped = await runTransitionLifecycleCommand({
    ...options,
    args: ["stop", "--home", options.memoraxCodeHome, "--clients", "none", "--json"],
    env: { ...options.env, MEMORAX_CODE_PACKAGE_REPLACEMENT: "1",
      MEMORAX_CODE_PACKAGE_TRANSITION_ID: transitionId, MEMORAX_CODE_PACKAGE_STOP_REVISION: stopRevision },
    label: "memorax-code stop",
  }, record.transitionId, "install.retire");
  if (existsSync(backendPidPath(options.memoraxCodeHome))) {
    throw transitionError("PACKAGE_TRANSITION_PID_REMAINS", "managed Backend PID authority remains after stop", stopped.result);
  }
  context.stage = "transition_read";
  const current = requireValidTransition(options.memoraxCodeHome);
  if (current.record.state !== "retiring" || current.record.transitionId !== record.transitionId) {
    throw transitionError("PACKAGE_TRANSITION_REPLACED", "package transition changed during retirement");
  }
  const retired = { ...current.record, state: "retired", retiredAt: nowIso(options) };
  if (Date.parse(retired.retiredAt) < Date.parse(retired.startedAt)) {
    throw transitionError("PACKAGE_TRANSITION_STALE", "package transition timestamp is in the future");
  }
  context.stage = "transition_write";
  const written = writePrivateJsonRecord(packageTransitionPath(options.memoraxCodeHome), retired, {
    durableBoundary: options.memoraxCodeHome,
    ...(options.syncDirectory ? { syncDirectory: options.syncDirectory } : {}),
  });
  if (written.durability !== "confirmed") {
    throw transitionError("PACKAGE_TRANSITION_DURABILITY_UNCERTAIN", "durable persistence of the retired package transition could not be confirmed", { error: { code: written.durabilityErrorCode } });
  }
  return retired;
}

async function runTransitionLifecycleCommand(options, transitionId, operation) {
  const env = { ...process.env, ...options.env };
  const supervised = env.MEMORAX_CODE_PACKAGE_UPDATE_PARENT === "1"
    || env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_PATH !== undefined || env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_NONCE !== undefined;
  if (!operation || !transitionId || !supervised) return await runLifecycleCommand(options);
  const invocation = { transitionId, operation, invocationId: randomUUID() };
  if (!relayTransitionControl({ ...invocation, phase: "started" }, env)) {
    throw transitionError("PACKAGE_TRANSITION_CONTROL_UNAVAILABLE", "lifecycle invocation could not be recorded");
  }
  let terminated = false;
  try {
    const outcome = await runLifecycleCommand({ ...options, confirmSuccessfulStart: true });
    terminated = outcome.result.processTreeTerminated === true
      || isConfirmedWindowsClientlessReplacementStop(options, operation, env, outcome);
    return outcome;
  } catch (error) {
    terminated = error.command?.processTreeTerminated === true;
    throw error;
  } finally {
    relayTransitionControl({ ...invocation, phase: "ended", processTreeTerminated: terminated }, env);
  }
}

export function isConfirmedWindowsClientlessReplacementStop(options, operation, env, { result, report }) {
  const expectedArgs = ["stop", "--home", options.memoraxCodeHome, "--clients", "none", "--json"];
  const dshAdapter = report?.dshAdapter;
  return (options.platform ?? process.platform) === "win32"
    && operation === "install.retire"
    && env.MEMORAX_CODE_PACKAGE_REPLACEMENT === "1"
    && options.args.length === expectedArgs.length
    && options.args.every((arg, index) => arg === expectedArgs[index])
    && !result.error && !result.signal && result.status === 0
    && report !== null && typeof report === "object" && !Array.isArray(report)
    && report.action === "stop" && report.ok === true && report.degraded !== true
    && report.backend?.ok === true && report.backend.skipped !== true
    && dshAdapter?.ok === true && dshAdapter.action === "dsh-plugin-quiesce"
    && ((dshAdapter.skipped === true && dshAdapter.managed === false && dshAdapter.reason === "not_managed")
      || (dshAdapter.skipped !== true && dshAdapter.managed === true
        && dshAdapter.enabled === false && dshAdapter.authorityEnabled === false))
    && Object.keys(report).every(key => !key.endsWith("Adapter") || key === "dshAdapter");
}

function requireValidTransition(memoraxCodeHome) {
  const path = packageTransitionPath(memoraxCodeHome);
  const state = readPackageTransitionRecord(memoraxCodeHome);
  if (state.status !== "valid") throw new PackageTransitionRecordError(state, path);
  return state;
}

export function assertNoPendingPackageTransition(memoraxCodeHome) {
  const state = readPackageTransitionRecord(memoraxCodeHome);
  if (state.status !== "absent") throw packageTransitionStateError(state, packageTransitionPath(memoraxCodeHome));
}

function requestedTransitionId(env) {
  const value = nonEmptyString(env.MEMORAX_CODE_PACKAGE_TRANSITION_ID);
  if (value && !UUID_PATTERN.test(value)) throw transitionError("PACKAGE_TRANSITION_ID_INVALID", "invalid update attempt identity");
  return value;
}

function retryableRestore(error, command) {
  if (command === "start" && error.command?.processTreeTerminated !== true) return false;
  if (error.command?.error?.code === "ETIMEDOUT") return true;
  if (error.code !== "PACKAGE_TRANSITION_COMMAND_FAILED" && error.code !== "PACKAGE_TRANSITION_COMMAND_NOT_OK") return false;
  // Identity, permission and lock errors need intervention, not another start.
  return !/PACKAGE_RECOVERY_|AUTHORITY|INVALID|UNSUPPORTED|EACCES|EPERM|lock_failed|lock_timeout/i.test(
    String(error.command?.stdout ?? "") + String(error.command?.stderr ?? ""),
  );
}

function packageTransitionStateError(state, path) {
  if (state.status === "valid") {
    const error = transitionError("PACKAGE_TRANSITION_PENDING", `package transition is already ${state.record.state}: ${path}; finish any active installation, then run memorax-code update --recover with the same home`);
    error.transitionId = state.record.transitionId;
    return error;
  }
  return new PackageTransitionRecordError(state, path);
}

function readBackendPidState(path) {
  const state = readJsonRuntimeRecord(path);
  if (state.status === "absent") return state;
  if (state.status !== "present" || !Number.isSafeInteger(state.value.pid) || state.value.pid <= 0) {
    return { status: "unknown" };
  }
  try {
    process.kill(state.value.pid, 0);
    return { status: "alive", pid: state.value.pid };
  } catch (error) {
    if (error?.code === "ESRCH") return { status: "dead", pid: state.value.pid };
    if (error?.code === "EPERM") return { status: "alive", pid: state.value.pid };
    return { status: "unknown", pid: state.value.pid };
  }
}

export async function runLifecycleCommand(options) {
  const timeoutMs = positiveInteger(options.commandTimeoutMs, PACKAGE_TRANSITION_COMMAND_TIMEOUT_MS);
  const env = { ...process.env, ...options.env, MEMORAX_CODE_HOME: options.memoraxCodeHome };
  if (options.args[0] !== "stop") delete env.MEMORAX_CODE_RECOVER_RETIRING;
  const startedAt = Date.now();
  // Leave ten seconds before the production hard limit for inner shutdown and
  // lock release. Small injected budgets retain the same strict ordering.
  const reserveMs = Math.min(10_000, Math.max(1, Math.floor(timeoutMs / 4)));
  let deadlineMs;
  try {
    const requested = resolveLifecycleDeadline({ deadlineMs: options.deadlineMs, env });
    deadlineMs = Math.min(requested ?? Infinity, startedAt + timeoutMs - reserveMs);
    lifecycleTimeoutMs(timeoutMs, { deadlineMs });
  } catch (error) {
    throw transitionError("PACKAGE_TRANSITION_COMMAND_FAILED", error.message, {
      error: error.cause ?? error, processTreeTerminated: true,
    });
  }
  env[LIFECYCLE_DEADLINE_ENV] = String(deadlineMs);
  const platform = options.platform ?? process.platform;
  const result = { status: null, signal: null, stdout: "", stderr: "" };
  let child;
  try {
    child = (options.spawnImpl ?? spawn)(process.execPath, [options.memoraxCodeBin, ...options.args], {
      cwd: join(options.memoraxCodeHome, "runtime", "install"),
      env,
      detached: platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    throw transitionError("PACKAGE_TRANSITION_COMMAND_FAILED", error.message, {
      ...result, error, processTreeTerminated: true,
    });
  }

  let exited = false;
  let resolveExit;
  let resolveClose;
  let resolveAbort;
  const exit = new Promise((resolve) => { resolveExit = resolve; });
  const closed = new Promise((resolve) => { resolveClose = resolve; });
  const aborted = new Promise((resolve) => { resolveAbort = resolve; });
  const abort = (error) => {
    result.error ??= error;
    resolveAbort();
  };
  child.once("error", (error) => { exited = true; abort(error); resolveExit(); });
  child.once("exit", (status, signal) => {
    exited = true;
    result.status = status;
    result.signal = signal;
    resolveExit();
  });
  child.once("close", () => resolveClose());
  for (const stream of ["stdout", "stderr"]) {
    let bytes = 0;
    child[stream].setEncoding("utf8");
    child[stream].on("data", (chunk) => {
      bytes += Buffer.byteLength(chunk);
      // Preserve spawnSync's bounded capture instead of retaining unbounded
      // native command output after switching to asynchronous supervision.
      if (bytes > 1024 * 1024) {
        abort(Object.assign(new Error("lifecycle command output exceeded its limit"), { code: "ENOBUFS" }));
      } else {
        result[stream] += String(chunk);
      }
    });
  }
  const timer = setTimeout(() => abort(Object.assign(new Error("lifecycle command timed out"), {
    code: "ETIMEDOUT",
  })), Math.max(1, Math.min(startedAt + timeoutMs, deadlineMs + reserveMs) - Date.now()));
  const command = options.args[0];
  let confirmation;
  const confirm = async () => {
    confirmation ??= await confirmLifecycleProcessTree(child, () => exited, options);
    result.processTreeTerminated = confirmation.terminated;
  };
  try {
    await Promise.race([exit, aborted]);
    if ((platform !== "win32" && (command === "stop" || (command === "start" && options.confirmSuccessfulStart === true)))
      || result.error || result.signal || result.status !== 0) {
      await confirm();
    }
    // Descendants may hold inherited pipes after their parent exits. Never let
    // that postpone cancellation or extend the outer command deadline.
    if (confirmation?.terminated !== false) await Promise.race([closed, aborted]);
    let report;
    let failure;
    if (result.error || result.signal || result.status !== 0) {
      const detail = result.error?.code === "ETIMEDOUT"
        ? `${options.label} timed out after ${timeoutMs} ms`
        : result.error?.message
        ?? (result.signal ? `${options.label} exited from signal ${result.signal}` : `${options.label} exited with status ${result.status ?? "unknown"}`);
      failure = transitionError("PACKAGE_TRANSITION_COMMAND_FAILED", detail, result);
    } else {
      try {
        report = JSON.parse(result.stdout);
      } catch {
        failure = transitionError("PACKAGE_TRANSITION_COMMAND_INVALID_JSON", `${options.label} did not return valid JSON`, result);
      }
      if (!failure && (!report || typeof report !== "object" || Array.isArray(report) || report.ok !== true)) {
        failure = transitionError("PACKAGE_TRANSITION_COMMAND_NOT_OK", `${options.label} did not report ok=true`, result);
      }
    }
    if (failure && (platform === "win32" || command === "start" || result.error)) await confirm();
    if (confirmation?.terminated === false) {
      throw failure ?? transitionError("PACKAGE_TRANSITION_COMMAND_FAILED", `${options.label} process tree termination could not be confirmed`, {
        ...result, ...(confirmation.error ? { error: confirmation.error } : {}),
      });
    }
    if (failure) throw failure;
    return { result, report };
  } finally {
    clearTimeout(timer);
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
}

async function confirmLifecycleProcessTree(child, hasExited, options) {
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0) return { terminated: false };
  if ((options.platform ?? process.platform) === "win32") {
    // A reparented Windows descendant is no longer provably in this PID tree.
    if (hasExited()) return { terminated: false };
    const killed = await taskkillLifecycleTree(child.pid, options);
    const stopped = await waitForLifecycleExit(hasExited, positiveInteger(options.terminationTimeoutMs, 2_500));
    return { terminated: killed && stopped };
  }
  const kill = options.killImpl ?? process.kill;
  const probe = () => {
    try { kill(-child.pid, 0); return { terminated: false }; }
    catch (error) { return error.code === "ESRCH" ? { terminated: true } : { terminated: false, error }; }
  };
  let state = probe();
  if (state.terminated || state.error) return state;
  for (const [signal, timeoutMs] of [
    ["SIGTERM", positiveInteger(options.terminationGraceMs, 2_500)],
    ["SIGKILL", positiveInteger(options.terminationTimeoutMs, 2_500)],
  ]) {
    try { kill(-child.pid, signal); }
    catch (error) { return error.code === "ESRCH" ? { terminated: true } : { terminated: false, error }; }
    const deadline = Date.now() + timeoutMs;
    do {
      state = probe();
      if (state.terminated || (state.error && state.error.code !== "EPERM")) return state;
      // macOS can temporarily reject a signal-0 probe while a successfully
      // signalled group is exiting. Only a later ESRCH confirms termination.
      await delay(Math.min(20, Math.max(1, deadline - Date.now())));
    } while (Date.now() < deadline);
    if (state.error) return state;
  }
  return probe();
}

async function taskkillLifecycleTree(pid, options) {
  const env = { ...process.env, ...options.env };
  const systemRoot = nonEmptyString(env.SystemRoot);
  if (!systemRoot || !win32.isAbsolute(systemRoot)) return false;
  const taskkill = win32.join(systemRoot, "System32", "taskkill.exe");
  let child;
  try {
    child = (options.spawnImpl ?? spawn)(taskkill, ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore", windowsHide: true, env,
    });
  } catch { return false; }
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* The tree remains unconfirmed. */ }
      child.unref();
      resolve(false);
    },
      positiveInteger(options.terminationTimeoutMs, 2_500));
    child.once("error", () => { clearTimeout(timer); resolve(false); });
    child.once("exit", (code) => { clearTimeout(timer); resolve(code === 0); });
  });
}

async function waitForLifecycleExit(hasExited, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!hasExited() && Date.now() < deadline) await delay(Math.min(20, Math.max(1, deadline - Date.now())));
  return hasExited();
}

function transitionError(code, message, command) {
  const error = new Error(message);
  error.name = "PackageTransitionError";
  error.code = code;
  if (command) error.command = command;
  return error;
}

function backendPidPath(memoraxCodeHome) {
  return join(memoraxCodeHome, "runtime", "backend", "backend.pid.json");
}

function defaultMemoraxCodeHome() {
  return join(homedir(), ".memorax-code");
}

function requiredString(value, name) {
  const result = nonEmptyString(value);
  if (!result) throw new TypeError(`package transition requires ${name}`);
  return result;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isoTimestamp(value) {
  const candidate = nonEmptyString(value);
  return candidate && ISO_TIMESTAMP_PATTERN.test(candidate) && Number.isFinite(Date.parse(candidate))
    ? candidate
    : undefined;
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function nowMs(options) {
  return typeof options.now === "function" ? Number(options.now()) : Date.now();
}

function nowIso(options) {
  return new Date(nowMs(options)).toISOString();
}
