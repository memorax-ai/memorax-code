import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { renderResults, validateExpected, validateReport, verifyResults } from "./acceptance-result.mjs";

const source = { candidateSha: "a".repeat(40), packageSha256: "b".repeat(64), packageArtifactName: "candidate-attempt1", runId: "123", attempt: 1 };
const unit = { layer: "L1", target: "platform", os: "macos-15", node: "24.15.0", channel: "candidate", profile: "platform", expectedVersion: "0.1.25" };
const expected = () => ({ schemaVersion: 1, ...source, units: [{ ...unit }] });
const passed = () => ({ schemaVersion: 1, ...unit, ...source, actualVersion: "0.1.25", status: "passed", cleanupConfirmed: true,
  firstFailure: null, durationMs: 20, checks: [{ stage: "install", status: "passed", durationMs: 10, code: "CHECK_PASSED" }] });
const failure = { stage: "install", code: "INSTALL_FAILED", message: "Check failed." };

test("partial reruns combine three earlier successes with the retried fourth unit", () => {
  const units = [["ubuntu-24.04", "24.15.0"], ["macos-15", "24.15.0"], ["windows-2025", "24.15.0"], ["ubuntu-24.04", "20.20.0"]]
    .map(([os, node]) => ({ ...unit, os, node }));
  const manifest = { ...expected(), attempt: 2, units };
  const reports = units.map((value, index) => ({ ...passed(), ...value, attempt: index === 3 ? 2 : 1 }));
  const result = verifyResults(manifest, reports);
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows.map((row) => row.attempt), [1, 1, 1, 2]);
});
test("rebuilt producers ignore superseded artifacts only when current units have replacement evidence", () => {
  const units = [unit, { ...unit, os: "ubuntu-24.04" }];
  const manifest = { ...expected(), attempt: 2, packageArtifactName: "candidate-attempt2", packageSha256: "c".repeat(64), units };
  const historical = units.map((value) => ({ ...passed(), ...value }));
  const current = units.map((value) => ({ ...passed(), ...value, attempt: 2,
    packageArtifactName: manifest.packageArtifactName, packageSha256: manifest.packageSha256 }));
  const result = verifyResults(manifest, [...historical, ...current]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows.map((row) => row.attempt), [2, 2]);
  const missing = verifyResults(manifest, [...historical, current[0]]);
  assert.equal(missing.ok, false);
  assert.equal(missing.rows[1].reason, "MISSING_REPORT");
});
test("same-attempt package mismatches cannot be dismissed as superseded artifacts", () => {
  for (const patch of [{ packageSha256: "c".repeat(64) }, { packageArtifactName: "candidate-other" }]) {
    const result = verifyResults({ ...expected(), attempt: 2 }, [passed(), { ...passed(), attempt: 2, ...patch }]);
    assert.equal(result.ok, false);
    assert.equal(result.rows[0].reason, "IDENTITY_MISMATCH");
  }
});
test("superseded artifacts never excuse foreign run identities, invalid attempts or duplicate evidence", () => {
  const manifest = { ...expected(), attempt: 2, packageArtifactName: "candidate-attempt2" };
  const current = { ...passed(), attempt: 2, packageArtifactName: manifest.packageArtifactName };
  for (const patch of [{ runId: "124" }, { candidateSha: "c".repeat(40) }, { attempt: 0 }, { attempt: 3 }]) {
    assert.equal(verifyResults(manifest, [{ ...passed(), ...patch }, current]).ok, false);
  }
  assert.equal(verifyResults(manifest, [passed(), passed(), current]).rows[0].reason, "DUPLICATE_REPORT");
});
test("a newer failed, unfinished or unclean report never falls back to an older success", () => {
  for (const latest of [{ status: "failed", firstFailure: failure }, { status: "not_run", firstFailure: failure }, { cleanupConfirmed: false }]) {
    const result = verifyResults({ ...expected(), attempt: 2 }, [{ ...passed(), attempt: 2, ...latest }, passed()]);
    assert.equal(result.ok, false);
    assert.equal(result.rows[0].attempt, 2);
  }
});
test("an earlier failure without a newer report remains failed", () => {
  const result = verifyResults({ ...expected(), attempt: 2 }, [{ ...passed(), status: "failed", firstFailure: failure }]);
  assert.equal(result.ok, false);
  assert.equal(result.rows[0].reason, "FAILED");
});
test("duplicate historical unit attempts are rejected even when a newer report passed", () => {
  const result = verifyResults({ ...expected(), attempt: 2 }, [passed(), passed(), { ...passed(), attempt: 2 }]);
  assert.equal(result.ok, false);
  assert.equal(result.rows[0].reason, "DUPLICATE_REPORT");
});
test("a future attempt and a foreign older candidate invalidate the evidence", () => {
  const future = verifyResults(expected(), [passed(), { ...passed(), attempt: 2 }]);
  assert.equal(future.ok, false);
  assert.equal(future.rows[0].reason, "ATTEMPT_OUT_OF_RANGE");
  for (const field of ["candidateSha", "packageSha256", "runId"]) {
    const old = { ...passed(), [field]: { candidateSha: "c".repeat(40), packageSha256: "d".repeat(64), runId: "124" }[field] };
    const result = verifyResults({ ...expected(), attempt: 2 }, [old, { ...passed(), attempt: 2 }]);
    assert.equal(result.ok, false);
    assert.equal(result.rows[0].reason, "IDENTITY_MISMATCH");
  }
});

