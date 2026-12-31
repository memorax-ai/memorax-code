import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { localBackendRecoveryArguments, resolveBackendConnection } from "../backend-connection.mjs";
import { postBackendCommand } from "../backend-command.mjs";
import { enqueueAttribution, ensureQueuedAttributionInstall, queuedFirstUse } from "./event-queue.mjs";
import { attributionConsentPath, readAttributionConsent, withAttributionConsentLock } from "./consent.mjs";
import { attributionSessionBindingsPath, bindAttributionSession, readAttributionBindings, resolveAttributionSession } from "./session-binding.mjs";
import { locked } from "./state.mjs";
import {
  firstUseTime, inspectFirstUseIntent, persistFirstUseIntent, readFirstUseIntents,
  firstUseIntentPath, removeFirstUseIntentsForInstall, selectFirstUse, needsWakeAfterGrant,
} from "./first-use-intent.mjs";
import {
  attributionInstallPath, createAttributionEvent, isActiveInstall, isOwnedInstall, readAttributionInstall, reconcileAttributionInstall, updateAttributionInstall,
} from "./install-identity.mjs";

// The memory Hook has a 20 s host deadline. Reserve at most 5% for attribution.
// A suspended driver may finish later, but every state transition checks this signal.
function budget(milliseconds, operation) {
  const timer = new AbortController();
  const limit = setTimeout(() => timer.abort(), milliseconds);
  const cancelled = new Promise((_, reject) => {
    timer.signal.addEventListener("abort", () => reject(new Error("Attribution deadline exceeded")), { once: true });
  });
  return Promise.race([operation(timer.signal), cancelled]).finally(() => clearTimeout(limit));
}

export function recordWorkBuddyActivation(options) {
  const deadline = performance.now() + 1000;
  return budget(1000, async (signal) => {
    const remaining = () => {
      signal.throwIfAborted();
      const left = deadline - performance.now();
      if (left <= 0) throw new Error("Attribution deadline exceeded");
      return left;
    };
    const { memoraxCodeHome, sessionId } = options;
    let binding;
    const bind = async ({ profileKey, install }, allowInitializing) => {
      if (!sessionId || binding) return;
      const value = await bindAttributionSession({
        memoraxCodeHome, sessionId, profileKey, installId: install.install_id, signal, allowInitializing,
      });
      if (!value) return;
      remaining();
      binding = value;
      await options.onBinding?.(value.binding_id);
      remaining();
    };
    const { result, queuedActivation } = await ensureQueuedAttributionInstall({
      ...options, signal,
      // All provisional bindings need the durable reservation. The creator
      // also waits for its secure read. Only active profiles can deliver.
      onCredentialReady: options.onBinding ? (ready) => bind(ready, true) : undefined,
    });
    remaining();
    if (!result.enabled) return result;
    await bind(result, result.initializing === true);
    if (result.initializing) return { ...result, bindingId: binding?.binding_id };
    const installation = installationPayload(result.install);
    const pending = [result.install.activated, result.install.used].filter((marker) => marker?.delivery_state === "pending");
    for (const marker of pending) {
      if (marker.event_name === "plugin_activated" && marker.event_id === queuedActivation) continue;
      const event = createAttributionEvent(result.install, marker.event_name);
      await enqueueAttribution({ memoraxCodeHome, installation, event, signal });
    }
    if (pending.length) {
      // The wake is a hint. Reserve time for the return path even if an
      // older Backend ignores Prefer and waits for a full transfer.
      const timeoutMs = Math.min(180, Math.floor(remaining() * 0.75));
      if (timeoutMs > 0) await notifyAttributionBackend(memoraxCodeHome, signal, timeoutMs, true);
    }
    if (binding) await recoverPendingAttributionFirstUse({
      memoraxCodeHome, profileKey: result.profileKey, installId: result.install.install_id,
      generation: result.install.consent_generation, sessionId, bindingId: binding.binding_id, currentSessionId: sessionId, signal,
    });
    remaining();
    return { ...result, bindingId: binding?.binding_id };
  });
}

export function bindWorkBuddySession(options) {
  return recordWorkBuddyActivation(options);
}

export async function queueWorkBuddyEvent({ memoraxCodeHome, install, event, signal }) {
  await enqueueAttribution({ memoraxCodeHome, installation: installationPayload(install), event, signal });
  await wakeAttributionBackend(memoraxCodeHome, signal);
}

