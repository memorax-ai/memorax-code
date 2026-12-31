import { createHash, randomInt, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ensurePrivateDirectory, readJsonRuntimeRecord, writePrivateJsonRecord } from "../runtime-record.mjs";
import { ATTRIBUTION_CONSENT_VERSION, ATTRIBUTION_EVENT_DELIVERY_STATES } from "./constants.mjs";
import { canonicalAttributionTime, isInstallId, isProfileKey, locked, publish } from "./state.mjs";

export function attributionConsentPath(memoraxCodeHome) {
  return join(resolveHome(memoraxCodeHome), "runtime", "attribution", "consent.json");
}

export function withAttributionConsentLock(options, operation) {
  const home = resolveHome(options?.memoraxCodeHome ?? process.env.MEMORAX_CODE_HOME);
  return locked(attributionConsentPath(home), operation, options?.signal);
}

function recoveryPath(home) {
  return join(resolveHome(home), "runtime", "attribution", "recovery.json");
}

export function attributionHomeKey(home) {
  return createHash("sha256").update(resolveHome(home)).digest("hex");
}

export function readAttributionConsent(options = {}) {
  const home = options.memoraxCodeHome ?? process.env.MEMORAX_CODE_HOME;
  const record = readJsonRuntimeRecord(attributionConsentPath(home));
  const backup = readJsonRuntimeRecord(recoveryPath(home));
  const homeKey = attributionHomeKey(home);
  const recoverable = backup.status === "present" && validConsent(backup.value)
    && backup.value.home_key === homeKey && backup.value.enabled === false;
  // Only a grant bound to this home can enable collection. A keyless
  // development snapshot is portable, even with matching queues and bindings.
  const raw = record.status === "present" ? record.value : null;
  // Every proposal is disabled on disk, even for the R3 development
  // reader that ignores grant_pending. Only a synchronized proposal can
  // receive its matching release from the original opt-in command. Keep
  // requiring that proof for proposals made by the earlier R5 writer too.
  let primary = raw;
  if (raw?.grant_request !== undefined || raw?.enabled && raw?.grant_pending) {
    const { grant_request, grant_pending, ...candidate } = raw;
    const released = typeof raw.enabled === "boolean" && grant_pending === true
      && raw.cleanup_pending === false && isInstallId(grant_request) && !raw.instances?.length
      && recoverable && backup.value.grant_release === grant_request
      && backup.value.generation === raw.generation && backup.value.revision === raw.revision
      && !backup.value.instances?.length && isDeepStrictEqual(backup.value.revocations, raw.revocations);
    primary = released ? { ...candidate, enabled: true } : { ...candidate, enabled: false, grant_pending: true };
  }
  if (!validConsent(primary) || primary.home_key !== homeKey) primary = null;
  if (primary && !(recoverable && (backup.value.revision ?? 0) > (primary.revision ?? 0))) {
    // A staged grant is a stop even if its mirror is lost. No repair or
    // background sweep may commit it on behalf of the caller.
    if (primary.grant_pending && primary.allow_legacy && !primary.instances?.length
      && !primary.revocations?.length && !primary.unresolved?.length
      && !(recoverable && (backup.value.instances?.length || backup.value.revocations?.length || backup.value.unresolved?.length))) {
      return Object.freeze({ enabled: false, version: ATTRIBUTION_CONSENT_VERSION,
        generation: 0, revision: primary.revision, grant_pending: true });
    }
    if (recoverable && primary.enabled && primary.generation === backup.value.generation
      && backup.value.instances?.some((old) => !primary.instances?.some((row) =>
        row.install_id === old.install_id && row.profile_key === old.profile_key
        && progressRank(row) >= progressRank(old)))) {
      // Missing or rolled-back ownership can supply withdrawal evidence only.
      return Object.freeze({ ...backup.value, allow_legacy: false, cleanup_pending: true });
    }
    const pending = !recoverable || primary.revision !== backup.value.revision
      || primary.generation !== backup.value.generation
      || !isDeepStrictEqual(withdrawalInstances(primary), backup.value.instances)
      || !isDeepStrictEqual(primary.revocations, backup.value.revocations);
    if (pending) Object.defineProperty(primary, "recovery_pending", { value: true });
    return primary;
  }
  if (recoverable) {
    // An interrupted first grant has no identity or withdrawal to retire.
    // Leave genuine preview.2 input untouched for another explicit opt-in.
    // The one-time OS-user migration claim is still required on that retry.
    if (backup.value.initial_preparation === true && !backup.value.instances?.length
      && !backup.value.revocations?.length && !backup.value.unresolved?.length
      && (record.status === "absent" || primary?.generation === backup.value.generation)) {
      return Object.freeze({ enabled: false, version: ATTRIBUTION_CONSENT_VERSION,
        generation: 0, revision: backup.value.revision });
    }
    return Object.freeze({ ...backup.value, allow_legacy: false, cleanup_pending: true });
  }
  if ([record, backup].some((state) => state.status === "present" && state.value.home_key !== homeKey)) {
    return Object.freeze({ enabled: false, version: ATTRIBUTION_CONSENT_VERSION, generation: 0,
      foreign_home: true, cleanup_pending: true, allow_legacy: false, unresolved: ["consent"] });
  }
  if (record.status === "absent" && backup.status === "absent") {
    return Object.freeze({ enabled: false, version: ATTRIBUTION_CONSENT_VERSION, generation: 0 });
  }
  return Object.freeze({ enabled: false, version: ATTRIBUTION_CONSENT_VERSION,
    generation: 0, cleanup_pending: true, allow_legacy: false, unresolved: ["consent"] });
}

