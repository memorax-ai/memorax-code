import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isProcessGenerationAlive, withJsonFileLock } from "../config-utils.mjs";
import { repoMemoryRepositoryPath } from "./repo-memory-repository.mjs";
import { writePrivateJsonRecord } from "../runtime-record.mjs";

export const DEFAULT_REPO_MEMORY_JOB_MARKER_TTL_MS = 6 * 60 * 60 * 1000;
const REPO_MEMORY_JOB_MARKER_VERSION = 1;
const DEFAULT_STARTUP_LOCK_TTL_MS = 30 * 1000;
const DEFAULT_STARTUP_LOCK_GRACE_MS = 5 * 1000;
const DEFAULT_STARTUP_LOCK_WAIT_MS = 5 * 1000;

export function realpathRepo(repo) {
  return realpathSync(repo);
}

export function repoKeyForPath(repoRealpath) {
  return createHash("sha256").update(repoRealpath).digest("hex").slice(0, 24);
}

export function repoMemoryJobsDir(memoraxCodeHome) {
  return join(memoraxCodeHome, "repo-memory-jobs");
}

export function markerPathForRepo(memoraxCodeHome, repoRealpath) {
  const repoKey = repoKeyForPath(repoMemoryRepositoryPath(repoRealpath));
  const inProgressDir = join(repoMemoryJobsDir(memoraxCodeHome), "in-progress");
  return { repoKey, inProgressDir, markerPath: join(inProgressDir, `${repoKey}.json`) };
}

function legacyMarkerPathForRepo(home, repo) {
  return join(repoMemoryJobsDir(home), "in-progress", `${repoKeyForPath(repo)}.json`);
}

export function startupLockPathForRepo(memoraxCodeHome, repoRealpath) {
  const { repoKey, inProgressDir } = markerPathForRepo(memoraxCodeHome, repoRealpath);
  const lockDir = join(inProgressDir, `${repoKey}.lockdir`);
  return { repoKey, inProgressDir, lockDir, lockPath: join(lockDir, "lock.json") };
}

export function readActiveRepoMemoryJobMarker(input) {
  const { memoraxCodeHome, repoRealpath } = input;
  const { markerPath, repoKey } = markerPathForRepo(memoraxCodeHome, repoRealpath);
  const shared = classifyRepoMemoryJobMarker(markerPath, repoKey, input);
  if (shared.active) return shared;
  const legacyPath = legacyMarkerPathForRepo(memoraxCodeHome, repoRealpath);
  if (legacyPath === markerPath) return shared;

  const legacy = classifyRepoMemoryJobMarker(legacyPath, repoKeyForPath(repoRealpath), input);
  return legacy.active || shared.reason === "missing" ? legacy : shared;
}

