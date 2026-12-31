import { isDeepStrictEqual } from "node:util";
import { join, resolve } from "node:path";
import { attributionSessionBindingsPath } from "./session-binding.mjs";
import { canonicalAttributionTime, locked, publish } from "./state.mjs";
import { readJsonRuntimeRecord } from "../runtime-record.mjs";
import { ATTRIBUTION_RECORD_VERSION, ATTRIBUTION_SOURCE } from "./constants.mjs";
import { readAttributionConsent, withAttributionConsentLock } from "./consent.mjs";
import { attributionProfileKeys, createAttributionEvent, ensureAttributionInstall, isActiveInstall, readAttributionIdentity, readAttributionInstall, reconcileAttributionInstall } from "./install-identity.mjs";
import { inspectFirstUseIntent, readFirstUseIntents, recoverFirstUseIntent, removeFirstUseIntentsForInstall } from "./first-use-intent.mjs";

const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export function attributionEventQueuePath(memoraxCodeHome) {
  return join(resolveHome(memoraxCodeHome), "runtime", "attribution", "outbox.json");
}

export async function enqueueAttribution({ memoraxCodeHome, installation, event, signal }) {
  validateInstallation(installation);
  validateEvent(event, installation.install_id);
  const home = resolveHome(memoraxCodeHome);
  return withAttributionConsentLock({ memoraxCodeHome: home, signal }, async () => {
    const identity = installation.profile_key
      ? readAttributionIdentity({ memoraxCodeHome: home, profileKey: installation.profile_key })
      : undefined;
    const consent = identity?.consent ?? readAttributionConsent({ memoraxCodeHome: home });
    if (!consent.enabled) throw new Error("Attribution is disabled");
    if (consent.revocations?.some((entry) => entry?.install_id === installation.install_id)) {
      throw new Error("Attribution installation has been revoked");
    }
    if (installation.profile_key) {
      const current = identity.install;
      const marker = event.event_name === "plugin_activated" ? current?.activated : current?.used;
      if (!isActiveInstall(consent, current) || !sameInstallation(current, installation)
        || current.consent_generation !== consent.generation || marker?.event_id !== event.event_id
        || marker.event_time !== event.event_time) throw new Error("Stale attribution event");
      if (marker.delivery_state !== "pending") return Object.freeze({ queued: false, event_id: event.event_id });
    }
    return appendUnderGrant(home, installation, event, signal);
  });
}

// Both paths hold the grant through the final queue rename. Only a fresh,
// durable promotion may use the marker without re-locking the grant and
// re-reading the same profile. The helper that appends is private.
export async function ensureQueuedAttributionInstall(options) {
  const home = resolveHome(options.memoraxCodeHome);
  let queuedActivation;
  const result = await ensureAttributionInstall(options, async (install) => {
    if (install.activated.delivery_state !== "pending") return;
    const { install_id, utm_source, plugin_version, profile_key } = install;
    const installation = { install_id, utm_source, plugin_version, profile_key };
    const event = createAttributionEvent(install, "plugin_activated");
    validateInstallation(installation);
    validateEvent(event, install_id);
    await appendUnderGrant(home, installation, event, options.signal);
    queuedActivation = event.event_id;
  });
  return { result, queuedActivation };
}

function appendUnderGrant(home, installation, event, signal) {
  const path = attributionEventQueuePath(home);
  return locked(path, async () => {
    const queue = readQueue(path);
    const next = mergeRecord(queue, installation, event);
    if (next !== queue) publish(home, path, next, signal);
    return Object.freeze({ queued: next.events.length > queue.events.length, event_id: event.event_id });
  }, signal);
}

function mergeRecord(queue, installation, event) {
  const known = queue.installations.find((entry) => entry?.install_id === installation.install_id);
  if (known && !sameInstallation(known, installation)) {
    throw new Error("Attribution installation metadata conflicts with the queued record");
  }
  const existing = queue.events.find((entry) => entry?.event_id === event.event_id);
  if (existing && !isDeepStrictEqual(existing, event)) {
    throw new Error("Attribution event ID is already queued with different data");
  }
  let installations = queue.installations;
  if (!known) installations = [...installations, installation];
  else if (!known.profile_key && installation.profile_key) {
    installations = installations.map((entry) => entry === known ? installation : entry);
  }
  if (existing && installations === queue.installations) return queue;
  return {
    version: ATTRIBUTION_RECORD_VERSION, installations,
    events: existing ? queue.events : [...queue.events, event],
    updated_at: new Date().toISOString(),
  };
}

