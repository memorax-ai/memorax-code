import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTraeMemoryHookRuntime } from "../../../dist/clients/trae/memory-hook-runtime.js";
import { parseWritebackCommand } from "../../../dist/memory/hook-command.js";
import { createRepositoryMemorySessionRuntime } from "../../../dist/memory/repository-session.js";
import { traeTracePaths } from "../../../dist/trace/config.js";

test("Trae runtime writes exact Hook content once for a repeated completed Turn", async () => {
  const fixture = await createFixture("exact-writeback");
  const requests = [];
  const userObservedAt = 1_700_000_000_000;
  const assistantObservedAt = userObservedAt + 120_000;
  const runtime = createTraeMemoryHookRuntime({
    env: configuredEnv(fixture.home, { MEMORAX_CODE_TRAE_TRACE_ENABLED: "false" }),
    fetchImpl: memoraxFetch(requests),
    now: () => assistantObservedAt + 60_000,
  });
  const prompt = "  Preserve this Trae prompt exactly.  ";
  const assistant = "  Preserve this Trae response exactly.  ";
  const command = turnStart("trae-exact-session", prompt, fixture.workspace);
  try {
    assert.deepEqual(await runtime.recordTurnStart(command), { ok: true });
    const writeback = {
      ...command,
      lastAssistantMessage: assistant,
      assistantObservedAt,
    };
    const parsed = parseWritebackCommand(writeback);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.command, writeback);
    assert.deepEqual(await runtime.writeback(parsed.command), { ok: true, scheduled: true });
    assert.deepEqual(await runtime.writeback(writeback), { ok: true, scheduled: true });
    await waitFor(() => requests.length === 1, "Trae writeback did not settle");
    assert.deepEqual(requests[0].body.messages.map(({ role, content }) => ({ role, content })), [
      { role: "user", content: prompt.trim() },
      { role: "assistant", content: assistant.trim() },
    ]);
    assert.deepEqual(requests[0].body.messages.map(({ timestamp }) => timestamp), [userObservedAt, assistantObservedAt]);
    assert.deepEqual(requests[0].body.metadata.memorax_code_timestamp_sources, ["observed", "observed"]);
    assert.match(requests[0].body.metadata.idempotency_key, /^automatic:trae:/);
  } finally {
    runtime.close();
    await fixture.cleanup();
  }
});

test("Trae runtime interrupts a replaced active Turn without writing it back", async () => {
  const fixture = await createFixture("interrupted");
  const writes = [];
  const runtime = createTraeMemoryHookRuntime({
    env: configuredEnv(fixture.home, { MEMORAX_CODE_TRAE_TRACE_ENABLED: "false" }),
    automaticWriteback: (request) => {
      writes.push(request);
      return { accepted: true };
    },
  });
  const first = turnStart("trae-interrupted-session", "Cancel the first Trae turn.", fixture.workspace, 1_700_000_000_001);
  const second = turnStart("trae-interrupted-session", "Continue with the next Trae turn.", fixture.workspace, 1_700_000_000_002);
  try {
    await runtime.recordTurnStart(first);
    await runtime.recordTurnStart(second);
    assert.equal(runtime.size(), 1);
    assert.deepEqual(await runtime.writeback({
      ...first,
      lastAssistantMessage: "This stale completion must not be retained.",
    }), { ok: true, scheduled: false, reason: "interrupted" });
    assert.deepEqual(await runtime.writeback({
      ...second,
      lastAssistantMessage: "The replacement turn completed.",
    }), { ok: true, scheduled: true });
    assert.deepEqual(writes.map(({ userText, assistantText }) => ({ userText, assistantText })), [{
      userText: second.prompt,
      assistantText: "The replacement turn completed.",
    }]);
  } finally {
    runtime.close();
    await fixture.cleanup();
  }
});

