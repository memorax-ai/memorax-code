import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as markerApi from "../src/repo-memory/repo-memory-job-marker.mjs";
import { waitForBarrier } from "./support/repo-memory-startup-lock-barrier.mjs";
import {
  markerPathForRepo,
  readActiveRepoMemoryJobMarker,
  releaseRepoMemoryStartupLock,
  repoMemoryJobsDir,
  startupLockPathForRepo,
  tryAcquireRepoMemoryStartupLock,
} from "../src/repo-memory/repo-memory-job-marker.mjs";

test("reading rejected PID markers preserves every record byte for the writer", async (t) => {
  const fixture = createFixture(t);
  const exited = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(exited.status, 0);
  const { markerPath } = markerPathForRepo(fixture.memoraxCodeHome, fixture.repoRealpath);
  for (const [reason, changes] of [
    ["invalid_json", {}], ["unsupported_version", { version: 3 }], ["invalid_record", { runId: undefined }],
    ["repo_mismatch", { repoKey: "other" }], ["invalid_pid", { pid: 0 }],
    ["ttl_expired", { startedAt: "2000-01-01T00:00:00Z" }], ["pid_not_running", { pid: exited.pid }],
  ]) {
    await t.test(reason, () => {
      writeMarker(fixture, changes);
      if (reason === "invalid_json") writeFileSync(markerPath, "{");
      const original = readFileSync(markerPath);
      const state = readActiveRepoMemoryJobMarker(fixture);
      assert.equal(state.active, false);
      assert.equal(state.reason, reason);
      assert.equal(state.markerPath, markerPath);
      assert.deepEqual(readFileSync(markerPath), original);
    });
  }
});

test("repo memory startup lock release preserves a replaced lock", (t) => {
  const fixture = createFixture(t);
  const first = tryAcquireRepoMemoryStartupLock(fixture);
  assert.equal(first.acquired, true);
  releaseRepoMemoryStartupLock(first.lock);
  const second = tryAcquireRepoMemoryStartupLock(fixture);
  assert.equal(second.acquired, true);
  releaseRepoMemoryStartupLock(first.lock);
  assert.equal(existsSync(second.lock.lockDir), true);
  releaseRepoMemoryStartupLock(second.lock);
  assert.equal(existsSync(second.lock.lockDir), false);
});

test("repo memory startup locks stay owned while a slow preparer is alive", (t) => {
  const fixture = createFixture(t);
  const first = tryAcquireRepoMemoryStartupLock({ ...fixture, nowMs: Date.now() - 31_000 });
  assert.equal(first.acquired, true);
  t.after(() => releaseRepoMemoryStartupLock(first.lock));
  const competing = tryAcquireRepoMemoryStartupLock(fixture);
  if (competing.acquired) releaseRepoMemoryStartupLock(competing.lock);
  assert.equal(competing.acquired, false);
  assert.equal(competing.reason, "locked");
});

test("repo memory startup locks are recoverable after their owner exits", (t) => {
  const fixture = createFixture(t);
  const first = tryAcquireRepoMemoryStartupLock(fixture);
  const exited = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(exited.status, 0);
  writeFileSync(first.lock.lockPath, JSON.stringify({ ...first.lock, pid: exited.pid }));
  const next = tryAcquireRepoMemoryStartupLock(fixture);
  t.after(() => releaseRepoMemoryStartupLock(next.lock));
  assert.equal(next.acquired, true);
  assert.notEqual(next.lock.token, first.lock.token);
});

