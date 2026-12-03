import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { withDshPluginLifecycleLock } from "../src/profile-lifecycle.mjs";
import { requireEnabledDshRuntime } from "../src/runtime-state.mjs";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  isMemorySkillReminderDue,
  MEMORY_IMPACT_REMINDER_CONTEXT,
  memorySkillReminderContext,
  memorySearchGuidanceContext,
  personalMemoryReminderContext,
} from "../../memorax-code-adapter-common/src/hooks/memory-skill-reminder-policy.mjs";
import { createDshUserMessage } from "../src/dsh-message.mjs";
import { loadDshPersonalContext } from "../src/personal-context.mjs";
import {
  isMemoryEligibleSession,
  registerMemoraxCodePlugin,
} from "../src/plugin.mjs";

const MEMORY_REMINDER_CONTEXT = memorySkillReminderContext("/memorax-code");
const PERSONAL_MEMORY_REMINDER_CONTEXT = personalMemoryReminderContext("/memorax-code");
const snapshotSessionEvents = new WeakMap();

test("a living DSH plugin loses automatic handling and Backend recovery authority during quiescence", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "memorax-code-dsh-live-quiesce-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const memoraxCodeHome = join(root, "home");
  const dshHome = join(root, "dsh");
  const pluginRoot = join(memoraxCodeHome, "adapters", "dsh", "runtime", "generations", "old");
  mkdirSync(pluginRoot, { recursive: true });
  cpSync(new URL("../src", import.meta.url), join(pluginRoot, "src"), { recursive: true });
  cpSync(new URL("../../memorax-code-adapter-common/src", import.meta.url),
    join(pluginRoot, "memorax-code-adapter-common", "src"), { recursive: true });
  const metadata = { version: 1, memoraxCodeHome, dshHome, runtimeBundleRoot: pluginRoot,
    sourceAdapterRoot: join(root, "adapter"), memoraxCodeCommand: "memorax-code", dshCommand: "dsh", dshVersion: "0.1.0-rc.6" };
  const state = { ...metadata, runtime: "dsh", integration: "plugin", enabled: true,
    adapterRoot: metadata.sourceAdapterRoot, profiles: ["web"], updatedAt: new Date().toISOString() };
  const statePath = join(memoraxCodeHome, "adapters", "dsh", "state.json");
  writeFileSync(join(pluginRoot, ".memorax-code-package.json"), JSON.stringify(metadata));
  writeFileSync(statePath, JSON.stringify(state));
  const { createDshBackendClient } = await import(pathToFileURL(join(pluginRoot, "src", "backend-client.mjs")).href);
  const calls = [];
  const backendClient = createDshBackendClient({
    pluginRoot, env: {}, resolveConnection: () => ({}),
    ensureBackend: async () => { calls.push("recover"); },
    httpClient: {
      async recordTurnStart() { calls.push("turn-start"); return { ok: true }; },
      async recordSkillReminder() { calls.push("reminder"); },
      async writebackTurn() { calls.push("writeback"); },
    },
  });
  const ctx = mockContext({ flush: async () => true, readFrom: async () => ({ events: [] }) });
  registerMemoraxCodePlugin(ctx, pluginDependencies({ backendClient, memoraxCodeHome,
    assertEnabled: () => requireEnabledDshRuntime(pluginRoot) }));
  const session = topLevelSession();
  await runTurnStartStep(ctx, session, 1, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(calls.includes("turn-start"));
  assert.ok(calls.includes("recover"));
  await withDshPluginLifecycleLock({ memoraxCodeHome, dshHome,
    runDsh: () => assert.fail("quiesce must not invoke DSH"),
  }, lifecycle => assert.equal(lifecycle.quiesce().ok, true));
  calls.length = 0;
  const quiet = await runTurnStartStep(ctx, session, 2, 10);
  assert.equal(quiet.messages.length, 1);
  await assert.rejects(backendClient.ensureReady(), { code: "MEMORAX_CODE_DSH_DISABLED" });
  await assert.rejects(backendClient.writebackTurn({}), { code: "MEMORAX_CODE_DSH_DISABLED" });
  assert.deepEqual(calls, []);

  writeFileSync(statePath, JSON.stringify({ ...state, runtimeBundleRoot: join(pluginRoot, "..", "new") }));
  const stale = await runTurnStartStep(ctx, session, 3, 20);
  assert.equal(stale.messages.length, 1);
  await assert.rejects(backendClient.ensureReady(), { code: "MEMORAX_CODE_DSH_DISABLED" });
  assert.deepEqual(calls, []);
  await ctx.dispose();
});

