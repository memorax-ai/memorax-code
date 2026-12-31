import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { join, resolve } from "node:path";
import { canonicalAttributionTime, isInstallId, isProfileKey, locked, publish } from "./state.mjs";
import { ensurePrivateDirectory, readJsonRuntimeRecord } from "../runtime-record.mjs";
import { ATTRIBUTION_CLIENT, ATTRIBUTION_EVENT_DELIVERY_STATES, ATTRIBUTION_EVENT_NAMES, ATTRIBUTION_INSTALLATION_STATUSES, ATTRIBUTION_RECORD_VERSION, ATTRIBUTION_SOURCE } from "./constants.mjs";
import {
  attributionHomeKey, attributionConsentPath, readAttributionConsent, rememberAttributionInstance, rememberAttributionUse,
  restoreAttributionUse, setCredentialIssue, withAttributionConsentLock,
} from "./consent.mjs";
import { createAttributionCredentialStore } from "../credentials/attribution-credential-store.mjs";

export function workBuddyProfileKey(workBuddyHome, platform = process.platform) {
  const profilePath = resolveRequiredPath(workBuddyHome);
  return createHash("sha256")
    .update(platform === "win32" ? profilePath.toLowerCase() : profilePath)
    .digest("hex");
}

export function attributionInstallPath(memoraxCodeHome, profileKey, client = ATTRIBUTION_CLIENT) {
  if (!isProfileKey(profileKey)) throw new TypeError("Attribution profile key is invalid");
  if (client !== ATTRIBUTION_CLIENT) throw new TypeError("Unsupported attribution client");
  return join(resolveRequiredPath(memoraxCodeHome), "adapters", client, "install-attribution", `${profileKey}.json`);
}