export async function recordWorkBuddyFirstUse(snapshot) {
  const deadline = performance.now() + 330;
  const eventTime = firstUseTime(snapshot.firstUseAt);
  const captured = Boolean(snapshot.pendingEventId);
  if (!captured) snapshot = { ...snapshot, pendingEventId: randomUUID() };
  const home = snapshot.memoraxCodeHome;
  const grantBusy = home && existsSync(attributionConsentPath(home) + ".lock");
  const operation = new AbortController();
  const { signal } = operation;
  // Leave time for durable publication and a bounded local wake. Lock
  // observations affect scheduling only and never confer identity.
  const reserve = setTimeout(() => operation.abort(), grantBusy ? 170 : 240);
  try {
    if (snapshot.status === "deferred") {
      await preserveLaterFirstUseIntent(snapshot, eventTime, signal);
      return null;
    }
    if (snapshot.status === "matched" && snapshot.homeKey) {
      const journalBusy = existsSync(firstUseIntentPath(home) + ".lock");
      // With no older evidence to reconcile, a busy journal needs only a
      // single independent publication. The scan verifies the binding.
      const profileBusy = existsSync(attributionInstallPath(home, snapshot.profileKey) + ".lock");
      if ((profileBusy || journalBusy) && (grantBusy || readFirstUseIntents(home).length === 0)
        && await preserveLaterFirstUseIntent(snapshot, eventTime, signal)) return null;
      // Capture before waiting: the next owner of the grant may be the
      // Backend. Never redo this write on a timeout after durable staging.
      if (grantBusy && await preserveLaterFirstUseIntent(snapshot, eventTime, signal, false)) {
        // A staged hit has a durable ID. Let the Backend promote it exactly
        // once, after the grant writer finishes, instead of re-publishing
        // the same evidence to the roster, profile and outbox here.
        const wake = await needsWakeAfterGrant(snapshot, operation);
        const remaining = Math.floor(deadline - performance.now());
        if (wake && remaining > 0) await notifyAttributionBackend(home, AbortSignal.timeout(remaining), Math.min(remaining, 50));
        return null;
      }
    }
    if (!captured) {
      const recovered = await recoverPendingAttributionFirstUse({
        memoraxCodeHome: home, profileKey: snapshot.profileKey,
        installId: snapshot.installId, generation: snapshot.generation, signal,
        currentSessionId: snapshot.sessionId, hitTime: eventTime,
        record: (intent) => recordFirstUseWithSignal({ ...snapshot,
          sessionId: intent.session_id, bindingId: intent.binding_id,
          firstUseAt: intent.event_time, pendingEventId: intent.event_id,
        }, firstUseTime(intent.event_time), signal, true),
      });
      // A null result still needs verification. A hit from another session
      // must survive too, but may never displace earlier valid evidence.
      if (recovered !== undefined) {
        if (!recovered) await preserveLaterFirstUseIntent(snapshot, eventTime, signal);
        return recovered;
      }
    }
    return await recordFirstUseWithSignal(snapshot, eventTime, signal);
  } catch (error) {
    if (!snapshot.profileKey || !snapshot.installId || !snapshot.generation || !snapshot.bindingId) throw error;
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw error;
    await preserveLaterFirstUseIntent(snapshot, eventTime, AbortSignal.timeout(remaining));
    return null;
  } finally { clearTimeout(reserve); }
}

async function recordFirstUseWithSignal(snapshot, eventTime, signal, recovering = false) {
  const { memoraxCodeHome, profileKey, sessionId, installId, generation, bindingId } = snapshot;
  if (!sessionId || !bindingId || !installId) return null;
  const options = { memoraxCodeHome, profileKey, signal };
  // A bridge can be published after the reservation and before the secure
  // credential save. Preserve a verified search hit until that same install
  // becomes active, instead of treating the initializing window as missing.
  try {
    const consent = readAttributionConsent(options);
    const install = readAttributionInstall(options);
    if (consent.enabled && consent.generation === generation && install?.install_id === installId
      && install.installation_status === "initializing" && isOwnedInstall(consent, install)) {
      await preserveLaterFirstUseIntent({ ...snapshot, homeKey: install.home_key, activationPending: true }, eventTime, signal);
      return null;
    }
  } catch { return null; }
  const updated = await withAttributionConsentLock(options, async () => {
    const consent = readAttributionConsent(options);
    if (!consent.enabled || consent.generation !== generation) return null;
    const current = await resolveAttributionSession({ ...options, sessionId });
    if (current.status !== "matched" || current.installId !== installId || current.bindingId !== bindingId
      || current.generation !== generation || current.profileKey !== profileKey) return null;
    const owner = consent.instances?.find((entry) => entry.install_id === installId && entry.profile_key === profileKey);
    // A durable receipt prevents a second submission, but the local profile
    // may have rolled back. Reconcile its marker before returning.
    if (owner?.first_use && owner.first_use.delivery_state !== "pending") {
      return reconcileAttributionInstall(options);
    }
    // A provisional binding can be published without the grant lock. Keep
    // its lock until the profile update is durable, and recheck after waiting.
    return locked(attributionSessionBindingsPath(memoraxCodeHome), () => {
      const bindings = readAttributionBindings(memoraxCodeHome);
      const matches = bindings.bindings.filter((row) => row.session_id === sessionId && row.generation === generation);
      if (bindings.invalid || matches.length !== 1 || matches[0].binding_id !== bindingId
        || matches[0].profile_key !== profileKey || matches[0].install_id !== installId) return null;
      return updateAttributionInstall(options, (install) => {
        if (install.install_id !== installId || !isActiveInstall(consent, install)) throw new Error("Inactive attribution session");
        const queued = !install.used ? queuedFirstUse(memoraxCodeHome, install) : undefined;
        const hit = recovering ? undefined : { event_time: eventTime, event_id: snapshot.pendingEventId };
        return selectFirstUse(options, consent, install, queued, hit);
      });
    }, signal);
  });
  if (updated?.used?.delivery_state !== "pending") return null;
  const event = createAttributionEvent(updated, "plugin_used");
  await queueWorkBuddyEvent({ memoraxCodeHome, install: updated, event, signal });
  return event;
}