test("records once and writes the exact durable top-level DSH Turn", async () => {
  const deferred = [];
  const calls = [];
  const personalContextCalls = [];
  const scheduledRepos = [];
  const reminders = [];
  const turnStarts = [];
  const writebacks = [];
  let persisted;
  const ctx = mockContext({
    flush: async () => {
      calls.push("flush");
      return true;
    },
    readFrom: async (_sessionId, fromSeq) => {
      calls.push(`read:${fromSeq}`);
      return persisted;
    },
  });
  const backendClient = {
    async recordTurnStart(command) {
      calls.push("backend:turn-start");
      turnStarts.push(command);
      return {
        ok: true,
        additionalContext: "Relevant shared memory",
        repoMemoryWorktree: "/workspace/authorized-project",
      };
    },
    async recordSkillReminder(command) {
      calls.push("backend:skill-reminder");
      reminders.push(command);
      return { ok: true };
    },
    async writebackTurn(command) {
      calls.push("backend:writeback");
      writebacks.push(command);
      return { ok: true, scheduled: true };
    },
  };
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient,
    createUserMessage: createDshUserMessage,
    defer: (callback) => deferred.push(callback),
    memoraxCodeHome: "/memorax-home ",
    loadPersonalContext: async (input) => {
      personalContextCalls.push(input);
      return {
        ...(input.includeProfile ? { profileContext: "Active user profile" } : {}),
        ...(input.includeProcedure ? { procedureContext: "Active procedure memory" } : {}),
      };
    },
    scheduleRepoMemoryBuild: (repo) => scheduledRepos.push(repo),
  }));

  const session = topLevelSession();
  ctx.emit("session/event", session, event("turn/start", 4, { turn: 1 }));
  const directUser = {
    id: "user-1",
    role: "user",
    content: [{ type: "text", text: "How should the adapter work?" }],
    source: { kind: "user" },
  };
  const downstreamContext = {
    id: "context-1",
    role: "user",
    content: [{ type: "text", text: "workspace context" }],
    source: { kind: "plugin", plugin: "workspace" },
  };
  const next = async () => {
    calls.push("next");
    return { kind: "enter", messages: [directUser, downstreamContext] };
  };
  const decision = await ctx.waterfall("agent/pre-step", {
    agent: { id: session.id, session },
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, next);

  assert.deepEqual(calls.slice(0, 2), ["next", "backend:turn-start"]);
  assert.equal(decision.messages.length, 3);
  assert.deepEqual(decision.messages[2].source, {
    kind: "plugin",
    plugin: "memorax-code-dsh",
    form: "notice",
    summary: "MemoraX Code",
  });
  assertContext(decision, MEMORY_REMINDER_CONTEXT,
    PERSONAL_MEMORY_REMINDER_CONTEXT, MEMORY_IMPACT_REMINDER_CONTEXT,
    "Active user profile", "Active procedure memory");
  assert.deepEqual(reminders, [{
    version: 1,
    client: "dsh",
    sessionId: "session-1",
    turn: 1,
    cwd: "/workspace/project",
    content: [
      MEMORY_REMINDER_CONTEXT,
      PERSONAL_MEMORY_REMINDER_CONTEXT,
      MEMORY_IMPACT_REMINDER_CONTEXT,
      "Active user profile",
      "Active procedure memory",
    ].join("\n\n"),
    triggers: ["cadence"],
  }]);
  assert.deepEqual(personalContextCalls, [{
    memoraxCodeHome: "/memorax-home ",
    includeProfile: true,
    includeProcedure: true,
  }]);
  assert.deepEqual(scheduledRepos, ["/workspace/authorized-project"]);
  assert.deepEqual(turnStarts, [{
    version: 1,
    client: "dsh",
    sessionId: "session-1",
    turn: 1,
    startSeq: 4,
    cwd: "/workspace/project",
    prompt: "How should the adapter work?",
  }]);

  await ctx.waterfall("agent/pre-step", {
    agent: { id: session.id, session },
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, next);
  assert.equal(turnStarts.length, 1, "Turn start is recorded at most once per Turn");

  const recall = decision.messages[2];
  persisted = {
    meta: session.header,
    events: [
      event("turn/start", 4, { turn: 1 }),
      event("step/start", 5, { turn: 1, step: 1 }),
      event("user/message", 6, directUser),
      event("user/message", 7, recall),
      event("assistant/message", 8, {
        turn: 1,
        step: 1,
        message: {
          id: "assistant-1",
          role: "assistant",
          content: [{ type: "text", text: "Use the native event log." }],
          source: { kind: "model", provider: "test", model: "test" },
        },
      }),
      event("step/end", 9, { turn: 1, step: 1 }),
      event("turn/end", 10, { turn: 1, reason: { kind: "completed" } }),
      event("turn/start", 11, { turn: 2 }),
    ],
  };
  ctx.emit("session/event", session, persisted.events[6]);
  assert.equal(calls.includes("flush"), false, "flush waits until session/event publication completes");
  assert.equal(deferred.length, 1);
  await deferred.shift()();

  assert.deepEqual(calls.slice(-3), ["flush", "read:4", "backend:writeback"]);
  assert.equal(writebacks.length, 1);
  assert.deepEqual(writebacks[0].events.map(({ seq }) => seq), [4, 5, 6, 7, 8, 9, 10]);
  assert.equal(writebacks[0].events.find(({ seq }) => seq === 7).data.source.plugin, "memorax-code-dsh");
  assert.equal(writebacks[0].sessionHeader.id, session.id);

  const child = topLevelSession({
    id: "child-1",
    parentSession: session.id,
    origin: "subagent",
    delegationDepth: 1,
  });
  ctx.emit("session/event", child, event("turn/start", 0, { turn: 1 }));
  const childDecision = await ctx.waterfall("agent/pre-step", {
    agent: { id: child.id, session: child },
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: "enter", messages: [directUser] }));
  assert.equal(childDecision.messages.length, 1);
  assert.equal(turnStarts.length, 1, "subagent sessions do not record Turn starts");
  assert.equal(isMemoryEligibleSession(topLevelSession({ origin: "unknown" })), false);
  assert.equal(personalContextCalls.length, 1, "subagent sessions do not read local personal context");

  const fork = topLevelSession({
    id: "fork-1",
    parentSession: session.id,
    seedLength: 10,
    delegationDepth: 0,
    events: [
      event("turn/start", 0, { turn: 1 }),
      ...Array.from({ length: 9 }, (_, index) => event("seed/history", index + 1, {})),
    ],
  });
  ctx.emit("session/event", fork, event("turn/start", 11, { turn: 2 }));
  const forkDecision = await ctx.waterfall("agent/pre-step", {
    agent: { id: fork.id, session: fork },
    turn: 2,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: "enter", messages: [directUser] }));
  assert.equal(forkDecision.messages.length, 2);
  assert.equal(turnStarts.length, 2, "an ordinary user fork remains memory eligible");
  assert.equal(turnStarts[1].sessionId, fork.id);
  assert.equal(personalContextCalls.length, 2, "an ordinary user fork gets first-observation context");
  assertContext(forkDecision, MEMORY_REMINDER_CONTEXT,
    PERSONAL_MEMORY_REMINDER_CONTEXT, MEMORY_IMPACT_REMINDER_CONTEXT,
    "Active user profile", "Active procedure memory");

  for (let turn = 3; turn <= 6; turn += 1) {
    const beforeCadence = await runTurnStartStep(ctx, fork, turn, fork.events.length);
    assert.doesNotMatch(beforeCadence.messages.at(-1).content[0].text, /MemoraX Code reminder:/);
  }
  const nextCadence = await runTurnStartStep(ctx, fork, 7, fork.events.length);
  assertContext(nextCadence, MEMORY_REMINDER_CONTEXT,
    MEMORY_IMPACT_REMINDER_CONTEXT, "Active procedure memory");
});

test("reads native persistence handles and closes them before writeback or cancellation", async (t) => {
  for (const outcome of ["success", "read failure", "abort"]) {
    await t.test(outcome, async () => {
      const deferred = [];
      const calls = [];
      const writebacks = [];
      const readStarted = Promise.withResolvers();
      const session = topLevelSession();
      const header = { ...session.header, createdAt: 1_700_000_000_000 };
      const events = [
        event("turn/start", 4, { turn: 1 }),
        {
          ...event("user/message", 5, {
            id: "native-user",
            role: "user",
            content: [{ type: "text", text: "Persist this native prompt." }],
            source: { kind: "user" },
          }),
          surfaceOp: "append",
          time: 1_700_000_000_005,
        },
        {
          ...event("assistant/message", 6, {
            turn: 1,
            step: 1,
            message: {
              id: "native-assistant",
              role: "assistant",
              content: [{ type: "text", text: "This is the native reply." }],
              source: { kind: "model", provider: "test", model: "test" },
            },
          }),
          surfaceOp: "append",
          time: 1_700_000_000_006,
        },
        { ...event("turn/end", 7, { turn: 1, reason: { kind: "completed" } }), time: 1_700_000_000_007 },
        event("turn/start", 8, { turn: 2 }),
      ];
      let readSignal;
      const handle = {
        header,
        async read(offset, length, { signal }) {
          assert.equal(offset, 4);
          assert.equal(length, Number.MAX_SAFE_INTEGER);
          assert.equal(signal, readSignal);
          calls.push("read");
          readStarted.resolve();
          if (outcome === "read failure") throw new Error("native read failed");
          if (outcome === "abort") {
            await new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          }
          return { eventState: "detached", events };
        },
        async close(...args) {
          assert.deepEqual(args, [], "closing a handle must not inherit cancellation");
          await Promise.resolve();
          calls.push("close");
        },
      };
      const ctx = mockContext({
        async flush(value) {
          assert.equal(value, session);
          calls.push("flush");
          return true;
        },
      });
      ctx.sessionPersistence = {
        async open(id, access, { signal }) {
          assert.equal(id, session.id);
          assert.equal(access, "read");
          assert.ok(signal instanceof AbortSignal);
          assert.equal(signal.aborted, false);
          readSignal = signal;
          calls.push("open");
          return handle;
        },
      };
      registerMemoraxCodePlugin(ctx, pluginDependencies({
        backendClient: {
          async recordTurnStart() { return { ok: true }; },
          async writebackTurn(command, { signal }) {
            assert.equal(signal, readSignal);
            calls.push("backend");
            writebacks.push(command);
          },
        },
        defer: (callback) => deferred.push(callback),
        drainTimeoutMs: 5,
      }));
      ctx.emit("session/event", session, events[0]);
      ctx.emit("session/event", session, events[3]);
      assert.deepEqual(calls, [], "native event publication precedes the flush barrier");
      const pending = deferred.shift()();
      if (outcome === "abort") {
        await readStarted.promise;
        await Promise.all([pending, ctx.dispose()]);
        assert.equal(readSignal.aborted, true);
      } else {
        await pending;
        await ctx.dispose();
      }
      assert.deepEqual(calls, [
        "flush", "open", "read", "close", ...(outcome === "success" ? ["backend"] : []),
      ]);
      assert.deepEqual(writebacks, outcome === "success" ? [{
        version: 1,
        client: "dsh",
        sessionId: session.id,
        turn: 1,
        startSeq: 4,
        endSeq: 7,
        cwd: session.header.cwd,
        sessionHeader: header,
        events: events.slice(0, 4),
      }] : []);
    });
  }
});

