import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  attributionHomeKey, disableAttributionConsent, ensureAttributionRecovery, readAttributionConsent, upgradeAttributionWithdrawals,
  withAttributionConsentLock, type AttributionConsent,
} from "../../../memorax-code-adapter-common/src/attribution/consent.mjs";
import { attributionEventQueuePath, clearAttributionQueue } from "../../../memorax-code-adapter-common/src/attribution/event-queue.mjs";
import { clearAttributionSessions, readAttributionBindings } from "../../../memorax-code-adapter-common/src/attribution/session-binding.mjs";
import {
  attributionInstallPath, attributionProfileKeys, readAttributionInstall,
} from "../../../memorax-code-adapter-common/src/attribution/install-identity.mjs";
import { isInstallId, isProfileKey, locked } from "../../../memorax-code-adapter-common/src/attribution/state.mjs";
import { ensurePrivateDirectory, readJsonRuntimeRecord } from "../../../memorax-code-adapter-common/src/runtime-record.mjs";
import { attributionBackendOutboxPath, resetAttributionOutbox } from "./event-queue.js";
import { clearFirstUseIntents, firstUseJournalIssues, validFirstUseIntent } from "../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs";

// Only inspect private records produced by writePrivateJsonRecord. A writer
// owns its target lock until rename, and dead PIDs are checked again in-lock.
function firstUseJournal(name: string) {
  return name === "first-use-intents" || name === "first-use-overflow"
    || name.startsWith("first-use-") && isInstallId(name.slice("first-use-".length));
}