// Read complete, atomically published journals without waiting for a compactor.
// The first-use commit rechecks the earliest candidate under the grant lock.
// Cleanup belongs to the Backend scan, never to an unawaited CLI task.
async function recoverPendingAttributionFirstUse(options) {
  const { memoraxCodeHome, profileKey, installId, generation, signal } = options;
  if (!memoraxCodeHome || !profileKey || !installId || !generation) return undefined;
  const home = resolve(memoraxCodeHome);
  let intent;
  try {
    const rows = readFirstUseIntents(home).filter((row) => row.profile_key === profileKey
      && row.install_id === installId && row.generation === generation);
    if (!rows.length) return undefined;
    const consent = readAttributionConsent({ memoraxCodeHome: home });
    for (const row of rows) {
      const result = inspectFirstUseIntent(home, consent, row);
      if (result.status === "unknown") return null;
      if (result.status === "recoverable") {
        intent = row;
        break;
      }
    }
  } catch { return null; }
  if (!intent || options.hitTime && Date.parse(options.hitTime) < Date.parse(intent.event_time)) return undefined;
  // The original hit for this same session already has a durable record.
  // A busy writer owns it until a later scan can safely finish the handoff.
  if (intent.session_id === options.currentSessionId && existsSync(firstUseIntentPath(home) + ".lock")) return null;
  const event = options.record ? await options.record(intent) : await recordFirstUseWithSignal({
    memoraxCodeHome: home, profileKey, installId, generation, sessionId: intent.session_id,
    bindingId: intent.binding_id, pendingEventId: intent.event_id,
  }, firstUseTime(intent.event_time), signal, true);
  if (event) {
    await removeFirstUseIntentsForInstall(home, installId, generation, signal).catch(() => false);
  }
  return event;
}

async function preserveLaterFirstUseIntent(snapshot, eventTime, signal, wake = true) {
  const stored = await persistFirstUseIntent({
    ...snapshot, firstUseAt: eventTime,
    activationPending: snapshot.activationPending === true || snapshot.initializing === true,
  }, signal).catch(() => false);
  // A single hit may be the last interaction with this installation.
  // Only signal local work after publication. The Backend verifies the
  // grant and binding independently, even when a snapshot timed out.
  if (stored && wake && !signal.aborted) await notifyAttributionBackend(snapshot.memoraxCodeHome, signal, 50);
  return stored;
}

function installationPayload({ install_id, utm_source, plugin_version, profile_key }) {
  return Object.freeze({ install_id, utm_source, plugin_version, profile_key });
}

export function wakeAttributionBackend(memoraxCodeHome, signal) {
  return notifyAttributionBackend(memoraxCodeHome, signal, 180);
}

async function notifyAttributionBackend(memoraxCodeHome, signal, timeoutMs, preferAsyncDrain = false) {
  try {
    signal?.throwIfAborted();
    const connection = resolveBackendConnection({ memoraxCodeHome });
    if (!connection.token || localBackendRecoveryArguments(connection) === undefined) return false;
    const response = await postBackendCommand({
      connection, path: "/attribution/drain", body: { version: 1 }, redirect: "error",
      timeoutMs, memoraxCodeHome, preferAsyncDrain, signal: typeof AbortSignal.any === "function" ? signal : undefined,
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    // The Backend also scans durable sources if this best-effort wake fails.
    return false;
  }
}