test("recovers each owned interrupted Turn once across v3 and v4 lifecycle events", async () => {
  const cases = [
    { name: "owned interruption", ownTurn: true, inherited: 2, recover: true },
    { name: "inherited interruption only", ownTurn: false, inherited: 2 },
    { name: "missing inherited boundary", ownTurn: true },
    { name: "inherited boundary outside snapshot", ownTurn: true, inherited: 7 },
  ];
  for (const fixture of [3, 4].flatMap((version) => cases.map((value) => ({ ...value, version })))) {
    const calls = [];
    const writebacks = [];
    const snapshot = Object.freeze([
      event("turn/start", 0, { turn: 1 }),
      event("turn/end", 1, { turn: 1, reason: { kind: "interrupted" } }),
      event("session/end-seed", 2, { inherited: true }),
      ...(fixture.ownTurn ? [
        event("turn/start", 3, { turn: 2 }),
        event("turn/end", 4, { turn: 2, reason: { kind: "interrupted" } }),
        event("session/end-seed", 5, {}),
      ] : []),
    ]);
    const session = {
      id: "resumed-fork",
      header: {
        version: fixture.version,
        id: "resumed-fork",
        createdAt: 1,
        cwd: "/workspace/project",
        parentSession: "ordinary-parent",
        isSeeded: true,
        delegationDepth: 0,
      },
      ...(fixture.inherited === undefined ? {} : { inheritedEventCount: fixture.inherited }),
      firstLiveSeq: fixture.ownTurn ? 5 : 3,
      snapshotEvents() { return snapshot; },
    };
    assert.equal(Object.hasOwn(session, "events"), false);
    assert.equal(isMemoryEligibleSession(session), true, "ordinary forks remain eligible");
    const ctx = mockContext({
      async flush(value) {
        assert.equal(value, session);
        calls.push("flush");
        return true;
      },
      async readFrom(id, startSeq, signal) {
        assert.equal(id, session.id);
        assert.equal(startSeq, 3);
        assert.ok(signal instanceof AbortSignal);
        calls.push("read:3");
        return { meta: session.header, events: snapshot.filter(({ seq }) => seq >= startSeq) };
      },
    });
    registerMemoraxCodePlugin(ctx, pluginDependencies({
      backendClient: {
        async recordTurnStart() { return { ok: true }; },
        async writebackTurn(command) {
          calls.push("backend");
          writebacks.push(command);
        },
      },
    }));
    const resumed = { agent: { session }, source: "resume" };
    const nativeEvent = fixture.version === 4 ? "agent/created" : "agent/session-start";
    const alternateEvent = fixture.version === 4 ? "agent/session-start" : "agent/created";
    ctx.emit(nativeEvent, resumed);
    ctx.emit(alternateEvent, resumed);
    ctx.emit(nativeEvent, resumed);
    await ctx.dispose();
    assert.deepEqual(calls, fixture.recover ? ["flush", "read:3", "backend"] : [], fixture.name);
    assert.deepEqual(writebacks, fixture.recover ? [{
      version: 1,
      client: "dsh",
      sessionId: session.id,
      turn: 2,
      startSeq: 3,
      endSeq: 4,
      cwd: session.header.cwd,
      sessionHeader: session.header,
      events: snapshot.slice(3, 5),
    }] : [], fixture.name);
  }
});

for (const version of [3, 4]) {
  test(`format ${version} preserves request-series boundaries and restores profile context after compaction`, async () => {
    const personalContextCalls = [];
    const reminders = [];
    const session = snapshotSession({ version });
    const runtime = {
      acceptMessages: false,
      flush: async () => true,
      readFrom: async () => undefined,
    };
    const ctx = mockContext(runtime);
    registerMemoraxCodePlugin(ctx, pluginDependencies({
      backendClient: reminderBackend(reminders),
      createUserMessage: createDshUserMessage,
      loadPersonalContext: async (input) => {
        personalContextCalls.push(input);
        return {
          ...(input.includeProfile ? { profileContext: `User Profile ${personalContextCalls.length}` } : {}),
          ...(input.includeProcedure ? { procedureContext: "Procedure Memory" } : {}),
        };
      },
    }));
    ctx.emit("session/event", session, event("turn/start", 0, { turn: 1 }));
    const downstream = { ...await enterDecision()(), startsRequestSeries: true };
    const decision = await ctx.waterfall("agent/pre-step", preStep(session, 1, 1), async () => downstream);
    assert.equal(decision.startsRequestSeries, true);
    const context = decision.messages.at(-1);
    assert.equal(Object.isFrozen(context), true);
    assert.deepEqual(context.source, {
      ...(version === 4 ? { kind: "plugin:memorax-code-dsh" } : { kind: "plugin", plugin: "memorax-code-dsh" }),
      form: "notice",
      summary: "MemoraX Code",
    });
    const wrongSource = version === 4
      ? { kind: "plugin", plugin: "memorax-code-dsh", form: "notice" }
      : { kind: "plugin:memorax-code-dsh", form: "notice" };
    ctx.emit("session/event", session, event("user/message", 1, { ...context, source: wrongSource }));
    assert.deepEqual(reminders, [], "another format's attribution cannot accept pending context");
    ctx.emit("session/event", session, event("user/message", 2, context));
    assert.equal(reminders.length, 1);
    ctx.emit("session/event", session, event("compaction/end", 3, { compactionId: "compact-1", turn: 1 }));
    runtime.acceptMessages = true;
    const restored = await ctx.waterfall("agent/pre-step", preStep(session, 1, 2), enterDecision());
    assertContext(restored, PERSONAL_MEMORY_REMINDER_CONTEXT, MEMORY_IMPACT_REMINDER_CONTEXT, "User Profile 2");
    assert.deepEqual(personalContextCalls.map(({ includeProfile, includeProcedure }) => [includeProfile, includeProcedure]), [
      [true, true],
      [true, false],
    ]);
    assert.deepEqual(reminders.map((reminder) => reminder.triggers), [["cadence"], ["post_compaction"]]);
  });
}

test("does not register, remind, or recover unsupported Session formats", async () => {
  for (const version of [undefined, null, 1, 2, 5, "4"]) {
    const calls = [];
    const session = topLevelSession({ version });
    assert.equal(isMemoryEligibleSession(session), false);
    const ctx = mockContext({
      flush: async () => { calls.push("flush"); },
      readFrom: async () => { calls.push("read"); },
    });
    registerMemoraxCodePlugin(ctx, pluginDependencies({
      backendClient: {
        async recordTurnStart() { calls.push("turn-start"); return { ok: true }; },
        async writebackTurn() { calls.push("writeback"); },
      },
      loadPersonalContext: async () => { calls.push("personal-context"); return {}; },
    }));
    const resumed = { agent: { session }, source: "resume" };
    ctx.emit("agent/created", resumed);
    ctx.emit("agent/session-start", resumed);
    const decision = await runTurnStartStep(ctx, session, 1, 0);
    ctx.emit("session/event", session, event("turn/end", 1, { turn: 1, reason: { kind: "completed" } }));
    await ctx.dispose();
    assert.equal(decision.messages.length, 1);
    assert.deepEqual(calls, []);
  }
});

