import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MANIFEST, readAcceptance } from "./client-acceptance.mjs";
import { render, decideRadarPromotion, proposeRadar, runCli } from "./client-acceptance-refresh.mjs";
const SOURCE = readFileSync(MANIFEST, "utf8");
const WORKFLOW = readFileSync(new URL("../../../.github/workflows/macos-codex-install.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), "client-acceptance-refresh-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("refresh moves to the dedicated radar and never runs in blocking acceptance", () => {
  assert.doesNotMatch(WORKFLOW, /^  acceptance-refresh:/m);
  const radar = readFileSync(new URL("../../../.github/workflows/compat-radar.yml", import.meta.url), "utf8");
  assert.match(radar, /client-acceptance-refresh\.mjs radar/);
  assert.match(radar, /needs\.ci-contracts\.result == 'success'/);
  assert.match(radar, /inputs\.include_macos != true \|\| needs\.platform-result\.result == 'success'/);
});

import { observationJobName } from "./acceptance-job-attempts.mjs";
const radarSource = { candidateSha: "a".repeat(40), packageSha256: "b".repeat(64), packageArtifactName: "candidate", runId: "123", attempt: 1, pluginSource: "main" };
const radarInventory = { version: "99.0.0", integrity: `sha512-${"A".repeat(86)}==`, shasum: "c".repeat(40) };
const radarReport = (os, patch = {}) => ({ schemaVersion: 1, layer: "L3", target: "codex", os, node: JSON.parse(SOURCE).node["24"],
  channel: "latest", profile: "probe", expectedVersion: "99.0.0", actualVersion: "99.0.0", ...radarSource, status: "passed",
  cleanupConfirmed: true, firstFailure: null, durationMs: 10, checks: [{ stage: "native", status: "passed", durationMs: 2, code: "OK" }], ...patch });
const radarAttempts = (reports) => [{ attempt: 1, status: "COMPLETE", jobs: [...new Set(reports.map((report) => report.os))].map((os, index) => ({
  name: observationJobName({ target: "codex", os, node: JSON.parse(SOURCE).node["24"], profile: "probe", expectedVersion: "99.0.0" }),
  runner_id: index + 1, started_at: "2026-12-01T00:00:00Z", conclusion: "success" })) }];
const radarInput = (reports) => ({ attempts: radarAttempts(reports), client: "codex", section: readAcceptance("codex"), reports, source: radarSource,
  inventory: radarInventory, ciContracts: "success", platformResult: "success" });
test("two-OS radar proposals name the missing platform and write no promotable files", (t) => {
  const reports = ["ubuntu-24.04", "windows-2025"].map((os) => radarReport(os));
  const decision = decideRadarPromotion(radarInput(reports));
  assert.equal(decision.decision, "radar-proposal"); assert.deepEqual(decision.pendingPlatforms, ["macos-15"]);
  assert.match(decision.dispatch, /compat-radar.yml --ref main -f plugin_source=main -f include_macos=true -f expected_sha=a{40}/);
  const output = scratch(t);
  writeFileSync(join(output, "client-acceptance.diff"), "stale");
  const refresh = proposeRadar({ reports, inventory: { codex: radarInventory }, source: radarSource, output, attempts: radarAttempts(reports),
    platformResult: "skipped", ciContracts: "success" });
  assert.equal(refresh.changed, false);
  for (const file of ["client-acceptance.diff", "client-acceptance.proposed.json"]) assert.equal(existsSync(join(output, file)), false);
});
test("one frozen three-OS main candidate with successful L1 and contracts produces a validated manifest diff", (t) => {
  const reports = ["ubuntu-24.04", "windows-2025", "macos-15"].map((os) => radarReport(os));
  assert.equal(decideRadarPromotion(radarInput(reports)).decision, "candidate");
  const output = scratch(t);
  const refresh = proposeRadar({ reports, inventory: { codex: radarInventory }, source: radarSource, output, attempts: radarAttempts(reports),
    platformResult: "success", ciContracts: "success" });
  assert.equal(refresh.changed, true);
  const section = readAcceptance("codex", join(output, "client-acceptance.proposed.json"));
  assert.equal(section.accepted.version, "99.0.0"); assert.ok(existsSync(join(output, "client-acceptance.diff")));
});
for (const [field, value] of [["candidateSha", "d".repeat(40)], ["packageSha256", "d".repeat(64)], ["packageArtifactName", "another"], ["runId", "456"], ["attempt", 2], ["expectedVersion", "98.0.0"]]) {
  test(`promotion rejects mixed ${field} provenance`, () => {
    const reports = [radarReport("ubuntu-24.04"), radarReport("windows-2025"), radarReport("macos-15", { [field]: value })];
    assert.notEqual(decideRadarPromotion(radarInput(reports)).decision, "candidate");
    assert.ok(decideRadarPromotion(radarInput(reports)).reasons.some((reason) => ["PROVENANCE_MISMATCH", "REPORT_INVALID"].includes(reason)));
  });
}
for (const gate of ["ciContracts", "platformResult"]) for (const status of ["success", "failure", "cancelled", "skipped"]) {
  test(`promotion requires ${gate} success, not ${status}`, () => {
    const input = radarInput(["ubuntu-24.04", "windows-2025", "macos-15"].map((os) => radarReport(os)));
    assert.equal(decideRadarPromotion({ ...input, [gate]: status }).decision === "candidate", status === "success");
  });
}
test("published evidence cannot promote main, and unconfirmed cleanup cannot promote any candidate", () => {
  const input = radarInput(["ubuntu-24.04", "windows-2025", "macos-15"].map((os) => radarReport(os)));
  assert.deepEqual(decideRadarPromotion({ ...input, source: { ...radarSource, pluginSource: "published" } }).reasons, ["PLUGIN_SOURCE_NOT_MAIN"]);
  input.reports[0].cleanupConfirmed = false;
  assert.deepEqual(decideRadarPromotion(input).reasons, ["REPORT_NOT_PASSED"]);
});


test("partial rerun greens may advise, but never mix attempts into a promotable manifest", () => {
  const reports = [radarReport("ubuntu-24.04"), radarReport("windows-2025", { actualVersion: null, status: "failed",
    firstFailure: { stage: "install", code: "INSTALL_FAILED", message: "Check failed." } }), radarReport("windows-2025", { attempt: 2 })];
  const first = radarAttempts(reports)[0];
  first.jobs[1].conclusion = "failure";
  const second = { attempt: 2, status: "COMPLETE", jobs: first.jobs.map((job, index) => index === 1
    ? { ...job, runner_id: 99, started_at: "2026-12-01T01:00:00Z", conclusion: "success" } : job) };
  const input = { ...radarInput(reports), source: { ...radarSource, attempt: 2 }, attempts: [first, second] };
  assert.equal(decideRadarPromotion(input).decision, "radar-proposal");
  reports.push(radarReport("macos-15"));
  const mac = radarAttempts([reports.at(-1)])[0].jobs[0]; mac.runner_id = 10;
  first.jobs.push(mac); second.jobs.push(mac);
  assert.deepEqual(decideRadarPromotion(input).reasons, ["PROVENANCE_MISMATCH"]);
});

test("a complete same-attempt rerun can promote after earlier failures without a recorded runtime version", () => {
  const platforms = ["ubuntu-24.04", "windows-2025", "macos-15"];
  const reports = platforms.flatMap((os) => [radarReport(os, { actualVersion: null, status: "failed",
    firstFailure: { stage: "install", code: "INSTALL_FAILED", message: "Check failed." } }), radarReport(os, { attempt: 2 })]);
  const first = radarAttempts(reports)[0];
  first.jobs.forEach((job) => { job.conclusion = "failure"; });
  const second = { attempt: 2, status: "COMPLETE", jobs: first.jobs.map((job, index) => ({ ...job,
    runner_id: 100 + index, started_at: "2026-12-01T01:00:00Z", conclusion: "success" })) };
  assert.equal(decideRadarPromotion({ ...radarInput(reports), source: { ...radarSource, attempt: 2 }, attempts: [first, second] }).decision, "candidate");
});

for (const conclusion of ["cancelled", "failure", null]) test(`a ${conclusion} rerun with no report cannot propose or promote old green`, (t) => {
  const reports = ["ubuntu-24.04", "windows-2025", "macos-15"].map((os) => radarReport(os));
  const first = radarAttempts(reports)[0];
  const second = { attempt: 2, status: "COMPLETE", jobs: first.jobs.map((job, index) => index === 1
    ? { ...job, runner_id: 99, started_at: "2026-12-01T01:00:00Z", conclusion } : job) };
  const input = { ...radarInput(reports), source: { ...radarSource, attempt: 2 }, attempts: [first, second] };
  assert.deepEqual(decideRadarPromotion(input).reasons, ["REPORT_MISSING"]);
  const output = scratch(t);
  const result = proposeRadar({ ...input, inventory: { codex: radarInventory }, output });
  assert.equal(result.changed, false);
  assert.equal(existsSync(join(output, "client-acceptance.diff")), false);
  assert.equal(existsSync(join(output, "client-acceptance.proposed.json")), false);
});

test("promotion requires complete attempt listings and successful actual executions", () => {
  const reports = ["ubuntu-24.04", "windows-2025", "macos-15"].map((os) => radarReport(os));
  for (const attempts of [[], [{ attempt: 1, status: "MISSING", jobs: null }]]) {
    assert.deepEqual(decideRadarPromotion({ ...radarInput(reports), attempts }).reasons, ["JOB_EXECUTION_UNCONFIRMED"]);
  }
  const input = radarInput(reports); input.attempts[0].jobs[0].conclusion = "cancelled";
  assert.deepEqual(decideRadarPromotion(input).reasons, ["JOB_NOT_SUCCESSFUL"]);
});

test("promotion embeds only the verified provenance and preserves every unrelated entry", (t) => {
  const reports = ["ubuntu-24.04", "windows-2025", "macos-15"].map((os) => radarReport(os));
  const output = scratch(t);
  const refresh = proposeRadar({ ...radarInput(reports), inventory: { codex: radarInventory }, output });
  const proposed = JSON.parse(readFileSync(join(output, "client-acceptance.proposed.json"), "utf8"));
  const original = JSON.parse(SOURCE);
  assert.equal(proposed.schemaVersion, 2);
  assert.deepEqual(proposed.clients.codex.accepted, { ...radarInventory, provenance: { candidateSha: radarSource.candidateSha,
    platforms: ["ubuntu-24.04", "macos-15", "windows-2025"], reportSource: "run:123/1" } });
  proposed.clients.codex.accepted = original.clients.codex.accepted;
  assert.deepEqual(proposed, original);
  assert.match(render(refresh), /codex.*candidate/);
  assert.throws(() => runCli(["propose", "--inputs", output, "--output", output]), /Usage:/);
});
