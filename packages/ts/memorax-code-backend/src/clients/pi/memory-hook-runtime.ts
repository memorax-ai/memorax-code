import { realpath } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parsePiTurnId } from "../../../../memorax-code-adapter-common/src/clients/pi-turn-id.mjs";
import { createHarnessMemoryRuntime, type HarnessMemoryRuntimeOptions } from "../../memory/harness-runtime.js";
import type { MemoryHookTurnStartResult, PiTurnStartCommand, PiWritebackCommand } from "../../memory/hook-command.js";
import type { MemoryTurnState } from "../../memory/turn-coordinator.js";
import { traceContextFromPiHookBody } from "../../trace/context.js";
import { markCurrentTraceTurnOutcome, recordTraceEvent, traceTurnEventId } from "../../trace/store.js";
import { readPiSessionTurn } from "./session-turn.js";

export type PiMemoryHookWritebackResult =
  | { ok: true; scheduled: true }
  | { ok: true; scheduled: false; reason: string };

type Turn = {
  command: PiTurnStartCommand; observedAtMs: number; metadata: MemoryTurnState;
  outcome?: "completed" | "interrupted";
};
type Session = { current: Turn; retiredTurnIds: Set<string> };

const MAX_RETIRED_TURN_IDS = 256;
const RETRYABLE_NATIVE_REASONS = new Set(["transcript_changed", "turn_not_found", "turn_incomplete"]);

type RuntimeOptions = HarnessMemoryRuntimeOptions & { transcriptReadAttempts?: number; transcriptRetryDelayMs?: number };

