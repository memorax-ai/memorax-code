import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createPiMemoryHookRuntime } from "../../../dist/clients/pi/memory-hook-runtime.js";
import { clientTracePaths } from "../../../dist/trace/config.js";
import { readCurrentTraceTurn, readOpenTraceTurn } from "../../../dist/trace/store.js";
import { answer, nativeTime, piSessionFixture, prompt, sessionEntries } from "./support/session-fixture.mjs";

async function fixture(t, options = {}) {
  const f = await piSessionFixture(t);
  const memoraxCodeHome = join(f.root, "state");
  const writes = [];
  const runtime = createPiMemoryHookRuntime({
    memoraxCodeHome, env: {
      MEMORAX_CODE_HOME: memoraxCodeHome, MEMORAX_CODE_PI_TRACE_ENABLED: "true",
      MEMORAX_CODE_MEMORAX_USER_ID: "fixture-user", MEMORAX_CODE_MEMORAX_API_KEY: "synthetic-key",
      MEMORAX_CODE_MEMORAX_ENDPOINT: "http://127.0.0.1:1",
    },
    automaticWriteback: data => { writes.push(data); return { accepted: true }; },
    claimQuotaNotice: async () => "Quota notice.", ...options,
  });
  t.after(() => runtime.close());
  return { ...f, writes, runtime,
    bridge: { client: "pi", memoraxCodeHome, expectedSessionId: f.sessionId },
    events: async () => (await readFile(clientTracePaths("pi", memoraxCodeHome).eventsJsonl(f.sessionId), "utf8")).trim().split("\n").map(line => JSON.parse(line)),
  };
}

test("Pi binds the scoped CLI bridge, accepts native QA exactly once, then closes it", async t => {
  const f = await fixture(t);
  await f.write();
  const start = f.start();
  assert.equal((await f.runtime.recordTurnStart(start)).recorded, true);
  const bridge = await readCurrentTraceTurn(f.bridge);
  assert.equal(bridge.traceContext.cwd, f.cwd);
  assert.equal(bridge.traceContext.transcriptPath, f.transcriptPath);
  const end = f.finish(start);
  const [first, duplicate] = await Promise.all([f.runtime.writeback(end), f.runtime.writeback(end)]);
  assert.deepEqual(first, { ok: true, scheduled: true });
  assert.equal(duplicate.reason, "already_accepted_locally");
  assert.equal((await f.runtime.recordTurnStart(start)).recorded, false);
  assert.equal((await readOpenTraceTurn(f.bridge)).outcome, "completed");
  assert.equal(f.runtime.size(), 0);
  assert.equal(f.writes.length, 1);
  const [write] = f.writes;
  assert.equal(write.userText, prompt);
  assert.equal(write.assistantText, answer);
  assert.equal(write.userTimestamp, nativeTime);
  assert.equal(write.assistantTimestamp, nativeTime + 1000);
  assert.equal(write.client, "pi");
  assert.deepEqual((await f.events()).map(event => event.type), ["turn_start", "turn_materialized", "turn_end"]);
});

test("Pi accepts distinct turn IDs with the same observed millisecond and rejects retired replays", async t => {
  const f = await fixture(t);
  const first = f.start();
  const competing = { ...first, turnId: first.turnId.replace(first.turnId.split(":")[2], randomUUID()) };
  assert.equal((await f.runtime.recordTurnStart(first)).recorded, true);
  assert.equal((await f.runtime.recordTurnStart(competing)).recorded, true);
  assert.deepEqual(await f.runtime.recordTurnStart(first), { ok: true, recorded: false, reason: "turn_already_observed" });
  assert.equal((await readOpenTraceTurn(f.bridge)).traceContext.turnId, competing.turnId);
});

test("late and conflicting starts leave the newer Pi turn's bridge intact", async t => {
  const f = await fixture(t);
  const older = f.start("Older.");
  const first = f.start("First.");
  const second = f.start("Second.");
  await f.runtime.recordTurnStart(first);
  assert.equal((await f.runtime.recordTurnStart(first)).recorded, true);
  assert.equal((await f.runtime.recordTurnStart({ ...first, anchorLeafId: "other" })).reason, "turn_metadata_mismatch");
  await f.runtime.recordTurnStart(second);
  for (const command of [older, first]) {
    assert.deepEqual(await f.runtime.recordTurnStart(command), { ok: true, recorded: false, reason: "turn_already_observed" });
  }
  assert.equal((await f.runtime.recordTurnStart({ ...f.start(), cwd: f.root })).reason, "workspace_scope_mismatch");
  assert.equal((await f.runtime.writeback(f.finish(first))).reason, "turn_metadata_mismatch");
  assert.equal((await readOpenTraceTurn(f.bridge)).traceContext.turnId, second.turnId);
  const { leafEntryId, assistantEntryId, transcriptPath, ...end } = f.finish(second);
  assert.equal((await f.runtime.writeback({ ...end, status: "aborted" })).reason, "interrupted");
  assert.equal((await readOpenTraceTurn(f.bridge)).outcome, "interrupted");
  assert.equal(f.runtime.size(), 0);
  assert.deepEqual(f.writes, []);
  assert.deepEqual((await f.events()).filter(event => event.type === "turn_end").map(event => event.response.reason), ["superseded", "interrupted"]);
});

