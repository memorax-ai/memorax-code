import { readFile } from "node:fs/promises";
import { parseNativeMessageTimestamp } from "../../shared/message-time.js";
import {
  codingEventText,
  codingToolOutputText,
  type CodingSessionNativeSource,
  type CodingSessionSourceTurn,
  type ResponseItem,
} from "../../coding-sessions/coding-turn.js";
import type { NativeCodingSessionTurnRef } from "../../coding-sessions/contracts.js";
import { readNativeTranscriptSnapshot } from "../../shared/native-transcript-snapshot.js";
import type { TraceTurnActivity, TraceTurnTokenUsage } from "../../trace/store.js";

type JsonRecord = Record<string, unknown>;

export type ClaudeTurnTokenUsage = Extract<TraceTurnTokenUsage, { cache_read_input_tokens: number }>;
export type ClaudeTurnActivity = Extract<TraceTurnActivity, { type: "memory_cli_search" | "memory_cli_add" }>;

export type ClaudeTranscriptTurn = {
  sessionId: string;
  promptId: string;
  sessionTurnIndex: number;
  userPrompt: string;
  assistantReply: string;
  userTimestamp?: number;
  assistantTimestamp?: number;
  activities: ClaudeTurnActivity[];
  usage?: ClaudeTurnTokenUsage;
};

export type ClaudeTranscriptTurnFailureReason =
  | "transcript_unavailable"
  | "transcript_session_mismatch"
  | "turn_not_found"
  | "turn_ambiguous"
  | "user_prompt_missing"
  | "assistant_message_missing";

export type ClaudeTranscriptTurnResult =
  | { ok: true; turn: ClaudeTranscriptTurn }
  | { ok: false; reason: ClaudeTranscriptTurnFailureReason; error?: string };

export type ClaudeCodingSessionTurn = ClaudeTranscriptTurn & {
  nativeUserUuid: string;
  items: ResponseItem[];
  closedAt?: string;
  source?: CodingSessionNativeSource;
};

export type ClaudeCodingSessionTurnResult =
  | { ok: true; turn: ClaudeCodingSessionTurn }
  | { ok: false; reason: ClaudeTranscriptTurnFailureReason; error?: string };

export type ClaudeInterruptedTranscriptTurn = ClaudeTranscriptTurn & {
  interruptedAt?: string;
};

export type ClaudeInterruptedTranscriptTurnFailureReason =
  | Exclude<ClaudeTranscriptTurnFailureReason, "assistant_message_missing">
  | "turn_not_interrupted";

export type ClaudeInterruptedTranscriptTurnResult =
  | { ok: true; turn: ClaudeInterruptedTranscriptTurn }
  | {
    ok: false;
    reason: ClaudeInterruptedTranscriptTurnFailureReason;
    error?: string;
  };

