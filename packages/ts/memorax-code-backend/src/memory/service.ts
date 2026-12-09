import { createAutomaticMemoryWritebackRuntime } from "./automatic-writeback.js";
import { recordWritebackRejection } from "./background-diagnostics.js";
import {
  createCodexMemoryHookRuntime,
  type CodexMemoryHookRuntimeOptions,
  type CodexMemoryHookWritebackResult,
} from "../clients/codex/memory-hook-runtime.js";
import {
  createClaudeMemoryHookRuntime,
  type ClaudeMemoryHookRuntimeOptions,
  type ClaudeMemoryHookWritebackResult,
} from "../clients/claude/memory-hook-runtime.js";
import {
  createDshMemoryHookRuntime,
  type DshMemoryHookWritebackResult,
} from "../clients/dsh/memory-hook-runtime.js";
import {
  createOpenCodeMemoryHookRuntime,
  type OpenCodeMemoryHookWritebackResult,
} from "../clients/opencode/memory-hook-runtime.js";
import { createCodeBuddyMemoryHookRuntime, type CodeBuddyMemoryHookWritebackResult } from "../clients/codebuddy/memory-hook-runtime.js";
import { createTraeMemoryHookRuntime, type TraeMemoryHookWritebackResult } from "../clients/trae/memory-hook-runtime.js";
import { createCursorMemoryHookRuntime, type CursorMemoryHookPreCompactResult, type CursorMemoryHookWritebackResult } from "../clients/cursor/memory-hook-runtime.js";
import { createQoderMemoryHookRuntime, type QoderMemoryHookWritebackResult } from "../clients/qoder/memory-hook-runtime.js";
import { createAntigravityMemoryHookRuntime, type AntigravityMemoryHookWritebackResult } from "../clients/antigravity/memory-hook-runtime.js";
import { createPiMemoryHookRuntime, type PiMemoryHookWritebackResult } from "../clients/pi/memory-hook-runtime.js";
import { createMemoryTurnCoordinator } from "./turn-coordinator.js";
import { createMemorySearchGuidanceRuntime, type MemorySearchGuidanceRuntime } from "./search-guidance.js";
import {
  createRepositoryMemorySessionRuntime,
} from "./repository-session.js";
import { createPendingQuotaNoticeRuntime } from "./quota-notice.js";
import type {
  CursorPreCompactCommand,
  MemoryHookTurnStartResult,
  TurnStartCommand,
  WritebackCommand,
} from "./hook-command.js";

export type MemoryServiceOptions = Omit<
  CodexMemoryHookRuntimeOptions,
  "automaticWriteback" | "pendingQuotaNotice" | "repositoryMemorySession" | "turnCoordinator" | "searchGuidance"
> & Pick<ClaudeMemoryHookRuntimeOptions, "transcriptReadAttempts" | "transcriptRetryDelayMs">;

type MemoryHookWritebackResult =
  | CodexMemoryHookWritebackResult
  | ClaudeMemoryHookWritebackResult
  | OpenCodeMemoryHookWritebackResult
  | DshMemoryHookWritebackResult
  | CodeBuddyMemoryHookWritebackResult
  | TraeMemoryHookWritebackResult
  | CursorMemoryHookWritebackResult
  | QoderMemoryHookWritebackResult
  | AntigravityMemoryHookWritebackResult
  | PiMemoryHookWritebackResult;

export type MemoryService = {
  recordTurnStart(command: TurnStartCommand): Promise<MemoryHookTurnStartResult>;
  evaluateSearchGuidance: MemorySearchGuidanceRuntime["evaluate"];
  searchGuidanceStatus(): { enabled: boolean };
  recordPreCompact(command: CursorPreCompactCommand): Promise<CursorMemoryHookPreCompactResult>;
  writebackTurn(command: WritebackCommand): Promise<MemoryHookWritebackResult>;
  drain(): Promise<void>;
  close(): void;
};

