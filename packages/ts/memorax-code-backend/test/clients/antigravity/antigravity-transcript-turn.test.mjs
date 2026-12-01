import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, open, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildAntigravityTurnId } from "../../../../memorax-code-adapter-common/src/clients/antigravity-turn-id.mjs";
import { MAX_ANTIGRAVITY_TRANSCRIPT_BYTES, readAntigravityTranscriptTurn } from "../../../dist/clients/antigravity/transcript-turn.js";

const sessionId = "example-conversation";
const prompt = "  Describe the literal tags:\n```xml\n<USER_REQUEST>example</USER_REQUEST>\n```  ";
const user = { step_index: 3, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE",
  created_at: "2026-09-03T00:04:00Z", content: "<CONTEXT_SUMMARY>Previous round.</CONTEXT_SUMMARY>\n"
    + `<USER_REQUEST>\r\n${prompt}\r\n</USER_REQUEST>\n<ADDITIONAL_METADATA>local metadata</ADDITIONAL_METADATA>` };
const answer = { step_index: 7, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE",
  thinking: "private reasoning", tool_calls: [], created_at: "2026-09-03T00:04:07Z", content: "  Visible answer.\n" };
const jsonl = (records) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "antigravity-turn-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logs = join(root, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  const transcriptPath = join(logs, "transcript.jsonl");
  const fullPath = join(logs, "transcript_full.jsonl");
  const command = { transcriptPath, sessionId, turnId: buildAntigravityTurnId(user.step_index, prompt) };
  const read = (overrides) => readAntigravityTranscriptTurn({ ...command, ...overrides });
  return { root, logs, transcriptPath, fullPath, command, read };
}

test("selected explicit request and final visible planner text exclude context, tools and the next turn", async (t) => {
  const f = await fixture(t);
  const compact = [user,
    { ...answer, step_index: 4, content: "Calling a tool.", tool_calls: [{ name: "read" }] },
    { ...answer, step_index: 5, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "Tool output." }, answer,
    { ...answer, step_index: 8, type: "GENERIC", source: "SYSTEM" }];
  const expected = { ok: true, turn: {
    userPrompt: prompt, assistantReply: answer.content,
    userTimestamp: Date.parse(user.created_at), assistantTimestamp: Date.parse(answer.created_at),
  } };
  for (const boundary of [{ ...user, step_index: 9 }, { ...user, step_index: 9, type: "CHECKPOINT", source: "SYSTEM" }]) {
    await writeFile(f.transcriptPath, jsonl([...compact, boundary, { ...answer, step_index: 10, content: "Different turn." }]));
    assert.deepEqual(await f.read(), expected);
  }
  // Only the marked records may borrow full content. The full log is not a fallback for a missing compact turn.
  await writeFile(f.fullPath, jsonl([user, answer]));
  await writeFile(f.transcriptPath, jsonl([user, answer].map((r) => ({ ...r, truncated_fields: ["content"], content: "short" }))));
  assert.deepEqual(await f.read(), expected);
  await writeFile(f.transcriptPath, jsonl([answer]));
  assert.equal((await f.read()).reason, "turn_not_found");
});

test("truncation requires the exact full record and cannot hide tool calls", async (t) => {
  const f = await fixture(t);
  await writeFile(f.transcriptPath, jsonl([user, { ...answer, truncated_fields: ["content"], content: "partial" }]));
  assert.equal((await f.read()).reason, "transcript_unavailable");
  for (const field of ["step_index", "type", "source", "status", "created_at", "truncated_fields", "tool_calls"]) {
    const changed = { ...answer, [field]: ({ step_index: 8, truncated_fields: ["content"], tool_calls: ["still working"] })[field] ?? "other" };
    await writeFile(f.fullPath, jsonl([user, changed]));
    assert.equal((await f.read()).reason, field === "tool_calls" ? "turn_incomplete" : "malformed_transcript", field);
  }
});