for (const obsolete of ["dead-process record", "old empty directory", "paused initializer"]) {
  for (const replacement of ["published", "initializing"]) {
    test(`delayed startup preserves the next owner (${obsolete}, ${replacement})`, (t) => {
      const fixture = createFixture(t);
      const root = dirname(fixture.repoRealpath);
      const { lockDir, lockPath } = startupLockPathForRepo(fixture.memoraxCodeHome, fixture.repoRealpath);
      const old = new Date(Date.now() - 60_000);
      if (obsolete !== "paused initializer") {
        mkdirSync(lockDir, { recursive: true });
        if (obsolete === "dead-process record") {
          const exited = spawnSync(process.execPath, ["-e", ""]);
          assert.equal(exited.status, 0);
          writeFileSync(lockPath, JSON.stringify({ version: 1, pid: exited.pid, startedAt: old.toISOString() }));
        }
        utimesSync(lockDir, old, old);
      }
      const driver = fileURLToPath(new URL("./support/repo-memory-startup-lock-barrier.mjs", import.meta.url));
      const child = spawn(process.execPath, [driver, root, obsolete === "paused initializer" ? "publish" : "reap"], { stdio: "inherit" });
      let next, intercept, observeCreation;
      try {
        waitForBarrier(join(root, "before-claim"));
        if (obsolete === "paused initializer") utimesSync(lockDir, old, old);
        const resume = () => {
          writeFileSync(join(root, "resume"), "");
          waitForBarrier(join(root, "finished"));
          assert.equal(JSON.parse(readFileSync(join(root, "result"), "utf8")).acquired, false);
        };
        if (replacement === "initializing") {
          let created = false;
          const mkdir = fs.mkdirSync;
          observeCreation = t.mock.method(fs, "mkdirSync", (...args) => {
            const result = mkdir(...args);
            if (args[0] === lockDir) created = true;
            return result;
          });
          const open = fs.openSync;
          intercept = t.mock.method(fs, "openSync", (...args) => {
            if (created && args[0] === `${lockDir}.transition.lock` && args[1] === "wx") {
              created = false;
              assert.equal(existsSync(lockPath), false);
              resume();
              assert.ok(existsSync(lockDir));
              assert.equal(existsSync(lockPath), false);
            }
            return open(...args);
          });
          syncBuiltinESMExports();
        }
        next = tryAcquireRepoMemoryStartupLock(fixture);
        assert.equal(next.acquired, true);
        const original = readFileSync(lockPath);
        if (replacement === "published") resume();
        assert.deepEqual(readFileSync(lockPath), original);
        assert.equal(markerApi.isRepoMemoryStartupLockOwned(next.lock), true);
      } finally {
        child.kill();
        intercept?.mock.restore();
        observeCreation?.mock.restore();
        syncBuiltinESMExports();
        releaseRepoMemoryStartupLock(next?.lock);
      }
    });
  }
}

test("creating a lock directory and capturing its identity share a transition", (t) => {
  const fixture = createFixture(t);
  const root = dirname(fixture.repoRealpath);
  const { lockDir, lockPath } = startupLockPathForRepo(fixture.memoraxCodeHome, fixture.repoRealpath);
  const driver = fileURLToPath(new URL("./support/repo-memory-startup-lock-barrier.mjs", import.meta.url));
  const child = spawn(process.execPath, [driver, root, "before-identity"], { stdio: "inherit" });
  try {
    waitForBarrier(join(root, "before-claim"));
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockDir, old, old);
    assert.equal(tryAcquireRepoMemoryStartupLock({ ...fixture, timeoutMs: 20 }).acquired, false);
    assert.equal(existsSync(lockDir), true);
    assert.equal(existsSync(lockPath), false);
    writeFileSync(join(root, "resume"), "");
    waitForBarrier(join(root, "finished"));
    assert.equal(JSON.parse(readFileSync(join(root, "result"), "utf8")).acquired, true);
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, child.pid);
    assert.equal(existsSync(`${lockDir}.transition.lock`), false);
  } finally {
    child.kill();
  }
});

