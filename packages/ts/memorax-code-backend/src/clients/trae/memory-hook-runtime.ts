import {
  createHarnessMemoryRuntime,
  type HarnessMemoryRuntimeOptions,
} from "../../memory/harness-runtime.js";
import type {
  MemoryHookTurnStartResult,
  TraeTurnStartCommand,
  TraeWritebackCommand,
} from "../../memory/hook-command.js";
import type { MemoryDiagnosticLogger } from "../../memory/observability.js";
import type {
  MemoryTurnCoordinator,
  MemoryTurnState,
  MemoryTurnWritebackSkipReason,
} from "../../memory/turn-coordinator.js";
import { parseNativeMessageTimestamp } from "../../shared/message-time.js";
import { parseSyntheticTurnId } from "../../../../memorax-code-adapter-common/src/hooks/synthetic-turn-id.mjs";
import { traceContextFromTraeHookBody, type TraceContext } from "../../trace/context.js";
import {
  markCurrentTraceTurnOutcome,
  recordTraceEvent,
  traceTurnEventId,
} from "../../trace/store.js";

export type TraeMemoryHookWritebackSkipReason = MemoryTurnWritebackSkipReason;

export type TraeMemoryHookWritebackResult =
  | { ok: true; scheduled: true }
  | { ok: true; scheduled: false; reason: TraeMemoryHookWritebackSkipReason };

export type TraeMemoryHookRuntimeOptions = HarnessMemoryRuntimeOptions;

export type TraeMemoryHookRuntime = {
  recordTurnStart(command: TraeTurnStartCommand): Promise<MemoryHookTurnStartResult>;
  writeback(command: TraeWritebackCommand): Promise<TraeMemoryHookWritebackResult>;
  size(): number;
  close(): void;
};

const TRAE_MEMORY_TURN_CLIENT = "trae" as const;