export async function readClaudeTranscriptTurn(input: {
  transcriptPath: string;
  sessionId: string;
  promptId: string;
}): Promise<ClaudeTranscriptTurnResult> {
  let transcript: string;
  try {
    transcript = await readFile(input.transcriptPath, "utf8");
  } catch (error) {
    return {
      ok: false,
      reason: "transcript_unavailable",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return claudeTranscriptTurnFromJsonLines(transcript, input);
}

export async function readClaudeWritebackTurn(input: {
  transcriptPath: string;
  sessionId: string;
  promptId: string;
  endBytes?: number;
  captureCodingItems?: boolean;
  onArchiveSkipped?: (reason: string) => void;
}): Promise<ClaudeTranscriptTurnResult | ClaudeCodingSessionTurnResult> {
  try {
    const snapshot = await readNativeTranscriptSnapshot(input);
    const result = resolveClaudeCompletedTurn(
      snapshot.text,
      { sessionId: input.sessionId, promptId: input.promptId },
      input.captureCodingItems === true,
      input.onArchiveSkipped,
    );
    return result.ok && "items" in result.turn
      ? {
        ok: true,
        turn: {
          ...result.turn,
          source: { transcriptPath: input.transcriptPath, endBytes: snapshot.endBytes },
        },
      }
      : result;
  } catch (error) {
    return {
      ok: false,
      reason: "transcript_unavailable",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function readClaudeCodingSessionTurn(input: {
  transcriptPath: string;
  sessionId: string;
  promptId?: string;
  nativeUserUuid?: string;
  endBytes?: number;
}): Promise<ClaudeCodingSessionTurnResult> {
  try {
    const snapshot = await readNativeTranscriptSnapshot(input);
    const result = claudeCodingSessionTurnFromJsonLines(snapshot.text, input);
    return result.ok
      ? {
        ok: true,
        turn: {
          ...result.turn,
          source: { transcriptPath: input.transcriptPath, endBytes: snapshot.endBytes },
        },
      }
      : result;
  } catch (error) {
    return {
      ok: false,
      reason: "transcript_unavailable",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function readClaudeArchiveSource(
  ref: NativeCodingSessionTurnRef,
): Promise<CodingSessionSourceTurn | undefined> {
  if (ref.client !== "claude-code") return undefined;
  const result = await readClaudeCodingSessionTurn({
    ...ref.source,
    sessionId: ref.sessionId,
    nativeUserUuid: ref.turnId,
  });
  if (!result.ok || result.turn.nativeUserUuid !== ref.turnId || result.turn.sessionTurnIndex !== ref.turnIndex) {
    return undefined;
  }
  return { ...ref, items: result.turn.items };
}

export function claudeCodingSessionTurnFromJsonLines(
  transcript: string,
  input: { sessionId: string; promptId?: string; nativeUserUuid?: string },
): ClaudeCodingSessionTurnResult {
  const result = resolveClaudeCompletedTurn(transcript, input, true);
  if (!result.ok) return result;
  if (!("items" in result.turn)) return { ok: false, reason: "turn_ambiguous" };
  return { ok: true, turn: result.turn };
}

export async function readClaudeInterruptedTranscriptTurn(input: {
  transcriptPath: string;
  sessionId: string;
  promptId: string;
}): Promise<ClaudeInterruptedTranscriptTurnResult> {
  let transcript: string;
  try {
    transcript = await readFile(input.transcriptPath, "utf8");
  } catch (error) {
    return {
      ok: false,
      reason: "transcript_unavailable",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return claudeInterruptedTranscriptTurnFromJsonLines(transcript, input);
}

export function claudeTranscriptTurnFromJsonLines(
  transcript: string,
  input: { sessionId: string; promptId: string },
): ClaudeTranscriptTurnResult {
  return resolveClaudeCompletedTurn(transcript, input, false);
}

function resolveClaudeCompletedTurn(
  transcript: string,
  input: { sessionId: string; promptId?: string; nativeUserUuid?: string },
  captureCodingItems: boolean,
  onArchiveSkipped?: (reason: string) => void,
): ClaudeTranscriptTurnResult | ClaudeCodingSessionTurnResult {
  const requested = requestedTranscriptRecords(transcript, input.sessionId);
  if (!requested.ok) return requested;
  const records = requested.records;

  const targetNativeUuid = input.nativeUserUuid ? stringValue(input.nativeUserUuid) : undefined;
  const targetPromptId = input.promptId ? stringValue(input.promptId) : undefined;
  if (!targetNativeUuid && !targetPromptId) return { ok: false, reason: "turn_not_found" };

  const promptRecords = records.filter((record) => (
    isInteractiveUserRecord(record)
    && (targetNativeUuid
      ? stringValue(record.uuid) === targetNativeUuid
      : promptIdFromRecord(record) === targetPromptId)
  ));
  if (promptRecords.length === 0) return { ok: false, reason: "turn_not_found" };

  const resolvedPromptId = targetPromptId ?? promptIdFromRecord(promptRecords[0]!);
  if (!resolvedPromptId) return { ok: false, reason: "turn_not_found" };
  const sessionTurnIndex = interactivePromptIndex(records, resolvedPromptId);
  const { recordsByUuid, conflictingUuids } = indexRecordsByUuidChecked(records);

  const candidates: Array<{
    branch: ClaudePromptBranch;
    userPrompt: string;
    assistantReply?: string;
    assistantTimestamp?: number;
    activities: ClaudeTurnActivity[];
    usage?: ClaudeTurnTokenUsage;
  }> = [];
  let ambiguousBranch = false;
  for (const record of records) {
    if (!isCompletedAssistantRecord(record)) continue;
    const assistantReply = completedAssistantReply(record);
    const branch = promptBranch(record, recordsByUuid);
    if (branch.ambiguous) {
      ambiguousBranch = true;
      continue;
    }
    const promptRecord = branch.records[branch.records.length - 1];
    const matchesTarget = targetNativeUuid
      ? Boolean(promptRecord && stringValue(promptRecord.uuid) === targetNativeUuid)
      : branch.promptId === targetPromptId;
    if (matchesTarget && branch.userPrompt) {
      const usage = aggregateClaudeUsage(branch.assistantMessages);
      candidates.push({
        branch,
        userPrompt: branch.userPrompt,
        ...(assistantReply ? { assistantReply } : {}),
        // This dates the selected terminal transcript record; Claude does not
        // expose an independent last-token completion time in this authority.
        assistantTimestamp: parseNativeMessageTimestamp(record.timestamp),
        activities: claudeMemoryActivities(branch.assistantMessages),
        ...(usage ? { usage } : {}),
      });
    }
  }

  const terminalCandidates = maximalTerminalLineages(candidates);
  if (ambiguousBranch || terminalCandidates.length > 1) {
    return { ok: false, reason: "turn_ambiguous" };
  }
  const candidate = terminalCandidates[0];
  if (candidate?.assistantReply && sessionTurnIndex !== undefined) {
    const promptRecord = candidate.branch.records[candidate.branch.records.length - 1];
    const terminalRecord = candidate.branch.records[0];
    const nativeUserUuid = promptRecord ? stringValue(promptRecord.uuid) : undefined;
    const baseTurn: ClaudeTranscriptTurn = {
      sessionId: input.sessionId,
      promptId: resolvedPromptId,
      sessionTurnIndex,
      userPrompt: candidate.userPrompt,
      assistantReply: candidate.assistantReply,
      ...(candidate.branch.userTimestamp === undefined ? {} : { userTimestamp: candidate.branch.userTimestamp }),
      ...(candidate.assistantTimestamp === undefined ? {} : { assistantTimestamp: candidate.assistantTimestamp }),
      activities: candidate.activities,
      ...(candidate.usage ? { usage: candidate.usage } : {}),
    };
    if (!captureCodingItems) return { ok: true, turn: baseTurn };

    // Fail closed for archive attachments only when the user record identity is
    // missing, conflicting, or repeated under the same promptId.
    const distinctPromptUuids = new Set(
      promptRecords
        .filter((record) => visibleUserPrompt(record))
        .map((record) => stringValue(record.uuid))
        .filter((uuid): uuid is string => Boolean(uuid)),
    );
    if (!nativeUserUuid
      || conflictingUuids.has(nativeUserUuid)
      || (!targetNativeUuid && distinctPromptUuids.size > 1)) {
      onArchiveSkipped?.("ambiguous_user_identity");
      return { ok: true, turn: baseTurn };
    }
    const items = completedClaudeResponseItems(candidate.branch, records, recordsByUuid, conflictingUuids);
    if (!items.some((item) => item.type === "message" && item.role === "user")
      || !items.some((item) => item.type === "message" && item.role === "assistant" && item.phase === "final_answer")) {
      onArchiveSkipped?.("incomplete_archive_items");
      return { ok: true, turn: baseTurn };
    }
    const closedAt = terminalRecord ? transcriptRecordTimestamp(terminalRecord) : undefined;
    return {
      ok: true,
      turn: {
        ...baseTurn,
        nativeUserUuid,
        items,
        ...(closedAt ? { closedAt } : {}),
      },
    };
  }
  if (!promptRecords.some((record) => visibleUserPrompt(record))) {
    return { ok: false, reason: "user_prompt_missing" };
  }
  return { ok: false, reason: "assistant_message_missing" };
}

export function claudeInterruptedTranscriptTurnFromJsonLines(
  transcript: string,
  input: { sessionId: string; promptId: string },
): ClaudeInterruptedTranscriptTurnResult {
  const requested = requestedTranscriptRecords(transcript, input.sessionId);
  if (!requested.ok) return requested;
  const records = requested.records;
  const promptRecords = records.filter((record) => (
    promptIdFromRecord(record) === input.promptId && isInteractiveUserRecord(record)
  ));
  if (promptRecords.length === 0) return { ok: false, reason: "turn_not_found" };
  const sessionTurnIndex = interactivePromptIndex(records, input.promptId);
  const recordsByUuid = indexRecordsByUuid(records);

  const candidates: Array<{
    userPrompt: string;
    assistantReply: string;
    activities: ClaudeTurnActivity[];
    usage?: ClaudeTurnTokenUsage;
    interruptedAt?: string;
  }> = [];
  let ambiguousBranch = false;
  for (const record of records) {
    if (!interruptionMarker(record)) continue;
    const prompt = promptOnBranch(record, recordsByUuid, input.promptId);
    if (prompt.ambiguous) {
      ambiguousBranch = true;
      continue;
    }
    if (!prompt.userPrompt || !prompt.assistantMessages) continue;
    if (prompt.assistantMessages.some((message) => message.stop_reason === "end_turn")) continue;
    const usage = aggregateClaudeUsage(prompt.assistantMessages);
    const interruptedAt = transcriptRecordTimestamp(record);
    candidates.push({
      userPrompt: prompt.userPrompt,
      assistantReply: interruptedAssistantReply(prompt.assistantMessages),
      activities: claudeMemoryActivities(prompt.assistantMessages),
      ...(usage ? { usage } : {}),
      ...(interruptedAt ? { interruptedAt } : {}),
    });
  }

  if (ambiguousBranch || candidates.length > 1) {
    return { ok: false, reason: "turn_ambiguous" };
  }
  const candidate = candidates[0];
  if (candidate && sessionTurnIndex !== undefined) {
    return {
      ok: true,
      turn: {
        sessionId: input.sessionId,
        promptId: input.promptId,
        sessionTurnIndex,
        ...candidate,
      },
    };
  }
  if (!promptRecords.some((record) => visibleUserPrompt(record))) {
    return { ok: false, reason: "user_prompt_missing" };
  }
  return { ok: false, reason: "turn_not_interrupted" };
}

function requestedTranscriptRecords(
  transcript: string,
  sessionId: string,
):
  | { ok: true; records: JsonRecord[] }
  | {
    ok: false;
    reason: "transcript_unavailable" | "transcript_session_mismatch";
    error?: string;
  } {
  const parsed = transcriptRecords(transcript);
  if (!parsed.ok) {
    return {
      ok: false,
      reason: "transcript_unavailable",
      error: "Claude transcript contains an invalid completed JSONL record.",
    };
  }
  const records = requestedSessionRecords(parsed.records, sessionId);
  return records
    ? { ok: true, records }
    : { ok: false, reason: "transcript_session_mismatch" };
}

function indexRecordsByUuid(records: JsonRecord[]): Map<string, JsonRecord> {
  const indexed = new Map<string, JsonRecord>();
  for (const record of records) {
    const uuid = stringValue(record.uuid);
    if (uuid) indexed.set(uuid, record);
  }
  return indexed;
}

function indexRecordsByUuidChecked(records: JsonRecord[]): {
  recordsByUuid: Map<string, JsonRecord>;
  conflictingUuids: Set<string>;
} {
  const recordsByUuid = new Map<string, JsonRecord>();
  const conflictingUuids = new Set<string>();
  for (const record of records) {
    const uuid = stringValue(record.uuid);
    if (!uuid) continue;
    const previous = recordsByUuid.get(uuid);
    if (previous && JSON.stringify(previous) !== JSON.stringify(record)) {
      conflictingUuids.add(uuid);
    }
    recordsByUuid.set(uuid, record);
  }
  return { recordsByUuid, conflictingUuids };
}

function requestedSessionRecords(
  records: JsonRecord[],
  requestedSessionId: string,
): JsonRecord[] | undefined {
  // Imported history may precede this Session, but must not reappear inside it.
  // Exclude that prefix so parent traversal cannot import another Session's content.
  let requestedSessionStart: number | undefined;
  for (const [index, record] of records.entries()) {
    const sessionId = sessionIdFromRecord(record);
    if (!sessionId) continue;
    if (requestedSessionStart === undefined) {
      if (sessionId === requestedSessionId) requestedSessionStart = index;
      continue;
    }
    if (sessionId !== requestedSessionId) return undefined;
  }
  return requestedSessionStart === undefined
    ? undefined
    : records.slice(requestedSessionStart);
}

function transcriptRecords(transcript: string):
  | { ok: true; records: JsonRecord[] }
  | { ok: false } {
  const records: JsonRecord[] = [];
  const lines = transcript.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isRecord(parsed)) return { ok: false };
      records.push(parsed);
    } catch {
      // Claude may append while the file is being read; only an unterminated tail can be incomplete.
      if (records.length > 0 && index === lines.length - 1 && !transcript.endsWith("\n")) continue;
      return { ok: false };
    }
  }
  return { ok: true, records };
}

type ClaudePromptBranch = Readonly<{
  promptId?: string;
  userPrompt?: string;
  userTimestamp?: number;
  assistantMessages: JsonRecord[];
  records: JsonRecord[];
  ambiguous: boolean;
}>;

function maximalTerminalLineages<T extends Readonly<{ branch: ClaudePromptBranch }>>(
  candidates: readonly T[],
): T[] {
  // Ancestor and descendant end_turn records can be snapshots of one completion.
  // Keep terminal descendants; sibling branches remain ambiguous regardless of file order.
  const indexesByRecord = new Map<JsonRecord, number[]>();
  const indexesByUuid = new Map<string, number[]>();
  for (const [index, candidate] of candidates.entries()) {
    const terminal = candidate.branch.records[0];
    if (!terminal) continue;
    indexesByRecord.set(terminal, [...(indexesByRecord.get(terminal) ?? []), index]);
    const uuid = stringValue(terminal.uuid);
    if (uuid) indexesByUuid.set(uuid, [...(indexesByUuid.get(uuid) ?? []), index]);
  }

  const superseded = new Set<number>();
  for (const [descendantIndex, candidate] of candidates.entries()) {
    for (const ancestor of candidate.branch.records.slice(1)) {
      const ancestorUuid = stringValue(ancestor.uuid);
      const indexes = new Set([
        ...(indexesByRecord.get(ancestor) ?? []),
        ...(ancestorUuid ? indexesByUuid.get(ancestorUuid) ?? [] : []),
      ]);
      for (const ancestorIndex of indexes) {
        if (ancestorIndex !== descendantIndex) superseded.add(ancestorIndex);
      }
    }
  }
  return candidates.filter((candidate, index) => (
    Boolean(candidate.branch.records[0]) && !superseded.has(index)
  ));
}

function promptBranch(
  terminal: JsonRecord,
  recordsByUuid: Map<string, JsonRecord>,
): ClaudePromptBranch {
  const visited = new Set<string>();
  const assistantMessages: JsonRecord[] = [];
  const branchRecords: JsonRecord[] = [];
  let current: JsonRecord | undefined = terminal;
  while (current) {
    branchRecords.push(current);
    const uuid = stringValue(current.uuid);
    if (uuid) {
      if (visited.has(uuid)) return { assistantMessages, records: branchRecords, ambiguous: true };
      visited.add(uuid);
    }
    const assistantMessage = assistantMessageFromRecord(current);
    if (assistantMessage) assistantMessages.push(assistantMessage);
    const prompt = visibleUserPrompt(current);
    if (prompt) {
      return {
        promptId: promptIdFromRecord(current),
        userPrompt: prompt,
        userTimestamp: parseNativeMessageTimestamp(current.timestamp),
        assistantMessages,
        records: branchRecords,
        ambiguous: false,
      };
    }
    const parentUuid: string | undefined = stringValue(current.parentUuid) ?? stringValue(current.parent_uuid);
    current = parentUuid ? recordsByUuid.get(parentUuid) : undefined;
  }
  return { assistantMessages, records: branchRecords, ambiguous: false };
}

function promptOnBranch(
  assistant: JsonRecord,
  recordsByUuid: Map<string, JsonRecord>,
  promptId: string,
): { userPrompt?: string; assistantMessages?: JsonRecord[]; ambiguous: boolean } {
  const branch = promptBranch(assistant, recordsByUuid);
  if (branch.ambiguous) return { ambiguous: true };
  return branch.promptId === promptId && branch.userPrompt
    ? {
      userPrompt: branch.userPrompt,
      assistantMessages: branch.assistantMessages,
      ambiguous: false,
    }
    : { ambiguous: false };
}

function visibleUserPrompt(record: JsonRecord): string | undefined {
  if (!isInteractiveUserRecord(record)) return undefined;
  const message = record.message as JsonRecord;
  return visibleMessageText(message.content);
}

function isInteractiveUserRecord(record: JsonRecord): boolean {
  if (record.type !== "user"
    || record.userType !== "external"
    || record.isSidechain === true
    || record.isMeta === true
    || record.isCompactSummary === true
    || record.isVisibleInTranscriptOnly === true) {
    return false;
  }
  const origin = isRecord(record.origin) ? record.origin : undefined;
  if (stringValue(origin?.kind)?.toLowerCase() === "task-notification"
    || stringValue(record.promptSource ?? record.prompt_source)?.toLowerCase() === "system"
    || stringValue(record.interruptedMessageId ?? record.interrupted_message_id)) {
    return false;
  }
  const message = isRecord(record.message) ? record.message : undefined;
  return Boolean(message && message.role === "user");
}

function interactivePromptIndex(
  records: JsonRecord[],
  targetPromptId: string,
): number | undefined {
  const seenPromptIds = new Set<string>();
  let index = 0;
  for (const record of records) {
    if (!visibleUserPrompt(record)) continue;
    const promptId = promptIdFromRecord(record);
    if (!promptId || seenPromptIds.has(promptId)) continue;
    seenPromptIds.add(promptId);
    index += 1;
    if (promptId === targetPromptId) return index;
  }
  return undefined;
}

function interruptionMarker(record: JsonRecord): boolean {
  // interruptedMessageId signals interruption but need not be a transcript record UUID.
  // Associate content through the marker's parentUuid chain instead.
  return record.type === "user"
    && record.isSidechain !== true
    && Boolean(stringValue(record.interruptedMessageId ?? record.interrupted_message_id));
}

function interruptedAssistantReply(assistantMessages: JsonRecord[]): string {
  const textSegments: string[] = [];
  const seenByMessageId = new Set<string>();
  for (const message of assistantMessages.slice().reverse()) {
    const text = visibleMessageText(message.content);
    if (!text) continue;
    const messageId = stringValue(message.id);
    const dedupeKey = messageId ? `${messageId}\u0000${text}` : undefined;
    if (dedupeKey && seenByMessageId.has(dedupeKey)) continue;
    if (dedupeKey) seenByMessageId.add(dedupeKey);
    textSegments.push(text);
  }
  return textSegments.join("\n\n");
}

function isSystemPromptRecord(record: JsonRecord): boolean {
  if (record.type !== "user") return false;
  const origin = isRecord(record.origin) ? record.origin : undefined;
  return stringValue(origin?.kind)?.toLowerCase() === "task-notification"
    || stringValue(record.promptSource ?? record.prompt_source)?.toLowerCase() === "system";
}

function completedClaudeResponseItems(
  branch: ClaudePromptBranch,
  records: JsonRecord[],
  recordsByUuid: Map<string, JsonRecord>,
  conflictingUuids: Set<string>,
): ResponseItem[] {
  const items: ResponseItem[] = [];
  const terminalRecord = branch.records[0];
  const promptRecord = branch.records[branch.records.length - 1]!;
  const startIndex = records.indexOf(promptRecord);
  const endIndex = terminalRecord ? records.indexOf(terminalRecord) : -1;
  if (startIndex < 0 || endIndex < startIndex) return [];
  const turnRecords = records.slice(startIndex, endIndex + 1);
  const toolResults = completedClaudeToolResults(branch, turnRecords, recordsByUuid, conflictingUuids);
  const selectedRecords = new Set(branch.records);
  for (const result of toolResults.values()) {
    if (result) selectedRecords.add(result.record);
  }
  for (const record of records) {
    if (!selectedRecords.has(record)) continue;
    if (record === promptRecord) {
      const blocks = archiveMessageTextBlocks(record);
      if (blocks.length > 0) {
        items.push({ type: "message", role: "user", content: blocks.map((text) => ({ type: "input_text", text })) });
      }
      continue;
    }
    if (visibleUserPrompt(record)) continue;
    if (record.isSidechain === true || record.isMeta === true
      || record.isCompactSummary === true || record.isVisibleInTranscriptOnly === true) continue;
    const message = isRecord(record.message) ? record.message : undefined;
    if (!message || !Array.isArray(message.content)) {
      if (message?.role === "assistant" && typeof message.content === "string") {
        const content = visibleMessageText(message.content);
        if (content) {
          items.push({
            type: "message",
            role: "assistant",
            phase: record === terminalRecord ? "final_answer" : "commentary",
            content: [{ type: "output_text", text: message.content }],
          });
        }
      }
      continue;
    }
    if (message.role === "assistant") {
      let finalContent: { type: "output_text"; text: string }[] = [];
      const flushFinalText = () => {
        if (finalContent.length === 0) return;
        items.push({ type: "message", role: "assistant", phase: "final_answer", content: finalContent });
        finalContent = [];
      };
      for (const block of message.content) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && typeof block.text === "string") {
          if (record === terminalRecord) finalContent.push({ type: "output_text", text: block.text });
          else if (nonBlankString(block.text)) {
            items.push({
              type: "message",
              role: "assistant",
              phase: "commentary",
              content: [{ type: "output_text", text: block.text }],
            });
          }
          continue;
        }
        if (block.type !== "tool_use") continue;
        const callId = stringValue(block.id);
        const tool = stringValue(block.name);
        if (!callId || !tool) continue;
        flushFinalText();
        items.push({ type: "function_call", call_id: callId, name: tool, arguments: codingEventText(block.input) });
      }
      flushFinalText();
      continue;
    }
    if (message.role !== "user") continue;
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      const callId = stringValue(block.tool_use_id);
      const result = callId ? toolResults.get(callId) : undefined;
      if (!callId || !result || result.record !== record) continue;
      items.push({ type: "function_call_output", call_id: callId, output: result.output });
      toolResults.delete(callId);
    }
  }
  return items;
}

function completedClaudeToolResults(
  branch: ClaudePromptBranch,
  records: JsonRecord[],
  recordsByUuid: Map<string, JsonRecord>,
  conflictingUuids: Set<string>,
): Map<string, { record: JsonRecord; output: string } | undefined> {
  const calls = new Map<string, JsonRecord | undefined>();
  const selectedRecords = new Set(branch.records);
  const positions = new Map(records.map((record, index) => [record, index]));
  for (const record of branch.records) {
    const message = assistantMessageFromRecord(record);
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== "tool_use" || !stringValue(block.name)) continue;
      const callId = stringValue(block.id);
      if (callId) calls.set(callId, calls.has(callId) ? undefined : record);
    }
  }
  const results = new Map<string, { record: JsonRecord; output: string } | undefined>();
  for (const [position, record] of records.entries()) {
    if (record.type !== "user" || visibleUserPrompt(record) || isSystemPromptRecord(record)
      || record.isSidechain === true || record.isMeta === true
      || record.isCompactSummary === true || record.isVisibleInTranscriptOnly === true) continue;
    const message = isRecord(record.message) ? record.message : undefined;
    if (message?.role !== "user" || !Array.isArray(message.content)) continue;
    const parentUuid = stringValue(record.parentUuid) ?? stringValue(record.parent_uuid);
    const parent = parentUuid ? recordsByUuid.get(parentUuid) : undefined;
    if (!parent) continue;
    const resultBranch = promptBranch(parent, recordsByUuid);
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      const callId = stringValue(block.tool_use_id);
      const call = callId ? calls.get(callId) : undefined;
      if (!callId || !call || (!selectedRecords.has(record)
        && (positions.get(call) ?? position) >= position)) continue;
      const callIndex = resultBranch.records.indexOf(call);
      if (resultBranch.ambiguous || callIndex < 0
        || resultBranch.records[resultBranch.records.length - 1] !== branch.records[branch.records.length - 1]
        || resultBranch.records.slice(0, callIndex).some((ancestor) => (
          ancestor.isSidechain === true || ancestor.isMeta === true
          || ancestor.isCompactSummary === true || ancestor.isVisibleInTranscriptOnly === true
          || (ancestor.type === "assistant" && !selectedRecords.has(ancestor))
        ))) continue;
      const uuid = stringValue(record.uuid);
      if (uuid && conflictingUuids.has(uuid)) {
        results.set(callId, undefined);
        continue;
      }
      const output = codingToolOutputText(typeof block.is_error === "boolean"
        ? { content: block.content, is_error: block.is_error }
        : block.content);
      if (!results.has(callId)) results.set(callId, { record, output });
      else {
        const previous = results.get(callId);
        if (previous?.output !== output) results.set(callId, undefined);
        else if (selectedRecords.has(record) && !selectedRecords.has(previous.record)) {
          results.set(callId, { record, output });
        }
      }
    }
  }
  return results;
}

function archiveMessageTextBlocks(record: JsonRecord): string[] {
  const message = isRecord(record.message) ? record.message : undefined;
  const content = message?.content;
  if (typeof content === "string") return [content];
  return Array.isArray(content) ? content.flatMap((block) => (
    isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []
  )) : [];
}

function transcriptRecordTimestamp(record: JsonRecord): string | undefined {
  const timestamp = stringValue(record.timestamp);
  return timestamp && Number.isFinite(Date.parse(timestamp)) ? timestamp : undefined;
}

function memoryCliCommandTypes(command: string): ClaudeTurnActivity["type"][] {
  const activities: ClaudeTurnActivity["type"][] = [];
  for (const segment of shellCommandSegments(command)) {
    const words = shellWords(segment);
    if (!words) continue;
    let executableIndex = 0;
    while (isShellAssignmentWord(words[executableIndex])) executableIndex += 1;
    const executable = words[executableIndex];
    if (!isMemoraxCliExecutable(executable)) continue;
    const operation = words[executableIndex + 1]?.toLowerCase();
    if (operation === "search") activities.push("memory_cli_search");
    if (operation === "add") activities.push("memory_cli_add");
  }
  return activities;
}

function shellCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let segment = "";
  let quote: "'" | "\"" | "`" | undefined;
  let escaped = false;
  let substitutionDepth = 0;
  const pushSegment = () => {
    if (segment.trim()) segments.push(segment);
    segment = "";
  };

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index] ?? "";
    if (escaped) {
      segment += character;
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      segment += character;
      escaped = true;
      continue;
    }
    if (quote) {
      segment += character;
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "'" || character === "\"" || character === "`") {
      quote = character;
      segment += character;
      continue;
    }
    if (character === "$" && command[index + 1] === "(") {
      substitutionDepth += 1;
      segment += "$(";
      index += 1;
      continue;
    }
    if (character === ")" && substitutionDepth > 0) {
      substitutionDepth -= 1;
      segment += character;
      continue;
    }
    if (substitutionDepth === 0 && (character === ";" || character === "\n" || character === "\r")) {
      pushSegment();
      if (character === "\r" && command[index + 1] === "\n") index += 1;
      continue;
    }
    if (substitutionDepth === 0
      && ((character === "&" && command[index + 1] === "&")
        || (character === "|" && command[index + 1] === "|"))) {
      pushSegment();
      index += 1;
      continue;
    }
    segment += character;
  }
  pushSegment();
  return segments;
}

