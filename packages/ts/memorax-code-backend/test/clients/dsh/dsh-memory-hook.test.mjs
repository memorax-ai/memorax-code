import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBackendState } from "../../../dist/app/state.js";
import { createDshMemoryHookRuntime } from "../../../dist/clients/dsh/memory-hook-runtime.js";
import { createRepositoryMemorySessionRuntime } from "../../../dist/memory/repository-session.js";
import { createMemoryService } from "../../../dist/memory/service.js";
import { createMemoryTurnCoordinator } from "../../../dist/memory/turn-coordinator.js";
import { createBackendServer } from "../../../dist/server.js";
import { listen } from "../../support/helpers.mjs";
import {
  memoraxAddFetch,
  waitFor,
  waitForFile,
  withEnv,
} from "../codex/support/memory-hook-fixtures.mjs";
import { dshFormat4TurnInterval, dshTurnInterval } from "./support/dsh-session-fixtures.mjs";

const TEST_WORKSPACE = fileURLToPath(new URL("../../..", import.meta.url));
const TEST_REPO_ROOT = resolve(TEST_WORKSPACE, "../../..");

test("DSH tracks exact event starts without automatic Search or changing native Turn identity", async () => {
  const sessionHome = await mkdtemp(join(tmpdir(), "memorax-code-dsh-turn-identity-"));
  const repositoryMemorySession = createRepositoryMemorySessionRuntime();
  const turnCoordinator = createMemoryTurnCoordinator({
    automaticWriteback: () => ({ accepted: true }),
  });
  const pendingQuotaCalls = [];
  let searchCalls = 0;
  const runtime = createDshMemoryHookRuntime({
    memoraxCodeHome: sessionHome,
    repositoryMemorySession,
    turnCoordinator,
    pendingQuotaNotice: {
      queue() {},
      async claim() {
        pendingQuotaCalls.push("claim");
        return "Pending write quota notice.";
      },
      close() { pendingQuotaCalls.push("close"); },
    },
    env: {
      MEMORAX_CODE_HOME: sessionHome,
      MEMORAX_CODE_DSH_TRACE_ENABLED: "false",
      MEMORAX_CODE_MEMORY_RETRIEVAL_ENABLED: "true",
      MEMORAX_CODE_MEMORAX_ENDPOINT: "http://memorax.test",
      MEMORAX_CODE_MEMORAX_API_KEY: "secret",
      MEMORAX_CODE_MEMORAX_USER_ID: "user-1",
    },
    fetchImpl: async () => {
      searchCalls += 1;
      return new Response(JSON.stringify({
        success: true,
        data: {
          task_id: "dsh-search",
          status: "completed",
          data: [{ id: "memory-1", memory: "Use exact DSH event starts.", score: 0.95 }],
        },
      }), { headers: { "content-type": "application/json" } });
    },
  });
  const command = {
    version: 1,
    client: "dsh",
    sessionId: "dsh-retrieval-session",
    turn: 3,
    startSeq: 40,
    cwd: TEST_WORKSPACE,
    prompt: "Implement the DSH adapter.",
  };
  const key = { client: "dsh", sessionId: command.sessionId, clientTurnId: String(command.turn) };
  try {
    assert.deepEqual(await runtime.recordTurnStart(command), { ok: true, repoMemoryWorktree: TEST_REPO_ROOT });
    assert.equal(searchCalls, 0);
    assert.equal(turnCoordinator.getTurn(key).eventStartSeq, 40);
    assert.deepEqual(await runtime.recordTurnStart(command), { ok: true, repoMemoryWorktree: TEST_REPO_ROOT });
    assert.equal(searchCalls, 0);

    assert.deepEqual(await runtime.recordTurnStart({ ...command, startSeq: 41 }), { ok: true, repoMemoryWorktree: TEST_REPO_ROOT });
    assert.equal(searchCalls, 0);
    assert.equal(turnCoordinator.size("dsh"), 1);
    assert.equal(turnCoordinator.getTurn(key).clientTurnId, "3");
    assert.equal(turnCoordinator.getTurn(key).eventStartSeq, 41);
    assert.deepEqual(pendingQuotaCalls, []);
  } finally {
    runtime.close();
    turnCoordinator.close();
    repositoryMemorySession.close();
    await rm(sessionHome, { recursive: true, force: true });
    assert.deepEqual(pendingQuotaCalls, []);
  }
});

