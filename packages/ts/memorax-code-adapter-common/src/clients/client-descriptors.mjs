function descriptor(id, displayName, wireClientId = id) {
  return Object.freeze({ id, displayName, wireClientId, traceClientId: id, adapterStateDir: wireClientId });
}

export const CLIENT_DESCRIPTORS = Object.freeze([
  descriptor("codex", "Codex"),
  descriptor("claude", "Claude Code", "claude-code"),
  descriptor("dsh", "DSH"),
  descriptor("opencode", "OpenCode"),
  descriptor("codebuddy", "CodeBuddy CLI"),
  descriptor("workbuddy", "WorkBuddy"),
  descriptor("trae", "Trae"),
  descriptor("cursor", "Cursor"),
  descriptor("qoder", "Qoder"),
  descriptor("antigravity", "Antigravity"),
  descriptor("pi", "Pi"),
]);

const byWireClientId = new Map(CLIENT_DESCRIPTORS.map((client) => [client.wireClientId, client]));

export function isWireClientId(value) {
  return byWireClientId.has(value);
}

export function traceClientForWireClient(wireClientId) {
  return byWireClientId.get(wireClientId).traceClientId;
}
