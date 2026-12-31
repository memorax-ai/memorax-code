import {
  ATTRIBUTION_EVENT_NAMES,
  ATTRIBUTION_SOURCE,
} from "../../../memorax-code-adapter-common/src/attribution/constants.mjs";
import { canonicalAttributionTime } from "../../../memorax-code-adapter-common/src/attribution/state.mjs";
import { readAttributionConsent } from "../../../memorax-code-adapter-common/src/attribution/consent.mjs";
import type { AttributionEvent } from "../../../memorax-code-adapter-common/src/attribution/install-identity.mjs";
import { join } from "node:path";
import { readJsonRuntimeRecord } from "../../../memorax-code-adapter-common/src/runtime-record.mjs";
import { attributionEventQueuePath, conflictingEventIds, type AttributionInstallation } from "../../../memorax-code-adapter-common/src/attribution/event-queue.mjs";
import { attributionProfileKeys, isActiveInstall, isOwnedInstall, readAttributionInstall } from "../../../memorax-code-adapter-common/src/attribution/install-identity.mjs";

export async function validateAttributionBatch(home: string, value: unknown): Promise<Readonly<{ installations: AttributionInstallation[]; events: AttributionEvent[] }>> {
  const batch = await inspectAttributionBatch(home, value);
  if (!batch) throw new TypeError("attribution recovery is pending");
  return batch;
}

// Validate local evidence even if a mirror needs repair. No usable transfer
// batch is returned until the original active-installation check passes.
export async function inspectAttributionBatch(home: string, value: unknown) {
  if (!isRecord(value) || !Array.isArray(value.installations) || !Array.isArray(value.events)) {
    throw new TypeError("attribution batch is invalid");
  }
  const consent = readAttributionConsent({ memoraxCodeHome: home });
  const installations = value.installations.map(parseInstallation);
  const events = value.events.map(parseEvent);
  if (!consent.enabled || installations.length !== value.installations.length) throw new Error("attribution is disabled or installation data is invalid");
  const byId = new Map<string, AttributionInstallation>();
  const localById = new Map<string, ReturnType<typeof readAttributionInstall>>();
  for (const installation of installations) {
    if (installation.utm_source !== ATTRIBUTION_SOURCE) throw new TypeError("attribution installation is invalid");
    if (byId.has(installation.install_id)) throw new TypeError("attribution installation is duplicated");
    const local = await findLocalInstallation(home, installation);
    if (!local || !isOwnedInstall(consent, local) || local.installation_status === "initializing"
      || local.install_id !== installation.install_id
      || local.utm_source !== installation.utm_source || local.plugin_version !== installation.plugin_version) {
      throw new TypeError("attribution installation does not match local identity");
    }
    byId.set(installation.install_id, { ...installation, profile_key: local.profile_key });
    localById.set(installation.install_id, local);
  }
  const eventKeys = new Set<string>();
  const eventIds = new Set<string>();
  for (const event of events) {
    if (!byId.has(event.install_id)) throw new TypeError("attribution event has no installation");
    const local = localById.get(event.install_id)!;
    const marker = event.event_name === "plugin_activated" ? local.activated : local.used;
    if (!marker || marker.event_id !== event.event_id || marker.event_name !== event.event_name || marker.event_time !== event.event_time) {
      throw new TypeError("attribution event does not match its local first-event marker");
    }
    const eventKey = `${event.install_id}\0${event.event_name}`;
    if (eventKeys.has(eventKey) || eventIds.has(event.event_id)) throw new TypeError("attribution first event is duplicated");
    eventKeys.add(eventKey);
    eventIds.add(event.event_id);
  }
  // Writers already hold the consent lock. Read the atomically published
  // snapshots without recursively acquiring a queue lock. A corrupt shared
  // file must not prevent an intact, previously owned batch from draining.
  const observed: unknown[] = [...events];
  for (const path of [attributionEventQueuePath(home), join(home, "runtime", "attribution", "backend-outbox.json")]) {
    const record = readJsonRuntimeRecord(path);
    if (record.status === "present" && Array.isArray(record.value.events)) observed.push(...record.value.events);
  }
  const conflicts = conflictingEventIds(home, observed);
  if (events.some((row) => conflicts.has(row.event_id.toLowerCase()))) throw new TypeError("Conflicting attribution event ID");
  if (consent.recovery_pending || [...localById.values()].some((local) => !isActiveInstall(consent, local))) return null;
  return Object.freeze({ installations: [...byId.values()], events });
}

async function findLocalInstallation(home: string, installation: AttributionInstallation): Promise<NonNullable<ReturnType<typeof readAttributionInstall>> | null> {
  if (installation.profile_key) return readAttributionInstall({ memoraxCodeHome: home, profileKey: installation.profile_key });
  const matches = [];
  for (const profileKey of attributionProfileKeys(home)) {
    try {
      const local = readAttributionInstall({ memoraxCodeHome: home, profileKey });
      if (local?.install_id === installation.install_id) matches.push(local);
    } catch { /* Invalid profiles cannot supply an identity. */ }
  }
  if (matches.length !== 1) throw new TypeError("attribution installation profile is missing or ambiguous");
  return matches[0]!;
}

function parseInstallation(value: unknown): AttributionInstallation {
  if (!isRecord(value) || !hasOnlyKeys(value, ["install_id", "utm_source", "plugin_version", "profile_key"])
    || !isUuid(value.install_id) || value.utm_source !== ATTRIBUTION_SOURCE
    || typeof value.plugin_version !== "string" || !value.plugin_version.trim()
    || value.profile_key !== undefined && (typeof value.profile_key !== "string" || !/^[a-f0-9]{64}$/.test(value.profile_key))) {
    throw new TypeError("attribution installation is invalid");
  }
  return value as unknown as AttributionInstallation;
}

function parseEvent(value: unknown): AttributionEvent {
  if (!isRecord(value) || !hasOnlyKeys(value, ["event_id", "event_name", "event_time", "install_id", "user_id"])
    || !isUuid(value.event_id) || typeof value.event_name !== "string" || !ATTRIBUTION_EVENT_NAMES.includes(value.event_name)
    || !canonicalAttributionTime(value.event_time)
    || !isUuid(value.install_id) || value.user_id !== null) {
    throw new TypeError("attribution event is invalid");
  }
  return value as unknown as AttributionEvent;
}

function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean { return Object.keys(value).every((key) => allowed.includes(key)); }
function isUuid(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value); }