test("anchors Procedure Memory cadence to the first observed Turn without repeating User Profile", async () => {
  const personalContextCalls = [];
  const session = topLevelSession();
  const ctx = mockContext({
    flush: async () => true,
    readFrom: async () => undefined,
  });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    loadPersonalContext: async (input) => {
      personalContextCalls.push(input);
      return {
        ...(input.includeProfile ? { profileContext: "User Profile" } : {}),
        ...(input.includeProcedure ? { procedureContext: "Procedure Memory" } : {}),
      };
    },
  }));

  const turnFive = await runTurnStartStep(ctx, session, 5, 0);
  assertContext(turnFive, MEMORY_REMINDER_CONTEXT, PERSONAL_MEMORY_REMINDER_CONTEXT,
    MEMORY_IMPACT_REMINDER_CONTEXT, "User Profile", "Procedure Memory");

  for (let turn = 6; turn <= 9; turn += 1) {
    const beforeCadence = await runTurnStartStep(ctx, session, turn, turn * 10);
    assert.equal(beforeCadence.messages.length, 1);
  }

  const turnTen = await runTurnStartStep(ctx, session, 10, 100);
  assertContext(turnTen, MEMORY_REMINDER_CONTEXT, MEMORY_IMPACT_REMINDER_CONTEXT,
    "Procedure Memory");
  const duplicateTurnTen = await ctx.waterfall("agent/pre-step", preStep(session, 10, 1), enterDecision());
  assert.equal(duplicateTurnTen.messages.length, 1);

  assert.deepEqual(personalContextCalls, [
    {
      memoraxCodeHome: "/memorax-home",
      includeProfile: true,
      includeProcedure: true,
    },
    {
      memoraxCodeHome: "/memorax-home",
      includeProfile: false,
      includeProcedure: true,
    },
  ]);
});

test("restores User Profile after compaction and combines it with a cadence reminder", async () => {
  const personalContextCalls = [];
  const reminders = [];
  const session = topLevelSession();
  const ctx = mockContext({
    flush: async () => true,
    readFrom: async () => undefined,
  });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient: reminderBackend(reminders, "/workspace/authorized-project"),
    loadPersonalContext: async (input) => {
      personalContextCalls.push(input);
      return {
        ...(input.includeProfile ? { profileContext: `User Profile ${personalContextCalls.length}` } : {}),
        ...(input.includeProcedure ? { procedureContext: "Procedure Memory" } : {}),
      };
    },
  }));

  await runTurnStartStep(ctx, session, 1, 0);
  ctx.emit("session/event", session, event("compaction/end", 4, {}));
  const restored = await ctx.waterfall("agent/pre-step", preStep(session, 1, 2), enterDecision());
  assertContext(restored, PERSONAL_MEMORY_REMINDER_CONTEXT,
    MEMORY_IMPACT_REMINDER_CONTEXT, "User Profile 2");

  for (let turn = 2; turn <= 5; turn += 1) {
    await runTurnStartStep(ctx, session, turn, turn * 10);
  }
  ctx.emit("session/event", session, event("compaction/end", 55, {}));
  const combined = await runTurnStartStep(ctx, session, 6, 60);
  assertContext(combined, MEMORY_REMINDER_CONTEXT, PERSONAL_MEMORY_REMINDER_CONTEXT,
    MEMORY_IMPACT_REMINDER_CONTEXT, "User Profile 3", "Procedure Memory");

  ctx.emit("session/event", session, event("compaction/end", 61, { error: "failed" }));
  const afterFailure = await ctx.waterfall("agent/pre-step", preStep(session, 1, 3), enterDecision());
  assert.equal(afterFailure.messages.length, 1);
  assert.deepEqual(personalContextCalls.map(({ includeProfile, includeProcedure }) => [
    includeProfile,
    includeProcedure,
  ]), [[true, true], [true, false], [true, true]]);
  assert.equal(personalContextCalls.every(({ memoraxCodeHome }) => memoraxCodeHome === "/memorax-home"), true);
  assert.deepEqual(reminders.map((reminder) => reminder.triggers), [
    ["cadence"],
    ["post_compaction"],
    ["cadence", "post_compaction"],
  ]);
});

test("restores a pending post-compaction reminder from the native session log", async () => {
  const reminders = [];
  const priorReminder = {
    id: "prior-reminder",
    role: "user",
    content: [{
      type: "text",
      text: [MEMORY_REMINDER_CONTEXT, PERSONAL_MEMORY_REMINDER_CONTEXT, "Earlier User Profile"].join("\n\n"),
    }],
    source: {
      kind: "plugin",
      plugin: "memorax-code-dsh",
      form: "notice",
      summary: "MemoraX Code",
    },
  };
  const session = topLevelSession({
    events: [
      event("turn/start", 0, { turn: 1 }),
      event("user/message", 1, priorReminder),
      event("compaction/end", 2, { compactionId: "compact-1", turn: 1 }),
      event("session/end-seed", 3, {}),
    ],
  });
  const ctx = mockContext({
    flush: async () => true,
    readFrom: async () => undefined,
  });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient: reminderBackend(reminders),
    loadPersonalContext: async () => ({ profileContext: "Restored User Profile" }),
  }));

  const restored = await runTurnStartStep(ctx, session, 2, 4);
  assertContext(restored, PERSONAL_MEMORY_REMINDER_CONTEXT,
    MEMORY_IMPACT_REMINDER_CONTEXT, "Restored User Profile");
  assert.deepEqual(reminders.map((reminder) => reminder.triggers), [["post_compaction"]]);
});

test("restores reminder cadence from v4 history with migrated external-plugin attribution", async () => {
  const reminders = [];
  const session = snapshotSession({
    version: 4,
    events: [
      event("turn/start", 0, { turn: 1 }),
      event("user/message", 1, {
        id: "migrated-reminder",
        role: "user",
        content: [{ type: "text", text: [MEMORY_REMINDER_CONTEXT, PERSONAL_MEMORY_REMINDER_CONTEXT].join("\n\n") }],
        source: { kind: "plugin:memorax-code-dsh", form: "notice", summary: "MemoraX Code" },
      }),
      event("compaction/end", 2, { compactionId: "compact-1", turn: 1 }),
      event("session/end-seed", 3, {}),
    ],
  });
  const ctx = mockContext({ flush: async () => true, readFrom: async () => undefined });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient: reminderBackend(reminders),
    loadPersonalContext: async () => ({ profileContext: "Restored User Profile" }),
  }));
  const restored = await runTurnStartStep(ctx, session, 2, 4);
  assertContext(restored, PERSONAL_MEMORY_REMINDER_CONTEXT, MEMORY_IMPACT_REMINDER_CONTEXT, "Restored User Profile");
  assert.deepEqual(reminders.map((reminder) => reminder.triggers), [["post_compaction"]]);
});

test("commits and traces a reminder only after DSH accepts its user message", async () => {
  const reminders = [];
  let personalContextLoads = 0;
  const runtime = {
    acceptMessages: false,
    flush: async () => false,
    readFrom: async () => undefined,
  };
  const session = topLevelSession();
  const ctx = mockContext(runtime);
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient: reminderBackend(reminders),
    loadPersonalContext: async () => {
      personalContextLoads += 1;
      return { profileContext: "User Profile", procedureContext: "Procedure Memory" };
    },
  }));

  const cancelled = await runTurnStartStep(ctx, session, 1, 0);
  assert.match(cancelled.messages.at(-1).content[0].text, /MemoraX Code reminder:/);
  assert.deepEqual(reminders, []);
  ctx.emit("session/event", session, event("turn/end", 1, {
    turn: 1,
    reason: { kind: "aborted", reason: "cancelled" },
  }));

  runtime.acceptMessages = true;
  const retried = await runTurnStartStep(ctx, session, 2, 2);
  assertContext(retried, MEMORY_REMINDER_CONTEXT, PERSONAL_MEMORY_REMINDER_CONTEXT,
    MEMORY_IMPACT_REMINDER_CONTEXT, "User Profile", "Procedure Memory");
  assert.equal(personalContextLoads, 2);
  assert.deepEqual(reminders.map((reminder) => reminder.triggers), [["cadence"]]);
});

test("does not read global personal context when Backend Turn registration fails", async (t) => {
  for (const [name, recordTurnStart] of [
    ["request failure", async () => { throw new Error("Backend unavailable"); }],
    ["rejected response", async () => ({ ok: false })],
    ["malformed response", async () => undefined],
  ]) {
    await t.test(name, async () => {
      const scheduledRepos = [];
      const reminders = [];
      let personalContextLoads = 0;
      const session = topLevelSession();
      const ctx = mockContext({
        flush: async () => true,
        readFrom: async () => undefined,
      });
      registerMemoraxCodePlugin(ctx, pluginDependencies({
        backendClient: {
          recordTurnStart,
          async recordSkillReminder(command) { reminders.push(command); },
          async writebackTurn() {},
        },
        loadPersonalContext: async () => {
          personalContextLoads += 1;
          return {
            profileContext: "User Profile",
            procedureContext: "Procedure Memory",
          };
        },
        scheduleRepoMemoryBuild: (repo) => scheduledRepos.push(repo),
      }));

      const decision = await runTurnStartStep(ctx, session, 1, 0);
      assertContext(decision, MEMORY_REMINDER_CONTEXT);
      assert.equal(personalContextLoads, 0);
      assert.deepEqual(scheduledRepos, []);
      assert.deepEqual(reminders, []);
    });
  }
});