function shellWords(segment: string): string[] | undefined {
  const words: string[] = [];
  let word = "";
  let hasWord = false;
  let quote: "'" | "\"" | undefined;
  for (let index = 0; index < segment.length; index += 1) {
    const character = segment[index] ?? "";
    if (quote === "'") {
      if (character === "'") quote = undefined;
      else word += character;
      hasWord = true;
      continue;
    }
    if (quote === "\"") {
      if (character === "\"") {
        quote = undefined;
      } else if (character === "\\"
        && ["\\", "\"", "$", "`", "\n"].includes(segment[index + 1] ?? "")) {
        index += 1;
        word += segment[index] ?? "";
      } else {
        word += character;
      }
      hasWord = true;
      continue;
    }
    if (character === "'" || character === "\"") {
      quote = character;
      hasWord = true;
      continue;
    }
    if (character === "\\") {
      index += 1;
      if (index >= segment.length) return undefined;
      word += segment[index] ?? "";
      hasWord = true;
      continue;
    }
    if (/\s/u.test(character)) {
      if (hasWord) words.push(word);
      word = "";
      hasWord = false;
      continue;
    }
    word += character;
    hasWord = true;
  }
  if (quote) return undefined;
  if (hasWord) words.push(word);
  return words;
}

function isShellAssignmentWord(word: string | undefined): boolean {
  return Boolean(word && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(word));
}

