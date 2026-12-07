import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAutomaticMemoryWritebackRuntime } from "../../dist/memory/automatic-writeback.js";
import { createMemoryService } from "../../dist/memory/service.js";

const scope = {
  baseUserId: "base-user",
  effectiveUserId: "base-user:repo:example/project",
  repositorySlug: "example/project",
  workspaceRoot: "/workspace/project",
  scopeKind: "git-repository",
};

function makeEnv(home, extra = {}) {
  return {
    MEMORAX_CODE_HOME: home,
    MEMORAX_CODE_MEMORAX_API_KEY: "test-api-key",
    MEMORAX_CODE_MEMORAX_USER_ID: scope.baseUserId,
    MEMORAX_CODE_MEMORAX_ENDPOINT: "https://platform.memoraxai.com",
    MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED: "true",
    MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_ENABLED: "false",
    ...extra,
  };
}

function makeCodingTurn(transcriptPath, overrides = {}) {
  return {
    client: "codex",
    sessionId: "sess-1",
    turnId: "turn-1",
    turnIndex: 1,
    outcome: "completed",
    closedAt: "2026-12-03T06:00:00.000Z",
    source: { transcriptPath, endBytes: 128 },
    items: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Fix bug" }] },
      { type: "custom_tool_call", call_id: "c1", name: "exec", input: "npm test" },
      { type: "custom_tool_call_output", call_id: "c1", output: "PASS" },
      { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Fixed bug" }] },
    ],
    ...overrides,
  };
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("automatic writeback attaches coding_context on default auto route and strips it from observability", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memorax-auto-attach-"));
  try {
    const transcriptPath = join(dir, "rollout.jsonl");
    const codingTurn = makeCodingTurn(transcriptPath);
    const sentPayloads = [];
    const observedEvents = [];
    const runtime = createAutomaticMemoryWritebackRuntime({
      memoraxCodeHome: dir,
      readCodingSessionTurn: async () => codingTurn,
    });
    const res = runtime.enqueue({
      client: "codex",
      sessionKey: "sess-1",
      userText: "Fix bug",
      assistantText: "Fixed bug",
      repositoryScope: scope,
      codingTurn,
      env: makeEnv(dir),
      memoryObservability: { recordEvent: (event) => observedEvents.push(event) },
      fetchImpl: async (_url, init) => {
        sentPayloads.push(JSON.parse(String(init.body)));
        return jsonResponse(202, { success: true, data: { task_id: "t-1", status: "accepted" } });
      },
    });
    assert.deepEqual(res, { accepted: true });
    await runtime.drain();

    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].content_type, "auto");
    assert.equal(sentPayloads[0].chunk, undefined);
    assert.equal(sentPayloads[0].coding_context.client, "codex");
    assert.equal(sentPayloads[0].coding_context.turns.length, 1);
    assert.equal(sentPayloads[0].coding_context.items.length, 4);

    assert.equal(observedEvents.length, 1);
    assert.equal("coding_context" in observedEvents[0].request.payload, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("auto buffered multi-turn writeback never splits QA requests and omits overflowing trailing turn attachment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memorax-auto-buffer-"));
  try {
    const transcriptPath = join(dir, "rollout.jsonl");
    const big = "x".repeat(120_000);
    const makeHeavyTurn = (index) => {
      const items = [{ type: "message", role: "user", content: [{ type: "input_text", text: `Prompt ${index}` }] }];
      for (let i = 0; i < 10; i += 1) {
        items.push({ type: "custom_tool_call", call_id: `t${index}-c${i}`, name: "exec", input: `cmd ${i}` });
        items.push({ type: "custom_tool_call_output", call_id: `t${index}-c${i}`, output: `${big}-${index}-${i}` });
      }
      items.push({ type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: `Reply ${index}` }] });
      return makeCodingTurn(transcriptPath, { turnId: `turn-${index}`, turnIndex: index, items });
    };
    const turn1 = makeHeavyTurn(1);
    const turn2 = makeHeavyTurn(2);
    const byId = new Map([["turn-1", turn1], ["turn-2", turn2]]);
    const diagnostics = [];
    const sentPayloads = [];

    const runtime = createAutomaticMemoryWritebackRuntime({
      memoraxCodeHome: dir,
      diagnosticLogger: (msg, fields) => diagnostics.push({ msg, fields }),
      readCodingSessionTurn: async (ref) => byId.get(ref.turnId),
    });
    const env = makeEnv(dir, {
      MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_ENABLED: "true",
      MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_MAX_TURNS: "2",
    });
    const fetchImpl = async (_url, init) => {
      sentPayloads.push(JSON.parse(String(init.body)));
      return jsonResponse(202, { success: true, data: { task_id: "t-buf", status: "accepted" } });
    };
    runtime.enqueue({ client: "codex", sessionKey: "sess-1", userText: "Prompt 1", assistantText: "Reply 1", repositoryScope: scope, codingTurn: turn1, env, fetchImpl });
    runtime.enqueue({ client: "codex", sessionKey: "sess-1", userText: "Prompt 2", assistantText: "Reply 2", repositoryScope: scope, codingTurn: turn2, env, fetchImpl });
    await runtime.drain();

    // Must remain a SINGLE auto Add request with BOTH turns' QA messages!
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].content_type, "auto");
    assert.equal(sentPayloads[0].messages.length, 4);
    assert.equal(sentPayloads[0].coding_context.turns.length, 1);
    assert.equal(sentPayloads[0].coding_context.turns[0].turn_id, "turn-1");
    assert.ok(diagnostics.some((d) => d.msg === "coding_sessions.attachment_skipped" && d.fields.reason === "batch_exceeds_archive_limit"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("QA-only fallback triggers only for allowlisted 413/422 attachment rejections and stays sticky across subsequent 5xx retries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memorax-fallback-"));
  try {
    const transcriptPath = join(dir, "rollout.jsonl");
    const codingTurn = makeCodingTurn(transcriptPath);

    // Case 1: 413 CODING_CONTEXT_TOO_LARGE -> degrades once -> accepted.
    {
      const calls = [];
      const diagnostics = [];
      const runtime = createAutomaticMemoryWritebackRuntime({
        memoraxCodeHome: dir,
        diagnosticLogger: (msg, fields) => diagnostics.push({ msg, fields }),
        readCodingSessionTurn: async () => codingTurn,
      });
      runtime.enqueue({
        client: "codex", sessionKey: "sess-1", userText: "Fix bug", assistantText: "Fixed bug",
        repositoryScope: scope, codingTurn, env: makeEnv(dir),
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init.body));
          calls.push(body);
          if (calls.length === 1) {
            return jsonResponse(413, { success: false, error: { code: "CODING_CONTEXT_TOO_LARGE", reason: "too large", message: "secret-echo" } });
          }
          return jsonResponse(202, { success: true, data: { task_id: "t-ok", status: "accepted" } });
        },
      });
      await runtime.drain();
      assert.equal(calls.length, 2);
      assert.ok(calls[0].coding_context);
      assert.equal(calls[1].coding_context, undefined);
      assert.equal(calls[0].metadata.idempotency_key, calls[1].metadata.idempotency_key);
      const degraded = diagnostics.find((d) => d.msg === "coding_sessions.attachment_degraded");
      assert.ok(degraded);
      assert.equal(degraded.fields.fallbackOutcome, "accepted");
      assert.equal(degraded.fields.serverErrorCode, "CODING_CONTEXT_TOO_LARGE");
      assert.doesNotMatch(JSON.stringify(diagnostics), /secret-echo/);
    }

    // Case 2: 413 MEMORY_INPUT_TOO_LONG -> does NOT retry!
    {
      const calls = [];
      const runtime = createAutomaticMemoryWritebackRuntime({
        memoraxCodeHome: dir,
        readCodingSessionTurn: async () => codingTurn,
      });
      runtime.enqueue({
        client: "codex", sessionKey: "sess-1", userText: "Fix bug", assistantText: "Fixed bug",
        repositoryScope: scope, codingTurn, env: makeEnv(dir),
        fetchImpl: async (_url, init) => {
          calls.push(JSON.parse(String(init.body)));
          return jsonResponse(413, { success: false, error: { code: "MEMORY_INPUT_TOO_LONG", reason: "qa too long", message: "qa too long" } });
        },
      });
      await runtime.drain();
      assert.equal(calls.length, 1);
    }

    // Case 3: 422 preflight coding_context validation -> degrades -> 503 retryable -> retry stays degraded (NO re-attach)!
    {
      const calls = [];
      const runtime = createAutomaticMemoryWritebackRuntime({
        memoraxCodeHome: dir,
        readCodingSessionTurn: async () => codingTurn,
      });
      runtime.enqueue({
        client: "codex", sessionKey: "sess-1", userText: "Fix bug", assistantText: "Fixed bug",
        repositoryScope: scope, codingTurn, env: makeEnv(dir),
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init.body));
          calls.push(body);
          if (calls.length === 1) {
            return jsonResponse(422, {
              success: false,
              error: {
                code: "API_VALIDATION_ERROR",
                reason: "Memory write with coding_context validation failed.",
                message: "Validation failed",
              },
            });
          }
          if (calls.length === 2) {
            return jsonResponse(503, { success: false, error: { code: "SERVICE_UNAVAILABLE", reason: "busy", message: "busy" } });
          }
          return jsonResponse(202, { success: true, data: { task_id: "t-sticky", status: "accepted" } });
        },
      });
      await runtime.drain();
      assert.equal(calls.length, 3);
      assert.ok(calls[0].coding_context);
      assert.equal(calls[1].coding_context, undefined);
      assert.equal(calls[2].coding_context, undefined);
    }

    // Case 4: 422 with post-classifier non-coding-context reason -> does NOT degrade!
    {
      const calls = [];
      const runtime = createAutomaticMemoryWritebackRuntime({
        memoraxCodeHome: dir,
        readCodingSessionTurn: async () => codingTurn,
      });
      runtime.enqueue({
        client: "codex", sessionKey: "sess-1", userText: "Fix bug", assistantText: "Fixed bug",
        repositoryScope: scope, codingTurn, env: makeEnv(dir),
        fetchImpl: async (_url, init) => {
          calls.push(JSON.parse(String(init.body)));
          return jsonResponse(422, {
            success: false,
            error: {
              code: "API_VALIDATION_ERROR",
              reason: "Post-classification write parameters invalid.",
              message: "Invalid code identity",
            },
          });
        },
      });
      await runtime.drain();
      assert.equal(calls.length, 1);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createMemoryService attaches coding_context end-to-end for Codex and Claude Code, while non-v1 clients stay QA-only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memorax-service-archive-"));
  try {
    const workspace = join(dir, "workspace");
    await writeFile(join(dir, "placeholder"), "", "utf8");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(workspace, { recursive: true });

    const codexTranscript = join(dir, "codex-rollout.jsonl");
    await writeFile(codexTranscript, [
      JSON.stringify({ type: "session_meta", payload: { id: "codex-sess", cwd: workspace } }),
      JSON.stringify({ type: "turn_context", payload: { turn_id: "codex-turn-1" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "codex-turn-1" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run tests" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", call_id: "exec-1", name: "exec", input: "npm test" } }),
      JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call_output", call_id: "exec-1", output: [{ type: "input_text", text: "OK" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Tests pass." }] } }),
      JSON.stringify({ type: "event_msg", timestamp: "2026-12-03T06:00:00.000Z", payload: { type: "task_complete", turn_id: "codex-turn-1", last_agent_message: "Tests pass." } }),
    ].join("\n") + "\n", "utf8");

    const claudeTranscript = join(dir, "claude-session.jsonl");
    await writeFile(claudeTranscript, [
      JSON.stringify({
        type: "user", userType: "external", sessionId: "claude-sess", promptId: "p-1", uuid: "cu-1",
        timestamp: "2026-12-03T06:01:00.000Z", message: { role: "user", content: "Check lint" },
      }),
      JSON.stringify({
        type: "assistant", sessionId: "claude-sess", uuid: "ca-1", parentUuid: "cu-1",
        timestamp: "2026-12-03T06:01:01.000Z",
        message: { id: "cm-1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: "npm run lint" } }] },
      }),
      JSON.stringify({
        type: "user", userType: "external", sessionId: "claude-sess", uuid: "ctr-1", parentUuid: "ca-1",
        timestamp: "2026-12-03T06:01:02.000Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-1", content: "Lint clean" }] },
      }),
      JSON.stringify({
        type: "assistant", sessionId: "claude-sess", uuid: "ca-2", parentUuid: "ctr-1",
        timestamp: "2026-12-03T06:01:03.000Z",
        message: { id: "cm-2", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Lint is clean." }] },
      }),
    ].join("\n") + "\n", "utf8");

    const sent = [];
    const env = makeEnv(dir);
    const service = createMemoryService({
      memoraxCodeHome: dir,
      env,
      fetchImpl: async (_url, init) => {
        sent.push(JSON.parse(String(init.body)));
        return jsonResponse(202, { success: true, data: { task_id: `t-${sent.length}`, status: "accepted" } });
      },
    });
    try {
      await service.recordTurnStart({
        version: 1, client: "codex", sessionId: "codex-sess", turnId: "codex-turn-1",
        cwd: workspace, transcriptPath: codexTranscript, prompt: "Run tests",
      });
      const codexRes = await service.writebackTurn({
        version: 1, client: "codex", sessionId: "codex-sess", turnId: "codex-turn-1",
        cwd: workspace, transcriptPath: codexTranscript, lastAssistantMessage: "Tests pass.",
      });
      assert.equal(codexRes.scheduled, true);

      await service.recordTurnStart({
        version: 1, client: "claude-code", sessionId: "claude-sess", promptId: "p-1",
        cwd: workspace, transcriptPath: claudeTranscript, prompt: "Check lint",
      });
      const claudeRes = await service.writebackTurn({
        version: 1, client: "claude-code", sessionId: "claude-sess", promptId: "p-1",
        cwd: workspace, transcriptPath: claudeTranscript, lastAssistantMessage: "Lint is clean.",
      });
      assert.equal(claudeRes.scheduled, true);

      await service.recordTurnStart({
        version: 1, client: "trae", sessionId: "trae-sess", turnId: "trae-turn-1",
        cwd: workspace, prompt: "Explain code",
      });
      const traeRes = await service.writebackTurn({
        version: 1, client: "trae", sessionId: "trae-sess", turnId: "trae-turn-1",
        cwd: workspace, prompt: "Explain code", lastAssistantMessage: "Explained.",
      });
      assert.equal(traeRes.scheduled, true);

      await service.drain();
    } finally {
      service.close();
    }

    assert.equal(sent.length, 3);
    assert.equal(sent[0].coding_context?.client, "codex");
    assert.equal(sent[0].coding_context.items.length, 4);
    assert.equal(sent[1].coding_context?.client, "claude-code");
    assert.equal(sent[1].coding_context.items.length, 4);
    assert.equal(sent[2].coding_context, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("discardForScopeUpgrade cancels in-flight async attachment reads before dispatch in both unbuffered and buffered modes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memorax-scope-upgrade-async-"));
  try {
    const transcriptPath = join(dir, "rollout.jsonl");
    const previousScope = {
      schemaVersion: "workspace-memory-scope.v1",
      baseUserId: "base-user",
      effectiveUserId: "base-user@folder",
      repositoryKey: "local-key",
      repositorySlug: "folder",
      repositoryName: "folder",
      identitySource: "workspace-directory",
      scopeKind: "local-directory",
      fallbackReason: "git_metadata_invalid",
      boundWorkspaceRoot: "/workspace/folder",
    };
    const currentScope = {
      ...previousScope,
      effectiveUserId: "base-user@repo",
      repositoryKey: "git-key",
      repositoryName: "repo",
      repositorySlug: "repo",
      identitySource: "origin-remote",
      scopeKind: "git-repository",
      fallbackReason: undefined,
    };
    const turn = makeCodingTurn(transcriptPath);

    for (const buffered of [false, true]) {
      let release;
      const waiting = new Promise((resolve) => { release = resolve; });
      const sent = [];
      const runtime = createAutomaticMemoryWritebackRuntime({
        memoraxCodeHome: dir,
        readCodingSessionTurn: async () => {
          await waiting;
          return turn;
        },
      });
      const env = makeEnv(dir, {
        MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_ENABLED: String(buffered),
        MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_MAX_TURNS: "1",
      });
      const accepted = runtime.enqueue({
        client: "codex",
        sessionKey: "sess-1",
        userText: "Fix bug",
        assistantText: "Fixed bug",
        repositoryScope: previousScope,
        codingTurn: turn,
        env,
        fetchImpl: async (_url, init) => {
          sent.push(JSON.parse(String(init.body)));
          return jsonResponse(202, { success: true, data: { task_id: "t-old", status: "accepted" } });
        },
      });
      assert.deepEqual(accepted, { accepted: true });
      const discarded = runtime.discardForScopeUpgrade({
        client: "codex",
        sessionId: "sess-1",
        previousScope,
        currentScope,
      });
      assert.equal(discarded, 1);
      release();
      await runtime.drain();
      runtime.close();
      assert.equal(sent.length, 0);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