test("field-scoped truncation skips full log for thinking-only truncation and merges only marked fields", async (t) => {
  const f = await fixture(t);
  await writeFile(f.transcriptPath, jsonl([
    { ...user, truncated_fields: ["attachments"] },
    { ...answer, truncated_fields: ["thinking"] },
  ]));
  const result = await f.read();
  assert.equal(result.ok, true);
  assert.equal(result.turn.userPrompt, prompt);
  assert.equal(result.turn.assistantReply, answer.content);

  // tool_calls-only truncation merges tool_calls while preserving compact content.
  await writeFile(f.transcriptPath, jsonl([user, { ...answer, truncated_fields: ["tool_calls"], content: "Compact visible answer." }]));
  await writeFile(f.fullPath, jsonl([user, { ...answer, tool_calls: [], content: "Ignored full text." }]));
  const merged = await f.read();
  assert.equal(merged.ok, true);
  assert.equal(merged.turn.assistantReply, "Compact visible answer.");

  // Full tool_calls non-empty or still truncated rejects as turn_incomplete.
  for (const fullAnswer of [
    { ...answer, tool_calls: [{ name: "read" }] },
    { ...answer, truncated_fields: ["tool_calls"] },
  ]) {
    await writeFile(f.fullPath, jsonl([user, fullAnswer]));
    assert.equal((await f.read()).reason, "turn_incomplete");
  }
});

test("transcript_full.jsonl host input prefers compact sibling, expands marked fields, and normalizes dot segments", async (t) => {
  const f = await fixture(t);
  await writeFile(f.transcriptPath, jsonl([user, { ...answer, truncated_fields: ["thinking"] }]));
  await writeFile(f.fullPath, jsonl([user, { ...answer, content: "Ignored full override." }]));
  // Host passes transcript_full.jsonl: prefers compact sibling without taking untruncated full content.
  const viaFull = await f.read({ transcriptPath: f.fullPath });
  assert.equal(viaFull.ok, true);
  assert.equal(viaFull.turn.assistantReply, answer.content);

  // Equivalent dot-segment path for another session is still caught as transcript_session_mismatch.
  const dotPath = join(dirname(dirname(dirname(f.logs))), "other-session", ".", ".system_generated", "logs", "transcript_full.jsonl");
  assert.equal((await f.read({ transcriptPath: dotPath })).reason, "transcript_session_mismatch");

  // When only transcript_full.jsonl exists (compact sibling absent), reads full directly.
  await rm(f.transcriptPath);
  await writeFile(f.fullPath, jsonl([user, answer]));
  const fullOnly = await f.read({ transcriptPath: f.fullPath });
  assert.equal(fullOnly.ok, true);
  assert.equal(fullOnly.turn.assistantReply, answer.content);
});

test("recovered intermediate tool errors and background GENERIC steps before final DONE planner response still write back", async (t) => {
  const f = await fixture(t);
  // Intermediate GENERIC:ERROR (recovered tool failure) and GENERIC:RUNNING (background task) before final DONE answer.
  await writeFile(f.transcriptPath, jsonl([
    user,
    { ...answer, step_index: 4, content: "Calling tool.", tool_calls: [{ name: "run_command" }] },
    { step_index: 5, type: "GENERIC", source: "MODEL", status: "ERROR", content: "tool error" },
    { step_index: 6, type: "GENERIC", source: "MODEL", status: "RUNNING", content: "background task" },
    answer,
  ]));
  const recovered = await f.read();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.turn.assistantReply, answer.content);

  // Trailing non-DONE GENERIC after lastPlanner or ERROR planner response still fails closed.
  for (const records of [
    [user, answer, { step_index: 8, type: "GENERIC", source: "MODEL", status: "ERROR" }],
    [user, answer, { step_index: 8, type: "GENERIC", source: "MODEL", status: "RUNNING" }],
    [user, { ...answer, status: "ERROR" }],
    [user, { step_index: 4, type: "GENERIC", source: "MODEL", status: "PENDING" }, answer],
  ]) {
    await writeFile(f.transcriptPath, jsonl(records));
    assert.equal((await f.read()).reason, "turn_incomplete", JSON.stringify(records));
  }
});