function isMemoraxCliExecutable(word: string | undefined): boolean {
  return isNamedExecutable(word, "memorax-cli");
}

function isNamedExecutable(word: string | undefined, name: string): boolean {
  if (!word) return false;
  const normalized = word.replaceAll("\\", "/");
  if (normalized === name || normalized === `${name}.cmd` || normalized === `${name}.mjs`) return true;
  const absolute = normalized.startsWith("/") || /^[A-Za-z]:\//u.test(normalized);
  if (!absolute) return false;
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
  return basename === name || basename === `${name}.cmd` || basename === `${name}.mjs`;
}

function claudeMemoryActivities(
  assistantMessages: JsonRecord[],
): ClaudeTurnActivity[] {
  const activities: ClaudeTurnActivity[] = [];
  const seenToolUseIds = new Set<string>();
  let index = 1;
  for (const message of assistantMessages.slice().reverse()) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== "tool_use") continue;
      const toolUseId = stringValue(block.id);
      if (!toolUseId || seenToolUseIds.has(toolUseId)) continue;
      seenToolUseIds.add(toolUseId);
      if (block.name !== "Bash") continue;
      const toolInput = isRecord(block.input) ? block.input : undefined;
      const command = toolInput ? stringValue(toolInput.command) : undefined;
      if (!command) continue;
      const types = memoryCliCommandTypes(command);
      if (types.length === 0) continue;
      for (const type of types) {
        activities.push({
          index,
          type,
        });
      }
      index += 1;
    }
  }
  return activities;
}

