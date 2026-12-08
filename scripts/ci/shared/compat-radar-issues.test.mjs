import assert from "node:assert/strict";
import test from "node:test";
import { planIssueActions, readIssueMarker, syncIssues } from "./compat-radar-issues.mjs";
import { observationJobName } from "./acceptance-job-attempts.mjs";
const source = { candidateSha: "a".repeat(40), packageSha256: "b".repeat(64), packageArtifactName: "candidate", runId: "123", attempt: 1 };
const units = ["ubuntu-24.04", "windows-2025"].map((os) => ({ layer: "L3", target: "codex", os, node: "24.15.0", channel: "latest", profile: "probe", expectedVersion: "1.2.3" }));
const pass = (unit, overrides = {}) => ({ schemaVersion: 1, ...unit, ...source, actualVersion: "1.2.3", status: "passed", cleanupConfirmed: true,
  firstFailure: null, durationMs: 10, checks: [{ stage: "native", status: "passed", durationMs: 5, code: "OK" }], pluginSource: "main", repoMemoryIncluded: false, ...overrides });
const fail = (unit, overrides = {}) => pass(unit, { status: "failed", firstFailure: { stage: "native", code: "CHECK_FAILED", message: "Check failed." }, ...overrides });
const executions = (expected = units) => [{ attempt: 1, status: "COMPLETE", jobs: expected.map((unit, index) => ({
  name: observationJobName(unit), conclusion: "success", runner_id: index + 1, started_at: "2026-12-01T00:00:00Z" })) }];
const rerun = (first, conclusion = "success") => [first, { attempt: 2, status: "COMPLETE", jobs: first.jobs.map((job, index) => index === 1
  ? { ...job, runner_id: 99, started_at: "2026-12-01T01:00:00Z", conclusion } : job) }];
const input = (reports, openIssues = [], overrides = {}) => ({ reports, openIssues, expectedUnits: units, pluginSource: "main", runContext: source,
  attempts: executions(overrides.expectedUnits), ...overrides });
const issue = (reports = units.map((unit) => fail(unit))) => ({ ...planIssueActions(input(reports))[0], number: 7 });
test("a new failure opens one client/version Issue and repeat failure updates it", () => {
  const actions = planIssueActions(input(units.map((unit) => fail(unit))));
  assert.equal(actions.length, 1); assert.equal(actions[0].type, "create"); assert.deepEqual(actions[0].labels, ["compat"]);
  assert.deepEqual(readIssueMarker(actions[0]).failingUnits, ["ubuntu-24.04:probe", "windows-2025:probe"]);
  const next = planIssueActions(input(units.map((unit) => fail(unit)), [issue()]));
  assert.equal(next.length, 1); assert.equal(next[0].type, "update"); assert.equal(next[0].number, 7);
});
for (const situation of ["failed", "not_run", "missing", "unclean", "foreign", "future", "duplicate"]) test(`Ubuntu recovery cannot close a Windows ${situation} failure`, () => {
  let windows = situation === "missing" ? [] : [situation === "failed" ? fail(units[1]) : pass(units[1], {
    ...(situation === "not_run" ? { status: "not_run", firstFailure: { stage: "native", code: "CANCELLED", message: "Check failed." } } : {}),
    ...(situation === "unclean" ? { cleanupConfirmed: false } : {}), ...(situation === "foreign" ? { candidateSha: "c".repeat(40) } : {}),
    ...(situation === "future" ? { attempt: 2 } : {}),
  })];
  if (situation === "duplicate") windows.push(windows[0]);
  const [action] = planIssueActions(input([pass(units[0]), ...windows], [issue()]));
  assert.equal(action.type, "update"); assert.deepEqual(readIssueMarker(action).failingUnits, ["windows-2025:probe"]);
});
test("only explicit successes with cleanup on all formerly failing units auto-close", () => {
  const [action] = planIssueActions(input(units.map((unit) => pass(unit)), [issue()]));
  assert.equal(action.type, "close"); assert.deepEqual(readIssueMarker(action).failingUnits, []);
  assert.match(action.body, /every prior failure explicitly recovered/);
});
test("a weekly Repo Memory failure survives a daily run omitting it", () => {
  const previous = issue([pass(units[0]), fail(units[1], { repoMemoryIncluded: true })]);
  const [action] = planIssueActions(input(units.map((unit) => pass(unit)), [previous]));
  assert.equal(action.type, "update"); assert.deepEqual(readIssueMarker(action).failingUnits, ["windows-2025:repo-memory"]);
  const [closed] = planIssueActions(input(units.map((unit) => pass(unit, { repoMemoryIncluded: true })), [{ ...action, number: 7 }]));
  assert.equal(closed.type, "close");
});
test("main and published signals are explicit and one source cannot clear another source's regression", () => {
  const [action] = planIssueActions(input(units.map((unit) => pass(unit, { pluginSource: "published" })), [issue()], { pluginSource: "published" }));
  assert.equal(action.type, "update");
  assert.match(action.title, /— main$/);
  assert.match(action.body, /published npm release/);
  assert.match(action.body, /Outstanding units:.*\(main\)/);
  const [bothSources] = planIssueActions(input(units.map((unit) => fail(unit, { pluginSource: "published" })), [issue()], { pluginSource: "published" }));
  assert.match(bothSources.title, /— main \+ published$/);
  assert.match(issue().body, /not the published npm release/);
});
test("latest failure overrides old green, and dry-run planning makes no mutation calls", async () => {
  const reports = [...units.map((unit) => pass(unit)), fail(units[1], { attempt: 2 })];
  const data = input(reports, [], { runContext: { ...source, attempt: 2 }, attempts: rerun(executions()[0], "failure") });
  assert.deepEqual(readIssueMarker(planIssueActions(data)[0]).failingUnits, ["windows-2025:probe"]);
  let calls = 0; const plan = await syncIssues(data, { dryRun: true, api: async () => { calls++; } });
  assert.equal(calls, 0); assert.equal(plan.length, 1);
});