test("accepted unscoped Turns load global personal context without scheduling Repo Memory", async () => {
  const personalContextCalls = [];
  const scheduledRepos = [];
  let turnStarts = 0;
  const session = topLevelSession();
  const ctx = mockContext({
    flush: async () => true,
    readFrom: async () => undefined,
  });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient: {
      async recordTurnStart() {
        turnStarts += 1;
        return turnStarts === 1
          ? { ok: true }
          : { ok: true, repoMemoryWorktree: "/workspace/authorized-project" };
      },
      async writebackTurn() {},
    },
    loadPersonalContext: async (input) => {
      personalContextCalls.push(input);
      return { profileContext: "User Profile", procedureContext: "Procedure Memory" };
    },
    scheduleRepoMemoryBuild: (repo) => scheduledRepos.push(repo),
  }));

  const unscoped = await runTurnStartStep(ctx, session, 1, 0);
  assertContext(unscoped, MEMORY_REMINDER_CONTEXT, PERSONAL_MEMORY_REMINDER_CONTEXT,
    MEMORY_IMPACT_REMINDER_CONTEXT, "User Profile", "Procedure Memory");
  assert.deepEqual(personalContextCalls, [{
    memoraxCodeHome: "/memorax-home",
    includeProfile: true,
    includeProcedure: true,
  }]);
  assert.deepEqual(scheduledRepos, []);

  const authorized = await runTurnStartStep(ctx, session, 2, 10);
  assert.equal(authorized.messages.length, 1);
  assert.equal(personalContextCalls.length, 1);
  assert.deepEqual(scheduledRepos, ["/workspace/authorized-project"]);
});

test("keeps the generic reminder when local context fails and retries it on the next Turn", async () => {
  let personalContextAttempts = 0;
  let turnStarts = 0;
  const session = topLevelSession();
  const ctx = mockContext({
    flush: async () => true,
    readFrom: async () => undefined,
  });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient: {
      async recordTurnStart() {
        turnStarts += 1;
        return turnStarts === 1
          ? {
              ok: true,
              additionalContext: "Relevant shared memory",
              repoMemoryWorktree: "/workspace/project",
            }
          : { ok: true, repoMemoryWorktree: "/workspace/project" };
      },
      async writebackTurn() {},
    },
    loadPersonalContext: async () => {
      personalContextAttempts += 1;
      if (personalContextAttempts === 1) throw new Error("local read failed");
      return {
        profileContext: "User Profile",
        procedureContext: "Procedure Memory",
      };
    },
  }));

  const decision = await runTurnStartStep(ctx, session, 1, 0);
  assertContext(decision, MEMORY_REMINDER_CONTEXT);
  const sameTurn = await ctx.waterfall("agent/pre-step", preStep(session, 1, 2), enterDecision());
  assert.equal(sameTurn.messages.length, 1);
  assert.equal(personalContextAttempts, 1);

  const retry = await runTurnStartStep(ctx, session, 2, 10);
  assertContext(retry, MEMORY_IMPACT_REMINDER_CONTEXT, "User Profile", "Procedure Memory");
  assert.equal(personalContextAttempts, 2);
});

test("does not consume personal context when runtime authority is removed mid-step", async () => {
  const turnStartRequest = Promise.withResolvers();
  let enabled = true;
  let personalContextAttempts = 0;
  const session = topLevelSession();
  const ctx = mockContext({
    flush: async () => true,
    readFrom: async () => undefined,
  });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    assertEnabled: () => {
      if (!enabled) throw new Error("integration disabled");
    },
    backendClient: {
      async recordTurnStart() { return await turnStartRequest.promise; },
      async writebackTurn() {},
    },
    loadPersonalContext: async () => {
      personalContextAttempts += 1;
      return {
        profileContext: "User Profile",
        procedureContext: "Procedure Memory",
      };
    },
  }));

  ctx.emit("session/event", session, event("turn/start", 0, { turn: 1 }));
  const pending = ctx.waterfall("agent/pre-step", preStep(session, 1, 1), enterDecision());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(personalContextAttempts, 0);

  const followerController = new AbortController();
  const follower = ctx.waterfall("agent/pre-step", {
    ...preStep(session, 1, 1),
    signal: followerController.signal,
  }, enterDecision());
  await new Promise((resolve) => setImmediate(resolve));
  followerController.abort(new Error("duplicate step cancelled"));
  const cancelledFollower = await follower;
  assert.equal(cancelledFollower.messages.length, 1);

  enabled = false;
  turnStartRequest.resolve({ ok: true, repoMemoryWorktree: "/workspace/project" });
  const disabled = await pending;
  assert.equal(disabled.messages.length, 1);
  assert.equal(personalContextAttempts, 0);

  enabled = true;
  const retried = await ctx.waterfall("agent/pre-step", preStep(session, 1, 2), enterDecision());
  assertContext(retried, MEMORY_IMPACT_REMINDER_CONTEXT, "User Profile", "Procedure Memory");
  assert.equal(personalContextAttempts, 1);
});

test("starts at most one personal-context worker for a Turn and compaction generation", async () => {
  const personalContext = Promise.withResolvers();
  let personalContextAttempts = 0;
  const session = topLevelSession();
  const ctx = mockContext({
    flush: async () => true,
    readFrom: async () => undefined,
  });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    loadPersonalContext: async () => {
      personalContextAttempts += 1;
      return await personalContext.promise;
    },
  }));

  ctx.emit("session/event", session, event("turn/start", 0, { turn: 1 }));
  const first = ctx.waterfall("agent/pre-step", preStep(session, 1, 1), enterDecision());
  const duplicate = ctx.waterfall("agent/pre-step", preStep(session, 1, 1), enterDecision());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(personalContextAttempts, 1);

  personalContext.resolve({ profileContext: "User Profile" });
  const decisions = await Promise.all([first, duplicate]);
  assert.deepEqual(decisions.map((decision) => decision.messages.length).sort(), [1, 2]);
});

test("loads personal context through a bounded worker process", async () => {
  const profileContext = "偏".repeat(4_000);
  const procedureContext = "程".repeat(4_000);
  const invocation = {};
  const env = { MEMORAX_CODE_HOME: "/memorax-home" };
  const spawnImpl = (executable, args, options) => {
    Object.assign(invocation, { executable, args, options });
    const child = new EventEmitter();
    child.exitCode = null;
    child.killed = false;
    child.kill = () => { child.killed = true; };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    const chunks = [];
    child.stdin.on("data", (chunk) => chunks.push(chunk));
    child.stdin.once("finish", () => {
      invocation.input = Buffer.concat(chunks).toString("utf8");
      const workerOutput = Buffer.from(`${JSON.stringify({ profileContext, procedureContext })}\n`);
      const splitAt = workerOutput.indexOf(Buffer.from("偏")) + 1;
      child.stdout.write(workerOutput.subarray(0, splitAt));
      child.stdout.end(workerOutput.subarray(splitAt));
      queueMicrotask(() => child.emit("close", 0, null));
    });
    return child;
  };

  const result = await loadDshPersonalContext({
    memoraxCodeHome: "/memorax-home",
    includeProfile: true,
    includeProcedure: true,
  }, {
    env,
    nodePath: "/node",
    spawnImpl,
    timeoutMs: 1_000,
    workerPath: "/worker.mjs",
  });

  assert.deepEqual(result, { profileContext, procedureContext });
  assert.deepEqual(invocation, {
    executable: "/node",
    args: ["/worker.mjs"],
    options: {
      env,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    },
    input: `${JSON.stringify({
      memoraxCodeHome: "/memorax-home",
      includeProfile: true,
      includeProcedure: true,
    })}\n`,
  });
});