type ClaudeUsageCounts = {
  input_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  output_tokens: number;
  ephemeral_1h_input_tokens: number;
  ephemeral_5m_input_tokens: number;
  web_search_requests: number;
  web_fetch_requests: number;
};

const CLAUDE_USAGE_COUNT_FIELDS = [
  "input_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
  "output_tokens",
  "ephemeral_1h_input_tokens",
  "ephemeral_5m_input_tokens",
  "web_search_requests",
  "web_fetch_requests",
] as const satisfies ReadonlyArray<keyof ClaudeUsageCounts>;

function aggregateClaudeUsage(
  assistantMessages: JsonRecord[],
): ClaudeTurnTokenUsage | undefined {
  const usageByMessageId = new Map<string, ClaudeUsageCounts>();
  const totals = emptyClaudeUsageCounts();
  for (const message of assistantMessages) {
    const messageId = stringValue(message.id);
    const usage = claudeUsageCounts(message.usage);
    if (!messageId || !usage) return undefined;
    const existing = usageByMessageId.get(messageId);
    if (existing) {
      if (!sameClaudeUsageCounts(existing, usage)) return undefined;
      continue;
    }
    usageByMessageId.set(messageId, usage);
    if (!addClaudeUsageCounts(totals, usage)) return undefined;
  }
  return usageByMessageId.size > 0 ? claudeTokenUsage(totals) : undefined;
}

