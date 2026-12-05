import { createHash } from "node:crypto";
import { recordAutomaticAddFailure } from "./background-diagnostics.js";
import { preparePendingCodingSessionTurn } from "../coding-sessions/attachment.js";
import { pythonCanonicalJsonBytes, type CodingSessionSourceTurn } from "../coding-sessions/coding-turn.js";
import type {
  CodingSessionAttachment,
  CodingSessionTurnReader,
  PendingCodingSessionTurn,
} from "../coding-sessions/contracts.js";
import { combinedMemoryWritebackParts, type CombinedWritebackPart } from "./writeback-archive.js";
import {
  createMemoryWritebackBufferRuntime,
  type MemoryWritebackBufferedDecision,
  type MemoryWritebackBufferedOptions,
  type MemoryWritebackBufferRuntime,
  type MemoryWritebackSourceTurn,
} from "./writeback-buffer.js";
import {
  memoryWritebackAddParts,
  type WritebackMessage,
} from "./writeback-chunk.js";
import {
  invokeMemoraxMemoryProvider,
  type MemoraxInvocationFailure,
} from "../provider/memorax/adapter.js";
import type {
  MemoryDiagnosticLogger,
  MemoryObservabilityHook,
  MemoryObservabilityRelatedTurn,
  MemoryObservabilitySource,
} from "./observability.js";
import {
  memoraxConfigFromEnv,
  memoraxAddOptionsFromContext,
  memoryWritebackBufferEnabled,
  memoryWritebackEnabled,
  memoryWritebackMaxMessageChars,
  type MemoraxAdapterConfig,
} from "../provider/memorax/config.js";
import type { RepositoryMemorySessionScopeUpgrade } from "./repository-session.js";
import {
  repositoryMemoryScopeCanUpgradeFromDegradedGit,
  type RepositoryMemoryScope,
  type RepositoryMemoryScopeFailureReason,
} from "../repository/scope.js";
import type { TraceContext } from "../trace/context.js";
import type { MemoryHookClient } from "./hook-command.js";
import {
  hasMeaningfulMemoryPayloadText,
  redactBoundedMemoryPayloadText,
  redactMemoryPayloadText,
  type MemoryPayloadRedactionKind,
} from "./payload-redaction.js";
import type { MemoraxQuotaSnapshot } from "../provider/memorax/quota.js";
import { parseNativeMessageTimestamp } from "../shared/message-time.js";
import { countAddTextChars, MEMORAX_DIALOGUE_MAX_MESSAGE_CHARS } from "../provider/memorax/add-limits.js";

export type AutomaticMemoryWritebackClient = MemoryHookClient;

export type AutomaticMemoryWritebackTiming = {
  userTimestamp?: number;
  assistantTimestamp?: number;
  userTimestampSource?: "native" | "observed";
  assistantTimestampSource?: "native" | "observed";
};

export type AutomaticMemoryWritebackOptions = AutomaticMemoryWritebackTiming & {
  client: AutomaticMemoryWritebackClient;
  sessionKey?: string;
  userText?: string;
  assistantText?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  memoryObservability?: MemoryObservabilityHook;
  memoryObservabilitySource?: MemoryObservabilitySource;
  relatedTurns?: MemoryObservabilityRelatedTurn[];
  repositoryScope?: RepositoryMemoryScope;
  repositoryScopeError?: string;
  repositoryScopeReason?: "config_missing" | RepositoryMemoryScopeFailureReason;
  traceContext?: TraceContext;
  codingTurn?: CodingSessionSourceTurn;
};

type AutomaticMemoryWritebackDecision = {
  contentType?: "auto" | "work" | "code" | "dialogue";
  client: AutomaticMemoryWritebackClient;
  sessionKey: string;
  idempotencyKey: string;
  messages: WritebackMessage[];
  codingTurn?: PendingCodingSessionTurn;
};

export type AutomaticMemoryWritebackRejectionReason =
  | "runtime_closed"
  | "disabled"
  | "session_missing"
  | "workspace_scope_missing"
  | "user_prompt_empty"
  | "assistant_text_empty"
  | "decision_error"
  | "config_missing"
  | RepositoryMemoryScopeFailureReason;

// Acceptance confirms local handling, including duplicates already accepted.
// Callers may consume matching metadata; remote writeback can still fail.
export type AutomaticMemoryWritebackEnqueueResult =
  | { accepted: true }
  | { accepted: false; reason: AutomaticMemoryWritebackRejectionReason };

