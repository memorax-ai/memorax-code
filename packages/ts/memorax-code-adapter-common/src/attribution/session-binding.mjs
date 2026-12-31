import { createHash, randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { prepareRecordDirectory, readJsonRuntimeRecord } from "../runtime-record.mjs";
import { ATTRIBUTION_CLIENT, ATTRIBUTION_RECORD_VERSION } from "./constants.mjs";
import { readAttributionConsent, withAttributionConsentLock } from "./consent.mjs";
import { isActiveInstall, isOwnedInstall, readAttributionIdentity, readAttributionInstall } from "./install-identity.mjs";
import { isInstallId, isProfileKey, locked, publish } from "./state.mjs";

export function attributionSessionBindingsPath(memoraxCodeHome) {
  return join(resolveHome(memoraxCodeHome), "runtime", "attribution", "session-bindings.json");
}

class UnavailableBindingIdentity extends Error {}

export async function bindAttributionSession({ memoraxCodeHome, client = ATTRIBUTION_CLIENT, sessionId, profileKey, installId, signal, allowInitializing = false }) {
  if (!validSession(sessionId) || client !== ATTRIBUTION_CLIENT || !isProfileKey(profileKey) || !isInstallId(installId)) {
    throw new TypeError("Attribution session binding is invalid");
  }
  const home = resolveHome(memoraxCodeHome);
  const path = attributionSessionBindingsPath(home);
  const options = { memoraxCodeHome: home, profileKey, signal };
  const same = (entry) => entry.session_id === sessionId && entry.profile_key === profileKey;
  const select = (state, consent) => {
    const existing = state.bindings.filter(same);
    if (!state.invalid && existing.length === 1 && existing[0].install_id === installId
      && existing[0].generation === consent.generation) return Object.freeze(existing[0]);
  };
  const identity = () => {
    signal?.throwIfAborted();
    const { consent, install: current } = readAttributionIdentity(options);
    const initializing = allowInitializing && !consent.recovery_pending
      && current?.installation_status === "initializing" && isOwnedInstall(consent, current);
    if ((!isActiveInstall(consent, current) && !initializing) || current.install_id !== installId) {
      throw new UnavailableBindingIdentity("Inactive attribution session");
    }
    return { consent, initializing };
  };
  // A previously published bridge needs no rewrite. In particular, a writer
  // for another session cannot suppress this Hook's independent environment.
  const previous = () => {
    const prior = readAttributionBindings(home);
    if (!prior.invalid && prior.bindings.some(same)) return select(prior, identity().consent);
  };
  const bind = () => locked(path, () => {
    // Verify again after acquiring the binding lock. A stop may have
    // cleared the old generation while this Hook waited.
    const { consent, initializing } = identity();
    const state = readAttributionBindings(home);
    if (state.invalid) return undefined;
    const existing = select(state, consent);
    if (existing) return existing;
    const binding = {
      client, session_id: sessionId, profile_key: profileKey, install_id: installId,
      generation: consent.generation, binding_id: randomUUID(),
      ...(initializing ? { provisional: true } : {}),
    };
    binding.key = bindingKey(binding);
    const bindings = [...state.legacy.filter((entry) => !same(entry)), ...state.bindings.filter((entry) => !same(entry)), binding];
    publish(home, path, { version: ATTRIBUTION_RECORD_VERSION, bindings }, signal);
    return Object.freeze(binding);
  }, signal);
  // Early publication can race the two ownership writes. Retry an
  // inconsistent identity once, outside the binding lock. Keep the same
  // signal and the global grant -> binding order. Never retry a write.
  try {
    const existing = previous();
    if (existing) return existing;
    if (allowInitializing) {
      // Sync the private directory chain before contending for the binding
      // lock. The writer re-checks both the identity and the directory chain
      // inside the lock and still syncs every file and published rename.
      signal?.throwIfAborted();
      if (signal) prepareRecordDirectory(dirname(path), { durableBoundary: home, directoryScope: signal });
      return await bind();
    }
  } catch (error) {
    if (!(error instanceof UnavailableBindingIdentity)) throw error;
  }
  return withAttributionConsentLock(options, () => previous() ?? bind());
}

export async function clearAttributionSessions(memoraxCodeHome, signal) {
  const home = resolveHome(memoraxCodeHome);
  const path = attributionSessionBindingsPath(home);
  await locked(path, () => publish(home, path, { version: ATTRIBUTION_RECORD_VERSION, bindings: [] }, signal), signal);
}

export async function resolveAttributionSession({ memoraxCodeHome, client = ATTRIBUTION_CLIENT, sessionId, signal, allowInitializing = false }) {
  const missing = Object.freeze({ status: "missing" });
  if (!validSession(sessionId) || client !== ATTRIBUTION_CLIENT) return missing;
  const home = resolveHome(memoraxCodeHome);
  const changing = Symbol("changing");
  const lookup = () => locked(attributionSessionBindingsPath(home), () => {
    const consent = readAttributionConsent({ memoraxCodeHome: home });
    if (consent.recovery_pending || !consent.enabled && consent.cleanup_pending) return changing;
    if (!consent.enabled) return missing;
    const state = readAttributionBindings(home);
    if (state.invalid) return missing;
    const matches = state.bindings.filter((entry) => entry.session_id === sessionId && entry.generation === consent.generation);
    if (!matches.length) return missing;
    if (matches.length !== 1) return Object.freeze({ status: "ambiguous" });
    const binding = matches[0];
    const install = readAttributionInstall({ memoraxCodeHome: home, profileKey: binding.profile_key });
    const initializing = allowInitializing && !consent.recovery_pending && install?.installation_status === "initializing" && isOwnedInstall(consent, install);
    if ((!isActiveInstall(consent, install) && !initializing) || install.install_id !== binding.install_id) return missing;
    return Object.freeze({
      status: "matched", profileKey: binding.profile_key, installId: binding.install_id,
      generation: binding.generation, bindingId: binding.binding_id,
      ...(initializing ? { initializing: true } : {}),
    });
  }, signal);
  const result = await lookup();
  if (result !== changing) return result;
  // Only the initial CLI snapshot opts in. Commit-time callers already
  // hold the grant lock and must not re-enter it.
  if (!allowInitializing) return missing;
  const current = await withAttributionConsentLock({ memoraxCodeHome: home, signal }, lookup);
  return current === changing ? missing : current;
}

export function readAttributionBindings(home) {
  const record = readJsonRuntimeRecord(attributionSessionBindingsPath(home));
  if (record.status === "absent") return { bindings: [], legacy: [], invalid: false };
  if (record.status !== "present" || record.value.version !== ATTRIBUTION_RECORD_VERSION || !Array.isArray(record.value.bindings)) {
    throw new Error("Invalid attribution bindings");
  }
  const bindings = record.value.bindings.filter((entry) =>
    entry?.client === ATTRIBUTION_CLIENT && validSession(entry.session_id) && isProfileKey(entry.profile_key)
    && isInstallId(entry.install_id) && isInstallId(entry.binding_id) && Number.isSafeInteger(entry.generation)
    && entry.generation > 0 && (entry.provisional === undefined || entry.provisional === true) && entry.key === bindingKey(entry));
  // Pre-bridge bindings may corroborate a withdrawal only. They cannot
  // authorize a search, and a new Hook always creates a fresh binding.
  const legacy = record.value.bindings.filter((entry) =>
    entry?.client === ATTRIBUTION_CLIENT && validSession(entry.session_id) && isProfileKey(entry.profile_key)
    && isInstallId(entry.install_id) && entry.binding_id === undefined && entry.generation === undefined
    && entry.key === createHash("sha256").update([entry.client, entry.session_id, entry.profile_key].join("\0")).digest("hex"));
  return { bindings, legacy, invalid: bindings.length + legacy.length !== record.value.bindings.length };
}

function bindingKey(entry) {
  return createHash("sha256").update([
    entry.client, entry.session_id, entry.profile_key, entry.install_id, entry.generation, entry.binding_id,
    ...(entry.provisional === true ? ["provisional"] : []),
  ].join("\0")).digest("hex");
}

function validSession(value) {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value);
}

function resolveHome(value) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new TypeError("Invalid attribution home");
  return resolve(value);
}