function claudeUsageCounts(value: unknown): ClaudeUsageCounts | undefined {
  if (!isRecord(value)) return undefined;
  const inputTokens = nonNegativeInteger(value.input_tokens);
  const cacheCreationInputTokens = nullableNonNegativeInteger(value.cache_creation_input_tokens);
  const cacheReadInputTokens = nullableNonNegativeInteger(value.cache_read_input_tokens);
  const outputTokens = nonNegativeInteger(value.output_tokens);
  const cacheCreation = nullableUsageGroup(value.cache_creation, [
    "ephemeral_1h_input_tokens",
    "ephemeral_5m_input_tokens",
  ]);
  const serverToolUse = nullableUsageGroup(value.server_tool_use, [
    "web_search_requests",
    "web_fetch_requests",
  ]);
  if (inputTokens === undefined
    || cacheCreationInputTokens === undefined
    || cacheReadInputTokens === undefined
    || outputTokens === undefined
    || !cacheCreation
    || !serverToolUse) {
    return undefined;
  }
  return {
    input_tokens: inputTokens,
    cache_creation_input_tokens: cacheCreationInputTokens,
    cache_read_input_tokens: cacheReadInputTokens,
    output_tokens: outputTokens,
    ephemeral_1h_input_tokens: cacheCreation.ephemeral_1h_input_tokens,
    ephemeral_5m_input_tokens: cacheCreation.ephemeral_5m_input_tokens,
    web_search_requests: serverToolUse.web_search_requests,
    web_fetch_requests: serverToolUse.web_fetch_requests,
  };
}

