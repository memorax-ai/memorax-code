import type {
  AutomaticMemoryWritebackClient,
  AutomaticMemoryWritebackEnqueue,
  AutomaticMemoryWritebackOptions,
  AutomaticMemoryWritebackRejectionReason,
  AutomaticMemoryWritebackTiming,
} from "./automatic-writeback.js";
import type { ConfiguredRepositoryMemoryResult } from "./repository-session.js";
import type { CodingSessionSourceTurn } from "../coding-sessions/coding-turn.js";
import {
  repositoryMemoryScopeCanBindGeneralWorkspace,
  repositoryMemoryScopeCanUpgradeFromDegradedGit,
  repositoryMemoryScopesMatch,
  type RepositoryMemoryScope,
  type RepositoryMemoryScopeFailureReason,
} from "../repository/scope.js";
import type { TraceContext } from "../trace/context.js";
import { parseNativeMessageTimestamp } from "../shared/message-time.js";

export type MemoryTurnClient = AutomaticMemoryWritebackClient;

export type MemoryTurnKey = Readonly<{
  client: MemoryTurnClient;
  sessionId: string;
  clientTurnId: string;
}>;

export type MemoryTurnStart = MemoryTurnKey & Readonly<{
  cwd?: string;
  workspaceKind?: string;
  transcriptPath?: string;
  databasePath?: string;
  eventStartSeq?: number;
  createdAt: number;
  sessionTurnIndex?: number;
  traceContext?: TraceContext;
  repositoryMemory: ConfiguredRepositoryMemoryResult;
}>;

export type MemoryTurnState = Omit<MemoryTurnStart, "repositoryMemory"> & Readonly<{
  repositoryScope?: RepositoryMemoryScope;
  repositoryScopeError?: string;
  repositoryScopeReason?: "config_missing" | RepositoryMemoryScopeFailureReason;
}>;

export type MemoryTurnWritebackSkipReason =
  | "turn_metadata_mismatch"
  | ExplicitTurnDiscardReason
  | "config_missing"
  | RepositoryMemoryScopeFailureReason
  | AutomaticMemoryWritebackRejectionReason;

export type MemoryTurnMetadataDisposition = "consumed" | "retained" | "absent";

export type MemoryTurnWritebackResult =
  | { scheduled: true; metadataDisposition: MemoryTurnMetadataDisposition }
  | {
    scheduled: false;
    reason: MemoryTurnWritebackSkipReason;
    metadataDisposition: Exclude<MemoryTurnMetadataDisposition, "consumed">;
  };

export type MemoryTurnCompletion = Readonly<AutomaticMemoryWritebackTiming & {
  key: MemoryTurnKey;
  metadata?: MemoryTurnState;
  resolveRepositoryMemory: () => Promise<ConfiguredRepositoryMemoryResult>;
  userText: string;
  assistantText: string;
  // Claude's native user UUID is resolved after its start observation key.
  nativeTurnId?: string;
  codingTurn?: CodingSessionSourceTurn;
  searchAssistantText?: string;
  writeback: Omit<AutomaticMemoryWritebackOptions, "userText" | "assistantText" | "repositoryScope" | "codingTurn">;
}>;

export type MemoryMaterializedTurn = Readonly<{
  key: MemoryTurnKey;
  repositoryScope: RepositoryMemoryScope;
  userText: string;
  assistantText: string;
}>;

type ExplicitTurnDiscardReason = "interrupted" | "rolled_back";
export type MemoryTurnDiscardReason = ExplicitTurnDiscardReason | "superseded";

export type MemoryTurnCoordinatorOptions = {
  automaticWriteback: AutomaticMemoryWritebackEnqueue;
  onTurnMaterialized?: (turn: MemoryMaterializedTurn) => void;
  onTurnDiscarded?: (key: MemoryTurnKey, reason: MemoryTurnDiscardReason) => void;
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
  cleanupIntervalMs?: number;
};

export type MemoryTurnCoordinator = {
  recordTurnStart(input: MemoryTurnStart): MemoryTurnState;
  getTurn(key: MemoryTurnKey): MemoryTurnState | undefined;
  latestTurn(input: {
    client: MemoryTurnClient;
    sessionId: string;
    excludeClientTurnId?: string;
  }): MemoryTurnState | undefined;
  discardTurn(key: MemoryTurnKey, reason: MemoryTurnDiscardReason): boolean;
  completeMaterializedTurn(input: MemoryTurnCompletion): Promise<MemoryTurnWritebackResult>;
  pruneExpired(): void;
  size(client?: MemoryTurnClient): number;
  close(): void;
};

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_CLEANUP_INTERVAL_MS = 60 * 1000;

