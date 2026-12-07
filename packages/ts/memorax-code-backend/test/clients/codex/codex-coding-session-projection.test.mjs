import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  codexCodingSessionTurnFromJsonLines,
  readCodexArchiveSource,
  readCodexCodingSessionTurn,
} from "../../../dist/clients/codex/rollout-turn.js";
import { prepareCodingSessionTurn } from "../../../dist/coding-sessions/coding-turn.js";

function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

test("Codex archive reader flattens block-array custom_tool_call_output and filters unknown modern response_item types", () => {
  const transcript = jsonl([
    { type: "session_meta", payload: { id: "sess-1", cwd: "/repo" } },
    { type: "turn_context", payload: { turn_id: "turn-1" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
    {
      type: "response_item",
      payload: {
        type: "additional_tools",
        id: "at-1",
        role: "developer",
        tools: [{ name: "exec" }],
      },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        id: "msg-u1",
        content: [{ type: "input_text", text: "Check git status" }],
        internal_chat_message_metadata_passthrough: { turn_id: "turn-1", create_time: 1700000000 },
      },
    },
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        id: "ctc-1",
        call_id: "call-exec-1",
        name: "exec",
        input: "git status --short",
        status: "completed",
        encrypted_content: "secret-blob",
        internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
      },
    },
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        id: "ctco-1",
        call_id: "call-exec-1",
        output: [
          { type: "input_text", text: "M src/index.ts" },
          { type: "input_image", image_url: "data:image/png;base64,AAAA==", detail: "low" },
        ],
        internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
      },
    },
    {
      type: "response_item",
      payload: {
        type: "agent_message",
        id: "am-1",
        author: "worker-1",
        recipient: "main",
        content: [{ type: "input_text", text: "Internal agent chatter" }],
      },
    },
    {
      type: "response_item",
      payload: {
        type: "configuration_update",
        reasoning: { effort: "high" },
      },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        id: "msg-a1",
        status: "completed",
        content: [{ type: "output_text", text: "Working tree has 1 modified file." }],
        internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
      },
    },
    {
      type: "event_msg",
      timestamp: "2026-12-03T06:00:00.000Z",
      payload: { type: "task_complete", turn_id: "turn-1", last_agent_message: "Working tree has 1 modified file." },
    },
  ]);

  const result = codexCodingSessionTurnFromJsonLines(transcript, { sessionId: "sess-1", turnId: "turn-1" });
  assert.equal(result.ok, true);
  assert.equal(result.turn.sessionTurnIndex, 1);
  assert.equal(result.turn.closedAt, "2026-12-03T06:00:00.000Z");
  assert.deepEqual(
    result.turn.items.map((item) => item.type),
    ["message", "custom_tool_call", "custom_tool_call_output", "message"],
  );
  const call = result.turn.items[1];
  assert.equal(call.type, "custom_tool_call");
  assert.equal(call.name, "exec");
  assert.equal(call.input, "git status --short");
  assert.equal("encrypted_content" in call, false);
  assert.equal("status" in call, false);
  assert.equal("internal_chat_message_metadata_passthrough" in call, false);
  const output = result.turn.items[2];
  assert.equal(output.type, "custom_tool_call_output");
  assert.equal(output.output, "M src/index.ts\n[BINARY_CONTENT_OMITTED]");
});