test("malformed, background and unfinished native turns fail closed", async (t) => {
  const f = await fixture(t);
  for (const [reason, records] of [
    ["turn_metadata_mismatch", [{ ...user, type: "SYSTEM_MESSAGE", source: "SYSTEM" }, answer]],
    ["malformed_transcript", [{ ...user, content: "<USER_REQUEST>no closing tag" }, answer]],
    ["user_prompt_missing", [{ ...user, content: "<USER_REQUEST>  </USER_REQUEST>" }, answer]],
    ["turn_prompt_mismatch", [{ ...user, content: "Another prompt" }, answer]],
    ["malformed_transcript", [answer, user]], ["malformed_transcript", [user, user]],
    ["malformed_transcript", [user, { ...answer, step_index: -1 }]],
    ["malformed_transcript", [user, { ...answer, type: "PLANNER_RESPONSE\0" }]],
    ["malformed_transcript", [user, { ...answer, source: "SYSTEM" }]],
    ["assistant_message_missing", [user]], ["assistant_message_missing", [user, { ...answer, content: " " }]],
    ["assistant_message_missing", [user, { ...answer, type: "ERROR_MESSAGE" }]],
    ["turn_incomplete", [user, { ...answer, status: "RUNNING" }]],
    ["turn_incomplete", [user, { ...answer, tool_calls: [{ name: "read" }] }]],
    ["turn_incomplete", [user, answer, { ...answer, step_index: 8, type: "SYSTEM_MESSAGE", source: "SYSTEM" }]],
  ]) {
    await writeFile(f.transcriptPath, jsonl(records));
    assert.equal((await f.read()).reason, reason, JSON.stringify(records));
  }
  await writeFile(f.transcriptPath, Buffer.from([0xff, 0x0a]));
  assert.equal((await f.read()).reason, "malformed_transcript");
  assert.equal((await f.read({ sessionId: "another-conversation" })).reason, "transcript_session_mismatch");
  assert.equal((await f.read({ turnId: "wrong" })).reason, "turn_metadata_mismatch");
});

test("symlinked compact, full, and parent paths cannot supply native content", async (t) => {
  const f = await fixture(t);
  const source = join(f.root, "regular");
  await writeFile(source, jsonl([user, answer]));
  try { await symlink(source, f.transcriptPath, "file"); }
  catch (error) {
    if (process.platform === "win32" && error.code === "EPERM") return t.skip("file symlink creation unavailable");
    throw error;
  }
  assert.equal((await f.read()).reason, "transcript_unavailable");
  await rm(f.transcriptPath);
  await writeFile(f.transcriptPath, jsonl([user, { ...answer, truncated_fields: ["content"] }]));
  await symlink(source, f.fullPath, "file");
  assert.equal((await f.read()).reason, "transcript_unavailable");
  await writeFile(f.transcriptPath, jsonl([user, answer]));
  const realLogs = join(dirname(f.logs), "elsewhere");
  await rename(f.logs, realLogs);
  await symlink(realLogs, f.logs, process.platform === "win32" ? "junction" : "dir");
  assert.equal((await f.read()).reason, "transcript_unavailable");

  // Restore logs/ as a real directory, then test symlinked .system_generated and <cid> directories.
  await rm(f.logs);
  await rename(realLogs, f.logs);
  const sysGen = dirname(f.logs);
  const realSysGen = join(dirname(sysGen), "real-sysgen");
  await rename(sysGen, realSysGen);
  await symlink(realSysGen, sysGen, process.platform === "win32" ? "junction" : "dir");
  assert.equal((await f.read()).reason, "transcript_unavailable");
  await rm(sysGen);
  await rename(realSysGen, sysGen);

  const sessionDir = dirname(sysGen);
  const realSessionDir = join(dirname(sessionDir), "other-session-dir");
  await rename(sessionDir, realSessionDir);
  await symlink(realSessionDir, sessionDir, process.platform === "win32" ? "junction" : "dir");
  assert.equal((await f.read()).reason, "transcript_unavailable");
});

test("oversized files and changes during a bounded read are rejected", async (t) => {
  const f = await fixture(t);
  await writeFile(f.transcriptPath, "");
  await truncate(f.transcriptPath, MAX_ANTIGRAVITY_TRANSCRIPT_BYTES + 1);
  assert.equal((await f.read()).reason, "transcript_too_large");
  await writeFile(f.transcriptPath, jsonl([user, answer]));
  const handle = await open(f.transcriptPath);
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const stat = prototype.stat;
  let changed = false;
  t.mock.method(prototype, "stat", async function (...args) {
    const result = await stat.apply(this, args);
    if (!changed) {
      changed = true;
      await appendFile(f.transcriptPath, "\n");
    }
    return result;
  });
  assert.equal((await f.read()).reason, "transcript_changed");
  assert.equal(changed, true);
});
