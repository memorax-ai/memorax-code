import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { defaultBranchSnapshot, prepareSharedRepoMemorySnapshot, publishSharedRepoMemorySnapshot, readSharedRepoMemory, sharedRepoMemoryPath, sharedSnapshotRoot } from "../src/repo-memory/repo-memory-shared-bundle.mjs";
import { runRepoMemoryJob } from "../src/repo-memory/repo-memory-job-supervisor.mjs";
import { evaluateRepository } from "../src/repo-memory/repo-memory-update-policy-evaluator.mjs";
import { markerPathForRepo, readActiveRepoMemoryJobMarker, startupLockPathForRepo, withRepoMemoryStartupLock, writeRepoMemoryJobMarker } from "../src/repo-memory/repo-memory-job-marker.mjs";

const driver = fileURLToPath(new URL("./support/repo-memory-job-driver.mjs", import.meta.url));
const validator = fileURLToPath(new URL("./support/repo-memory-job-validator.mjs", import.meta.url));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(MEMORAX_CODE_REPO_MEMORY_|REPO_MEMORY_TEST_)/.test(key)));

test("missing default-branch authority skips automatic work without guessing main or using a local map", t => {
  const f = fixture(t, false);
  profile(f.repo, f.head);
  const result = maintain(f);
  assert.equal(result.reason, "default_branch_unavailable");
  assert.equal(result.action, "none");
  assert.equal(result.job, undefined);
  assert.equal(existsSync(join(f.home, "repo-memory-jobs")), false);
  assert.equal(resolve(f).reason, "local_bundle_in_use");
});

test("a dirty feature worktree builds only the fixed mainline snapshot and publishes one shared bundle", t => {
  const f = fixture(t);
  git(f.repo, ["switch", "-c", "feature"]);
  commit(f.repo, "source.txt", "feature-only content\n");
  writeFileSync(join(f.repo, "source.txt"), "uncommitted feature content\n");
  writeFileSync(join(f.repo, "untracked.txt"), "local work\n");
  const before = git(f.repo, ["status", "--porcelain"]);
  const result = maintain(f, [], { REPO_MEMORY_TEST_PUBLICATION_LOCK: startupLockPathForRepo(f.home, f.repo).lockPath });
  assert.equal(result.action, "build");
  const state = terminal(result.job.jobPath);
  assert.equal(state.status, "succeeded", JSON.stringify(state));
  assert.equal(state.snapshotHead, f.head);
  assert.equal(state.sharedBaselinePublished, true);
  assert.equal(existsSync(sharedSnapshotRoot(result.job.jobPath)), false);
  assert.equal(git(f.repo, ["status", "--porcelain"]), before);
  assert.equal(readFileSync(join(f.repo, "source.txt"), "utf8"), "uncommitted feature content\n");
  assert.equal(existsSync(join(f.repo, ".repo_memory")), false);
  const baseline = readSharedRepoMemory(f.home, f.repo);
  assert.equal(baseline.head, f.head);
  assert.match(readFileSync(join(baseline.path, ".repo_memory/PROFILE.md"), "utf8"), new RegExp(f.head));
  assert.equal(resolve(f).memoryPath, join(baseline.path, ".repo_memory"));
});