export type AutomaticMemoryWritebackEnqueue = (
  options: AutomaticMemoryWritebackOptions,
) => AutomaticMemoryWritebackEnqueueResult;

export type AutomaticMemoryWritebackRuntime = {
  enqueue: AutomaticMemoryWritebackEnqueue;
  discardForScopeUpgrade(upgrade: RepositoryMemorySessionScopeUpgrade): number;
  drain(): Promise<void>;
  close(): void;
};

export type AutomaticMemoryWritebackRuntimeOptions = {
  memoraxCodeHome?: string;
  diagnosticLogger?: MemoryDiagnosticLogger;
  queueQuotaNotice?: (config: MemoraxAdapterConfig, quota: MemoraxQuotaSnapshot) => void;
  readCodingSessionTurn?: CodingSessionTurnReader;
};

type PendingDispatchPreparation = {
  client: AutomaticMemoryWritebackClient;
  sessionKey: string;
  repositoryScope: RepositoryMemoryScope;
  discarded: boolean;
};

type AutomaticMemoryWritebackState = {
  memoraxCodeHome?: string;
  diagnosticLogger: MemoryDiagnosticLogger;
  queueQuotaNotice?: (config: MemoraxAdapterConfig, quota: MemoraxQuotaSnapshot) => void;
  readCodingSessionTurn?: CodingSessionTurnReader;
  // Tracks in-flight and recently successful writes in a bounded TTL cache.
  // Success keeps keys to suppress replay; terminal failure releases them.
  pendingWritebacks: Map<string, number>;
  writebackBuffer: MemoryWritebackBufferRuntime;
  accepting: boolean;
  inFlight: Set<Promise<void>>;
  inFlightPreparations: Set<PendingDispatchPreparation>;
  drainPromise?: Promise<void>;
};