export function createMemoryTurnCoordinator(options: MemoryTurnCoordinatorOptions): MemoryTurnCoordinator {
  const turns = new Map<string, MemoryTurnState>();
  const discardedTurns = new Map<string, ExplicitTurnDiscardReason>();
  const now = options.now ?? (() => Date.now());
  const ttlMs = positiveInteger(options.ttlMs, DEFAULT_TTL_MS);
  const maxEntries = positiveInteger(options.maxEntries, DEFAULT_MAX_ENTRIES);
  const cleanupIntervalMs = positiveInteger(options.cleanupIntervalMs, DEFAULT_CLEANUP_INTERVAL_MS);
  const timer = setInterval(() => cleanupExpired(turns, now(), ttlMs), cleanupIntervalMs);
  timer.unref?.();

  return {
    recordTurnStart(input) {
      const state: MemoryTurnState = {
        client: input.client,
        sessionId: input.sessionId,
        clientTurnId: input.clientTurnId,
        cwd: input.cwd,
        workspaceKind: input.workspaceKind,
        transcriptPath: input.transcriptPath,
        databasePath: input.databasePath,
        eventStartSeq: input.eventStartSeq,
        createdAt: input.createdAt,
        sessionTurnIndex: input.sessionTurnIndex,
        traceContext: input.traceContext,
        ...(input.repositoryMemory.ok && input.repositoryMemory.memory.scope
          ? { repositoryScope: input.repositoryMemory.memory.scope }
          : {}),
        ...(!input.repositoryMemory.ok
          ? {
            repositoryScopeError: input.repositoryMemory.error,
            repositoryScopeReason: input.repositoryMemory.reason,
          }
          : {}),
      };
      turns.set(turnKey(state), state);
      evictOldest(turns, maxEntries);
      return state;
    },
    getTurn(key) {
      return turns.get(turnKey(key));
    },
    latestTurn(input) {
      return [...turns.values()]
        .filter((turn) => (
          turn.client === input.client
          && turn.sessionId === input.sessionId
          && turn.clientTurnId !== input.excludeClientTurnId
        ))
        .sort((left, right) => right.createdAt - left.createdAt)[0];
    },
    discardTurn(key, reason) {
      const id = turnKey(key);
      if (reason !== "superseded") {
        discardedTurns.set(id, reason);
        evictOldest(discardedTurns, maxEntries);
      }
      const discarded = turns.delete(id);
      try {
        options.onTurnDiscarded?.(key, reason);
      } catch {
        // Optional search guidance cannot change explicit metadata discard.
      }
      return discarded;
    },
    async completeMaterializedTurn(input) {
      const observedAt = now();
      const reject = (
        reason: MemoryTurnWritebackSkipReason,
      ): MemoryTurnWritebackResult => ({
        scheduled: false,
        reason,
        metadataDisposition: turnMetadataDisposition(turns, input, false),
      });
      const id = turnKey(input.key);
      const discarded = discardedTurns.get(id);
      if (discarded) return reject(discarded);
      if (input.metadata && turnKey(input.metadata) !== id) {
        return reject("turn_metadata_mismatch");
      }
      if (input.metadata?.repositoryScopeReason || (input.metadata && !input.metadata.repositoryScope)) {
        return reject(input.metadata.repositoryScopeReason ?? "workspace_scope_unavailable");
      }
      const current = await input.resolveRepositoryMemory();
      const discardedDuringResolution = discardedTurns.get(id);
      if (discardedDuringResolution) return reject(discardedDuringResolution);
      if (!current.ok) return reject(current.reason);
      const currentScope = current.memory.scope;
      if (!currentScope) {
        return reject(input.metadata ? "workspace_scope_mismatch" : "workspace_scope_unavailable");
      }
      let repositoryScope = input.metadata?.repositoryScope ?? currentScope;
      if (
        input.metadata?.repositoryScope
        && !repositoryMemoryScopesMatch(input.metadata.repositoryScope, currentScope)
      ) {
        if (
          !repositoryMemoryScopeCanUpgradeFromDegradedGit(input.metadata.repositoryScope, currentScope)
          && !repositoryMemoryScopeCanBindGeneralWorkspace(input.metadata.repositoryScope, currentScope)
        ) {
          return reject("workspace_scope_mismatch");
        }
        // First-cwd binding was validated by the session resolver; preserve this
        // same Turn's QA while adopting the newly established physical root.
        repositoryScope = currentScope;
      }
      try {
        options.onTurnMaterialized?.({
          key: input.key, repositoryScope, userText: input.userText,
          assistantText: input.searchAssistantText ?? input.assistantText,
        });
      } catch {
        // Optional search guidance cannot change automatic Add acceptance.
      }
      const userTimestamp = parseNativeMessageTimestamp(input.userTimestamp);
      const assistantTimestamp = parseNativeMessageTimestamp(input.assistantTimestamp);
      let acceptance: ReturnType<AutomaticMemoryWritebackEnqueue>;
      try {
        acceptance = options.automaticWriteback({
          ...input.writeback,
          userText: input.userText,
          assistantText: input.assistantText,
          ...(input.codingTurn?.client === input.key.client
            && input.codingTurn.sessionId === input.key.sessionId
            && input.codingTurn.turnId === (input.key.client === "claude-code"
              ? input.nativeTurnId ?? input.key.clientTurnId : input.key.clientTurnId)
            ? { codingTurn: input.codingTurn } : {}),
          // Metadata.createdAt is a start observation, not native message time.
          // Keep that distinction even when a legacy record has no timestamp.
          userTimestamp: userTimestamp
            ?? parseNativeMessageTimestamp(input.metadata?.createdAt) ?? observedAt,
          assistantTimestamp: assistantTimestamp ?? observedAt,
          userTimestampSource: userTimestamp === undefined
            ? "observed" : input.userTimestampSource ?? "native",
          assistantTimestampSource: assistantTimestamp === undefined
            ? "observed" : input.assistantTimestampSource ?? "native",
          repositoryScope,
        });
      } catch {
        acceptance = { accepted: false, reason: "decision_error" };
      }
      if (!acceptance.accepted) {
        return reject(acceptance.reason);
      }
      return {
        scheduled: true,
        metadataDisposition: turnMetadataDisposition(turns, input, true),
      };
    },
    pruneExpired() {
      cleanupExpired(turns, now(), ttlMs);
    },
    size(client) {
      cleanupExpired(turns, now(), ttlMs);
      return client === undefined
        ? turns.size
        : [...turns.values()].filter((turn) => turn.client === client).length;
    },
    close() {
      clearInterval(timer);
      turns.clear();
      discardedTurns.clear();
    },
  };
}

