import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { loadMemoraxCodeConfig } from "../../dist/config/memorax-code.js";
import { createBackendServer } from "../../dist/server.js";
import { createBackendState } from "../../dist/app/state.js";
import {
  claudeTracePaths,
  clientTracePaths,
  codexTraceConfigFromEnv,
  dshTracePaths,
  sanitizeTracePathSegment,
  tracePaths,
} from "../../dist/trace/config.js";
import {
  traceContextFromHookBody,
} from "../../dist/trace/context.js";
import {
  markCurrentCodexTurnOutcome,
  readCurrentCodexTurn,
  readCurrentTraceTurn,
  readOpenCodexTurn,
  readOpenTraceTurn,
  recordCodexTraceEvent,
  pruneExpiredCodexTraceSessions,
  writeCurrentCodexTurn,
} from "../../dist/trace/store.js";

test("codex trace config defaults to enabled and reads config.toml overrides", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-trace-config-"));
  try {
    assert.deepEqual(codexTraceConfigFromEnv({ MEMORAX_CODE_HOME: root }), {
      enabled: true,
      captureContent: true,
      retentionDays: 7,
      maxEventChars: 20_000,
      maxFileBytes: 52_428_800,
    });

    await writeFile(join(root, "config.toml"), [
      "[trace.codex]",
      "enabled = false",
      "capture_content = false",
      "retention_days = 3",
      "max_event_chars = 1234",
      "max_file_bytes = 9999",
      "",
    ].join("\n"), "utf8");

    const config = loadMemoraxCodeConfig(root);
    assert.deepEqual(codexTraceConfigFromEnv({ MEMORAX_CODE_HOME: root }, config), {
      enabled: false,
      captureContent: false,
      retentionDays: 3,
      maxEventChars: 1234,
      maxFileBytes: 9999,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("trace context factory normalizes Codex Hook body fields", () => {
  const hookContext = traceContextFromHookBody({
    session_id: "session-hook",
    turn_id: "turn-hook",
    transcript_path: "/tmp/codex.jsonl",
    cwd: "/repo",
    workspace_kind: "projectless",
  }, "2026-07-09T00:01:00.000Z");

  assert.deepEqual(hookContext, {
    schemaVersion: "1",
    client: "codex",
    sessionId: "session-hook",
    turnId: "turn-hook",
    transcriptPath: "/tmp/codex.jsonl",
    cwd: "/repo",
    workspaceKind: "projectless",
    contextOrigin: "codex-hook-body",
    capturedAt: "2026-07-09T00:01:00.000Z",
  });
});

test("trace context captures an opaque Git project identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-trace-project-"));
  const repo = join(root, "ProjectAlpha");
  const cwd = join(repo, "packages", "backend");
  try {
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    const context = traceContextFromHookBody({
      session_id: "session-project",
      cwd,
    }, "2026-07-09T00:00:00.000Z");
    assert.equal(context.memoryProject.projectLabel, "ProjectAlpha");
    assert.match(context.memoryProject.projectId, /^repo:[a-f0-9]{32}$/);

    await recordCodexTraceEvent({
      memoraxCodeHome: root,
      traceContext: context,
      type: "memory_retrieve",
      source: "memory_cli",
      operation: "query",
      ok: true,
      now: () => new Date("2026-07-09T00:00:01.000Z"),
    });
    const event = JSON.parse(await readFile(tracePaths(root).eventsJsonl("session-project"), "utf8"));
    assert.deepEqual(event.trace.memory_project, {
      project_id: context.memoryProject.projectId,
      project_label: "ProjectAlpha",
    });
    assert.doesNotMatch(JSON.stringify(event.trace.memory_project), /memorax-code-codex-trace-project-/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("trace store sanitizes session content and preserves metadata when capture is disabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-trace-store-"));
  try {
    const context = traceContextFromHookBody({
      session_id: "session/with/slash",
      turn_id: "turn-1",
      transcript_path: "/tmp/transcript.jsonl",
    }, "2026-07-09T00:00:00.000Z");

    await recordCodexTraceEvent({
      memoraxCodeHome: root,
      traceContext: context,
      type: "memory_retrieve",
      source: "memory_cli",
      operation: "query",
      ok: true,
      usage: {
        input_tokens: 120,
        cached_input_tokens: 80,
        cache_write_input_tokens: 0,
        output_tokens: 20,
        reasoning_output_tokens: 5,
        total_tokens: 140,
      },
      request: { payload: { query: "find durable preference", api_key: "do-not-write" } },
      response: { items: [{ memory: "User prefers Chinese replies." }] },
      now: () => new Date("2026-07-09T00:00:01.000Z"),
    });

    const sessions = await readdir(tracePaths(root).sessionsRoot);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0], "session_with_slash");

    const eventText = await readFile(join(tracePaths(root).sessionsRoot, sessions[0], "events.jsonl"), "utf8");
    const event = JSON.parse(eventText.trim());
    assert.match(event.event_id, /^evt_\d+_\d+$/);
    assert.equal(event.trace.session_id, "session/with/slash");
    assert.equal(event.trace.context_origin, "codex-hook-body");
    assert.equal(event.trace.contextOrigin, undefined);
    assert.equal(event.source, "memory_cli");
    assert.deepEqual(event.usage, {
      input_tokens: 120,
      cached_input_tokens: 80,
      cache_write_input_tokens: 0,
      output_tokens: 20,
      reasoning_output_tokens: 5,
      total_tokens: 140,
    });
    assert.equal(event.request.payload.api_key, undefined);
    assert.equal(event.response.items[0].memory, "User prefers Chinese replies.");

    const trace = JSON.parse(await readFile(join(tracePaths(root).sessionsRoot, sessions[0], "trace.json"), "utf8"));
    assert.equal(trace.created_at, "2026-07-09T00:00:01.000Z");
    assert.equal(trace.updated_at, "2026-07-09T00:00:01.000Z");
    assert.equal(trace.session_id, "session/with/slash");
    assert.equal(trace.codex.transcript_path, "/tmp/transcript.jsonl");

    await recordCodexTraceEvent({
      memoraxCodeHome: root,
      config: {
        enabled: true,
        captureContent: false,
        retentionDays: 7,
        maxEventChars: 20_000,
        maxFileBytes: 52_428_800,
      },
      traceContext: context,
      type: "memory_writeback",
      source: "codex_hook_writeback",
      operation: "writeback",
      ok: true,
      relatedTurns: [
        {
          turnId: "turn-related-1",
          requestId: "request-related-1",
          nativeRequestId: "native-related-1",
          contextOrigin: "codex-hook-body",
          capturedAt: "2026-07-09T00:00:00.000Z",
        },
        {
          turnId: "turn-related-2",
          contextOrigin: "codex-hook-body",
          capturedAt: "2026-07-09T00:01:00.000Z",
        },
      ],
      request: { context: { messages: [{ role: "user", content: "raw private user message" }] } },
      response: { raw: { data: { task_id: "task-1", status: "queued" } } },
      now: () => new Date("2026-07-09T00:02:00.000Z"),
    });

    const appendedLines = (await readFile(tracePaths(root).eventsJsonl(context.sessionId), "utf8")).trim().split("\n");
    assert.equal(appendedLines.length, 2);
    assert.equal(appendedLines[0], eventText.trim());
    const metadataEventText = appendedLines[1];
    assert.doesNotMatch(metadataEventText, /raw private user message/);
    assert.match(metadataEventText, /sha256:/);
    assert.deepEqual(JSON.parse(metadataEventText).related_turns, [
      {
        turn_id: "turn-related-1",
        request_id: "request-related-1",
        native_request_id: "native-related-1",
        context_origin: "codex-hook-body",
        captured_at: "2026-07-09T00:00:00.000Z",
      },
      {
        turn_id: "turn-related-2",
        context_origin: "codex-hook-body",
        captured_at: "2026-07-09T00:01:00.000Z",
      },
    ]);

    const updatedTrace = JSON.parse(await readFile(tracePaths(root).traceJson(context.sessionId), "utf8"));
    assert.equal(updatedTrace.created_at, "2026-07-09T00:00:01.000Z");
    assert.equal(updatedTrace.updated_at, "2026-07-09T00:02:00.000Z");
    assert.equal(updatedTrace.codex.transcript_path, "/tmp/transcript.jsonl");
    assert.equal(updatedTrace.capture.capture_content, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("trace store appends explicit event ids once across retries and a cold cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-trace-idempotent-event-"));
  const context = traceContextFromHookBody({
    session_id: "session-idempotent-event",
    turn_id: "turn-idempotent-event",
  });
  const eventsPath = tracePaths(root).eventsJsonl(context.sessionId);
  try {
    await mkdir(dirname(eventsPath), { recursive: true });
    await writeFile(eventsPath, `${JSON.stringify({
      schema_version: "1",
      event_id: "evt-existing-idempotent",
      type: "turn_start",
      trace: { session_id: context.sessionId, turn_id: context.turnId },
    })}\n`, "utf8");

    assert.deepEqual(await recordCodexTraceEvent({
      memoraxCodeHome: root,
      eventId: "evt-existing-idempotent",
      traceContext: context,
      type: "turn_start",
    }), { written: false, reason: "duplicate_event" });

    const concurrent = await Promise.all(Array.from({ length: 8 }, () => recordCodexTraceEvent({
      memoraxCodeHome: root,
      eventId: "evt-concurrent-idempotent",
      traceContext: context,
      type: "turn_end",
    })));
    assert.equal(concurrent.filter((result) => result.written).length, 1);
    assert.equal(
      concurrent.filter((result) => !result.written && result.reason === "duplicate_event").length,
      7,
    );

    const events = (await readFile(eventsPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(events.map((event) => event.event_id), [
      "evt-existing-idempotent",
      "evt-concurrent-idempotent",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("trace store repairs incomplete JSONL tails without dropping complete records", async (t) => {
  const existingEvent = { event_id: "evt-existing", type: "turn_start" };
  const cases = [
    {
      name: "incomplete tail after a complete record",
      initial: `${JSON.stringify(existingEvent)}\n{"event_id":"broken","payload":"${"x".repeat(20_000)}`,
      expectedEventIds: ["evt-existing", "evt-after-repair"],
    },
    {
      name: "file containing only an incomplete fragment",
      initial: "{\"event_id\":\"broken\"",
      expectedEventIds: ["evt-after-repair"],
    },
    {
      name: "complete record without a trailing newline",
      initial: JSON.stringify(existingEvent),
      expectedEventIds: ["evt-existing", "evt-after-repair"],
    },
  ];

  for (const { name, initial, expectedEventIds } of cases) {
    await t.test(name, async () => {
      const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-trace-tail-repair-"));
      try {
        const context = traceContextFromHookBody({ session_id: `session-${name}` });
        const eventsPath = tracePaths(root).eventsJsonl(context.sessionId);
        await mkdir(dirname(eventsPath), { recursive: true });
        await writeFile(eventsPath, initial, "utf8");

        await recordCodexTraceEvent({
          memoraxCodeHome: root,
          eventId: "evt-after-repair",
          traceContext: context,
          type: "turn_end",
          now: () => new Date("2026-07-09T00:00:01.000Z"),
        });

        const raw = await readFile(eventsPath, "utf8");
        assert.equal(raw.endsWith("\n"), true);
        const events = raw.trimEnd().split("\n").map((line) => JSON.parse(line));
        assert.deepEqual(events.map((event) => event.event_id), expectedEventIds);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("trace store serializes concurrent appends while repairing an incomplete tail", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-trace-tail-race-"));
  try {
    const context = traceContextFromHookBody({ session_id: "session-tail-race" });
    const eventsPath = tracePaths(root).eventsJsonl(context.sessionId);
    await mkdir(dirname(eventsPath), { recursive: true });
    await writeFile(eventsPath, "{\"event_id\":\"broken\"", "utf8");

    const eventIds = Array.from({ length: 16 }, (_, index) => `evt-concurrent-${index}`);
    await Promise.all(eventIds.map((eventId, index) => recordCodexTraceEvent({
      memoraxCodeHome: root,
      eventId,
      traceContext: context,
      type: "memory_retrieve",
      request: { index },
      now: () => new Date("2026-07-09T00:00:01.000Z"),
    })));

    const raw = await readFile(eventsPath, "utf8");
    const events = raw.trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events.map((event) => event.event_id).sort(), eventIds.sort());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("trace store rejects reserved dot session path segments", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-trace-dot-segment-"));
  try {
    const paths = tracePaths(root);
    for (const sessionId of [".", ".."]) {
      const sessionDir = paths.sessionDir(sessionId);
      const sessionRelative = relative(paths.sessionsRoot, sessionDir);
      assert.notEqual(sessionRelative, "");
      assert.equal(sessionRelative.startsWith(".."), false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("trace path segments rewrite only Windows-illegal names", () => {
  const rewritten = [
    "CON",
    "con",
    "PRN",
    "AUX",
    "NUL",
    "NUL.txt",
    "COM1",
    "com9.log",
    "LPT1",
    "lpt9.backup",
    "name.",
    "name...",
    "...",
  ];
  for (const value of rewritten) {
    const segment = sanitizeTracePathSegment(value, "win32");
    assert.match(segment, /^_win_/);
    assert.doesNotMatch(segment, /[. ]$/);
    assert.doesNotMatch(segment, /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i);
    assert.equal(segment, sanitizeTracePathSegment(value, "win32"));
  }

  assert.notEqual(
    sanitizeTracePathSegment("CON", "win32").toLowerCase(),
    sanitizeTracePathSegment("con", "win32").toLowerCase(),
  );
  assert.deepEqual(
    ["CONSOLE", "NUL-device", "COM0", "COM10", "LPT0", "LPT10", "name.txt"]
      .map((value) => sanitizeTracePathSegment(value, "win32")),
    ["CONSOLE", "NUL-device", "COM0", "COM10", "LPT0", "LPT10", "name.txt"],
  );
  assert.equal(sanitizeTracePathSegment("a:b", "win32"), "a_b");
  assert.equal(sanitizeTracePathSegment("name ", "win32"), "name");
});

test("trace path segments preserve existing macOS mappings", () => {
  const cases = new Map([
    ["CON", "CON"],
    ["NUL.txt", "NUL.txt"],
    ["COM1", "COM1"],
    ["name.", "name."],
    ["name ", "name"],
    ["a:b", "a_b"],
    [".", "session"],
    ["..", "session"],
  ]);
  for (const [value, expected] of cases) {
    assert.equal(sanitizeTracePathSegment(value, "darwin"), expected);
  }
});

test("trace store writes one max_file_bytes warning across concurrent writers and later retries", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-trace-max-file-race-"));
  try {
    const context = traceContextFromHookBody({ session_id: "session-max-file-race" });
    const sessionDir = tracePaths(root).sessionDir(context.sessionId);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(join(sessionDir, "events.jsonl"), "already-too-large\n", "utf8");
    const config = {
      enabled: true,
      captureContent: true,
      retentionDays: 7,
      maxEventChars: 20_000,
      maxFileBytes: 1,
    };

    const results = await Promise.all(Array.from({ length: 8 }, (_, index) => recordCodexTraceEvent({
      memoraxCodeHome: root,
      config,
      traceContext: context,
      type: "memory_retrieve",
      source: "memory_cli",
      operation: "query",
      ok: true,
      request: { query: `too large ${index}` },
      now: () => new Date("2026-07-09T00:05:00.000Z"),
    })));

    for (const result of results) {
      assert.deepEqual(result, { written: false, reason: "max_file_bytes" });
    }
    const afterConcurrent = await readFile(join(sessionDir, "events.jsonl"), "utf8");
    const lines = afterConcurrent.trim().split(/\r?\n/);
    const warnings = lines.map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return undefined;
      }
    }).filter((event) => event?.type === "trace_warning");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].operation, "max_file_bytes");
    assert.equal(warnings[0].ok, false);

    const retry = await recordCodexTraceEvent({
      memoraxCodeHome: root,
      config,
      traceContext: context,
      type: "memory_retrieve",
      source: "memory_cli",
      operation: "query",
      ok: true,
      request: { query: "should not be written again" },
      now: () => new Date("2026-07-09T00:06:00.000Z"),
    });
    assert.deepEqual(retry, { written: false, reason: "max_file_bytes" });

    assert.equal(await readFile(join(sessionDir, "events.jsonl"), "utf8"), afterConcurrent);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("current turn bridge remains available with tracing disabled and respects stale contracts", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-current-turn-"));
  try {
    const context = traceContextFromHookBody({
      session_id: "session-current",
      turn_id: "turn-current",
    }, "2026-07-09T00:00:00.000Z");

    await writeFile(join(root, "config.toml"), "[trace.codex]\nenabled = false\n", "utf8");

    assert.deepEqual(await writeCurrentCodexTurn(context, {
      memoraxCodeHome: root,
      now: () => new Date("2026-07-09T00:00:00.000Z"),
    }), { written: true });
    assert.deepEqual(await recordCodexTraceEvent({
      memoraxCodeHome: root,
      traceContext: context,
      type: "turn_start",
      request: { prompt: "disabled trace must not persist this content" },
    }), { written: false, reason: "disabled" });
    await assert.rejects(stat(tracePaths(root).eventsJsonl(context.sessionId)), { code: "ENOENT" });
    await assert.rejects(stat(tracePaths(root).traceJson(context.sessionId)), { code: "ENOENT" });

    const fresh = await readCurrentCodexTurn({
      memoraxCodeHome: root,
      now: () => new Date("2026-07-09T00:29:00.000Z"),
    });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.source, "global");
    assert.equal(fresh.traceContext.sessionId, "session-current");
    assert.equal(fresh.traceContext.contextOrigin, "current-turn-file");

    const stale = await readCurrentCodexTurn({
      memoraxCodeHome: root,
      now: () => new Date("2026-07-09T00:31:00.000Z"),
    });
    assert.deepEqual(stale, { ok: false, reason: "stale", source: "global" });

    const staleForTraceReconciliation = await readCurrentCodexTurn({
      memoraxCodeHome: root,
      allowStale: true,
      now: () => new Date("2026-07-10T00:00:00.000Z"),
    });
    assert.equal(staleForTraceReconciliation.ok, true);
    assert.equal(staleForTraceReconciliation.source, "global");
    assert.equal(staleForTraceReconciliation.traceContext.turnId, "turn-current");

    await writeFile(tracePaths(root).currentTurnPath, JSON.stringify({
      schema_version: "1",
      trace: {
        client: "codex",
        session_id: "session-invalid-current",
      },
    }), "utf8");
    assert.deepEqual(await readCurrentCodexTurn({ memoraxCodeHome: root }), { ok: false, reason: "invalid", source: "global" });

    await writeFile(tracePaths(root).currentTurnPath, JSON.stringify({
      schema_version: "1",
      trace: {
        client: "unsupported-client",
        session_id: "session-invalid-client",
        captured_at: "2026-07-09T00:00:00.000Z",
      },
    }), "utf8");
    assert.deepEqual(await readCurrentCodexTurn({ memoraxCodeHome: root }), { ok: false, reason: "invalid", source: "global" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("current turn bridge reads session-scoped turns before global current turn", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-current-turn-session-scoped-"));
  try {
    await writeCurrentCodexTurn(traceContextFromHookBody({
      session_id: "session-a",
      turn_id: "turn-a",
    }), {
      memoraxCodeHome: root,
      now: () => new Date("2026-07-09T00:00:00.000Z"),
    });
    await writeCurrentCodexTurn(traceContextFromHookBody({
      session_id: "session-b",
      turn_id: "turn-b",
    }), {
      memoraxCodeHome: root,
      now: () => new Date("2026-07-09T00:01:00.000Z"),
    });

    await writeFile(join(root, "config.toml"), "[trace.codex]\nenabled = false\n", "utf8");

    const sessionA = await readCurrentCodexTurn({
      memoraxCodeHome: root,
      expectedSessionId: "session-a",
      now: () => new Date("2026-07-09T00:02:00.000Z"),
    });

    assert.equal(sessionA.ok, true);
    assert.equal(sessionA.source, "session");
    assert.equal(sessionA.traceContext.sessionId, "session-a");
    assert.equal(sessionA.traceContext.turnId, "turn-a");

    const missing = await readCurrentCodexTurn({
      memoraxCodeHome: root,
      expectedSessionId: "session-missing",
      now: () => new Date("2026-07-09T00:02:00.000Z"),
    });

    assert.deepEqual(missing, { ok: false, reason: "session_mismatch", source: "global" });

    await writeFile(tracePaths(root).sessionCurrentTurnPath("session-a"), JSON.stringify({
      schema_version: "1",
      turn_state: "open",
      trace: {
        client: "codex",
        session_id: "session-b",
        turn_id: "turn-wrong",
        context_origin: "codex-hook-body",
        captured_at: "2026-07-09T00:02:00.000Z",
      },
    }), "utf8");

    const mismatched = await readCurrentCodexTurn({
      memoraxCodeHome: root,
      expectedSessionId: "session-a",
      now: () => new Date("2026-07-09T00:03:00.000Z"),
    });

    assert.deepEqual(mismatched, { ok: false, reason: "session_mismatch", source: "session" });

    await rm(tracePaths(root).sessionCurrentTurnPath("session-b"));
    for (const read of [readCurrentTraceTurn, readOpenTraceTurn]) {
      const global = await read({
        client: "codex",
        memoraxCodeHome: root,
        expectedSessionId: "session-b",
        now: () => new Date("2026-07-09T00:02:00.000Z"),
      });
      assert.equal(global.ok, true);
      assert.equal(global.source, "global");
      assert.equal(global.traceContext.turnId, "turn-b");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("current turn readers report failures at their source and stop at an existing session record", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-current-turn-read-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = "fixture-session";
  const now = () => new Date("2026-07-09T01:00:00.000Z");
  const staleTime = "2026-07-09T00:00:00.000Z";
  const trace = { client: "codex", session_id: sessionId, turn_id: "fixture-turn", captured_at: now().toISOString() };
  const record = (fields = {}, turnState = "open") =>
    JSON.stringify({ schema_version: "1", turn_state: turnState, trace: { ...trace, ...fields } });
  const cases = [
    ["truncated JSON", "corrupt_json", "{"],
    ["directory", "unreadable"],
    ["invalid schema", "invalid", "{}"],
    ["invalid timestamp", "invalid", record({ captured_at: "invalid" })],
    ["wrong client", "invalid", record({ client: "claude" })],
    ["numeric cwd", "invalid", record({ cwd: 2 })],
    ["blank cwd", "invalid", record({ cwd: " " })],
    ["relative cwd", "invalid", record({ cwd: "." })],
    ["relative nested cwd", "invalid", record({ cwd: "sub/dir" })],
    ["leading space in cwd", "invalid", record({ cwd: `  ${root}` })],
    ["NUL in cwd", "invalid", record({ cwd: `${root}\0tail` })],
    ["numeric workspace kind", "invalid", record({ workspace_kind: 2 })],
    ["numeric legacy workspace kind", "invalid", record({ workspaceKind: 2 })],
    ["numeric turn ID", "invalid", record({ turn_id: 2 })],
    ["numeric legacy turn ID", "invalid", record({ turn_id: undefined, turnId: 2 })],
    ["conflicting session aliases", "invalid", record({ sessionId: "other-fixture" })],
    ["conflicting turn aliases", "invalid", record({ turnId: "other-turn" })],
    ["conflicting workspace aliases", "invalid", record({ workspace_kind: "project", workspaceKind: "projectless" })],
    ["conflicting timestamp aliases", "invalid", record({ capturedAt: staleTime })],
    ["invalid state on an old record", "invalid", record({ captured_at: staleTime }, "unknown")],
    ["wrong session", "session_mismatch", record({ session_id: "other-fixture" })],
    ["wrong session on an old record", "session_mismatch", record({ session_id: "other-fixture", captured_at: staleTime })],
    ["expired", "stale", record({ captured_at: staleTime })],
  ];
  for (const source of ["session", "global"]) {
    const sourceCases = source === "global" ? [...cases, ["missing", "missing"]] : cases;
    for (const [name, reason, content] of sourceCases) {
      await t.test(`${source} ${name}`, async () => {
        const home = join(root, source, name);
        const paths = tracePaths(home);
        const path = source === "session" ? paths.sessionCurrentTurnPath(sessionId) : paths.currentTurnPath;
        await mkdir(dirname(path), { recursive: true });
        if (source === "session") await writeFile(paths.currentTurnPath, record({ turn_id: "global-fixture" }));
        if (reason === "unreadable") await mkdir(path);
        if (content !== undefined) await writeFile(path, content);
        for (const read of [readCurrentTraceTurn, readOpenTraceTurn]) {
          const options = { client: "codex", memoraxCodeHome: home, expectedSessionId: sessionId, now };
          assert.deepEqual(await read(options), { ok: false, reason, source }, read.name);
          if (reason === "stale") {
            const allowed = await read({ ...options, allowStale: true });
            assert.equal(allowed.ok, true);
            assert.equal(allowed.source, source);
            assert.equal(allowed.traceContext.turnId, "fixture-turn");
          }
        }
      });
    }
  }
});

test("current turn readers preserve legacy and optional fields and native workspace paths", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-current-turn-fields-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = "fixture-session";
  const capturedAt = "2026-07-09T01:00:00.000Z";
  const cwd = join(root, "workspace ");
  await mkdir(cwd);
  for (const [client, fields, turnId, workspaceKind, expectedCwd] of [
    ["codex", {}, undefined, undefined, undefined],
    ["codex", { turnId: "legacy-turn", workspaceKind: "projectless" }, "legacy-turn", "projectless", undefined],
    ["cursor", { cwd, turn_id: "fixture-turn" }, "fixture-turn", undefined, cwd],
    ["qoder", { cwd, turn_id: "fixture-turn" }, "fixture-turn", undefined, cwd],
  ]) {
    const paths = clientTracePaths(client, root);
    await mkdir(paths.sessionDir(sessionId), { recursive: true });
    await writeFile(paths.sessionCurrentTurnPath(sessionId), JSON.stringify({
      schema_version: "1", turn_state: "open", trace: { client, sessionId, capturedAt, ...fields },
    }));
    const current = await readCurrentTraceTurn({ client, memoraxCodeHome: root, expectedSessionId: sessionId, now: () => new Date(capturedAt) });
    assert.equal(current.ok, true);
    assert.equal(current.source, "session");
    assert.equal(current.traceContext.turnId, turnId);
    assert.equal(current.traceContext.workspaceKind, workspaceKind);
    assert.equal(current.traceContext.cwd, expectedCwd);
  }
});

test("global and session current turns publish complete replacements during concurrent reads", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-current-turn-publish-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessionId = "publication-session";
  const options = { memoraxCodeHome: home };
  const contexts = ["initial", "first", "second"].map((id) => traceContextFromHookBody({
    session_id: sessionId, turn_id: id, request_id: `request-${id}`,
  }));
  await writeCurrentCodexTurn(contexts[0], options);
  const paths = tracePaths(home);
  const files = [paths.currentTurnPath, paths.sessionCurrentTurnPath(sessionId)];
  const original = await Promise.all(files.map((file) => readFile(file, "utf8")));
  const handles = await Promise.all(files.map((file) => open(file, "r")));
  async function update() {
    assert.deepEqual(await markCurrentCodexTurnOutcome(contexts[0], "completed", options), { updated: true });
    for (let i = 0; i < 32; i += 1) {
      const context = contexts[1 + i % 2];
      assert.deepEqual(await writeCurrentCodexTurn(context, options), { written: true });
      assert.deepEqual(await markCurrentCodexTurnOutcome(context, "completed", options), { updated: true });
    }
    assert.deepEqual(await markCurrentCodexTurnOutcome(contexts[0], "interrupted", options),
      { updated: false, reason: "not_current_turn" });
  }
  async function read(source) {
    for (let i = 0; i < 96; i += 1) {
      const current = await readCurrentTraceTurn({ ...options, client: "codex", expectedSessionId: source === "session" ? sessionId : undefined });
      assert.equal(current.ok, true, JSON.stringify(current));
      assert.equal(current.source, source);
      const { turnId, requestId } = current.traceContext;
      assert.ok(contexts.some((context) => context.turnId === turnId && context.requestId === requestId));
    }
  }
  try {
    const results = await Promise.allSettled([update(), read("global"), read("session")]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
    // Readers that opened before a terminal or open publication retain the original bytes.
    assert.deepEqual(await Promise.all(handles.map((handle) => handle.readFile("utf8"))), original);
  } finally {
    await Promise.all(handles.map((handle) => handle.close()));
  }
});

test("current turn bridge preserves recent context after closing rollout reconciliation", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-current-turn-state-"));
  try {
    const context = traceContextFromHookBody({
      session_id: "session-state",
      turn_id: "turn-state",
    }, "2026-07-09T00:00:00.000Z");
    await writeCurrentCodexTurn(context, {
      memoraxCodeHome: root,
      now: () => new Date("2026-07-09T00:00:00.000Z"),
    });

    const paths = tracePaths(root);
    const openGlobal = JSON.parse(await readFile(paths.currentTurnPath, "utf8"));
    const openScoped = JSON.parse(await readFile(paths.sessionCurrentTurnPath("session-state"), "utf8"));
    assert.equal(openGlobal.turn_state, "open");
    assert.equal(openScoped.turn_state, "open");
    const open = await readOpenCodexTurn({
      memoraxCodeHome: root,
      expectedSessionId: "session-state",
      now: () => new Date("2026-07-09T00:01:00.000Z"),
    });
    assert.equal(open.ok, true);
    assert.equal(open.source, "session");

    await writeFile(join(root, "config.toml"), "[trace.codex]\nenabled = false\n", "utf8");
    assert.deepEqual(await markCurrentCodexTurnOutcome(context, "completed", {
      memoraxCodeHome: root,
    }), { updated: true });

    for (const [expectedSessionId, source] of [["session-state", "session"], [undefined, "global"]]) {
      const options = { memoraxCodeHome: root, expectedSessionId, now: () => new Date("2026-07-09T00:06:00.000Z") };
      const recent = await readCurrentCodexTurn(options);
      assert.equal(recent.ok, true);
      assert.equal(recent.source, source);
      assert.equal(recent.traceContext.turnId, "turn-state");
      assert.deepEqual(await readOpenCodexTurn(options), { ok: false, reason: "closed", outcome: "completed", source });
    }

    const closedGlobal = JSON.parse(await readFile(paths.currentTurnPath, "utf8"));
    const closedScoped = JSON.parse(await readFile(paths.sessionCurrentTurnPath("session-state"), "utf8"));
    assert.equal(closedGlobal.turn_state, "completed");
    assert.equal(closedScoped.turn_state, "completed");

    const otherTurn = traceContextFromHookBody({
      session_id: "session-state",
      turn_id: "turn-other",
    });
    assert.deepEqual(await markCurrentCodexTurnOutcome(otherTurn, "completed", {
      memoraxCodeHome: root,
    }), { updated: false, reason: "not_current_turn" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Backend startup prunes expired client-qualified trace sessions", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-trace-retention-"));
  let server;
  try {
    await writeFile(join(root, "config.toml"), [
      "[trace.codex]",
      "enabled = false",
      "retention_days = 1",
      "",
      "[trace.claude]",
      "retention_days = 1",
      "",
      "[trace.dsh]",
      "retention_days = 1",
      "",
    ].join("\n"), "utf8");
    const oldCodexDir = tracePaths(root).sessionDir("old-session");
    const freshCodexDir = tracePaths(root).sessionDir("fresh-session");
    const oldClaudeDir = claudeTracePaths(root).sessionDir("old-session");
    const freshClaudeDir = claudeTracePaths(root).sessionDir("fresh-session");
    const oldDshDir = dshTracePaths(root).sessionDir("old-session");
    const freshDshDir = dshTracePaths(root).sessionDir("fresh-session");
    for (const directory of [
      oldCodexDir,
      freshCodexDir,
      oldClaudeDir,
      freshClaudeDir,
      oldDshDir,
      freshDshDir,
    ]) {
      await mkdir(directory, { recursive: true });
      const filename = directory === oldCodexDir || directory === freshCodexDir ? ".current-turn.json" : "events.jsonl";
      await writeFile(join(directory, filename), "{}\n", "utf8");
    }
    const oldTime = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    for (const directory of [oldCodexDir, oldClaudeDir, oldDshDir]) {
      await utimes(directory, oldTime, oldTime);
      const filename = directory === oldCodexDir ? ".current-turn.json" : "events.jsonl";
      await utimes(join(directory, filename), oldTime, oldTime);
    }

    server = createBackendServer(createBackendState("127.0.0.1", {
      sessionHome: root,
    }));
    await listen(server);

    await Promise.all([
      waitForMissing(oldCodexDir),
      waitForMissing(oldClaudeDir),
      waitForMissing(oldDshDir),
    ]);
    await stat(freshCodexDir);
    await stat(freshClaudeDir);
    await stat(freshDshDir);
  } finally {
    if (server) await closeServer(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("retention keeps fresh trace or current-turn files even when directory mtime is old", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-trace-retention-active-"));
  try {
    await writeFile(join(root, "config.toml"), [
      "[trace.codex]",
      "retention_days = 1",
      "",
    ].join("\n"), "utf8");
    const sessionDir = tracePaths(root).sessionDir("active-session");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(join(sessionDir, "trace.json"), JSON.stringify({
      schema_version: "1",
      client: "codex",
      session_id: "active-session",
      created_at: "2026-07-07T00:00:00.000Z",
      updated_at: new Date().toISOString(),
    }), "utf8");
    await writeFile(join(sessionDir, "events.jsonl"), "{}\n", "utf8");
    const oldTime = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    await utimes(sessionDir, oldTime, oldTime);
    const currentPaths = ["active-current", "expired-current"].map((sessionId) => tracePaths(root).sessionDir(sessionId));
    for (const directory of currentPaths) {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, ".current-turn.json"), "{}\n", "utf8");
      await utimes(directory, oldTime, oldTime);
    }
    await utimes(join(currentPaths[1], ".current-turn.json"), oldTime, oldTime);

    await pruneExpiredCodexTraceSessions({ memoraxCodeHome: root });

    await stat(sessionDir);
    await stat(currentPaths[0]);
    await assert.rejects(stat(currentPaths[1]), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("event and current-turn writes honor cross-process retention debounce markers", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-trace-retention-debounce-"));
  const now = new Date("2026-07-09T00:00:00.000Z");
  const oldTime = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
  try {
    for (const [hasMarker, enabled] of [[true, true], [false, true], [true, false], [false, false]]) {
      const home = join(root, `${enabled ? "events" : "current"}-${hasMarker ? "fresh-marker" : "no-marker"}`);
      const paths = tracePaths(home);
      const oldDir = paths.sessionDir("old-session");
      const oldState = enabled ? paths.eventsJsonl("old-session") : paths.sessionCurrentTurnPath("old-session");
      await mkdir(oldDir, { recursive: true });
      await writeFile(oldState, "{}\n", "utf8");
      await utimes(oldState, oldTime, oldTime);
      await utimes(oldDir, oldTime, oldTime);
      if (hasMarker) {
        const markerPath = join(paths.root, ".retention-cleanup.json");
        await writeFile(markerPath, JSON.stringify({ cleaned_at: now.toISOString() }), "utf8");
        await utimes(markerPath, now, now);
      }

      const options = {
        memoraxCodeHome: home,
        config: {
          enabled,
          captureContent: true,
          retentionDays: 1,
          maxEventChars: 20_000,
          maxFileBytes: 52_428_800,
        },
        now: () => now,
      };
      const context = traceContextFromHookBody({ session_id: "new-session", turn_id: "new-turn" });
      const result = enabled ? await recordCodexTraceEvent({
        ...options,
        traceContext: context,
        type: "memory_retrieve",
        source: "memory_cli",
        operation: "query",
        ok: true,
        request: { query: "do not scan every CLI append" },
      }) : await writeCurrentCodexTurn(context, options);

      assert.deepEqual(result, enabled ? { written: true, path: paths.eventsJsonl("new-session") } : { written: true });
      if (!enabled) {
        await assert.rejects(stat(paths.eventsJsonl("new-session")), { code: "ENOENT" });
        await assert.rejects(stat(paths.traceJson("new-session")), { code: "ENOENT" });
      }
      if (hasMarker) {
        assert.equal(await readFile(oldState, "utf8"), "{}\n");
      } else {
        await assert.rejects(stat(oldDir), { code: "ENOENT" });
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

async function closeServer(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function waitForMissing(path) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await stat(path);
    } catch {
      return;
    }
    await delay(20);
  }
  assert.fail(`Expected path to be pruned: ${path}`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
