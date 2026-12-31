import { createHash } from "node:crypto";
import { lstatSync, watch, type FSWatcher } from "node:fs";
import { dirname, resolve } from "node:path";
import { attributionEventQueuePath } from "../../../memorax-code-adapter-common/src/attribution/event-queue.mjs";
import { isDeepStrictEqual } from "node:util";
import { canonicalAttributionTime } from "../../../memorax-code-adapter-common/src/attribution/state.mjs";
import { createAttributionCredentialStore } from "../../../memorax-code-adapter-common/src/credentials/attribution-credential-store.mjs";
import {
  isActiveInstall, readAttributionInstall, updateAttributionDeliveryState, updateAttributionInstall, type AttributionEvent, type AttributionInstall,
} from "../../../memorax-code-adapter-common/src/attribution/install-identity.mjs";
import {
  readAttributionConsent, acknowledgeAttributionRevocation, rememberAttributionInstance, withAttributionConsentLock, setCredentialIssue,
  hasRevocationReceipt, isUnpublishedWithdrawal, recordRevocationReceipt, type AttributionRevocation,
} from "../../../memorax-code-adapter-common/src/attribution/consent.mjs";
import { inspectFirstUseIntent, readFirstUseIntents, removeFirstUseIntent, type FirstUseIntent } from "../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs";
import { attributionSessionBindingsPath } from "../../../memorax-code-adapter-common/src/attribution/session-binding.mjs";
import { locked } from "../../../memorax-code-adapter-common/src/attribution/state.mjs";
import { attributionEndpoint, pairingBase, pairingLink } from "../config/attribution-env.js";
import { validateAttributionBatch } from "./event-recorder.js";
import { attributionBackendOutboxPath, drainAttributionQueue, inspectAttributionOutbox, readAttributionOutbox, updateAttributionOutbox } from "./event-queue.js";
import { queueRevocations } from "./revocations.js";
import { AttributionCredentialRejected, postAttributionJson } from "../provider/attribution/client.js";

export function pairingIdentity(home: string, profileKey: string) {
  const consent = readAttributionConsent({ memoraxCodeHome: home });
  const install = readAttributionInstall({ memoraxCodeHome: home, profileKey });
  if (!install || !isActiveInstall(consent, install) || install.installation_status !== "registered") {
    throw new Error("Activate WorkBuddy before pairing");
  }
  const account = pairingBase();
  if (!account) throw new Error("Missing trusted pairing configuration");
  const proof = createHash("sha256").update(JSON.stringify([
    resolve(home), profileKey, install.install_id, consent.generation, account.href,
  ])).digest("hex");
  return { proof, installId: install.install_id };
}