test("fails closed when durable readFrom returns a gapped Turn", async () => {
  const deferred = [];
  let writebacks = 0;
  const session = topLevelSession();
  const ctx = mockContext({
    flush: async () => true,
    readFrom: async () => ({
      meta: session.header,
      events: [
        event("turn/start", 0, { turn: 1 }),
        event("user/message", 2, {
          id: "user-1",
          role: "user",
          content: [{ type: "text", text: "gap" }],
          source: { kind: "user" },
        }),
        event("turn/end", 3, { turn: 1, reason: { kind: "completed" } }),
      ],
    }),
  });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient: {
      async recordTurnStart() { return { ok: true }; },
      async writebackTurn() { writebacks += 1; },
    },
    createUserMessage: createDshUserMessage,
    defer: (callback) => deferred.push(callback),
  }));

  ctx.emit("session/event", session, event("turn/start", 0, { turn: 1 }));
  ctx.emit("session/event", session, event("turn/end", 3, {
    turn: 1,
    reason: { kind: "completed" },
  }));
  await deferred.shift()();
  assert.equal(writebacks, 0);
});

test("serializes same-session writeback and continues after one failure", async () => {
  const deferred = [];
  const order = [];
  const firstWrite = Promise.withResolvers();
  const session = topLevelSession();
  const intervals = new Map([
    [0, [
      event("turn/start", 0, { turn: 1 }),
      event("turn/end", 1, { turn: 1, reason: { kind: "completed" } }),
    ]],
    [2, [
      event("turn/start", 2, { turn: 2 }),
      event("turn/end", 3, { turn: 2, reason: { kind: "completed" } }),
    ]],
  ]);
  const ctx = mockContext({
    flush: async () => {
      order.push("flush");
      return true;
    },
    readFrom: async (_id, startSeq) => {
      order.push(`read:${startSeq}`);
      return { meta: session.header, events: intervals.get(startSeq) };
    },
  });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient: {
      async recordTurnStart() { return { ok: true }; },
      async writebackTurn(command) {
        order.push(`write:${command.turn}`);
        if (command.turn === 1) {
          await firstWrite.promise;
          throw new Error("first write failed");
        }
      },
    },
    createUserMessage: createDshUserMessage,
    defer: (callback) => deferred.push(callback),
  }));

  ctx.emit("session/event", session, intervals.get(0)[0]);
  ctx.emit("session/event", session, intervals.get(0)[1]);
  ctx.emit("session/event", session, intervals.get(2)[0]);
  ctx.emit("session/event", session, intervals.get(2)[1]);
  assert.equal(deferred.length, 2);
  const first = deferred[0]();
  const second = deferred[1]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["flush", "read:0", "write:1"]);

  firstWrite.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(order, [
    "flush", "read:0", "write:1",
    "flush", "read:2", "write:2",
  ]);
});

test("drains an accepted Turn writeback during Cordis disposal", async () => {
  const deferred = [];
  const write = Promise.withResolvers();
  const session = topLevelSession();
  const events = [
    event("turn/start", 0, { turn: 1 }),
    event("turn/end", 1, { turn: 1, reason: { kind: "completed" } }),
  ];
  const ctx = mockContext({
    flush: async () => true,
    readFrom: async () => ({ meta: session.header, events }),
  });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient: {
      async recordTurnStart() { return { ok: true }; },
      async writebackTurn() { await write.promise; },
    },
    createUserMessage: createDshUserMessage,
    defer: (callback) => deferred.push(callback),
    drainTimeoutMs: 1_000,
  }));

  ctx.emit("session/event", session, events[0]);
  ctx.emit("session/event", session, events[1]);
  const disposing = ctx.dispose();
  let disposed = false;
  void disposing.then(() => { disposed = true; });
  const scheduled = deferred.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(disposed, false);

  write.resolve();
  await Promise.all([scheduled, disposing]);
  assert.equal(disposed, true);
});

test("aborts in-flight Turn registration during Cordis disposal", async () => {
  const started = Promise.withResolvers();
  const ctx = mockContext({
    flush: async () => true,
    readFrom: async () => undefined,
  });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient: {
      async recordTurnStart(_command, { signal }) {
        started.resolve(signal);
        await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
      async writebackTurn() {},
    },
    createUserMessage: createDshUserMessage,
  }));

  const session = topLevelSession();
  ctx.emit("session/event", session, event("turn/start", 0, { turn: 1 }));
  const recordingStart = ctx.waterfall("agent/pre-step", {
    agent: { id: session.id, session },
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({
    kind: "enter",
    messages: [{
      id: "user-1",
      role: "user",
      content: [{ type: "text", text: "recall" }],
      source: { kind: "user" },
    }],
  }));

  const turnStartSignal = await started.promise;
  await ctx.dispose();
  assert.equal(turnStartSignal.aborted, true);
  assert.equal((await recordingStart).messages.length, 1);
});

test("format 4 directory changes stop automatic memory across prior Turns, idle changes, and resume", async () => {
  for (const mode of ["prior-turn", "idle", "resume"]) {
    const change = event("working-directory/change", 1, { cwd: "/workspace/other" });
    const history = mode === "idle" ? [] : [
      event("turn/start", 0, { turn: 1 }),
      change,
      event("turn/end", 2, { turn: 1, reason: { kind: "interrupted" } }),
      event("session/end-seed", 3, {}),
    ];
    const session = snapshotSession({ version: 4, events: history });
    const calls = [];
    const ctx = mockContext({
      flush: async () => { calls.push("flush"); return true; },
      readFrom: async () => { calls.push("read"); },
    });
    registerMemoraxCodePlugin(ctx, pluginDependencies({
      backendClient: {
        async recordTurnStart() { calls.push("turn-start"); return { ok: true }; },
        async writebackTurn() { calls.push("writeback"); },
      },
      loadPersonalContext: async () => { calls.push("context"); return { profileContext: "Private profile" }; },
    }));
    if (mode === "idle") {
      assert.equal(isMemoryEligibleSession(session), true);
      ctx.emit("session/event", session, { ...change, seq: 0 });
    }
    if (mode === "resume") {
      session.firstLiveSeq = 3;
      ctx.emit("agent/created", { agent: { session }, source: "resume" });
    }
    const seq = mutableSessionEvents(session).length;
    ctx.emit("session/event", session, event("turn/start", seq, { turn: 2 }));
    const nativeDecision = await enterDecision()();
    assert.equal(await ctx.waterfall("agent/pre-step", preStep(session, 2, 1), async () => nativeDecision), nativeDecision);
    ctx.emit("session/event", session, event("turn/end", seq + 1, { turn: 2, reason: { kind: "completed" } }));
    await ctx.dispose();
    assert.equal(isMemoryEligibleSession(session), false, mode);
    assert.equal(session.header.cwd, "/workspace/project", "the original scope must not rebind");
    assert.deepEqual(calls, [], mode);
    mutableSessionEvents(session).length = 0;
    assert.equal(isMemoryEligibleSession(session), false, "a detected directory change remains ineligible");
  }
  assert.equal(isMemoryEligibleSession(snapshotSession({ version: 4, id: "new-session" })), true);
  for (const version of [0, 3]) {
    const change = event("working-directory/change", 0, { cwd: "/workspace/other" });
    const session = version === 0 ? topLevelSession({ events: [change] }) : snapshotSession({ version, events: [change] });
    assert.equal(isMemoryEligibleSession(session), true, `legacy format ${version} eligibility is unchanged`);
  }
});

