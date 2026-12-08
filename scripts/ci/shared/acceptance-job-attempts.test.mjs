import assert from "node:assert/strict";
import test from "node:test";
import { lastRunAttempt, observationJobName, observationResult } from "./acceptance-job-attempts.mjs";
const unit = { target: "codex", os: "ubuntu-24.04", node: "24.22.1", profile: "probe", expectedVersion: "1.2.3" };
const name = observationJobName(unit);
const job = { name, conclusion: "success", started_at: "2026-12-01T00:00:00Z", runner_id: 1 };
const first = { attempt: 1, status: "COMPLETE", jobs: [job] };
test("execution identity distinguishes carried jobs, rerun jobs and a zero-step cancellation", () => {
  const second = (jobs) => ({ attempt: 2, status: "COMPLETE", jobs });
  assert.equal(lastRunAttempt(name, [first, second([job])], 2), 1);
  assert.equal(lastRunAttempt(name, [first, second([])], 2), 1);
  assert.equal(lastRunAttempt(name, [first, second([{ ...job, runner_id: 2, started_at: "2026-12-01T01:00:00Z" }])], 2), 2);
  assert.equal(lastRunAttempt(name, [first, second([{ ...job, runner_id: 0, conclusion: "cancelled" }])], 2), null);
  assert.equal(lastRunAttempt(name, [first], 2), null);
  assert.equal(lastRunAttempt(name, [first, { ...second([]), status: "MISSING" }], 2), null);
  assert.equal(lastRunAttempt(name, [first, second([job, job])], 2), null);
});
test("incomplete execution evidence cannot select any report, including malformed JSON values", () => {
  const result = observationResult(unit, [null, 1, "text"], [], { attempt: 1 });
  assert.equal(result.status, "incomplete"); assert.equal(result.reason, "JOB_EXECUTION_UNCONFIRMED");
});
