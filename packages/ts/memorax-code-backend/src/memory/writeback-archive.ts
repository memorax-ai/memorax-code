import { codingSessionAttachment, materializePendingCodingSessionTurn } from "../coding-sessions/attachment.js";
import { pythonCanonicalJsonBytes, type PreparedSessionTurn } from "../coding-sessions/coding-turn.js";
import {
  CODING_SESSION_BATCH_MAX_BYTES,
  type CodingSessionAttachment,
  type CodingSessionTurnReader,
  type PendingCodingSessionTurn,
} from "../coding-sessions/contracts.js";
import type { RepositoryMemoryScope } from "../repository/scope.js";
import type { MemoryDiagnosticLogger } from "./observability.js";
import type { MemoryWritebackSourceTurn } from "./writeback-buffer.js";
import { memoryWritebackAddParts, type MemoryWritebackAddPart, type WritebackMessage } from "./writeback-chunk.js";

export type CombinedWritebackPart = MemoryWritebackAddPart & { codingContext?: CodingSessionAttachment };

type MaterializedTurn = {
  index: number;
  messages: WritebackMessage[];
  archive?: PreparedSessionTurn;
};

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
  const contentType = decision.contentType ?? "code";
  const baseParts = (): MemoryWritebackAddPart[] => (
    contentType === "code"
      ? memoryWritebackAddParts(decision, options.env)
      : [{ idempotencyKey: decision.idempotencyKey, messages: decision.messages, chunk: undefined }]
  );
  if (contentType !== "auto" && contentType !== "code") {
    return baseParts();
  }

  const { repositoryScope: scope } = options;
  const turns: MaterializedTurn[] = [];
  for (const [index, source] of (decision.sourceTurns ?? [decision]).entries()) {
    let archive: PreparedSessionTurn | undefined;
    if (source.codingTurn) {
      try {
        archive = await materializePendingCodingSessionTurn(source.codingTurn, scope, options.readCodingSessionTurn);
      } catch { /* Missing or changed native files do not invalidate accepted QA. */ }
      if (!archive) {
        options.diagnosticLogger("coding_sessions.attachment_skipped", { reason: "source_unavailable_or_changed" });
      }
    }
    turns.push({ index, messages: source.messages, ...(archive ? { archive } : {}) });
  }
  if (!turns.some((turn) => turn.archive)) return baseParts();

  if (contentType === "auto") {
    // Keep auto QA grouping intact: never chunk messages or split one auto
    // writeback buffer into multiple classified Add requests for attachments.
    const attachment = selectFittingAttachment(
      turns.flatMap((turn) => turn.archive ? [turn.archive] : []),
      scope,
      options.diagnosticLogger,
    );
    return [{
      idempotencyKey: decision.idempotencyKey,
      messages: decision.messages,
      chunk: undefined,
      ...(attachment ? { codingContext: attachment } : {}),
    }];
  }

  // Code route preserves existing chunking and attaches each materialized Turn
  // to the first chunk carrying that Turn's QA messages.
  const taggedMessages = turns.flatMap((turn) => (
    turn.messages.map((message) => ({ ...message, sourceTurnId: String(turn.index) }))
  ));
  const chunkedParts = memoryWritebackAddParts({
    idempotencyKey: decision.idempotencyKey,
    messages: taggedMessages,
  }, options.env);
  const byId = new Map(turns.map((turn) => [String(turn.index), turn]));
  const attached = new Set<string>();
  return chunkedParts.map((part) => {
    const candidates: PreparedSessionTurn[] = [];
    for (const message of part.messages) {
      const id = message.sourceTurnId;
      if (!id || attached.has(id)) continue;
      const archive = byId.get(id)?.archive;
      if (!archive) continue;
      candidates.push(archive);
      attached.add(id);
    }
    const cleanMessages = part.messages.map(({ sourceTurnId: _sourceTurnId, ...message }) => message);
    const attachment = candidates.length > 0
      ? selectFittingAttachment(candidates, scope, options.diagnosticLogger)
      : undefined;
    return {
      ...part,
      messages: cleanMessages,
      ...(attachment ? { codingContext: attachment } : {}),
    };
  });
}

function selectFittingAttachment(
  candidates: readonly PreparedSessionTurn[],
  scope: RepositoryMemoryScope,
  diagnosticLogger: MemoryDiagnosticLogger,
): CodingSessionAttachment | undefined {
  const selected: PreparedSessionTurn[] = [];
  let selectedAttachment: CodingSessionAttachment | undefined;
  for (const turn of candidates) {
    try {
      const single = codingSessionAttachment([turn], scope);
      if (pythonCanonicalJsonBytes(single) > CODING_SESSION_BATCH_MAX_BYTES) {
        diagnosticLogger("coding_sessions.attachment_skipped", { reason: "turn_exceeds_archive_limit" });
        continue;
      }
      const next = [...selected, turn];
      const combined = codingSessionAttachment(next, scope);
      if (pythonCanonicalJsonBytes(combined) > CODING_SESSION_BATCH_MAX_BYTES) {
        diagnosticLogger("coding_sessions.attachment_skipped", { reason: "batch_exceeds_archive_limit" });
        continue;
      }
      selected.push(turn);
      selectedAttachment = combined;
    } catch {
      diagnosticLogger("coding_sessions.attachment_skipped", { reason: "assembly_failed" });
    }
  }
  return selectedAttachment;
}
