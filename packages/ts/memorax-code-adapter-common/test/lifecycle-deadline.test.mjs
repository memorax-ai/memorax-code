import assert from "node:assert/strict";
import test from "node:test";
import {
  LIFECYCLE_DEADLINE_ENV,
  LifecycleDeadlineError,
  lifecycleTimeoutMs,
  resolveLifecycleDeadline,
} from "../src/lifecycle-deadline.mjs";

test("lifecycle deadlines require explicit finite positive integer timestamps", () => {
  assert.equal(resolveLifecycleDeadline({ env: {} }), undefined);
  assert.equal(resolveLifecycleDeadline({ env: { [LIFECYCLE_DEADLINE_ENV]: "2000" } }), 2000);
  assert.equal(resolveLifecycleDeadline({ deadlineMs: 3000, env: { [LIFECYCLE_DEADLINE_ENV]: "2000" } }), 3000);
  for (const value of ["", " ", "1.5", "1e3", "-1", "0", "Infinity", "NaN", "9007199254740992"]) {
    assert.throws(() => resolveLifecycleDeadline({ env: { [LIFECYCLE_DEADLINE_ENV]: value } }), (error) => {
      assert.equal(error.name, "LifecycleDeadlineError");
      assert.equal(error.code, "LIFECYCLE_DEADLINE_INVALID");
      assert.equal(error.cause.code, "EINVAL");
      return true;
    });
  }
  for (const deadlineMs of [0, -1, 1.5, Infinity, NaN]) {
    assert.throws(() => resolveLifecycleDeadline({ deadlineMs }), LifecycleDeadlineError);
  }
});

test("serial lifecycle stages share one deadline and preserve ordinary timeouts without it", () => {
  assert.equal(lifecycleTimeoutMs(5000), 5000);
  assert.equal(lifecycleTimeoutMs(0), 0);
  assert.equal(lifecycleTimeoutMs(5000, { deadlineMs: 3000, nowMs: 1000 }), 2000);
  assert.equal(lifecycleTimeoutMs(5000, { deadlineMs: 3000, nowMs: 1800, reserveMs: 200 }), 1000);
  assert.equal(lifecycleTimeoutMs(50, { deadlineMs: 3000, nowMs: 1800 }), 50);
  for (const nowMs of [2800, 3000, 3500]) {
    assert.throws(() => lifecycleTimeoutMs(5000, { deadlineMs: 3000, nowMs, reserveMs: 200 }), (error) => {
      assert.equal(error.code, "LIFECYCLE_DEADLINE_EXCEEDED");
      assert.equal(error.cause.code, "ETIMEDOUT");
      return true;
    });
  }
});