function turnKey(key: MemoryTurnKey): string {
  return JSON.stringify([key.client, key.sessionId, key.clientTurnId.trim()]);
}

function turnMetadataDisposition(
  turns: Map<string, MemoryTurnState>,
  completion: Pick<MemoryTurnCompletion, "key" | "metadata">,
  consume: false,
): Exclude<MemoryTurnMetadataDisposition, "consumed">;
function turnMetadataDisposition(
  turns: Map<string, MemoryTurnState>,
  completion: Pick<MemoryTurnCompletion, "key" | "metadata">,
  consume: true,
): MemoryTurnMetadataDisposition;
function turnMetadataDisposition(
  turns: Map<string, MemoryTurnState>,
  completion: Pick<MemoryTurnCompletion, "key" | "metadata">,
  consume: boolean,
): MemoryTurnMetadataDisposition {
  const key = turnKey(completion.key);
  const current = turns.get(key);
  if (!current) return "absent";
  // Scope resolution can yield while the same Turn key is re-registered.
  // Consume only the completion's original snapshot, preserving replacement state.
  if (!consume || !completion.metadata || current !== completion.metadata) return "retained";
  turns.delete(key);
  return "consumed";
}

function cleanupExpired(turns: Map<string, MemoryTurnState>, nowMs: number, ttlMs: number): void {
  for (const [key, turn] of turns.entries()) {
    if (nowMs - turn.createdAt > ttlMs) turns.delete(key);
  }
}

function evictOldest<T>(entries: Map<string, T>, maxEntries: number): void {
  if (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
}

function positiveInteger(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