test("format 4 directory changes stop registration waiting for resume reconciliation", async () => {
  const reading = Promise.withResolvers();
  const persisted = Promise.withResolvers();
  const history = [
    event("turn/start", 0, { turn: 1 }),
    event("turn/end", 1, { turn: 1, reason: { kind: "interrupted" } }),
    event("session/end-seed", 2, {}),
  ];
  const session = snapshotSession({ version: 4, events: history });
  session.firstLiveSeq = 2;
  const calls = [];
  const ctx = mockContext({
    flush: async () => true,
    readFrom: async () => { reading.resolve(); return persisted.promise; },
  });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient: {
      async recordTurnStart() { calls.push("turn-start"); return { ok: true }; },
      async writebackTurn() { calls.push("writeback"); },
    },
    loadPersonalContext: async () => { calls.push("context"); return {}; },
  }));
  ctx.emit("agent/created", { agent: { session }, source: "resume" });
  await reading.promise;
  const deciding = runTurnStartStep(ctx, session, 2, 3);
  await Promise.resolve();
  ctx.emit("session/event", session, event("working-directory/change", 4, { cwd: "/workspace/other" }));
  persisted.resolve({ meta: session.header, events: history.slice(0, 2) });
  assert.equal((await deciding).messages.length, 1);
  await ctx.dispose();
  assert.deepEqual(calls, []);
});

test("format 4 directory changes stop context work after pending Turn registration", async () => {
  const started = Promise.withResolvers();
  const registration = Promise.withResolvers();
  const session = snapshotSession({ version: 4 });
  const calls = [];
  const ctx = mockContext({ flush: async () => true, readFrom: async () => undefined });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient: {
      async recordTurnStart() { started.resolve(); return registration.promise; },
      async writebackTurn() { calls.push("writeback"); },
      async evaluateSearchGuidance() { calls.push("guidance"); return { ok: true, decision: "search" }; },
    },
    scheduleRepoMemoryBuild: () => { calls.push("repo-memory"); },
    searchGuidanceContext: "Search Memory guidance",
    loadPersonalContext: async () => { calls.push("context"); return {}; },
  }));
  const deciding = runTurnStartStep(ctx, session, 1, 0);
  await started.promise;
  ctx.emit("session/event", session, event("working-directory/change", 1, { cwd: "/workspace/other" }));
  registration.resolve({ ok: true, repoMemoryWorktree: "/workspace/project" });
  assert.equal((await deciding).messages.length, 1);
  await ctx.dispose();
  assert.deepEqual(calls, []);
});

test("format 4 directory changes discard context loaded before the scope changed", async () => {
  const started = Promise.withResolvers();
  const context = Promise.withResolvers();
  const session = snapshotSession({ version: 4 });
  const calls = [];
  const warnings = [];
  const ctx = mockContext({ flush: async () => true, readFrom: async () => undefined });
  ctx.logger.warn = (message) => warnings.push(message);
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    debug: true,
    backendClient: {
      async recordTurnStart() { calls.push("turn-start"); return { ok: true }; },
      async writebackTurn() { calls.push("writeback"); },
    },
    loadPersonalContext: async () => { started.resolve(); return context.promise; },
  }));
  const deciding = runTurnStartStep(ctx, session, 1, 0);
  await started.promise;
  ctx.emit("session/event", session, event("working-directory/change", 1, { cwd: "/workspace/other" }));
  context.resolve({ profileContext: "Private profile" });
  const decision = await deciding;
  assert.equal(decision.messages.length, 1);
  assert.equal(decision.messages[0].source.kind, "user");
  ctx.emit("session/event", session, event("turn/end", 2, { turn: 1, reason: { kind: "completed" } }));
  assert.equal((await runTurnStartStep(ctx, session, 2, 3)).messages.length, 1);
  ctx.emit("agent/created", { agent: { session }, source: "resume" });
  await ctx.dispose();
  assert.deepEqual(calls, ["turn-start"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /session_working_directory_changed/);
  assert.match(warnings[0], /local pending Turn and context state discarded/);
  assert.match(warnings[0], /Backend Turn metadata retained without writeback/);
});

test("format 4 directory changes discard a pending persisted interval before writeback", async () => {
  const reading = Promise.withResolvers();
  const persisted = Promise.withResolvers();
  const session = snapshotSession({ version: 4 });
  const writes = [];
  const ctx = mockContext({
    flush: async () => true,
    readFrom: async () => { reading.resolve(); return persisted.promise; },
  });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient: {
      async recordTurnStart() { return { ok: true }; },
      async writebackTurn(command) { writes.push(command); },
    },
  }));
  ctx.emit("session/event", session, event("turn/start", 0, { turn: 1 }));
  ctx.emit("session/event", session, event("turn/end", 1, { turn: 1, reason: { kind: "completed" } }));
  await reading.promise;
  ctx.emit("session/event", session, event("working-directory/change", 2, { cwd: "/workspace/other" }));
  persisted.resolve({ meta: session.header, events: session.snapshotEvents().slice(0, 2) });
  await ctx.dispose();
  assert.deepEqual(writes, []);
});

function pluginDependencies(overrides = {}) {
  return {
    assertEnabled: () => undefined,
    backendClient: {
      async recordTurnStart() {
        return { ok: true, repoMemoryWorktree: "/workspace/project" };
      },
      async writebackTurn() { return { ok: true, scheduled: true }; },
    },
    createUserMessage: (input) => ({
      id: "memorax-context",
      role: "user",
      ...structuredClone(input),
    }),
    intervalTurns: 5,
    isReminderDue: isMemorySkillReminderDue,
    loadPersonalContext: async () => ({}),
    memoraxCodeHome: "/memorax-home",
    memoryImpactContext: MEMORY_IMPACT_REMINDER_CONTEXT,
    memoryReminderContext: MEMORY_REMINDER_CONTEXT,
    personalMemoryReminderContext: PERSONAL_MEMORY_REMINDER_CONTEXT,
    ...overrides,
  };
}

function reminderBackend(reminders, repoMemoryWorktree = "/workspace/project") {
  return {
    async recordTurnStart() { return { ok: true, repoMemoryWorktree }; },
    async recordSkillReminder(command) { reminders.push(command); },
    async writebackTurn() {},
  };
}

async function runTurnStartStep(ctx, session, turn, seq) {
  ctx.emit("session/event", session, event("turn/start", seq, { turn }));
  return await ctx.waterfall("agent/pre-step", preStep(session, turn, 1), enterDecision());
}

function preStep(session, turn, step) {
  return {
    agent: { id: session.id, session },
    turn,
    step,
    signal: new AbortController().signal,
  };
}

function enterDecision(text = "How should the adapter work?") {
  return async () => ({
    kind: "enter",
    messages: [{
      id: "user",
      role: "user",
      content: [{ type: "text", text }],
      source: { kind: "user" },
    }],
  });
}

function assertContext(decision, ...parts) {
  assert.equal(decision.messages.at(-1).content[0].text, parts.join("\n\n"));
}

function topLevelSession(overrides = {}) {
  const { events = [], ...headerOverrides } = overrides;
  const id = headerOverrides.id ?? "session-1";
  return {
    id,
    events,
    header: {
      version: 0,
      id,
      createdAt: 1,
      cwd: "/workspace/project",
      ...headerOverrides,
    },
  };
}

function snapshotSession({ version, events = [], ...headerOverrides }) {
  const session = {
    id: headerOverrides.id ?? "session-1",
    header: {
      version,
      id: headerOverrides.id ?? "session-1",
      createdAt: 1,
      cwd: "/workspace/project",
      isSeeded: false,
      delegationDepth: 0,
      ...headerOverrides,
    },
    inheritedEventCount: 0,
    firstLiveSeq: events.length,
    snapshotEvents() { return Object.freeze([...snapshotSessionEvents.get(session)]); },
  };
  snapshotSessionEvents.set(session, [...events]);
  return session;
}

function mutableSessionEvents(session) {
  return Array.isArray(session?.events) ? session.events : snapshotSessionEvents.get(session);
}

function event(type, seq, data) {
  return { type, seq, time: seq + 1, data };
}