// Older, home-bound releases have no phase. Treat them as possibly sent.
function progressRank(row) {
  return row.phase === "reserved" ? 0 : row.phase === "writing" ? 1 : 2;
}

function withdrawalInstances(value) {
  return value.instances?.map(({ install_id, profile_key, generation, phase }) =>
    ({ install_id, profile_key, generation, ...(phase ? { phase } : {}) }));
}

function mirror(value) {
  return {
    version: value.version, revision: value.revision, home_key: value.home_key, generation: value.generation,
    enabled: false, allow_legacy: false, cleanup_pending: true, updatedAt: value.updatedAt,
    instances: withdrawalInstances(value), revocations: value.revocations, unresolved: value.unresolved,
  };
}

export class AttributionGrantNotReleasedError extends Error {
  constructor() { super("Attribution grant was not released"); }
}

export class AttributionGrantUncertainError extends Error {
  constructor() { super("Attribution grant durability uncertain"); }
}

// A storage error while acknowledging an already committed grant must
// not lead a caller to believe that collection is still disabled.
export class AttributionGrantCommittedError extends Error {
  constructor(generation) {
    super("Attribution consent is active but storage reported a later error");
    this.generation = generation;
  }
}

// Both the decision and a private copy of its stop-only mirror must be
// durable before visibility. The last rename only releases this exact
// proposal. A lost release after power loss fails closed, never open.
// The first roster write durably folds the release into the primary before
// any credential access. An interrupted private copy is an ordinary recovery
// temporary record, covered by the existing grant lock and orphan checks.
function releaseGrant(home, proposal, prepared, signal) {
  const mirror = { ...prepared, grant_release: proposal.grant_request };
  const path = recoveryPath(home);
  let replacing = false;
  const temporary = path + "." + process.pid + "." + randomUUID() + ".tmp";
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(mirror, null, 2) + "\n", "utf8");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    ensurePrivateDirectory(dirname(path), { durableBoundary: home });
    signal.throwIfAborted();
    replacing = true;
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* A stopped sweep can retry. */ }
    if (!replacing) throw error;
    // A failed rename can have taken effect. Read each record once while
    // still under the grant lock. A fail-closed status is not evidence of
    // cancellation when either of the two records could not be read.
    const primary = readJsonRuntimeRecord(attributionConsentPath(home));
    const backup = readJsonRuntimeRecord(path);
    const matches = (record, expected) => record.status === "present"
      && isDeepStrictEqual(record.value, JSON.parse(JSON.stringify(expected)));
    if (matches(primary, proposal)) {
      if (matches(backup, mirror)) throw new AttributionGrantCommittedError(proposal.generation);
      if (matches(backup, prepared)) throw new AttributionGrantNotReleasedError();
    }
    throw new AttributionGrantUncertainError();
  }
}

