import { realpath } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseAntigravityTurnId } from "../../../../memorax-code-adapter-common/src/clients/antigravity-turn-id.mjs";
import { createHarnessMemoryRuntime, type HarnessMemoryRuntimeOptions } from "../../memory/harness-runtime.js";
import type { AntigravityTurnStartCommand, AntigravityWritebackCommand, MemoryHookTurnStartResult } from "../../memory/hook-command.js";
import type { MemoryTurnState } from "../../memory/turn-coordinator.js";
import { traceContextFromAntigravityHookBody, type TraceContext } from "../../trace/context.js";
import { markCurrentTraceTurnOutcome, recordTraceEvent, traceTurnEventId } from "../../trace/store.js";
import { readAntigravityTranscriptTurn } from "./transcript-turn.js";

export type AntigravityMemoryHookWritebackResult =
  | { ok: true; scheduled: true }
  | { ok: true; scheduled: false; reason: string };

type Turn = {
  command: AntigravityTurnStartCommand; metadata: MemoryTurnState; stepIndex: number;
  outcome?: "completed" | "interrupted";
};
type Session = { current: Turn };
type RuntimeOptions = HarnessMemoryRuntimeOptions & { transcriptReadAttempts?: number; transcriptRetryDelayMs?: number };

export function createAntigravityMemoryHookRuntime(options: RuntimeOptions = {}) {
  const now = options.now ?? Date.now;
  const memory = createHarnessMemoryRuntime({
    client: "antigravity", writebackSource: "antigravity_hook_writeback",
    diagnosticPrefix: "antigravity_memory", traceFailureEvent: "antigravity_trace.write_failed",
    turnStartTraceSource: "antigravity-hook",
  }, options);
  const sessions = new Map<string, Session>();
  const operations = new Map<string, Promise<unknown>>();
  const limit = options.maxEntries && options.maxEntries > 0 ? options.maxEntries : 256;
  let closed = false;

  function sessionFor(sessionId: string) {
    const session = sessions.get(sessionId);
    if (session) {
      sessions.delete(sessionId);
      sessions.set(sessionId, session);
    }
    return session;
  }

  function serial<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = operations.get(sessionId) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(operation);
    operations.set(sessionId, pending);
    void pending.finally(() => {
      if (operations.get(sessionId) === pending) operations.delete(sessionId);
    }).catch(() => {});
    return pending;
  }

  async function trace(operation: Promise<unknown>) {
    try { await operation; }
    catch { options.diagnosticLogger?.("antigravity_trace.write_failed", { reason: "trace_write_failed" }); }
  }

  async function endTurn(context: TraceContext | undefined, outcome: "completed" | "interrupted") {
    await trace(recordTraceEvent({
      eventId: traceTurnEventId(context, "turn_end"),
      memoraxCodeHome: options.memoraxCodeHome, env: options.env, traceContext: context,
      type: "turn_end", source: "antigravity-hook", operation: "writeback", ok: true, outcome,
    }));
    await trace(markCurrentTraceTurnOutcome(context, outcome, {
      client: "antigravity", memoraxCodeHome: options.memoraxCodeHome, env: options.env,
      now: () => new Date(now()),
    }));
  }

  function skipped(command: AntigravityWritebackCommand, reason: string, metadataDisposition = "retained"): AntigravityMemoryHookWritebackResult {
    options.diagnosticLogger?.("antigravity_memory.writeback", {
      sessionId: command.sessionId, turnId: command.turnId, scheduled: false, reason, metadataDisposition,
    });
    return { ok: true, scheduled: false, reason };
  }

  return {
    recordTurnStart(command: AntigravityTurnStartCommand): Promise<MemoryHookTurnStartResult & { recorded: boolean; reason?: string }> {
      return serial(command.sessionId, async () => {
        if (closed) return { ok: true, recorded: false, reason: "runtime_closed" };
        const identity = parseAntigravityTurnId(command.turnId, command.prompt);
        if (!identity) return { ok: true, recorded: false, reason: "turn_metadata_mismatch" };
        const session = sessionFor(command.sessionId);
        const previous = session?.current;
        if (previous?.command.turnId === command.turnId) {
          const same = command.prompt === previous.command.prompt && command.transcriptPath === previous.command.transcriptPath
            && await sameWorkspace(previous.command, command);
          return same ? { ok: true, recorded: !previous.outcome } : { ok: true, recorded: false, reason: "turn_metadata_mismatch" };
        }
        // The transcript's monotonic step index also excludes an out-of-order
        // arrival whose ID was never seen (or whose digest was changed).
        if (session && identity.stepIndex <= session.current.stepIndex) {
          return { ok: true, recorded: false, reason: "turn_already_observed" };
        }
        // Validate workspace scope before superseding the prior turn or
        // publishing a new operational CLI bridge record, so a cross-repository
        // turn cannot overwrite the session's bound scope for memorax-cli.
        const repositoryMemory = await memory.resolveRepositoryMemory({
          sessionId: command.sessionId,
          cwd: command.cwd,
          workspaceKind: command.workspaceKind,
        });
        if (!repositoryMemory.ok && repositoryMemory.reason !== "config_missing") {
          options.diagnosticLogger?.("antigravity_memory.turn_start", {
            sessionId: command.sessionId,
            turnId: command.turnId,
            recorded: false,
            workspaceScopeReason: repositoryMemory.reason,
          });
          return { ok: true, recorded: false, reason: repositoryMemory.reason };
        }
        if (previous && !previous.outcome) {
          memory.turnCoordinator.discardTurn(previous.metadata, "superseded");
          previous.outcome = "interrupted";
          await endTurn(previous.metadata.traceContext, "interrupted");
          options.diagnosticLogger?.("antigravity_memory.turn_discarded", {
            sessionId: command.sessionId, turnId: previous.command.turnId, reason: "superseded", metadataDisposition: "discarded",
          });
        }
        const createdAt = now();
        const traceContext = traceContextFromAntigravityHookBody(command, new Date(createdAt).toISOString());
        const result = await memory.recordTurnStart({
          sessionId: command.sessionId, clientTurnId: command.turnId, cwd: command.cwd, workspaceKind: command.workspaceKind,
          transcriptPath: command.transcriptPath, createdAt, traceContext, prompt: command.prompt, repositoryMemory,
          onTurnRegistered(metadata) {
            sessions.delete(command.sessionId);
            sessions.set(command.sessionId, { current: { command, metadata, stepIndex: identity.stepIndex } });
            if (sessions.size > limit) sessions.delete(sessions.keys().next().value!);
          },
        });
        return { ...result, recorded: true };
      });
    },

    writeback(command: AntigravityWritebackCommand): Promise<AntigravityMemoryHookWritebackResult> {
      return serial(command.sessionId, async () => {
        if (closed) return skipped(command, "runtime_closed");
        const turn = sessionFor(command.sessionId)?.current;
        if (!turn) return skipped(command, "turn_metadata_missing", "absent");
        if (command.turnId !== turn.command.turnId || command.transcriptPath !== turn.command.transcriptPath) {
          return skipped(command, "turn_metadata_mismatch");
        }
        if (!await sameWorkspace(turn.command, command)) return skipped(command, "workspace_scope_mismatch");
        if (turn.outcome) return skipped(command, turn.outcome === "completed" ? "already_accepted_locally" : "interrupted", "absent");
        const traceContext = turn.metadata.traceContext;
        if (command.status === "aborted") {
          memory.turnCoordinator.discardTurn(turn.metadata, "interrupted");
          turn.outcome = "interrupted";
          await endTurn(traceContext, "interrupted");
          return skipped(command, "interrupted", "discarded");
        }

        // A Stop can precede the last native log flush. Identity and format
        // errors are terminal; only incomplete or changing reads are retried.
        const attempts = options.transcriptReadAttempts ?? 4;
        let native = await readAntigravityTranscriptTurn(command);
        for (let n = 1; !closed && !native.ok && n < attempts; n++) {
          if (!["turn_incomplete", "assistant_message_missing", "transcript_changed"].includes(native.reason)) break;
          await delay(options.transcriptRetryDelayMs ?? 50);
          native = await readAntigravityTranscriptTurn(command);
        }
        if (closed) return skipped(command, "runtime_closed");
        if (!native.ok) return skipped(command, native.reason);
        if (native.turn.userPrompt !== turn.command.prompt) return skipped(command, "turn_prompt_mismatch");
        const result = await memory.completeTurn({
          sessionId: command.sessionId, clientTurnId: command.turnId, metadata: turn.metadata, traceContext,
          userText: native.turn.userPrompt, assistantText: native.turn.assistantReply,
          userTimestamp: native.turn.userTimestamp, assistantTimestamp: native.turn.assistantTimestamp,
          resolveRepositoryMemory: () => memory.resolveRepositoryMemory({
            sessionId: command.sessionId, cwd: command.cwd, workspaceKind: command.workspaceKind, requireBoundScope: true,
          }),
        });
        if (!result.scheduled) return skipped(command, result.reason, result.metadataDisposition);
        turn.outcome = "completed";
        await trace(recordTraceEvent({
          eventId: traceTurnEventId(traceContext, "turn_materialized"),
          memoraxCodeHome: options.memoraxCodeHome, env: options.env, traceContext,
          type: "turn_materialized", source: "antigravity-hook", operation: "writeback", ok: true,
          request: { prompt: native.turn.userPrompt }, response: { assistant: native.turn.assistantReply },
        }));
        await endTurn(traceContext, "completed");
        options.diagnosticLogger?.("antigravity_memory.writeback", {
          sessionId: command.sessionId, turnId: command.turnId, scheduled: true,
          metadataDisposition: result.metadataDisposition, contentSource: "antigravity_transcript",
        });
        return { ok: true, scheduled: true };
      });
    },
    size() { return memory.size(); },
    close() { closed = true; sessions.clear(); memory.close(); },
  };
}

async function sameWorkspace(start: AntigravityTurnStartCommand, other: AntigravityTurnStartCommand | AntigravityWritebackCommand) {
  if (start.workspaceKind === "projectless" || other.workspaceKind === "projectless") {
    return start.workspaceKind === other.workspaceKind && start.cwd === undefined && other.cwd === undefined;
  }
  if (!start.cwd || !other.cwd) return false;
  try {
    const [a, b] = await Promise.all([realpath(start.cwd), realpath(other.cwd)]);
    return a === b;
  } catch { return false; }
}
