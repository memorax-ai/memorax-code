import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readSharedRepoMemory, sharedSnapshotRoot } from "../../memorax-code-adapter-common/src/repo-memory/repo-memory-shared-bundle.mjs";
import { runAntigravityRepoMemoryJob } from "../src/native-repo-memory.mjs";

const jobHook = fileURLToPath(new URL("../hooks/repo-memory-job.mjs", import.meta.url));

test("Antigravity delegates exact invoke_subagent arguments and publishes only the fixed mainline snapshot", t => {
  const f = fixture(t);
  git(f.repo, ["switch", "-c", "feature"]);
  commit(f, "feature.txt");
  writeFileSync(join(f.repo, "dirty.txt"), "uncommitted");
  const featureHead = git(f.repo, ["rev-parse", "HEAD"]).trim();
  const decision = runAntigravityRepoMemoryJob(["maintain", "--repo", f.repo], f.options);
  assert.equal(decision.action, "build");
  const job = decision.job;
  assert.deepEqual(Object.keys(job.delegation).sort(), ["Prompt", "Role", "TypeName"]);
  assert.equal(job.delegation.TypeName, "memorax-repo-memory");
  assert.equal(job.delegation.Role, "Repo Memory Builder");
  assert.equal(job.command, undefined);
  assert.equal(job.snapshotHead, f.head);
  const invocation = helperInvocation(job.delegation.Prompt);
  assert.equal(invocation.executable, process.execPath);
  assert.equal(invocation.args[0], jobHook);
  assert.deepEqual(invocation.env, { MEMORAX_CODE_HOME: f.home });
  assert.match(job.delegation.Prompt, /memorax-cli Search\/Add/);
  assert.match(job.delegation.Prompt, /out of memory requests, traces/);
  const persisted = readFileSync(job.jobPath, "utf8");
  assert.equal(persisted.includes(ticket(job)), false);
  assert.equal(JSON.parse(persisted).schema, "antigravity_native_repo_memory_job.v1");
  assert.equal(JSON.parse(persisted).runner, "antigravity");
  if (process.platform !== "win32") assert.equal(statSync(job.jobPath).mode & 0o777, 0o600);
  const claim = claimJob(f, job), source = sharedSnapshotRoot(job.jobPath);
  assert.equal(claim.status, "claimed");
  assert.ok(claim.instructions.includes(source));
  assert.match(claim.instructions, /absolute source snapshot/);
  assert.match(claim.instructions, /repo-build\.md/);
  assert.match(claim.instructions, /memorax-cli Search\/Add/);
  assert.equal(readFileSync(job.jobPath, "utf8").includes(claim.claimToken), false);
  assert.equal(existsSync(join(source, "feature.txt")), false);
  assert.equal(existsSync(join(source, "dirty.txt")), false);
  profile(source, f.head);
  const result = transition(f, "finish", job, ["--claim-token", claim.claimToken]);
  assert.equal(result.status, "succeeded");
  assert.equal(JSON.stringify(result).includes(claim.claimToken), false);
  assert.equal(result.validation.ok, true);
  const baseline = readSharedRepoMemory(f.home, f.repo);
  assert.equal(baseline.head, f.head);
  assert.equal(existsSync(source), false);
  assert.equal(existsSync(join(f.repo, ".repo_memory")), false);
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]).trim(), featureHead);
  assert.equal(readFileSync(join(f.repo, "dirty.txt"), "utf8"), "uncommitted");
  commit(f, "next.txt");
  git(f.repo, ["update-ref", "refs/remotes/origin/trunk", git(f.repo, ["rev-parse", "HEAD"]).trim()]);
  writeFileSync(join(f.home, "config.toml"), '[memory.repo_update]\npolicy = "every-commit"\n');
  const update = runAntigravityRepoMemoryJob(["maintain", "--repo", f.repo], f.options).job;
  assert.equal(update.delegation.Role, "Repo Memory Updater");
  const nextClaim = claimJob(f, update);
  assert.equal(transition(f, "abort", update, ["--claim-token", nextClaim.claimToken, "--reason", "cancelled"]).failureReason, "cancelled");
  assert.equal(readSharedRepoMemory(f.home, f.repo).head, f.head);
});

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "antigravity native memory ")));
  const repo = join(root, "repo with spaces"), home = join(root, "private state");
  const f = { root, repo, home };
  t.after(() => cleanupFixture(f));
  mkdirSync(repo);
  git(repo, ["init", "--quiet"]); git(repo, ["config", "user.name", "Antigravity Test"]); git(repo, ["config", "user.email", "antigravity@example.invalid"]);
  writeFileSync(join(repo, "README.md"), "# Isolated test\n");
  git(repo, ["add", "README.md"]); git(repo, ["commit", "--quiet", "-m", "initial"]);
  const head = git(repo, ["rev-parse", "HEAD"]).trim();
  git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]); git(repo, ["update-ref", "refs/remotes/origin/trunk", head]);
  const validator = join(root, "validator.mjs");
  writeFileSync(validator, 'import{existsSync}from"node:fs";import{join}from"node:path";const repo=process.argv[3],ok=existsSync(join(repo,".repo_memory/PROFILE.md"))&&!existsSync(join(repo,".repo_memory/invalid"));console.log(JSON.stringify({ok,errors:ok?[]:["fixture_invalid"]}));process.exitCode=ok?0:1;\n');
  return Object.assign(f, { head, validator, options: { memoraxCodeHome: home, validatorPath: validator, helperPath: jobHook, sessionId: "fixture-parent" } });
}