function save(options, value, request) {
  const home = resolveHome(options.memoraxCodeHome ?? process.env.MEMORAX_CODE_HOME);
  const next = { ...value, revision: (value.revision ?? 0) + 1, home_key: attributionHomeKey(home), updatedAt: new Date().toISOString() };
  delete next.grant_pending;
  if (!next.enabled) next.instances = withdrawalInstances(next);
  if (!validConsent(next)) throw new Error("Invalid attribution control state");
  if (request) {
    // Both preparation writes are non-authorizing, including after a
    // visible rename with an uncertain directory sync. A stop never takes
    // this path. Retain outstanding withdrawals across an interrupted grant.
    const prepared = next.allow_legacy ? { ...mirror(next), initial_preparation: true } : mirror(next);
    const staged = { ...next, enabled: false, grant_pending: true };
    const path = attributionConsentPath(home);
    const scope = options.signal ?? new AbortController().signal;
    publish(home, recoveryPath(home), prepared, scope);
    publish(home, path, staged, scope);
    scope.throwIfAborted();
    const settings = { durableBoundary: home, directoryScope: scope };
    const proposal = { ...staged, grant_request: request };
    // Never expose a bare enabled flag before a verified release. The
    // R3 development Hook sees a stop until the first normal roster write.
    if (writePrivateJsonRecord(path, proposal, settings).durability !== "confirmed") {
      let restored;
      try { restored = writePrivateJsonRecord(path, staged, settings); }
      catch { throw new AttributionGrantUncertainError(); }
      if (restored.durability !== "confirmed") throw new AttributionGrantUncertainError();
      throw new Error("Attribution grant durability unconfirmed");
    }
    releaseGrant(home, proposal, prepared, scope);
  } else {
    // Stops must be visible first even when the recovery directory is failing.
    publish(home, attributionConsentPath(home), next, options.signal);
    publish(home, recoveryPath(home), mirror(next), options.signal);
  }
  return Object.freeze(next);
}

// Call with the grant lock held. Repair a lagging mirror before using a
// credential, even when the primary already contains the reservation.
// A stopped home also repairs a lost acknowledgement before its next sweep.
export function ensureAttributionRecovery(options) {
  const current = readAttributionConsent(options);
  if (!current.recovery_pending || !current.home_key) return current;
  const home = resolveHome(options.memoraxCodeHome ?? process.env.MEMORAX_CODE_HOME);
  publish(home, recoveryPath(home), mirror(current), options.signal);
  return readAttributionConsent(options);
}

export function setAttributionConsent(enabled, options = {}) {
  if (typeof enabled !== "boolean") throw new TypeError("Attribution consent must be a boolean");
  let committedGeneration;
  return withAttributionConsentLock(options, () => {
    const old = readAttributionConsent(options);
    if (enabled && old.cleanup_pending) throw new Error("Attribution cleanup incomplete");
    if (old.enabled === enabled) return enabled ? ensureAttributionRecovery(options) : old;
    // A lost consent file must not reset the grant to the first installation's generation.
    const next = {
      ...old, enabled,
      generation: enabled ? randomInt(1, 2 ** 47) : old.generation,
      allow_legacy: enabled && old.generation === 0 && old.allow_legacy !== false,
      cleanup_pending: !enabled,
    };
    if (!enabled) return save(options, next);
    const grant = save(options, next, randomUUID());
    committedGeneration = grant.generation;
    return grant;
  }).catch((error) => {
    // A failure releasing the lock can follow a successful operation, or
    // wrap an earlier error with the more specific publication outcome.
    if (committedGeneration !== undefined) throw new AttributionGrantCommittedError(committedGeneration);
    if (error?.code === "JSON_FILE_LOCK_RELEASE_FAILED" && (
      error.cause instanceof AttributionGrantCommittedError
      || error.cause instanceof AttributionGrantNotReleasedError
      || error.cause instanceof AttributionGrantUncertainError
    )) throw error.cause;
    throw error;
  });
}