test("DSH leaves pending write quota notices unclaimed for other clients", async () => {
  const sessionHome = await mkdtemp(join(tmpdir(), "memorax-code-dsh-quota-"));
  const claimed = [];
  const interval = dshTurnInterval({ sessionId: "dsh-quota-session", cwd: TEST_WORKSPACE });
  const service = createMemoryService({
    memoraxCodeHome: sessionHome,
    env: {
      MEMORAX_CODE_HOME: sessionHome,
      MEMORAX_CODE_DSH_TRACE_ENABLED: "false",
      MEMORAX_CODE_CLAUDE_TRACE_ENABLED: "false",
      MEMORAX_CODE_MEMORY_RETRIEVAL_ENABLED: "true",
      MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED: "true",
      MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_ENABLED: "false",
      MEMORAX_CODE_MEMORAX_ENDPOINT: "http://memorax.test",
      MEMORAX_CODE_MEMORAX_API_KEY: "secret",
      MEMORAX_CODE_MEMORAX_USER_ID: "user-1",
    },
    claimQuotaNotice: async (_config, quota) => {
      claimed.push(quota.featureCode);
      return `${quota.featureCode}: ${quota.remaining}`;
    },
    fetchImpl: async (url) => {
      assert.match(String(url), /\/v1\/memories\/add$/);
      return new Response(JSON.stringify({
        success: true,
        data: {
          task_id: "dsh-add",
          status: "queued",
          balances: [{
            product_code: "memory_api",
            feature_code: "memory_write",
            spec_key: "calls",
            quota_unit: "times",
            remaining: 9,
            quota_limit: 100,
          }],
        },
      }), { headers: { "content-type": "application/json" } });
    },
  });
  const command = {
    version: 1,
    client: "dsh",
    sessionId: interval.sessionId,
    turn: interval.turn,
    startSeq: interval.startSeq,
    cwd: TEST_WORKSPACE,
    prompt: "Implement the DSH adapter.",
  };
  try {
    const first = await service.recordTurnStart(command);
    assert.equal(first.additionalContext, undefined);
    assert.equal(first.userNotice, undefined);
    assert.deepEqual(claimed, []);
    assert.deepEqual(await service.writebackTurn({ version: 1, client: "dsh", ...interval }), { ok: true, scheduled: true });
    await service.drain();

    const next = await service.recordTurnStart({ ...command, turn: 2, startSeq: interval.endSeq + 1 });
    assert.equal(next.additionalContext, undefined);
    assert.equal(next.userNotice, undefined);
    assert.deepEqual(claimed, []);

    const otherClient = await service.recordTurnStart({
      version: 1,
      client: "claude-code",
      sessionId: "claude-quota-session",
      promptId: "claude-quota-prompt",
      transcriptPath: join(sessionHome, "claude-transcript.jsonl"),
      cwd: TEST_WORKSPACE,
      prompt: "Check the shared memory runtime.",
    });
    assert.equal(otherClient.userNotice, "memory_write: 9");
    assert.deepEqual(claimed, ["memory_write"]);
  } finally {
    await service.drain();
    service.close();
    await rm(sessionHome, { recursive: true, force: true });
  }
});

