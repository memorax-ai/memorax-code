import { randomUUID } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteJson, stringOption } from "../config-utils.mjs";
import { repoMemoryJobWorkerEnv } from "./repo-memory-job-context.mjs";
import { gitHead } from "./repo-memory-job-artifacts.mjs";
import { bundleHeadMatches, defaultBranchSnapshot, prepareSharedRepoMemorySnapshot, readSharedRepoMemory, recordSharedRepoMemoryAttempt, sharedRepoMemoryAttemptCoolingDown, sharedSnapshotRoot } from "./repo-memory-shared-bundle.mjs";
import {
  assertRepoMemoryStartupLockOwned,
  markerPathForRepo,
  readActiveRepoMemoryJobMarker,
  realpathRepo,
  releaseRepoMemoryStartupLock,
  repoMemoryJobsDir,
  removeRepoMemoryJobMarkerIfOwned,
  tryAcquireRepoMemoryStartupLock,
  waitForActiveRepoMemoryJobMarker,
  writeRepoMemoryJobMarker,
} from "./repo-memory-job-marker.mjs";

const workerPath = fileURLToPath(new URL("./repo-memory-job-worker.mjs", import.meta.url));
const maintenanceDecisionSchema = "repo_memory_maintenance_decision.v1";
const DEFAULT_MEMORY_SKILL_INVOCATION = "$memorax-code";
const INITIAL_BUILD_RETRY_COOLDOWN_HOURS = 24;

export function runRepoMemoryJob(args, options) {
  const runtime = normalizeRuntime(options);
  const request = parseArgs(args);
  if (request.command === "resolve") return resolveRepoMemory(request, runtime);
  if (request.command === "maintain") return maintainRepoMemory(request, runtime);
  if (request.command === "start") return (runtime.startJob ?? startRepoMemoryJob)(request, runtime);
  throw new Error(usage());
}

function normalizeRuntime(options) {
  if (typeof options?.createCommand !== "function" && typeof options?.startJob !== "function") {
    throw new Error("repo memory job runtime requires createCommand");
  }
  if (typeof options?.evaluateRepository !== "function") {
    throw new Error("repo memory job runtime requires evaluateRepository");
  }
  if (!options?.validatorPath) {
    throw new Error("repo memory job runtime requires validatorPath");
  }
  const runner = typeof options.runner === "string" ? options.runner.trim() : "";
  if (!/^[a-z][a-z0-9-]*$/.test(runner)) {
    throw new Error("repo memory job runtime requires a valid runner");
  }
  const finalMessageSource = options.finalMessageSource || "file";
  if (finalMessageSource !== "file" && finalMessageSource !== "stdout") {
    throw new Error("repo memory job runtime requires a valid finalMessageSource");
  }
  return {
    createCommand: options.createCommand,
    startJob: options.startJob,
    memoraxCodeHome: options.memoraxCodeHome,
    evaluateRepository: options.evaluateRepository,
    finalMessageSource,
    memorySkillInvocation: stringOption(options.memorySkillInvocation) ?? DEFAULT_MEMORY_SKILL_INVOCATION,
    runner,
    validatorPath: resolve(options.validatorPath),
  };
}

function maintainRepoMemory(request, runtime) {
  const repo = realpathRepo(resolve(request.repo));
  const memoraxCodeHome = resolve(runtime.memoraxCodeHome || process.env.MEMORAX_CODE_HOME || join(homedir(), ".memorax-code"));
  const activeMarker = readActiveRepoMemoryJobMarker({ memoraxCodeHome, repoRealpath: repo });
  if (activeMarker.active) {
    return maintenanceDecision({
      action: "deduplicated",
      reason: "active_job",
      bundleStatus: "unchecked",
      repo,
      job: alreadyRunningPayload(activeMarker.marker),
    });
  }

  const maintenance = inspectSharedRepoMemoryMaintenance(request, runtime);
  if (maintenance.sharedSnapshot) return launchMaintenanceJob({
    request: { ...request, sharedSnapshot: maintenance.sharedSnapshot }, runtime, repo,
    action: maintenance.sharedSnapshot.baseHead ? "update" : "build",
    reason: maintenance.sharedSnapshot.baseHead ? "shared_update_due" : "shared_build_due",
    bundleStatus: maintenance.bundleStatus, policyDecision: maintenance.policyDecision,
  });
  return maintenanceDecision({ ...maintenance, repo, action: "none" });
}