function nullableUsageGroup<const Fields extends readonly string[]>(
  value: unknown,
  fields: Fields,
): Record<Fields[number], number> | undefined {
  if (value === null) {
    return Object.fromEntries(fields.map((field) => [field, 0])) as Record<Fields[number], number>;
  }
  if (!isRecord(value)) return undefined;
  const entries = fields.map((field) => [field, nonNegativeInteger(value[field])] as const);
  if (entries.some(([, count]) => count === undefined)) return undefined;
  return Object.fromEntries(entries) as Record<Fields[number], number>;
}

function sameClaudeUsageCounts(left: ClaudeUsageCounts, right: ClaudeUsageCounts): boolean {
  return CLAUDE_USAGE_COUNT_FIELDS.every((field) => left[field] === right[field]);
}

function addClaudeUsageCounts(total: ClaudeUsageCounts, next: ClaudeUsageCounts): boolean {
  for (const field of CLAUDE_USAGE_COUNT_FIELDS) {
    const sum = total[field] + next[field];
    if (!Number.isSafeInteger(sum)) return false;
    total[field] = sum;
  }
  return true;
}

function emptyClaudeUsageCounts(): ClaudeUsageCounts {
  return Object.fromEntries(
    CLAUDE_USAGE_COUNT_FIELDS.map((field) => [field, 0]),
  ) as ClaudeUsageCounts;
}