function classifyRepoMemoryJobMarker(markerPath, repoKey, input) {
  if (!existsSync(markerPath)) return { active: false, reason: "missing", markerPath, repoKey };

  let marker;
  try {
    marker = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch {
    return { active: false, reason: "invalid_json", markerPath, repoKey };
  }

  // Native lease guards retain v1 PID compatibility. Classify without deleting a
  // record that another process may replace; writers hold the startup lock.
  if (marker?.version === 2 || (marker?.version === 1 && marker.ownerKind === "lease")) {
    const startedAtMs = Date.parse(marker.startedAt || "");
    const expiresAtMs = Date.parse(marker.leaseExpiresAt || "");
    const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const valid = marker.ownerKind === "lease"
      && markerRepositoryMatches(marker, repoKey)
      && ["build", "update"].includes(marker.mode)
      && [marker.jobId, marker.jobPath, marker.runner, marker.runId].every(isNonEmptyString)
      && Number.isFinite(startedAtMs) && Number.isFinite(expiresAtMs)
      && expiresAtMs > startedAtMs
      && expiresAtMs - startedAtMs <= DEFAULT_REPO_MEMORY_JOB_MARKER_TTL_MS
      && startedAtMs <= nowMs;
    const legacyEnvelope = marker.version !== 1 || (Number.isSafeInteger(marker.pid) && marker.pid > 0
      && isNonEmptyString(marker.outputLogPath) && isNonEmptyString(marker.finalMessagePath));
    if (!valid || !legacyEnvelope) return { active: true, reason: "invalid_lease", marker, markerPath, repoKey };
    if (marker.version === 1) {
      try { process.kill(marker.pid, 0); } catch (error) {
        if (error?.code !== "EPERM") return { active: false, reason: "pid_not_running", marker, markerPath, repoKey };
      }
    }
    return { active: nowMs < expiresAtMs, reason: nowMs < expiresAtMs ? "leased" : "ttl_expired", marker, markerPath, repoKey };
  }

  if (marker?.version !== REPO_MEMORY_JOB_MARKER_VERSION) {
    return {
      active: false,
      reason: Number.isInteger(marker?.version) ? "unsupported_version" : "invalid_record",
      marker,
      markerPath,
      repoKey,
    };
  }
  if (!markerRepositoryMatches(marker, repoKey)) {
    return { active: false, reason: "repo_mismatch", marker, markerPath, repoKey };
  }
  if (
    !["build", "update"].includes(marker.mode)
    || !isNonEmptyString(marker.jobId)
    || !isNonEmptyString(marker.jobPath)
    || !isNonEmptyString(marker.outputLogPath)
    || !isNonEmptyString(marker.finalMessagePath)
    || !isNonEmptyString(marker.runner)
    || !isNonEmptyString(marker.runId)
  ) {
    return { active: false, reason: "invalid_record", marker, markerPath, repoKey };
  }
  if (!Number.isInteger(marker.pid) || marker.pid <= 0) {
    return { active: false, reason: "invalid_pid", marker, markerPath, repoKey };
  }

  const ttlMs = Number.isInteger(input.ttlMs) && input.ttlMs > 0 ? input.ttlMs : DEFAULT_REPO_MEMORY_JOB_MARKER_TTL_MS;
  const startedAtMs = Date.parse(marker.startedAt || "");
  const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  if (!Number.isFinite(startedAtMs) || nowMs - startedAtMs > ttlMs) {
    return { active: false, reason: "ttl_expired", marker, markerPath, repoKey };
  }

  try {
    process.kill(marker.pid, 0);
  } catch (error) {
    if (error?.code === "EPERM") return { active: true, marker, markerPath, repoKey };
    return { active: false, reason: "pid_not_running", marker, markerPath, repoKey };
  }

  return { active: true, marker, markerPath, repoKey };
}

export function writeRepoMemoryJobMarker(input) {
  const { inProgressDir, markerPath } = markerPathForRepo(input.memoraxCodeHome, input.marker.repo);
  mkdirSync(inProgressDir, { recursive: true });
  writePrivateJsonRecord(markerPath, input.marker, { durableBoundary: input.memoraxCodeHome });
  const legacyPath = legacyMarkerPathForRepo(input.memoraxCodeHome, input.marker.repo);
  if (legacyPath !== markerPath) writePrivateJsonRecord(legacyPath, { ...input.marker, repoKey: repoKeyForPath(input.marker.repo) }, { durableBoundary: input.memoraxCodeHome });
  return markerPath;
}

export function removeRepoMemoryJobMarkerIfOwned(input) {
  if (input.lock === undefined) {
    return withRepoMemoryStartupLock(input, (lock) => removeRepoMemoryJobMarkerIfOwned({ ...input, lock }));
  }
  if (!isRepoMemoryStartupLockOwned(input.lock) || !isNonEmptyString(input.jobId) || !isNonEmptyString(input.runId)) return false;
  const info = markerPathForRepo(input.memoraxCodeHome, input.repoRealpath);
  const legacyPath = legacyMarkerPathForRepo(input.memoraxCodeHome, input.repoRealpath);
  const expectedLock = join(info.inProgressDir, `${info.repoKey}.lockdir`);
  const expectedLegacy = join(info.inProgressDir, `${repoKeyForPath(input.repoRealpath)}.lockdir`);
  if (input.lock.lockDir !== expectedLock || (expectedLegacy !== expectedLock && input.lock.legacyLock?.lockDir !== expectedLegacy)) return false;
  const removed = removeMatchingMarker(info.markerPath, input);
  const removedLegacy = legacyPath !== info.markerPath && removeMatchingMarker(legacyPath, input);
  return removed || removedLegacy;
}

function removeMatchingMarker(path, input) {
  try {
    const marker = JSON.parse(readFileSync(path, "utf8"));
    if (marker?.jobId !== input.jobId || marker?.runId !== input.runId) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

export function tryAcquireRepoMemoryStartupLock(input) {
  const info = startupLockPathForRepo(input.memoraxCodeHome, input.repoRealpath);
  const legacyKey = repoKeyForPath(input.repoRealpath);
  const repoKey = input.legacy ? legacyKey : info.repoKey;
  const lockDir = join(info.inProgressDir, `${repoKey}.lockdir`);
  const paths = { lockDir, lockPath: join(lockDir, "lock.json"), repoKey };
  mkdirSync(info.inProgressDir, { recursive: true });

  const blocked = (reason = "locked") => ({ acquired: false, reason, ...paths });
  const timeoutMs = Number.isInteger(input.timeoutMs) && input.timeoutMs >= 0
    ? Math.min(input.timeoutMs, DEFAULT_STARTUP_LOCK_WAIT_MS) : 100;
  const deadline = performance.now() + timeoutMs;
  const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()));
  let creation = createStartupLockDirectory(paths, remaining());
  if (creation?.exists) {
    const previous = readStartupLockSnapshot(paths);
    const state = classifyStartupLock(previous, input);
    if (!state.stale) return blocked(state.reason);
    const trash = withStartupClaim(join(lockDir, ".reap-claim"), () =>
      withStartupClaim(`${lockDir}.transition`, () => {
        const current = readStartupLockSnapshot(paths);
        // The claim changes directory mtime. Reuse the pre-claim age only for
        // this exact directory, lock file and raw record.
        if (!sameStartupLockSnapshot(previous, current) || !classifyStartupLock(current, input, previous.mtimeMs).stale) return false;
        return detachStartupLockDirectory(lockDir);
      }, remaining()), 1);
    if (!trash) return blocked();
    removePath(trash);
    creation = createStartupLockDirectory(paths, remaining());
  }

  const empty = creation?.empty;
  if (!empty || empty.raw !== undefined) return blocked();
  const lock = withStartupClaim(`${lockDir}.transition`, () => publishStartupLock(paths, empty, input), remaining());
  if (!lock) return blocked();
  if (!input.legacy && legacyKey !== repoKey) {
    let legacy;
    try {
      legacy = tryAcquireRepoMemoryStartupLock({ ...input, legacy: true, timeoutMs: remaining() });
    } catch (error) {
      releaseRepoMemoryStartupLock(lock);
      throw error;
    }
    if (!legacy.acquired) {
      releaseRepoMemoryStartupLock(lock);
      return legacy;
    }
    lock.legacyLock = legacy.lock;
  }
  return { acquired: true, lock };
}

function createStartupLockDirectory(paths, waitMs) {
  if (lstatSync(paths.lockDir, { throwIfNoEntry: false })) return { exists: true };
  // The stable path serializes mkdir and its first identity read with other
  // generations' renames. It is released before the business lock is returned.
  return withStartupClaim(`${paths.lockDir}.transition`, () => {
    try { mkdirSync(paths.lockDir, { mode: 0o700 }); } catch (error) {
      if (error?.code === "EEXIST") return { exists: true };
      throw error;
    }
    return { empty: readStartupLockSnapshot(paths) };
  }, waitMs);
}

function publishStartupLock(paths, empty, input) {
  if (!sameStartupLockSnapshot(empty, readStartupLockSnapshot(paths))) return false;
  const record = {
    version: 1, repo: input.repoRealpath, repoKey: paths.repoKey, pid: process.pid, token: randomUUID(),
    startedAt: new Date(Number.isFinite(input.nowMs) ? input.nowMs : Date.now()).toISOString(),
    processStartedAt: new Date(performance.timeOrigin).toISOString(),
    lockDir: paths.lockDir, lockPath: paths.lockPath,
  };
  const temporary = join(paths.lockDir, `lock.json.${record.token}.tmp`);
  const raw = `${JSON.stringify(record, null, 2)}\n`;
  try {
    writeFileSync(temporary, raw, { flag: "wx", mode: 0o600 });
    if (!sameStartupLockSnapshot(empty, readStartupLockSnapshot(paths))) return false;
    renameSync(temporary, paths.lockPath);
    const published = readStartupLockSnapshot(paths);
    if (published?.dirIdentity !== empty.dirIdentity || published.raw !== raw) return false;
    return { ...record, dirIdentity: published.dirIdentity, fileIdentity: published.fileIdentity };
  } catch (error) {
    try {
      if (sameStartupLockSnapshot(empty, readStartupLockSnapshot(paths))) removePath(detachStartupLockDirectory(paths.lockDir));
    } catch { /* Preserve the publication error; an inaccessible instance must age out. */ }
    throw error;
  } finally {
    removePath(temporary);
  }
}

export function isRepoMemoryStartupLockOwned(lock) {
  return singleStartupLockOwned(lock) && (!lock.legacyLock || isRepoMemoryStartupLockOwned(lock.legacyLock));
}

function singleStartupLockOwned(lock) {
  if (!lock?.token || typeof lock.lockDir !== "string" || lock.lockPath !== join(lock.lockDir, "lock.json")
    || !lock.dirIdentity || !lock.fileIdentity) return false;
  try {
    const snapshot = readStartupLockSnapshot(lock);
    if (snapshot?.dirIdentity !== lock.dirIdentity || snapshot.fileIdentity !== lock.fileIdentity) return false;
    const current = JSON.parse(snapshot.raw);
    return current?.token === lock.token && current.pid === process.pid && current.processStartedAt === lock.processStartedAt;
  } catch {
    return false;
  }
}

export function assertRepoMemoryStartupLockOwned(lock) {
  if (!isRepoMemoryStartupLockOwned(lock)) throw new Error("repo memory startup lock ownership lost");
}

export function releaseRepoMemoryStartupLock(lock) {
  try {
    if (lock?.legacyLock) releaseRepoMemoryStartupLock(lock.legacyLock);
  } finally {
    releaseSingleStartupLock(lock);
  }
}

function releaseSingleStartupLock(lock) {
  if (!singleStartupLockOwned(lock)) return;
  let trash;
  try {
    trash = withStartupClaim(`${lock.lockDir}.transition`, () =>
      singleStartupLockOwned(lock) && detachStartupLockDirectory(lock.lockDir), 100);
  } catch (error) {
    try { withdrawOwnedStartupRecord(lock); } catch { /* Report the original release failure. */ }
    throw error;
  }
  if (trash) removePath(trash);
  else withdrawOwnedStartupRecord(lock);
}

function withdrawOwnedStartupRecord(lock) {
  // A paused transition must not leave this live PID blocking future jobs.
  // Withdraw through the verified file descriptor, never through a path that
  // might now refer to a successor. An empty v1 record ages out on both runtimes.
  let fd;
  try {
    fd = openSync(lock.lockPath, "r+");
    if (startupFileIdentity(fstatSync(fd, { bigint: true })) !== lock.fileIdentity) return;
    const current = JSON.parse(readFileSync(fd, "utf8"));
    if (current?.token === lock.token && current.pid === process.pid && singleStartupLockOwned(lock)) {
      ftruncateSync(fd, 0);
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && !["ENOENT", "ENOTDIR"].includes(error?.code)) throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function withRepoMemoryStartupLock(input, callback) {
  const timeoutMs = Number.isInteger(input.timeoutMs) && input.timeoutMs >= 0 ? input.timeoutMs : DEFAULT_STARTUP_LOCK_WAIT_MS;
  const deadline = performance.now() + timeoutMs;
  while (true) {
    const result = tryAcquireRepoMemoryStartupLock({ ...input, timeoutMs: Math.max(0, Math.ceil(deadline - performance.now())) });
    if (result.acquired) {
      try {
        const value = callback(result.lock);
        if (value && typeof value.then === "function") throw new TypeError("repo memory startup lock callback must be synchronous");
        return value;
      } finally {
        releaseRepoMemoryStartupLock(result.lock);
      }
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    sleep(Math.min(25, remaining));
  }
}

export function waitForActiveRepoMemoryJobMarker(input) {
  const timeoutMs = Number.isInteger(input.timeoutMs) && input.timeoutMs >= 0 ? input.timeoutMs : 2000;
  const intervalMs = Number.isInteger(input.intervalMs) && input.intervalMs > 0 ? input.intervalMs : 50;
  const started = Date.now();
  let state = readActiveRepoMemoryJobMarker(input);
  while (!state.active && Date.now() - started < timeoutMs) {
    sleep(intervalMs);
    state = readActiveRepoMemoryJobMarker(input);
  }
  return state.active ? state : { active: false, reason: "timeout", markerPath: state.markerPath, repoKey: state.repoKey };
}

function startupFileIdentity(stat) {
  // Decimal strings preserve bigint precision on the JSON-safe handle.
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function readStartupLockSnapshot({ lockDir, lockPath }) {
  try {
    const options = { bigint: true, throwIfNoEntry: false };
    const dir = lstatSync(lockDir, options);
    if (!dir?.isDirectory()) return undefined;
    const file = lstatSync(lockPath, options);
    if (file && !file.isFile()) return undefined;
    return {
      dirIdentity: startupFileIdentity(dir),
      mtimeMs: Number(dir.mtimeMs),
      fileIdentity: file && startupFileIdentity(file),
      raw: file && readFileSync(lockPath, "utf8"),
    };
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "EPERM"].includes(error?.code)) return undefined;
    throw error;
  }
}

function sameStartupLockSnapshot(before, current) {
  return Boolean(before && current && current.dirIdentity === before.dirIdentity
    && current.fileIdentity === before.fileIdentity && current.raw === before.raw);
}

function classifyStartupLock(snapshot, input, mtimeMs = snapshot?.mtimeMs) {
  if (!snapshot) return { stale: false, reason: "locked" };
  let lock;
  if (snapshot.raw !== undefined) {
    try { lock = JSON.parse(snapshot.raw); } catch { /* An interrupted v1 writer gets its initialization grace. */ }
  }
  if (!lock || typeof lock !== "object") {
    const ttlMs = Number.isInteger(input.ttlMs) && input.ttlMs > 0 ? input.ttlMs : DEFAULT_STARTUP_LOCK_TTL_MS;
    const graceMs = Number.isInteger(input.graceMs) && input.graceMs > 0 ? input.graceMs : DEFAULT_STARTUP_LOCK_GRACE_MS;
    const ageMs = (Number.isFinite(input.nowMs) ? input.nowMs : Date.now()) - mtimeMs;
    if (ageMs < Math.min(ttlMs, graceMs)) return { stale: false, reason: "initializing" };
    return { stale: true, reason: "missing_lock_file" };
  }
  if (!Number.isFinite(Date.parse(lock.startedAt))) return { stale: true, reason: "ttl_expired" };
  if (!Number.isSafeInteger(lock.pid) || lock.pid <= 0) return { stale: true, reason: "invalid_pid" };
  // Slow preparation retains the lock while that generation of the PID lives.
  return isProcessGenerationAlive(lock.pid, Date.parse(lock.processStartedAt))
    ? { stale: false, reason: "locked" }
    : { stale: true, reason: "pid_not_running" };
}

function withStartupClaim(path, operation, timeoutMs) {
  try {
    // The JSON lock supplies exclusive creation, dead-claim recovery and
    // ownership-checked release. Never recreate a directory that just moved.
    return withJsonFileLock(path, operation, {
      ensurePrivateDirectory: false, timeoutMs,
    });
  } catch (error) {
    if (["JSON_FILE_LOCK_TIMEOUT", "ENOENT", "ENOTDIR"].includes(error?.code)) return false;
    throw error;
  }
}

function detachStartupLockDirectory(lockDir) {
  const trashDir = `${lockDir}.reap-${process.pid}-${randomUUID()}`;
  renameSync(lockDir, trashDir);
  return trashDir;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function markerRepositoryMatches(marker, repoKey) {
  try {
    return marker?.repoKey === repoKey
      && (repoKeyForPath(repoMemoryRepositoryPath(marker.repo)) === repoKey || repoKeyForPath(marker.repo) === repoKey);
  } catch {
    return false;
  }
}

function removePath(path) {
  try {
    rmSync(path, { force: true, recursive: true });
  } catch {
    // Best-effort cleanup only.
  }
}
