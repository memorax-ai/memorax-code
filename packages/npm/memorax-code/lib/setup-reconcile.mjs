import { existsSync } from "node:fs";

// A checkout uses the TypeScript workspace's common sources. An installed
// package owns its materialized copy, including all of its dependencies.
const commonRoot = new URL(existsSync(new URL("./memorax-code-adapter-common/", import.meta.url))
  ? "./memorax-code-adapter-common/src/"
  : "../../../ts/memorax-code-adapter-common/src/", import.meta.url);
const { CLIENT_DESCRIPTORS } = await import(new URL("clients/client-descriptors.mjs", commonRoot).href);
const { setTomlField } = await import(new URL("memorax-code-config-file.mjs", commonRoot).href);

export const LIFECYCLE_CLIENT_IDS = Object.freeze(CLIENT_DESCRIPTORS.map(({ id }) => id));
export const SETUP_CLIENTS = Object.freeze(LIFECYCLE_CLIENT_IDS.filter((id) => id !== "dsh"));
const clientLabels = new Map(CLIENT_DESCRIPTORS.map(({ id, displayName }) =>
  [id, id === "dsh" ? "DeepSeek Harness" : displayName]));
// setTomlField inserts missing keys at the head of the section. Keep the
// established insertion order when upgrading an existing configuration.
const tomlClientOrder = ["opencode", ...SETUP_CLIENTS.filter((id) => id !== "opencode" && id !== "codex"), "codex"];

export async function reconcileSetup({
  start,
  stop,
  status,
  isReady,
  onEvent = () => {},
}) {
  await onEvent({ type: "start", attempt: 1 });
  let started = await start();
  let recovered = false;

  if (!commandSucceeded(started)) {
    const deterministicFailure = classifyStartFailure(started);
    await onEvent({ type: "start-failed", attempt: 1, reason: deterministicFailure?.reason });
    if (deterministicFailure) {
      return await complete(onEvent, { ...deterministicFailure, commandResult: started });
    }

    await onEvent({ type: "stop", reason: "start-failed" });
    const stopped = await stop();
    if (!commandSucceeded(stopped)) {
      return await complete(onEvent, compactResult({
        status: "not-verified",
        reason: "recovery-stop-failed",
        code: commandFailureCode(stopped),
        commandResult: stopped,
      }));
    }
    await onEvent({ type: "start", attempt: 2 });
    started = await start();
    if (!commandSucceeded(started)) {
      const deterministicFailure = classifyStartFailure(started);
      await onEvent({ type: "start-failed", attempt: 2, reason: deterministicFailure?.reason });
      if (deterministicFailure) return await complete(onEvent, { ...deterministicFailure, commandResult: started });
      await onEvent({ type: "diagnostic-status" });
      await status();
      return await complete(onEvent, compactResult({
        status: "not-verified",
        reason: "start-failed-after-recovery",
        code: commandFailureCode(started),
        commandResult: started,
      }));
    }
    recovered = true;
  }

  await onEvent({ type: "start-succeeded", recovered });
  await onEvent({ type: "status", recovered });
  const checked = await status();
  if (!commandSucceeded(checked)) {
    await onEvent({ type: "status-failed" });
    return await complete(onEvent, compactResult({
      status: "not-verified",
      reason: "status-failed",
      code: commandFailureCode(checked),
      commandResult: checked,
    }));
  }
  await onEvent({ type: "status-succeeded" });

  const ready = await isReady(checked);
  if (!ready) {
    return await complete(onEvent, {
      status: "unavailable",
      reason: "not-ready",
      recovered,
      commandResult: checked,
    });
  }

  return await complete(onEvent, {
    status: "enabled",
    reason: "ready",
    recovered,
  });
}

export function runtimeAuthorityFailureCode(result) {
  return matchingBackendFailureCode(result, /\b(BACKEND_(?:(?:CONNECTION_AUTHORITY|TOKEN_RECORD|SERVICE_STATE)_(?:ABSENT|INVALID|UNSUPPORTED)|SERVICE_STATE_CLEANUP_FAILED))\b/);
}