test("malformed evidence cannot close an Issue and corrupt ownership markers stop rather than duplicate it", () => {
  const [action] = planIssueActions(input([...units.map((unit) => pass(unit)), { malformed: true }], [issue()]));
  assert.equal(action.type, "update"); assert.equal(readIssueMarker(action).failingUnits.length, 2);
  const corrupted = { ...issue(), body: '<!-- memorax-compat-radar:{"schemaVersion":1,"client":"codex","version":"1.2.3","failingUnits":["windows-2025:probe"],"unitSources":{"windows-2025:probe":"main"}} -->' };
  assert.throws(() => planIssueActions(input(units.map((unit) => pass(unit)), [corrupted])), /RADAR_ISSUE_MARKER_INVALID/);
});

test("an earlier failing platform omitted from the current expected units stays unresolved", () => {
  const [action] = planIssueActions(input([pass(units[0])], [issue()], { expectedUnits: [units[0]] }));
  assert.equal(action.type, "update"); assert.deepEqual(readIssueMarker(action).failingUnits, ["windows-2025:probe"]);
});


test("GitHub pull requests carrying a marker are never treated as mutable compatibility Issues", () => {
  const previous = { ...issue(), pull_request: { url: "https://api.github.com/repos/example/project/pulls/7" } };
  const [action] = planIssueActions(input(units.map((unit) => fail(unit)), [previous]));
  assert.equal(action.type, "create"); assert.equal(action.number, undefined);
  assert.deepEqual(planIssueActions(input(units.map((unit) => pass(unit)), [previous])), []);
});


test("a missing weekly worker report survives daily probe recovery until the next verified worker run", () => {
  for (const target of ["codex", "workbuddy"]) {
    const daily = units.map((unit) => ({ ...unit, target, repoMemoryIncluded: false }));
    const weekly = daily.map((unit) => ({ ...unit, repoMemoryIncluded: true }));
    const weeklyRun = input([pass(weekly[0], { repoMemoryIncluded: true })], [], { expectedUnits: weekly });
    weeklyRun.attempts[0].jobs[1].conclusion = "cancelled";
    const [opened] = planIssueActions(weeklyRun);
    assert.deepEqual(readIssueMarker(opened).failingUnits, ["windows-2025:probe", "windows-2025:repo-memory"]);
    assert.deepEqual(readIssueMarker(opened).unitSources["windows-2025:repo-memory"], ["main"]);
    const [dailyUpdate] = planIssueActions(input(daily.map((unit) => pass(unit)), [{ ...opened, number: 7 }], { expectedUnits: daily }));
    assert.equal(dailyUpdate.type, "update");
    assert.deepEqual(readIssueMarker(dailyUpdate).failingUnits, ["windows-2025:repo-memory"]);
    const [unconfirmed] = planIssueActions(input(weekly.map((unit) => pass(unit, { repoMemoryIncluded: unit.os !== "windows-2025" })),
      [{ ...dailyUpdate, number: 7 }], { expectedUnits: weekly }));
    assert.equal(unconfirmed.type, "update");
    assert.deepEqual(readIssueMarker(unconfirmed).failingUnits, ["windows-2025:repo-memory"]);
    const [closed] = planIssueActions(input(weekly.map((unit) => pass(unit, { repoMemoryIncluded: true })),
      [{ ...dailyUpdate, number: 7 }], { expectedUnits: weekly }));
    assert.equal(closed.type, "close");
  }
});

test("a legitimate partial rerun retains the earlier report only for a unit that did not rerun", () => {
  const reports = [pass(units[0]), pass(units[1], { attempt: 2 })];
  const [action] = planIssueActions(input(reports, [issue()], { runContext: { ...source, attempt: 2 }, attempts: rerun(executions()[0]) }));
  assert.equal(action.type, "close");
});

for (const conclusion of ["cancelled", "failure", null]) test(`a ${conclusion} rerun without a report never inherits earlier green`, () => {
  const attempts = rerun(executions()[0], conclusion);
  const [action] = planIssueActions(input(units.map((unit) => pass(unit)), [issue()], { runContext: { ...source, attempt: 2 }, attempts }));
  assert.equal(action.type, "update");
  assert.deepEqual(readIssueMarker(action).failingUnits, ["windows-2025:probe"]);
  // A stale green uploaded under the current attempt still cannot override the job conclusion.
  const [forged] = planIssueActions(input([pass(units[0]), pass(units[1], { attempt: 2 })], [issue()], { runContext: { ...source, attempt: 2 }, attempts }));
  assert.equal(forged.type, "update");
});

test("missing or incomplete attempt listings cannot establish recovery", () => {
  for (const attempts of [[], [{ attempt: 1, status: "QUERY_FAILED", jobs: null }], [...executions(), { attempt: 2, status: "MISSING", jobs: null }]]) {
    const [action] = planIssueActions(input(units.map((unit) => pass(unit)), [issue()], { attempts, runContext: { ...source, attempt: 2 } }));
    assert.equal(action.type, "update"); assert.equal(readIssueMarker(action).failingUnits.length, 2);
  }
});