test("an expired worker leaves the successor's active marker and shared baseline intact", t => {
  const f = fixture(t);
  build(f);
  const baselinePath = join(sharedRepoMemoryPath(f.home, f.repo), "baseline.json");
  const baseline = readFileSync(baselinePath, "utf8");
  const target = advance(f);
  const first = join(f.root, "first-validation"), second = join(f.root, "second-validation");
  const options = { memoraxCodeHome: f.home, repoRealpath: f.repo };
  const env = { MEMORAX_CODE_REPO_MEMORY_UPDATE_POLICY: "every-commit" };
  const prior = maintain(f, [], { ...env, REPO_MEMORY_TEST_VALIDATION_BARRIER: first }).job;
  try {
    waitForPath(first + ".ready");
    const expired = withRepoMemoryStartupLock(options, () => {
      const current = readActiveRepoMemoryJobMarker(options);
      assert.equal(current.marker.jobId, prior.jobId);
      writeRepoMemoryJobMarker({ memoraxCodeHome: f.home, marker: { ...current.marker, startedAt: "2000-01-01T00:00:00Z" } });
      return readActiveRepoMemoryJobMarker(options).reason;
    });
    assert.equal(expired, "ttl_expired");
    const next = maintain(f, ["--now", "2099-01-01T00:00:00Z"], { ...env, REPO_MEMORY_TEST_VALIDATION_BARRIER: second }).job;
    try {
      waitForPath(second + ".ready");
      const owner = readActiveRepoMemoryJobMarker(options);
      assert.equal(owner.active, true);
      assert.equal(owner.marker.jobId, next.jobId);
      assert.notEqual(next.jobId, prior.jobId);
      const marker = readFileSync(owner.markerPath, "utf8");
      writeFileSync(`${first}.release`, "");
      const failed = terminal(prior.jobPath);
      assert.equal(failed.status, "failed");
      assert.equal(failed.failureReason, "job_ownership_lost");
      assert.equal(existsSync(sharedSnapshotRoot(prior.jobPath)), false);
      assert.equal(readFileSync(baselinePath, "utf8"), baseline);
      assert.equal(readFileSync(owner.markerPath, "utf8"), marker);
    } finally {
      writeFileSync(`${second}.release`, "");
      assert.equal(terminal(next.jobPath).status, "succeeded");
    }
    assert.equal(readSharedRepoMemory(f.home, f.repo).head, target);
  } finally {
    writeFileSync(`${first}.release`, "");
    terminal(prior.jobPath);
  }
});