export function createMemoryService(options: MemoryServiceOptions = {}): MemoryService {
  const searchGuidance = createMemorySearchGuidanceRuntime(options);
  const pendingQuotaNotice = createPendingQuotaNoticeRuntime({
    claimQuotaNotice: options.claimQuotaNotice,
    diagnosticLogger: options.diagnosticLogger,
    env: options.env,
  });
  const automaticWriteback = createAutomaticMemoryWritebackRuntime({
    memoraxCodeHome: options.memoraxCodeHome,
    diagnosticLogger: options.diagnosticLogger,
    queueQuotaNotice: pendingQuotaNotice.queue,
  });
  const repositoryMemorySession = createRepositoryMemorySessionRuntime({
    onScopeUpgrade: automaticWriteback.discardForScopeUpgrade,
  });
  const turnCoordinator = createMemoryTurnCoordinator({
    automaticWriteback: automaticWriteback.enqueue,
    onTurnMaterialized: searchGuidance.completeTurn,
    onTurnDiscarded: searchGuidance.discardTurn,
    now: options.now,
    ttlMs: options.ttlMs,
    maxEntries: options.maxEntries,
    cleanupIntervalMs: options.cleanupIntervalMs,
  });
  const codexHook = createCodexMemoryHookRuntime({
    ...options,
    searchGuidance,
    pendingQuotaNotice,
    repositoryMemorySession,
    turnCoordinator,
  });
  const claudeHook = createClaudeMemoryHookRuntime({
    ...options,
    searchGuidance,
    pendingQuotaNotice,
    repositoryMemorySession,
    turnCoordinator,
  });
  const openCodeHook = createOpenCodeMemoryHookRuntime({
    ...options,
    searchGuidance,
    pendingQuotaNotice,
    repositoryMemorySession,
    turnCoordinator,
  });
  const dshHook = createDshMemoryHookRuntime({
    ...options,
    searchGuidance,
    repositoryMemorySession,
    turnCoordinator,
  });
  const codeBuddyHook = createCodeBuddyMemoryHookRuntime({
    ...options,
    searchGuidance,
    pendingQuotaNotice,
    repositoryMemorySession,
    turnCoordinator,
  });
  const workBuddyHook = createCodeBuddyMemoryHookRuntime({
    ...options,
    searchGuidance,
    client: "workbuddy",
    pendingQuotaNotice,
    repositoryMemorySession,
    turnCoordinator,
  });
  const traeHook = createTraeMemoryHookRuntime({
    ...options,
    searchGuidance,
    pendingQuotaNotice,
    repositoryMemorySession,
    turnCoordinator,
  });
  const cursorHook = createCursorMemoryHookRuntime({
    ...options,
    searchGuidance,
    pendingQuotaNotice,
    repositoryMemorySession,
    turnCoordinator,
  });
  const qoderHook = createQoderMemoryHookRuntime({
    ...options, searchGuidance, pendingQuotaNotice, repositoryMemorySession, turnCoordinator,
  });
  const antigravityHook = createAntigravityMemoryHookRuntime({
    ...options, searchGuidance, pendingQuotaNotice, repositoryMemorySession, turnCoordinator,
  });
  const piHook = createPiMemoryHookRuntime({
    ...options, searchGuidance, pendingQuotaNotice, repositoryMemorySession, turnCoordinator,
  });
  async function observeWriteback(command: WritebackCommand, pending: Promise<MemoryHookWritebackResult>): Promise<MemoryHookWritebackResult> {
    const result = await pending;
    if (!result.scheduled) {
      recordWritebackRejection(result.reason, {
        memoraxCodeHome: options.memoraxCodeHome,
        env: options.env,
        client: command.client,
        sessionId: command.sessionId,
        turnId: "turnId" in command ? command.turnId
          : "promptId" in command ? command.promptId
          : "userMessageId" in command ? command.userMessageId
          : "turn" in command ? String(command.turn) : undefined,
      });
    }
    return result;
  }
  let closed = false;
  return {
    async evaluateSearchGuidance(command) {
      if (command.client === "pi" && !piHook.allowsSearchGuidance(command)) return { ok: false, reason: "context_unavailable" };
      return await searchGuidance.evaluate(command);
    },
    searchGuidanceStatus() {
      return { enabled: searchGuidance.isEnabled() };
    },
    async recordPreCompact(command) {
      return await cursorHook.recordPreCompact(command);
    },
    async recordTurnStart(command) {
      switch (command.client) {
        case "codex":
          return await codexHook.recordTurnStart(command);
        case "claude-code":
          return await claudeHook.recordTurnStart(command);
        case "opencode":
          return await openCodeHook.recordTurnStart(command);
        case "dsh":
          return await dshHook.recordTurnStart(command);
        case "codebuddy":
          return await codeBuddyHook.recordTurnStart(command);
        case "workbuddy":
          return await workBuddyHook.recordTurnStart(command);
        case "trae":
          return await traeHook.recordTurnStart(command);
        case "cursor":
          return await cursorHook.recordTurnStart(command);
        case "qoder":
          return await qoderHook.recordTurnStart(command);
        case "antigravity":
          return await antigravityHook.recordTurnStart(command);
        case "pi":
          return await piHook.recordTurnStart(command);
      }
      return unsupportedMemoryHookCommand(command);
    },
    async writebackTurn(command) {
      switch (command.client) {
        case "codex":
          return await observeWriteback(command, codexHook.writeback(command));
        case "claude-code":
          return await observeWriteback(command, claudeHook.writeback(command));
        case "opencode":
          return await observeWriteback(command, openCodeHook.writeback(command));
        case "dsh":
          return await observeWriteback(command, dshHook.writeback(command));
        case "codebuddy":
          return await observeWriteback(command, codeBuddyHook.writeback(command));
        case "workbuddy":
          return await observeWriteback(command, workBuddyHook.writeback(command));
        case "trae":
          return await observeWriteback(command, traeHook.writeback(command));
        case "cursor":
          // Cursor owns failure reporting, including retries after this request ends.
          return await cursorHook.writeback(command);
        case "qoder":
          return await observeWriteback(command, qoderHook.writeback(command));
        case "antigravity":
          return await observeWriteback(command, antigravityHook.writeback(command));
        case "pi":
          return await observeWriteback(command, piHook.writeback(command));
      }
      return unsupportedMemoryHookCommand(command);
    },
    async drain() {
      await automaticWriteback.drain();
    },
    close() {
      if (closed) return;
      closed = true;
      codexHook.close();
      claudeHook.close();
      openCodeHook.close();
      dshHook.close();
      codeBuddyHook.close();
      workBuddyHook.close();
      traeHook.close();
      cursorHook.close();
      qoderHook.close();
      antigravityHook.close();
      piHook.close();
      turnCoordinator.close();
      repositoryMemorySession.close();
      searchGuidance.close();
      automaticWriteback.close();
      pendingQuotaNotice.close();
    },
  };
}

function unsupportedMemoryHookCommand(command: never): never {
  void command;
  throw new Error("unsupported memory Hook command");
}
