import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runSerial, validatePlan } from "./macos-serial-l2.mjs";
import { readReports, verifyResults } from "./acceptance-result.mjs";
import { alive, waitForExit } from "./isolated-process-support.mjs";
import { expectedL2 } from "./l2-plan.mjs";

const source = { CANDIDATE_SHA: "a".repeat(40), PACKAGE_SHA256: "b".repeat(64), PACKAGE_ARTIFACT_NAME: "candidate-attempt1",
  ACCEPTANCE_RUN_ID: "123", ACCEPTANCE_ATTEMPT: "1", GITHUB_ACTIONS: "true", GITHUB_ENV: "/must-not-inherit", PRIVATE_CANARY: "must-not-inherit" };
const plan = ["codex", "claude"].map((client) => ({ client, os: "macos-15", node: "24", nodeVersion: process.versions.node,
  channel: "accepted", profile: "probe", version: "1.2.3", integrity: `sha512-${"A".repeat(86)}==`, shasum: "c".repeat(40) }));
async function fixture(t, behavior) {
  const root = await mkdtemp(join(tmpdir(), "serial-test-"));
  t.after(async () => {
    for (const { client } of plan) {
      const evidence = join(root, "evidence", client);
      if (existsSync(join(evidence, "child.json"))) {
        const { pid } = JSON.parse(await readFile(join(evidence, "child.json"), "utf8"));
        if (alive(pid)) process.kill(pid, "SIGKILL");
        await waitForExit(pid);
      }
      if (existsSync(join(evidence, "env.json"))) {
        const env = JSON.parse(await readFile(join(evidence, "env.json"), "utf8"));
        await rm(dirname(env.TMPDIR), { recursive: true, force: true });
      }
    }
    await rm(root, { recursive: true, force: true });
  });
  const entrypoint = join(root, "probe.mjs");
  await writeFile(entrypoint, `import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const env = process.env, client = process.argv[2], behavior = ${JSON.stringify(behavior)};
writeFileSync(env.MEMORAX_CI_EVIDENCE_DIR + '/env.json', JSON.stringify(env));
if (client === 'codex' && behavior === 'crash') process.exit(2);
if (client === 'codex' && behavior === 'leak') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', env.TMPDIR], { detached: true, stdio: 'ignore' });
  writeFileSync(env.MEMORAX_CI_EVIDENCE_DIR + '/child.json', JSON.stringify({ pid: child.pid }));
  child.unref();
}
if (client === 'codex' && behavior === 'timeout') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(env.MEMORAX_CI_EVIDENCE_DIR + '/child.json', JSON.stringify({ pid: child.pid }));
  setInterval(() => {}, 1000);
} else {
  const failed = client === 'codex' && ['failure', 'unclean'].includes(behavior);
  const report = { schemaVersion: 1, layer: env.ACCEPTANCE_LAYER, target: client, os: env.ACCEPTANCE_OS, node: process.versions.node,
    channel: env.ACCEPTANCE_CHANNEL, profile: 'probe', expectedVersion: process.argv[4], actualVersion: process.argv[4],
    candidateSha: env.CANDIDATE_SHA, packageSha256: env.PACKAGE_SHA256, packageArtifactName: env.PACKAGE_ARTIFACT_NAME,
    runId: env.ACCEPTANCE_RUN_ID, attempt: Number(env.ACCEPTANCE_ATTEMPT), status: failed ? 'failed' : 'passed',
    cleanupConfirmed: behavior !== 'unclean', firstFailure: failed ? { stage: 'native', code: 'CHECK_FAILED', message: 'Check failed.' } : null,
    durationMs: 1, checks: [{ stage: 'native', status: failed ? 'failed' : 'passed', durationMs: 1, code: failed ? 'CHECK_FAILED' : 'OK' }] };
  writeFileSync(process.argv.at(-1), JSON.stringify(report)); process.exitCode = failed ? 1 : 0;
}
`);
  const options = { plan, env: source, tarballDir: root, reportsDir: join(root, "reports"), evidenceDir: join(root, "evidence"),
    perProbeTimeoutMs: behavior === "timeout" ? 1500 : 10000 };
  return { root, entrypoint, options };
}
for (const behavior of ["pass", "failure", "unclean", "crash", "timeout", "leak"]) test(`serial L2 ${behavior} uses real isolated children and persists every unit`,
  { skip: process.platform === "win32" }, async (t) => {
    const { entrypoint, options } = await fixture(t, behavior);
    const result = await runSerial(options, { entrypoint });
    assert.equal(result.ok, behavior === "pass");
    const loaded = readReports(options.reportsDir);
    assert.deepEqual(loaded.issues, []); assert.equal(loaded.reports.length, 2);
    assert.equal(verifyResults(expectedL2(plan, source), loaded.reports).ok, result.ok);
    const first = JSON.parse(await readFile(join(options.evidenceDir, "codex/env.json"), "utf8"));
    assert.equal(first.GITHUB_ENV, undefined); assert.equal(first.PRIVATE_CANARY, undefined);
    assert.equal(first.CLIENT_INTEGRITY, plan[0].integrity);
    if (["pass", "failure"].includes(behavior)) {
      assert.equal(result.reports[1].status, "passed");
      const second = JSON.parse(await readFile(join(options.evidenceDir, "claude/env.json"), "utf8"));
      for (const key of ["HOME", "MEMORAX_CODE_HOME", "TMPDIR", "npm_config_prefix", "npm_config_cache", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GITHUB_STEP_SUMMARY"]) assert.notEqual(first[key], second[key], key);
    } else {
      assert.equal(result.reports[0].cleanupConfirmed, false);
      assert.equal(result.reports[1].status, "not_run");
      assert.equal(result.reports[1].firstFailure.code, "PRIOR_PROBE_CLEANUP_UNCONFIRMED");
      await assert.rejects(readFile(join(options.evidenceDir, "claude/env.json")), { code: "ENOENT" });
      assert.equal(result.reports[0].firstFailure.code, behavior === "timeout" ? "SERIAL_PROBE_TIMEOUT"
        : behavior === "leak" ? "SERIAL_PROCESS_LEAK_AFTER_PROBE" : "SERIAL_CLEANUP_UNCONFIRMED");
    }
    if (behavior === "leak") assert.equal(existsSync(dirname(first.TMPDIR)), true, "An unclean process boundary must retain recovery state");
    else if (behavior !== "timeout") assert.equal(existsSync(dirname(first.TMPDIR)), false, "Confirmed process exit permits directory cleanup");
    if (["timeout", "leak"].includes(behavior)) {
      const { pid } = JSON.parse(await readFile(join(options.evidenceDir, "codex/child.json"), "utf8"));
      assert.equal(alive(pid), false, "Owned descendants must exit");
    }
  });
test("serial plans reject duplicate, non-macOS and unpinned cells", () => {
  for (const value of [[], [plan[0], plan[0]], [{ ...plan[0], os: "ubuntu-24.04" }], [{ ...plan[0], integrity: "" }], [{ ...plan[0], profile: "full" }]]) {
    assert.throws(() => validatePlan(value, source), /SERIAL_PLAN_INVALID/);
  }
});