// The caller already holds the consent lock. Keep an independent roster for
// recovery when a profile or an entire queue cannot be read at withdrawal.
export function rememberAttributionInstance(options, install, phase) {
  // The secure writer may only advance a fully mirrored reservation.
  // A repair belongs to the earlier reservation step, before driver I/O.
  const current = phase === "writing" ? readAttributionConsent(options) : ensureAttributionRecovery(options);
  if (!current.enabled || current.recovery_pending || current.generation !== install.consent_generation
    || current.revocations?.some((entry) => entry.install_id === install.install_id)) {
    throw new Error("Inactive attribution instance");
  }
  const instances = current.instances ?? [];
  const existing = instances.find((entry) => entry.install_id === install.install_id || entry.profile_key === install.profile_key);
  if (existing) {
    if (existing.install_id !== install.install_id || existing.profile_key !== install.profile_key
      || existing.generation !== current.generation) throw new Error("Attribution profile conflict");
    if (!phase) return current;
    if (phase === "writing" && progressRank(existing) > 1) throw new Error("Cannot replace a published credential");
    if (progressRank(existing) >= progressRank({ phase })) return current;
    return save(options, { ...current, instances: instances.map((row) => row === existing ? { ...row, phase } : row) });
  }
  if (phase || install.installation_status !== "initializing" || install.credential_state !== "not_started") {
    throw new Error("Unverified attribution reservation");
  }
  return save(options, { ...current, instances: [...instances, {
    install_id: install.install_id, profile_key: install.profile_key, generation: current.generation, phase: "reserved",
  }] });
}

// Each call is serialized by the grant lock. The checkpoint belongs only
// to the active primary, never to the withdrawal mirror or the wire format.
function instanceForUse(consent, install) {
  if (!consent.enabled || consent.home_key !== install.home_key || consent.generation !== install.consent_generation) return;
  return consent.instances?.find((row) => row.install_id === install.install_id && row.profile_key === install.profile_key);
}

// Wall time can move backwards between activation and a successful search.
// Bind that exception to both original events in this home and generation.
// This local consistency check never becomes an outbound event field.
function clockBinding(install, first) {
  return createHash("sha256").update(JSON.stringify([
    install.home_key, install.consent_generation, install.profile_key, install.install_id,
    install.activated.event_id, install.activated.event_time, first.event_id, first.event_time,
  ])).digest("hex");
}

function verifyFirstUse(install, first, corroborated) {
  const marker = install.used;
  if (!isInstallId(first?.event_id) || first.event_id.toLowerCase() === install.activated.event_id.toLowerCase()
    || !canonicalAttributionTime(first.event_time)
    || !ATTRIBUTION_EVENT_DELIVERY_STATES.includes(first.delivery_state) || install.installation_status === "initializing"
    || marker && (marker.event_name !== "plugin_used" || marker.event_id !== first.event_id || marker.event_time !== first.event_time)
    || (first.clock_binding !== undefined ? first.clock_binding !== clockBinding(install, first)
      : Date.parse(first.event_time) < Date.parse(install.activated.event_time) && !corroborated)) {
    throw new Error("Conflicting attribution first use");
  }
}

export function restoreAttributionUse(consent, install) {
  const owner = instanceForUse(consent, install);
  const first = owner?.first_use;
  const marker = install.used;
  if (first === undefined) {
    if (owner && marker) verifyFirstUse(install, marker, false);
    return install;
  }
  // Pre-upgrade early timestamps require the matching profile marker too.
  verifyFirstUse(install, first, !!marker);
  const states = ATTRIBUTION_EVENT_DELIVERY_STATES;
  if (marker && states.indexOf(marker.delivery_state) >= states.indexOf(first.delivery_state)) return install;
  return { ...install, used: { event_name: "plugin_used", event_id: first.event_id,
    event_time: first.event_time, delivery_state: first.delivery_state } };
}