function mockContext(runtime) {
  const handlers = new Map();
  const disposers = [];
  const context = {
    logger: { warn() {} },
    sessions: { flush: runtime.flush },
    sessionPersistence: { readFrom: runtime.readFrom },
    on(name, callback) {
      const registered = handlers.get(name) ?? [];
      registered.push(callback);
      handlers.set(name, registered);
      return () => {};
    },
    effect(start) {
      const dispose = start();
      if (typeof dispose === "function") disposers.push(dispose);
    },
    emit(name, ...args) {
      if (name === "session/event") {
        const [session, sessionEvent] = args;
        const events = mutableSessionEvents(session);
        if (events && !events.includes(sessionEvent)) {
          events.push(sessionEvent);
        }
      }
      for (const callback of handlers.get(name) ?? []) callback(...args);
    },
    async waterfall(name, payload, next) {
      const [callback] = handlers.get(name) ?? [];
      assert.ok(callback, `missing ${name} listener`);
      const decision = await callback(payload, next);
      if (runtime.acceptMessages !== false && decision?.kind === "enter") {
        for (const message of decision.messages ?? []) {
          const legacyContext = message?.source?.kind === "plugin" && message.source.plugin === "memorax-code-dsh";
          if (!legacyContext && message?.source?.kind !== "plugin:memorax-code-dsh") continue;
          const session = payload.agent?.session;
          const seq = mutableSessionEvents(session)?.length ?? 0;
          context.emit("session/event", session, event("user/message", seq, message));
        }
      }
      return decision;
    },
    async dispose() {
      for (const dispose of disposers.reverse()) await dispose();
    },
  };
  return context;
}

test("Jev judges every new DSH Turn without changing personal-memory cadence", async () => {
  const calls = [];
  const turnStarts = [];
  const reminders = [];
  const personalContextCalls = [];
  const backend = reminderBackend(reminders);
  backend.recordTurnStart = async (command) => {
    turnStarts.push(command);
    return { ok: true, repoMemoryWorktree: "/workspace/project" };
  };
  backend.evaluateSearchGuidance = async (command, request) => {
    assert.ok(request.signal instanceof AbortSignal);
    calls.push(command);
    if (command.turn === 4) throw new Error("Guidance unavailable");
    if (command.turn === 6) return { ok: false, reason: "timeout" };
    return { ok: true, decision: command.turn === 2 ? "search" : "skip" };
  };
  const ctx = mockContext({ flush: async () => true, readFrom: async () => undefined });
  registerMemoraxCodePlugin(ctx, pluginDependencies({
    backendClient: backend, searchGuidanceContext: memorySearchGuidanceContext("/memorax-code"),
    loadPersonalContext: async (input) => {
      personalContextCalls.push(input);
      return {
        ...(input.includeProfile ? { profileContext: "Profile" } : {}),
        ...(input.includeProcedure ? { procedureContext: "Procedure" } : {}),
      };
    },
  }));
  const session = topLevelSession();
  const first = await runTurnStartStep(ctx, session, 1, session.events.length);
  assertContext(first, PERSONAL_MEMORY_REMINDER_CONTEXT, MEMORY_IMPACT_REMINDER_CONTEXT, "Profile", "Procedure");
  const second = await runTurnStartStep(ctx, session, 2, session.events.length);
  assertContext(second, memorySearchGuidanceContext("/memorax-code"), MEMORY_IMPACT_REMINDER_CONTEXT);
  const searchContext = second.messages.at(-1).content[0].text;
  assert.match(searchContext, /Jev selected Coding Memory search/);
  assert.match(searchContext, /\/memorax-code/);
  assert.match(searchContext, /references\/memorax-search\.md/);
  assert.doesNotMatch(searchContext, /search --query|without rereading|\$memorax-code/);
  for (const step of [1, 2]) {
    const duplicate = await ctx.waterfall("agent/pre-step", preStep(session, 2, step), enterDecision());
    assert.equal(duplicate.messages.length, 1);
  }
  assert.equal(calls.length, 2, "duplicate prompts and internal steps must not reevaluate Jev");
  for (let turn = 3; turn <= 6; turn += 1) {
    const result = await runTurnStartStep(ctx, session, turn, session.events.length);
    if (turn < 6) assert.equal(result.messages.length, 1, "skip and failure must not inject an off-cadence router");
    else assertContext(result, MEMORY_REMINDER_CONTEXT, MEMORY_IMPACT_REMINDER_CONTEXT, "Procedure");
    if (turn === 3) {
      ctx.emit("session/event", session, event("compaction/end", session.events.length, {}));
      const restored = await ctx.waterfall("agent/pre-step", preStep(session, turn, 2), enterDecision());
      assertContext(restored, PERSONAL_MEMORY_REMINDER_CONTEXT, MEMORY_IMPACT_REMINDER_CONTEXT, "Profile");
      assert.equal(calls.length, 3, "internal compaction recovery must not reevaluate Jev");
    }
  }
  assert.deepEqual(calls, turnStarts, "guidance reuses each registered Turn command exactly once");
  assert.deepEqual(calls.map(({ turn }) => turn), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(personalContextCalls.map(({ includeProfile, includeProcedure }) => [includeProfile, includeProcedure]), [
    [true, true], [true, false], [false, true],
  ]);
  assert.deepEqual(reminders.map(({ triggers }) => triggers), [
    ["cadence", "search_guidance"], ["search_guidance"], ["post_compaction"], ["cadence"],
  ]);
  await ctx.dispose();
});

test("DSH retains only accepted reminder cadence across recreation while Jev judges every Turn", async () => {
  const calls = [];
  const acceptedCadence = new Map();
  const reminderCadence = {
    read: (id) => acceptedCadence.get(id),
    commit: (id, value) => acceptedCadence.set(id, value),
  };
  const backend = reminderBackend([]);
  backend.evaluateSearchGuidance = async (command) => {
    calls.push(command);
    return { ok: true, decision: "skip" };
  };
  const dependencies = pluginDependencies({
    backendClient: backend, reminderCadence, searchGuidanceContext: memorySearchGuidanceContext("/memorax-code"),
    loadPersonalContext: async ({ includeProfile, includeProcedure }) => ({
      ...(includeProfile ? { profileContext: "Profile" } : {}),
      ...(includeProcedure ? { procedureContext: "Procedure" } : {}),
    }),
  });
  const runtime = { acceptMessages: false, flush: async () => true, readFrom: async () => undefined };
  let ctx = mockContext(runtime);
  registerMemoraxCodePlugin(ctx, dependencies);
  const session = topLevelSession();
  await runTurnStartStep(ctx, session, 1, 0);
  assert.equal(acceptedCadence.get(session.id), undefined, "unaccepted context must not advance reminder cadence");
  ctx.emit("session/event", session, event("turn/end", session.events.length, { turn: 1, reason: { kind: "aborted" } }));
  runtime.acceptMessages = true;
  const acceptedStartSeq = session.events.length;
  await runTurnStartStep(ctx, session, 2, acceptedStartSeq);
  assert.deepEqual(acceptedCadence.get(session.id), { startSeq: acceptedStartSeq, turn: 2 });
  await ctx.dispose();
  ctx = mockContext(runtime);
  registerMemoraxCodePlugin(ctx, dependencies);
  for (let turn = 3; turn <= 7; turn += 1) {
    const startSeq = session.events.length;
    const result = await runTurnStartStep(ctx, session, turn, startSeq);
    if (turn === 3) assertContext(result, MEMORY_IMPACT_REMINDER_CONTEXT, "Profile", "Procedure");
    else if (turn < 7) assert.equal(result.messages.length, 1);
    else assertContext(result, PERSONAL_MEMORY_REMINDER_CONTEXT, MEMORY_IMPACT_REMINDER_CONTEXT, "Procedure");
    assert.deepEqual(acceptedCadence.get(session.id), turn < 7
      ? { startSeq: acceptedStartSeq, turn: 2 } : { startSeq, turn: 7 });
  }
  assert.deepEqual(calls.map(({ turn }) => turn), [1, 2, 3, 4, 5, 6, 7]);
  await ctx.dispose();
});