const WRITEBACK_DEDUPE_TTL_MS = 5 * 60 * 1000;
const WRITEBACK_DEDUPE_MAX = 1024;
const AUTOMATIC_MEMORY_WRITEBACK_MAX_ATTEMPTS = 2;
const AUTOMATIC_MEMORY_WRITEBACK_RETRY_DELAY_MS = 100;
const AUTOMATIC_MEMORY_WRITEBACK_MAX_RETRY_DELAY_MS = 5_000;
const MEMORY_IMPACT_MAX_PARAGRAPH_CHARS = 600;
const MEMORY_IMPACT_LABEL_PATTERN = /(?:MemoraX Code(?:['’]s| 的)?\s+Memory|Memory\s+from\s+MemoraX Code)/iu;

export function createAutomaticMemoryWritebackRuntime(
  options: AutomaticMemoryWritebackRuntimeOptions = {},
): AutomaticMemoryWritebackRuntime {
  const state: AutomaticMemoryWritebackState = {
    memoraxCodeHome: options.memoraxCodeHome,
    diagnosticLogger: options.diagnosticLogger ?? (() => {}),
    queueQuotaNotice: options.queueQuotaNotice,
    readCodingSessionTurn: options.readCodingSessionTurn,
    pendingWritebacks: new Map(),
    writebackBuffer: createMemoryWritebackBufferRuntime(),
    accepting: true,
    inFlight: new Set(),
    inFlightPreparations: new Set(),
  };
  return {
    enqueue(options) {
      return enqueueAutomaticMemoryWritebackForRuntime(state, options);
    },
    discardForScopeUpgrade(upgrade) {
      let discarded = state.writebackBuffer.discardForScopeUpgrade({
        client: upgrade.client,
        sessionKey: upgrade.sessionId,
        currentScope: upgrade.currentScope,
      });
      for (const preparation of state.inFlightPreparations) {
        if (
          !preparation.discarded
          && preparation.client === upgrade.client
          && preparation.sessionKey === upgrade.sessionId
          && repositoryMemoryScopeCanUpgradeFromDegradedGit(preparation.repositoryScope, upgrade.currentScope)
        ) {
          preparation.discarded = true;
          discarded += 1;
        }
      }
      return discarded;
    },
    drain() {
      if (state.drainPromise) return state.drainPromise;
      state.accepting = false;
      state.writebackBuffer.flushAll("shutdown");
      return (state.drainPromise = Promise.allSettled([...state.inFlight]).then(() => undefined));
    },
    close() {
      state.accepting = false;
      state.writebackBuffer.close();
      state.pendingWritebacks.clear();
    },
  };
}

function enqueueAutomaticMemoryWritebackForRuntime(
  state: AutomaticMemoryWritebackState,
  options: AutomaticMemoryWritebackOptions,
): AutomaticMemoryWritebackEnqueueResult {
  if (!state.accepting) {
    state.diagnosticLogger("memory.automatic_writeback", {
      scheduled: false,
      skipReason: "runtime_closed",
      sessionKeyHash: hashOptionalText(options.sessionKey),
    });
    return { accepted: false, reason: "runtime_closed" };
  }
  try {
    if (state.memoraxCodeHome) {
      options = { ...options, env: { ...(options.env ?? process.env), MEMORAX_CODE_HOME: state.memoraxCodeHome } };
    }
    const decision = automaticMemoryWritebackDecision(state, options);
    if (!decision.write) {
      state.diagnosticLogger("memory.automatic_writeback", {
        scheduled: false,
        skipReason: decision.skipReason,
        sessionKeyHash: hashOptionalText(options.sessionKey),
      });
      return decision.skipReason === "duplicate_pending"
        ? { accepted: true }
        : { accepted: false, reason: decision.skipReason };
    }
    if (decision.contentType !== "work"
      && memoryWritebackBufferEnabled(options.env ?? process.env)) {
      state.writebackBuffer.enqueue({ ...decision, contentType: decision.contentType }, options, {
        debug: redactAutomaticMemoryWritebackDiagnosticIdentifiers(state.diagnosticLogger),
        flush: (bufferedDecision, bufferedOptions) => flushAutomaticMemoryWritebackBuffer(
          state,
          bufferedDecision,
          bufferedOptions,
        ),
        hasPendingWriteback: (idempotencyKey) => hasPendingWriteback(state, idempotencyKey),
        reservePendingWritebacks: (idempotencyKeys) => reservePendingWritebacks(state, idempotencyKeys),
        hashText,
      });
      return { accepted: true };
    }
    reservePendingWriteback(state, decision.idempotencyKey);
    state.diagnosticLogger("memory.automatic_writeback", {
      scheduled: true,
      sessionKeyHash: hashText(decision.sessionKey),
      idempotencyKeyHash: hashText(decision.idempotencyKey),
      messageCount: decision.messages.length,
      userChars: decision.messages[0]?.content.length ?? 0,
      assistantChars: decision.messages[1]?.content.length ?? 0,
    });
    trackAutomaticMemoryWriteback(
      state,
      enqueueAutomaticMemoryWritebackAsync(state, decision, options),
    );
    return { accepted: true };
  } catch (error) {
    state.diagnosticLogger("memory.automatic_writeback", {
      scheduled: false,
      skipReason: "decision_error",
      sessionKeyHash: hashOptionalText(options.sessionKey),
      error: error instanceof Error ? error.message : String(error),
    });
    return { accepted: false, reason: "decision_error" };
  }
}

function redactAutomaticMemoryWritebackDiagnosticIdentifiers(
  diagnosticLogger: MemoryDiagnosticLogger,
): MemoryDiagnosticLogger {
  return (message, fields = {}) => {
    const { sessionKey, idempotencyKey, parentIdempotencyKey, ...rest } = fields;
    diagnosticLogger(message, {
      ...rest,
      ...(typeof sessionKey === "string" ? { sessionKeyHash: hashText(sessionKey) } : {}),
      ...(typeof idempotencyKey === "string" ? { idempotencyKeyHash: hashText(idempotencyKey) } : {}),
      ...(typeof parentIdempotencyKey === "string" ? { parentIdempotencyKeyHash: hashText(parentIdempotencyKey) } : {}),
    });
  };
}

function automaticMemoryWritebackDecision(
  state: AutomaticMemoryWritebackState,
  options: AutomaticMemoryWritebackOptions,
): (
  | ({ write: true } & AutomaticMemoryWritebackDecision)
  | {
    write: false;
    skipReason: AutomaticMemoryWritebackRejectionReason | "duplicate_pending";
  }
) {
  const env = options.env ?? process.env;
  if (!memoryWritebackEnabled(env)) return { write: false, skipReason: "disabled" };
  if (!options.sessionKey?.trim()) return { write: false, skipReason: "session_missing" };
  if (!options.repositoryScope) {
    return {
      write: false,
      skipReason: options.repositoryScopeReason
        ?? (options.repositoryScopeError ? "workspace_scope_unavailable" : "workspace_scope_missing"),
    };
  }

  const route = memoraxAddOptionsFromContext({ mode: "default" }, env);
  if (!route.ok) throw new Error(route.error);
  const contentType = route.options.contentType ?? "auto";
  const sessionKey = options.sessionKey.trim();
  const maxMessageChars = memoryWritebackMaxMessageChars(env);
  const rawUserText = options.userText?.trim() ?? "";
  const assistantOutput = options.assistantText ?? "";
  const assistantImpact = stripLeadingMemoryImpactParagraph(assistantOutput);
  const rawAssistantText = assistantImpact.text.trim();
  if (assistantImpact.removedParagraphs > 0) {
    state.diagnosticLogger("memory.automatic_writeback.impact_stripped", {
      sessionKeyHash: hashText(sessionKey),
      removedParagraphs: assistantImpact.removedParagraphs,
      originalChars: options.assistantText?.length ?? 0,
      keptChars: rawAssistantText.length,
    });
  }
  if (!rawUserText) return { write: false, skipReason: "user_prompt_empty" };
  if (!rawAssistantText) return { write: false, skipReason: "assistant_text_empty" };
  const prepareMessage = (text: string, role: WritebackMessage["role"]): string => {
    if (contentType !== "code") {
      const limit = Math.min(maxMessageChars, MEMORAX_DIALOGUE_MAX_MESSAGE_CHARS);
      const result = redactBoundedMemoryPayloadText(text, limit);
      logAutomaticMemoryPayloadRedaction(state, sessionKey, role, text, result);
      if (result.truncated) {
        state.diagnosticLogger("memory.automatic_writeback.truncated", {
          sessionKeyHash: hashText(sessionKey),
          role,
          keptChars: countAddTextChars(result.text),
          maxChars: limit,
        });
      }
      return result.text;
    }
    const bound = (value: string) =>
      limitMessageContent(value, maxMessageChars, { role, sessionKey }, state.diagnosticLogger);
    const result = redactMemoryPayloadText(bound(text));
    logAutomaticMemoryPayloadRedaction(state, sessionKey, role, text, result);
    return bound(result.text);
  };
  const userText = prepareMessage(rawUserText, "user");
  const assistantText = prepareMessage(rawAssistantText, "assistant");
  if (!hasMeaningfulMemoryPayloadText(userText)) return { write: false, skipReason: "user_prompt_empty" };
  if (!hasMeaningfulMemoryPayloadText(assistantText)) return { write: false, skipReason: "assistant_text_empty" };

  // Freeze missing-time observations before buffering or retries. Upload time
  // must never replace a native message time or pretend to be one.
  const observedAt = Date.now();
  const userTimestamp = parseNativeMessageTimestamp(options.userTimestamp);
  const assistantTimestamp = parseNativeMessageTimestamp(options.assistantTimestamp);
  const source = options.codingTurn;
  let codingTurn: PendingCodingSessionTurn | undefined;
  if (source && source.client === options.client && source.sessionId === sessionKey
    && (contentType === "auto" || contentType === "code")) {
    try {
      codingTurn = preparePendingCodingSessionTurn(source, options.repositoryScope);
    } catch { /* Invalid optional archive content must not block valid QA. */ }
    if (!codingTurn) state.diagnosticLogger("coding_sessions.attachment_skipped", { reason: "source_invalid" });
  }
  // Different native Turns can repeat identical QA while running different tools.
  // Keep ordinary QA dedupe unchanged, but do not collapse distinct archives.
  const archiveIdentity = codingTurn && source ? `:turn:${hashText(source.turnId)}` : "";
  const idempotencyKey = `automatic:${options.client}:${hashText(options.repositoryScope.effectiveUserId)}:${sessionKey}:${hashText(userText)}:${hashText(assistantText)}${contentType === "code" ? "" : `:${contentType}`}${archiveIdentity}`;
  if (hasPendingWriteback(state, idempotencyKey)) return { write: false, skipReason: "duplicate_pending" };
  return {
    write: true,
    contentType,
    client: options.client,
    sessionKey,
    idempotencyKey,
    ...(codingTurn ? { codingTurn } : {}),
    messages: [
      {
        role: "user", content: userText,
        timestamp: userTimestamp ?? observedAt,
        timestampSource: userTimestamp === undefined ? "observed" : options.userTimestampSource ?? "native",
      },
      {
        role: "assistant", content: assistantText,
        timestamp: assistantTimestamp ?? observedAt,
        timestampSource: assistantTimestamp === undefined ? "observed" : options.assistantTimestampSource ?? "native",
      },
    ],
  };
}

function stripLeadingMemoryImpactParagraph(text: string): {
  text: string;
  removedParagraphs: number;
} {
  const trimmedText = text.trimStart();
  const paragraphSeparator = /\r?\n(?:[\t ]*\r?\n)+/;
  const firstSeparator = paragraphSeparator.exec(trimmedText);
  if (!firstSeparator || firstSeparator.index === undefined) {
    return { text, removedParagraphs: 0 };
  }
  const paragraph = trimmedText.slice(0, firstSeparator.index).trim();
  const followingText = trimmedText
    .slice(firstSeparator.index + firstSeparator[0].length)
    .trimStart();
  if (!followingText || !isMemoryImpactParagraph(paragraph)) {
    return { text, removedParagraphs: 0 };
  }
  return { text: followingText, removedParagraphs: 1 };
}

function isMemoryImpactParagraph(paragraph: string): boolean {
  if (!paragraph || paragraph.length > MEMORY_IMPACT_MAX_PARAGRAPH_CHARS) return false;
  if (!MEMORY_IMPACT_LABEL_PATTERN.test(paragraph)) return false;
  const lines = paragraph.split(/\r?\n/);
  if (lines.some((line) => /^(?:#{1,6}(?:\s|$)|[-+*]\s|\d+[.)]\s|>|```|~~~)/.test(line.trimStart()))) {
    return false;
  }
  return /^(?:这次|本次|本轮|此次|本任务|这个任务)(?:中|里)?[,，]?\s*(?:我|我们)?\s*(?:参考|采用|使用|借助|依据|遵循|应用|结合)了?[\s\S]{0,80}MemoraX Code/u.test(paragraph)
    || /^(?:我|我们)(?:在)?(?:这次|本次|本轮|此次|本任务|这个任务)?(?:中|里)?[,，]?\s*(?:参考|采用|使用|借助|依据|遵循|应用|结合)了?[\s\S]{0,80}MemoraX Code/u.test(paragraph)
    || /^MemoraX Code[\s\S]{0,160}(?:帮我|帮我们|帮助(?:了)?我|帮助(?:了)?我们|让我|让我们|指导(?:了)?我|指导(?:了)?我们|使我|使我们)/u.test(paragraph)
    || /^(?:(?:This time|For this (?:task|turn))[, ]+)?(?:I|We)\s+(?:used|applied|followed|consulted|referenced|relied on|drew on)\b[\s\S]{0,80}MemoraX Code/i.test(paragraph)
    || /^(?:MemoraX Code|Memory from MemoraX Code)[\s\S]{0,160}\b(?:helped|guided|informed|led|kept|prevented|allowed|enabled)\b/i.test(paragraph);
}

function logAutomaticMemoryPayloadRedaction(
  state: AutomaticMemoryWritebackState,
  sessionKey: string,
  role: WritebackMessage["role"],
  originalText: string,
  result: { text: string; redacted: boolean; counts: Readonly<Partial<Record<MemoryPayloadRedactionKind, number>>> },
): void {
  if (!result.redacted) return;
  state.diagnosticLogger("memory.automatic_writeback.redacted", {
    sessionKeyHash: hashText(sessionKey),
    role,
    originalChars: originalText.length,
    redactedChars: result.text.length,
    counts: result.counts,
  });
}

async function enqueueAutomaticMemoryWritebackAsync(
  state: AutomaticMemoryWritebackState,
  decision: AutomaticMemoryWritebackDecision & {
    dedupeKeys?: string[];
    flushReason?: string;
    turnCount?: number;
    sourceTurns?: MemoryWritebackSourceTurn[];
  },
  options: AutomaticMemoryWritebackOptions,
): Promise<void> {
  try {
    if (decision.messages.some((message) => redactMemoryPayloadText(message.content).redacted)) {
      state.diagnosticLogger("memory.writeback.redaction_rejected", {
        source: options.memoryObservabilitySource ?? "automatic_writeback",
        messageCount: decision.messages.length,
      });
      throw new Error("automatic writeback content must be redacted before provider dispatch");
    }
    const env = options.env ?? process.env;
    const contentType = decision.contentType ?? "code";
    const preparation: PendingDispatchPreparation | undefined = options.repositoryScope
      ? {
        client: decision.client,
        sessionKey: decision.sessionKey,
        repositoryScope: options.repositoryScope,
        discarded: false,
      }
      : undefined;
    if (preparation) state.inFlightPreparations.add(preparation);
    let parts: CombinedWritebackPart[];
    try {
      parts = options.repositoryScope && (contentType === "auto" || contentType === "code")
        ? await combinedMemoryWritebackParts(decision, {
          repositoryScope: options.repositoryScope,
          env,
          readCodingSessionTurn: state.readCodingSessionTurn,
          diagnosticLogger: state.diagnosticLogger,
        })
        : contentType === "code"
          ? memoryWritebackAddParts(decision, env)
          : [{ idempotencyKey: decision.idempotencyKey, messages: decision.messages, chunk: undefined }];
    } finally {
      if (preparation) state.inFlightPreparations.delete(preparation);
    }
    if (preparation?.discarded) {
      releasePendingWritebacks(state, [decision.idempotencyKey, ...(decision.dedupeKeys ?? [])]);
      state.diagnosticLogger("memory.automatic_writeback", {
        scheduled: false,
        skipReason: "buffer_scope_upgraded",
        sessionKeyHash: hashText(decision.sessionKey),
        idempotencyKeyHash: hashText(decision.idempotencyKey),
      });
      return;
    }
    for (const [index, part] of parts.entries()) {
      // Sticky per-part flag: once an attachment is rejected and degraded to
      // QA-only, subsequent transport/5xx retries must never re-attach it.
      let attachmentDegraded = false;
      for (let attempt = 1; attempt <= AUTOMATIC_MEMORY_WRITEBACK_MAX_ATTEMPTS; attempt += 1) {
        const configResult = memoraxConfigFromEnv(options.env);
        const invokePart = (codingContext: CodingSessionAttachment | undefined) => invokeMemoraxMemoryProvider({
          sessionId: decision.sessionKey,
          prompt: part.messages.find((message) => message.role === "user")?.content ?? "",
        }, {
          provider_id: "memory.memorax",
          slot: "state_context",
          operation: "writeback",
          context: {
            idempotencyKey: part.idempotencyKey,
            messages: part.messages,
            contentType,
            mode: "default",
            ...(part.chunk ? { chunk: part.chunk } : {}),
          },
        }, {
          ...(configResult.ok ? { config: configResult.config } : {}),
          env: options.env,
          fetchImpl: options.fetchImpl,
          observability: options.memoryObservability,
          observabilitySource: options.memoryObservabilitySource ?? "automatic_writeback",
          relatedTurns: options.relatedTurns,
          repositoryScope: options.repositoryScope,
          traceContext: options.traceContext,
          diagnosticLogger: state.diagnosticLogger,
          ...(codingContext ? { codingContext } : {}),
          writebackAttempt: {
            attempt,
            maxAttempts: AUTOMATIC_MEMORY_WRITEBACK_MAX_ATTEMPTS,
          },
        });
        const attached = attachmentDegraded ? undefined : part.codingContext;
        let response = await invokePart(attached);
        if (!response.ok && attached && isDegradableCodingContextRejection(response)) {
          attachmentDegraded = true;
          const rejection = response;
          response = await invokePart(undefined);
          state.diagnosticLogger("coding_sessions.attachment_degraded", {
            client: attached.client,
            httpStatus: rejection.httpStatus,
            serverErrorCode: rejection.serverErrorCode,
            attachmentBytes: safeAttachmentBytes(attached),
            itemTypeCounts: codingContextItemTypeCounts(attached),
            fallbackOutcome: response.ok
              ? "accepted"
              : isRetryableAutomaticMemoryWritebackFailure(response)
                ? "retryable"
                : "qa_rejected",
          });
        }
        const retryDelayMs = !response.ok && attempt < AUTOMATIC_MEMORY_WRITEBACK_MAX_ATTEMPTS
          ? automaticMemoryWritebackRetryDelayMs(response, attempt)
          : undefined;
        const retrying = retryDelayMs !== undefined;
        state.diagnosticLogger("memory.automatic_writeback", {
          scheduled: true,
          accepted: response.ok,
          sessionKeyHash: hashText(decision.sessionKey),
          idempotencyKeyHash: hashText(part.idempotencyKey),
          parentIdempotencyKeyHash: part.idempotencyKey === decision.idempotencyKey ? undefined : hashText(decision.idempotencyKey),
          flushReason: decision.flushReason,
          turnCount: decision.turnCount,
          partIndex: parts.length > 1 ? index : undefined,
          partCount: parts.length > 1 ? parts.length : undefined,
          attempt,
          maxAttempts: AUTOMATIC_MEMORY_WRITEBACK_MAX_ATTEMPTS,
          retrying,
          retryDelayMs,
          dispatchReceipt: response.ok ? response.result.dispatch_receipt ?? null : undefined,
          error: response.ok ? undefined : response.error,
          errorKind: response.ok ? undefined : response.errorKind,
          httpStatus: response.ok ? undefined : response.httpStatus,
        });
        if (response.ok) {
          if (response.result.quota && configResult.ok) {
            queueQuotaNoticeBestEffort(state, configResult.config, response.result.quota);
          }
          break;
        }
        if (!retrying) {
          // Persist only the terminal outcome, after the existing retry decision.
          recordAutomaticAddFailure(response, {
            memoraxCodeHome: state.memoraxCodeHome,
            env: options.env,
            client: decision.client,
            sessionId: decision.sessionKey,
            turnId: (decision.turnCount ?? 1) === 1 ? options.traceContext?.turnId : undefined,
          });
          releasePendingWritebacks(state, [decision.idempotencyKey, ...(decision.dedupeKeys ?? [])]);
          return;
        }
        await delayAutomaticMemoryWritebackRetry(retryDelayMs);
      }
    }
  } catch (error) {
    releasePendingWritebacks(state, [decision.idempotencyKey, ...(decision.dedupeKeys ?? [])]);
    recordAutomaticAddFailure(undefined, {
      memoraxCodeHome: state.memoraxCodeHome,
      env: options.env,
      client: decision.client,
      sessionId: decision.sessionKey,
      turnId: (decision.turnCount ?? 1) === 1 ? options.traceContext?.turnId : undefined,
    }, error);
    state.diagnosticLogger("memory.automatic_writeback", {
      scheduled: true,
      accepted: false,
      sessionKeyHash: hashText(decision.sessionKey),
      idempotencyKeyHash: hashText(decision.idempotencyKey),
      flushReason: decision.flushReason,
      turnCount: decision.turnCount,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function flushAutomaticMemoryWritebackBuffer(
  state: AutomaticMemoryWritebackState,
  decision: MemoryWritebackBufferedDecision,
  options: MemoryWritebackBufferedOptions,
): void {
  trackAutomaticMemoryWriteback(
    state,
    enqueueAutomaticMemoryWritebackAsync(state, decision, {
      client: decision.client,
      sessionKey: options.sessionKey,
      env: options.env,
      fetchImpl: options.fetchImpl,
      memoryObservability: options.memoryObservability,
      memoryObservabilitySource: options.memoryObservabilitySource,
      relatedTurns: options.relatedTurns,
      repositoryScope: options.repositoryScope,
      traceContext: options.traceContext,
    }),
  );
}

function trackAutomaticMemoryWriteback(
  state: AutomaticMemoryWritebackState,
  writeback: Promise<void>,
): void {
  state.inFlight.add(writeback);
  void writeback.then(
    () => state.inFlight.delete(writeback),
    () => state.inFlight.delete(writeback),
  );
}

function queueQuotaNoticeBestEffort(
  state: AutomaticMemoryWritebackState,
  config: MemoraxAdapterConfig,
  quota: MemoraxQuotaSnapshot,
): void {
  try {
    state.queueQuotaNotice?.(config, quota);
  } catch {
    state.diagnosticLogger("memory.automatic_writeback.quota_notice_queue_failed", {});
  }
}

function hasPendingWriteback(state: AutomaticMemoryWritebackState, idempotencyKey: string): boolean {
  prunePendingWritebacks(state);
  return state.pendingWritebacks.has(idempotencyKey);
}

function reservePendingWriteback(state: AutomaticMemoryWritebackState, idempotencyKey: string): void {
  reservePendingWritebacks(state, [idempotencyKey]);
}

function reservePendingWritebacks(state: AutomaticMemoryWritebackState, idempotencyKeys: string[]): void {
  prunePendingWritebacks(state);
  const expiresAt = Date.now() + WRITEBACK_DEDUPE_TTL_MS;
  for (const idempotencyKey of idempotencyKeys) {
    state.pendingWritebacks.set(idempotencyKey, expiresAt);
  }
  while (state.pendingWritebacks.size > WRITEBACK_DEDUPE_MAX) {
    const oldest = state.pendingWritebacks.keys().next().value;
    if (typeof oldest !== "string") break;
    state.pendingWritebacks.delete(oldest);
  }
}

function releasePendingWriteback(state: AutomaticMemoryWritebackState, idempotencyKey: string): void {
  state.pendingWritebacks.delete(idempotencyKey);
}

function releasePendingWritebacks(state: AutomaticMemoryWritebackState, idempotencyKeys: string[]): void {
  for (const idempotencyKey of idempotencyKeys) releasePendingWriteback(state, idempotencyKey);
}

function prunePendingWritebacks(state: AutomaticMemoryWritebackState, now = Date.now()): void {
  for (const [key, expiresAt] of state.pendingWritebacks.entries()) {
    if (expiresAt <= now) state.pendingWritebacks.delete(key);
  }
}

function limitMessageContent(
  content: string,
  maxChars: number,
  fields?: { role: WritebackMessage["role"]; sessionKey: string },
  diagnosticLogger: MemoryDiagnosticLogger = () => {},
): string {
  if (content.length <= maxChars) return content;
  const prefix = content.slice(0, maxChars);
  const kept = (/\S$/.test(prefix) && /^\S/.test(content.slice(maxChars)))
    ? prefix.replace(/\S+$/, "").trim()
    : prefix.trim();
  diagnosticLogger("memory.automatic_writeback.truncated", {
    sessionKeyHash: hashOptionalText(fields?.sessionKey),
    role: fields?.role,
    originalChars: content.length,
    keptChars: kept.length,
    maxChars,
  });
  return kept;
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function hashOptionalText(text: string | undefined): string | undefined {
  return text?.trim() ? hashText(text.trim()) : undefined;
}

function automaticMemoryWritebackRetryDelayMs(
  failure: MemoraxInvocationFailure,
  attempt: number,
): number | undefined {
  if (!isRetryableAutomaticMemoryWritebackFailure(failure)) return undefined;
  const requestedDelayMs = failure.retryAfterMs ?? AUTOMATIC_MEMORY_WRITEBACK_RETRY_DELAY_MS * attempt;
  return Math.min(
    AUTOMATIC_MEMORY_WRITEBACK_MAX_RETRY_DELAY_MS,
    Math.max(0, requestedDelayMs),
  );
}

function isRetryableAutomaticMemoryWritebackFailure(failure: MemoraxInvocationFailure): boolean {
  if (failure.errorKind === "timeout" || failure.errorKind === "transport") return true;
  if (failure.errorKind !== "http" || failure.httpStatus === undefined) return false;
  return failure.httpStatus === 408
    || failure.httpStatus === 429
    || failure.httpStatus >= 500;
}

function isDegradableCodingContextRejection(failure: MemoraxInvocationFailure): boolean {
  if (failure.errorKind !== "http" || failure.httpStatus === undefined) return false;
  if (failure.httpStatus === 413) {
    return failure.serverErrorCode === "CODING_CONTEXT_TOO_LARGE"
      || failure.serverErrorCode === "ADD_BODY_TOO_LARGE";
  }
  if (failure.httpStatus === 422) {
    return failure.codingContextValidationFailed === true;
  }
  return false;
}

function safeAttachmentBytes(attachment: CodingSessionAttachment): number | undefined {
  try {
    return pythonCanonicalJsonBytes(attachment);
  } catch {
    return undefined;
  }
}

function codingContextItemTypeCounts(attachment: CodingSessionAttachment): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of attachment.items) {
    counts[item.type] = (counts[item.type] ?? 0) + 1;
  }
  return counts;
}

async function delayAutomaticMemoryWritebackRetry(delayMs: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}