test("a misplaced reaper claim cannot block the new owner's publication or release", (t) => {
  const fixture = createFixture(t);
  const { lockDir } = startupLockPathForRepo(fixture.memoraxCodeHome, fixture.repoRealpath);
  const mkdir = fs.mkdirSync;
  const intercept = t.mock.method(fs, "mkdirSync", (...args) => {
    const result = mkdir(...args);
    if (args[0] === lockDir) writeFileSync(join(lockDir, ".reap-claim.lock"), JSON.stringify({ pid: process.pid, ownerId: "fixture" }));
    return result;
  });
  syncBuiltinESMExports();
  try {
    const result = tryAcquireRepoMemoryStartupLock(fixture);
    assert.equal(result.acquired, true);
    assert.ok(markerApi.isRepoMemoryStartupLockOwned(result.lock));
    releaseRepoMemoryStartupLock(result.lock);
    assert.equal(existsSync(lockDir), false);
  } finally {
    intercept.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a releasing owner can relinquish its verified inode while a transition is busy", (t) => {
  const fixture = createFixture(t);
  const { lock } = tryAcquireRepoMemoryStartupLock(fixture);
  const transition = `${lock.lockDir}.transition.lock`;
  assert.equal(existsSync(transition), false);
  writeFileSync(transition, JSON.stringify({ pid: process.pid, processStartedAt: lock.processStartedAt, ownerId: "fixture" }));
  releaseRepoMemoryStartupLock(lock);
  assert.equal(readFileSync(lock.lockPath, "utf8"), "");
  assert.equal(markerApi.isRepoMemoryStartupLockOwned(lock), false);
  rmSync(transition);
  const next = tryAcquireRepoMemoryStartupLock({ ...fixture, nowMs: Date.now() + 10_000 });
  assert.equal(next.acquired, true);
  releaseRepoMemoryStartupLock(next.lock);
});

test("startup lock recovery respects process generations and abandoned claims", (t) => {
  const fixture = createFixture(t);
  const { lockDir, lockPath } = startupLockPathForRepo(fixture.memoraxCodeHome, fixture.repoRealpath);
  mkdirSync(lockDir, { recursive: true });
  const old = "2000-01-01T00:00:00Z";
  writeFileSync(lockPath, JSON.stringify({ version: 1, pid: process.pid, processStartedAt: old, startedAt: old }));
  const claim = join(lockDir, ".reap-claim.lock");
  const live = JSON.stringify({ pid: process.pid, processStartedAt: new Date(performance.timeOrigin).toISOString(), createdAt: old });
  writeFileSync(claim, live);
  assert.equal(tryAcquireRepoMemoryStartupLock(fixture).acquired, false);
  assert.equal(readFileSync(claim, "utf8"), live);
  const exited = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(exited.status, 0);
  writeFileSync(claim, JSON.stringify({ pid: exited.pid, processStartedAt: old, createdAt: old }));
  const result = tryAcquireRepoMemoryStartupLock(fixture);
  assert.equal(result.acquired, true);
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).processStartedAt, new Date(performance.timeOrigin).toISOString());
  releaseRepoMemoryStartupLock(result.lock);
});

test("marker removal uses its own repository lock and the callback always releases it", (t) => {
  const fixture = createFixture(t);
  writeMarker(fixture, {});
  const action = { ...fixture, jobId: "existing-job", runId: "existing-run", timeoutMs: 0 };
  const other = createFixture(t);
  const foreign = tryAcquireRepoMemoryStartupLock(other);
  assert.equal(markerApi.removeRepoMemoryJobMarkerIfOwned({ ...action, lock: foreign.lock }), false);
  releaseRepoMemoryStartupLock(foreign.lock);
  assert.throws(() => markerApi.withRepoMemoryStartupLock(fixture, (lock) => {
    assert.equal(markerApi.removeRepoMemoryJobMarkerIfOwned(action), false);
    assert.equal(markerApi.removeRepoMemoryJobMarkerIfOwned({ ...action, lock, jobId: "another" }), false);
    throw new Error("fixture callback failed");
  }), /fixture callback failed/);
  assert.equal(markerApi.withRepoMemoryStartupLock(fixture, (lock) => {
    assert.equal(markerApi.isRepoMemoryStartupLockOwned(lock), true);
    assert.equal(markerApi.removeRepoMemoryJobMarkerIfOwned({ ...action, lock }), true);
    return "removed";
  }), "removed");
  writeMarker(fixture, {});
  assert.equal(markerApi.removeRepoMemoryJobMarkerIfOwned(action), true);
});