function launchMaintenanceJob(input) {
  const job = (input.runtime.startJob ?? startRepoMemoryJob)({
    command: "start",
    repo: input.repo,
    mode: input.action,
    dryRun: input.request.dryRun,
    automatic: true,
    sharedSnapshot: input.request.sharedSnapshot,
    nowMs: input.request.nowMs,
    configPath: input.request.configPath,
  }, input.runtime);
  if (job.sharedDecision) return maintenanceDecision({ ...job.sharedDecision, repo: input.repo, action: "none" });
  if (job.alreadyRunning) {
    return maintenanceDecision({
      action: "deduplicated",
      reason: "active_job",
      bundleStatus: input.bundleStatus,
      repo: input.repo,
      validation: input.validation,
      policyDecision: input.policyDecision,
      job,
    });
  }
  return maintenanceDecision({
    action: input.action,
    reason: input.reason,
    bundleStatus: input.bundleStatus,
    repo: input.repo,
    validation: input.validation,
    policyDecision: input.policyDecision,
    job,
  });
}

// Resolving a read never schedules work or creates a worktree-local copy.
export function resolveRepoMemory(request, runtime) {
  const repo = realpathRepo(resolve(request.repo));
  const home = resolve(runtime.memoraxCodeHome || process.env.MEMORAX_CODE_HOME || join(homedir(), ".memorax-code"));
  try {
    const baseline = readSharedRepoMemory(home, repo);
    const root = baseline?.path || repo;
    const bundle = inspectRepoMemoryBundle(root, runtime.validatorPath);
    if (bundle.status !== "usable" || (baseline && !bundleHeadMatches(repo, root, baseline.head))) {
      return { ok: false, reason: baseline ? "shared_bundle_invalid" : "bundle_unavailable", bundleStatus: bundle.status, repo };
    }
    return { ok: true, reason: baseline ? "shared_baseline_in_use" : "local_bundle_in_use", bundleStatus: "usable",
      repo, memoryPath: join(root, ".repo_memory"), sharedBaseline: baseline ? { head: baseline.head, publishedAt: baseline.publishedAt } : undefined };
  } catch { return { ok: false, reason: "shared_bundle_unavailable", bundleStatus: "unknown", repo }; }
}

function inspectSharedRepoMemoryMaintenance(request, runtime) {
  const repo = realpathRepo(resolve(request.repo));
  const snapshot = defaultBranchSnapshot(repo);
  if (!snapshot) return { reason: "default_branch_unavailable", bundleStatus: "unchecked" };
  const home = resolve(runtime.memoraxCodeHome || process.env.MEMORAX_CODE_HOME || join(homedir(), ".memorax-code"));
  try {
    const baseline = readSharedRepoMemory(home, repo);
    let policyDecision;
    if (baseline) {
      const bundle = inspectRepoMemoryBundle(baseline.path, runtime.validatorPath);
      if (bundle.status !== "usable" || !bundleHeadMatches(repo, baseline.path, baseline.head)) {
        return { ok: false, reason: "shared_bundle_invalid", bundleStatus: bundle.status };
      }
      policyDecision = runtime.evaluateRepository({ repo, snapshotRef: snapshot.head,
        profilePath: join(baseline.path, ".repo_memory", "PROFILE.md"),
        lastUpdatedAtMs: Date.parse(baseline.publishedAt || ""), nowMs: request.nowMs, configPath: request.configPath });
      if (policyDecision.head !== snapshot.head || policyDecision.baselineStatus !== "ancestor") {
        return { reason: "shared_history_changed", bundleStatus: "usable", policyDecision };
      }
      if (!policyDecision.trigger) return { reason: "up_to_date", bundleStatus: "usable", policyDecision };
    }
    const baseHead = baseline?.head ?? null;
    if (sharedRepoMemoryAttemptCoolingDown({ home, repo, baseHead,
      cooldownHours: policyDecision?.cooldownHours ?? INITIAL_BUILD_RETRY_COOLDOWN_HOURS, nowMs: request.nowMs })) {
      return { reason: "shared_update_cooldown", bundleStatus: baseline ? "usable" : "missing", policyDecision };
    }
    return { sharedSnapshot: { ...snapshot, baseHead }, bundleStatus: baseline ? "usable" : "missing", policyDecision };
  } catch { return { ok: false, reason: "shared_maintenance_unavailable", bundleStatus: "unknown" }; }
}