export function lifecycleLockFailureCode(result) {
  return matchingBackendFailureCode(result, /\bBACKEND_LIFECYCLE_LOCK_(?:TIMEOUT|FAILED)\b/);
}

export function clientHookRuntimeActivationFailed(result) {
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  return /client Hook runtime activation failed:/i.test(output);
}

export function startLifecycleReport(result) {
  const report = lifecycleReport(result);
  return report?.action === "start" ? report : undefined;
}

function lifecycleReport(result) {
  try {
    const report = JSON.parse(result.stdout ?? "");
    if (!["start", "stop", "restart", "status"].includes(report?.action) || typeof report.ok !== "boolean") return undefined;
    if (report.backend !== undefined && typeof report.backend?.ok !== "boolean") return undefined;
    return report;
  } catch {}
  return undefined;
}

export function failedLifecycleAdapters(report) {
  return LIFECYCLE_CLIENT_IDS.flatMap((client) => {
    const adapter = report?.[`${client}Adapter`];
    return adapter?.ok === false ? [{ ...adapter, client }] : [];
  });
}

function classifyStartFailure(result) {
  const report = startLifecycleReport(result);
  if (!report?.backend?.errorCode && clientHookRuntimeActivationFailed(result)) {
    return {
      status: "not-verified",
      reason: "hook-runtime-activation-failed",
    };
  }

  const lifecycleCode = lifecycleLockFailureCode(result);
  if (lifecycleCode) {
    return {
      status: "not-verified",
      reason: lifecycleCode === "BACKEND_LIFECYCLE_LOCK_TIMEOUT" ? "lifecycle-lock-timeout" : "lifecycle-lock-failed",
      code: lifecycleCode,
    };
  }

  const authorityCode = runtimeAuthorityFailureCode(result);
  if (authorityCode) {
    return {
      status: "not-verified",
      reason: "runtime-authority-failed",
      code: authorityCode,
    };
  }

  const backendCode = matchingBackendFailureCode(result, /\bBACKEND_(?:CONNECTION_RESOLUTION_FAILED|TOKEN_CONFIG_FAILED|SERVICE_PREPARE_FAILED|SPAWN_FAILED|SPAWN_PID_MISSING|SERVICE_STATE_(?:READ|WRITE)_FAILED|TOKEN_WRITE_FAILED|CONNECTION_WRITE_FAILED)\b/);
  if (backendCode) {
    return { status: "not-verified", reason: "backend-start-failed", code: backendCode };
  }
  // A failed integration can follow a successful Backend recovery. Do not
  // restart all selected clients again, or treat incomplete setup as ready.
  if (report?.ok === false && report.backend?.ok === true && report.backend.skipped !== true) {
    const adapters = failedLifecycleAdapters(report);
    if (adapters.length > 0) {
      return { status: "not-verified", reason: "adapter-setup-failed" };
    }
  }
  return undefined;
}

function commandSucceeded(result) {
  return result?.status === 0;
}

function commandFailureCode(result) {
  return lifecycleReport(result)?.backend?.errorCode ?? result?.code ?? result?.error?.code ?? result?.status;
}