test("ineligible starts remain usable by the CLI; skipped runs close and never materialize", async t => {
  const f = await fixture(t);
  for (const skipReason of ["ephemeral_session", "non_human_or_skill_input", "branch_switched", "session_file_mismatch", "assistant_entry_missing"]) {
    const command = f.start();
    if (skipReason === "ephemeral_session") delete command.transcriptPath;
    command.writebackEligible = !["ephemeral_session", "non_human_or_skill_input"].includes(skipReason);
    await f.runtime.recordTurnStart(command);
    assert.equal((await readOpenTraceTurn(f.bridge)).traceContext.cwd, f.cwd);
    if (!command.writebackEligible) {
      const completed = { ...f.finish(command), transcriptPath: f.transcriptPath };
      assert.equal((await f.runtime.writeback(completed)).scheduled, false);
      assert.equal(f.runtime.allowsSearchGuidance({ ...command, writebackEligible: true }), false);
    }
    const { writebackEligible, prompt: unused, ...base } = command;
    assert.equal((await f.runtime.writeback({ ...base, status: "skipped", skipReason })).reason, skipReason);
    assert.equal((await readOpenTraceTurn(f.bridge)).outcome, "interrupted");
    assert.equal(f.runtime.size(), 0);
  }
  assert.deepEqual(f.writes, []);
});

test("mismatched completion fields and local enqueue rejection retain the registered turn", async t => {
  let accepts = false;
  const f = await fixture(t, { automaticWriteback: () => accepts ? { accepted: true } : { accepted: false, reason: "decision_error" } });
  const start = f.start();
  const end = f.finish(start);
  await f.runtime.recordTurnStart(start);
  await f.write();
  for (const fields of [{ anchorLeafId: null }, { transcriptPath: join(f.root, "other.jsonl") }, { cwd: f.root }]) {
    assert.equal((await f.runtime.writeback({ ...end, ...fields })).scheduled, false);
  }
  assert.equal((await f.runtime.writeback(end)).reason, "decision_error");
  assert.equal(f.runtime.size(), 1);
  assert.equal((await readOpenTraceTurn(f.bridge)).traceContext.turnId, start.turnId);
  accepts = true;
  assert.equal((await f.runtime.writeback(end)).scheduled, true);
  assert.equal(f.runtime.size(), 0);
});

test("incomplete native turns may retry, terminal native failures close once and never reread", async t => {
  const f = await fixture(t, { transcriptRetryDelayMs: 0 });
  const rows = sessionEntries();
  const final = rows.at(-1);
  const stopped = stopReason => [...rows.slice(0, -1), { ...final, message: { ...final.message, stopReason } }];
  await f.write(stopped("error"));
  const handle = await open(f.transcriptPath);
  const { dev, ino } = await handle.stat();
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const stat = prototype.stat;
  let reads = 0;
  let finishAfterRead = false;
  t.mock.method(prototype, "stat", async function (...args) {
    const result = await stat.apply(this, args);
    if (result.dev === dev && result.ino === ino && ++reads === 2 && finishAfterRead) await f.write(rows);
    return result;
  });
  for (const reason of ["error", "aborted", "length"]) {
    const start = f.start();
    const end = f.finish(start);
    await f.runtime.recordTurnStart(start);
    reads = 0;
    await f.write(stopped(reason));
    assert.equal((await f.runtime.writeback(end)).reason, "assistant_message_missing");
    assert.equal(reads, 2, reason);
    assert.equal(f.runtime.size(), 0, reason);
    assert.equal((await readOpenTraceTurn(f.bridge)).outcome, "interrupted", reason);
    reads = 0;
    assert.equal((await f.runtime.writeback(end)).reason, "interrupted");
    assert.equal(reads, 0, reason);
  }
  const retryStart = f.start();
  const retryEnd = f.finish(retryStart);
  await f.runtime.recordTurnStart(retryStart);
  reads = 0;
  finishAfterRead = true;
  await f.write(stopped("toolUse"));
  assert.equal((await f.runtime.writeback(retryEnd)).scheduled, true);
  assert.equal(reads, 4);
  assert.equal(f.writes.length, 1);
});