function temporaryRecords(home: string) {
  const result: { path: string; target: string; pid: number; name: string }[] = [];
  for (const dirs of [["runtime", "attribution"], ["adapters", "workbuddy", "install-attribution"]]) {
    let directory = home;
    try {
      for (const component of dirs) {
        directory = join(directory, component);
        if (!lstatSync(directory).isDirectory()) throw new Error("Unsafe attribution directory");
      }
      for (const file of readdirSync(directory)) {
        const match = /^(.+)\.json\.([1-9]\d{0,9})\.([a-f0-9-]+)\.tmp$/.exec(file);
        if (!match || !isInstallId(match[3])) continue;
        const name = match[1]!;
        if (dirs[0] === "adapters" ? !isProfileKey(name)
          : !firstUseJournal(name) && !["consent", "recovery", "backend-outbox", "outbox", "session-bindings"].includes(name)) continue;
        result.push({ name, path: join(directory, file), target: join(directory, name + ".json"), pid: Number(match[2]) });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return result;
}

export function attributionTemporaryCount(home: string) {
  try { return temporaryRecords(home).length; } catch { return null; }
}

function abandoned(row: ReturnType<typeof temporaryRecords>[number], home: string, stopped: AttributionConsent) {
  try { process.kill(row.pid, 0); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false; }
  const meta = lstatSync(row.path);
  if (!meta.isFile() || meta.nlink !== 1 || process.getuid && meta.uid !== process.getuid()
    || process.platform !== "win32" && (meta.mode & 0o777) !== 0o600) return false;
  const record = readJsonRuntimeRecord(row.path);
  if (record.status !== "present" || record.value.version !== 1) return false;
  const value = record.value;
  if (value.home_key !== undefined && value.home_key !== attributionHomeKey(home)) return false;
  const ours = (entry: unknown) => {
    if (!entry || typeof entry !== "object" || !("install_id" in entry)) return false;
    return stopped.revocations?.some((r) => r.install_id === entry.install_id)
      || stopped.instances?.some((r) => r.install_id === entry.install_id);
  };
  if (firstUseJournal(row.name)) {
    const id = row.name.slice("first-use-".length);
    return Array.isArray(value.intents) && (!isInstallId(id) || value.intents.length === 1)
      && value.intents.every((intent) => validFirstUseIntent(intent) && ours(intent)
        && intent.home_key === attributionHomeKey(home) && intent.generation === stopped.generation
        && stopped.instances?.some((owner) => owner.install_id === intent.install_id
          && owner.generation === intent.generation && owner.profile_key === intent.profile_key)
        && (!isInstallId(id) || id === intent.event_id));
  }
  switch (row.name) {
    case "consent": case "recovery":
      return typeof value.enabled === "boolean" && value.generation === stopped.generation && !!value.home_key;
    case "outbox": case "backend-outbox":
      return Array.isArray(value.installations) && Array.isArray(value.events)
        && value.installations.every(ours) && value.events.every(ours);
    case "session-bindings":
      return Array.isArray(value.bindings) && value.bindings.every((entry) => ours(entry) && entry.generation === stopped.generation);
    default:
      return value.client === "workbuddy" && ours(value) && value.profile_key === row.name
        && value.consent_generation === stopped.generation;
  }
}

async function cleanTemporaryRecords(home: string, signal?: AbortSignal, snapshot?: AttributionConsent) {
  const stopped = snapshot ?? readAttributionConsent({ memoraxCodeHome: home });
  if (stopped.foreign_home || stopped.enabled) return;
  for (const row of temporaryRecords(home)) {
    const clean = () => {
      signal?.throwIfAborted();
      if (!abandoned(row, home, stopped)) return;
      unlinkSync(row.path);
      ensurePrivateDirectory(dirname(row.path), { durableBoundary: home });
    };
    // The caller already holds the grant lock protecting both control files.
    try {
      if (row.name === "consent" || row.name === "recovery") clean();
      else await locked(row.target, clean, signal);
    } catch {
      signal?.throwIfAborted();
      // A busy or inaccessible record stays visible in status for the next scan.
    }
  }
}

// A single outbox entry (including a purported receipt) is never authority
// to delete a credential. Older releases may not have an independent roster.
function collect(home: string, stopped: AttributionConsent) {
  const unresolved = new Set<string>();
  const neverStarted = new Set<string>();
  const localOnly = new Set<string>();
  const evidence = new Map<string, Map<string, Set<string>>>();
  const known = new Set([...(stopped.instances ?? []), ...(stopped.revocations ?? [])].map((row) => row.install_id));
  function observe(id: unknown, origin: string, profile?: unknown) {
    if (!isInstallId(id)) { unresolved.add(origin); return; }
    // An ordinary binding or queued event contradicts an unpublished
    // reservation. A provisional binding predates the credential save.
    if (origin !== "profiles" && origin !== "provisional") {
      neverStarted.delete(id);
      localOnly.delete(id);
    }
    const profiles = evidence.get(id) ?? new Map<string, Set<string>>();
    const key = isProfileKey(profile) ? profile : "";
    const sources = profiles.get(key) ?? new Set<string>();
    sources.add(origin);
    profiles.set(key, sources);
    evidence.set(id, profiles);
  }
  try {
    for (const profileKey of attributionProfileKeys(home)) {
      try {
        const install = readAttributionInstall({ memoraxCodeHome: home, profileKey });
        if (install && install.installation_status !== "retired") {
          observe(install.install_id, "profiles", profileKey);
          if (install.installation_status === "initializing") {
            const owner = stopped.instances?.find((e) => e.install_id === install.install_id
              && e.profile_key === profileKey && e.generation === install.consent_generation);
            if (owner?.phase === "reserved" && install.credential_state === "not_started") neverStarted.add(install.install_id);
            if (owner?.phase === "writing" && (install.credential_state === "writing" || install.credential_state === "not_started")) {
              localOnly.add(install.install_id);
            }
          }
        }
      } catch {
        if (!stopped.instances?.some((item) => item.profile_key === profileKey)) unresolved.add(profileKey);
      }
    }
  } catch { unresolved.add("profiles"); }
  for (const [origin, path] of [
    ["shared", attributionEventQueuePath(home)], ["backend", attributionBackendOutboxPath(home)],
  ] as const) {
    const record = readJsonRuntimeRecord(path);
    if (record.status === "absent") continue;
    if (record.status !== "present" || record.value.version !== 1) { unresolved.add(origin); continue; }
    const { installations, events, revocations } = record.value;
    for (const rows of [installations, events]) {
      if (!Array.isArray(rows)) { unresolved.add(origin); continue; }
      for (const row of rows) {
        if (row?.profile_key !== undefined && !isProfileKey(row.profile_key)) unresolved.add(origin);
        else observe(row?.install_id, origin, row?.profile_key);
      }
    }
    if (Array.isArray(revocations)) for (const id of revocations) observe(id, origin);
  }
  try {
    const { bindings, legacy, invalid } = readAttributionBindings(home);
    for (const binding of bindings) {
      const provisional = binding.provisional === true && binding.generation === stopped.generation
        && stopped.instances?.some((row) => row.install_id === binding.install_id && row.profile_key === binding.profile_key
          && row.generation === binding.generation && (row.phase === "reserved" || row.phase === "writing"));
      observe(binding.install_id, provisional ? "provisional" : "bindings", binding.profile_key);
    }
    for (const binding of legacy) observe(binding.install_id, "bindings", binding.profile_key);
    if (invalid) unresolved.add("bindings");
  } catch { unresolved.add("bindings"); }
  const installIds = new Set<string>();
  for (const [id, profiles] of evidence) {
    if (known.has(id)) continue;
    profiles.delete("");
    const sources = profiles.size === 1 ? profiles.values().next().value : undefined;
    // Only readAttributionInstall verified the home key. Queues and
    // bindings are portable even when both contain the same profile and ID.
    if (sources && sources.size >= 2 && sources.has("profiles")) installIds.add(id);
    else unresolved.add(id);
  }
  return { installIds: [...installIds], unresolved: [...unresolved], neverStarted: [...neverStarted], localOnly: [...localOnly] };
}

async function clearProfiles(home: string, signal?: AbortSignal) {
  for (const profileKey of attributionProfileKeys(home)) {
    const path = attributionInstallPath(home, profileKey);
    await locked(path, () => {
      signal?.throwIfAborted();
      const raw = readJsonRuntimeRecord(path);
      if (raw.status === "absent") return;
      unlinkSync(path);
      ensurePrivateDirectory(dirname(path), { durableBoundary: home });
    }, signal);
  }
}

export function disableAttribution(home: string, signal?: AbortSignal, resumeOnly = false, recoverLostGrant = false) {
  return disableAttributionConsent(
    { memoraxCodeHome: home, signal, resumeOnly, recoverLostGrant },
    (stopped) => collect(home, stopped),
    async (captured, previous) => {
      // No renewal can interleave with the stop, enumeration and purge.
      await clearAttributionQueue({ memoraxCodeHome: home, signal });
      await clearAttributionSessions(home, signal);
      // A malformed journal has no authority over the withdrawal ledger.
      // Preserve it for inspection without blocking the verified revocations.
      await clearFirstUseIntents(home, signal).catch(() => signal?.throwIfAborted());
      await resetAttributionOutbox(home, captured, previous, signal);
      await clearProfiles(home, signal);
      await cleanTemporaryRecords(home, signal, previous);
    },
  );
}

export function withdrawalStatus(home: string, consent: AttributionConsent) {
  const pending = new Set([...(consent.revocations ?? []), ...(consent.cleanup_pending ? consent.instances ?? [] : [])]
    .map((entry) => entry.install_id));
  const unresolved = new Set(consent.unresolved);
  if (consent.generation === 0 && !consent.foreign_home && (consent.cleanup_pending || consent.allow_legacy === undefined)) {
    const remnants = collect(home, consent);
    for (const id of remnants.installIds) pending.add(id);
    for (const key of remnants.unresolved) unresolved.add(key);
  }
  return {
    pendingRevocations: !pending.size && !consent.generation && unresolved.size ? null : pending.size,
    unresolvedRecords: unresolved.size,
    cleanupPending: !!consent.cleanup_pending || !!unresolved.size || !consent.generation && !!pending.size,
  };
}

// Losing the control file must not silently grant consent to a previous generation.
export async function queueRevocations(home: string, signal?: AbortSignal): Promise<void> {
  const options = { memoraxCodeHome: home, signal };
  const previous = readAttributionConsent(options);
  if (previous.foreign_home) return;
  if (previous.recovery_pending) {
    await withAttributionConsentLock(options, () => ensureAttributionRecovery(options));
  }
  if (previous.revocations?.some((row) => !row.withdrawal_id || row.generation === undefined)) {
    await upgradeAttributionWithdrawals(options);
  }
  if (!previous.enabled && (attributionTemporaryCount(home) || firstUseJournalIssues(home, previous))) {
    await withAttributionConsentLock(options, async () => {
      if (readAttributionConsent(options).enabled) return;
      await cleanTemporaryRecords(home, signal);
      await clearFirstUseIntents(home, signal).catch(() => signal?.throwIfAborted());
    });
  }
  const consent = readAttributionConsent({ memoraxCodeHome: home });
  if (consent.cleanup_pending || !consent.enabled && consent.updatedAt && consent.cleanup_pending === undefined) {
    await disableAttribution(home, signal, true);
  } else if (consent.generation === 0 && consent.allow_legacy === undefined) {
    const remnants = collect(home, consent);
    // A foreign fragment alone is diagnostic evidence, not authority to
    // erase a local queue or look up a system credential on startup.
    if (remnants.installIds.length) await disableAttribution(home, signal, true, true);
  }
}