export function recheckSharedRepoMemoryMaintenance(request, runtime) {
  const current = inspectSharedRepoMemoryMaintenance(request, runtime);
  if (current.sharedSnapshot && JSON.stringify(current.sharedSnapshot) === JSON.stringify(request.sharedSnapshot)) return undefined;
  return current.sharedSnapshot ? { reason: "shared_update_changed", bundleStatus: "unchecked" } : current;
}

function maintenanceDecision(input) {
  return Object.fromEntries(Object.entries({
    schema: maintenanceDecisionSchema,
    ok: input.ok ?? true,
    action: input.action,
    reason: input.reason,
    bundleStatus: input.bundleStatus,
    repo: input.repo,
    validation: input.validation,
    policyDecision: input.policyDecision,
    sharedBaseline: input.sharedBaseline,
    memoryPath: input.memoryPath,
    job: input.job,
  }).filter(([, value]) => value !== undefined));
}

export function inspectRepoMemoryBundle(repo, validatorPath) {
  const profilePath = join(repo, ".repo_memory", "PROFILE.md");
  if (!existsSync(profilePath)) return { status: "missing" };
  try {
    if (!statSync(profilePath).isFile()) {
      return {
        status: "invalid",
        validation: { ok: false, reason: "profile_not_regular_file" },
      };
    }
  } catch {
    return {
      status: "invalid",
      validation: { ok: false, reason: "profile_unreadable" },
    };
  }

  try {
    if (!statSync(validatorPath).isFile()) {
      return {
        status: "unknown",
        validation: { ok: false, reason: "validator_unavailable" },
      };
    }
  } catch {
    return {
      status: "unknown",
      validation: { ok: false, reason: "validator_unavailable" },
    };
  }

  const result = spawnSync(process.execPath, [validatorPath, "validate", repo], {
    timeout: 30_000,
    cwd: repo,
    encoding: "utf8",
    env: process.env,
  });
  let report;
  try {
    report = JSON.parse(result.stdout || "");
  } catch {
    report = undefined;
  }
  if (!result.error && result.status === 0 && report?.ok === true) {
    return {
      status: "usable",
      validation: { ok: true, exitCode: result.status },
    };
  }
  if (result.error || !report || typeof report.ok !== "boolean") {
    return {
      status: "unknown",
      validation: {
        ok: false,
        reason: "validator_unavailable",
        exitCode: result.status,
      },
    };
  }
  return {
    status: "invalid",
    validation: {
      ok: false,
      reason: result.error ? "validator_unavailable" : "validation_failed",
      exitCode: result.status,
    },
  };
}