export function createAttributionDelivery(
  home: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  credentialStoreFor: typeof createAttributionCredentialStore = createAttributionCredentialStore,
  scheduling: { idleMs?: number; initialRetryMs?: number } = {},
) {
  const shutdown = new AbortController();
  const { signal } = shutdown;
  const options = { memoraxCodeHome: home, signal };
  const initialDelay = scheduling.initialRetryMs ?? 1_000;
  const retries = new Map<string, { delay: number; timer?: ReturnType<typeof setTimeout> }>();
  const activationChecks = new Map<string, ReturnType<typeof setTimeout>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scanning: ReturnType<typeof drainAttributionQueue> | undefined;
  let active: Promise<void> | undefined;
  let running = false;
  let rescan = false;
  let inbox: FSWatcher | undefined;
  let publicationCheck: ReturnType<typeof setTimeout> | undefined;

  // An activation and its only hit can both finish without a successful
  // loopback wake. Watch just the local attribution directory. Notifications
  // are hints, never acknowledgements or a source of identity. Coalesce
  // replacements and ignore lock files, temporary files and our own outbox.
  function observePublications() {
    if (inbox || !running || signal.aborted) return;
    const directory = dirname(attributionEventQueuePath(home));
    try {
      const metadata = lstatSync(directory, { throwIfNoEntry: false });
      if (!metadata?.isDirectory() || process.getuid && metadata.uid !== process.getuid()) return;
      const observer = watch(directory, { persistent: false }, (_, name) => {
        if (!running || signal.aborted || publicationCheck || !name) return;
        if (name !== "outbox.json" && !/^first-use-(?:intents|overflow|[0-9a-f-]{36})\.json$/i.test(name)) return;
        publicationCheck = setTimeout(checkPublications, 300);
        publicationCheck.unref?.();
      });
      observer.on("error", () => {
        observer.close();
        if (inbox === observer) inbox = undefined;
      });
      inbox = observer;
    } catch { /* Filesystems without watchers retain the ordinary idle scan. */ }
  }

  function checkPublications() {
    publicationCheck = undefined;
    if (!running || signal.aborted) return;
    try {
      const consent = readAttributionConsent(options);
      if (!consent.enabled || consent.recovery_pending) return;
      // Do not turn an empty outbox replacement into a second delivery.
      // The regular scan verifies the queue, profile, binding and generation
      // again, and enforces the existing per-installation retry deadlines.
      for (const owner of consent.instances ?? []) {
        try {
          const install = readAttributionInstall({ ...options, profileKey: owner.profile_key });
          if (!install || install.install_id !== owner.install_id || !isActiveInstall(consent, install)) continue;
          if (install.activated.delivery_state === "pending" || install.used?.delivery_state === "pending") {
            void drain();
            return;
          }
        } catch { /* One unreadable profile cannot hide an independent one. */ }
      }
      if (readFirstUseIntents(home).some((row) => row.generation === consent.generation && row.home_key === consent.home_key)) {
        void drain();
      }
    } catch { /* Unknown records never authorize a send. */ }
  }

  function scan() {
    signal.throwIfAborted();
    return scanning ??= (async () => {
      await queueRevocations(home, signal);
      signal.throwIfAborted();
      const transferred = await drainAttributionQueue(home, signal);
      observePublications();
      return transferred;
    })().finally(() => { scanning = undefined; });
  }

  // Local wakes can discover new work, but cannot reset a failed remote
  // operation's deadline. A withdrawal never shares an analytics retry key.
  function finishAttempt(key: string, complete: boolean) {
    const previous = retries.get(key);
    if (previous?.timer) clearTimeout(previous.timer);
    if (complete || signal.aborted) {
      retries.delete(key);
      return;
    }
    const delay = Math.min(previous ? previous.delay * 2 : initialDelay, 300_000);
    const retry = setTimeout(() => {
      retries.set(key, { delay });
      if (running) void drain();
    }, delay);
    retry.unref?.();
    retries.set(key, { delay, timer: retry });
  }

  function schedule(retry: boolean) {
    if (!running || signal.aborted) return;
    if (timer) clearTimeout(timer);
    const idle = scheduling.idleMs ?? 30_000;
    const delay = rescan ? 0 : retry && !retries.size ? Math.min(initialDelay, idle) : idle;
    rescan = false;
    timer = setTimeout(() => { void drain(); }, delay);
    timer.unref?.();
  }

  function drain(alreadyScanned = false): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    if (active) { rescan = true; return active; }
    if (timer) clearTimeout(timer);
    return (active = deliverPending(alreadyScanned).finally(() => { active = undefined; }));
  }

  async function deliverPending(alreadyScanned: boolean) {
    let retry = false;
    try { if (!alreadyScanned) await scan(); } catch { retry = true; }
    // Broken shared state cannot block a withdrawal or a previously durable batch.
    try { await sendRevocations(); } catch { retry = true; }
    try {
      signal.throwIfAborted();
      await sendPendingEvents();
      const consent = readAttributionConsent(options);
      const outbox = await readAttributionOutbox(home, signal);
      if (outbox.confirmed_revocations.some((id) => !consent.revocations?.some((row) => row.install_id === id))) {
        await pruneCompletedReceipts();
      }
      const live = new Set([
        ...outbox.events.map((row) => "events:" + row?.install_id),
        ...(consent.revocations ?? []).map((row) => "revoke:" + row.install_id),
      ]);
      await recoverInterruptedHits(live);
      for (const key of retries.keys()) if (!live.has(key)) finishAttempt(key, true);
    } catch { retry = true; }
    schedule(retry);
  }

  // The Hook may reach its deadline after secure save but before it can
  // publish "pending". An inert search intent is a reason to check that
  // reservation, never permission to create or replace a credential.
  function savedCandidate(intent: FirstUseIntent) {
    const consent = readAttributionConsent(options);
    if (!intent.activation_pending || consent.credential_issues?.some((row) => row.install_id === intent.install_id)) return;
    const match = inspectFirstUseIntent(home, consent, intent);
    if (match.status !== "pending" || match.install?.credential_state !== "writing") return;
    return match.install;
  }

  async function recoverInterruptedHits(live: Set<string>) {
    if (!readAttributionConsent(options).enabled) return;
    let rows: FirstUseIntent[];
    try { rows = readFirstUseIntents(home); }
    catch {
      // One unreadable journal prevents ordering, not revocation. A local
      // retry after repair never overrides a failed transport's deadline.
      const key = "journal:repair";
      if (running) {
        live.add(key);
        if (!retries.get(key)?.timer) finishAttempt(key, false);
      }
      return;
    }
    for (const intent of rows) {
      signal.throwIfAborted();
      // A short-lived CLI may wake us while its binding writer still
      // holds the lock. Retry only a verified, uncommitted local intent.
      // This key does not reset the remote event or withdrawal backoff.
      const hitKey = "hit:" + intent.install_id;
      if (!live.has(hitKey) && running) {
        try {
          const match = inspectFirstUseIntent(home, readAttributionConsent(options), intent);
          if (match.status === "recoverable" && !match.install?.used) {
            live.add(hitKey);
            if (!retries.get(hitKey)?.timer) finishAttempt(hitKey, false);
          }
        } catch { /* An unverified record cannot authorize work. */ }
      }
      const key = "resume:" + intent.install_id;
      if (live.has(key) || !intent.activation_pending) continue;
      let original;
      try { original = savedCandidate(intent); } catch { continue; }
      if (!original) continue;
      live.add(key);
      const attempt = retries.get(key);
      if (attempt?.timer) continue;
      // Let the writer finish normally before attempting recovery. The
      // credential lock serializes a real save and this read across processes.
      if (!attempt && running) { finishAttempt(key, false); continue; }
      let complete = false;
      try {
        const credential = await credentialStoreFor({ ...options, installId: intent.install_id }).load();
        signal.throwIfAborted();
        if (!credential) continue;
        await withAttributionConsentLock(options, () => locked(attributionSessionBindingsPath(home), async () => {
          if (!readFirstUseIntents(home).some((row) => isDeepStrictEqual(row, intent))) return;
          const current = savedCandidate(intent);
          if (!current || !isDeepStrictEqual(current, original)) return;
          const profile = { ...options, profileKey: intent.profile_key };
          const updated = await updateAttributionInstall(profile, (record) => {
            if (!isDeepStrictEqual(record, current)) throw new Error("Attribution reservation changed");
            const { credential_state, initializing_pid, ...rest } = record;
            return { ...rest, installation_status: "pending" };
          });
          complete = !!updated && isActiveInstall(readAttributionConsent(options), updated);
        }, signal));
        if (complete) rescan = true;
      } catch {
        signal.throwIfAborted();
      } finally { finishAttempt(key, complete); }
    }
  }

  // A crash after the verified deletion and ledger acknowledgement can
  // leave journal rows behind. Stale receipts never authorize an OS operation.
  async function pruneCompletedReceipts() {
    await withAttributionConsentLock(options, async () => {
      const current = readAttributionConsent(options);
      if (current.cleanup_pending || current.revocations === undefined) return;
      const live = new Set(current.revocations.map((entry) => entry.install_id));
      await updateAttributionOutbox(home, (outbox) => ({
        ...outbox,
        revocations: outbox.revocations.filter((id) => live.has(id) || !outbox.confirmed_revocations.includes(id)),
        confirmed_revocations: outbox.confirmed_revocations.filter((id) => live.has(id)),
      }), signal);
    });
  }

  async function credentialFor(installId: string) {
    signal.throwIfAborted();
    try {
      const credential = await credentialStoreFor({ ...options, installId }).load();
      signal.throwIfAborted();
      if (!credential) await setCredentialIssue(options, installId, "missing");
      return credential;
    } catch {
      if (!signal.aborted) await setCredentialIssue(options, installId, "unavailable");
      return null;
    }
  }

  async function handleFailure(installId: string, error: unknown) {
    if (!signal.aborted && error instanceof AttributionCredentialRejected) {
      await setCredentialIssue(options, installId, "rejected").catch(() => {});
    }
  }

  // The caller holds the grant lock and has just validated this batch.
  // Re-publish even a visible confirmation before pruning. An interrupted
  // directory sync must never lose the last durable copy of an event.
  async function persistConfirmations(install: AttributionInstall, events: readonly AttributionEvent[]) {
    const profile = { ...options, profileKey: install.profile_key };
    for (const event of events) {
      if (!await updateAttributionDeliveryState(profile, event.event_id, "confirmed")) {
        throw new Error("Attribution marker unavailable");
      }
      if (event.event_name === "plugin_used") await removeFirstUseIntent(home, event.event_id, signal).catch(() => false);
    }
    await updateAttributionOutbox(home, (current) => {
      // A response can race a restored or replaced queue. Only the exact
      // installation we validated (including a proven legacy profile) can
      // be pruned. Keep ambiguous evidence for status and reconciliation.
      const { install_id, utm_source, plugin_version, profile_key } = install;
      const parents = current.installations.filter((row) => row?.install_id === install_id);
      if (!parents.length || parents.some((row) => !isDeepStrictEqual(
        { profile_key, ...row }, { install_id, utm_source, plugin_version, profile_key },
      ))) throw new Error("Attribution parent changed");
      const remaining = current.events.filter((row) => !events.some((event) => isDeepStrictEqual(event, row)));
      return {
        ...current, events: remaining,
        installations: current.installations.filter((entry) =>
          !events.some((event) => event.install_id === entry?.install_id)
          || remaining.some((event) => event?.install_id === entry?.install_id)),
      };
    }, signal);
  }

  function state(install: AttributionInstall, event: AttributionEvent) {
    return (event.event_name === "plugin_activated" ? install.activated : install.used)?.delivery_state;
  }

  // On first activation the Backend and several independent CLI processes
  // can finish at almost the same time. A wake can be lost just after the
  // registration batch is closed. Make one bounded, local check of this
  // instance during startup. The ordinary idle timer and any remote backoff
  // are unchanged. A stop, rotation or shutdown invalidates the check.
  function checkAfterActivation(profileKey: string, id: string, generation: number) {
    const delay = 2 * initialDelay;
    if (!running || signal.aborted || activationChecks.has(id) || delay >= (scheduling.idleMs ?? 30_000)) return;
    const check = setTimeout(() => {
      activationChecks.delete(id);
      if (!running || signal.aborted) return;
      try {
        const consent = readAttributionConsent(options);
        if (!consent.enabled || consent.generation !== generation || consent.recovery_pending) return;
        const install = readAttributionInstall({ ...options, profileKey });
        if (!install || install.install_id !== id || !isActiveInstall(consent, install)) return;
        if (install.used?.delivery_state === "pending" || !install.used && readFirstUseIntents(home).some((row) =>
          row.install_id === id && row.profile_key === profileKey && row.generation === generation && row.home_key === install.home_key)) {
          void drain();
        }
      } catch { /* Unverifiable evidence remains local for ordinary recovery. */ }
    }, delay);
    check.unref?.();
    activationChecks.set(id, check);
  }

  async function sendPendingEvents() {
    const endpoint = attributionEndpoint();
    if (!readAttributionConsent(options).enabled) return;
    const outbox = await readAttributionOutbox(home, signal);
    const { batches } = await inspectAttributionOutbox(home, outbox);
    for (const batch of batches) {
      signal.throwIfAborted();
      const { installations: [installation] } = batch;
      if (!installation?.profile_key) continue;
      const installId = installation.install_id;
      const key = "events:" + installId;
      if (retries.get(key)?.timer) continue;
      let complete = false;
      const profile = { ...options, profileKey: installation.profile_key };
      try {
        const local = readAttributionInstall(profile);
        if (!local || batch.events.some((event) => state(local, event) === "pending")) continue;
        // A crash between a confirmed marker and the outbox replacement,
        // or a replay of either queue, is a local cleanup, not a new POST.
        if (batch.events.some((event) => state(local, event) === "confirmed")) {
          const done = await withAttributionConsentLock(profile, async () => {
            await validateAttributionBatch(home, batch);
            const current = readAttributionInstall(profile);
            if (!current || current.installation_status !== "registered") throw new Error("Unverified confirmation");
            const confirmed = batch.events.filter((event) => state(current, event) === "confirmed");
            if (confirmed.length) await persistConfirmations(current, confirmed);
            return confirmed.length === batch.events.length;
          });
          if (done) { complete = true; continue; }
        }
        if (!endpoint) continue;
        const credential = await credentialFor(installId);
        if (!credential) continue;
        const headers = { authorization: "Bearer " + credential };
        // Initiate under the grant lock, then wait for the network outside it.
        const registration = await withAttributionConsentLock(profile, async () => {
          await validateAttributionBatch(home, batch);
          // Publish the remote-risk fence under the grant lock, before the
          // first network side effect. An early profile can never undo it.
          rememberAttributionInstance(profile, local, "publishable");
          if (local.installation_status === "pending") {
            const updated = await updateAttributionInstall(profile, (install) => install.installation_status === "pending"
              ? { ...install, installation_status: "registration_pending" } : install);
            if (updated?.install_id !== installId) throw new Error("Inactive attribution installation");
          }
          const body = JSON.stringify({ install_id: installId, utm_source: installation.utm_source, plugin_version: installation.plugin_version });
          return { response: postAttributionJson(fetchImpl, new URL("v1/installations", endpoint), {
            method: "POST", headers, body, signal,
          }) };
        });
        if ((await registration.response).ok !== true) continue;
        await setCredentialIssue(options, installId);
        const submission = await withAttributionConsentLock(profile, async () => {
          await validateAttributionBatch(home, batch);
          const identity = await updateAttributionInstall(profile, (install) => ({ ...install, installation_status: "registered" }));
          if (identity?.install_id !== installId) throw new Error("Inactive attribution installation");
          // Compare the original timestamps (including clock evidence) first.
          // Canonicalize only the wire copy and recheck progress under lock.
          const events = batch.events.filter((event) => state(identity, event) === "backend_owned");
          if (!events.length) return;
          const wire = events.map((event) => ({ ...event, event_time: canonicalAttributionTime(event.event_time) }));
          return { events, response: postAttributionJson(fetchImpl, new URL("v1/events", endpoint), {
            method: "POST", headers, body: JSON.stringify({ events: wire }), signal,
          }) };
        });
        if (!submission) continue;
        const confirmed = confirmedEventIds(await submission.response, submission.events);
        if (!confirmed.size) continue;
        await withAttributionConsentLock(profile, async () => {
          await validateAttributionBatch(home, batch);
          const current = readAttributionInstall(profile);
          if (!current || current.installation_status !== "registered") throw new Error("Unverified confirmation");
          await persistConfirmations(current, submission.events.filter((event) => confirmed.has(event.event_id)));
          // A hit written while activation was in flight may have missed
          // its wake. Schedule one local scan after the grant unlocks.
          // Existing remote retry keys still control any failed attempts.
          if (confirmed.has(current.activated.event_id)) {
            if (current.used?.delivery_state === "pending") rescan = true;
            else if (!current.used) checkAfterActivation(current.profile_key, current.install_id, current.consent_generation);
          }
        });
        complete = confirmed.size === submission.events.length;
      } catch (error) { await handleFailure(installId, error); }
      finally { finishAttempt(key, complete); }
    }
  }

  function verifyRevocation(entry: AttributionRevocation) {
    signal.throwIfAborted();
    const current = readAttributionConsent(options);
    if (current.cleanup_pending || current.instances?.some((row) => row.install_id === entry.install_id)
      || current.enabled && current.generation === entry.generation
      || !current.revocations?.some((row) => row.install_id === entry.install_id && row.generation === entry.generation
        && row.queued_at === entry.queued_at && row.withdrawal_id === entry.withdrawal_id)) throw new Error("Unverified attribution revocation");
  }

  async function sendRevocations() {
    signal.throwIfAborted();
    const endpoint = attributionEndpoint();
    const ledger = readAttributionConsent(options);
    for (const entry of ledger.revocations ?? []) {
      signal.throwIfAborted();
      const installId = entry.install_id;
      const key = "revoke:" + installId;
      if (retries.get(key)?.timer) continue;
      let complete = false;
      try {
        verifyRevocation(entry);
        if (!hasRevocationReceipt(entry) && !isUnpublishedWithdrawal(entry)) {
          if (!endpoint) continue;
          const credential = await credentialFor(installId);
          if (!credential) continue;
          verifyRevocation(entry);
          const response = await postAttributionJson(fetchImpl, new URL("v1/installations/revoke", endpoint), {
            method: "POST", headers: { authorization: "Bearer " + credential }, body: JSON.stringify({ install_id: installId }), signal,
          });
          if (response.ok !== true || response.install_id !== undefined && response.install_id !== installId
            || response.generation !== undefined && response.generation !== entry.generation
            || response.withdrawal_id !== undefined && response.withdrawal_id !== entry.withdrawal_id) continue;
        }
        // Record the verified response independently of the analytics outbox.
        // Its ID list is a compatibility mirror only, never deletion authority.
        await withAttributionConsentLock(options, async () => {
          verifyRevocation(entry);
          recordRevocationReceipt(options, entry);
          try { await readAttributionOutbox(home, signal); }
          catch (error) {
            signal.throwIfAborted();
            if (error instanceof Error && error.message === "Invalid attribution Backend outbox") return;
            throw error;
          }
          await updateAttributionOutbox(home, (current) => ({
            ...current, revocations: [...new Set([...current.revocations, installId])],
            confirmed_revocations: [...new Set([...current.confirmed_revocations, installId])],
          }), signal);
        });
        verifyRevocation(entry);
        const store = credentialStoreFor({ ...options, installId });
        try { await store.delete(); }
        catch (error) {
          if (!signal.aborted) await setCredentialIssue(options, installId, "unavailable");
          throw error;
        }
        verifyRevocation(entry);
        await acknowledgeAttributionRevocation([installId], { ...options, generation: entry.generation, withdrawalId: entry.withdrawal_id });
        complete = true;
        await updateAttributionOutbox(home, (current) => ({
          ...current, confirmed_revocations: current.confirmed_revocations.filter((id) => id !== installId),
          revocations: current.revocations.filter((id) => id !== installId),
        }), signal);
      } catch (error) { await handleFailure(installId, error); }
      finally { finishAttempt(key, complete); }
    }
  }

  async function pair(profileKey: string, expected?: string): Promise<string> {
    signal.throwIfAborted();
    const endpoint = attributionEndpoint();
    if (!endpoint || !pairingBase()) throw new Error("Attribution service unavailable");
    const { proof, installId } = pairingIdentity(home, profileKey);
    if (expected !== undefined && expected !== proof) throw new Error("Mismatched pairing identity");
    const credential = await credentialFor(installId);
    if (!credential) throw new Error("Attribution credential unavailable");
    const verify = () => {
      signal.throwIfAborted();
      if (pairingIdentity(home, profileKey).proof !== proof) throw new Error("WorkBuddy installation changed");
    };
    try {
      const request = await withAttributionConsentLock(options, () => {
        verify();
        return { response: postAttributionJson(fetchImpl, new URL("v1/pairing-sessions", endpoint), {
          method: "POST", headers: { authorization: "Bearer " + credential },
          body: JSON.stringify({ install_id: installId }), signal,
        }) };
      });
      const result = await request.response;
      if (result.ok !== true) throw new Error("Pairing session unavailable");
      await setCredentialIssue(options, installId);
      verify();
      return pairingLink(result.authorization_url, credential);
    } catch (error) {
      await handleFailure(installId, error);
      throw error;
    }
  }

  return Object.freeze({
    start() {
      if (!running && !signal.aborted) {
        running = true;
        void drain();
      }
    },
    drain, scan, pair,
    async close() {
      shutdown.abort();
      inbox?.close();
      inbox = undefined;
      if (publicationCheck) clearTimeout(publicationCheck);
      for (const retry of retries.values()) if (retry.timer) clearTimeout(retry.timer);
      retries.clear();
      for (const check of activationChecks.values()) clearTimeout(check);
      activationChecks.clear();
      if (timer) clearTimeout(timer);
    },
    get outboxPath(): string { return attributionBackendOutboxPath(home); },
  });
}

function confirmedEventIds(response: Record<string, unknown>, events: readonly Record<string, unknown>[]) {
  const ids = response.confirmed_event_ids;
  if (response.ok !== true || !Array.isArray(ids) || !ids.every((id) => typeof id === "string")) return new Set<string>();
  const requested = new Set(events.map((event) => String(event.event_id)));
  return new Set<string>(ids.filter((id) => requested.has(id)));
}