async function restoreVerifiedIntents(home, consent, intents, signal) {
  const handled = new Set();
  for (const intent of intents) {
    if (handled.has(intent.install_id)) continue;
    try {
      const inspection = inspectFirstUseIntent(home, consent, intent);
      if (inspection.status === "pending" || inspection.status === "unknown") {
        handled.add(intent.install_id);
        continue;
      }
      if (inspection.status !== "recoverable") continue;
      handled.add(intent.install_id);
      await recoverFirstUseIntent(home, consent, intent, queuedFirstUse, signal);
    } catch {
      // An older unresolved hit must not be replaced by a newer candidate.
      handled.add(intent.install_id);
    }
  }
}

// Called under both the consent and queue locks. A marker is durable before
// its producer enqueues the event, so a restart can finish that interrupted write.
async function restorePendingEvents(home, consent, queue, owned, signal) {
  let intents = [];
  try { intents = readFirstUseIntents(home); } catch { /* An invalid intent record is visible to the next local repair. */ }
  if (intents.length) {
    // A writer can still invalidate or disambiguate a pending snapshot.
    // Never promote a pending hit while that writer owns the binding lock.
    // Do not wait for an entire Hook while holding the grant and queue.
    const limit = AbortSignal.timeout(30);
    const guard = signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, limit]) : limit;
    try {
      await locked(attributionSessionBindingsPath(home), async () => {
        signal?.throwIfAborted();
        await restoreVerifiedIntents(home, consent, intents, signal);
      }, guard);
    } catch (error) {
      signal?.throwIfAborted();
      if (!limit.aborted) throw error;
    }
  }
  for (const profileKey of attributionProfileKeys(home)) {
    let install;
    try {
      install = await reconcileAttributionInstall({ memoraxCodeHome: home, profileKey, signal });
    } catch {
      // Never infer an event from an unreadable profile or block other profiles.
      continue;
    }
    if (!isActiveInstall(consent, install)) continue;
    const { install_id, utm_source, plugin_version, profile_key } = install;
    if (install.used && intents.some((row) => row.install_id === install_id)) {
      // A durable winner is required before discarding ambiguous alternatives.
      // Recheck each row under its journal lock, including on later scans.
      const cleanup = AbortSignal.timeout(50);
      const bounded = signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, cleanup]) : cleanup;
      await removeFirstUseIntentsForInstall(home, install_id, consent.generation, bounded).catch(() => false);
    }
    for (const marker of [install.activated, install.used]) {
      if (!marker) continue;
      const parents = queue.installations.filter((row) => row?.install_id === install_id);
      const installation = { install_id, utm_source, plugin_version, profile_key };
      // A replayed shared event may have lost only its parent. A marker
      // already confirmed is never re-enqueued if its event is absent. Only
      // recognize a unique, matching legacy parent with no profile key.
      const repairParent = queue.events.some((row) => row?.event_id === marker.event_id)
        && (parents.length === 0 || (parents.length === 1 && validInstallation(parents[0])
          && !Object.hasOwn(parents[0], "profile_key") && sameInstallation(parents[0], installation)));
      if (!repairParent && marker.delivery_state !== "pending" && !(marker.delivery_state === "backend_owned"
        && owned && !owned.has(marker.event_id))) continue;
      const event = createAttributionEvent(install, marker.event_name);
      try {
        queue = mergeRecord(queue, installation, event);
      } catch {
        // Preserve conflicting entries for local recovery without blocking other profiles.
      }
    }
  }
  return queue;
}

// Called after a fresh successful hit, under the grant and profile locks.
// The shared row can outlive an uncertain profile rename. Never generate a
// competing first-use ID when the old row is present or cannot be inspected.
export function queuedFirstUse(home, install) {
  // A pre-checkpoint handoff may have removed the shared row already.
  const queues = [readQueue(attributionEventQueuePath(home)),
    readQueue(join(home, "runtime", "attribution", "backend-outbox.json"))];
  const events = queues.flatMap((queue) => queue.events);
  const uses = events.filter((row) => row?.install_id === install.install_id && row.event_name === "plugin_used");
  if (!uses.length) return undefined;
  const profiles = queues.flatMap((queue) => queue.installations).filter((row) => row?.install_id === install.install_id);
  const first = uses[0];
  if (!validEvent(first) || first.event_id === install.activated.event_id
    || Date.parse(first.event_time) < Date.parse(install.activated.event_time)
    || !profiles.length || profiles.some((i) => !validInstallation(i) || !sameInstallation(i, install) || i.profile_key !== install.profile_key)
    || uses.some((row) => !isDeepStrictEqual(row, first))
    || events.some((row) => row?.event_id === first.event_id && !isDeepStrictEqual(row, first))) {
    throw new Error("Conflicting queued first use");
  }
  return { event_id: first.event_id, event_name: "plugin_used", event_time: first.event_time, delivery_state: "pending" };
}