test("Trae runtime serializes overlapping Turn starts for one Session", async () => {
  const fixture = await createFixture("overlapping-starts");
  const writes = [];
  const baseRepositoryMemorySession = createRepositoryMemorySessionRuntime();
  let resolveCalls = 0;
  let markFirstResolveStarted;
  let releaseFirstResolve;
  const firstResolveStarted = new Promise((resolve) => {
    markFirstResolveStarted = resolve;
  });
  const firstResolveGate = new Promise((resolve) => {
    releaseFirstResolve = resolve;
  });
  const repositoryMemorySession = {
    async resolve(input) {
      resolveCalls += 1;
      if (resolveCalls === 1) {
        markFirstResolveStarted();
        await firstResolveGate;
      }
      return await baseRepositoryMemorySession.resolve(input);
    },
    close() {
      baseRepositoryMemorySession.close();
    },
  };
  const runtime = createTraeMemoryHookRuntime({
    env: configuredEnv(fixture.home, { MEMORAX_CODE_TRAE_TRACE_ENABLED: "false" }),
    automaticWriteback: (request) => {
      writes.push(request);
      return { accepted: true };
    },
    repositoryMemorySession,
  });
  const first = turnStart("trae-overlapping-session", "Start the first Trae turn.", fixture.workspace, 1_700_000_000_001);
  const second = turnStart("trae-overlapping-session", "Replace it with the second Trae turn.", fixture.workspace, 1_700_000_000_002);
  const starts = [];
  try {
    starts.push(runtime.recordTurnStart(first));
    await firstResolveStarted;
    starts.push(runtime.recordTurnStart(second));
    assert.equal(resolveCalls, 1, "the second start must wait for the first Session operation");
    releaseFirstResolve();
    await Promise.all(starts);

    assert.deepEqual(await runtime.writeback({
      ...first,
      lastAssistantMessage: "The first completion arrived late.",
    }), { ok: true, scheduled: false, reason: "interrupted" });
    assert.deepEqual(await runtime.writeback({
      ...second,
      lastAssistantMessage: "The second turn completed.",
    }), { ok: true, scheduled: true });
    assert.deepEqual(writes.map(({ userText }) => userText), [second.prompt]);
  } finally {
    releaseFirstResolve();
    await Promise.allSettled(starts);
    runtime.close();
    repositoryMemorySession.close();
    await fixture.cleanup();
  }
});

test("Trae runtime preserves interruption authority after coordinator metadata expires", async () => {
  const fixture = await createFixture("expired-interruption");
  const writes = [];
  let now = 1_700_000_000_000;
  const runtime = createTraeMemoryHookRuntime({
    env: configuredEnv(fixture.home, { MEMORAX_CODE_TRAE_TRACE_ENABLED: "false" }),
    automaticWriteback: (request) => {
      writes.push(request);
      return { accepted: true };
    },
    now: () => now,
    ttlMs: 5,
    cleanupIntervalMs: 60_000,
  });
  const first = turnStart("trae-expired-session", "Run a long Trae task.", fixture.workspace, now);
  const second = turnStart("trae-expired-session", "Replace the long Trae task.", fixture.workspace, now + 10);
  try {
    await runtime.recordTurnStart(first);
    now += 10;
    await runtime.recordTurnStart(second);
    assert.deepEqual(await runtime.writeback({
      ...first,
      lastAssistantMessage: "This late completion must remain interrupted.",
    }), { ok: true, scheduled: false, reason: "interrupted" });
    assert.deepEqual(await runtime.writeback({
      ...second,
      lastAssistantMessage: "The replacement completed.",
    }), { ok: true, scheduled: true });
    assert.deepEqual(writes.map(({ userText }) => userText), [second.prompt]);
  } finally {
    runtime.close();
    await fixture.cleanup();
  }
});