export function createTraeMemoryHookRuntime(
  options: TraeMemoryHookRuntimeOptions = {},
): TraeMemoryHookRuntime {
  const now = options.now ?? (() => Date.now());
  const memory = createHarnessMemoryRuntime({
    client: TRAE_MEMORY_TURN_CLIENT,
    writebackSource: "trae_hook_writeback",
    diagnosticPrefix: "trae_memory",
    traceFailureEvent: "trae_trace.write_failed",
    turnStartTraceSource: "trae-hook",
  }, options);
  const { turnCoordinator } = memory;
  const interruptedTurns = new Set<string>();
  const completedTurns = new Set<string>();
  // Active snapshots outlive coordinator TTL to preserve long turns' interruption authority.
  const activeTurns = new Map<string, MemoryTurnState>();
  const sessionOperations = new Map<string, Promise<unknown>>();
  const runtimeTurnLimit = positiveInteger(options.maxEntries, 256);

  const handlers = {
    async recordTurnStart(command: TraeTurnStartCommand): Promise<MemoryHookTurnStartResult> {
      turnCoordinator.pruneExpired();
      const commandKey = traeRuntimeTurnKey(command.sessionId, command.turnId);
      if (interruptedTurns.has(commandKey) || completedTurns.has(commandKey)) return { ok: true };
      const previous = activeTurns.get(command.sessionId) ?? turnCoordinator.latestTurn({
        client: TRAE_MEMORY_TURN_CLIENT,
        sessionId: command.sessionId,
        excludeClientTurnId: command.turnId,
      });
      if (previous && previous.clientTurnId !== command.turnId
        && !completedTurns.has(traeRuntimeTurnKey(previous.sessionId, previous.clientTurnId))) {
        await interruptPreviousTurn(turnCoordinator, previous, options, now);
        rememberBounded(
          interruptedTurns,
          traeRuntimeTurnKey(previous.sessionId, previous.clientTurnId),
          runtimeTurnLimit,
        );
      }
      const createdAt = now();
      const traceContext = traceContextFromTraeHookBody(command, new Date(createdAt).toISOString());
      return await memory.recordTurnStart({
        sessionId: command.sessionId,
        clientTurnId: command.turnId,
        cwd: command.cwd,
        workspaceKind: command.workspaceKind,
        createdAt,
        traceContext,
        prompt: command.prompt,
        onTurnRegistered(turn) {
          activeTurns.delete(command.sessionId);
          activeTurns.set(command.sessionId, turn);
          while (activeTurns.size > runtimeTurnLimit) {
            const oldestSessionId = activeTurns.keys().next().value;
            if (typeof oldestSessionId !== "string") break;
            activeTurns.delete(oldestSessionId);
          }
        },
      });
    },

    async writeback(
      command: TraeWritebackCommand,
      assistantObservedAt: number,
    ): Promise<TraeMemoryHookWritebackResult> {
      turnCoordinator.pruneExpired();
      const commandKey = traeRuntimeTurnKey(command.sessionId, command.turnId);
      const activeTurn = activeTurns.get(command.sessionId);
      if (
        interruptedTurns.has(commandKey)
        || (activeTurn && activeTurn.clientTurnId !== command.turnId)
      ) {
        rememberBounded(interruptedTurns, commandKey, runtimeTurnLimit);
        return { ok: true, scheduled: false, reason: "interrupted" };
      }
      const key = traeTurnKey(command.sessionId, command.turnId);
      const entry = turnCoordinator.getTurn(key) ?? activeTurn;
      // Old Hooks already encode prompt observation in their validated Turn ID.
      // Trae has no native message clock; these remain observation timestamps.
      const identity = parseSyntheticTurnId("createdAt", command.sessionId, command.turnId, command.prompt);
      const userObservedAt = parseNativeMessageTimestamp(identity?.position);
      const traceContext = entry?.traceContext ?? traceContextFromTraeHookBody(command);
      const repositoryMemory = await memory.resolveRepositoryMemory(command);
      await recordCompletedTurn(traceContext, command, options, now);
      const completed = await memory.completeTurn({
        sessionId: command.sessionId,
        clientTurnId: command.turnId,
        metadata: entry,
        resolveRepositoryMemory: async () => repositoryMemory,
        userText: command.prompt,
        assistantText: command.lastAssistantMessage,
        userTimestamp: userObservedAt,
        userTimestampSource: "observed",
        assistantTimestamp: assistantObservedAt,
        assistantTimestampSource: "observed",
        traceContext,
      });
      // A validated Stop stays completed even when automatic Add retains metadata.
      rememberBounded(completedTurns, commandKey, runtimeTurnLimit);
      await recordMaterializedTurn(traceContext, command, options);
      if (
        activeTurn?.clientTurnId === command.turnId
        && activeTurns.get(command.sessionId) === activeTurn
      ) activeTurns.delete(command.sessionId);
      options.diagnosticLogger?.("trae_memory.writeback", {
        scheduled: completed.scheduled,
        ...(!completed.scheduled ? { reason: completed.reason } : {}),
        sessionId: command.sessionId,
        turnId: command.turnId,
        metadataDisposition: completed.metadataDisposition,
      });
      return completed.scheduled
        ? { ok: true, scheduled: true }
        : { ok: true, scheduled: false, reason: completed.reason };
    },
  };

  function queueSessionOperation<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = sessionOperations.get(sessionId) ?? Promise.resolve();
    const queued = previous.then(operation, operation);
    sessionOperations.set(sessionId, queued);
    const clear = () => {
      if (sessionOperations.get(sessionId) === queued) sessionOperations.delete(sessionId);
    };
    void queued.then(clear, clear);
    return queued;
  }

  return {
    recordTurnStart(command) {
      return queueSessionOperation(command.sessionId, () => handlers.recordTurnStart(command));
    },
    writeback(command) {
      const assistantObservedAt = command.assistantObservedAt ?? now();
      return queueSessionOperation(command.sessionId, () => handlers.writeback(command, assistantObservedAt));
    },
    size() {
      return memory.size();
    },
    close() {
      interruptedTurns.clear();
      completedTurns.clear();
      activeTurns.clear();
      sessionOperations.clear();
      memory.close();
    },
  };
}