test("shared and legacy markers preserve active ownership and both records' bytes", async (t) => {
  const fixture = createGitFixture(t);
  const { memoraxCodeHome, repoRealpath } = fixture;
  const shared = markerPathForRepo(memoraxCodeHome, repoRealpath);
  const legacyKey = markerApi.repoKeyForPath(repoRealpath);
  const legacyPath = join(shared.inProgressDir, `${legacyKey}.json`);
  assert.notEqual(shared.markerPath, legacyPath);
  writeMarker(fixture, {});
  const base = JSON.parse(readFileSync(shared.markerPath, "utf8"));
  const expired = { startedAt: new Date(0).toISOString() };
  const invalidLease = { version: 2, ownerKind: "lease", leaseExpiresAt: "invalid" };
  const bytes = (path) => existsSync(path) ? readFileSync(path) : undefined;
  for (const [name, current, legacy, expected, active, reason] of [
    ["expired shared, active legacy", expired, {}, "legacy", true],
    ["both active", {}, {}, "shared", true],
    ["invalid shared lease, active legacy", invalidLease, {}, "shared", true, "invalid_lease"],
    ["both inactive", expired, { pid: 0 }, "shared", false, "ttl_expired"],
    ["only inactive legacy", undefined, { pid: 0 }, "legacy", false, "invalid_pid"],
    ["only inactive shared", expired, undefined, "shared", false, "ttl_expired"],
  ]) {
    await t.test(name, () => {
      for (const [path, repoKey, jobId, changes] of [
        [shared.markerPath, shared.repoKey, "shared", current], [legacyPath, legacyKey, "legacy", legacy],
      ]) {
        if (changes === undefined) rmSync(path, { force: true });
        else writeFileSync(path, `${JSON.stringify({ ...base, repoKey, jobId, ...changes })}\n`);
      }
      const before = [bytes(shared.markerPath), bytes(legacyPath)];
      const result = readActiveRepoMemoryJobMarker(fixture);
      assert.equal(result.active, active);
      assert.equal(result.reason, reason);
      assert.equal(result.marker.jobId, expected);
      assert.equal(result.markerPath, expected === "shared" ? shared.markerPath : legacyPath);
      assert.equal(result.repoKey, expected === "shared" ? shared.repoKey : legacyKey);
      assert.deepEqual([bytes(shared.markerPath), bytes(legacyPath)], before);
    });
  }
});

test("a repository with one marker path keeps its active record intact", (t) => {
  const fixture = createFixture(t);
  writeMarker(fixture, {});
  const { repoKey, markerPath } = markerPathForRepo(fixture.memoraxCodeHome, fixture.repoRealpath);
  assert.equal(repoKey, markerApi.repoKeyForPath(fixture.repoRealpath));
  const before = readFileSync(markerPath);
  const state = readActiveRepoMemoryJobMarker(fixture);
  assert.equal(state.active, true);
  assert.equal(state.markerPath, markerPath);
  assert.deepEqual(readFileSync(markerPath), before);
});

test("cleanup retries remove a matching legacy marker independently of the shared marker", (t) => {
  const fixture = createGitFixture(t);
  const { memoraxCodeHome, repoRealpath } = fixture;
  const { markerPath, inProgressDir } = markerPathForRepo(memoraxCodeHome, repoRealpath);
  const legacyPath = join(inProgressDir, `${markerApi.repoKeyForPath(repoRealpath)}.json`);
  assert.notEqual(markerPath, legacyPath);

  writeMarker(fixture, {});
  const previous = readActiveRepoMemoryJobMarker(fixture).marker;
  const action = { ...fixture, jobId: previous.jobId, runId: previous.runId };
  markerApi.writeRepoMemoryJobMarker({ memoraxCodeHome, marker: previous });
  rmSync(markerPath);
  assert.equal(markerApi.removeRepoMemoryJobMarkerIfOwned(action), true);
  assert.equal(existsSync(legacyPath), false);
  assert.equal(markerApi.removeRepoMemoryJobMarkerIfOwned(action), false);

  markerApi.writeRepoMemoryJobMarker({ memoraxCodeHome, marker: previous });
  writeMarker(fixture, { jobId: "next-job", runId: "next-run" });
  const successor = readFileSync(markerPath);
  assert.equal(markerApi.removeRepoMemoryJobMarkerIfOwned(action), true);
  assert.deepEqual(readFileSync(markerPath), successor);
  assert.equal(existsSync(legacyPath), false);
});

