import { writebackMessagesContentChars, type WritebackMessage } from "./writeback-chunk.js";
import type {
  MemoryObservabilityHook,
  MemoryObservabilityRelatedTurn,
  MemoryObservabilitySource,
} from "./observability.js";
import { memoryWritebackBufferConfig } from "../provider/memorax/config.js";
import { countAddTextChars, MEMORAX_AUTO_MAX_TEXT_CHARS } from "../provider/memorax/add-limits.js";
import {
  repositoryMemoryScopeCanUpgradeFromDegradedGit,
  type RepositoryMemoryScope,
} from "../repository/scope.js";
import type { TraceContext } from "../trace/context.js";
import {
  buildHelpfulEvaluations, releaseHelpfulSearches,
  type HelpfulTurn, type HelpfulEvaluation,
} from "./helpful.js";
import type { PendingCodingSessionTurn } from "../coding-sessions/contracts.js";

export type MemoryWritebackBufferDecision = {
  helpfulTurn?: HelpfulTurn;
  contentType?: "auto" | "code" | "dialogue";
  client: "codex" | "claude-code" | "opencode" | "dsh" | "codebuddy" | "workbuddy" | "trae" | "cursor" | "qoder";
  sessionKey: string;
  idempotencyKey: string;
  messages: WritebackMessage[];
  codingTurn?: PendingCodingSessionTurn;
};

export type MemoryWritebackSourceTurn = Pick<MemoryWritebackBufferDecision, "messages" | "codingTurn">;

export type MemoryWritebackBufferScopeUpgrade = Readonly<{
  client: MemoryWritebackBufferDecision["client"];
  sessionKey: string;
  currentScope: RepositoryMemoryScope;
}>;

export type MemoryWritebackBufferedDecision = MemoryWritebackBufferDecision & {
  helpfulEvaluations?: HelpfulEvaluation[];
  dedupeKeys: string[];
  flushReason: string;
  turnCount: number;
  sourceTurns: MemoryWritebackSourceTurn[];
};

export type MemoryWritebackBufferOptions = {
  sessionKey?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  memoryObservability?: MemoryObservabilityHook;
  memoryObservabilitySource?: MemoryObservabilitySource;
  repositoryScope?: RepositoryMemoryScope;
  traceContext?: TraceContext;
};

export type MemoryWritebackBufferedOptions = {
  sessionKey: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  memoryObservability?: MemoryObservabilityHook;
  memoryObservabilitySource?: MemoryObservabilitySource;
  repositoryScope: RepositoryMemoryScope;
  relatedTurns?: MemoryObservabilityRelatedTurn[];
  traceContext?: TraceContext;
};

type MemoryWritebackBufferClock = {
  now: () => number;
  setTimeout: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
};

export type MemoryWritebackBufferDeps = {
  helpfulEnabled?: () => boolean;
  debug: (message: string, fields?: Record<string, unknown>) => void;
  flush: (decision: MemoryWritebackBufferedDecision, options: MemoryWritebackBufferedOptions) => void;
  hasPendingWriteback: (idempotencyKey: string) => boolean;
  reservePendingWritebacks: (idempotencyKeys: string[]) => void;
  hashText: (text: string) => string;
  clock?: MemoryWritebackBufferClock;
};

export type MemoryWritebackBufferRuntime = {
  clearHelpful(): void;
  enqueue(
    decision: MemoryWritebackBufferDecision,
    options: MemoryWritebackBufferOptions,
    deps: MemoryWritebackBufferDeps,
  ): void;
  discardForScopeUpgrade(upgrade: MemoryWritebackBufferScopeUpgrade): number;
  flushAll(flushReason: string): number;
  close(): void;
};

type MemoryWritebackBufferedTurn = {
  helpfulTurn?: HelpfulTurn;
  idempotencyKey: string;
  messages: WritebackMessage[];
  codingTurn?: PendingCodingSessionTurn;
  traceContext?: TraceContext;
};

type MemoryWritebackBuffer = {
  contentType?: "auto" | "code" | "dialogue";
  bufferKey: string;
  client: MemoryWritebackBufferDecision["client"];
  sessionKey: string;
  turns: MemoryWritebackBufferedTurn[];
  turnKeys: Set<string>;
  contentChars: number;
  createdAt: number;
  updatedAt: number;
  idleDeadlineAt?: number;
  timerGeneration: number;
  timer?: ReturnType<typeof setTimeout>;
  clock: MemoryWritebackBufferClock;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  memoryObservability?: MemoryObservabilityHook;
  memoryObservabilitySource?: MemoryObservabilitySource;
  repositoryScope: RepositoryMemoryScope;
  deps: MemoryWritebackBufferDeps;
};