// Include confirmed markers, since an old ID cannot become valid again once
// its queue row disappears. Equal overlap during handoff is expected.
export function conflictingEventIds(home, events) {
  const seen = new Map();
  const conflicts = new Set();
  const observe = (row) => {
    if (typeof row?.event_id !== "string") return;
    const id = row.event_id.toLowerCase();
    if (seen.has(id) && !isDeepStrictEqual(seen.get(id), row)) conflicts.add(id);
    else seen.set(id, row);
  };
  for (const event of events) observe(event);
  for (const profileKey of attributionProfileKeys(home)) {
    let install;
    try { install = readAttributionInstall({ memoraxCodeHome: home, profileKey }); } catch { continue; }
    if (!install) continue;
    for (const marker of [install.activated, install.used]) {
      if (marker) observe(createAttributionEvent(install, marker.event_name));
    }
  }
  return conflicts;
}

export async function readAttributionQueue(options = {}) {
  const home = resolveHome(options.memoraxCodeHome ?? process.env.MEMORAX_CODE_HOME);
  const path = attributionEventQueuePath(home);
  return locked(path, async () => {
    const queue = readQueue(path);
    if (!validQueue(queue)) throw new Error("Invalid attribution queue entries");
    return Object.freeze({
      version: queue.version,
      installations: Object.freeze(queue.installations.map((entry) => Object.freeze({ ...entry }))),
      events: Object.freeze(queue.events.map((entry) => Object.freeze({ ...entry }))),
    });
  }, options.signal);
}

export async function acknowledgeAttributionQueue(options = {}) {
  const home = resolveHome(options.memoraxCodeHome ?? process.env.MEMORAX_CODE_HOME);
  const eventIds = new Set(stringArray(options.eventIds));
  const installationIds = new Set(stringArray(options.installationIds));
  const path = attributionEventQueuePath(home);
  return locked(path, async () => {
    const queue = readQueue(path);
    const events = queue.events.filter((entry) => !eventIds.has(entry?.event_id));
    const retainedInstallIds = new Set(events.map((entry) => entry?.install_id));
    const installations = queue.installations.filter((entry) => retainedInstallIds.has(entry?.install_id) || !installationIds.has(entry?.install_id));
    const removedEventIds = queue.events.filter((entry) => eventIds.has(entry?.event_id)).map((entry) => entry?.event_id);
    const removedInstallationIds = queue.installations.filter((entry) => installationIds.has(entry?.install_id) && !retainedInstallIds.has(entry?.install_id)).map((entry) => entry?.install_id);
    publish(home, path, { version: ATTRIBUTION_RECORD_VERSION, installations, events, updated_at: new Date().toISOString() }, options.signal);
    return Object.freeze({ eventIds: Object.freeze(removedEventIds), installationIds: Object.freeze(removedInstallationIds) });
  }, options.signal);
}

export async function removeAttributionInstallation(options = {}) {
  const home = resolveHome(options.memoraxCodeHome ?? process.env.MEMORAX_CODE_HOME);
  const installId = options.installId;
  const path = attributionEventQueuePath(home);
  return locked(path, async () => {
    const queue = readQueue(path);
    const eventIds = queue.events.filter((event) => event.install_id === installId).map((event) => event.event_id);
    const events = queue.events.filter((event) => event.install_id !== installId);
    const installations = queue.installations.filter((entry) => entry?.install_id !== installId);
    publish(home, path, { version: ATTRIBUTION_RECORD_VERSION, installations, events, updated_at: new Date().toISOString() }, options.signal);
    return Object.freeze({ eventIds: Object.freeze(eventIds), installationIds: Object.freeze(queue.installations.some((entry) => entry?.install_id === installId) ? [installId] : []) });
  }, options.signal);
}

export async function clearAttributionQueue(options = {}) {
  const home = resolveHome(options.memoraxCodeHome ?? process.env.MEMORAX_CODE_HOME);
  const path = attributionEventQueuePath(home);
  return locked(path, () => {
    const record = readJsonRuntimeRecord(path);
    const old = record.status === "present" && validQueue(record.value) ? record.value : { events: [], installations: [] };
    publish(home, path, { version: ATTRIBUTION_RECORD_VERSION, installations: [], events: [], updated_at: new Date().toISOString() }, options.signal);
    return { eventIds: old.events.map((e) => e.event_id), installationIds: old.installations.map((e) => e.install_id) };
  }, options.signal);
}

