import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHarnessMemoryRuntime } from "../../dist/memory/harness-runtime.js";
import { createRepositoryMemorySessionRuntime } from "../../dist/memory/repository-session.js";
import { createMemoryTurnCoordinator } from "../../dist/memory/turn-coordinator.js";
import { createPendingQuotaNoticeRuntime } from "../../dist/memory/quota-notice.js";
import { claudeTracePaths } from "../../dist/trace/config.js";
import { traceContextFromClaudeHookBody } from "../../dist/trace/context.js";

test("standalone harness uses one home for scope, trace, automatic Add and quota notices", async (t) => {
  for (const [name, homeOptions, changeEnv, userId = "home-user"] of [
    ["explicit home only", (home) => ({ memoraxCodeHome: home })],
    ["environment home only", (home) => ({ env: { MEMORAX_CODE_HOME: home } })],
    ["explicit home overrides environment", (home, other) => ({ memoraxCodeHome: home, env: { MEMORAX_CODE_HOME: other } })],
    ["blank explicit home uses environment", (home) => ({ memoraxCodeHome: " \t ", env: { MEMORAX_CODE_HOME: home } })],
    ["explicit home stays pinned when the matching environment home changes",
      (home) => ({ memoraxCodeHome: home, env: { MEMORAX_CODE_HOME: home } }),
      (env, other) => { env.MEMORAX_CODE_HOME = other; }],
    ["updated base user is visible with a conflicting environment home",
      (home, other) => ({ memoraxCodeHome: home, env: { MEMORAX_CODE_HOME: other } }),
      (env) => { env.MEMORAX_CODE_MEMORAX_USER_ID = "updated-user"; }, "updated-user"],
  ]) await t.test(name, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "memorax-harness-home-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const home = join(root, "home"), other = join(root, "other"), cwd = join(root, "workspace");
    await Promise.all([mkdir(home), mkdir(other), mkdir(cwd)]);
    t.mock.property(process, "env", { MEMORAX_CODE_HOME: other });
    await writeFile(join(home, "config.toml"), [
      "[memorax]", 'endpoint = "http://home.test"', 'api_key = "test-key"', 'user_id = "home-user"',
      "[memory.writeback]", "enabled = true", "buffer_enabled = false",
      "[trace.claude]", "enabled = true",
    ].join("\n"));
    const requests = [];
    let finishAdd;
    const addFinished = new Promise((resolve) => { finishAdd = resolve; });
    const options = homeOptions(home, other);
    const runtime = createHarnessMemoryRuntime(definition("claude-code"), {
      ...options,
      fetchImpl: async (url, init) => {
        requests.push({ url: String(url), userId: JSON.parse(init.body).user_id });
        return Response.json({ success: true, data: { task_id: "add", status: "queued", balances: [{
          product_code: "memory_api", feature_code: "memory_write", spec_key: "calls",
          quota_unit: "times", remaining: 1, quota_limit: 10_000,
        }] } });
      },
      diagnosticLogger(event, fields) {
        if (event === "memory.automatic_writeback" && fields.accepted !== undefined) finishAdd(fields.accepted);
      },
    });
    t.after(() => runtime.close());
    changeEnv?.(options.env, other);
    const sessionId = "home-session", clientTurnId = "first";
    const traceContext = traceContextFromClaudeHookBody({ session_id: sessionId, prompt_id: clientTurnId, cwd });
    const turn = { sessionId, clientTurnId, cwd, prompt: "Check the configured home.", createdAt: Date.now(), traceContext };
    const scope = await runtime.resolveRepositoryMemory(turn);
    assert.equal(scope.ok, true);
    assert.equal(scope.memory.scope.baseUserId, userId);
    assert.deepEqual(await runtime.recordTurnStart(turn), { ok: true });
    const trace = claudeTracePaths(home);
    assert.equal(JSON.parse(await readFile(trace.eventsJsonl(sessionId), "utf8")).type, "turn_start");
    const metadata = runtime.turnCoordinator.getTurn({ client: "claude-code", sessionId, clientTurnId });
    assert.deepEqual(await runtime.completeTurn({
      ...turn, metadata, userText: turn.prompt, assistantText: "The configured home is consistent.",
      resolveRepositoryMemory: () => runtime.resolveRepositoryMemory(turn),
    }), { scheduled: true, metadataDisposition: "consumed" });
    assert.equal(await addFinished, true);
    assert.deepEqual(requests, [{ url: "http://home.test/v1/memories/add", userId: `${userId}@workspace` }]);
    const next = await runtime.recordTurnStart({ ...turn, clientTurnId: "second", traceContext: undefined });
    assert.ok(next.userNotice);
    const notice = JSON.parse(await readFile(join(home, "runtime", "memory", "quota-notices.json"), "utf8"));
    assert.equal(notice.last_notified_write_level, 10);
    assert.deepEqual(await readdir(other), []);
  });
});