test("replacing lock.json with a copy of its token invalidates the old file handle", (t) => {
  const fixture = createFixture(t);
  const { lock } = tryAcquireRepoMemoryStartupLock(fixture);
  const original = readFileSync(lock.lockPath);
  renameSync(lock.lockPath, join(lock.lockDir, "previous.json"));
  writeFileSync(lock.lockPath, original);
  assert.equal(markerApi.isRepoMemoryStartupLockOwned(lock), false);
  assert.throws(() => markerApi.assertRepoMemoryStartupLockOwned(lock), /startup lock ownership lost/);
  releaseRepoMemoryStartupLock(lock);
  assert.deepEqual(readFileSync(lock.lockPath), original);
});

test("repo memory lease markers remain active without a process PID", (t) => {
  const fixture = createFixture(t);
  const nowMs = Date.now();
  writeMarker(fixture, {
    version: 2, ownerKind: "lease", pid: undefined,
    startedAt: new Date(nowMs).toISOString(),
    leaseExpiresAt: new Date(nowMs + 60_000).toISOString(),
  });
  const active = readActiveRepoMemoryJobMarker({ ...fixture, nowMs });
  assert.equal(active.active, true);
  assert.equal(active.reason, "leased");
  const expired = readActiveRepoMemoryJobMarker({ ...fixture, nowMs: nowMs + 60_001 });
  assert.equal(expired.active, false);
  assert.equal(expired.reason, "ttl_expired");
  assert.equal(existsSync(expired.markerPath), true, "a reader must not unlink a lease another owner may replace");
});

test("malformed lease markers fail closed without deleting ownership", (t) => {
  const fixture = createFixture(t);
  writeMarker(fixture, { version: 2, ownerKind: "lease", pid: undefined, leaseExpiresAt: "invalid" });
  const state = readActiveRepoMemoryJobMarker(fixture);
  assert.equal(state.active, true);
  assert.equal(state.reason, "invalid_lease");
  assert.equal(existsSync(state.markerPath), true);
});

test("future and excessively long lease markers cannot expire open", (t) => {
  const fixture = createFixture(t);
  const nowMs = Date.now();
  for (const [startedAtMs, expiresAtMs] of [[nowMs + 60_000, nowMs + 120_000], [nowMs, nowMs + 7 * 60 * 60 * 1000]]) {
    writeMarker(fixture, { version: 2, ownerKind: "lease", startedAt: new Date(startedAtMs).toISOString(), leaseExpiresAt: new Date(expiresAtMs).toISOString() });
    const state = readActiveRepoMemoryJobMarker({ ...fixture, nowMs });
    assert.equal(state.active, true);
    assert.equal(state.reason, "invalid_lease");
  }
});

function createFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "repo-memory-job-state-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  return { memoraxCodeHome: join(root, "memorax-code"), repoRealpath: realpathSync(repo) };
}

function createGitFixture(t) {
  const fixture = createFixture(t);
  const gitDir = join(fixture.repoRealpath, ".git");
  mkdirSync(join(gitDir, "objects"), { recursive: true });
  mkdirSync(join(gitDir, "refs"));
  writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  return fixture;
}

function writeMarker({ memoraxCodeHome, repoRealpath }, overrides) {
  const markerInfo = markerPathForRepo(memoraxCodeHome, repoRealpath);
  mkdirSync(markerInfo.inProgressDir, { recursive: true });
  writeFileSync(markerInfo.markerPath, `${JSON.stringify({
    version: 1,
    repo: repoRealpath,
    repoKey: markerInfo.repoKey,
    mode: "build",
    jobId: "existing-job",
    jobPath: join(repoMemoryJobsDir(memoraxCodeHome), "existing-job", "job.json"),
    outputLogPath: join(repoMemoryJobsDir(memoraxCodeHome), "existing-job", "output.log"),
    finalMessagePath: join(repoMemoryJobsDir(memoraxCodeHome), "existing-job", "final-message.txt"),
    pid: process.pid,
    runner: "codex",
    runId: "existing-run",
    startedAt: new Date().toISOString(),
    ...overrides,
  }, null, 2)}\n`);
}