function claudeTokenUsage(counts: ClaudeUsageCounts): ClaudeTurnTokenUsage {
  return {
    input_tokens: counts.input_tokens,
    cache_creation_input_tokens: counts.cache_creation_input_tokens,
    cache_read_input_tokens: counts.cache_read_input_tokens,
    output_tokens: counts.output_tokens,
    cache_creation: {
      ephemeral_1h_input_tokens: counts.ephemeral_1h_input_tokens,
      ephemeral_5m_input_tokens: counts.ephemeral_5m_input_tokens,
    },
    server_tool_use: {
      web_search_requests: counts.web_search_requests,
      web_fetch_requests: counts.web_fetch_requests,
    },
  };
}

function completedAssistantReply(record: JsonRecord): string | undefined {
  const message = assistantMessageFromRecord(record);
  if (!message || message.stop_reason !== "end_turn") return undefined;
  return visibleMessageText(message.content);
}

function isCompletedAssistantRecord(record: JsonRecord): boolean {
  return assistantMessageFromRecord(record)?.stop_reason === "end_turn";
}

function assistantMessageFromRecord(record: JsonRecord): JsonRecord | undefined {
  if (record.type !== "assistant"
    || record.isSidechain === true
    || record.isMeta === true
    || record.isCompactSummary === true
    || record.isVisibleInTranscriptOnly === true) {
    return undefined;
  }
  const message = isRecord(record.message) ? record.message : undefined;
  return message?.role === "assistant" ? message : undefined;
}

function visibleMessageText(content: unknown): string | undefined {
  if (typeof content === "string") return nonBlankString(content);
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((part) => isRecord(part) && part.type === "text" ? nonBlankString(part.text) : undefined)
    .filter(isString)
    .join("\n\n")
    .trim();
  return text || undefined;
}

function sessionIdFromRecord(record: JsonRecord): string | undefined {
  return stringValue(record.sessionId) ?? stringValue(record.session_id);
}

function promptIdFromRecord(record: JsonRecord): string | undefined {
  return stringValue(record.promptId) ?? stringValue(record.prompt_id);
}

function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined;
}

function nullableNonNegativeInteger(value: unknown): number | undefined {
  return value === null ? 0 : nonNegativeInteger(value);
}

function isString(value: string | undefined): value is string {
  return value !== undefined;
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