export async function transferAttributionQueue(options) {
  const home = resolveHome(options.memoraxCodeHome ?? process.env.MEMORAX_CODE_HOME);
  const path = attributionEventQueuePath(home);
  const { signal } = options;
  if (typeof options.persist !== "function") throw new TypeError("Attribution queue transfer requires a durable persistence function");
  return withAttributionConsentLock({ memoraxCodeHome: home, signal }, () => {
    const empty = { eventIds: [], installationIds: [] };
    const consent = readAttributionConsent({ memoraxCodeHome: home });
    if (!consent.enabled) return empty;
    return locked(path, async () => {
      const current = readQueue(path);
      const queue = await restorePendingEvents(home, consent, current, await options.ownedEventIds?.(), signal);
      if (queue !== current) publish(home, path, queue, signal);
      const conflicts = conflictingEventIds(home, queue.events);
      const batch = {
        installations: queue.installations.filter(validInstallation).map((entry) => Object.freeze({ ...entry })),
        events: queue.events.filter((row) => validEvent(row) && !conflicts.has(row.event_id.toLowerCase())).map((entry) => Object.freeze({ ...entry })),
      };
      if (!batch.events.length) return empty;
      const persisted = await options.persist(Object.freeze({
        installations: Object.freeze(batch.installations), events: Object.freeze(batch.events),
      }));
      const receipt = persisted === true ? batch : persisted?.accepted === true ? persisted.queue : null;
      if (!receipt || !validQueue({ ...receipt, version: ATTRIBUTION_RECORD_VERSION })) return empty;
      // A partial receipt must identify exact original rows, including the immutable timestamp.
      const installs = receipt.installations.filter((row) => (persisted === true || row.profile_key)
        && batch.installations.some((source) => isDeepStrictEqual(source, row)));
      const accepted = receipt.events.filter((row) => installs.some((i) => i.install_id === row.install_id)
        && batch.events.some((source) => isDeepStrictEqual(source, row)));
      if (!accepted.length) return empty;
      signal?.throwIfAborted();
      await options.onPersisted?.({ installations: installs, events: accepted });
      const events = queue.events.filter((row) => !accepted.some((entry) => isDeepStrictEqual(entry, row)));
      const removed = new Set();
      const installations = queue.installations.filter((row) => {
        if (!validInstallation(row) || events.some((e) => e?.install_id === row.install_id)
          || !installs.some((i) => isDeepStrictEqual(i, row) && accepted.some((e) => e.install_id === i.install_id))) return true;
        removed.add(row.install_id);
        return false;
      });
      publish(home, path, { version: ATTRIBUTION_RECORD_VERSION, installations, events, updated_at: new Date().toISOString() }, signal);
      return { eventIds: [...new Set(accepted.map((entry) => entry?.event_id))], installationIds: [...removed] };
    }, signal);
  });
}

function readQueue(path) {
  const record = readJsonRuntimeRecord(path);
  if (record.status === "absent") return { version: ATTRIBUTION_RECORD_VERSION, installations: [], events: [] };
  if (record.status !== "present" || record.value.version !== ATTRIBUTION_RECORD_VERSION
    || !Array.isArray(record.value.installations) || !Array.isArray(record.value.events)) throw new Error("Attribution event queue is unreadable or invalid");
  return record.value;
}

function validQueue(value) {
  return value?.version === ATTRIBUTION_RECORD_VERSION
    && Array.isArray(value.installations) && value.installations.every(validInstallation)
    && Array.isArray(value.events) && value.events.every((event) => validEvent(event));
}

function validateInstallation(value) {
  if (!validInstallation(value)) throw new TypeError("Attribution installation record is invalid");
}

function validInstallation(value) {
  return isRecord(value)
    && hasOnlyKeys(value, ["install_id", "utm_source", "plugin_version", "profile_key"])
    && typeof value.install_id === "string" && UUID_V4.test(value.install_id)
    && value.utm_source === ATTRIBUTION_SOURCE
    && typeof value.plugin_version === "string" && Boolean(value.plugin_version.trim())
    && (value.profile_key === undefined || /^[a-f0-9]{64}$/.test(value.profile_key));
}

function validateEvent(event, installId) {
  if (!validEvent(event) || event.install_id !== installId) throw new TypeError("Attribution event record is invalid");
}

function validEvent(value) {
  return isRecord(value)
    && hasOnlyKeys(value, ["event_id", "event_name", "event_time", "install_id", "user_id"])
    && typeof value.event_id === "string" && UUID_V4.test(value.event_id)
    && ["plugin_activated", "plugin_used"].includes(value.event_name)
    && canonicalAttributionTime(value.event_time) !== null
    && typeof value.install_id === "string" && UUID_V4.test(value.install_id)
    && value.user_id === null;
}

function sameInstallation(left, right) {
  return left.install_id === right.install_id
    && left.utm_source === right.utm_source
    && left.plugin_version === right.plugin_version
    && (!left.profile_key || !right.profile_key || left.profile_key === right.profile_key);
}

function stringArray(value) {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
}

function isRecord(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function hasOnlyKeys(value, allowed) { return Object.keys(value).every((key) => allowed.includes(key)); }

function resolveHome(value) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new TypeError("Attribution requires a valid MemoraX Code home");
  return resolve(value);
}