test("one exact successful unit with confirmed cleanup passes", () => {
  assert.equal(validateReport(passed()).status, "passed");
  assert.equal(verifyResults(expected(), [passed()]).ok, true);
  assert.match(renderResults(verifyResults(expected(), [passed()])), /macos-15.*PASSED/);
});
for (const field of ["candidateSha", "packageSha256", "packageArtifactName", "runId", "expectedVersion"]) {
  test(`foreign ${field} fails candidate identity`, () => {
    const report = passed();
    report[field] = { candidateSha: "c".repeat(40), packageSha256: "d".repeat(64), packageArtifactName: "other", runId: "124", attempt: 2, expectedVersion: "0.1.26" }[field];
    if (field === "expectedVersion") report.actualVersion = report.expectedVersion;
    assert.equal(verifyResults(expected(), [report]).rows[0].reason, "IDENTITY_MISMATCH");
  });
}
for (const field of ["layer", "target", "os", "node", "channel", "profile"]) {
  test(`the expected ${field} cannot be replaced by an uploaded unit`, () => {
    const report = passed();
    report[field] = { layer: "L2", target: "codex", os: "ubuntu-24.04", node: "20.20.0", channel: "baseline", profile: "probe" }[field];
    const result = verifyResults(expected(), [report]);
    assert.equal(result.ok, false); assert.deepEqual(result.issues, ["UNEXPECTED_UNIT"]);
    assert.equal(result.rows[0].reason, "MISSING_REPORT");
  });
}
for (const [name, reports, reason] of [["missing", [], "MISSING_REPORT"], ["duplicate", [passed(), passed()], "DUPLICATE_REPORT"],
  ["cleanup", [{ ...passed(), cleanupConfirmed: false }], "CLEANUP_UNCONFIRMED"],
  ...["failed", "not_run"].map((status) => [status, [{ ...passed(), status, firstFailure: failure }], status === "failed" ? "FAILED" : "NOT_RUN"])]) {
  test(`${name} evidence never passes`, () => { const result = verifyResults(expected(), reports); assert.equal(result.ok, false); assert.equal(result.rows[0].reason, reason); });
}
for (const [name, change] of [
  ["unknown schema", (r) => { r.schemaVersion = 2; }], ["extra field", (r) => { r.privateContent = "not allowed"; }],
  ["missing field", (r) => { delete r.cleanupConfirmed; }], ["wrong boolean", (r) => { r.cleanupConfirmed = "true"; }],
  ["unsupported status", (r) => { r.status = "cancelled"; }], ["negative duration", (r) => { r.durationMs = -1; }],
  ["NaN duration", (r) => { r.durationMs = NaN; }], ["empty checks", (r) => { r.checks = []; }],
  ["duplicate stage", (r) => { r.checks.push({ ...r.checks[0] }); }], ["failed passing check", (r) => { r.checks[0].status = "failed"; }],
  ["private check data", (r) => { r.checks[0].output = "not allowed"; }], ["private failure message", (r) => { r.status = "failed"; r.firstFailure = { ...failure, message: "private-sentinel" }; }],
  ["inconsistent pass", (r) => { r.firstFailure = failure; }], ["wrong actual version", (r) => { r.actualVersion = "0.1.24"; }],
  ["missing failure", (r) => { r.status = "not_run"; }], ["short SHA", (r) => { r.candidateSha = "abc1234"; }],
]) test(`malformed report: ${name}`, () => { const report = passed(); change(report); assert.throws(() => validateReport(report)); assert.equal(verifyResults(expected(), [report]).ok, false); });

