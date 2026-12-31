import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readJsonRuntimeRecord } from "../../../memorax-code-adapter-common/src/runtime-record.mjs";
import { transferAttributionQueue, type AttributionInstallation } from "../../../memorax-code-adapter-common/src/attribution/event-queue.mjs";
import { ATTRIBUTION_RECORD_VERSION } from "../../../memorax-code-adapter-common/src/attribution/constants.mjs";
import { isInstallId, locked, publish } from "../../../memorax-code-adapter-common/src/attribution/state.mjs";
import type { AttributionConsent } from "../../../memorax-code-adapter-common/src/attribution/consent.mjs";
import { updateAttributionDeliveryState, type AttributionEvent } from "../../../memorax-code-adapter-common/src/attribution/install-identity.mjs";
import { inspectAttributionBatch, validateAttributionBatch } from "./event-recorder.js";

type Rows = Record<string, unknown>[];
type AttributionOutbox = {
  version: number; installations: Rows; events: Rows; revocations: string[];
  confirmed_revocations: string[]; updated_at?: string;
};

export function attributionBackendOutboxPath(home: string): string {
  return join(home, "runtime", "attribution", "backend-outbox.json");
}

// Event IDs alone cannot establish handoff. Check the actual Backend rows
// as one batch per installation so an orphan cannot mask a missing parent
// and a contradictory parent cannot authorize a send through its sibling.
export async function inspectAttributionOutbox(
  home: string,
  outbox: { installations: readonly Record<string, unknown>[]; events: readonly Record<string, unknown>[] },
  source: "backend" | "shared" = "backend",
) {
  const batches: Awaited<ReturnType<typeof validateAttributionBatch>>[] = [];
  let unresolved = 0;
  const ids = new Set(outbox.events.map((row) => row?.install_id));
  for (const row of outbox.installations) if (!ids.has(row?.install_id)) unresolved++;
  for (const id of ids) {
    const installations = uniqueRows(outbox.installations.filter((row) => row?.install_id === id));
    const events = uniqueRows(outbox.events.filter((row) => row?.install_id === id));
    // A missing shared parent is reconstructed from a pending marker on
    // the next scan. A present parent, even in the shared queue, must match.
    // The status reader separately verifies every event against its marker.
    if (source === "shared" && !installations.length) continue;
    if (!isInstallId(id) || installations.length !== 1) { unresolved++; continue; }
    try {
      const batch = await inspectAttributionBatch(home, { installations, events });
      if (batch) batches.push(batch);
    } catch { unresolved++; }
  }
  return { batches, unresolved };
}

export async function drainAttributionQueue(home: string, signal?: AbortSignal) {
  return transferAttributionQueue({
    memoraxCodeHome: home, signal,
    async ownedEventIds() {
      const outbox = await readAttributionOutbox(home, signal);
      const { batches } = await inspectAttributionOutbox(home, outbox);
      return new Set(batches.flatMap((batch) => batch.events.map((row) => row.event_id)));
    },
    async persist(batch) {
      const accepted = { installations: [] as AttributionInstallation[], events: [] as AttributionEvent[] };
      const path = attributionBackendOutboxPath(home);
      await locked(path, async () => {
        const outbox = readOutbox(path);
        for (const id of new Set(batch.installations.map((item) => item.install_id))) {
          const installations = uniqueRows(batch.installations.filter((row) => row.install_id === id));
          const events = uniqueRows(batch.events.filter((row) => row.install_id === id));
          if (installations.length !== 1 || !events.length) continue;
          try {
            const valid = await validateAttributionBatch(home, { installations, events });
            const install = valid.installations[0]!;
            if (outbox.installations.some((row) => row?.install_id === id && !isDeepStrictEqual(row, install))
              || events.some((event) => outbox.events.some((row) => row?.event_id === event.event_id && !isDeepStrictEqual(row, event)))) {
              continue;
            }
            accepted.installations.push(install);
            accepted.events.push(...valid.events);
            if (!outbox.installations.some((row) => row?.install_id === id)) outbox.installations.push(install);
            for (const event of events) if (!outbox.events.some((row) => row?.event_id === event.event_id)) outbox.events.push(event);
          } catch {
            // Invalid profiles keep their source rows. Healthy installations still transfer.
          }
        }
        if (accepted.events.length) writeOutbox(home, outbox, signal);
      }, signal);
      return { accepted: true, queue: accepted };
    },
    async onPersisted(batch) {
      for (const event of batch.events) {
        const profileKey = batch.installations.find((entry) => entry.install_id === event.install_id)?.profile_key;
        if (!profileKey || !await updateAttributionDeliveryState({ memoraxCodeHome: home, profileKey, signal }, event.event_id, "backend_owned")) {
          throw new Error("Attribution ownership unconfirmed");
        }
      }
    },
  });
}

export function uniqueRows<T>(rows: readonly T[]): T[] {
  return rows.filter((row, index) => rows.findIndex((other) => isDeepStrictEqual(other, row)) === index);
}

export function readAttributionOutbox(home: string, signal?: AbortSignal): Promise<AttributionOutbox> {
  const path = attributionBackendOutboxPath(home);
  return locked(path, () => readOutbox(path), signal);
}

export function updateAttributionOutbox(home: string, update: (current: AttributionOutbox) => AttributionOutbox, signal?: AbortSignal) {
  const path = attributionBackendOutboxPath(home);
  return locked(path, () => {
    const next = update(readOutbox(path));
    return writeOutbox(home, next, signal);
  }, signal);
}

export function resetAttributionOutbox(home: string, consent: AttributionConsent, previous: AttributionConsent, signal?: AbortSignal) {
  const path = attributionBackendOutboxPath(home);
  return locked(path, () => {
    const fresh = emptyOutbox();
    fresh.revocations = (consent.revocations ?? []).map((item) => item.install_id);
    try {
      const old = readOutbox(path);
      fresh.confirmed_revocations = old.confirmed_revocations.filter((id) => old.revocations.includes(id)
        && previous.revocations?.some((entry) => entry.install_id === id));
    } catch { /* The durable stop ledger supersedes an unreadable outbox. */ }
    writeOutbox(home, fresh, signal);
  }, signal);
}

function writeOutbox(home: string, value: AttributionOutbox, signal?: AbortSignal) {
  const next = { ...value, updated_at: new Date().toISOString() };
  publish(home, attributionBackendOutboxPath(home), next, signal);
  return next;
}

function emptyOutbox(): AttributionOutbox {
  return {
    version: ATTRIBUTION_RECORD_VERSION, installations: [], events: [], revocations: [],
    confirmed_revocations: [],
  };
}

function readOutbox(path: string): AttributionOutbox {
  const record = readJsonRuntimeRecord(path);
  if (record.status === "absent") return emptyOutbox();
  if (record.status !== "present" || record.value.version !== ATTRIBUTION_RECORD_VERSION
    || !Array.isArray(record.value.installations) || !Array.isArray(record.value.events)
    || !Array.isArray(record.value.revocations)
    || record.value.confirmed_revocations !== undefined && !Array.isArray(record.value.confirmed_revocations)) {
    throw new Error("Invalid attribution Backend outbox");
  }
  const { installations, events, revocations, confirmed_revocations = [], updated_at } = record.value;
  return {
    ...emptyOutbox(), installations, events, revocations: revocations.filter(isInstallId),
    // The read time cannot stand in for a commit time on a legacy record.
    ...(typeof updated_at === "string" && Number.isFinite(Date.parse(updated_at)) ? { updated_at } : {}),
    confirmed_revocations: confirmed_revocations.filter(isInstallId),
  };
}