const SYSTEM_CLOCK: MemoryWritebackBufferClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timer) => clearTimeout(timer),
};

export function createMemoryWritebackBufferRuntime(): MemoryWritebackBufferRuntime {
  const writebackBuffers = new Map<string, MemoryWritebackBuffer>();
  return {
    clearHelpful() {
      for (const buffer of writebackBuffers.values()) releaseBufferHelpful(buffer);
    },
    enqueue(decision, options, deps) {
      enqueueMemoryWritebackBufferForRuntime(writebackBuffers, decision, options, deps);
    },
    discardForScopeUpgrade(upgrade) {
      return discardDegradedGitBuffersForUpgrade(writebackBuffers, upgrade);
    },
    flushAll(flushReason) {
      let flushed = 0;
      for (const [bufferKey, buffer] of [...writebackBuffers.entries()]) {
        if (flushMemoryWritebackBuffer(
          writebackBuffers,
          bufferKey,
          flushReason,
          buffer.deps,
        )) {
          flushed += 1;
        }
      }
      return flushed;
    },
    close() {
      for (const buffer of writebackBuffers.values()) {
        releaseBufferHelpful(buffer);
        if (buffer.timer) buffer.clock.clearTimeout(buffer.timer);
      }
      writebackBuffers.clear();
    },
  };
}

function enqueueMemoryWritebackBufferForRuntime(
  writebackBuffers: Map<string, MemoryWritebackBuffer>,
  decision: MemoryWritebackBufferDecision,
  options: MemoryWritebackBufferOptions,
  deps: MemoryWritebackBufferDeps,
): void {
  const env = options.env ?? process.env;
  const config = memoryWritebackBufferConfig(env);
  // Non-code batches are dispatched whole; code retains its chunking path.
  const maxChars = decision.contentType === "auto" ? Math.min(config.maxChars, MEMORAX_AUTO_MAX_TEXT_CHARS) : config.maxChars;
  const maxMessages = decision.contentType && decision.contentType !== "code" ? 100 : Infinity;
  if (!options.repositoryScope) return;
  if (deps.helpfulEnabled && !deps.helpfulEnabled()) {
    for (const pending of writebackBuffers.values()) releaseBufferHelpful(pending);
    releaseHelpfulSearches(decision.helpfulTurn?.searches);
  }
  discardDegradedGitBuffersForUpgrade(
    writebackBuffers,
    {
      client: decision.client,
      sessionKey: decision.sessionKey,
      currentScope: options.repositoryScope,
    },
  );
  const bufferKey = `${memoryWritebackBufferKey(decision.client, decision.sessionKey, options.repositoryScope)}:${decision.contentType ?? "code"}`;
  let buffer = writebackBuffers.get(bufferKey);
  if (buffer?.turnKeys.has(decision.idempotencyKey)) {
    deps.debug("memory.automatic_writeback", {
      scheduled: false,
      skipReason: "buffer_duplicate_turn",
      sessionKey: decision.sessionKey,
    });
    return;
  }

  const turnContentChars = decision.contentType === "auto"
    ? decision.messages.reduce((total, message) => total + countAddTextChars(message.content), 0)
    : writebackMessagesContentChars(decision.messages);
  const messageLimitReached = buffer && bufferedMessages(buffer).length + decision.messages.length > maxMessages;
  if (buffer && (buffer.contentChars + turnContentChars > maxChars || messageLimitReached)) {
    flushMemoryWritebackBuffer(writebackBuffers, bufferKey, messageLimitReached ? "message_limit" : "char_limit", deps);
    buffer = undefined;
  }
  if (!buffer) {
    buffer = createMemoryWritebackBuffer(
      bufferKey,
      decision.client,
      decision.sessionKey,
      env,
      options,
      options.repositoryScope,
      deps.clock ?? SYSTEM_CLOCK,
      deps,
    );
    buffer.contentType = decision.contentType;
    writebackBuffers.set(bufferKey, buffer);
  }

  buffer.turns.push({
    helpfulTurn: decision.helpfulTurn ? {
      ...decision.helpfulTurn, searches: decision.helpfulTurn.searches.splice(0),
    } : undefined,
    idempotencyKey: decision.idempotencyKey,
    messages: decision.messages,
    ...(decision.codingTurn ? { codingTurn: decision.codingTurn } : {}),
    ...(options.traceContext ? { traceContext: options.traceContext } : {}),
  });
  buffer.turnKeys.add(decision.idempotencyKey);
  buffer.contentChars += turnContentChars;
  const clock = deps.clock ?? SYSTEM_CLOCK;
  buffer.updatedAt = clock.now();
  buffer.env = env;
  buffer.fetchImpl = options.fetchImpl;
  buffer.memoryObservability = options.memoryObservability;
  buffer.memoryObservabilitySource = options.memoryObservabilitySource;
  buffer.deps = deps;
  deps.debug("memory.automatic_writeback", {
    scheduled: false,
    buffered: true,
    sessionKey: decision.sessionKey,
    turnCount: buffer.turns.length,
    messageCount: bufferedMessages(buffer).length,
    contentChars: buffer.contentChars,
  });

  if (buffer.turns.length >= config.maxTurns) {
    flushMemoryWritebackBuffer(writebackBuffers, bufferKey, "turn_limit", deps);
  } else if (buffer.contentChars > maxChars) {
    flushMemoryWritebackBuffer(writebackBuffers, bufferKey, "char_limit", deps);
  } else if (bufferedMessages(buffer).length >= maxMessages) {
    flushMemoryWritebackBuffer(writebackBuffers, bufferKey, "message_limit", deps);
  } else {
    resetMemoryWritebackIdleTimer(writebackBuffers, buffer, config.maxAgeMs, deps);
  }
}