export function rememberAttributionUse(options, install, createdHere = false) {
  const current = readAttributionConsent(options);
  const owner = instanceForUse(current, install);
  if (!owner || !install.used || owner.first_use !== undefined && restoreAttributionUse(current, install) !== install) {
    throw new Error("Unverified attribution first use");
  }
  const { event_id, event_time, delivery_state } = install.used;
  const first = { event_id, event_time, delivery_state };
  if (Date.parse(event_time) < Date.parse(install.activated.event_time)
    && (owner.first_use || createdHere && delivery_state === "pending")) {
    first.clock_binding = clockBinding(install, first);
  }
  verifyFirstUse(install, first, false);
  if (isDeepStrictEqual(owner.first_use, first)) return;
  const home = resolveHome(options.memoraxCodeHome ?? process.env.MEMORAX_CODE_HOME);
  // This write changes no control or withdrawal data. Keep the control
  // revision shared with recovery.json and strip the marker on the first stop.
  const instances = current.instances.map((row) => row === owner ? { ...row, first_use: first } : row);
  publish(home, attributionConsentPath(home), { ...current, instances }, options.signal);
}

// A pre-upgrade stop can coexist with an active, later grant. Give old
// entries a local withdrawal identity without stopping that later grant.
// Generation zero denotes an earlier, unknown generation, never the new one.
export function upgradeAttributionWithdrawals(options) {
  return withAttributionConsentLock(options, () => {
    const current = readAttributionConsent(options);
    if (!current.revocations?.some((entry) => !entry.withdrawal_id || entry.generation === undefined)) return;
    const revocations = current.revocations.map((entry) => entry.withdrawal_id && entry.generation !== undefined
      ? entry : { install_id: entry.install_id, queued_at: entry.queued_at,
        withdrawal_id: randomUUID(), generation: entry.generation ?? (current.enabled ? 0 : current.generation) });
    save(options, { ...current, revocations });
  });
}

export function disableAttributionConsent(options, prepareRevocation, afterPersist) {
  return withAttributionConsentLock(options, async () => {
    let current;
    try { current = readAttributionConsent(options); }
    catch {
      current = { version: ATTRIBUTION_CONSENT_VERSION, generation: 0, unresolved: ["consent"] };
    }
    if (current.foreign_home) throw new Error("Cannot verify attribution home ownership");
    const previousStop = !current.enabled && current.updatedAt && current.cleanup_pending === undefined;
    if (options.resumeOnly && !current.cleanup_pending && !previousStop
      && !(current.generation === 0 && !current.enabled && options.recoverLostGrant)) {
      return Object.freeze({ consent: current, installIds: Object.freeze([]) });
    }
    const stopped = save(options, { ...current, enabled: false, allow_legacy: false, cleanup_pending: true });
    // Everything after the stop is replayable, including a crash before enumeration.
    const result = await prepareRevocation(stopped);
    const ids = Array.isArray(result) ? result : result.installIds;
    const unresolved = new Set([...(stopped.unresolved ?? []), ...(result.unresolved ?? [])]);
    const revocations = new Map((stopped.revocations ?? []).map((entry) => [
      entry.install_id, { ...entry, generation: entry.generation ?? stopped.generation,
        withdrawal_id: entry.withdrawal_id ?? randomUUID() },
    ]));
    const known = new Set([...(stopped.instances ?? []).map((entry) => entry.install_id), ...ids]);
    for (const installId of known) {
      if (!isInstallId(installId)) throw new Error("Invalid attribution revocation");
      unresolved.delete(installId);
      if (result.neverStarted?.includes(installId)) continue;
      if (!revocations.has(installId)) {
        const entry = { install_id: installId, generation: stopped.generation,
          queued_at: new Date().toISOString(), withdrawal_id: randomUUID() };
        if (result.localOnly?.includes(installId)) entry.local_only = receiptKey(entry, "unpublished");
        revocations.set(installId, entry);
      }
    }
    const credential_issues = (stopped.credential_issues ?? []).filter((entry) => revocations.has(entry.install_id));
    const captured = save(options, {
      ...stopped, credential_issues, revocations: [...revocations.values()], unresolved: [...unresolved], instances: [],
    });
    await afterPersist?.(captured, stopped);
    const consent = save(options, { ...captured, cleanup_pending: false });
    return Object.freeze({ consent, installIds: Object.freeze([...known]) });
  });
}

function receiptKey(entry, purpose = "confirmed") {
  return createHash("sha256").update(JSON.stringify([
    purpose, entry.install_id, entry.generation, entry.queued_at, entry.withdrawal_id,
  ])).digest("hex");
}

export function isUnpublishedWithdrawal(entry) {
  return isInstallId(entry.withdrawal_id) && entry.local_only === receiptKey(entry, "unpublished");
}