export function attributionProfileKeys(home) {
  const dir = join(resolveRequiredPath(home), "adapters", ATTRIBUTION_CLIENT, "install-attribution");
  try {
    return readdirSync(dir).filter((file) => file.endsWith(".json"))
      .map((file) => file.slice(0, -5)).filter(isProfileKey);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

function checkOwnership(home, profileKey, installId) {
  for (const other of attributionProfileKeys(home)) {
    if (other === profileKey) continue;
    const record = readJsonRuntimeRecord(attributionInstallPath(home, other));
    // Even an otherwise malformed copy must not authorize use of its credential.
    if (record.status === "present" && record.value.install_id === installId) {
      throw new Error("Conflicting attribution profiles");
    }
  }
}

// The primary can prove a pending marker without authorizing a credential
// operation. A missing or stale mirror still blocks every active use.
export function isOwnedInstall(consent, install) {
  if (!install || !consent.enabled || install.consent_generation !== consent.generation
    || !consent.home_key || consent.home_key !== install.home_key
    || consent.revocations?.some((entry) => entry.install_id === install.install_id)) return false;
  const matches = consent.instances?.filter((entry) =>
    entry.install_id === install.install_id || entry.profile_key === install.profile_key);
  if (matches?.length !== 1) return false;
  const [owner] = matches;
  if (owner.install_id !== install.install_id || owner.profile_key !== install.profile_key
    || owner.generation !== consent.generation) return false;
  if (install.installation_status === "initializing") {
    return owner.phase === "reserved" && install.credential_state === "not_started"
      || owner.phase === "writing" && ["not_started", "writing"].includes(install.credential_state);
  }
  return ["pending", "registration_pending", "registered"].includes(install.installation_status)
    && (owner.phase === undefined || owner.phase === "publishable"
      || owner.phase === "writing" && install.installation_status === "pending");
}

export function isActiveInstall(consent, install) {
  return !consent.recovery_pending && isOwnedInstall(consent, install) && install.installation_status !== "initializing";
}

// Legacy records predate both grants and profile ownership. The credential
// namespace is shared by the OS user, so this one-time fence must be shared
// too. No ID, profile, session, grant, time or secret is stored in cleartext.
// Keep the spent marker after withdrawal, even if a home is removed/restored.
function claimLegacy(home, profileKey, generation, legacy) {
  const hash = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const directory = join(homedir(), ".memorax-code-attribution-claims");
  const name = hash("workbuddy-legacy-v1", legacy.install_id.toLowerCase());
  const owner = hash("owner", resolve(home), profileKey, generation, legacy.event_id);
  const path = join(directory, name);
  try { mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if (error?.code !== "EEXIST") throw error; }
  const safe = (stat) => (!process.getuid || process.getuid() === stat.uid)
    && (process.platform === "win32" || !(stat.mode & 0o077));
  const parent = lstatSync(directory);
  if (!parent.isDirectory() || !safe(parent)) throw new Error("Unsafe legacy attribution directory");
  ensurePrivateDirectory(directory, { durableBoundary: homedir() });
  let fd;
  try {
    fd = openSync(path, "wx", 0o600);
    writeFileSync(fd, owner);
    fsyncSync(fd);
  } catch (error) {
    const existing = error?.code === "EEXIST" && lstatSync(path);
    if (!existing || !existing.isFile() || existing.nlink !== 1 || !safe(existing) || readFileSync(path, "utf8") !== owner) {
      throw new Error("WorkBuddy legacy migration unavailable");
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  ensurePrivateDirectory(directory, { durableBoundary: directory });
}

export async function ensureAttributionInstall(options, onPromoted) {
  const { memoraxCodeHome: home, workBuddyHome, pluginRoot, signal } = options;
  const profileKey = workBuddyProfileKey(workBuddyHome);
  const path = attributionInstallPath(home, profileKey);
  const profile = { memoraxCodeHome: home, profileKey, signal };
  const disabled = Object.freeze({ enabled: false, install: null, created: false });
  // A concurrent Hook must not queue behind the consent and install locks just
  // to discover an identity another Hook is already initializing. Read-only
  // fast path first keeps those callers inside the one-second Hook budget and
  // performs no credential or business-state mutation.
  function published(consent) {
    if (!consent.enabled) return disabled;
    if (consent.recovery_pending || !consent.instances?.some((row) => row.profile_key === profileKey)) return;
    const install = readProfileForGrant(profile, consent);
    const initializing = typeof options.onBinding === "function"
      && install?.installation_status === "initializing" && install.initializing_pid !== process.pid
      && isOwnedInstall(consent, install) && processIsAlive(install.initializing_pid);
    if (initializing || isActiveInstall(consent, install)) {
      return Object.freeze({ enabled: true, install, profileKey, path, created: false, initializing });
    }
  }
  const grantLock = attributionConsentPath(home) + ".lock";
  const fast = published(readAttributionConsent(profile));
  if (fast && (fast.enabled || !existsSync(grantLock))) return fast;
  // A cold cohort used to queue every reader on the grant lock between
  // reservation and credential save. Let the writer finish, then recheck the
  // published pair. Lock presence is only a scheduling hint. A stale lock,
  // interrupted creator or uncertain snapshot still takes the normal path.
  if (options.onBinding && existsSync(grantLock)) {
    const waitUntil = performance.now() + 350;
    do {
      await delay(10, undefined, { signal });
    } while (existsSync(grantLock) && performance.now() < waitUntil);
    const ready = published(readAttributionConsent(profile));
    if (ready && (ready.enabled || !existsSync(grantLock))) return ready;
  }
  const reserved = await withAttributionConsentLock(profile, () => {
    const consent = readAttributionConsent(profile);
    const existing = published(consent);
    if (existing) return existing;
    return locked(path, () => {
      const file = lstatSync(path, { throwIfNoEntry: false });
      if (file && (!file.isFile() || file.nlink !== 1 || process.getuid && file.uid !== process.getuid())) {
        throw new Error("Unsafe WorkBuddy attribution identity");
      }
      const record = readJsonRuntimeRecord(path);
      const legacy = record.status === "present" && isLegacyInstall(record.value);
      if (legacy && record.value.plugin_version !== "0.1.25-preview.2") throw new Error("Unverified WorkBuddy legacy release");
      let install = record.status === "absent" || legacy ? null : readProfileForGrant(profile, consent);
      const reuse = install && install.installation_status !== "retired" && install.consent_generation === consent.generation;
      if (!reuse) {
        if (consent.instances?.some((entry) => entry.profile_key === profileKey)) {
          throw new Error("Missing or conflicting attribution identity");
        }
        const migrate = legacy && consent.allow_legacy === true;
        const version = migrate ? record.value.plugin_version
          : JSON.parse(readFileSync(join(pluginRoot, ".codebuddy-plugin", "plugin.json"), "utf8"))?.version;
        const now = new Date().toISOString();
        install = {
          version: ATTRIBUTION_RECORD_VERSION, client: ATTRIBUTION_CLIENT,
          install_id: migrate ? record.value.install_id : randomUUID(),
          utm_source: ATTRIBUTION_SOURCE, plugin_version: version, profile_key: profileKey,
          home_key: attributionHomeKey(home), consent_generation: consent.generation, installation_status: "initializing", credential_state: "not_started",
          initializing_pid: process.pid,
          activated: { event_id: randomUUID(), event_name: "plugin_activated", event_time: now, delivery_state: "pending" },
          updated_at: now,
        };
        if (!validInstall(install)) throw new Error("Invalid WorkBuddy plugin version");
        checkOwnership(home, profileKey, install.install_id);
        if (migrate) claimLegacy(home, profileKey, consent.generation, record.value);
      }
      // Reserve the ID durably before any OS credential operation, including on retry.
      if (install.installation_status === "initializing") publish(home, path, install, signal);
      rememberAttributionInstance(profile, install);
      return { enabled: true, install, profileKey, path, created: !reuse };
    }, signal);
  });
  if (!reserved?.enabled) return disabled;
  if (reserved.initializing || reserved.install.installation_status !== "initializing") return Object.freeze(reserved);

  const installId = reserved.install.install_id;
  const stillReserved = (current = readAttributionConsent(profile)) => {
    return current.enabled && !current.recovery_pending && current.generation === reserved.install.consent_generation
      && current.instances?.some((entry) => entry.install_id === installId && entry.profile_key === profileKey);
  };
  const store = createAttributionCredentialStore({
    memoraxCodeHome: home, installId, backend: options.credentialBackend, signal,
    runtime: { timeoutMs: 250 },
    beforeReuse() {
      const { consent, install: current } = readAttributionIdentity(profile);
      if (!stillReserved(consent) || current?.install_id !== installId || current.credential_state === "not_started") {
        throw new Error("Unverified attribution credential ownership");
      }
    },
    async beforeCreate() {
      // The secure read has completed. Like the other callers sharing this
      // reservation, the creator can now offer a provisional binding. The
      // callback holds no grant, and a stop here still precedes any save.
      await options.onCredentialReady?.(reserved);
      signal?.throwIfAborted();
      await withAttributionConsentLock(profile, async () => {
        const consent = rememberAttributionInstance(profile, reserved.install, "writing");
        const updated = await updateProfile(profile, (current) => {
          if (current.install_id !== installId || current.installation_status !== "initializing") {
            throw new Error("Attribution initialization cancelled");
          }
          return { ...current, credential_state: "writing" };
        }, consent);
        if (!updated) throw new Error("Attribution initialization lost");
      });
      signal?.throwIfAborted();
      if (!stillReserved()) throw new Error("Attribution initialization cancelled");
    },
  });
  try {
    await store.createIfAbsent("at1_" + randomBytes(32).toString("base64url"));
  } catch (error) {
    if (!signal?.aborted && stillReserved()) await setCredentialIssue(profile, installId, "unavailable");
    throw error;
  }
  if (readAttributionConsent(profile).credential_issues?.some((item) => item.install_id === installId)) {
    await setCredentialIssue(profile, installId);
  }
  return withAttributionConsentLock(profile, async () => {
    const consent = readAttributionConsent(profile);
    if (!stillReserved(consent)) return disabled;
    let promoted = false;
    const install = await updateProfile(profile, (current) => {
      if (current.install_id !== installId || current.consent_generation !== reserved.install.consent_generation) {
        throw new Error("Attribution initialization superseded");
      }
      if (current.installation_status !== "initializing") return current;
      promoted = true;
      const pending = { ...current, installation_status: "pending" };
      delete pending.credential_state;
      delete pending.initializing_pid;
      return pending;
    }, consent);
    if (!install || !isActiveInstall(consent, install)) return disabled;
    // The profile rename and directory sync succeeded. Only this writer
    // may hand the verified marker directly to the local queue under the
    // same grant. Existing installations still require a fresh check.
    if (promoted) await onPromoted?.(install);
    return Object.freeze({ ...reserved, install });
  });
}

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

export async function updateAttributionInstall(options, update) {
  return updateProfile(options, update);
}

// Only callers holding the grant lock may pass their verified grant snapshot.
function updateProfile(options, update, consent) {
  if (typeof update !== "function") throw new TypeError("Attribution install update requires a function");
  const path = attributionInstallPath(options.memoraxCodeHome, options.profileKey);
  return locked(path, () => {
    const current = consent ? readProfileForGrant(options, consent) : readAttributionInstall(options);
    if (!current) return null;
    const next = update(Object.freeze(current));
    if (!validInstall(next) || next.profile_key !== options.profileKey || current.install_id !== next.install_id
      || current.consent_generation !== next.consent_generation) throw new TypeError("Invalid attribution identity change");
    publish(options.memoraxCodeHome, path, { ...next, updated_at: new Date().toISOString() }, options.signal);
    return Object.freeze(next);
  }, options.signal);
}

export async function updateAttributionDeliveryState(options, eventId, state) {
  if (!ATTRIBUTION_EVENT_DELIVERY_STATES.includes(state)) throw new TypeError("Attribution delivery state is invalid");
  return updateAttributionInstall(options, (install) => {
    const marker = install.activated.event_id === eventId ? "activated" : install.used?.event_id === eventId ? "used" : undefined;
    if (!marker) throw new Error("Attribution event does not match the installation");
    const next = install[marker].delivery_state === "confirmed" ? install
      : { ...install, [marker]: { ...install[marker], delivery_state: state } };
    if (marker === "used") rememberAttributionUse(options, next);
    return next;
  });
}

function readStoredInstall(options) {
  const path = attributionInstallPath(options.memoraxCodeHome, options.profileKey);
  const record = readJsonRuntimeRecord(path);
  if (record.status === "absent") return null;
  if (record.status === "present" && isLegacyInstall(record.value)) return null;
  if (record.status !== "present" || !validInstall(record.value) || record.value.profile_key !== options.profileKey
    || record.value.home_key !== attributionHomeKey(options.memoraxCodeHome)) {
    throw new Error("WorkBuddy attribution record is unreadable or invalid");
  }
  checkOwnership(options.memoraxCodeHome, options.profileKey, record.value.install_id);
  return record.value;
}

function readProfileForGrant(options, consent) {
  const stored = readStoredInstall(options);
  return stored && restoreAttributionUse(consent ?? readAttributionConsent(options), stored);
}

export function readAttributionInstall(options) {
  return readProfileForGrant(options);
}

// Use one grant revision to verify both the first-use checkpoint and the
// owning installation. No snapshot is reused across a credential operation.
export function readAttributionIdentity(options) {
  const consent = readAttributionConsent(options);
  return { consent, install: readProfileForGrant(options, consent) };
}

// Only a grant-locked writer may repair a replayed profile. Normal reads,
// including status, remain pure. restoreAttributionUse rejects conflicting
// markers and returns the original object when no repair is needed.
export async function reconcileAttributionInstall(options) {
  const stored = readStoredInstall(options);
  if (!stored) return null;
  const consent = readAttributionConsent(options);
  const restored = restoreAttributionUse(consent, stored);
  if (restored === stored || !isActiveInstall(consent, restored)) return restored;
  const limit = AbortSignal.timeout(30);
  const signal = options.signal && typeof AbortSignal.any === "function"
    ? AbortSignal.any([options.signal, limit]) : limit;
  return updateAttributionInstall({ ...options, signal }, (current) => {
    options.signal?.throwIfAborted();
    if (!isActiveInstall(consent, current) || current.install_id !== restored.install_id
      || current.used?.event_id !== restored.used.event_id || current.used.event_time !== restored.used.event_time) {
      throw new Error("First-use checkpoint changed");
    }
    // updateAttributionInstall re-read the current profile and restored its
    // verified marker under the profile lock. Never overwrite newer fields.
    return current;
  });
}

export function createAttributionEvent(install, eventName, now = new Date()) {
  if (!ATTRIBUTION_EVENT_NAMES.includes(eventName)) throw new TypeError("Attribution event name is unsupported");
  const marker = eventName === "plugin_activated" ? install.activated : install.used;
  if (!marker) throw new TypeError("Attribution event marker is missing");
  return Object.freeze({
    event_id: marker.event_id,
    event_name: eventName,
    event_time: marker.event_time ?? now.toISOString(),
    install_id: install.install_id,
    user_id: null,
  });
}

export function markFirstAttributionUse(install, now = new Date(), eventId) {
  if (install.used) return install;
  return Object.freeze({ ...install, used: Object.freeze({
    event_id: isInstallId(eventId) ? eventId : randomUUID(), event_name: "plugin_used", event_time: now.toISOString(), delivery_state: "pending",
  }) });
}

export function attributionDeliveryState(value) {
  return ATTRIBUTION_EVENT_DELIVERY_STATES.includes(value) ? value : null;
}

function validInstall(value) {
  return value?.version === ATTRIBUTION_RECORD_VERSION
    && value.client === ATTRIBUTION_CLIENT
    && isInstallId(value.install_id)
    && value.utm_source === ATTRIBUTION_SOURCE
    && isProfileKey(value.profile_key)
    && Number.isSafeInteger(value.consent_generation) && value.consent_generation > 0
    && typeof value.plugin_version === "string" && /^[0-9][a-zA-Z0-9.+-]{0,126}$/.test(value.plugin_version)
    && ATTRIBUTION_INSTALLATION_STATUSES.includes(value.installation_status)
    && validMarker(value.activated, "plugin_activated")
    && (value.installation_status !== "initializing" || !value.used && value.activated.delivery_state === "pending")
    && (value.used === undefined || validMarker(value.used, "plugin_used"));
}

function isLegacyInstall(value) {
  return value?.version === 1 && value.client === ATTRIBUTION_CLIENT && value.event_name === "plugin_activated"
    && isInstallId(value.install_id) && isInstallId(value.event_id)
    && typeof value.event_time === "string" && Number.isFinite(Date.parse(value.event_time))
    && typeof value.plugin_version === "string" && Boolean(value.plugin_version.trim())
    && Object.keys(value).every((key) => ["version", "client", "install_id", "event_id", "event_time", "event_name", "plugin_version"].includes(key));
}

function validMarker(value, name) {
  return value?.event_name === name
    && isInstallId(value.event_id)
    && canonicalAttributionTime(value.event_time) !== null
    && ATTRIBUTION_EVENT_DELIVERY_STATES.includes(value.delivery_state);
}

function resolveRequiredPath(value) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new TypeError("Attribution requires a valid directory path");
  return resolve(value);
}