test("turn start never searches with the legacy flag and still delivers pending Add notices", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-harness-turn-start-"));
  const requests = [];
  const claims = [];
  const pendingQuotaNotice = createPendingQuotaNoticeRuntime({
    claimQuotaNotice: async (_config, quota) => {
      claims.push(quota.featureCode);
      return "Pending Add quota notice.";
    },
  });
  const runtime = createHarnessMemoryRuntime(definition("claude-code"), {
    memoraxCodeHome: root,
    env: {
      MEMORAX_CODE_MEMORAX_ENDPOINT: "http://memorax.test",
      MEMORAX_CODE_MEMORAX_API_KEY: "test-key",
      MEMORAX_CODE_MEMORAX_USER_ID: "test-user",
      MEMORAX_CODE_MEMORY_RETRIEVAL_ENABLED: "true",
      MEMORAX_CODE_CLAUDE_TRACE_ENABLED: "false",
    },
    pendingQuotaNotice,
    fetchImpl: async (url) => { requests.push(url); throw new Error("turn start must not search"); },
  });
  const turn = { sessionId: "session", clientTurnId: "turn", cwd: root, createdAt: Date.now(), prompt: "Recall the parser boundary." };
  try {
    const repositoryMemory = await runtime.resolveRepositoryMemory(turn);
    assert.equal(repositoryMemory.ok, true);
    pendingQuotaNotice.queue(repositoryMemory.memory.config, { featureCode: "memory_write", remaining: 10, limit: 100 });
    assert.deepEqual(await runtime.recordTurnStart({ ...turn, clientTurnId: undefined }), { ok: true });
    assert.equal(runtime.size(), 0);
    assert.deepEqual(claims, []);
    assert.deepEqual(requests, []);

    assert.deepEqual(await runtime.recordTurnStart(turn), { ok: true, userNotice: "Pending Add quota notice." });
    assert.equal(runtime.size(), 1);
    assert.deepEqual(await runtime.recordTurnStart(turn), { ok: true });
    assert.deepEqual(claims, ["memory_write"]);
    assert.deepEqual(requests, []);
  } finally {
    runtime.close();
    pendingQuotaNotice.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("harness runtime rejects conflicting trace identity before recording or dispatching", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-harness-identity-"));
  const writebacks = [];
  const runtime = createHarnessMemoryRuntime(definition("claude-code"), {
    memoraxCodeHome: root,
    env: {},
    automaticWriteback: (input) => { writebacks.push(input); return { accepted: true }; },
  });
  const foreignContext = {
    schemaVersion: "1",
    client: "codebuddy",
    sessionId: "session",
    turnId: "turn",
    contextOrigin: "codebuddy-hook-body",
    capturedAt: new Date().toISOString(),
  };
  const turn = { sessionId: "session", clientTurnId: "turn", createdAt: Date.now(), prompt: "Read the exact turn." };
  try {
    await assert.rejects(runtime.recordTurnStart({ ...turn, traceContext: foreignContext }), /trace identity mismatch/);
    await assert.rejects(runtime.completeTurn({
      ...turn,
      userText: "Read the exact turn.",
      assistantText: "The native turn is complete.",
      traceContext: foreignContext,
      resolveRepositoryMemory: () => { throw new Error("must reject before scope resolution"); },
    }), /trace identity mismatch/);
    assert.equal(runtime.size(), 0);
    assert.deepEqual(writebacks, []);
    assert.deepEqual(await readdir(root), []);
  } finally {
    runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("harness runtimes isolate identical turns and preserve injected resources when one closes", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-harness-shared-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const writebacks = [];
  const coordinator = createMemoryTurnCoordinator({
    automaticWriteback: (input) => { writebacks.push(input); return { accepted: true }; },
  });
  const repository = createRepositoryMemorySessionRuntime();
  const closed = [];
  const options = {
    memoraxCodeHome: join(root, "home"),
    env: {
      MEMORAX_CODE_MEMORAX_ENDPOINT: "http://memorax.test",
      MEMORAX_CODE_MEMORAX_API_KEY: "test-key",
      MEMORAX_CODE_MEMORAX_USER_ID: "test-user",
    },
    turnCoordinator: { ...coordinator, close: () => closed.push("coordinator") },
    repositoryMemorySession: { ...repository, close: () => closed.push("repository") },
    pendingQuotaNotice: { claim: async () => undefined, queue() {}, close: () => closed.push("quota") },
    fetchImpl: async () => { throw new Error("turn start must not search"); },
  };
  const claude = createHarnessMemoryRuntime(definition("claude-code"), options);
  const codebuddy = createHarnessMemoryRuntime(definition("codebuddy"), options);
  // Normalized input can come from SDK or Hook evidence without a transcript
  // path. Client-specific materializers supply the native evidence.
  const turn = { sessionId: "same-session", clientTurnId: "same-turn", cwd: workspace, createdAt: Date.now(), prompt: "Original prompt." };
  try {
    await claude.recordTurnStart(turn);
    await codebuddy.recordTurnStart(turn);
    assert.equal(claude.size(), 1);
    assert.equal(codebuddy.size(), 1);
    claude.close();
    assert.deepEqual(closed, []);
    const metadata = coordinator.getTurn({ client: "codebuddy", sessionId: turn.sessionId, clientTurnId: turn.clientTurnId });
    const result = await codebuddy.completeTurn({
      ...turn,
      metadata,
      userText: "Verified native prompt.",
      assistantText: "Verified native reply.",
      resolveRepositoryMemory: () => codebuddy.resolveRepositoryMemory(turn),
    });
    assert.deepEqual(result, { scheduled: true, metadataDisposition: "consumed" });
    assert.equal(claude.size(), 1);
    assert.equal(codebuddy.size(), 0);
    assert.equal(writebacks[0].client, "codebuddy");
    assert.equal(writebacks[0].userText, "Verified native prompt.");
    assert.equal(writebacks[0].assistantText, "Verified native reply.");
    assert.equal(writebacks[0].memoryObservabilitySource, "codebuddy_hook_writeback");
    assert.equal(writebacks[0].env.MEMORAX_CODE_HOME, options.memoraxCodeHome);
  } finally {
    claude.close();
    codebuddy.close();
    coordinator.close();
    repository.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("harness completion only attaches matching coding data when capture is enabled", async () => {
  const codingTurn = { client: "codex", sessionId: "session", turnId: "turn" };
  const scope = {
    schemaVersion: "workspace-memory-scope.v1",
    baseUserId: "user-1",
    effectiveUserId: "user-1@repo",
    repositoryKey: "key:repo",
    repositorySlug: "repo",
    repositoryName: "repo",
    identitySource: "workspace-directory",
    scopeKind: "local-directory",
    boundWorkspaceRoot: "/workspace/repo",
  };
  for (const captureCodingTurns of [false, true]) {
    const writebacks = [];
    const materialized = [];
    const runtime = createHarnessMemoryRuntime(definition("codex"), {
      captureCodingTurns,
      env: {},
      searchGuidance: { completeTurn: (turn) => materialized.push(turn) },
      automaticWriteback(input) {
        writebacks.push(input);
        return { accepted: true };
      },
    });
    try {
      assert.deepEqual(await runtime.completeTurn({
        sessionId: "session", clientTurnId: "turn",
        userText: "Keep the matching QA.", assistantText: "Capture remains optional.",
        searchAssistantText: "Final answer for search guidance.",
        codingTurn,
        resolveRepositoryMemory: async () => ({ ok: true, memory: { config: {}, scope } }),
      }), { scheduled: true, metadataDisposition: "absent" });
      assert.equal(writebacks.length, 1);
      assert.strictEqual(writebacks[0].codingTurn, captureCodingTurns ? codingTurn : undefined);
      assert.equal(writebacks[0].assistantText, "Capture remains optional.");
      assert.deepEqual(materialized, [{
        key: { client: "codex", sessionId: "session", clientTurnId: "turn" },
        repositoryScope: scope, userText: "Keep the matching QA.",
        assistantText: "Final answer for search guidance.",
      }]);
    } finally { runtime.close(); }
  }
});

test("harness native archive identity is distinct only for correlated Claude completions", async () => {
  const scope = { schemaVersion: "workspace-memory-scope.v1", baseUserId: "user-1", effectiveUserId: "user-1-general",
    repositoryKey: "general", repositorySlug: "General", repositoryName: "General", identitySource: "general", scopeKind: "general" };
  for (const client of ["claude-code", "codex", "opencode", "codebuddy", "workbuddy"]) {
    const writebacks = [];
    const materialized = [];
    const runtime = createHarnessMemoryRuntime(definition(client), {
      captureCodingTurns: true,
      env: {},
      searchGuidance: { completeTurn: (turn) => materialized.push(turn) },
      automaticWriteback: (input) => { writebacks.push(input); return { accepted: true }; },
    });
    try {
      for (const mismatch of [{}, { client: "foreign-client" }, { sessionId: "foreign-session" }, { turnId: "foreign-turn" }]) {
        const codingTurn = { client, sessionId: "session", turnId: "native-user-uuid", ...mismatch };
        assert.deepEqual(await runtime.completeTurn({
          sessionId: "session", clientTurnId: "start-occurrence", nativeTurnId: "native-user-uuid",
          userText: "Keep this occurrence's native QA.", assistantText: "The native reply remains authoritative.", codingTurn,
          resolveRepositoryMemory: async () => ({ ok: true, memory: { config: {}, scope } }),
        }), { scheduled: true, metadataDisposition: "absent" });
        const accepted = writebacks.at(-1);
        assert.strictEqual(accepted.codingTurn, client === "claude-code" && Object.keys(mismatch).length === 0 ? codingTurn : undefined);
        assert.equal("nativeTurnId" in accepted, false, "local correlation must not become an Add field");
        assert.equal(materialized.at(-1).key.clientTurnId, "start-occurrence");
      }
      if (client === "claude-code") {
        await runtime.completeTurn({
          sessionId: "session", clientTurnId: "local-only-start",
          userText: "Keep valid QA without an archive.", assistantText: "Native identity was unavailable.",
          resolveRepositoryMemory: async () => ({ ok: true, memory: { config: {}, scope } }),
        });
      }
    } finally { runtime.close(); }
  }
});

function definition(client) {
  const prefix = client === "claude-code" ? "claude" : client;
  return {
    client,
    writebackSource: `${prefix}_hook_writeback`,
    diagnosticPrefix: `${prefix}_memory_hook`,
    traceFailureEvent: `${prefix}_trace.write_failed`,
  };
}