export function hasRevocationReceipt(entry) {
  return isInstallId(entry.withdrawal_id) && entry.receipt === receiptKey(entry);
}

// Only called under the consent lock after checking the current withdrawal.
// A list of installation IDs in a queue cannot manufacture an acknowledgement.
export function recordRevocationReceipt(options, entry) {
  const current = readAttributionConsent(options);
  const matches = (row) => receiptKey(row) === receiptKey(entry);
  if (!current.revocations?.some(matches) || !isInstallId(entry.withdrawal_id)) {
    throw new Error("Invalid withdrawal context");
  }
  save(options, {
    ...current,
    revocations: current.revocations.map((row) => matches(row) ? { ...row, receipt: receiptKey(row) } : row),
  });
}

export function acknowledgeAttributionRevocation(installIds, options = {}) {
  return withAttributionConsentLock(options, () => {
    const current = readAttributionConsent(options);
    const acknowledged = new Set(installIds);
    const revocations = (current.revocations ?? []).filter((item) =>
      !acknowledged.has(item.install_id) || !hasRevocationReceipt(item)
        || item.withdrawal_id !== options.withdrawalId || item.generation !== options.generation);
    if (revocations.length === current.revocations?.length) return false;
    const credential_issues = (current.credential_issues ?? []).filter((item) => !acknowledged.has(item.install_id));
    save(options, { ...current, revocations, credential_issues });
    return true;
  });
}

export function setCredentialIssue(options, installId, reason) {
  return withAttributionConsentLock(options, () => {
    const current = readAttributionConsent(options);
    const previous = current.credential_issues ?? [];
    if (previous.find((entry) => entry.install_id === installId)?.reason === reason) return;
    const issues = previous.filter((entry) => entry.install_id !== installId);
    if (reason) {
      if (![...(current.instances ?? []), ...(current.revocations ?? [])].some((entry) => entry.install_id === installId)) return;
      issues.push({ install_id: installId, reason });
    }
    save(options, { ...current, credential_issues: issues });
  });
}

function validConsent(value) {
  return value?.version === ATTRIBUTION_CONSENT_VERSION && typeof value.enabled === "boolean"
    && Number.isSafeInteger(value.generation) && value.generation >= (value.enabled ? 1 : 0)
    && (value.revision === undefined || Number.isSafeInteger(value.revision) && value.revision > 0)
    && (value.home_key === undefined || isProfileKey(value.home_key))
    && (value.grant_pending === undefined || value.grant_pending === true && !value.enabled && !value.instances?.length)
    && (value.allow_legacy === undefined || typeof value.allow_legacy === "boolean")
    && (value.cleanup_pending === undefined || typeof value.cleanup_pending === "boolean" && !(value.enabled && value.cleanup_pending))
    && (value.instances === undefined || Array.isArray(value.instances) && value.instances.every((item) =>
      isInstallId(item?.install_id) && isProfileKey(item.profile_key) && item.generation === value.generation
      && (item.phase === undefined || ["reserved", "writing", "publishable"].includes(item.phase))))
    && (value.unresolved === undefined || Array.isArray(value.unresolved) && value.unresolved.every((key) =>
      isProfileKey(key) || isInstallId(key) || ["consent", "profiles", "shared", "backend", "bindings"].includes(key)))
    && (value.credential_issues === undefined || Array.isArray(value.credential_issues) && value.credential_issues.every((item) =>
      isInstallId(item?.install_id) && ["missing", "unavailable", "rejected"].includes(item.reason)))
    && (value.revocations === undefined || Array.isArray(value.revocations) && value.revocations.every((entry) =>
      isInstallId(entry?.install_id) && (entry.generation === undefined || Number.isSafeInteger(entry.generation))
      && (entry.withdrawal_id === undefined || isInstallId(entry.withdrawal_id))
      && (entry.local_only === undefined || isProfileKey(entry.local_only))
      && typeof entry.queued_at === "string" && Number.isFinite(Date.parse(entry.queued_at))))
    && typeof value.updatedAt === "string" && Number.isFinite(Date.parse(value.updatedAt));
}

function resolveHome(value) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new TypeError("Invalid attribution home");
  return resolve(value);
}