test("Codex archive reader retains multiple user messages in native order and pins endBytes snapshot on re-read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memorax-codex-archive-"));
  try {
    const transcriptPath = join(dir, "rollout.jsonl");
    const content = jsonl([
      { type: "session_meta", payload: { id: "sess-2", cwd: "/repo" } },
      { type: "turn_context", payload: { turn_id: "turn-2" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "First instruction" }] } },
      { type: "event_msg", payload: { type: "user_message", message: "First instruction", turn_id: "turn-2", thread_id: "sess-2" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Second instruction" }] } },
      { type: "event_msg", payload: { type: "user_message", message: "Second instruction", turn_id: "turn-2", thread_id: "sess-2" } },
      { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Handled both." }] } },
      { type: "event_msg", timestamp: "2026-12-03T06:10:00.000Z", payload: { type: "task_complete", turn_id: "turn-2", last_agent_message: "Handled both." } },
    ]);
    await writeFile(transcriptPath, content, "utf8");

    const captured = await readCodexCodingSessionTurn({ transcriptPath, sessionId: "sess-2", turnId: "turn-2" });
    assert.equal(captured.ok, true);
    const userItems = captured.turn.items.filter((item) => item.type === "message" && item.role === "user");
    assert.equal(userItems.length, 2);
    assert.ok(captured.turn.source);

    const reread = await readCodexArchiveSource({
      client: "codex",
      sessionId: "sess-2",
      turnId: "turn-2",
      turnIndex: captured.turn.sessionTurnIndex,
      outcome: "completed",
      closedAt: captured.turn.closedAt,
      source: captured.turn.source,
    });
    assert.ok(reread);
    assert.deepEqual(reread.items, captured.turn.items);

    // Truncating the transcript fails closed on re-read.
    await writeFile(transcriptPath, "{}\n", "utf8");
    const afterTruncate = await readCodexArchiveSource({
      client: "codex",
      sessionId: "sess-2",
      turnId: "turn-2",
      turnIndex: captured.turn.sessionTurnIndex,
      outcome: "completed",
      closedAt: captured.turn.closedAt,
      source: captured.turn.source,
    });
    assert.equal(afterTruncate, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex archive reader strips native wrapped image triples while keeping literal <image> text", () => {
  const transcript = jsonl([
    { type: "session_meta", payload: { id: "sess-img", cwd: "/repo" } },
    { type: "turn_context", payload: { turn_id: "turn-img" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn-img" } },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: '<image name=[Image #1] path="/var/folders/tmp/shot.png">' },
          { type: "input_image", image_url: "data:image/png;base64,AAAA==" },
          { type: "input_text", text: "</image>" },
          { type: "input_text", text: "Check literal <image> tag in this prompt" },
        ],
      },
    },
    {
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: "sess-img",
        turn_id: "turn-img",
        item: {
          type: "UserMessage",
          id: "um-1",
          content: [
            { type: "local_image", path: "/var/folders/tmp/shot.png" },
            { type: "text", text: "Check literal <image> tag in this prompt" },
          ],
        },
      },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "Checked." }],
      },
    },
    {
      type: "event_msg",
      timestamp: "2026-12-03T06:20:00.000Z",
      payload: { type: "task_complete", turn_id: "turn-img", last_agent_message: "Checked." },
    },
  ]);

  const result = codexCodingSessionTurnFromJsonLines(transcript, { sessionId: "sess-img", turnId: "turn-img" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.turn.items[0], {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "Check literal <image> tag in this prompt" }],
  });
  const serialized = JSON.stringify(result.turn.items);
  assert.equal(serialized.includes("/var/folders/tmp/shot.png"), false);
  assert.equal(serialized.includes("</image>"), false);
});

test("Codex archive reader omits empty image-only user item so image-only turn skips archiving cleanly", () => {
  const transcript = jsonl([
    { type: "session_meta", payload: { id: "sess-img-only", cwd: "/repo" } },
    { type: "turn_context", payload: { turn_id: "turn-img-only" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn-img-only" } },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: '<image name=[Image #1] path="/var/folders/tmp/only.png">' },
          { type: "input_image", image_url: "data:image/png;base64,BBBB==" },
          { type: "input_text", text: "</image>" },
        ],
      },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "Saw the screenshot." }],
      },
    },
    {
      type: "event_msg",
      timestamp: "2026-12-03T06:25:00.000Z",
      payload: { type: "task_complete", turn_id: "turn-img-only", last_agent_message: "Saw the screenshot." },
    },
  ]);

  const result = codexCodingSessionTurnFromJsonLines(transcript, { sessionId: "sess-img-only", turnId: "turn-img-only" });
  assert.equal(result.ok, true);
  assert.equal(result.turn.items.some((item) => item.type === "message" && item.role === "user"), false);
  const prepared = prepareCodingSessionTurn({
    client: "codex",
    sessionId: result.turn.sessionId,
    turnId: result.turn.turnId,
    turnIndex: result.turn.sessionTurnIndex,
    outcome: "completed",
    closedAt: result.turn.closedAt,
    items: result.turn.items,
  });
  assert.equal(prepared, undefined);
});
