import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { withJsonFileLock } from "../config-utils.mjs";
import { ensurePrivateDirectory, readJsonRuntimeRecord } from "../runtime-record.mjs";
import { readAttributionConsent, rememberAttributionUse, withAttributionConsentLock } from "./consent.mjs";
import { attributionInstallPath, isActiveInstall, isOwnedInstall, markFirstAttributionUse, readAttributionInstall, updateAttributionInstall } from "./install-identity.mjs";
import { attributionSessionBindingsPath, readAttributionBindings } from "./session-binding.mjs";
import { canonicalAttributionTime, locked, publish } from "./state.mjs";

export const FIRST_USE_INTENT_VERSION = 1;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export function firstUseIntentPath(home) {
  return join(resolve(home), "runtime", "attribution", "first-use-intents.json");
}

export function firstUseTime(value) {
  return canonicalAttributionTime(value) ?? new Date().toISOString();
}

export function validFirstUseIntent(value) {
  return value && UUID.test(value.event_id) && canonicalAttributionTime(value.event_time)
    && typeof value.home_key === "string" && /^[a-f0-9]{64}$/.test(value.home_key)
    && typeof value.profile_key === "string" && /^[a-f0-9]{64}$/.test(value.profile_key)
    && UUID.test(value.install_id) && UUID.test(value.binding_id)
    && typeof value.session_id === "string" && value.session_id.length > 0 && value.session_id.length <= 512
    && Number.isSafeInteger(value.generation) && value.generation > 0
    && (value.clock_binding === undefined || typeof value.clock_binding === "string" && /^[a-f0-9]{64}$/.test(value.clock_binding))
    && (value.activation_pending === undefined || value.activation_pending === true);
}