function matchingBackendFailureCode(result, pattern) {
  const code = lifecycleReport(result)?.backend?.errorCode;
  if (typeof code === "string") return code.match(pattern)?.[0];
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`.match(pattern)?.[0];
}

function compactResult(result) {
  if (result.code === undefined) {
    const { code: _code, ...withoutCode } = result;
    return withoutCode;
  }
  return result;
}

async function complete(onEvent, result) {
  await onEvent({ type: "complete", ...result });
  return result;
}

export function parseScriptedAnswers(input) {
  if (input.length === 0) return [];
  const answers = input.split(/\r?\n/);
  if (answers.at(-1) === "") answers.pop();
  return answers;
}

export function sameClientSelection(left, right) {
  return left.length === right.length && left.every((client, index) => client === right[index]);
}

export function sameLifecycleClientSelection(currentClients, previousClients, { includeDsh = false } = {}) {
  const current = includeDsh ? [...currentClients, "dsh"] : currentClients;
  const previous = includeDsh ? [...previousClients, "dsh"] : previousClients;
  return sameClientSelection(current, previous);
}

export function restoredLifecycleClientsMatch(restored, statusClients) {
  if (!isRecord(restored) || typeof restored.codex !== "boolean" || typeof restored.claude !== "boolean") return false;
  return LIFECYCLE_CLIENT_IDS.every((client) =>
    (restored[client] === undefined || typeof restored[client] === "boolean")
    && (restored[client] === true) === statusClients.includes(client)
  );
}

export function setManagedClientSelection(text, clients, {
  configuredClients = SETUP_CLIENTS, undecidedClients = [], existingSetup = false,
} = {}) {
  let updated = text;
  for (const client of tomlClientOrder) {
    if (undecidedClients.includes(client)) {
      updated = setTomlField(updated, "clients", client, undefined);
    } else if (configuredClients.includes(client)) {
      updated = setTomlField(updated, "clients", client, String(clients.includes(client)));
    }
  }
  // DSH stays enabled when omitted. Writing it keeps the selection recognizable
  // after a first setup that found no other client.
  return existingSetup ? updated : setTomlField(updated, "clients", "dsh", "true");
}

export function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readSetupStatusReport(output) {
  let report;
  try { report = JSON.parse(output); } catch { return undefined; }
  const summary = report?.summary;
  if (report?.action !== "status" || typeof report.ok !== "boolean" || summary?.version !== 1
    || typeof summary.backendReady !== "boolean" || !isRecord(summary.clients)) return undefined;
  if (!Object.values(summary.clients).every((entry) => isRecord(entry)
    && typeof entry.ready === "boolean" && typeof entry.accepted === "boolean"
    && typeof entry.optionalUnavailable === "boolean" && typeof entry.activationRequired === "boolean")) return undefined;
  return report;
}

export function memoraxCodeEnabled(report, statusClients, requiredClients) {
  return report?.ok === true && report.summary.backendReady
    && statusClients.every((id) => report.summary.clients[id]?.accepted === true)
    && requiredClients.every((id) => report.summary.clients[id]?.ready === true);
}

export function clientLabel(client) {
  return clientLabels.get(client) ?? client;
}

export function clientSelectionMessage(clients, { dshSelected = false } = {}) {
  const labels = LIFECYCLE_CLIENT_IDS
    .filter((id) => id === "dsh" ? dshSelected : clients.includes(id))
    .map(clientLabel);
  if (labels.length > 0) return `Configuring MemoraX Code for ${joinedLabels(labels)}.`;
  return "Skipping client adapter setup for this setup.";
}

export function detectedClientMessage(clients, dshProfiles = []) {
  if (clients.length === 0 && dshProfiles.length === 0) {
    return "No supported client runtime was detected; starting the shared Backend without client adapters.";
  }
  if (clients.length === 0) {
    return "Detected existing DeepSeek Harness profiles; configuring the native DSH plugin and shared Backend.";
  }
  return `Detected supported client runtimes. ${clientSelectionMessage(clients)}`;
}

function joinedLabels(labels, conjunction = "and") {
  if (labels.length < 2) return labels[0] ?? "";
  if (labels.length === 2) return `${labels[0]} ${conjunction} ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")}, ${conjunction} ${labels.at(-1)}`;
}

function enabledSetupClients(options) {
  return SETUP_CLIENTS.filter((id) => {
    const enabled = options[`${id}AdapterEnabled`];
    return enabled === undefined || enabled;
  });
}

export function enabledClientText(options = {}) {
  return joinedLabels(enabledSetupClients(options).map(clientLabel), "or");
}

export function statusCommandText(options = {}) {
  const commands = enabledSetupClients(options).map((id) => id === "workbuddy"
    ? "`memorax-code status --clients workbuddy`"
    : `\`memorax-code-${id} status\``);
  return joinedLabels(["`memorax-code status`", ...commands]);
}