function discardDegradedGitBuffersForUpgrade(
  writebackBuffers: Map<string, MemoryWritebackBuffer>,
  upgrade: MemoryWritebackBufferScopeUpgrade,
): number {
  let discarded = 0;
  for (const [bufferKey, buffer] of writebackBuffers.entries()) {
    if (
      buffer.client !== upgrade.client
      || buffer.sessionKey !== upgrade.sessionKey
      || !repositoryMemoryScopeCanUpgradeFromDegradedGit(buffer.repositoryScope, upgrade.currentScope)
    ) continue;
    writebackBuffers.delete(bufferKey);
    releaseBufferHelpful(buffer);
    if (buffer.timer) buffer.clock.clearTimeout(buffer.timer);
    buffer.deps.debug("memory.automatic_writeback", {
      scheduled: false,
      skipReason: "buffer_scope_upgraded",
      sessionKey: upgrade.sessionKey,
      discardedTurnCount: buffer.turns.length,
    });
    discarded += 1;
  }
  return discarded;
}

function createMemoryWritebackBuffer(
  bufferKey: string,
  client: MemoryWritebackBufferDecision["client"],
  sessionKey: string,
  env: Record<string, string | undefined>,
  options: MemoryWritebackBufferOptions,
  repositoryScope: RepositoryMemoryScope,
  clock: MemoryWritebackBufferClock,
  deps: MemoryWritebackBufferDeps,
): MemoryWritebackBuffer {
  const now = clock.now();
  const buffer: MemoryWritebackBuffer = {
    bufferKey,
    client,
    sessionKey,
    turns: [],
    turnKeys: new Set(),
    contentChars: 0,
    createdAt: now,
    updatedAt: now,
    timerGeneration: 0,
    clock,
    env,
    fetchImpl: options.fetchImpl,
    memoryObservability: options.memoryObservability,
    memoryObservabilitySource: options.memoryObservabilitySource,
    repositoryScope,
    deps,
  };
  return buffer;
}

function resetMemoryWritebackIdleTimer(
  writebackBuffers: Map<string, MemoryWritebackBuffer>,
  buffer: MemoryWritebackBuffer,
  maxAgeMs: number,
  deps: MemoryWritebackBufferDeps,
): void {
  if (buffer.timer) buffer.clock.clearTimeout(buffer.timer);
  const clock = deps.clock ?? SYSTEM_CLOCK;
  const generation = buffer.timerGeneration + 1;
  buffer.clock = clock;
  buffer.timerGeneration = generation;
  buffer.idleDeadlineAt = buffer.updatedAt + maxAgeMs;
  const delayMs = Math.max(0, buffer.idleDeadlineAt - clock.now());
  buffer.timer = clock.setTimeout(() => {
    const current = writebackBuffers.get(buffer.bufferKey);
    // Ignore callbacks from an older batch or a superseded idle deadline.
    if (current !== buffer || current.timerGeneration !== generation) return;
    flushMemoryWritebackBuffer(writebackBuffers, buffer.bufferKey, "idle_limit", deps);
  }, delayMs);
  if (typeof buffer.timer.unref === "function") buffer.timer.unref();
}