function waitForPath(path, present = true) {
  const deadline = Date.now() + 10_000;
  while (existsSync(path) !== present) {
    if (Date.now() >= deadline) assert.fail(`timed out waiting for fixture path: ${path}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}

test("a worker that times out on the repository lock finishes only its private job", t => {
  const f = fixture(t);
  const gate = join(f.root, "validation");
  const options = { memoraxCodeHome: f.home, repoRealpath: f.repo };
  const job = maintain(f, [], { REPO_MEMORY_TEST_VALIDATION_BARRIER: gate }).job;
  try {
    waitForPath(gate + ".ready");
    assert.equal(withRepoMemoryStartupLock(options, () => {
      const { markerPath } = readActiveRepoMemoryJobMarker(options);
      const marker = readFileSync(markerPath, "utf8");
      writeFileSync(`${gate}.release`, "");
      const state = terminal(job.jobPath);
      assert.equal(state.status, "failed");
      assert.equal(state.failureReason, "job_ownership_lost");
      assert.equal(existsSync(sharedSnapshotRoot(job.jobPath)), false);
      assert.equal(readSharedRepoMemory(f.home, f.repo), undefined);
      assert.equal(readFileSync(markerPath, "utf8"), marker);
      return true;
    }), true);
  } finally {
    writeFileSync(`${gate}.release`, "");
    terminal(job.jobPath);
  }
});

test("a validation exception removes the private shared snapshot and its marker", t => {
  const f = fixture(t);
  const job = maintain(f, [], { REPO_MEMORY_TEST_BEHAVIOR: "break-git" }).job;
  const state = terminal(job.jobPath);
  assert.equal(state.status, "failed");
  assert.equal(state.failureReason, "worker_internal_error");
  assert.match(state.error, /git could not resolve HEAD/);
  assert.equal(existsSync(sharedSnapshotRoot(job.jobPath)), false);
  assert.equal(readSharedRepoMemory(f.home, f.repo), undefined);
  waitForPath(markerPathForRepo(f.home, f.repo).markerPath, false);
});

for (const [phase, failureReason] of [["lock acquisition", "job_ownership_lost"], ["publication", "worker_internal_error"]]) {
  test(`a filesystem failure during ${phase} records ${failureReason}`, t => {
    const f = fixture(t);
    const gate = join(f.root, "validation");
    const job = maintain(f, [], { REPO_MEMORY_TEST_VALIDATION_BARRIER: gate }).job;
    try {
      waitForPath(gate + ".ready");
      const { markerPath, inProgressDir } = markerPathForRepo(f.home, f.repo);
      const marker = readFileSync(markerPath, "utf8");
      const saved = join(f.root, "saved-marker-dir");
      const blocked = phase === "lock acquisition" ? inProgressDir : join(sharedRepoMemoryPath(f.home, f.repo), "versions");
      if (phase === "lock acquisition") renameSync(inProgressDir, saved);
      writeFileSync(blocked, "fixture file where a directory is required");
      writeFileSync(`${gate}.release`, "");
      const state = terminal(job.jobPath);
      assert.equal(state.status, "failed");
      assert.equal(state.failureReason, failureReason);
      assert.ok(state.error.includes(blocked), state.error);
      assert.equal(existsSync(sharedSnapshotRoot(job.jobPath)), false);
      assert.equal(readSharedRepoMemory(f.home, f.repo), undefined);
      if (phase === "lock acquisition") assert.equal(readFileSync(join(saved, basename(markerPath)), "utf8"), marker);
      else waitForPath(markerPath, false);
    } finally {
      writeFileSync(`${gate}.release`, "");
      terminal(job.jobPath);
    }
  });
}

test("dry-run does not create a snapshot, attempt record, or job", t => {
  const f = fixture(t);
  const result = maintain(f, ["--dry-run"]);
  assert.equal(result.action, "build");
  assert.equal(result.job.snapshotHead, f.head);
  assert.match(result.job.prompt, /repo-build operation/);
  assert.equal(existsSync(join(f.home, "repo-memory-jobs")), false);
  assert.equal(readSharedRepoMemory(f.home, f.repo), undefined);
});

test("linked worktrees read the same version regardless of branch divergence, structural edits, or dirt", t => {
  const f = fixture(t);
  build(f);
  const original = resolve(f).memoryPath;
  const linked = join(f.root, "linked");
  git(f.repo, ["worktree", "add", "-b", "feature", linked, f.head]);
  for (let i = 0; i < 6; i++) commit(linked, `feature-${i}.txt`, `${i}\n`);
  commit(linked, "package.json", '{"name":"feature"}\n');
  git(linked, ["rm", "source.txt"]); git(linked, ["commit", "-m", "remove source"]);
  writeFileSync(join(linked, "dirty.txt"), "changed\n".repeat(1500));
  const branch = { ...f, repo: linked };
  assert.equal(resolve(branch).memoryPath, original);
  const decision = maintain(branch, ["--now", "2099-01-01T00:00:00Z"]);
  assert.equal(decision.reason, "up_to_date");
  assert.equal(decision.policyDecision.commitsBehind, 0);
  assert.equal(existsSync(join(linked, ".repo_memory")), false);
  git(linked, ["checkout", "--detach", "HEAD"]);
  assert.equal(resolve(branch).memoryPath, original);
});

test("mainline changes update from another worktree without file-count or structural-change gates", t => {
  const f = fixture(t);
  build(f);
  const old = readSharedRepoMemory(f.home, f.repo);
  const linked = join(f.root, "linked");
  git(f.repo, ["worktree", "add", "--detach", linked, f.head]);
  git(f.repo, ["rm", "source.txt"]);
  for (let i = 0; i < 25; i++) writeFileSync(join(f.repo, `main-${i}.txt`), "large change\n".repeat(50));
  writeFileSync(join(f.repo, "package.json"), '{"name":"main"}\n');
  git(f.repo, ["add", "."]); git(f.repo, ["commit", "-m", "mainline changes"]);
  const target = git(f.repo, ["rev-parse", "HEAD"]);
  git(f.repo, ["update-ref", "refs/remotes/origin/trunk", target]);
  writeFileSync(join(linked, "uncommitted.txt"), "local work\n");
  const branch = { ...f, repo: linked };
  const result = maintain(branch, [], { MEMORAX_CODE_REPO_MEMORY_UPDATE_POLICY: "every-commit" });
  assert.equal(result.action, "update");
  assert.equal(result.policyDecision.commitsBehind, 1);
  assert.equal(terminal(result.job.jobPath).status, "succeeded");
  const next = readSharedRepoMemory(f.home, f.repo);
  assert.equal(next.head, target);
  assert.notEqual(next.path, old.path);
  assert.equal(resolve(branch).memoryPath, resolve(f).memoryPath);
  assert.match(readFileSync(join(old.path, ".repo_memory/PROFILE.md"), "utf8"), new RegExp(f.head));
  assert.equal(git(linked, ["rev-parse", "HEAD"]), f.head);
  assert.equal(readFileSync(join(linked, "uncommitted.txt"), "utf8"), "local work\n");
});

test("failed initial builds and updates retain the last successful baseline and throttle retries", t => {
  const f = fixture(t);
  const initialAt = Date.now();
  const initial = maintain(f, ["--now", new Date(initialAt).toISOString()], { REPO_MEMORY_TEST_BEHAVIOR: "final-only" });
  assert.equal(terminal(initial.job.jobPath).status, "failed");
  assert.equal(readSharedRepoMemory(f.home, f.repo), undefined);
  assert.equal(maintain(f).reason, "shared_update_cooldown");
  const retryAt = initialAt + 24 * 60 * 60 * 1000;
  assert.equal(maintain(f, ["--dry-run", "--now", new Date(retryAt - 1).toISOString()]).reason, "shared_update_cooldown");
  const later = ["--now", new Date(retryAt).toISOString()];
  const retry = maintain(f, later);
  assert.equal(terminal(retry.job.jobPath).status, "succeeded");
  const baseline = readSharedRepoMemory(f.home, f.repo);
  advance(f);
  const failed = maintain(f, [], { MEMORAX_CODE_REPO_MEMORY_UPDATE_POLICY: "every-commit", REPO_MEMORY_TEST_BEHAVIOR: "invalid-profile" });
  assert.equal(terminal(failed.job.jobPath).status, "failed");
  assert.deepEqual(readSharedRepoMemory(f.home, f.repo), baseline);
  assert.equal(maintain(f, [], { MEMORAX_CODE_REPO_MEMORY_UPDATE_POLICY: "every-commit" }).reason, "shared_update_cooldown");
  assert.equal(resolve(f).memoryPath, join(baseline.path, ".repo_memory"));
});

for (const [mode, failureReason] of [["build", "snapshot_prepare_failed"], ["update", "snapshot_prepare_failed"], ["build", "startup_ownership_lost"]]) {
  test(`shared ${mode} ${failureReason} records failure, cleans snapshots, and throttles retries`, t => {
    const f = fixture(t);
    if (mode === "update") { build(f); advance(f); }
    const baseline = readSharedRepoMemory(f.home, f.repo);
    const config = join(f.home, "config.toml");
    writeFileSync(config, '[memory.repo_update]\npolicy = "every-commit"\n');
    let preparing;
    const lockPath = startupLockPathForRepo(f.home, f.repo).lockPath;
    const original = childProcess.spawnSync;
    const mocked = t.mock.method(childProcess, "spawnSync", (command, args, options) => {
      if (command === "git" && args.includes("checkout")) {
        const job = join(dirname(options.cwd), "job.json");
        preparing = existsSync(job) ? JSON.parse(readFileSync(job, "utf8")) : undefined;
        if (failureReason === "snapshot_prepare_failed") return { status: 1, stdout: "", stderr: "fixture checkout failure" };
        const lock = JSON.parse(readFileSync(lockPath, "utf8"));
        writeFileSync(lockPath, JSON.stringify({ ...lock, token: "replacement-owner" }));
      }
      return original(command, args, options);
    });
    syncBuiltinESMExports();
    t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
    const runtime = { runner: "fixture", memoraxCodeHome: f.home, validatorPath: validator, evaluateRepository,
      createCommand: () => [process.execPath, "--version"] };
    const request = ["maintain", "--repo", f.repo, "--config", config];
    assert.throws(() => runRepoMemoryJob(request, runtime), failureReason === "snapshot_prepare_failed"
      ? /could not prepare local Repo Memory snapshot/ : /startup lock ownership lost/);
    assert.equal(preparing?.status, "preparing");
    const jobs = readdirSync(join(f.home, "repo-memory-jobs")).filter(name => name !== "in-progress");
    const states = jobs.map(name => JSON.parse(readFileSync(join(f.home, "repo-memory-jobs", name, "job.json"), "utf8")));
    const failed = states.find(state => state.status === "failed");
    assert.equal(failed?.failureReason, failureReason);
    assert.equal(failed.mode, mode);
    assert.equal(failed.workerPid, undefined);
    assert.equal(existsSync(join(f.home, "repo-memory-jobs", failed.jobId, "source")), false);
    assert.deepEqual(readSharedRepoMemory(f.home, f.repo), baseline);
    assert.equal(runRepoMemoryJob(request, runtime).reason, "shared_update_cooldown");
    if (failureReason === "startup_ownership_lost") assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "replacement-owner");
    else assert.equal(readdirSync(join(f.home, "repo-memory-jobs", "in-progress")).length, 0);
    assert.equal(readdirSync(join(f.home, "repo-memory-jobs")).filter(name => name !== "in-progress").length, jobs.length);
  });
}

test("a launcher that loses its lock after spawning terminates its worker before marker publication", async t => {
  const f = fixture(t);
  const lockPath = startupLockPathForRepo(f.home, f.repo).lockPath;
  const spawnWorker = childProcess.spawn;
  let worker, exited;
  const mock = t.mock.method(childProcess, "spawn", (...args) => {
    worker = spawnWorker(...args);
    exited = new Promise(resolveExit => worker.once("exit", resolveExit));
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    writeFileSync(lockPath, JSON.stringify({ ...lock, token: "fixture-replacement" }));
    return worker;
  });
  syncBuiltinESMExports();
  try {
    const runtime = { runner: "fixture", memoraxCodeHome: f.home, validatorPath: validator, evaluateRepository,
      createCommand: () => [process.execPath, "--version"] };
    assert.throws(() => runRepoMemoryJob(["maintain", "--repo", f.repo], runtime), /startup lock ownership lost/);
    assert.equal(worker?.killed, true);
    const jobsDir = join(f.home, "repo-memory-jobs");
    const jobs = readdirSync(jobsDir).filter(name => name !== "in-progress");
    assert.equal(jobs.length, 1);
    const jobPath = join(jobsDir, jobs[0], "job.json");
    await exited;
    const state = JSON.parse(readFileSync(jobPath, "utf8"));
    assert.equal(state.status, "failed");
    assert.equal(state.failureReason, "startup_ownership_lost");
    assert.equal(state.workerPid, worker.pid);
    assert.equal(existsSync(sharedSnapshotRoot(jobPath)), false);
    assert.equal(existsSync(markerPathForRepo(f.home, f.repo).markerPath), false);
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "fixture-replacement");
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    if (worker && !worker.killed) worker.kill();
    await exited;
  }
});

test("only mainline commits and shared publication age feed update policy", t => {
  const f = fixture(t); build(f);
  const baseline = readSharedRepoMemory(f.home, f.repo);
  for (let i = 0; i < 6; i++) commit(f.repo, `main-${i}.txt`, `${i}\n`);
  git(f.repo, ["update-ref", "refs/remotes/origin/trunk", "HEAD"]);
  const dueAt = Date.parse(baseline.publishedAt) + 72 * 60 * 60 * 1000;
  assert.equal(maintain(f, ["--dry-run"]).reason, "up_to_date");
  assert.equal(maintain(f, ["--dry-run", "--now", new Date(dueAt - 1).toISOString()]).reason, "up_to_date");
  const old = maintain(f, ["--dry-run", "--now", new Date(dueAt).toISOString()]);
  assert.equal(old.action, "update");
  assert.equal(old.policyDecision.policy, "daily");
  assert.equal(old.policyDecision.cooldownHours, 72);
  assert.equal(old.policyDecision.lastUpdateSource, "shared.publishedAt");
  assert.equal(old.policyDecision.commitsBehind, 6);
});

test("mainline history replacement defers automatic update while the old map remains readable", t => {
  const f = fixture(t); build(f);
  const original = resolve(f).memoryPath;
  git(f.repo, ["checkout", "--orphan", "replacement"]);
  git(f.repo, ["rm", "-rf", "."]);
  const target = commit(f.repo, "new.txt", "new history\n");
  git(f.repo, ["update-ref", "refs/remotes/origin/trunk", target]);
  assert.equal(maintain(f).reason, "shared_history_changed");
  assert.equal(resolve(f).memoryPath, original);
});

test("snapshot publication accepts mainline advancement but rejects candidate source mutation", t => {
  const f = fixture(t);
  const snapshot = { ...defaultBranchSnapshot(f.repo), baseHead: null };
  const root = join(f.root, "job", "source");
  prepareSharedRepoMemorySnapshot({ home: f.home, repo: f.repo, snapshot, root, validate });
  assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "mainline source\n");
  assert.equal(git(root, ["rev-parse", "HEAD"]), f.head);
  profile(root, f.head);
  advance(f);
  writeFileSync(join(root, "source.txt"), "modified candidate source\n");
  assert.equal(publishSharedRepoMemorySnapshot({ home: f.home, repo: f.repo, snapshot, root, validate }), false);
  writeFileSync(join(root, "source.txt"), "mainline source\n");
  assert.equal(publishSharedRepoMemorySnapshot({ home: f.home, repo: f.repo, snapshot, root, validate }), true);
  assert.equal(readSharedRepoMemory(f.home, f.repo).head, f.head);
});

test("private snapshots support deep job paths without changing the source Git configuration", t => {
  const f = fixture(t);
  git(f.repo, ["config", "core.longpaths", "false"]);
  const component = "nested-snapshot-directory-".repeat(3);
  const root = join(f.home, component, component, component, "job", "source");
  assert.ok(root.length > 260);
  const snapshot = { ...defaultBranchSnapshot(f.repo), baseHead: null };
  prepareSharedRepoMemorySnapshot({ home: f.home, repo: f.repo, snapshot, root, validate });
  assert.equal(git(root, ["rev-parse", "HEAD"]), f.head);
  assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "mainline source\n");
  assert.equal(git(root, ["status", "--porcelain"]), "");
  assert.equal(git(root, ["config", "--local", "--bool", "core.longpaths"]), "true");
  assert.equal(git(f.repo, ["config", "--local", "--bool", "core.longpaths"]), "false");
  assert.equal(git(f.repo, ["status", "--porcelain"]), "");
});

test("publication rechecks provenance and does not overwrite a concurrently published baseline", t => {
  const f = fixture(t);
  const snapshot = { ...defaultBranchSnapshot(f.repo), baseHead: null };
  const roots = [join(f.root, "job-a", "source"), join(f.root, "job-b", "source")];
  for (const root of roots) {
    prepareSharedRepoMemorySnapshot({ home: f.home, repo: f.repo, snapshot, root, validate });
    profile(root, f.head);
  }
  assert.equal(publishSharedRepoMemorySnapshot({ home: f.home, repo: f.repo, snapshot, root: roots[0], validate }), true);
  const first = readSharedRepoMemory(f.home, f.repo);
  assert.equal(publishSharedRepoMemorySnapshot({ home: f.home, repo: f.repo, snapshot, root: roots[1], validate }), false);
  assert.deepEqual(readSharedRepoMemory(f.home, f.repo), first);
});

test("invalid shared artifacts fail closed instead of silently replacing them", t => {
  const f = fixture(t); build(f);
  const baseline = readSharedRepoMemory(f.home, f.repo);
  writeFileSync(join(baseline.path, ".repo_memory/PROFILE.md"), "broken\n");
  assert.equal(maintain(f).reason, "shared_bundle_invalid");
  assert.equal(resolve(f).ok, false);
});

test("publication excludes personal sidecars and rejects links", { skip: process.platform === "win32" }, t => {
  const f = fixture(t);
  const snapshot = { ...defaultBranchSnapshot(f.repo), baseHead: null }, root = join(f.root, "job", "source");
  prepareSharedRepoMemorySnapshot({ home: f.home, repo: f.repo, snapshot, root, validate });
  profile(root, f.head);
  mkdirSync(join(root, ".repo_memory/user-profile"));
  writeFileSync(join(root, ".repo_memory/user-profile/private.txt"), "private\n");
  symlinkSync(join(f.repo, "source.txt"), join(root, ".repo_memory/link"));
  assert.throws(() => publishSharedRepoMemorySnapshot({ home: f.home, repo: f.repo, snapshot, root, validate }), /symbolic links/);
  rmSync(join(root, ".repo_memory/link"));
  assert.equal(publishSharedRepoMemorySnapshot({ home: f.home, repo: f.repo, snapshot, root, validate }), true);
  assert.equal(existsSync(join(readSharedRepoMemory(f.home, f.repo).path, ".repo_memory/user-profile")), false);
});

test("concurrent worktrees dispatch only one mainline build", async t => {
  const f = fixture(t), linked = join(f.root, "linked");
  git(f.repo, ["worktree", "add", "--detach", linked, f.head]);
  const run = repo => new Promise(resolveResult => {
    const child = spawn(process.execPath, [driver, "maintain", "--repo", repo], { env: { ...cleanEnv, MEMORAX_CODE_HOME: f.home }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", c => stdout += c); child.stderr.on("data", c => stderr += c);
    child.on("close", status => { assert.equal(status, 0, stderr); resolveResult(JSON.parse(stdout)); });
  });
  const results = await Promise.all([run(f.repo), run(linked)]);
  const jobs = results.filter(r => r.action === "build");
  assert.equal(jobs.length, 1, JSON.stringify(results));
  assert.equal(terminal(jobs[0].job.jobPath).status, "succeeded");
  assert.equal(resolve(f).memoryPath, resolve({ ...f, repo: linked }).memoryPath);
});

function fixture(t, defaultBranch = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "repo-memory-mainline-")));
  const repo = join(root, "repo"), home = join(root, "home");
  t.after(() => cleanupFixture(root, home));
  mkdirSync(repo); mkdirSync(home);
  git(repo, ["init", "-b", "trunk"]); git(repo, ["config", "user.name", "Fixture"]); git(repo, ["config", "user.email", "fixture@example.invalid"]);
  const head = commit(repo, "source.txt", "mainline source\n");
  if (defaultBranch) {
    git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
    git(repo, ["update-ref", "refs/remotes/origin/trunk", head]);
  }
  return { root, repo, home, head };
}
async function cleanupFixture(root, home) {
  const jobs = join(home, "repo-memory-jobs");
  const entries = lstatSync(jobs, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(jobs, { withFileTypes: true }) : [];
  await Promise.all(entries.map(async entry => {
    if (entry.name === "in-progress" || !entry.isDirectory()) return;
    const jobPath = join(jobs, entry.name, "job.json");
    if (!lstatSync(jobPath, { throwIfNoEntry: false })?.isFile()) return;
    const state = JSON.parse(readFileSync(jobPath, "utf8"));
    const workerPid = state.workerPid ?? state.pid;
    if (!Number.isSafeInteger(workerPid) || workerPid <= 0 || workerPid === process.pid || workerHasExited(workerPid)) return;
    if (state.status !== "succeeded" && state.status !== "failed") {
      if (process.platform === "win32") {
        const result = spawnSync("taskkill.exe", ["/PID", String(workerPid), "/T", "/F"], {
          encoding: "utf8", windowsHide: true, timeout: 5000,
        });
        if (result.error) throw result.error;
        if (result.status !== 0 && !workerHasExited(workerPid)) {
          throw new Error(`taskkill failed for worker ${workerPid} (${jobPath}): ${result.stderr || result.stdout || result.status}`);
        }
      } else {
        try { process.kill(workerPid, "SIGTERM"); }
        catch (error) { if (error.code !== "ESRCH") throw error; }
      }
    }
    const deadline = Date.now() + 10_000;
    while (!workerHasExited(workerPid)) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for worker ${workerPid} to exit (${jobPath})`);
      await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
  }));
  rmSync(root, { recursive: true, force: true });
}