test("Trae finishes a pending Stop before replacing its Turn while another Session progresses", async () => {
  const fixture = await createFixture("overlapping-stop");
  const writes = [];
  const baseRepositoryMemorySession = createRepositoryMemorySessionRuntime();
  let now = 1_700_000_000_000;
  const ttlMs = 5 * 60 * 1000;
  let resolveCalls = 0;
  let markStopStarted;
  let releaseStop;
  const stopStarted = new Promise((resolve) => { markStopStarted = resolve; });
  const stopGate = new Promise((resolve) => { releaseStop = resolve; });
  const repositoryMemorySession = {
    async resolve(input) {
      resolveCalls += 1;
      if (resolveCalls === 2) {
        markStopStarted();
        await stopGate;
      }
      return await baseRepositoryMemorySession.resolve(input);
    },
    close() {
      baseRepositoryMemorySession.close();
    },
  };
  const runtime = createTraeMemoryHookRuntime({
    env: configuredEnv(fixture.home, { MEMORAX_CODE_TRAE_TRACE_ENABLED: "true" }),
    automaticWriteback: (request) => { writes.push(request); return { accepted: true }; },
    repositoryMemorySession,
    now: () => now,
    ttlMs,
  });
  const first = turnStart("trae-overlapping-stop", "Finish the first Turn.", fixture.workspace, now);
  const second = turnStart(first.sessionId, "Start a long replacement Turn.", fixture.workspace, now + 1);
  const operations = [];
  try {
    await runtime.recordTurnStart(first);
    operations.push(runtime.writeback({ ...first, lastAssistantMessage: "The first Turn completed." }));
    await stopStarted;
    now += 1;
    operations.push(runtime.recordTurnStart(second));
    await runtime.recordTurnStart(turnStart("independent-session", "Start an independent Turn.", fixture.workspace));
    releaseStop();
    assert.deepEqual(await Promise.all(operations), [{ ok: true, scheduled: true }, { ok: true }]);

    // Expire coordinator metadata so only the retained active snapshot can
    // preserve the second Turn's interruption authority when it is replaced.
    now += ttlMs + 1;
    assert.equal(runtime.size(), 0);
    const third = turnStart(first.sessionId, "Replace the long Turn.", fixture.workspace, now);
    await runtime.recordTurnStart(third);
    assert.deepEqual(await runtime.writeback({
      ...third,
      lastAssistantMessage: "The newest Turn completed.",
    }), { ok: true, scheduled: true });
    const events = (await readFile(traeTracePaths(fixture.home).eventsJsonl(first.sessionId), "utf8"))
      .trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.deepEqual(
      events.filter((event) => event.type === "turn_end").map((event) => [event.trace.turn_id, event.outcome]),
      [[first.turnId, "completed"], [second.turnId, "interrupted"], [third.turnId, "completed"]],
    );
    assert.deepEqual(writes.map(({ userText }) => userText), [first.prompt, third.prompt]);
  } finally {
    releaseStop();
    await Promise.allSettled(operations);
    runtime.close();
    repositoryMemorySession.close();
    await fixture.cleanup();
  }
});

