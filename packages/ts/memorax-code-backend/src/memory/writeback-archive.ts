import { codingSessionAttachment, materializePendingCodingSessionTurn } from "../coding-sessions/attachment.js";
import type { PreparedSessionTurn } from "../coding-sessions/coding-turn.js";
import { CODING_SESSION_BATCH_MAX_BYTES, type CodingSessionAttachment, type CodingSessionTurnReader, type PendingCodingSessionTurn } from "../coding-sessions/contracts.js";
import { codingSessionsEnabled, loadMemoraxCodeConfig } from "../config/memorax-code.js";
import type { RepositoryMemoryScope } from "../repository/scope.js";
import type { MemoryDiagnosticLogger } from "./observability.js";
import type { MemoryWritebackSourceTurn } from "./writeback-buffer.js";
import { memoryWritebackAddParts, type MemoryWritebackAddPart, type WritebackMessage } from "./writeback-chunk.js";

export type CombinedWritebackPart = MemoryWritebackAddPart & { codingContext?: CodingSessionAttachment };
type MaterializedTurn = { index: number; messages: WritebackMessage[]; archive?: PreparedSessionTurn };

function hasValidArchiveShape({ items }: PreparedSessionTurn): boolean {
  // The Add contract requires a single opening user and a single closing final answer.
  return items.length >= 2 && items.every((item, index) => {
    const user = item.type === "message" && item.role === "user";
    const final = item.type === "message" && item.role === "assistant" && item.phase === "final_answer";
    return user === (index === 0) && final === (index === items.length - 1);
  });
}

export async function combinedMemoryWritebackParts(
  decision: {
    contentType?: "auto" | "work" | "code" | "dialogue";
    idempotencyKey: string;
    messages: WritebackMessage[];
    codingTurn?: PendingCodingSessionTurn;
    sourceTurns?: MemoryWritebackSourceTurn[];
  },
  options: {
    repositoryScope: RepositoryMemoryScope;
    env: Record<string, string | undefined>;
    readCodingSessionTurn?: CodingSessionTurnReader;
    diagnosticLogger: MemoryDiagnosticLogger;
  },
): Promise<CombinedWritebackPart[]> {
  const { repositoryScope: scope, env } = options;
  const contentType = decision.contentType ?? "code";
  const qaParts = (): CombinedWritebackPart[] => contentType === "code"
    ? memoryWritebackAddParts(decision, env)
    : [{ idempotencyKey: decision.idempotencyKey, messages: decision.messages }];
  if (!codingSessionsEnabled(env, loadMemoraxCodeConfig(env.MEMORAX_CODE_HOME))) {
    return qaParts();
  }
  const turns: MaterializedTurn[] = [];
  for (const [index, source] of (decision.sourceTurns ?? [decision]).entries()) {
    let archive: PreparedSessionTurn | undefined;
    if (source.codingTurn) {
      try {
        archive = await materializePendingCodingSessionTurn(source.codingTurn, scope, options.readCodingSessionTurn);
      } catch { /* Missing or changed native files do not invalidate accepted QA. */ }
      if (!archive) options.diagnosticLogger("coding_sessions.attachment_skipped", { reason: "source_unavailable_or_changed" });
    }
    turns.push({ index, messages: source.messages, ...(archive ? { archive } : {}) });
  }
  if (!turns.some((turn) => turn.archive)) return qaParts();

  // Non-code routes keep main's whole-message dispatch and never acquire code chunks.
  if (contentType !== "code") {
    try {
      const archives = turns.flatMap((turn) => turn.archive ? [turn.archive] : []);
      const valid = archives.filter(hasValidArchiveShape);
      if (valid.length < archives.length) {
        options.diagnosticLogger("coding_sessions.attachment_skipped", {
          reason: "invalid_turn_shape", count: archives.length - valid.length,
        });
      }
      if (!valid.length) return qaParts();
      const codingContext = codingSessionAttachment(valid, scope);
      if (Buffer.byteLength(JSON.stringify(codingContext), "utf8") <= CODING_SESSION_BATCH_MAX_BYTES) {
        return [{ ...qaParts()[0], codingContext }];
      }
      options.diagnosticLogger("coding_sessions.attachment_skipped", { reason: "batch_exceeds_archive_limit" });
    } catch {
      options.diagnosticLogger("coding_sessions.attachment_skipped", { reason: "assembly_failed" });
    }
    return qaParts();
  }

  let attachmentAssemblyFailed = false;
  function partsFor(group: MaterializedTurn[]): CombinedWritebackPart[] {
    const attached = new Set<string>();
    const byId = new Map(group.map((turn) => [String(turn.index), turn]));
    const parts = memoryWritebackAddParts({
      idempotencyKey: `${decision.idempotencyKey}:source:${group[0].index}`,
      messages: group.flatMap((turn) => turn.messages.map((message) => ({ ...message, sourceTurnId: String(turn.index) }))),
    }, env);
    return parts.map((part) => {
      const archives: PreparedSessionTurn[] = [];
      for (const message of part.messages) {
        const id = message.sourceTurnId!;
        const archive = byId.get(id)?.archive;
        if (!archive || attached.has(id)) continue;
        archives.push(archive);
        attached.add(id);
      }
      if (!archives.length) return part;
      try {
        return { ...part, codingContext: codingSessionAttachment(archives, scope) };
      } catch {
        attachmentAssemblyFailed = true;
        return part;
      }
    });
  }

  function fits(parts: CombinedWritebackPart[]): boolean {
    try {
      return parts.every((part) => !part.codingContext
        || Buffer.byteLength(JSON.stringify(part.codingContext), "utf8") <= CODING_SESSION_BATCH_MAX_BYTES);
    } catch {
      attachmentAssemblyFailed = true;
      return true; // The tentative archive plan will be discarded before dispatch.
    }
  }

  const result: CombinedWritebackPart[] = [];
  let group: MaterializedTurn[] = [];
  for (let turn of turns) {
    if (group.length && !fits(partsFor([...group, turn]))) {
      result.push(...partsFor(group));
      group = [];
    }
    if (!fits(partsFor([turn]))) {
      // No independent archive queue or extra QA request: a single oversized
      // attachment is skipped explicitly while the original QA still proceeds.
      options.diagnosticLogger("coding_sessions.attachment_skipped", { reason: "turn_exceeds_archive_limit" });
      turn = { index: turn.index, messages: turn.messages };
    }
    group.push(turn);
  }
  if (group.length) result.push(...partsFor(group));
  if (attachmentAssemblyFailed) {
    options.diagnosticLogger("coding_sessions.attachment_skipped", { reason: "assembly_failed" });
    return memoryWritebackAddParts(decision, env);
  }
  return result;
}