test("the expected manifest is authoritative and validates duplicates and schema", () => {
  assert.throws(() => validateExpected({ ...expected(), units: [] }));
  assert.throws(() => validateExpected({ ...expected(), units: [unit, unit] }));
  assert.throws(() => validateExpected({ ...expected(), attempt: 0 }));
  assert.throws(() => validateExpected({ ...expected(), secret: "extra" }));
  assert.equal(verifyResults(expected(), [passed()], ["READ_FAILED"]).ok, false);
});

test("distinct probes are all required, even when reported by one serial worker", () => {
  const probes = ["codex", "claude"].map((target) => ({ ...unit, layer: "L2", target, profile: "probe" }));
  const manifest = { ...expected(), units: probes };
  const reports = probes.map((probe) => ({ ...passed(), ...probe }));
  assert.equal(verifyResults(manifest, reports).ok, true);
  assert.equal(verifyResults(manifest, reports.slice(0, 1)).ok, false);
  assert.equal(verifyResults(manifest, [reports[0], { ...reports[1], status: "not_run", firstFailure: failure }]).ok, false);
});

test("CLI supports both multi-probe envelopes and artifact subdirectories, and refuses corrupt or missing evidence", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "acceptance-result-")); t.after(() => rm(root, { recursive: true, force: true }));
  const reports = join(root, "reports"), manifest = join(root, "expected.json");
  await mkdir(join(reports, "artifact"), { recursive: true }); await writeFile(manifest, JSON.stringify(expected()));
  const path = join(reports, "artifact", "result.json");
  const cli = () => spawnSync(process.execPath, [fileURLToPath(new URL("acceptance-result.mjs", import.meta.url)), "verify", "--expected", manifest, "--reports", reports], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
  for (const value of [passed(), { schemaVersion: 1, results: [passed()] }]) { await writeFile(path, JSON.stringify(value)); assert.equal(cli().status, 0); }
  await writeFile(path, JSON.stringify({ schemaVersion: 1, results: [passed(), passed()] })); assert.equal(cli().status, 1);
  await writeFile(path, '{"private-sentinel":'); const bad = cli(); assert.equal(bad.status, 1); assert.doesNotMatch(bad.stdout + bad.stderr, /private-sentinel/);
  await rm(reports, { recursive: true }); assert.equal(cli().status, 1);
});

test("radar metadata is typed and desktop versions do not relax Node identity", () => {
  assert.equal(validateReport({ ...passed(), pluginSource: "published", repoMemoryIncluded: false }).pluginSource, "published");
  assert.equal(validateReport({ ...passed(), expectedVersion: "5.6.2.40046327", actualVersion: "5.6.2.40046327" }).status, "passed");
  for (const patch of [{ pluginSource: "other" }, { repoMemoryIncluded: "true" }, { node: "24.1.2.3" }, { privateTranscript: "secret" }]) {
    assert.throws(() => validateReport({ ...passed(), ...patch }));
  }
});