function jobPaths(f) {
  const jobs = join(f.home, "repo-memory-jobs");
  return existsSync(jobs) ? readdirSync(jobs).filter(name => name !== "in-progress")
    .map(name => join(jobs, name, "job.json")).filter(existsSync) : [];
}

async function cleanupFixture(f) {
  const paths = jobPaths(f);
  const pids = paths.map(path => JSON.parse(readFileSync(path, "utf8")).leasePid)
    .filter(pid => Number.isSafeInteger(pid) && pid > 0);
  for (const path of paths) rmSync(path, { force: true });
  await Promise.all(pids.map(pid => waitFor(() => {
    try { process.kill(pid, 0); return false; }
    catch (error) { if (error.code === "ESRCH") return true; throw error; }
  }, "lease guard did not stop")));
  rmSync(f.root, { recursive: true, force: true });
}

function helperInvocation(prompt) { return JSON.parse(prompt.split("\n").find(line => line.startsWith('{"executable"'))); }
function ticket(job) { const { args } = helperInvocation(job.delegation.Prompt); return args[args.indexOf("--ticket") + 1]; }
function claimJob(f, job) { return transition(f, "claim", job, ["--ticket", ticket(job)]); }
function transitionArgs(f, command, job, extra = []) { return [command, "--repo", f.repo, "--job", job.jobId, "--run", job.runId, ...extra]; }
function transition(f, command, job, extra = [], options = {}) { return runAntigravityRepoMemoryJob(transitionArgs(f, command, job, extra), { ...f.options, ...options }); }
function profile(repo, head) { mkdirSync(join(repo, ".repo_memory"), { recursive: true }); writeFileSync(join(repo, ".repo_memory/PROFILE.md"), '---\nlocal_head: "' + head + '"\ngenerated_at: "' + new Date().toISOString() + '"\n---\n# Fixture\n'); }
function commit(f, name) { writeFileSync(join(f.repo, name), name); git(f.repo, ["add", name]); git(f.repo, ["commit", "--quiet", "-m", name]); }
function git(repo, args) { const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(result.status, 0, result.stderr); return result.stdout; }
async function waitFor(predicate, message) { const deadline = Date.now() + 6000; while (Date.now() < deadline) { if (predicate()) return; await new Promise(resolveWait => setTimeout(resolveWait, 25)); } assert.fail(message); }
