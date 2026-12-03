import assert from "node:assert/strict";
import test from "node:test";
import * as shared from "./backend-replacement-assertions.mjs";
import * as legacy from "../codex/codex-lifecycle-assertions.mjs";

test("client-independent Backend replacement keeps the existing Codex exports identical", () => {
  for (const name of ["assertBackendReplacement", "projectBackendReplacementDiagnostic", "verifyBackendReplacementState"]) {
    assert.equal(typeof shared[name], "function");
    assert.equal(legacy[name], shared[name]);
  }
});

test("shared replacement validates a reused PID with distinct matching health authority", async () => {
  const before = { pid: 101, instanceId: "old" }, after = { pid: 101, instanceId: "new", url: "http://127.0.0.1:32123" };
  const options = { readAfter: async () => after, expectedUrl: after.url, probe: () => {},
    fetchHealth: async () => ({ ok: true, json: async () => ({ ok: true, service: "memorax-code-backend", instanceId: after.instanceId }) }) };
  assert.equal(await shared.verifyBackendReplacementState(before, options), after);
  after.instanceId = "old";
  await assert.rejects(shared.verifyBackendReplacementState(before, options), /INSTANCE_UNCHANGED/);
});