function startRepoMemoryJob(request, runtime) {
  const repo = realpathRepo(resolve(request.repo));
  const mode = request.mode;
  if (mode !== "build" && mode !== "update") throw new Error("--mode must be build or update");
  if (mode === "update" && !request.sharedSnapshot && !existsSync(join(repo, ".repo_memory", "PROFILE.md"))) {
    throw new Error(`repo memory update requires an existing .repo_memory/PROFILE.md: ${repo}`);
  }

  // Job paths and the child environment must retain this root after cwd changes.
  const memoraxCodeHome = resolve(runtime.memoraxCodeHome || process.env.MEMORAX_CODE_HOME || join(homedir(), ".memorax-code"));
  const jobsDir = repoMemoryJobsDir(memoraxCodeHome);

  const activeMarker = readActiveRepoMemoryJobMarker({ memoraxCodeHome, repoRealpath: repo });
  if (activeMarker.active) return alreadyRunningPayload(activeMarker.marker);

  const jobId = `${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 17)}-${mode}-${safeSlug(repo)}-${randomSuffix()}`;
  const jobDir = join(jobsDir, jobId);
  const finalMessagePath = join(jobDir, "final-message.txt");
  const outputLogPath = join(jobDir, "output.log");
  const jobPath = join(jobDir, "job.json");
  const sourceRepo = request.sharedSnapshot ? sharedSnapshotRoot(jobPath) : repo;
  const snapshot = request.sharedSnapshot ? { ...request.sharedSnapshot, workingTreeState: "clean" } : gitSnapshot(repo);
  const prompt = mode === "build"
    ? buildPrompt(sourceRepo, snapshot.head, runtime.memorySkillInvocation, request.sharedSnapshot)
    : updatePrompt(sourceRepo, snapshot.head, runtime.memorySkillInvocation, request.sharedSnapshot ? { ...request.sharedSnapshot, root: sourceRepo } : undefined);
  const command = runtime.createCommand({
    finalMessagePath,
    prompt,
    repo: sourceRepo,
    memoryRoot: sourceRepo,
  });
  assertCommand(command);
  const runId = randomUUID().replace(/-/g, "");
  const workerCommand = [
    process.execPath,
    workerPath,
    "--job",
    jobPath,
    "--repo",
    repo,
    "--memorax-code-home",
    memoraxCodeHome,
    "--validator",
    runtime.validatorPath,
  ];

  if (request.dryRun) {
    return {
      ok: true,
      dryRun: true,
      alreadyRunning: false,
      mode,
      runner: runtime.runner,
      finalMessageSource: runtime.finalMessageSource,
      repo,
      jobPath,
      command,
      workerCommand,
      prompt,
      snapshotHead: snapshot.head,
    };
  }

  mkdirSync(jobsDir, { recursive: true });
  // The startup lock serializes worker publication; the active marker prevents
  // another launch after this short-lived lock is released.
  const lockResult = tryAcquireRepoMemoryStartupLock({ memoraxCodeHome, repoRealpath: repo });
  if (!lockResult.acquired) {
    const markerState = waitForActiveRepoMemoryJobMarker({ memoraxCodeHome, repoRealpath: repo, timeoutMs: 2000, intervalMs: 50 });
    if (markerState.active) return alreadyRunningPayload(markerState.marker);
    throw new Error(`repo memory job startup is already in progress for ${repo}`);
  }

  const startupLock = lockResult.lock;
  try {
    const markerInsideLock = readActiveRepoMemoryJobMarker({ memoraxCodeHome, repoRealpath: repo });
    if (markerInsideLock.active) return alreadyRunningPayload(markerInsideLock.marker);
    if (request.automatic) {
      const sharedDecision = recheckSharedRepoMemoryMaintenance(request, runtime);
      if (sharedDecision) return { ok: sharedDecision.ok, sharedDecision };
    }

    mkdirSync(jobDir);
    const state = {
      version: 1,
      jobId,
      mode,
      repo,
      status: "preparing",
      startedAt: new Date().toISOString(),
      command,
      workerCommand,
      prompt,
      runner: runtime.runner,
      finalMessageSource: runtime.finalMessageSource,
      outputLogPath,
      finalMessagePath,
      runId,
      snapshotHead: snapshot.head,
      snapshotBranch: snapshot.branch,
      snapshotWorkingTreeState: snapshot.workingTreeState,
      sharedSnapshot: request.sharedSnapshot,
    };
    atomicWriteJson(jobPath, state);
    let failureReason = "snapshot_prepare_failed";
    try {
      if (request.sharedSnapshot) {
        recordSharedRepoMemoryAttempt({ home: memoraxCodeHome, repo, snapshot: request.sharedSnapshot, nowMs: request.nowMs });
        prepareSharedRepoMemorySnapshot({ home: memoraxCodeHome, repo, snapshot: request.sharedSnapshot, root: sourceRepo,
          validate: (path) => inspectRepoMemoryBundle(path, runtime.validatorPath).status === "usable" });
      }
      failureReason = "startup_ownership_lost";
      assertRepoMemoryStartupLockOwned(startupLock);
    } catch (error) {
      atomicWriteJson(jobPath, { ...state, status: "failed", finishedAt: new Date().toISOString(), failureReason });
      if (request.sharedSnapshot) rmSync(sourceRepo, { recursive: true, force: true });
      throw error;
    }
    state.status = "started";
    atomicWriteJson(jobPath, state);

    let child;
    failureReason = "worker_start_failed";
    try {
      const logFd = openSync(outputLogPath, "a");
      try {
        child = spawn(workerCommand[0], workerCommand.slice(1), {
          cwd: repo,
          detached: true,
          env: repoMemoryJobWorkerEnv({ jobId, runId }, {
            ...process.env,
            MEMORAX_CODE_HOME: memoraxCodeHome,
          }),
          stdio: ["ignore", logFd, logFd],
        });
      } finally {
        closeSync(logFd);
      }
      if (!Number.isInteger(child?.pid) || child.pid <= 0) {
        child?.on?.("error", () => {});
        throw new Error("failed to start repo memory job supervisor");
      }
      state.pid = child.pid;
      state.workerPid = child.pid;
      atomicWriteJson(jobPath, state);
      failureReason = "startup_ownership_lost";
      assertRepoMemoryStartupLockOwned(startupLock);
      failureReason = "worker_start_failed";
      writeRepoMemoryJobMarker({
        memoraxCodeHome,
        marker: {
          version: 1,
          repo,
          repoKey: markerPathForRepo(memoraxCodeHome, repo).repoKey,
          mode,
          jobId,
          jobPath,
          outputLogPath,
          finalMessagePath,
          pid: child.pid,
          runner: runtime.runner,
          runId,
          startedAt: state.startedAt,
        },
      });
      waitForWorkerInitialization(child, jobPath);
    } catch (error) {
      failWorkerInitialization({ child, memoraxCodeHome, jobPath, state, lock: startupLock }, failureReason, error);
      throw error;
    }
    child.unref();
    return {
      ok: true,
      alreadyRunning: false,
      mode,
      runner: runtime.runner,
      repo,
      jobId,
      jobPath,
      outputLogPath,
      finalMessagePath,
      pid: child.pid,
    };
  } finally {
    releaseRepoMemoryStartupLock(startupLock);
  }
}

