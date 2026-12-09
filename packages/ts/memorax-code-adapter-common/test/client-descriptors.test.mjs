import assert from "node:assert/strict";
import test from "node:test";
import { CLIENT_DESCRIPTORS, isWireClientId, traceClientForWireClient } from "../src/clients/client-descriptors.mjs";

test("frozen client descriptors preserve public names and distinct protocol identities", () => {
  const clients = [
    ["codex", "Codex"], ["claude", "Claude Code", "claude-code"], ["dsh", "DSH"],
    ["opencode", "OpenCode"], ["codebuddy", "CodeBuddy CLI"], ["workbuddy", "WorkBuddy"],
    ["trae", "Trae"], ["cursor", "Cursor"], ["qoder", "Qoder"], ["antigravity", "Antigravity"],
    ["pi", "Pi"],
  ];
  assert.ok(Object.isFrozen(CLIENT_DESCRIPTORS));
  assert.ok(CLIENT_DESCRIPTORS.every(Object.isFrozen));
  assert.deepEqual(CLIENT_DESCRIPTORS, clients.map(([id, displayName, wireClientId = id]) => ({
    id, displayName, wireClientId, traceClientId: id, adapterStateDir: wireClientId,
  })));
  for (const { wireClientId, traceClientId } of CLIENT_DESCRIPTORS) {
    assert.ok(isWireClientId(wireClientId));
    assert.equal(traceClientForWireClient(wireClientId), traceClientId);
  }
  for (const invalid of ["claude", "CODEX", " codex", "constructor", undefined]) {
    assert.equal(isWireClientId(invalid), false);
  }
});
