import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  readClaudeArchiveSource,
  readClaudeWritebackTurn,
} from "../../../dist/clients/claude/transcript-turn.js";

function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

test("Claude archive projection extracts user, commentary, tool_use/tool_result, and final_answer and re-reads by nativeUserUuid", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memorax-claude-archive-"));
  try {
    const transcriptPath = join(dir, "session.jsonl");
    await writeFile(transcriptPath, jsonl([
      {
        type: "user",
        userType: "external",
        sessionId: "sess-c1",
        promptId: "prompt-1",
        uuid: "u-1",
        timestamp: "2026-12-03T06:00:00.000Z",
        message: { role: "user", content: "Inspect tests" },
      },
      {
        type: "assistant",
        sessionId: "sess-c1",
        uuid: "a-1",
        parentUuid: "u-1",
        timestamp: "2026-12-03T06:00:01.000Z",
        message: {
          id: "m-1",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            { type: "thinking", thinking: "Private reasoning must be excluded" },
            { type: "text", text: "Running test suite" },
            { type: "tool_use", id: "toolu-1", name: "Bash", input: { command: "npm test" } },
          ],
        },
      },
      {
        type: "user",
        userType: "external",
        sessionId: "sess-c1",
        uuid: "tr-1",
        parentUuid: "a-1",
        timestamp: "2026-12-03T06:00:02.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu-1",
              content: [{ type: "text", text: "All tests passed" }],
            },
          ],
        },
      },
      {
        type: "assistant",
        sessionId: "sess-c1",
        uuid: "a-2",
        parentUuid: "tr-1",
        timestamp: "2026-12-03T06:00:03.000Z",
        message: {
          id: "m-2",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Tests are green." }],
        },
      },
    ]), "utf8");

    const captured = await readClaudeWritebackTurn({
      transcriptPath,
      sessionId: "sess-c1",
      promptId: "prompt-1",
      captureCodingItems: true,
    });
    assert.equal(captured.ok, true);
    assert.ok("items" in captured.turn);
    assert.equal(captured.turn.nativeUserUuid, "u-1");
    assert.equal(captured.turn.closedAt, "2026-12-03T06:00:03.000Z");
    assert.deepEqual(
      captured.turn.items.map((item) => (item.type === "message" ? `${item.role}:${item.phase ?? "user"}` : item.type)),
      ["user:user", "assistant:commentary", "function_call", "function_call_output", "assistant:final_answer"],
    );
    // Thinking block must not appear.
    assert.doesNotMatch(JSON.stringify(captured.turn.items), /Private reasoning/);
    assert.equal(captured.turn.items[3].output, "All tests passed");

    const reread = await readClaudeArchiveSource({
      client: "claude-code",
      sessionId: "sess-c1",
      turnId: captured.turn.nativeUserUuid,
      turnIndex: captured.turn.sessionTurnIndex,
      outcome: "completed",
      closedAt: captured.turn.closedAt,
      source: captured.turn.source,
    });
    assert.ok(reread);
    assert.deepEqual(reread.items, captured.turn.items);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Claude writeback fails closed for archive only when the same promptId has multiple distinct user UUIDs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memorax-claude-ambiguous-"));
  try {
    const transcriptPath = join(dir, "session.jsonl");
    await writeFile(transcriptPath, jsonl([
      {
        type: "user",
        userType: "external",
        sessionId: "sess-c2",
        promptId: "dup-prompt",
        uuid: "u-first",
        timestamp: "2026-12-03T06:00:00.000Z",
        message: { role: "user", content: "Original prompt" },
      },
      {
        type: "user",
        userType: "external",
        sessionId: "sess-c2",
        promptId: "dup-prompt",
        uuid: "u-second",
        timestamp: "2026-12-03T06:00:01.000Z",
        message: { role: "user", content: "Repeated prompt" },
      },
      {
        type: "assistant",
        sessionId: "sess-c2",
        uuid: "a-end",
        parentUuid: "u-second",
        timestamp: "2026-12-03T06:00:02.000Z",
        message: {
          id: "m-end",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Final reply" }],
        },
      },
    ]), "utf8");

    const skippedReasons = [];
    const result = await readClaudeWritebackTurn({
      transcriptPath,
      sessionId: "sess-c2",
      promptId: "dup-prompt",
      captureCodingItems: true,
      onArchiveSkipped: (reason) => skippedReasons.push(reason),
    });
    // QA writeback still succeeds, while archive items are cleanly omitted.
    assert.equal(result.ok, true);
    assert.equal("items" in result.turn, false);
    assert.equal(result.turn.assistantReply, "Final reply");
    assert.deepEqual(skippedReasons, ["ambiguous_user_identity"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