function workerHasExited(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code === "ESRCH") return true; throw error; }
}

function git(repo, args) {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
}
function commit(repo, name, content) {
  writeFileSync(join(repo, name), content); git(repo, ["add", name]); git(repo, ["commit", "-m", name]); return git(repo, ["rev-parse", "HEAD"]);
}
function advance(f) {
  const head = commit(f.repo, "new-main.txt", "new main\n"); git(f.repo, ["update-ref", "refs/remotes/origin/trunk", head]); return head;
}
function profile(root, head) {
  mkdirSync(join(root, ".repo_memory"), { recursive: true });
  writeFileSync(join(root, ".repo_memory/PROFILE.md"), `---\nfixture_valid: true\nlocal_head: "${head}"\n---\n# Profile\n`);
}
function validate(root) { return readFileSync(join(root, ".repo_memory/PROFILE.md"), "utf8").includes("fixture_valid: true"); }
function maintain(f, extra = [], env = {}) {
  const result = spawnSync(process.execPath, [driver, "maintain", "--repo", f.repo, ...extra], { encoding: "utf8", env: { ...cleanEnv, MEMORAX_CODE_HOME: f.home, ...env } });
  assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
}
function resolve(f) {
  return runRepoMemoryJob(["resolve", "--repo", f.repo], { runner: "fixture", memoraxCodeHome: f.home, validatorPath: validator,
    evaluateRepository, createCommand: () => assert.fail("resolve must not launch a client") });
}
function build(f) {
  const result = maintain(f); const state = terminal(result.job.jobPath); assert.equal(state.status, "succeeded", JSON.stringify(state)); return result;
}
function terminal(path) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const state = JSON.parse(readFileSync(path, "utf8"));
    if (["succeeded", "failed"].includes(state.status)) {
      // The terminal state precedes marker release and snapshot cleanup.
      while (state.sharedSnapshot && existsSync(sharedSnapshotRoot(path)) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      return state;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  assert.fail("worker did not finish");
}
