import { resolve } from "node:path";
import { createHash } from "node:crypto";

import { buildPiTurnId } from "../../../memorax-code-adapter-common/src/clients/pi-turn-id.mjs";

export function contentTurnId(sessionId, boundary, prompt) {
  return `${sessionId}:${boundary}:${createHash("sha256").update(prompt.trim()).digest("hex")}`;
}

export function memoryHookCommands() {
  const base = (client) => ({ version: 1, client, sessionId: `session-${client}` });
  const transcriptPath = "/tmp/transcript.jsonl";
  const cwd = "/workspace/repo";
  const prompt = "Hook prompt.";
  const lastAssistantMessage = "Hook answer.";
  const codebuddy = {
    ...base("codebuddy"),
    turnId: contentTurnId("session-codebuddy", 0, prompt),
    transcriptPath,
  };
  const antigravity = {
    ...base("antigravity"), turnId: `0:${createHash("sha256").update(prompt.trim()).digest("hex")}`,
    cwd: resolve("antigravity-workspace"), transcriptPath: resolve("antigravity", "transcript.jsonl"),
  };
  const pi = {
    ...base("pi"), turnId: buildPiTurnId(prompt), anchorLeafId: "anchor",
    cwd: resolve("pi-workspace"), transcriptPath: resolve("pi", "session.jsonl"),
  };
  const workbuddy = { ...codebuddy, client: "workbuddy" };
  const trae = {
    ...base("trae"),
    turnId: contentTurnId("session-trae", 1_700_000_000_000, prompt),
    prompt: `  ${prompt}  `,
    cwd,
    workspaceKind: "project",
  };
  return [
    {
      start: { ...base("codex"), prompt, transcriptPath },
      writeback: { ...base("codex"), lastAssistantMessage },
    },
    {
      start: { ...base("claude-code"), promptId: "prompt-1", prompt, transcriptPath },
      writeback: { ...base("claude-code"), promptId: "prompt-1", lastAssistantMessage, transcriptPath },
    },
    {
      start: { ...base("opencode"), userMessageId: "user-1", prompt, cwd },
      writeback: { ...base("opencode"), userMessageId: "user-1", assistantMessageId: "assistant-1", messages: [] },
    },
    {
      start: { ...base("dsh"), turn: 1, startSeq: 0, cwd, prompt },
      writeback: { ...base("dsh"), turn: 1, startSeq: 0, endSeq: 1, cwd, sessionHeader: {}, events: [] },
    },
    { start: { ...antigravity, prompt }, writeback: { ...antigravity, status: "completed" } },
    { start: { ...pi, prompt, writebackEligible: true }, writeback: { ...pi, status: "completed", leafEntryId: "leaf", assistantEntryId: "answer" } },
    { start: { ...codebuddy, prompt }, writeback: codebuddy },
    { start: { ...workbuddy, prompt }, writeback: workbuddy },
    { start: trae, writeback: { ...trae, lastAssistantMessage: `  ${lastAssistantMessage}  ` } },
    {
      start: { ...base("cursor"), sessionId: "11111111-1111-4111-8111-111111111111",
        turnId: "22222222-2222-4222-8222-222222222222", databasePath: resolve("cursor-fixture", "state.vscdb"), cwd, prompt, transcriptPath },
      writeback: { ...base("cursor"), sessionId: "11111111-1111-4111-8111-111111111111",
        turnId: "22222222-2222-4222-8222-222222222222", databasePath: resolve("cursor-fixture", "state.vscdb"), cwd, transcriptPath,
        phase: "stop", status: "completed" },
    },
    {
      start: { ...base("qoder"), turnId: "qoder-turn", cwd: resolve("qoder-workspace"), prompt,
        transcriptPath: resolve("qoder-native.jsonl") },
      writeback: { ...base("qoder"), turnId: "qoder-turn", cwd: resolve("qoder-workspace"),
        transcriptPath: resolve("qoder-native.jsonl"), status: "completed" },
    },
  ];
}