test("Backend runs DSH Turn tracking, normalized Trace, and Add from one native format 4 Turn interval", async (t) => {
  const runtimeRoot = await mkdtemp(join(tmpdir(), "memorax-code-dsh-http-runtime-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  await mkdir(join(runtimeRoot, "src"));
  await copyFile(
    new URL("../../../../memorax-code-dsh-adapter/src/http-client.mjs", import.meta.url),
    join(runtimeRoot, "src", "http-client.mjs"),
  );
  for (const file of ["backend-command.mjs", "client-descriptors.mjs", "clients/client-descriptors.mjs", "diagnostic-record.mjs", "hooks/hook-diagnostics.mjs"]) {
    const target = join(runtimeRoot, "memorax-code-adapter-common", "src", file);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(new URL(`../../../../memorax-code-adapter-common/src/${file}`, import.meta.url), target);
  }
  const { createHttpBackendClient } = await import(pathToFileURL(join(runtimeRoot, "src", "http-client.mjs")));
  const sessionHome = await mkdtemp(join(tmpdir(), "memorax-code-dsh-hook-"));
  const interval = dshFormat4TurnInterval({
    sessionId: "session-dsh-http",
    cwd: TEST_WORKSPACE,
    turn: 3,
    startSeq: 40,
  });
  const requests = [];
  const fetchImpl = async (url, init) => {
    const request = { url: String(url), body: JSON.parse(init.body) };
    requests.push(request);
    assert.match(request.url, /\/v1\/memories\/add$/);
    return new Response(JSON.stringify({
      success: true,
      data: { task_id: "dsh-add", status: "queued" },
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const restoreEnv = withEnv({
    MEMORAX_CODE_HOME: sessionHome,
    MEMORAX_CODE_CODEX_TRACE_ENABLED: "false",
    MEMORAX_CODE_CLAUDE_TRACE_ENABLED: "false",
    MEMORAX_CODE_DSH_TRACE_ENABLED: "true",
    MEMORAX_CODE_OPENCODE_TRACE_ENABLED: "false",
    MEMORAX_CODE_MEMORY_RETRIEVAL_ENABLED: "true",
    MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED: "true",
    MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_ENABLED: "false",
    MEMORAX_CODE_MEMORAX_ENDPOINT: "http://memorax.test",
    MEMORAX_CODE_MEMORAX_API_KEY: "secret",
    MEMORAX_CODE_MEMORAX_USER_ID: "user-1",
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  const state = createBackendState("127.0.0.1", {
    sessionHome,
    authToken: "backend-token",
  });
  const server = createBackendServer(state);
  const url = await listen(server);
  const backendClient = createHttpBackendClient({
    env: {},
    fetchImpl: originalFetch,
    resolveConnection: () => ({ url, token: "backend-token" }),
  });
  const turnStart = {
    version: 1,
    client: "dsh",
    sessionId: interval.sessionId,
    turn: interval.turn,
    startSeq: interval.startSeq,
    cwd: interval.cwd,
    prompt: "Implement the DSH adapter.",
  };
  try {
    const startBody = await backendClient.recordTurnStart(turnStart);
    assert.equal(startBody.ok, true);
    assert.equal(startBody.repoMemoryWorktree, TEST_REPO_ROOT);
    assert.equal(startBody.additionalContext, undefined);

    const mismatched = structuredClone(interval);
    mismatched.sessionHeader.cwd = resolve(TEST_WORKSPACE, "other");
    const rejectedWriteback = await backendClient.writebackTurn({
      version: 1,
      client: "dsh",
      ...mismatched,
    });
    assert.deepEqual(rejectedWriteback, {
      ok: true,
      scheduled: false,
      reason: "workspace_identity_mismatch",
    });

    const shiftedInterval = dshTurnInterval({
      sessionId: interval.sessionId,
      cwd: interval.cwd,
      turn: interval.turn,
      startSeq: interval.startSeq + 1,
    });
    const mismatchedMetadata = await backendClient.writebackTurn({
      version: 1,
      client: "dsh",
      ...shiftedInterval,
    });
    assert.deepEqual(mismatchedMetadata, {
      ok: true,
      scheduled: false,
      reason: "turn_metadata_mismatch",
    });

    const retiredSource = structuredClone(interval);
    retiredSource.events[3].data.source = { kind: "plugin", plugin: "memorax-code-dsh" };
    assert.deepEqual(await backendClient.writebackTurn({
      version: 1, client: "dsh", ...retiredSource,
    }), { ok: true, scheduled: false, reason: "event_invalid" });
    assert.equal(requests.length, 0);

    const writeback = await backendClient.writebackTurn({
      version: 1,
      client: "dsh",
      ...interval,
    });
    assert.deepEqual(writeback, { ok: true, scheduled: true });
    await waitFor(() => requests.length === 1, "DSH writeback did not call MemoraX Add");
    assert.deepEqual(requests.map((request) => new URL(request.url).pathname), [
      "/v1/memories/add",
    ]);
    assert.deepEqual(requests[0].body.messages.map(({ role, content }) => ({ role, content })), [
      { role: "user", content: "Implement the DSH adapter." },
      { role: "assistant", content: "I will inspect.\n\nThe adapter is ready." },
    ]);
    assert.deepEqual(requests[0].body.messages.map(({ timestamp }) => timestamp), [
      1_700_000_000_002,
      1_700_000_000_010,
    ]);
    assert.equal(JSON.stringify(requests[0].body).includes("recalled memory"), false);
    assert.equal(JSON.stringify(requests[0].body).includes("private tool result"), false);

    const traceEventsPath = join(
      sessionHome,
      "debug",
      "traces",
      "dsh",
      "sessions",
      interval.sessionId,
      "events.jsonl",
    );
    await waitForFile(
      traceEventsPath,
      /"type":"memory_writeback"/,
      "DSH writeback did not reach its trace",
    );
    const traceText = await readFile(traceEventsPath, "utf8");
    const traceEvents = traceText.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(traceEvents.map((event) => event.type), [
      "turn_start",
      "turn_end",
      "turn_materialized",
      "memory_writeback",
    ]);
    assert.equal(traceEvents.every((event) => event.trace.client === "dsh"), true);
    assert.equal(traceEvents.every((event) => event.trace.turn_id === String(interval.turn)), true);
    assert.equal(traceEvents[0].trace.context_origin, "dsh-cordis-turn-start");
    assert.equal(traceEvents[0].source, "dsh-cordis");
    assert.deepEqual(traceEvents[0].request, { start_seq: interval.startSeq });
    assert.equal(traceEvents[2].trace.context_origin, "dsh-session-event-log");
    assert.equal(traceEvents[2].request.prompt, "Implement the DSH adapter.");
    assert.equal(traceEvents[2].response.assistantMessage, "I will inspect.\n\nThe adapter is ready.");
    assert.equal(traceEvents[3].source, "dsh_native_writeback");
    assert.equal(traceEvents[3].trace.context_origin, "dsh-session-event-log");
    assert.equal(traceText.includes("private tool result"), false);

    const currentTurn = JSON.parse(await readFile(join(
      sessionHome,
      "debug",
      "traces",
      "dsh",
      ".current-turn.json",
    ), "utf8"));
    assert.equal(currentTurn.turn_state, "completed");
    assert.equal(currentTurn.trace.client, "dsh");
    assert.equal(currentTurn.trace.turn_id, String(interval.turn));
  } finally {
    await server.shutdown();
    globalThis.fetch = originalFetch;
    restoreEnv();
    await rm(sessionHome, { recursive: true, force: true });
  }
});

test("Backend recovers DSH format 4 fork turn metadata and writeback across a restart", async () => {
  const sessionHome = await mkdtemp(join(tmpdir(), "memorax-code-dsh-recovery-"));
  const interval = dshFormat4TurnInterval({
    sessionId: "session-dsh-recovered",
    cwd: TEST_WORKSPACE,
    turn: 2,
    startSeq: 20,
  });
  interval.sessionHeader.isSeeded = true;
  interval.sessionHeader.parentSession = "ordinary-parent";
  const { fetchImpl, requests } = memoraxAddFetch();
  const restoreEnv = withEnv({
    MEMORAX_CODE_HOME: sessionHome,
    MEMORAX_CODE_CODEX_TRACE_ENABLED: "false",
    MEMORAX_CODE_CLAUDE_TRACE_ENABLED: "false",
    MEMORAX_CODE_DSH_TRACE_ENABLED: "true",
    MEMORAX_CODE_OPENCODE_TRACE_ENABLED: "false",
    MEMORAX_CODE_MEMORY_RETRIEVAL_ENABLED: "false",
    MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED: "true",
    MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_ENABLED: "false",
    MEMORAX_CODE_MEMORAX_ENDPOINT: "http://memorax.test",
    MEMORAX_CODE_MEMORAX_API_KEY: "secret",
    MEMORAX_CODE_MEMORAX_USER_ID: "user-1",
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  let firstServer;
  let secondServer;
  try {
    firstServer = createBackendServer(createBackendState("127.0.0.1", { sessionHome }));
    const firstUrl = await listen(firstServer);
    const turnStart = await originalFetch(`${firstUrl}/memory/turn-start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        version: 1,
        client: "dsh",
        sessionId: interval.sessionId,
        turn: interval.turn,
        startSeq: interval.startSeq,
        cwd: interval.cwd,
        prompt: "Start before the Backend restarts.",
      }),
    });
    assert.equal(turnStart.status, 200);
    assert.equal((await turnStart.json()).ok, true);
    await firstServer.shutdown();

    secondServer = createBackendServer(createBackendState("127.0.0.1", { sessionHome }));
    const secondUrl = await listen(secondServer);
    const writeback = await originalFetch(`${secondUrl}/memory/writeback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: 1, client: "dsh", ...interval }),
    });
    assert.equal(writeback.status, 200);
    assert.deepEqual(await writeback.json(), { ok: true, scheduled: true });
    await waitFor(
      () => requests.some((request) => request.url.endsWith("/v1/memories/add")),
      "recovered DSH writeback did not call MemoraX add",
    );

    const traceEventsPath = join(
      sessionHome,
      "debug",
      "traces",
      "dsh",
      "sessions",
      interval.sessionId,
      "events.jsonl",
    );
    await waitForFile(
      traceEventsPath,
      /"type":"memory_writeback"/,
      "recovered DSH writeback did not reach its trace",
    );
    const traceEvents = (await readFile(traceEventsPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(traceEvents.map((event) => event.type), [
      "turn_start",
      "turn_end",
      "turn_materialized",
      "memory_writeback",
    ]);
    assert.equal(traceEvents[0].trace.context_origin, "dsh-cordis-turn-start");
    assert.equal(traceEvents[1].trace.context_origin, "dsh-session-event-log");
    assert.equal(traceEvents[2].request.prompt, "Implement the DSH adapter.");
    const currentTurn = JSON.parse(await readFile(join(
      sessionHome,
      "debug",
      "traces",
      "dsh",
      ".current-turn.json",
    ), "utf8"));
    assert.equal(currentTurn.turn_state, "completed");
  } finally {
    await secondServer?.shutdown();
    await firstServer?.shutdown();
    globalThis.fetch = originalFetch;
    restoreEnv();
    await rm(sessionHome, { recursive: true, force: true });
  }
});

test("Backend closes an interrupted DSH Trace without requiring Turn content or scheduling Add", async () => {
  const sessionHome = await mkdtemp(join(tmpdir(), "memorax-code-dsh-interrupted-trace-"));
  const interval = dshTurnInterval({
    sessionId: "session-dsh-interrupted",
    cwd: TEST_WORKSPACE,
    turn: 4,
    startSeq: 60,
  });
  interval.events[1].data.source = { kind: "plugin", plugin: "memorax-code", form: "recall" };
  interval.events.at(-1).data.reason = { kind: "interrupted" };
  const requests = [];
  const restoreEnv = withEnv({
    MEMORAX_CODE_HOME: sessionHome,
    MEMORAX_CODE_CODEX_TRACE_ENABLED: "false",
    MEMORAX_CODE_CLAUDE_TRACE_ENABLED: "false",
    MEMORAX_CODE_DSH_TRACE_ENABLED: "true",
    MEMORAX_CODE_OPENCODE_TRACE_ENABLED: "false",
    MEMORAX_CODE_MEMORY_RETRIEVAL_ENABLED: "false",
    MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED: "true",
    MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_ENABLED: "false",
    MEMORAX_CODE_MEMORAX_ENDPOINT: "http://memorax.test",
    MEMORAX_CODE_MEMORAX_API_KEY: "secret",
    MEMORAX_CODE_MEMORAX_USER_ID: "user-1",
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    requests.push(args);
    throw new Error("interrupted DSH Turn must not call MemoraX");
  };
  const server = createBackendServer(createBackendState("127.0.0.1", { sessionHome }));
  const url = await listen(server);
  try {
    const turnStart = await originalFetch(`${url}/memory/turn-start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        version: 1,
        client: "dsh",
        sessionId: interval.sessionId,
        turn: interval.turn,
        startSeq: interval.startSeq,
        cwd: interval.cwd,
        prompt: "This live prompt is not Event Log authority.",
      }),
    });
    assert.equal(turnStart.status, 200);

    const writeback = await originalFetch(`${url}/memory/writeback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: 1, client: "dsh", ...interval }),
    });
    assert.equal(writeback.status, 200);
    assert.deepEqual(await writeback.json(), {
      ok: true,
      scheduled: false,
      reason: "turn_not_completed",
    });
    assert.equal(requests.length, 0);

    const traceEventsPath = join(
      sessionHome,
      "debug",
      "traces",
      "dsh",
      "sessions",
      interval.sessionId,
      "events.jsonl",
    );
    const traceText = await readFile(traceEventsPath, "utf8");
    const traceEvents = traceText.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(traceEvents.map((event) => event.type), ["turn_start", "turn_end"]);
    assert.equal(traceEvents[0].source, "dsh-cordis");
    assert.deepEqual(traceEvents[0].request, { start_seq: interval.startSeq });
    assert.equal(traceEvents[1].outcome, "interrupted");
    assert.equal(traceEvents[1].request.native_outcome, "interrupted");
    assert.equal(traceEvents[1].trace.context_origin, "dsh-session-event-log");
    assert.equal(traceText.includes("This live prompt is not Event Log authority."), false);
    assert.equal(traceText.includes("private tool result"), false);

    const currentTurn = JSON.parse(await readFile(join(
      sessionHome,
      "debug",
      "traces",
      "dsh",
      ".current-turn.json",
    ), "utf8"));
    assert.equal(currentTurn.turn_state, "interrupted");
  } finally {
    await server.shutdown();
    globalThis.fetch = originalFetch;
    restoreEnv();
    await rm(sessionHome, { recursive: true, force: true });
  }
});