async function interruptPreviousTurn(
  coordinator: MemoryTurnCoordinator,
  previous: MemoryTurnState,
  options: TraeMemoryHookRuntimeOptions,
  now: () => number,
): Promise<void> {
  await recordTraceBestEffort("trae_memory.interrupted_turn_end", recordTraceEvent({
    eventId: traceTurnEventId(previous.traceContext, "turn_end"),
    memoraxCodeHome: options.memoraxCodeHome,
    env: options.env,
    traceContext: previous.traceContext,
    type: "turn_end",
    source: "trae-hook",
    operation: "writeback",
    ok: true,
    outcome: "interrupted",
  }), options.diagnosticLogger);
  await recordTraceBestEffort("trae_memory.interrupted_current_turn", markCurrentTraceTurnOutcome(
    previous.traceContext,
    "interrupted",
    {
      client: "trae",
      memoraxCodeHome: options.memoraxCodeHome,
      env: options.env,
      now: () => new Date(now()),
    },
  ), options.diagnosticLogger);
  coordinator.discardTurn(previous, "interrupted");
}

async function recordCompletedTurn(
  traceContext: TraceContext | undefined,
  command: TraeWritebackCommand,
  options: TraeMemoryHookRuntimeOptions,
  now: () => number,
): Promise<void> {
  await recordTraceBestEffort("trae_memory.turn_end", recordTraceEvent({
    eventId: traceTurnEventId(traceContext, "turn_end"),
    memoraxCodeHome: options.memoraxCodeHome,
    env: options.env,
    traceContext,
    type: "turn_end",
    source: "trae-hook",
    operation: "writeback",
    ok: true,
    outcome: "completed",
    response: { assistant: command.lastAssistantMessage },
  }), options.diagnosticLogger);
  await recordTraceBestEffort("trae_memory.current_turn_close", markCurrentTraceTurnOutcome(
    traceContext,
    "completed",
    {
      client: "trae",
      memoraxCodeHome: options.memoraxCodeHome,
      env: options.env,
      now: () => new Date(now()),
    },
  ), options.diagnosticLogger);
}

async function recordMaterializedTurn(
  traceContext: TraceContext | undefined,
  command: TraeWritebackCommand,
  options: TraeMemoryHookRuntimeOptions,
): Promise<void> {
  await recordTraceBestEffort("trae_memory.turn_materialized", recordTraceEvent({
    eventId: traceTurnEventId(traceContext, "turn_materialized"),
    memoraxCodeHome: options.memoraxCodeHome,
    env: options.env,
    traceContext,
    type: "turn_materialized",
    source: "trae-hook",
    operation: "writeback",
    ok: true,
    request: { prompt: command.prompt },
    response: { assistant: command.lastAssistantMessage },
  }), options.diagnosticLogger);
}

function traeTurnKey(sessionId: string, turnId: string): {
  client: "trae";
  sessionId: string;
  clientTurnId: string;
} {
  return { client: "trae", sessionId, clientTurnId: turnId };
}

function traeRuntimeTurnKey(sessionId: string, turnId: string): string {
  return JSON.stringify([sessionId, turnId]);
}

function rememberBounded(values: Set<string>, value: string, limit: number): void {
  values.add(value);
  trimBounded(values, limit);
}

function trimBounded(values: Set<string>, limit: number): void {
  while (values.size > limit) {
    const oldest = values.values().next().value;
    if (typeof oldest !== "string") return;
    values.delete(oldest);
  }
}

async function recordTraceBestEffort(
  label: string,
  promise: Promise<unknown>,
  diagnosticLogger?: MemoryDiagnosticLogger,
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    diagnosticLogger?.("trae_trace.write_failed", {
      label,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function positiveInteger(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