export function createPiMemoryHookRuntime(options: RuntimeOptions = {}) {
  const now = options.now ?? Date.now;
  const traceOptions = { memoraxCodeHome: options.memoraxCodeHome, env: options.env };
  const memory = createHarnessMemoryRuntime({
    client: "pi", writebackSource: "pi_hook_writeback", diagnosticPrefix: "pi_memory",
    traceFailureEvent: "pi_trace.write_failed", turnStartTraceSource: "pi-extension",
  }, options);
  const sessions = new Map<string, Session>();
  const operations = new Map<string, Promise<unknown>>();
  const limit = options.maxEntries && options.maxEntries > 0 ? options.maxEntries : 256;
  let closed = false;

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
    catch { options.diagnosticLogger?.("pi_trace.write_failed", { reason: "trace_write_failed" }); }
  }

  async function endTurn(turn: Turn, outcome: "completed" | "interrupted", reason?: string) {
    turn.outcome = outcome;
    const traceContext = turn.metadata.traceContext;
    await trace(recordTraceEvent({
      ...traceOptions, eventId: traceTurnEventId(traceContext, "turn_end"), traceContext,
      type: "turn_end", source: "pi-extension", operation: "writeback", ok: true, outcome,
      ...(reason ? { response: { reason } } : {}),
    }));
    await trace(markCurrentTraceTurnOutcome(traceContext, outcome, { ...traceOptions, client: "pi", now: () => new Date(now()) }));
  }

  function skipped(command: PiWritebackCommand, reason: string, metadataDisposition = "retained"): PiMemoryHookWritebackResult {
    options.diagnosticLogger?.("pi_memory.writeback", {
      sessionId: command.sessionId, turnId: command.turnId, scheduled: false, reason, metadataDisposition,
    });
    return { ok: true, scheduled: false, reason };
  }

  return {
    recordTurnStart(command: PiTurnStartCommand): Promise<MemoryHookTurnStartResult & { recorded: boolean; reason?: string }> {
      return serial(command.sessionId, async () => {
        if (closed) return { ok: true, recorded: false, reason: "runtime_closed" };
        const identity = parsePiTurnId(command.turnId, command.prompt);
        if (!identity) return { ok: true, recorded: false, reason: "turn_metadata_mismatch" };
        const session = sessions.get(command.sessionId);
        const previous = session?.current;
        if (previous?.command.turnId === command.turnId) {
          const start = previous.command;
          const same = command.prompt === start.prompt && command.cwd === start.cwd && command.transcriptPath === start.transcriptPath
            && command.anchorLeafId === start.anchorLeafId && command.writebackEligible === start.writebackEligible;
          return same ? { ok: true, recorded: !previous.outcome } : { ok: true, recorded: false, reason: "turn_metadata_mismatch" };
        }
        if (session?.retiredTurnIds.has(command.turnId) || (previous && identity.observedAtMs < previous.observedAtMs)) {
          return { ok: true, recorded: false, reason: "turn_already_observed" };
        }
        const repositoryMemory = await memory.resolveRepositoryMemory({ sessionId: command.sessionId, cwd: command.cwd });
        if (!repositoryMemory.ok && repositoryMemory.reason !== "config_missing") {
          return { ok: true, recorded: false, reason: repositoryMemory.reason };
        }
        if (previous && !previous.outcome) {
          memory.turnCoordinator.discardTurn(previous.metadata, "superseded");
          await endTurn(previous, "interrupted", "superseded");
        }

        const createdAt = now();
        const traceContext = traceContextFromPiHookBody(command, new Date(createdAt).toISOString());
        const result = await memory.recordTurnStart({
          sessionId: command.sessionId, clientTurnId: command.turnId, cwd: command.cwd, transcriptPath: command.transcriptPath,
          createdAt, traceContext, prompt: command.prompt, repositoryMemory,
          // Expanded or ambiguous input is not human prompt authority.
          ...(!command.writebackEligible ? { traceRequest: { cwd: command.cwd, writebackEligible: false } } : {}),
          onTurnRegistered(metadata) {
            const retiredTurnIds = new Set(session?.retiredTurnIds);
            if (previous) retiredTurnIds.add(previous.command.turnId);
            while (retiredTurnIds.size > MAX_RETIRED_TURN_IDS) retiredTurnIds.delete(retiredTurnIds.values().next().value!);
            sessions.delete(command.sessionId);
            sessions.set(command.sessionId, {
              current: { command, metadata, observedAtMs: identity.observedAtMs },
              retiredTurnIds,
            });
            if (sessions.size > limit) sessions.delete(sessions.keys().next().value!);
          },
        });
        return { ...result, recorded: true };
      });
    },

    allowsSearchGuidance(command: PiTurnStartCommand): boolean {
      const turn = sessions.get(command.sessionId)?.current;
      return !closed && command.writebackEligible && !!turn && !turn.outcome && turn.command.writebackEligible
        && turn.command.turnId === command.turnId && turn.command.anchorLeafId === command.anchorLeafId;
    },

    writeback(command: PiWritebackCommand): Promise<PiMemoryHookWritebackResult> {
      return serial(command.sessionId, async () => {
        if (closed) return skipped(command, "runtime_closed");
        const turn = sessions.get(command.sessionId)?.current;
        if (!turn) return skipped(command, "turn_metadata_missing", "absent");
        const start = turn.command;
        if (command.turnId !== start.turnId || command.anchorLeafId !== start.anchorLeafId
          || (command.transcriptPath !== undefined && command.transcriptPath !== start.transcriptPath)) {
          return skipped(command, "turn_metadata_mismatch");
        }
        if (!await sameWorkspace(start.cwd, command.cwd)) return skipped(command, "workspace_scope_mismatch");
        if (turn.outcome) return skipped(command, turn.outcome === "completed" ? "already_accepted_locally" : "interrupted", "absent");
        if (command.status !== "completed") {
          const reason = command.status === "skipped" ? command.skipReason : "interrupted";
          memory.turnCoordinator.discardTurn(turn.metadata, "interrupted");
          await endTurn(turn, "interrupted", reason);
          return skipped(command, reason, "discarded");
        }
        if (!start.writebackEligible) return skipped(command, start.transcriptPath ? "non_human_or_skill_input" : "ephemeral_session");
        if (command.transcriptPath !== start.transcriptPath) return skipped(command, "turn_metadata_mismatch");

        const nativeInput = { ...command, prompt: start.prompt };
        const attempts = Math.min(4, options.transcriptReadAttempts ?? 4);
        let native = await readPiSessionTurn(nativeInput);
        for (let n = 1; !closed && !native.ok && n < attempts; n++) {
          if (!RETRYABLE_NATIVE_REASONS.has(native.reason)) break;
          await delay(options.transcriptRetryDelayMs ?? 50);
          native = await readPiSessionTurn(nativeInput);
        }
        if (closed) return skipped(command, "runtime_closed");
        if (!native.ok) {
          if (!RETRYABLE_NATIVE_REASONS.has(native.reason)) {
            memory.turnCoordinator.discardTurn(turn.metadata, "interrupted");
            await endTurn(turn, "interrupted", native.reason);
            return skipped(command, native.reason, "discarded");
          }
          return skipped(command, native.reason, "retained");
        }
        const traceContext = turn.metadata.traceContext;
        const result = await memory.completeTurn({
          sessionId: command.sessionId, clientTurnId: command.turnId, metadata: turn.metadata, traceContext,
          userText: native.turn.userPrompt, assistantText: native.turn.assistantReply,
          userTimestamp: native.turn.userTimestamp, assistantTimestamp: native.turn.assistantTimestamp,
          resolveRepositoryMemory: () => memory.resolveRepositoryMemory({
            sessionId: command.sessionId, cwd: command.cwd, requireBoundScope: true,
          }),
        });
        if (!result.scheduled) return skipped(command, result.reason, result.metadataDisposition);
        await trace(recordTraceEvent({
          ...traceOptions, eventId: traceTurnEventId(traceContext, "turn_materialized"), traceContext,
          type: "turn_materialized", source: "pi-extension", operation: "writeback", ok: true,
          request: { prompt: native.turn.userPrompt }, response: { assistant: native.turn.assistantReply },
        }));
        await endTurn(turn, "completed");
        return { ok: true, scheduled: true };
      });
    },
    size() { return memory.size(); },
    close() { closed = true; sessions.clear(); memory.close(); },
  };
}

async function sameWorkspace(start: string, current: string) {
  if (start === current) return true;
  try {
    const [a, b] = await Promise.all([realpath(start), realpath(current)]);
    return a === b;
  } catch { return false; }
}