// The shared journal is a compact fast path. On contention each writer can
// instead publish its own immutable record. There is no second shared lock.
// Include locks in a stop sweep: writers acquire them before checking consent.
function journalPaths(home, includeWriters = false) {
  const primary = firstUseIntentPath(home);
  const dir = dirname(primary);
  const paths = new Set([primary, join(dir, "first-use-overflow.json")]); // Also read the previous format.
  try {
    for (const entry of readdirSync(dir)) {
      const name = includeWriters ? entry.replace(/\.lock$/, "") : entry;
      if (singleEventId(name)) paths.add(join(dir, name));
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return [...paths];
}

function singleEventId(name) {
  const id = /^first-use-([0-9a-f-]+)\.json$/i.exec(name)?.[1];
  return id && UUID.test(id) ? id : undefined;
}

export function readFirstUseIntents(home) {
  const rows = journalPaths(home).flatMap(readJournal);
  return rows.sort((a, b) => Date.parse(a.event_time) - Date.parse(b.event_time)
    || a.event_id.localeCompare(b.event_id));
}

function readJournal(path) {
  const meta = lstatSync(path, { throwIfNoEntry: false });
  if (!meta) return [];
  if (!meta.isFile() || meta.nlink !== 1 || process.getuid && meta.uid !== process.getuid()) {
    throw new Error("Unsafe first-use journal");
  }
  const record = readJsonRuntimeRecord(path);
  if (record.status === "absent") return [];
  const id = singleEventId(basename(path));
  if (record.status !== "present" || record.value.version !== FIRST_USE_INTENT_VERSION || !Array.isArray(record.value.intents)
    || record.value.intents.some((intent) => !validFirstUseIntent(intent))
    || id && (record.value.intents.length !== 1 || record.value.intents[0].event_id !== id)) {
    throw new Error("Invalid first-use intent record");
  }
  return record.value.intents;
}

// A wall-clock rollback is observed when the hit is first captured. Bind
// that exception locally to the exact activation, session and original hit.
// This is a consistency check only, never an identity or permission grant.
function clockEvidence(intent, install) {
  return createHash("sha256").update(JSON.stringify([
    intent.home_key, intent.generation, intent.install_id, intent.profile_key,
    install.activated.event_id, install.activated.event_time,
    intent.session_id, intent.binding_id, intent.event_id, intent.event_time,
  ])).digest("hex");
}

function consistentClock(intent, install) {
  return Date.parse(intent.event_time) < Date.parse(install.activated.event_time)
    ? intent.clock_binding === clockEvidence(intent, install) : intent.clock_binding === undefined;
}

// Classify a durable intent before deciding whether it may hold back a newer
// search. A lock timeout is temporary and must remain recoverable. A session
// with multiple bindings, a replaced binding, a retired generation, or an
// already-used installation is deterministic evidence that this intent can no
// longer authorize a first-use event.
export function inspectFirstUseIntent(home, consent, intent) {
  if (!validFirstUseIntent(intent)) return { status: "invalid" };
  if (!consent?.enabled || consent.generation !== intent.generation) return { status: "stale" };
  if (consent.recovery_pending || consent.home_key !== intent.home_key) return { status: "unknown" };
  if (!existsSync(attributionSessionBindingsPath(home))) return { status: "unknown" };
  let state;
  try { state = readAttributionBindings(home); } catch { return { status: "unknown" }; }
  if (state.invalid) return { status: "unknown" };
  const sessionMatches = state.bindings.filter((entry) =>
    entry.session_id === intent.session_id && entry.generation === intent.generation);
  if (sessionMatches.length > 1) return { status: "ambiguous" };
  const matches = sessionMatches.filter((entry) =>
    entry.profile_key === intent.profile_key && entry.install_id === intent.install_id
    && entry.binding_id === intent.binding_id);
  if (matches.length !== 1) return { status: "stale" };
  let install;
  try { install = readAttributionInstall({ memoraxCodeHome: home, profileKey: intent.profile_key }); } catch { return { status: "unknown" }; }
  if (!install || install.install_id !== intent.install_id || install.home_key !== intent.home_key) return { status: "stale" };
  if (!consistentClock(intent, install)) return { status: "unknown" };
  if (!isActiveInstall(consent, install)) {
    if (intent.activation_pending === true && install.installation_status === "initializing" && isOwnedInstall(consent, install)) {
      return { status: "pending", binding: matches[0], install };
    }
    return { status: "stale" };
  }
  if (install.used && install.used.event_id !== intent.event_id) return { status: "stale" };
  return { status: "recoverable", binding: matches[0], install };
}

// This is an ephemeral lock name only. An ordinary profile writer must
// never block an inert hit for the whole search budget. Profile updates
// acquire this gate last, while staging never acquires a grant or profile.
function publicationGate(home, profileKey) {
  return attributionInstallPath(home, profileKey) + ".first-use";
}

export async function persistFirstUseIntent(snapshot, outerSignal) {
  const home = resolve(snapshot.memoraxCodeHome);
  const intent = {
    event_id: UUID.test(snapshot.pendingEventId) ? snapshot.pendingEventId : randomUUID(),
    event_time: firstUseTime(snapshot.firstUseAt), home_key: snapshot.homeKey,
    profile_key: snapshot.profileKey, install_id: snapshot.installId, binding_id: snapshot.bindingId,
    session_id: snapshot.sessionId, generation: snapshot.generation,
    ...(snapshot.activationPending === true ? { activation_pending: true } : {}),
  };
  if (!validFirstUseIntent(intent)) return false;
  const primary = firstUseIntentPath(home);
  const isolated = Symbol("isolate");
  const write = (path, signal) => locked(path, () => {
    outerSignal?.throwIfAborted();
    const consent = readAttributionConsent({ memoraxCodeHome: home });
    const install = readAttributionInstall({ memoraxCodeHome: home, profileKey: intent.profile_key });
    if (consent.recovery_pending || !isOwnedInstall(consent, install) || install.used
      || consent.generation !== intent.generation || install.install_id !== intent.install_id
      || install.home_key !== intent.home_key) return false;
    if (install.installation_status === "initializing" && !intent.activation_pending) return false;
    if (Date.parse(intent.event_time) < Date.parse(install.activated.event_time)) {
      intent.clock_binding = clockEvidence(intent, install);
    }
    // A timed-out snapshot may only stage an exact, already-published bridge.
    // Multiple profiles still require disambiguation by a later locked scan.
    const bindings = readAttributionBindings(home);
    if (bindings.invalid || !bindings.bindings.some((entry) => entry.session_id === intent.session_id
      && entry.generation === intent.generation && entry.binding_id === intent.binding_id
      && entry.profile_key === intent.profile_key && entry.install_id === intent.install_id)) return false;
    // Damaged evidence might contain an earlier hit for this installation.
    // Keep the original bytes and publish only an inert, independent file.
    // All commit paths still require a complete readable set of journals.
    let known;
    try { known = readFirstUseIntents(home); }
    catch {
      if (path === primary) return isolated;
    }
    if (known?.some((row) => row.install_id === intent.install_id
      && row.generation === intent.generation && row.binding_id === intent.binding_id
      && row.home_key === intent.home_key && row.profile_key === intent.profile_key
      && row.session_id === intent.session_id && Date.parse(row.event_time) <= Date.parse(intent.event_time))) return true;
    const rows = readJournal(path);
    if (path !== primary && rows.length) throw new Error("Conflicting first-use record");
    outerSignal?.throwIfAborted();
    publish(home, path, { version: FIRST_USE_INTENT_VERSION, intents: [...rows, intent] }, signal);
    return true;
  }, signal);
  // The gate orders the usual journal write and the final checkpoint. If
  // another publisher is suspended, preserve the hit under its own event
  // lock. This path cannot commit a first use. A scan must reacquire the
  // gate, recheck the grant and all bindings, and read the entire journal.
  const individual = join(dirname(primary), "first-use-" + intent.event_id + ".json");
  const stageOnly = () => write(individual, outerSignal ?? AbortSignal.timeout(70));
  const gate = publicationGate(home, intent.profile_key);
  if (existsSync(gate + ".lock")) return stageOnly();
  const wait = AbortSignal.timeout(20);
  const admission = outerSignal && typeof AbortSignal.any === "function" ? AbortSignal.any([outerSignal, wait]) : wait;
  let entered = false;
  const stage = async () => {
    entered = true;
    outerSignal?.throwIfAborted();
    // A lock observed on the fast path needs no speculative retry. If another
    // process wins between the check and open, reserve time for the same ID.
    if (!existsSync(primary + ".lock")) {
      const timer = AbortSignal.timeout(30);
      const signal = outerSignal && typeof AbortSignal.any === "function" ? AbortSignal.any([outerSignal, timer]) : timer;
      try {
        const stored = await write(primary, signal);
        if (stored !== isolated) return stored;
      } catch (error) {
        outerSignal?.throwIfAborted();
        if (error?.code !== "JSON_FILE_LOCK_ABORTED" && !timer.aborted) throw error;
      }
    }
    return stageOnly();
  };
  try {
    return await locked(gate, stage, admission);
  } catch (error) {
    outerSignal?.throwIfAborted();
    // Do not retry a write whose publication result is unknown.
    if (entered || !wait.aborted || error?.code !== "JSON_FILE_LOCK_ABORTED") throw error;
    return stageOnly();
  }
}

// A stop retires this entire collection generation. Keep unparseable bytes
// separate from live journals, never trusting them as identity or evidence.
// Renaming is done under the same journal lock as publication and withdrawal.
function isolateStoppedJournal(home, path, signal) {
  const stopped = readAttributionConsent({ memoraxCodeHome: home });
  if (stopped.enabled || !stopped.home_key || stopped.foreign_home) return false;
  const meta = lstatSync(path);
  if (!meta.isFile() || meta.nlink !== 1 || process.getuid && meta.uid !== process.getuid()
    || process.platform !== "win32" && (meta.mode & 0o777) !== 0o600) return false;
  signal?.throwIfAborted();
  renameSync(path, path + ".unresolved-" + randomUUID());
  ensurePrivateDirectory(dirname(path), { durableBoundary: home });
  return true;
}

async function pruneJournals(home, discard, signal, stopping = false) {
  let changed = false;
  let failure;
  for (const path of journalPaths(home, stopping)) {
    if (!existsSync(path) && !(stopping && existsSync(path + ".lock"))) continue;
    // A busy compactor must not keep an unrelated, already-confirmed row
    // alive. Withdrawal waits for all writers and preserves cleanup failures.
    if (!stopping && existsSync(path + ".lock")) continue;
    try {
      await locked(path, () => {
        let rows;
        try { rows = readJournal(path); }
        catch (error) {
          if (!stopping || !isolateStoppedJournal(home, path, signal)) throw error;
          changed = true;
          return;
        }
        const remaining = rows.filter((row) => !discard(row));
        if (remaining.length === rows.length) return;
        if (singleEventId(basename(path))) {
          signal?.throwIfAborted();
          unlinkSync(path);
          ensurePrivateDirectory(dirname(path), { durableBoundary: home });
        } else {
          publish(home, path, { version: FIRST_USE_INTENT_VERSION, intents: remaining }, signal);
        }
        changed = true;
      }, signal);
    } catch (error) {
      signal?.throwIfAborted();
      failure ??= error;
    }
  }
  if (failure) throw failure;
  return changed;
}

export function removeFirstUseIntent(home, eventId, signal) {
  return pruneJournals(home, (row) => row.event_id === eventId, signal);
}

export function removeFirstUseIntentsForInstall(home, installId, generation, signal) {
  return pruneJournals(home, (row) => {
    if (row.install_id !== installId || row.generation !== generation) return false;
    const consent = readAttributionConsent({ memoraxCodeHome: home });
    const result = inspectFirstUseIntent(home, consent, row);
    if (result.status === "unknown" || result.status === "pending") return false;
    const install = readAttributionInstall({ memoraxCodeHome: home, profileKey: row.profile_key });
    return isActiveInstall(consent, install) && install.install_id === installId && !!install.used;
  }, signal);
}

export async function clearFirstUseIntents(home, signal) {
  const stopped = readAttributionConsent({ memoraxCodeHome: home });
  if (stopped.enabled || !stopped.home_key) return false;
  return pruneJournals(home, (row) => row.home_key === stopped.home_key && row.generation === stopped.generation, signal, true);
}

// A malformed or foreign record cannot be used to authorize anything.
// Keep it visible, including after an otherwise successful withdrawal.
export function firstUseJournalIssues(home, consent) {
  let issues = 0;
  try {
    const dir = dirname(firstUseIntentPath(home));
    if (existsSync(dir)) for (const name of readdirSync(dir)) {
      const pair = name.split(".unresolved-");
      if (pair.length === 2 && UUID.test(pair[1]) && (singleEventId(pair[0])
        || pair[0] === "first-use-intents.json" || pair[0] === "first-use-overflow.json")) issues++;
    }
    for (const path of journalPaths(home)) {
      try {
        const rows = readJournal(path);
        if (rows.some((row) => {
          if (!consent.enabled || row.home_key !== consent.home_key || row.generation !== consent.generation) return true;
          const install = readAttributionInstall({ memoraxCodeHome: home, profileKey: row.profile_key });
          return !install || install.install_id !== row.install_id || !consistentClock(row, install);
        })) issues++;
      } catch { issues++; }
    }
  } catch { issues++; }
  return issues;
}

// Count verified first uses that have not yet become an install marker.
// Multiple journal entries for one installation represent a single first use.
export function pendingFirstUseCount(home, consent) {
  if (!consent.enabled) return 0;
  try {
    const installs = new Set();
    for (const intent of readFirstUseIntents(home)) {
      const result = inspectFirstUseIntent(home, consent, intent);
      if (result.status === "unknown" || result.status === "invalid") return null;
      if ((result.status === "recoverable" || result.status === "pending") && !result.install?.used) {
        installs.add(intent.install_id);
      }
    }
    return installs.size;
  } catch {
    return null;
  }
}

// Both the CLI and the Backend call this under the grant and profile locks.
// A pre-lock snapshot is only a hint: a competing writer may have published
// an older hit before this profile became available. Already committed or
// handed-off events keep their ID, even if an older file is restored later.
export function selectFirstUse(options, consent, install, queued, hit) {
  if (install.used) {
    rememberAttributionUse(options, install);
    return install;
  }
  if (!isActiveInstall(consent, install)) throw new Error("Inactive first-use installation");
  // The profile lock already owns the private directory. Never wait for a
  // journal writer here: its independently durable hit is retried by scan.
  return withJsonFileLock(publicationGate(options.memoraxCodeHome, install.profile_key),
    () => commitFirstUse(options, consent, install, queued, hit),
    { timeoutMs: 1, ensurePrivateDirectory: false });
}

function commitFirstUse(options, consent, install, queued, hit) {
  const home = options.memoraxCodeHome;
  let candidate;
  if (!queued) {
    for (const row of readFirstUseIntents(home)) {
      if (row.profile_key !== install.profile_key || row.install_id !== install.install_id
        || row.generation !== install.consent_generation) continue;
      const { status } = inspectFirstUseIntent(home, consent, row);
      if (status === "unknown" || status === "pending") throw new Error("Unresolved first use");
      if (status === "recoverable") {
        candidate = row;
        break;
      }
    }
  }
  // A hit waiting for the grant may predate a faster journal writer. At
  // equal times prefer the durable ID. A recovery scan has no new hit.
  const local = hit && (!candidate || Date.parse(hit.event_time) < Date.parse(candidate.event_time));
  const first = local ? hit : candidate;
  if (!queued && !first) throw new Error("First-use evidence changed");
  const next = queued ? { ...install, used: queued }
    : markFirstAttributionUse(install, new Date(first.event_time), first.event_id);
  rememberAttributionUse(options, next, !queued && (local || candidate?.clock_binding !== undefined));
  return next;
}

// Scheduling only. In an embedded Backend, a local scan may start while
// the producer is waiting to notify it. Cancel that redundant wait before
// synchronous queue flushes. Cross-process recovery uses only the journals.
const waitingWakes = new Set();

export async function needsWakeAfterGrant(snapshot, controller) {
  const waiter = { controller, homeKey: snapshot.homeKey, generation: snapshot.generation,
    installId: snapshot.installId, profileKey: snapshot.profileKey, scanning: false };
  waitingWakes.add(waiter);
  const options = { memoraxCodeHome: snapshot.memoraxCodeHome, signal: controller.signal };
  try {
    return await withAttributionConsentLock(options, () => {
      const grant = readAttributionConsent(options);
      return grant.enabled && grant.generation === waiter.generation && grant.home_key === waiter.homeKey
        && grant.instances?.some((owner) => owner.install_id === waiter.installId
          && owner.profile_key === waiter.profileKey && owner.first_use?.delivery_state !== "confirmed");
    });
  } catch {
    // The local wake carries no identity and never authorizes submission.
    return !waiter.scanning;
  } finally {
    waitingWakes.delete(waiter);
  }
}

export async function recoverFirstUseIntent(home, consent, intent, queuedFirstUse, signal) {
  const inspected = inspectFirstUseIntent(home, consent, intent);
  if (inspected.status !== "recoverable") return null;
  let interrupted = false;
  for (const waiter of waitingWakes) {
    if (waiter.homeKey !== intent.home_key || waiter.generation !== intent.generation
      || waiter.installId !== intent.install_id || waiter.profileKey !== intent.profile_key) continue;
    waiter.scanning = true;
    waiter.controller.abort();
    interrupted = true;
  }
  if (interrupted) await new Promise((resume) => setImmediate(resume));
  signal?.throwIfAborted();
  if (inspected.install.used?.event_id === intent.event_id) return inspected.install;
  const options = { memoraxCodeHome: home, profileKey: intent.profile_key, signal };
  return updateAttributionInstall(options, (current) => {
    if (current.install_id !== intent.install_id || current.consent_generation !== intent.generation) {
      throw new Error("Conflicting first-use identity");
    }
    return selectFirstUse(options, consent, current, !current.used && queuedFirstUse?.(home, current));
  });
}
