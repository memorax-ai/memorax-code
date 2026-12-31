import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { withJsonFileLockAsync } from "../config-utils.mjs";
import { writePrivateJsonRecord } from "../runtime-record.mjs";

export function isInstallId(value) {
  return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
}

// A local marker may retain an older explicit ISO offset. Do not let the
// permissive Date parser guess a timezone, normalize an invalid calendar
// date, or silently truncate precision beyond what the wire can represent.
export function canonicalAttributionTime(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?(Z|[+-]\d\d:\d\d)$/.exec(value);
  if (!match) return null;
  const [, wall, fraction = "", zone] = match;
  const local = wall + "." + fraction.padEnd(3, "0") + "Z";
  const instant = Date.parse(value);
  if (!Number.isFinite(instant) || new Date(local).toISOString() !== local) return null;
  const utc = new Date(instant).toISOString();
  return utc.length === 24 ? utc : null;
}

export function isProfileKey(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function locked(path, operation, signal) {
  // The lock is ephemeral. Avoid chmod and a directory flush for every
  // read when this process already owns a private directory.
  const directory = lstatSync(dirname(path), { throwIfNoEntry: false });
  const ready = process.platform !== "win32" && directory?.isDirectory()
    && directory.uid === process.getuid?.() && (directory.mode & 0o777) === 0o700;
  return withJsonFileLockAsync(path, operation, { signal, ensurePrivateDirectory: !ready });
}

// A visible rename is not a durable acknowledgement. Keep the source until
// the enclosing directory sync succeeds. Never undo a published stop.
export function publish(home, path, value, signal) {
  signal?.throwIfAborted();
  const result = writePrivateJsonRecord(path, value, { durableBoundary: home, directoryScope: signal });
  if (result.durability !== "confirmed") throw new Error("Attribution durability unconfirmed");
}