test("Trae queues a replacement Turn's Stop behind its pending quota claim", async (t) => {
  const fixture = await createFixture("pending-notice-stop");
  const writes = [];
  let now = 1_700_000_000_000;
  let noticeClaims = 0;
  let markSecondNoticeStarted;
  let releaseSecondNotice;
  const secondNoticeStarted = new Promise((resolve) => { markSecondNoticeStarted = resolve; });
  const secondNoticeGate = new Promise((resolve) => { releaseSecondNotice = resolve; });
  const repositoryMemorySession = createRepositoryMemorySessionRuntime();
  const resolveScope = t.mock.method(repositoryMemorySession, "resolve");
  const runtime = createTraeMemoryHookRuntime({
    env: configuredEnv(fixture.home, {
      MEMORAX_CODE_TRAE_TRACE_ENABLED: "false",
    }),
    now: () => now,
    ttlMs: 5,
    cleanupIntervalMs: 60_000,
    automaticWriteback: (request) => { writes.push(request); return { accepted: true }; },
    repositoryMemorySession,
    pendingQuotaNotice: {
      queue() {},
      async claim() {
        noticeClaims += 1;
        if (noticeClaims === 2) {
          markSecondNoticeStarted();
          await secondNoticeGate;
        }
      },
      close() {},
    },
  });
  const first = turnStart("trae-pending-session", "Start the first Turn.", fixture.workspace, now);
  const second = turnStart("trae-pending-session", "Replace it with the second Turn.", fixture.workspace, now + 1);
  const operations = [];
  try {
    await runtime.recordTurnStart(first);
    now += 1;
    operations.push(runtime.recordTurnStart(second));
    await secondNoticeStarted;
    // Queued Stop must recover the active snapshot even after coordinator expiry.
    now += 10;
    const stopObservedAt = now;
    operations.push(runtime.writeback({
      ...second,
      lastAssistantMessage: "The replacement completed while its notice claim was pending.",
    }));
    operations.push(runtime.writeback({
      ...first,
      lastAssistantMessage: "The original completion arrived late.",
    }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(resolveScope.mock.callCount(), 2, "a same-session Stop must wait for the pending start");
    now += 10;
    releaseSecondNotice();
    assert.deepEqual(await Promise.all(operations), [
      { ok: true }, { ok: true, scheduled: true }, { ok: true, scheduled: false, reason: "interrupted" },
    ]);
    assert.deepEqual(writes.map(({ userText }) => userText), [second.prompt]);
    assert.equal(writes[0].assistantTimestamp, stopObservedAt);
    assert.equal(runtime.size(), 0);
    assert.equal(noticeClaims, 2);
  } finally {
    releaseSecondNotice();
    await Promise.allSettled(operations);
    runtime.close();
    repositoryMemorySession.close();
    await fixture.cleanup();
  }
});

test("Trae propagates a failed Stop and runs the next queued start in the same Session", async (t) => {
  const fixture = await createFixture("failed-stop");
  t.after(fixture.cleanup);
  const repositoryMemorySession = createRepositoryMemorySessionRuntime();
  const resolveScope = t.mock.method(repositoryMemorySession, "resolve");
  t.after(() => repositoryMemorySession.close());
  const writes = [];
  const runtime = createTraeMemoryHookRuntime({
    env: configuredEnv(fixture.home, { MEMORAX_CODE_TRAE_TRACE_ENABLED: "false" }),
    automaticWriteback: (request) => { writes.push(request); return { accepted: true }; },
    repositoryMemorySession,
  });
  t.after(() => runtime.close());
  const first = turnStart("failed-stop-session", "First Turn.", fixture.workspace);
  const second = turnStart(first.sessionId, "Second Turn.", fixture.workspace);
  await runtime.recordTurnStart(first);
  resolveScope.mock.mockImplementationOnce(async () => { throw new Error("fixture scope read failed"); });
  const stop = runtime.writeback({ ...first, lastAssistantMessage: "First reply." });
  const start = runtime.recordTurnStart(second);
  await assert.rejects(stop, /fixture scope read failed/);
  assert.deepEqual(await start, { ok: true });
  assert.deepEqual(await runtime.writeback({ ...second, lastAssistantMessage: "Second reply." }), {
    ok: true, scheduled: true,
  });
  assert.deepEqual(writes.map(({ userText }) => userText), [second.prompt]);
});

test("Trae complete Hook payload restores writeback after Backend runtime restart", async () => {
  const fixture = await createFixture("restart");
  const env = configuredEnv(fixture.home, { MEMORAX_CODE_TRAE_TRACE_ENABLED: "false" });
  const command = turnStart("trae-restart-session", "Persist across a Backend restart.", fixture.workspace);
  const beforeRestart = createTraeMemoryHookRuntime({
    env,
    automaticWriteback: () => ({ accepted: true }),
  });
  await beforeRestart.recordTurnStart(command);
  beforeRestart.close();

  const writes = [];
  const afterRestart = createTraeMemoryHookRuntime({
    env,
    now: () => 1_700_000_180_000,
    automaticWriteback: (request) => {
      writes.push(request);
      return { accepted: true };
    },
  });
  try {
    assert.deepEqual(await afterRestart.writeback({
      ...command,
      lastAssistantMessage: "The complete Stop payload restored the turn.",
    }), { ok: true, scheduled: true });
    assert.equal(afterRestart.size(), 0);
    assert.deepEqual(writes.map(({ userText, assistantText }) => ({ userText, assistantText })), [{
      userText: command.prompt,
      assistantText: "The complete Stop payload restored the turn.",
    }]);
    assert.equal(writes[0].userTimestamp, 1_700_000_000_000);
    assert.equal(writes[0].assistantTimestamp, 1_700_000_180_000);
    assert.equal(writes[0].userTimestampSource, "observed");
    assert.equal(writes[0].assistantTimestampSource, "observed");
  } finally {
    afterRestart.close();
    await fixture.cleanup();
  }
});

test("Trae runtime fails closed when a session changes physical workspace", async () => {
  const fixture = await createFixture("scope-mismatch");
  const otherWorkspace = join(fixture.root, "other-workspace");
  await mkdir(otherWorkspace);
  const writes = [];
  const runtime = createTraeMemoryHookRuntime({
    env: configuredEnv(fixture.home, { MEMORAX_CODE_TRAE_TRACE_ENABLED: "false" }),
    automaticWriteback: (request) => {
      writes.push(request);
      return { accepted: true };
    },
  });
  const command = turnStart("trae-scope-session", "Keep the original workspace authority.", fixture.workspace);
  try {
    await runtime.recordTurnStart(command);
    assert.deepEqual(await runtime.writeback({
      ...command,
      cwd: otherWorkspace,
      lastAssistantMessage: "Do not cross the workspace boundary.",
    }), { ok: true, scheduled: false, reason: "workspace_scope_mismatch" });
    assert.equal(writes.length, 0);
  } finally {
    runtime.close();
    await fixture.cleanup();
  }
});

test("Trae trace records interrupted and completed Turn lifecycles", async () => {
  const fixture = await createFixture("trace");
  const sessionId = "trae-trace-session";
  const writes = [];
  const runtime = createTraeMemoryHookRuntime({
    memoraxCodeHome: fixture.home,
    env: configuredEnv(fixture.home),
    automaticWriteback: (request) => {
      writes.push(request);
      return { accepted: true };
    },
  });
  const first = turnStart(sessionId, "Interrupt this Trae turn.", fixture.workspace, 1_700_000_000_011);
  const second = turnStart(sessionId, "Complete this Trae turn.", fixture.workspace, 1_700_000_000_012);
  try {
    await runtime.recordTurnStart(first);
    await runtime.recordTurnStart(second);
    await runtime.writeback({ ...second, lastAssistantMessage: "Trae completed the second turn." });

    const events = (await readFile(traeTracePaths(fixture.home).eventsJsonl(sessionId), "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.deepEqual(events.map(({ type, outcome }) => ({ type, outcome })), [
      { type: "turn_start", outcome: undefined },
      { type: "turn_end", outcome: "interrupted" },
      { type: "turn_start", outcome: undefined },
      { type: "turn_end", outcome: "completed" },
      { type: "turn_materialized", outcome: undefined },
    ]);
    assert.deepEqual(events.map((event) => event.trace.turn_id), [
      first.turnId,
      first.turnId,
      second.turnId,
      second.turnId,
      second.turnId,
    ]);
    assert.equal(events.every((event) => event.trace.client === "trae"), true);
    assert.equal(events.every((event) => event.source === "trae-hook"), true);
    assert.equal(events.every((event) => event.trace.context_origin === "trae-hook-body"), true);
    assert.equal(writes.length, 1);
    const current = JSON.parse(await readFile(
      traeTracePaths(fixture.home).sessionCurrentTurnPath(sessionId),
      "utf8",
    ));
    assert.equal(current.turn_state, "completed");
    assert.equal(current.trace.turn_id, second.turnId);
  } finally {
    runtime.close();
    await fixture.cleanup();
  }
});

function turnStart(sessionId, prompt, cwd, createdAt = 1_700_000_000_000) {
  return {
    version: 1,
    client: "trae",
    sessionId,
    turnId: traeTurnId(sessionId, prompt, createdAt),
    prompt,
    cwd,
    workspaceKind: "project",
  };
}

function traeTurnId(sessionId, prompt, createdAt = 1_700_000_000_000) {
  const digest = createHash("sha256").update(prompt.trim()).digest("hex");
  return `${sessionId}:${createdAt}:${digest}`;
}

async function createFixture(name) {
  const root = await mkdtemp(join(tmpdir(), `memorax-code-trae-${name}-`));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([
    mkdir(home, { recursive: true }),
    mkdir(workspace, { recursive: true }),
  ]);
  return {
    root,
    home,
    workspace,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function configuredEnv(home, overrides = {}) {
  return {
    MEMORAX_CODE_HOME: home,
    MEMORAX_CODE_MEMORY_RETRIEVAL_ENABLED: "false",
    MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED: "true",
    MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_ENABLED: "false",
    MEMORAX_CODE_MEMORAX_ENDPOINT: "http://memorax.test",
    MEMORAX_CODE_MEMORAX_API_KEY: "secret",
    MEMORAX_CODE_MEMORAX_USER_ID: "trae-user",
    ...overrides,
  };
}

function memoraxFetch(requests) {
  return async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      success: true,
      data: { task_id: `trae-write-${requests.length}`, status: "completed" },
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

async function waitFor(predicate, message, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
