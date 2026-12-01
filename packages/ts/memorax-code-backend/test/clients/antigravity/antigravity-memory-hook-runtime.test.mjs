import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildAntigravityTurnId } from "../../../../memorax-code-adapter-common/src/clients/antigravity-turn-id.mjs";
import { createAntigravityMemoryHookRuntime } from "../../../dist/clients/antigravity/memory-hook-runtime.js";
import { readCurrentTraceTurn, readOpenTraceTurn } from "../../../dist/trace/store.js";

async function fixture(t, { projectless = false, ...options } = {}) {
  const root = await mkdtemp(join(tmpdir(), "antigravity-runtime-"));
  const cwd = join(root, "workspace") + (process.platform === "win32" ? "\u00a0" : " ");
  const home = join(root, "state");
  await mkdir(cwd);
  if (!projectless) {
    const git = join(cwd, ".git");
    await mkdir(join(git, "objects"), { recursive: true });
    await mkdir(join(git, "refs"));
    await writeFile(join(git, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(git, "config"), '[core]\nrepositoryformatversion = 0\n[remote "origin"]\nurl = https://example.test/owner/synthetic.git\n');
  }
  const env = {
    HOME: root, USERPROFILE: root, MEMORAX_CODE_HOME: home, MEMORAX_CODE_ANTIGRAVITY_TRACE_ENABLED: "false",
    MEMORAX_CODE_MEMORAX_USER_ID: "fixture-user", MEMORAX_CODE_MEMORAX_API_KEY: "synthetic-key",
    MEMORAX_CODE_MEMORAX_ENDPOINT: "http://127.0.0.1:1",
  };
  const writes = [];
  const runtime = createAntigravityMemoryHookRuntime({
    env, memoraxCodeHome: home,
    automaticWriteback: (data) => { writes.push(data); return { accepted: true }; },
    ...options,
  });
  t.after(async () => { runtime.close(); await rm(root, { recursive: true, force: true }); });
  const sessionId = "foreground";
  const transcriptPath = join(root, "transcript.jsonl");
  const start = (index, prompt) => ({
    version: 1, client: "antigravity", sessionId, transcriptPath, turnId: buildAntigravityTurnId(index, prompt), prompt,
    ...(projectless ? { workspaceKind: "projectless" } : { cwd }),
  });
  const finish = ({ prompt, ...identity }, status = "completed") => ({ ...identity, status });
  const native = async (index, prompt, final) => {
    const records = [{ step_index: index, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", content: prompt }];
    if (final) records.push({ step_index: index + 1, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: final });
    await writeFile(transcriptPath, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  };
  const bridge = { client: "antigravity", memoraxCodeHome: home, expectedSessionId: sessionId };
  return { cwd, root, runtime, writes, start, finish, native, bridge, transcriptPath };
}

for (const projectless of [true, false]) {
  test(`Antigravity enqueues exact native QA in ${projectless ? "General" : "the registered Git workspace"}`, async (t) => {
    const f = await fixture(t, { projectless });
    const command = f.start(1, "  Preserve whitespace.  ");
    const start = await f.runtime.recordTurnStart(command);
    assert.equal(start.recorded, true);
    assert.equal(start.repoMemoryWorktree, projectless ? undefined : await realpath(f.cwd));
    await f.native(1, command.prompt, "Visible final text.");
    const current = await readCurrentTraceTurn(f.bridge);
    assert.equal(current.traceContext.cwd, command.cwd);
    assert.equal(current.traceContext.transcriptPath, command.transcriptPath);
    const [first, duplicate] = await Promise.all([f.runtime.writeback(f.finish(command)), f.runtime.writeback(f.finish(command))]);
    assert.deepEqual(first, { ok: true, scheduled: true });
    assert.equal(duplicate.reason, "already_accepted_locally");
    assert.equal(f.runtime.size(), 0);
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].userText, command.prompt);
    assert.equal(f.writes[0].assistantText, "Visible final text.");
    assert.equal(f.writes[0].client, "antigravity");
    assert.equal(f.writes[0].repositoryScope.effectiveUserId, `fixture-user@${projectless ? "General" : "synthetic"}`);
    assert.equal((await readOpenTraceTurn(f.bridge)).outcome, "completed");
  });
}

test("Stop retries an incomplete native flush and accepts the exact turn on its second read", async (t) => {
  const f = await fixture(t, { transcriptReadAttempts: 2, transcriptRetryDelayMs: 0 });
  const start = f.start(0, "Wait for the final flush.");
  await f.runtime.recordTurnStart(start);
  await f.native(0, start.prompt);
  const handle = await open(f.transcriptPath);
  const { ino, dev } = await handle.stat();
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const stat = prototype.stat;
  let transcriptStats = 0;
  // Snapshot the actual bytes first, then append the native final response
  // just after the first read's post-stat (no timing-dependent sleep).
  t.mock.method(prototype, "stat", async function (...args) {
    const result = await stat.apply(this, args);
    if (result.ino === ino && result.dev === dev && ++transcriptStats === 2) await f.native(0, start.prompt, "Flushed.");
    return result;
  });
  assert.equal((await f.runtime.writeback(f.finish(start))).scheduled, true);
  assert.equal(transcriptStats, 4);
  assert.equal(f.writes[0].assistantText, "Flushed.");
});

test("a superseded step and delayed Submit cannot replace a newer turn; abort closes its CLI bridge", async (t) => {
  const f = await fixture(t);
  const first = f.start(1, "First.");
  const next = f.start(8, "Second.");
  await f.runtime.recordTurnStart(first);
  await f.runtime.recordTurnStart(next);
  assert.equal((await f.runtime.recordTurnStart(first)).recorded, false);
  assert.equal((await f.runtime.recordTurnStart(f.start(5, "Unseen older step."))).recorded, false);
  assert.equal((await f.runtime.writeback(f.finish(first))).reason, "turn_metadata_mismatch");
  assert.equal((await readOpenTraceTurn(f.bridge)).traceContext.turnId, next.turnId);
  assert.equal((await f.runtime.writeback(f.finish(next, "aborted"))).reason, "interrupted");
  assert.equal((await f.runtime.writeback(f.finish(next))).reason, "interrupted");
  assert.equal((await readOpenTraceTurn(f.bridge)).outcome, "interrupted");
  assert.equal(f.runtime.size(), 0);
  assert.deepEqual(f.writes, []);
});

test("scope, transcript, prompt and enqueue rejection retain metadata without writing rejected content", async (t) => {
  let accepts = false;
  const f = await fixture(t, { automaticWriteback: () => accepts ? { accepted: true } : { accepted: false, reason: "decision_error" } });
  const start = f.start(0, "  First.  ");
  await f.runtime.recordTurnStart(start);
  const end = f.finish(start);
  assert.equal((await f.runtime.writeback({ ...end, cwd: f.root })).reason, "workspace_scope_mismatch");
  assert.equal((await f.runtime.writeback({ ...end, transcriptPath: join(f.root, "other") })).reason, "turn_metadata_mismatch");
  await f.native(0, start.prompt.trim(), "Answer."); // Same wire digest, different native bytes.
  assert.equal((await f.runtime.writeback(end)).reason, "turn_prompt_mismatch");
  await f.native(0, start.prompt, "Answer.");
  assert.equal((await f.runtime.writeback(end)).reason, "decision_error");
  assert.equal(f.runtime.size(), 1);
  accepts = true;
  assert.equal((await f.runtime.writeback(end)).scheduled, true);
  assert.equal(f.runtime.size(), 0);
});

test("re-registering an existing session refreshes LRU recency before evicting oldest sessions", async (t) => {
  const f = await fixture(t, { maxEntries: 2 });
  const turn = (sessionId, index, prompt) => ({ ...f.start(index, prompt), sessionId });
  await f.runtime.recordTurnStart(turn("session-a", 0, "A0"));
  await f.runtime.recordTurnStart(turn("session-b", 0, "B0"));
  // Updating session-a must refresh its recency so session-c evicts session-b, not session-a.
  const a1 = turn("session-a", 1, "A1");
  await f.runtime.recordTurnStart(a1);
  await f.runtime.recordTurnStart(turn("session-c", 0, "C0"));
  await f.native(1, "A1", "Answer A1.");
  assert.equal((await f.runtime.writeback(f.finish(a1))).scheduled, true);
  assert.equal((await f.runtime.writeback(f.finish(turn("session-b", 0, "B0")))).reason, "turn_metadata_missing");
});