function flushMemoryWritebackBuffer(
  writebackBuffers: Map<string, MemoryWritebackBuffer>,
  bufferKey: string,
  flushReason: string,
  deps: MemoryWritebackBufferDeps,
): boolean {
  const buffer = writebackBuffers.get(bufferKey);
  if (!buffer) return false;
  writebackBuffers.delete(bufferKey);
  if (buffer.timer) buffer.clock.clearTimeout(buffer.timer);
  if (buffer.turns.length === 0) return false;
  const sessionKey = buffer.sessionKey;
  const messages = bufferedMessages(buffer);
  const scopeHash = deps.hashText(buffer.repositoryScope.effectiveUserId);
  const helpfulEvaluations = !deps.helpfulEnabled || deps.helpfulEnabled()
    ? buildHelpfulEvaluations(buffer.client, sessionKey, buffer.turns,
      reason => deps.debug("memory.helpful.skipped", { reason }))
    : [];
  releaseBufferHelpful(buffer);
  const archiveIdentity = buffer.turns.some((turn) => turn.codingTurn)
    ? `:turns:${deps.hashText(JSON.stringify(buffer.turns.map((turn) => turn.idempotencyKey)))}` : "";
  const idempotencyKey = `automatic-buffer:v1:${buffer.client}:${scopeHash}:${sessionKey}:${deps.hashText(messages.map((message) => `${message.role}:${message.content}`).join("\n"))}${buffer.contentType && buffer.contentType !== "code" ? `:${buffer.contentType}` : ""}${archiveIdentity}`;
  const dedupeKeys = [idempotencyKey, ...buffer.turns.map((turn) => turn.idempotencyKey)];
  if (dedupeKeys.some((key) => deps.hasPendingWriteback(key))) return false;
  deps.reservePendingWritebacks(dedupeKeys);
  deps.debug("memory.automatic_writeback", {
    scheduled: true,
    buffered: true,
    sessionKey,
    idempotencyKey,
    flushReason,
    turnCount: buffer.turns.length,
    messageCount: messages.length,
    contentChars: buffer.contentChars,
  });
  deps.flush({
    ...(buffer.contentType ? { contentType: buffer.contentType } : {}),
    client: buffer.client,
    sessionKey,
    idempotencyKey,
    messages,
    ...(helpfulEvaluations.length ? { helpfulEvaluations } : {}),
    dedupeKeys,
    flushReason,
    turnCount: buffer.turns.length,
    sourceTurns: buffer.turns.map(({ messages, codingTurn }) => ({ messages, ...(codingTurn ? { codingTurn } : {}) })),
  }, {
    sessionKey,
    env: buffer.env,
    fetchImpl: buffer.fetchImpl,
    memoryObservability: buffer.memoryObservability,
    memoryObservabilitySource: buffer.memoryObservabilitySource,
    repositoryScope: buffer.repositoryScope,
    relatedTurns: relatedTurnsForBuffer(buffer),
    traceContext: sessionTraceContextForBuffer(buffer),
  });
  return true;
}

function memoryWritebackBufferKey(
  client: MemoryWritebackBufferDecision["client"],
  sessionKey: string,
  repositoryScope: RepositoryMemoryScope,
): string {
  return JSON.stringify([
    client,
    repositoryScope.effectiveUserId,
    sessionKey,
  ]);
}

function bufferedMessages(buffer: MemoryWritebackBuffer): WritebackMessage[] {
  return buffer.turns.flatMap((turn) => turn.messages);
}

function releaseBufferHelpful(buffer: MemoryWritebackBuffer) {
  for (const turn of buffer.turns) releaseHelpfulSearches(turn.helpfulTurn?.searches);
}

function relatedTurnsForBuffer(buffer: MemoryWritebackBuffer): MemoryObservabilityRelatedTurn[] | undefined {
  const relatedTurns: MemoryObservabilityRelatedTurn[] = [];
  for (const turn of buffer.turns) {
    const context = turn.traceContext;
    if (!context) continue;
    relatedTurns.push({
      ...(context.turnId ? { turnId: context.turnId } : {}),
      ...(context.requestId ? { requestId: context.requestId } : {}),
      ...(context.nativeRequestId ? { nativeRequestId: context.nativeRequestId } : {}),
      contextOrigin: context.contextOrigin,
      capturedAt: context.capturedAt,
    });
  }
  return relatedTurns.length > 0 ? relatedTurns : undefined;
}

function sessionTraceContextForBuffer(buffer: MemoryWritebackBuffer): TraceContext | undefined {
  const contexts = buffer.turns.flatMap((turn) => turn.traceContext ? [turn.traceContext] : []);
  const context = contexts.find((candidate) => candidate.sessionId === buffer.sessionKey) ?? contexts[0];
  if (!context) return undefined;
  return {
    schemaVersion: context.schemaVersion,
    client: context.client,
    sessionId: context.sessionId,
    ...(context.threadId ? { threadId: context.threadId } : {}),
    ...(context.transcriptPath ? { transcriptPath: context.transcriptPath } : {}),
    ...(context.cwd ? { cwd: context.cwd } : {}),
    ...(context.workspaceKind ? { workspaceKind: context.workspaceKind } : {}),
    contextOrigin: context.contextOrigin,
    capturedAt: context.capturedAt,
  };
}