function waitForWorkerInitialization(child, jobPath) {
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      const state = JSON.parse(readFileSync(jobPath, "utf8"));
      if (state.status === "running" || state.status === "succeeded" || state.status === "failed") return;
    } catch {
      // Retry transient read failures within the same startup deadline.
    }
    if (!pidIsRunning(child.pid)) throw new Error("repo memory job supervisor exited during startup");
    if (Date.now() >= deadline) throw new Error("timed out waiting for repo memory job supervisor startup");
    sleep(25);
  }
}

function failWorkerInitialization(input, failureReason, error) {
  const { child, memoraxCodeHome, jobPath, state, lock } = input;
  try {
    atomicWriteJson(jobPath, {
      ...state, status: "failed", finishedAt: new Date().toISOString(), failureReason,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    try { child?.kill("SIGTERM"); } catch { /* The worker may have already exited. */ }
    try {
      if (state.sharedSnapshot) rmSync(sharedSnapshotRoot(jobPath), { recursive: true, force: true });
    } finally {
      removeRepoMemoryJobMarkerIfOwned({ memoraxCodeHome, repoRealpath: state.repo, jobId: state.jobId, runId: state.runId, lock });
    }
  }
}

function pidIsRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function alreadyRunningPayload(marker) {
  return {
    ok: true,
    alreadyRunning: true,
    mode: marker.mode,
    repo: marker.repo,
    jobId: marker.jobId,
    jobPath: marker.jobPath,
    outputLogPath: marker.outputLogPath,
    finalMessagePath: marker.finalMessagePath,
    pid: marker.pid,
    runner: marker.runner,
  };
}

function parseArgs(values) {
  const result = { command: values[0] };
  for (let index = 1; index < values.length; index += 1) {
    const value = values[index];
    if (value === "--mode") result.mode = values[++index];
    else if (value === "--repo") result.repo = values[++index];
    else if (value === "--dry-run") result.dryRun = true;
    else if (value === "--now") {
      result.nowMs = Date.parse(values[++index] || "");
      if (!Number.isFinite(result.nowMs)) throw new Error("--now must be ISO8601");
    } else if (value === "--config") {
      const configPath = values[++index];
      if (!configPath || configPath.startsWith("--")) throw new Error("--config requires a value");
      result.configPath = resolve(configPath);
    } else throw new Error(`unknown argument: ${value}`);
  }
  if (!result.repo) throw new Error("--repo is required");
  if (result.command === "start" && (result.nowMs !== undefined || result.configPath !== undefined)) {
    throw new Error("--now and --config are only valid with maintain");
  }
  if (result.command === "maintain" && result.mode !== undefined) {
    throw new Error("--mode is only valid with start");
  }
  return result;
}

function usage() {
  return [
    "usage:",
    "  repo-memory-job.mjs resolve --repo PATH",
    "  repo-memory-job.mjs maintain --repo PATH [--dry-run] [--now ISO8601] [--config PATH]",
    "  repo-memory-job.mjs start --mode build|update --repo PATH [--dry-run]",
  ].join("\n");
}

export function buildPrompt(repo, snapshotHead, memorySkillInvocation, sharedSnapshot) {
  return `This invocation is the authorized background repo-memory worker. Complete the requested operation yourself; do not inspect, launch, or defer to another repo-memory job.\n\nUse ${memorySkillInvocation} and select the Repo Memory repo-build operation to build lightweight repo memory for this repository.\n\nRepository: ${repo}\nSnapshot HEAD: ${snapshotHead}\n\nDefault behavior:\n- Collect local git commit evidence from the exact snapshot SHA above, not a later symbolic HEAD.\n- Also try GitHub/GitLab PR, MR, and issue evidence when provider CLIs and authentication are available.\n- If provider evidence is unavailable, continue local-only and clearly record why.\n- Do not fabricate PR, MR, or issue facts.\n- If a previous attempt left an existing partial or unusable .repo_memory directory, perform a full refresh with repo-memory.mjs collect --reuse instead of stopping because the directory exists.\n- Preserve .repo_memory/procedure-memory and .repo_memory/user-profile sidecars during full-refresh recovery.\n- Keep file writes scoped to ${repo}/.repo_memory and necessary repo-memory ignore/config entries.\n- Do not modify source code, dependency files, global config, or files outside the target repo unless explicitly required by repo-memory tooling.\n- Ensure PROFILE.md local_head resolves to the snapshot SHA above.\n- Run the packaged repo-memory validator before finishing.\n- Write a concise final summary with generated files, provider evidence status, and any follow-up needed.\n` + (sharedSnapshot ? "\nThis is a shared mainline build in a private source snapshot. Follow the shared-mainline rules in repo-build: use only this source checkout and keep source links repository-relative. Do not run Git network operations or change Git refs. Continue using the packaged collector to retrieve GitHub/GitLab PR, MR, and issue evidence through gh/glab, including branch and commit metadata, when enabled by the history policy and provider access is available. The supervisor publishes the validated bundle; the source checkout is temporary.\n" : "");
}

export function updatePrompt(repo, snapshotHead, memorySkillInvocation, sharedSnapshot) {
  if (sharedSnapshot) return `This invocation is the authorized background repo-memory worker. Complete this shared-default-branch update yourself; do not delegate or launch another job.

Use ${memorySkillInvocation} and the Repo Memory repo-update operation, following its shared-default-branch candidate rules.
Source repository: ${repo}
Baseline HEAD: ${sharedSnapshot.baseHead}
Snapshot HEAD: ${snapshotHead}
Candidate memory directory: ${join(sharedSnapshot.root, ".repo_memory")}

Run the packaged detect-updates helper with --repo-path for the source repository, --memory-path for this candidate, and --snapshot-ref for the exact snapshot SHA. Follow its effective history policy; do not re-enable disabled commit or provider channels.
Inspect the source diff from the baseline SHA to the snapshot SHA and the affected live code. Update affected Wiki pages and PROFILE navigation as well as enabled history resources. No history delta does not mean no Wiki change.
Write only inside the candidate memory directory. Do not change snapshot source, Git state, shared cache, configuration, or the caller's worktree. Do not run Git network operations or change Git refs. Continue using the packaged detector to retrieve GitHub/GitLab PR, MR, and issue evidence through gh/glab, including branch and commit metadata, when enabled by the history policy and provider access is available. If the baseline needs a full rebuild, stop and report it instead.
After reviewing all affected pages, set candidate PROFILE.md local_head to the snapshot SHA and generated_at to the successful update time; refresh source_repo_path and local_branch for this source snapshot. Validate the candidate with the packaged validator using ${sharedSnapshot.root} as the validation root. Report the changed pages and evidence limitations. Use repository-relative source links; the source checkout is temporary. The supervisor alone publishes the validated version.
`;
  return `This invocation is the authorized background repo-memory worker. Complete the requested operation yourself; do not inspect, launch, or defer to another repo-memory job.\n\nUse ${memorySkillInvocation} and select the Repo Memory repo-update operation to incrementally update this repository's existing .repo_memory.\n\nRepository: ${repo}\nSnapshot HEAD: ${snapshotHead}\n\nDefault behavior:\n- Treat existing .repo_memory as the baseline.\n- Run and follow the packaged repo-update detector's effective history policy.\n- Do not re-enable commit or provider evidence channels disabled by repoHistory.mode.\n- If provider evidence is unavailable when provider history is enabled, preserve existing provider resources.\n- Do not rebuild unless updater reports the baseline is unusable; if a full rebuild is required, stop and report that.\n- Keep file writes scoped to ${repo}/.repo_memory and necessary repo-memory ignore/config entries.\n- Do not modify source code, dependency files, global config, or files outside the target repo unless explicitly required by repo-memory tooling.\n- Ensure PROFILE.md local_head resolves to the snapshot SHA above.\n- Run the packaged repo-memory validator before finishing.\n- Write a concise final summary with changed files, provider evidence status, and any follow-up needed.\n`;
}

export function gitSnapshot(repo, options = {}) {
  const deadline = options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;
  const readGit = (args) => {
    const timeout = deadline === undefined ? undefined : deadline - Date.now();
    if (timeout !== undefined && timeout <= 0) throw new Error("repo memory git snapshot timed out");
    return execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...(timeout === undefined ? {} : { timeout, killSignal: "SIGKILL" }),
    }).trim();
  };
  try {
    return {
      head: readGit(["rev-parse", "--verify", "HEAD^{commit}"]),
      branch: readGit(["branch", "--show-current"]) || "(detached HEAD)",
      workingTreeState: readGit(["status", "--short"]) ? "dirty" : "clean",
    };
  } catch {
    throw new Error(`repo memory jobs require a readable git HEAD: ${repo}`);
  }
}

function safeSlug(value) {
  return value.split(/[\\/]/).filter(Boolean).pop()?.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 40) || "repo";
}

function randomSuffix() {
  return randomUUID().replace(/-/g, "").slice(0, 8);
}

function assertCommand(command) {
  if (!Array.isArray(command) || command.length === 0 || command.some((entry) => typeof entry !== "string" || !entry)) {
    throw new Error("repo memory job runtime returned an invalid command");
  }
}
