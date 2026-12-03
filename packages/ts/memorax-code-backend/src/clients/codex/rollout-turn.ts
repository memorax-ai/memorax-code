import { readFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parseNativeMessageTimestamp } from "../../shared/message-time.js";
import {
  codingEventText,
  codingToolOutputFromBlocks,
  type CodingSessionNativeSource,
  type CodingSessionSourceTurn,
  type ResponseItem,
  type ResponseJsonObject,
  type ResponseJsonValue,
} from "../../coding-sessions/coding-turn.js";
import type { NativeCodingSessionTurnRef } from "../../coding-sessions/contracts.js";
import { readNativeTranscriptSnapshot } from "../../shared/native-transcript-snapshot.js";
import type { TraceTurnActivity, TraceTurnTokenUsage } from "../../trace/store.js";

type JsonRecord = Record<string, unknown>;

export async function readCodexRolloutSessionWorkspace(input: {
  transcriptPath: string;
  sessionId: string;
}): Promise<string | undefined> {
  // Only the first nonblank record owns the session's initial cwd. Stop there:
  // later metadata may belong to imported history, and rollouts can be large.
  try {
    let pending = "";
    for await (const chunk of createReadStream(input.transcriptPath, { encoding: "utf8" })) {
      pending += chunk;
      let newline: number;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line.trim()) return sessionWorkspaceFromHeader(line, input.sessionId);
      }
    }
    return sessionWorkspaceFromHeader(pending, input.sessionId);
  } catch {
    return undefined;
  }
}

function sessionWorkspaceFromHeader(line: string, sessionId: string): string | undefined {
  const record: unknown = JSON.parse(line);
  if (!isRecord(record) || record.type !== "session_meta" || !isRecord(record.payload)) return undefined;
  return nonBlankString(record.payload.id) === sessionId ? nonBlankString(record.payload.cwd) : undefined;
}

export type CodexTurnTokenUsage = Extract<TraceTurnTokenUsage, { total_tokens: number }>;
export type CodexTurnActivity = Extract<TraceTurnActivity, {
  type: "repo_memory_operation" | "memory_cli_search" | "memory_cli_add";
}>;
export type CodexRepoMemoryOperation = Extract<CodexTurnActivity, { type: "repo_memory_operation" }>["operation"];

export type CodexRolloutTurn = {
  sessionId: string;
  turnId: string;
  userPrompt: string;
  assistantReply: string;
  userTimestamp?: number;
  assistantTimestamp?: number;
  activities: CodexTurnActivity[];
  usage?: CodexTurnTokenUsage;
};

export type CodexRolloutTurnFailureReason =
  | "transcript_unavailable"
  | "transcript_session_mismatch"
  | "turn_metadata_mismatch"
  | "turn_not_found"
  | "user_prompt_missing"
  | "user_prompt_ambiguous"
  | "assistant_message_missing";

export type CodexRolloutTurnResult =
  | { ok: true; turn: CodexRolloutTurn }
  | { ok: false; reason: CodexRolloutTurnFailureReason; error?: string };

export type CodexCodingSessionTurn = CodexRolloutTurn & {
  sessionTurnIndex: number;
  items: ResponseItem[];
  closedAt?: string;
  source?: CodingSessionNativeSource;
};

export type CodexCodingSessionTurnResult =
  | { ok: true; turn: CodexCodingSessionTurn }
  | {
    ok: false;
    reason: CodexRolloutTurnFailureReason | "turn_index_missing" | "turn_not_completed";
    error?: string;
  };

export type CodexInterruptedRolloutTurn = CodexRolloutTurn & {
  interruptedAt?: string;
  sessionTurnIndex?: number;
};

export type CodexInterruptedRolloutTurnFailureReason =
  | Exclude<CodexRolloutTurnFailureReason, "assistant_message_missing">
  | "turn_not_interrupted"
  | "turn_rolled_back";

export type CodexInterruptedRolloutTurnResult =
  | { ok: true; turn: CodexInterruptedRolloutTurn }
  | { ok: false; reason: CodexInterruptedRolloutTurnFailureReason; error?: string };

export async function readCodexRolloutTurn(input: {
  transcriptPath: string;
  sessionId: string;
  turnId: string;
}): Promise<CodexRolloutTurnResult> {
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
  return codexRolloutTurnFromJsonLines(transcript, input);
}

export async function readCodexInterruptedRolloutTurn(input: {
  transcriptPath: string;
  sessionId: string;
  turnId: string;
}): Promise<CodexInterruptedRolloutTurnResult> {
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
  return codexInterruptedRolloutTurnFromJsonLines(transcript, input);
}

export async function readCodexCodingSessionTurn(input: {
  transcriptPath: string;
  sessionId: string;
  turnId: string;
  endBytes?: number;
}): Promise<CodexCodingSessionTurnResult> {
  try {
    const snapshot = await readNativeTranscriptSnapshot(input);
    const result = codexCodingSessionTurnFromJsonLines(snapshot.text, input);
    return result.ok ? {
      ok: true,
      turn: { ...result.turn, source: { transcriptPath: input.transcriptPath, endBytes: snapshot.endBytes } },
    } : result;
  } catch (error) {
    return {
      ok: false,
      reason: "transcript_unavailable",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function readCodexArchiveSource(
  ref: NativeCodingSessionTurnRef,
): Promise<CodingSessionSourceTurn | undefined> {
  if (ref.client !== "codex") return undefined;
  const result = await readCodexCodingSessionTurn({
    ...ref.source, sessionId: ref.sessionId, turnId: ref.turnId,
  });
  if (!result.ok || result.turn.sessionTurnIndex !== ref.turnIndex) return undefined;
  return { ...ref, items: result.turn.items };
}

export function codexRolloutTurnFromJsonLines(
  transcript: string,
  input: { sessionId: string; turnId: string },
): CodexRolloutTurnResult {
  const scan = scanCodexRolloutTurn(transcript, input.turnId);
  if (!codexRolloutSessionMatches(scan, input.sessionId)) {
    return { ok: false, reason: "transcript_session_mismatch" };
  }
  if (scan.turnMetadataMismatch) return { ok: false, reason: "turn_metadata_mismatch" };
  if (!scan.targetSeen) return { ok: false, reason: "turn_not_found" };
  if (scan.userPromptAmbiguous) return { ok: false, reason: "user_prompt_ambiguous" };
  if (!scan.userPrompt) return { ok: false, reason: "user_prompt_missing" };
  if (!scan.assistantReply) return { ok: false, reason: "assistant_message_missing" };
  return {
    ok: true,
    turn: {
      ...rolloutTurnFromScan(scan, input, scan.userPrompt, scan.assistantReply),
      ...(scan.userTimestamp === undefined ? {} : { userTimestamp: scan.userTimestamp }),
      ...(scan.assistantTimestamp === undefined ? {} : { assistantTimestamp: scan.assistantTimestamp }),
    },
  };
}

export function codexInterruptedRolloutTurnFromJsonLines(
  transcript: string,
  input: { sessionId: string; turnId: string },
): CodexInterruptedRolloutTurnResult {
  const scan = scanCodexRolloutTurn(transcript, input.turnId);
  if (!codexRolloutSessionMatches(scan, input.sessionId)) {
    return { ok: false, reason: "transcript_session_mismatch" };
  }
  if (scan.turnMetadataMismatch) return { ok: false, reason: "turn_metadata_mismatch" };
  if (!scan.targetSeen) return { ok: false, reason: "turn_not_found" };
  if (scan.userPromptAmbiguous) return { ok: false, reason: "user_prompt_ambiguous" };
  if (!scan.userPrompt) return { ok: false, reason: "user_prompt_missing" };
  if (!scan.interrupted) return { ok: false, reason: "turn_not_interrupted" };
  if (scan.rolledBack) return { ok: false, reason: "turn_rolled_back" };
  const sessionTurnIndex = sessionTurnIndexFromScan(scan, input.turnId);
  return {
    ok: true,
    turn: {
      ...rolloutTurnFromScan(scan, input, scan.userPrompt, scan.visibleAssistantMessages.join("\n\n")),
      ...(scan.interruptedAt ? { interruptedAt: scan.interruptedAt } : {}),
      ...(sessionTurnIndex === undefined ? {} : { sessionTurnIndex }),
    },
  };
}

export function codexCodingSessionTurnFromJsonLines(
  transcript: string,
  input: { sessionId: string; turnId: string },
): CodexCodingSessionTurnResult {
  const scan = scanCodexRolloutTurn(transcript, input.turnId, true);
  if (!codexRolloutSessionMatches(scan, input.sessionId)) {
    return { ok: false, reason: "transcript_session_mismatch" };
  }
  if (scan.turnMetadataMismatch) return { ok: false, reason: "turn_metadata_mismatch" };
  if (!scan.targetSeen) return { ok: false, reason: "turn_not_found" };
  if (scan.userPromptAmbiguous) return { ok: false, reason: "user_prompt_ambiguous" };
  if (!scan.userPrompt) return { ok: false, reason: "user_prompt_missing" };
  if (!scan.assistantReply) return { ok: false, reason: "assistant_message_missing" };
  if (scan.interrupted || scan.rolledBack) return { ok: false, reason: "turn_not_completed" };
  const sessionTurnIndex = sessionTurnIndexFromScan(scan, input.turnId);
  if (sessionTurnIndex === undefined) return { ok: false, reason: "turn_index_missing" };
  return {
    ok: true,
    turn: {
      ...rolloutTurnFromScan(scan, input, scan.userPrompt, scan.assistantReply),
      ...(scan.userTimestamp === undefined ? {} : { userTimestamp: scan.userTimestamp }),
      ...(scan.assistantTimestamp === undefined ? {} : { assistantTimestamp: scan.assistantTimestamp }),
      sessionTurnIndex,
      items: completedCodingItems(scan, scan.assistantReply),
      ...(scan.completedAt ? { closedAt: scan.completedAt } : {}),
    },
  };
}

type CodexRolloutTurnScan = {
  authoritySessionId?: string;
  authoritySource?: string;
  ambiguousSessionMetadata: boolean;
  composite: boolean;
  targetSeen: boolean;
  turnMetadataMismatch: boolean;
  userPromptAmbiguous: boolean;
  userPrompt?: string;
  assistantReply?: string;
  userTimestamp?: number;
  assistantTimestamp?: number;
  visibleAssistantMessages: string[];
  codingItemCandidates: CodexCodingItemCandidate[];
  completedRecordIndex?: number;
  completedAt?: string;
  interrupted: boolean;
  interruptedAt?: string;
  rolledBack: boolean;
  targetTokenUsage: CodexTurnTokenUsage;
  targetTokenSnapshotSeen: boolean;
  targetActivityGroups: CodexTurnActivityCandidate[][];
  orderedTurnIds: string[];
  turnContextIds: Set<string>;
  userMessageTurnIds: Set<string>;
};

function scanCodexRolloutTurn(
  transcript: string,
  targetTurnId: string,
  captureCodingItems = false,
): CodexRolloutTurnScan {
  let authoritySessionId: string | undefined;
  let ambiguousSessionMetadata = false;
  let composite = false;
  let firstNonBlankLineSeen = false;
  let targetBoundarySeen = false;
  let activeTurnId: string | undefined;
  let targetSeen = false;
  let turnMetadataMismatch = false;
  let userPrompt: string | undefined;
  let assistantReply: string | undefined;
  let userTimestamp: number | undefined;
  let assistantTimestamp: number | undefined;
  let completedTimestamp: number | undefined;
  const visibleAssistantMessages: string[] = [];
  const codingItemCandidates: CodexCodingItemCandidate[] = [];
  const responseItemUsers: CodexResponseUserMessage[] = [];
  const nativeUserMessages: CodexNativeUserMessage[] = [];
  const legacyUserMessages: { prompt: string; metadataMismatch: boolean }[] = [];
  let completedRecordIndex: number | undefined;
  let completedAt: string | undefined;
  let responseItemAssistantReply: string | undefined;
  let responseItemAssistantTimestamp: number | undefined;
  let interrupted = false;
  let interruptedAt: string | undefined;
  let rolledBack = false;
  let awaitingTargetSuccessor = false;
  let latestTokenUsage: CodexTurnTokenUsage | undefined;
  let targetTokenUsage = emptyTokenUsage();
  let targetTokenSnapshotSeen = false;
  let authoritySource: string | undefined;
  const targetActivityGroups: CodexTurnActivityCandidate[][] = [];
  const orderedTurnIds: string[] = [];
  const seenTurnIds = new Set<string>();
  const turnContextIds = new Set<string>();
  const userMessageTurnIds = new Set<string>();

  const observeTurn = (turnId: string | undefined, source: "turn_context" | "task_started"): void => {
    activeTurnId = turnId;
    if (turnId && source === "turn_context") turnContextIds.add(turnId);
    if (!turnId || seenTurnIds.has(turnId)) return;
    seenTurnIds.add(turnId);
    orderedTurnIds.push(turnId);
  };

  for (const [recordIndex, line] of transcript.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const authorityHeaderCandidate = !firstNonBlankLineSeen;
    firstNonBlankLineSeen = true;
    let record: JsonRecord;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isRecord(parsed)) continue;
      record = parsed;
    } catch {
      continue;
    }

    const payload = isRecord(record.payload) ? record.payload : {};
    // Only session_meta on the first nonblank line owns this file's identity.
    // Imported history may contain the exact Turn, but makes cumulative usage
    // and session-relative Turn indexes unsafe to infer.
    if (record.type === "session_meta") {
      if (authorityHeaderCandidate) {
        authoritySessionId = nonBlankString(payload.id);
        authoritySource = stringValue(payload.source)?.toLowerCase();
      } else {
        const importedSessionId = nonBlankString(payload.id);
        if (importedSessionId && importedSessionId === authoritySessionId) continue;
        composite = true;
        if (targetBoundarySeen || !importedSessionId) {
          ambiguousSessionMetadata = true;
        }
      }
      continue;
    }
    if (record.type === "turn_context") {
      const turnId = stringValue(payload.turn_id) ?? stringValue(payload.turnId);
      observeTurn(turnId, "turn_context");
      if (turnId === targetTurnId) {
        targetSeen = true;
        targetBoundarySeen = true;
      }
      continue;
    }
    if (record.type === "response_item") {
      if (activeTurnId && payload.type === "message" && payload.role === "user"
        && responseItemMessageText(payload.content, "user")) {
        const responseTurnId = responseItemTurnId(payload);
        if (!responseTurnId || responseTurnId === activeTurnId) userMessageTurnIds.add(activeTurnId);
      }
      if (activeTurnId === targetTurnId) {
        let codingItem: ResponseItem | undefined;
        if (captureCodingItems) {
          const responseTurnId = responseItemTurnId(payload);
          // Assistant passthrough metadata does not replace the local Turn boundary.
          if (responseTurnId && responseTurnId !== activeTurnId
            && !(payload.type === "message" && payload.role === "assistant")) {
            turnMetadataMismatch = true;
            continue;
          }
          codingItem = codingItemFromResponseItem(payload);
          if (codingItem && !(codingItem.type === "message" && codingItem.role === "user")) {
            codingItemCandidates.push({ recordIndex, source: "response_item", item: codingItem });
          }
        }
        const activities = activityCandidatesFromResponseItem(payload);
        if (activities.length > 0) targetActivityGroups.push(activities);
        if (stringValue(payload.type) === "message") {
          const role = stringValue(payload.role);
          const message = responseItemMessageText(payload.content, role);
          const authoritativeMessage = role === "user"
            || (role === "assistant" && payload.phase === "final_answer");
          if (authoritativeMessage && message) {
            const responseTurnId = responseItemTurnId(payload);
            // Assistant metadata may retain a provider turn ID. The local rollout
            // boundary determines its Turn; user message IDs must still match.
            if (role === "user" && responseTurnId && responseTurnId !== activeTurnId) {
              turnMetadataMismatch = true;
              continue;
            }
            if (role === "user") {
              responseItemUsers.push({
                recordIndex,
                inputKey: userInputKey(payload.content, "input_text"),
                wrappedImageKey: userInputKey(payload.content, "input_text", true),
                prompt: message,
                timestamp: parseNativeMessageTimestamp(record.timestamp),
                item: codingItem,
              });
            } else {
              responseItemAssistantReply = message;
              responseItemAssistantTimestamp = parseNativeMessageTimestamp(record.timestamp);
            }
          }
        }
      }
      continue;
    }
    if (record.type !== "event_msg") continue;

    const eventType = stringValue(payload.type);
    if (eventType === "item_completed" && isRecord(payload.item) && payload.item.type === "UserMessage") {
      const turnId = nonBlankString(payload.turn_id);
      if (activeTurnId !== targetTurnId && turnId !== targetTurnId) continue;
      if (activeTurnId !== targetTurnId || turnId !== targetTurnId
        || nonBlankString(payload.thread_id) !== authoritySessionId) {
        turnMetadataMismatch = true;
        continue;
      }
      nativeUserMessages.push({
        recordIndex,
        id: nonBlankString(payload.item.id),
        inputKey: userInputKey(payload.item.content, "text"),
        content: payload.item.content,
      });
      continue;
    }
    if (eventType === "task_started") {
      const startedTurnId = stringValue(payload.turn_id) ?? stringValue(payload.turnId);
      if (awaitingTargetSuccessor && startedTurnId && startedTurnId !== targetTurnId) {
        awaitingTargetSuccessor = false;
      }
      observeTurn(startedTurnId, "task_started");
      if (activeTurnId === targetTurnId) {
        targetSeen = true;
        targetBoundarySeen = true;
      }
      continue;
    }
    if (eventType === "task_complete") {
      const completedTurnId = stringValue(payload.turn_id) ?? stringValue(payload.turnId);
      if (completedTurnId === targetTurnId) {
        targetSeen = true;
        assistantReply ??= nonBlankString(payload.last_agent_message) ?? nonBlankString(payload.lastAgentMessage);
        completedTimestamp = parseNativeMessageTimestamp(record.timestamp);
        completedAt = rolloutRecordTimestamp(record, payload);
        completedRecordIndex = recordIndex;
      }
      if (completedTurnId && completedTurnId === activeTurnId) activeTurnId = undefined;
      continue;
    }
    if (eventType === "turn_aborted") {
      const abortedTurnId = stringValue(payload.turn_id) ?? stringValue(payload.turnId);
      if (abortedTurnId === targetTurnId) {
        targetSeen = true;
        interrupted = stringValue(payload.reason) === "interrupted";
        interruptedAt = rolloutRecordTimestamp(record, payload);
        awaitingTargetSuccessor = interrupted;
      }
      if (abortedTurnId && abortedTurnId === activeTurnId) activeTurnId = undefined;
      continue;
    }
    if (eventType === "thread_rolled_back") {
      if (awaitingTargetSuccessor) rolledBack = true;
      continue;
    }
    if (eventType === "token_count") {
      // Cumulative counters make duplicate snapshots contribute nothing; a
      // counter rollback establishes a new baseline instead of a negative delta.
      const snapshot = tokenUsageSnapshot(payload);
      if (!snapshot) continue;
      if (activeTurnId === targetTurnId) {
        targetTokenSnapshotSeen = true;
        const previous = latestTokenUsage ?? emptyTokenUsage();
        if (!tokenUsageDecreased(previous, snapshot)) {
          targetTokenUsage = addTokenUsageDelta(targetTokenUsage, previous, snapshot);
        }
      }
      latestTokenUsage = snapshot;
      continue;
    }
    if (eventType === "user_message") {
      if (activeTurnId) userMessageTurnIds.add(activeTurnId);
      if (activeTurnId !== targetTurnId) continue;
      const message = nonBlankString(payload.message);
      if (message) {
        const eventTurnId = stringValue(payload.turn_id) ?? stringValue(payload.turnId);
        const eventSessionId = stringValue(payload.thread_id);
        legacyUserMessages.push({
          prompt: message,
          metadataMismatch: Boolean((eventTurnId && eventTurnId !== activeTurnId)
            || (eventSessionId && eventSessionId !== authoritySessionId)),
        });
        userPrompt = message;
        userTimestamp = parseNativeMessageTimestamp(record.timestamp);
        if (captureCodingItems) {
          codingItemCandidates.push({
            recordIndex,
            source: "event_msg",
            item: { type: "message", role: "user", content: [{ type: "input_text", text: message }] },
          });
        }
      }
      continue;
    }
    if (activeTurnId !== targetTurnId) continue;
    if (eventType === "agent_message") {
      const message = nonBlankString(payload.message);
      if (!message) continue;
      if (payload.phase === "commentary" || payload.phase === "final_answer") {
        visibleAssistantMessages.push(message);
        if (captureCodingItems) {
          codingItemCandidates.push({
            recordIndex,
            source: "event_msg",
            item: {
              type: "message",
              role: "assistant",
              phase: payload.phase,
              content: [{ type: "output_text", text: message }],
            },
          });
        }
      }
      if (payload.phase === "final_answer") {
        assistantReply = message;
        assistantTimestamp = parseNativeMessageTimestamp(record.timestamp);
      }
    }
  }

  const selectedUser = selectCodexUserMessage(responseItemUsers, nativeUserMessages, legacyUserMessages);
  const allowLegacyText = nativeUserMessages.length === 0 && responseItemUsers.length === 0;
  const responseItemUser = selectedUser.candidate;
  const codingUsers: CodexCodingItemCandidate[] = (selectedUser.candidates ?? []).flatMap((response) => (
    response.item ? [{ recordIndex: response.recordIndex, source: "response_item", item: response.item }] : []
  ));
  return {
    authoritySessionId,
    authoritySource,
    ambiguousSessionMetadata,
    composite,
    targetSeen,
    turnMetadataMismatch: turnMetadataMismatch || selectedUser.metadataMismatch === true,
    userPromptAmbiguous: selectedUser.ambiguous,
    // Native user events identify the input; its matching response item still
    // owns text and time. Failed correlation must not use legacy text.
    userPrompt: responseItemUser?.prompt ?? (allowLegacyText ? userPrompt : undefined),
    assistantReply: responseItemAssistantReply ?? assistantReply,
    // Text and time share the same record authority, even when that record has
    // no usable time. An exact task_complete can date completion separately.
    userTimestamp: responseItemUser ? responseItemUser.timestamp
      : allowLegacyText ? userTimestamp : undefined,
    assistantTimestamp: completedTimestamp ?? (responseItemAssistantReply === undefined
      ? assistantTimestamp
      : responseItemAssistantTimestamp),
    visibleAssistantMessages,
    codingItemCandidates: [
      ...codingItemCandidates.filter((candidate) => !(candidate.item.type === "message" && candidate.item.role === "user")
        || allowLegacyText),
      ...codingUsers,
    ],
    completedRecordIndex,
    completedAt,
    interrupted,
    interruptedAt,
    rolledBack,
    targetTokenUsage,
    targetTokenSnapshotSeen,
    targetActivityGroups,
    orderedTurnIds,
    turnContextIds,
    userMessageTurnIds,
  };
}

type CodexResponseUserMessage = {
  recordIndex: number;
  inputKey?: string;
  wrappedImageKey?: string;
  prompt: string;
  timestamp?: number;
  item?: ResponseItem;
};

type CodexNativeUserMessage = {
  recordIndex: number;
  id?: string;
  inputKey?: string;
  content: unknown;
};

function isCodexWrappedImageTriple(content: unknown[], index: number): boolean {
  const open = content[index];
  const image = content[index + 1];
  const close = content[index + 2];
  return isRecord(open)
    && open.type === "input_text"
    && typeof open.text === "string"
    && /^<image(?:[ \t]+name=\[[^\]\r\n<>\u2028\u2029]+\])?(?:[ \t]+path="[^"\r\n<>\u2028\u2029]*")?>$/u.test(open.text)
    && isRecord(image)
    && image.type === "input_image"
    && isRecord(close)
    && close.type === "input_text"
    && close.text === "</image>";
}

function userInputKey(content: unknown, type: "text" | "input_text", unwrapImages = false): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: ({ type: "text"; text: string } | { type: "image" })[] = [];
  let unwrapped = false;
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index];
    if (!isRecord(block)) continue;
    // Codex wraps response images in text markers. Normalize only that native
    // structure for correlation; the selected response content stays untouched.
    if (unwrapImages && type === "input_text" && isCodexWrappedImageTriple(content, index)) {
      parts.push({ type: "image" });
      unwrapped = true;
      index += 2;
    } else if (block.type === type && typeof block.text === "string") {
      parts.push({ type: "text", text: block.text });
    } else if (type === "text" ? block.type === "image" || block.type === "local_image" : block.type === "input_image") {
      parts.push({ type: "image" });
    }
  }
  if (unwrapImages && !unwrapped) return undefined;
  return parts.some((part) => part.type === "text" && part.text.trim()) ? JSON.stringify(parts) : undefined;
}

function selectCodexUserMessage(
  responses: CodexResponseUserMessage[],
  nativeMessages: CodexNativeUserMessage[],
  legacyMessages: { prompt: string; metadataMismatch: boolean }[],
): { candidate?: CodexResponseUserMessage; candidates?: CodexResponseUserMessage[]; ambiguous: boolean; metadataMismatch?: boolean } {
  if (nativeMessages.length === 0) {
    if (legacyMessages.length > 0 && responses.length > 1) {
      if (legacyMessages.some((message) => message.metadataMismatch)) return { ambiguous: false, metadataMismatch: true };
      const candidates: CodexResponseUserMessage[] = [];
      for (const message of legacyMessages) {
        // Legacy events have no per-message identity and can precede or follow
        // their response record. Require one exact match in this native Turn.
        const matches = responses.filter((response) => response.prompt === message.prompt);
        if (matches.length !== 1) return { ambiguous: matches.length > 1 };
        const candidate = matches[0]!;
        if (candidate.recordIndex <= (candidates.at(-1)?.recordIndex ?? -1)) return { ambiguous: true };
        candidates.push(candidate);
      }
      return { candidate: candidates.at(-1), candidates, ambiguous: false };
    }
    return {
      candidate: responses.length === 1 ? responses[0] : undefined,
      candidates: responses.length === 1 ? responses : [],
      ambiguous: responses.length > 1,
    };
  }
  const seen = new Map<string, unknown>();
  let previousBoundary = -1;
  let candidate: CodexResponseUserMessage | undefined;
  const candidates: CodexResponseUserMessage[] = [];
  for (const message of nativeMessages) {
    if (!message.id) return { ambiguous: true };
    if (!message.inputKey) return { ambiguous: false };
    if (seen.has(message.id)) {
      if (!isDeepStrictEqual(seen.get(message.id), message.content)) return { ambiguous: true };
      continue;
    }
    // The two native record types use different ID namespaces. Match exact
    // text blocks before this event, after the previous distinct user event.
    const matches = responses.filter((response) => (
      response.recordIndex > previousBoundary && response.recordIndex < message.recordIndex
        && (response.inputKey === message.inputKey || response.wrappedImageKey === message.inputKey)
    ));
    if (matches.length !== 1) return { ambiguous: matches.length > 1 };
    candidate = matches[0];
    candidates.push(candidate);
    seen.set(message.id, message.content);
    previousBoundary = message.recordIndex;
  }
  return { candidate, candidates, ambiguous: false };
}

type CodexCodingItemCandidate = Readonly<{
  recordIndex: number;
  source: "response_item" | "event_msg";
  item: ResponseItem;
}>;

function completedCodingItems(
  scan: CodexRolloutTurnScan,
  assistantReply: string,
): ResponseItem[] {
  const responseMirrors = new Map<string, number>();
  for (const candidate of scan.codingItemCandidates) {
    const key = assistantMirrorKey(candidate.item);
    if (candidate.source === "response_item" && key !== undefined) {
      responseMirrors.set(key, (responseMirrors.get(key) ?? 0) + 1);
    }
  }
  // Match cross-source mirrors one for one; another assistant record is not
  // evidence that this event's text was retained elsewhere in the turn.
  const candidates = scan.codingItemCandidates.filter((candidate) => {
    const key = assistantMirrorKey(candidate.item);
    const remaining = key === undefined ? 0 : responseMirrors.get(key) ?? 0;
    if (candidate.source !== "event_msg" || key === undefined || remaining === 0) return true;
    responseMirrors.set(key, remaining - 1);
    return false;
  });
  if (!candidates.some(({ item }) => item.type === "message" && item.role === "assistant" && item.phase === "final_answer")) {
    candidates.push({
      recordIndex: scan.completedRecordIndex ?? Number.MAX_SAFE_INTEGER,
      source: "event_msg",
      item: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: assistantReply }] },
    });
  }
  return candidates.sort((left, right) => left.recordIndex - right.recordIndex).map((candidate) => candidate.item);
}

function assistantMirrorKey(item: ResponseItem): string | undefined {
  return item.type === "message" && item.role === "assistant"
    ? JSON.stringify([item.phase, item.content.map((block) => block.text).join("\n")]) : undefined;
}

function codingItemFromResponseItem(payload: JsonRecord): ResponseItem | undefined {
  const type = stringValue(payload.type);
  const id = typeof payload.id === "string" ? { id: payload.id } : {};
  if (type === "message") {
    if (!Array.isArray(payload.content)) return undefined;
    const role = stringValue(payload.role);
    if (role === "user") {
      const content: { type: "input_text"; text: string }[] = [];
      for (let index = 0; index < payload.content.length; index += 1) {
        if (isCodexWrappedImageTriple(payload.content, index)) {
          index += 2;
          continue;
        }
        const block = payload.content[index];
        if (isRecord(block) && stringValue(block.type) === "input_text" && typeof block.text === "string") {
          content.push({ type: "input_text", text: block.text });
        }
      }
      return content.some((part) => part.text.trim()) ? { type, role, content, ...id } : undefined;
    }
    if (role !== "assistant" || (payload.phase !== "commentary" && payload.phase !== "final_answer")) return undefined;
    const content = payload.content.flatMap((block) => (
      isRecord(block) && stringValue(block.type) === "output_text" && typeof block.text === "string"
        ? [{ type: "output_text" as const, text: block.text }] : []
    ));
    return content.some((part) => part.text.trim()) ? { type, role, phase: payload.phase, content, ...id } : undefined;
  }
  const status = typeof payload.status === "string" ? { status: payload.status } : {};
  if (type === "web_search_call") {
    return isRecord(payload.action)
      ? { type, ...id, ...status, action: payload.action as ResponseJsonObject }
      : undefined;
  }
  if (type === "tool_search_call" || type === "tool_search_output") {
    if (payload.execution !== undefined && payload.execution !== "server" && payload.execution !== "client") return undefined;
    if (payload.call_id !== undefined && payload.call_id !== null && !nonBlankString(payload.call_id)) return undefined;
    if (payload.execution === "client" && !nonBlankString(payload.call_id)) return undefined;
    const identity = {
      ...id,
      ...status,
      ...(payload.execution === "server" || payload.execution === "client" ? { execution: payload.execution } as const : {}),
      ...(payload.call_id === null || typeof payload.call_id === "string" ? { call_id: payload.call_id } : {}),
    };
    if (type === "tool_search_call") {
      return payload.arguments === undefined ? undefined : { type, ...identity, arguments: payload.arguments as ResponseJsonValue };
    }
    return Array.isArray(payload.tools) && payload.tools.every(isRecord)
      ? { type, ...identity, tools: payload.tools as ResponseJsonObject[] }
      : undefined;
  }
  const callId = nonBlankString(payload.call_id);
  if (!callId) return undefined;
  if (type === "function_call" || type === "custom_tool_call") {
    const name = nonBlankString(payload.name);
    if (!name) return undefined;
    if (type === "custom_tool_call") {
      return { type, call_id: callId, name, input: codingItemText(payload.input), ...id };
    }
    return {
      type,
      call_id: callId,
      name,
      arguments: codingItemText(payload.arguments),
      ...(typeof payload.namespace === "string" ? { namespace: payload.namespace } : {}),
      ...id,
    };
  }
  if (type !== "function_call_output" && type !== "custom_tool_call_output") return undefined;
  return { type, call_id: callId, output: codingToolOutputFromBlocks(payload.output), ...id };
}

function codingItemText(value: unknown): string {
  return typeof value === "string" ? value : codingEventText(value);
}

function responseItemTurnId(payload: JsonRecord): string | undefined {
  const metadata = isRecord(payload.internal_chat_message_metadata_passthrough)
    ? payload.internal_chat_message_metadata_passthrough
    : undefined;
  return metadata
    ? stringValue(metadata.turn_id) ?? stringValue(metadata.turnId)
    : undefined;
}

function responseItemMessageText(value: unknown, role: string | undefined): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const expectedType = role === "user" ? "input_text" : role === "assistant" ? "output_text" : undefined;
  if (!expectedType) return undefined;
  const parts = value.flatMap((item): string[] => {
    if (!isRecord(item) || stringValue(item.type) !== expectedType) return [];
    const text = nonBlankString(item.text);
    return text ? [text] : [];
  });
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function codexRolloutSessionMatches(scan: CodexRolloutTurnScan, sessionId: string): boolean {
  return scan.authoritySessionId === sessionId && !scan.ambiguousSessionMetadata;
}

function sessionTurnIndexFromScan(scan: CodexRolloutTurnScan, targetTurnId: string): number | undefined {
  if (scan.composite) return undefined;
  const countedTurnIds = scan.orderedTurnIds.filter((turnId) => (
    scan.turnContextIds.has(turnId) || scan.userMessageTurnIds.has(turnId)
  ));
  const index = countedTurnIds.indexOf(targetTurnId);
  return index === -1 ? undefined : index + 1;
}

function rolloutTurnFromScan(
  scan: CodexRolloutTurnScan,
  input: { sessionId: string; turnId: string },
  userPrompt: string,
  assistantReply: string,
): CodexRolloutTurn {
  return {
    sessionId: input.sessionId,
    turnId: input.turnId,
    userPrompt,
    assistantReply,
    activities: materializeTurnActivities(scan.targetActivityGroups, scan.authoritySource !== "exec"),
    ...(scan.targetTokenSnapshotSeen && !scan.composite ? { usage: scan.targetTokenUsage } : {}),
  };
}

function rolloutRecordTimestamp(record: JsonRecord, payload: JsonRecord): string | undefined {
  const timestamp = stringValue(record.timestamp);
  if (timestamp && Number.isFinite(Date.parse(timestamp))) return timestamp;
  const completedAt = nonNegativeInteger(payload.completed_at ?? payload.completedAt);
  if (completedAt === undefined) return undefined;
  const millis = completedAt < 1_000_000_000_000 ? completedAt * 1000 : completedAt;
  return new Date(millis).toISOString();
}

type CodexTurnActivityCandidate =
  | Readonly<{
    offset: number;
    type: "repo_memory_operation";
    operation: CodexRepoMemoryOperation;
  }>
  | Readonly<{
    offset: number;
    type: "memory_cli_search" | "memory_cli_add";
  }>;

function activityCandidatesFromResponseItem(payload: JsonRecord): CodexTurnActivityCandidate[] {
  const payloadType = stringValue(payload.type);
  if (payloadType !== "custom_tool_call" && payloadType !== "function_call") return [];
  const input = toolCallInputText(payload.input ?? payload.arguments);
  if (!input) return [];

  const candidates: CodexTurnActivityCandidate[] = [];
  const operationReferencePattern = /[\\/]+plugins[\\/]+cache[\\/]+[^"'`\r\n]*?[\\/]+skills[\\/]+memorax-code[\\/]+references[\\/]+repo-(build|read|update)\.md\b/giu;
  for (const match of input.matchAll(operationReferencePattern)) {
    candidates.push({
      offset: match.index,
      type: "repo_memory_operation",
      operation: `repo-${match[1]}` as CodexRepoMemoryOperation,
    });
  }

  const backgroundJobPattern = /[\\/]+plugins[\\/]+cache[\\/]+[^"'`\r\n]*?[\\/]+hooks[\\/]+repo-memory-job\.mjs\\?["']?\s+start\s+--mode(?:=|\s+)(build|update)\b/giu;
  for (const match of input.matchAll(backgroundJobPattern)) {
    candidates.push({
      offset: match.index,
      type: "repo_memory_operation",
      operation: match[1] === "build" ? "repo-build" : "repo-update",
    });
  }

  const memoryCliPattern = /(?:["']?cmd["']?\s*:\s*\\?["'`]|&&|\|\||;)\s*memorax-cli(?:\.cmd)?\s+(search|add)\b/giu;
  for (const match of input.matchAll(memoryCliPattern)) {
    candidates.push({
      offset: match.index,
      type: match[1] === "search" ? "memory_cli_search" : "memory_cli_add",
    });
  }
  return candidates.sort((left, right) => left.offset - right.offset);
}

function materializeTurnActivities(
  groups: CodexTurnActivityCandidate[][],
  includeRepoMemoryOperations: boolean,
): CodexTurnActivity[] {
  const activities: CodexTurnActivity[] = [];
  const seenOperations = new Set<CodexRepoMemoryOperation>();
  let index = 1;
  for (const group of groups) {
    const accepted = group.filter((candidate) => {
      if (candidate.type !== "repo_memory_operation") return true;
      if (!includeRepoMemoryOperations || seenOperations.has(candidate.operation)) return false;
      seenOperations.add(candidate.operation);
      return true;
    });
    if (accepted.length === 0) continue;
    for (const candidate of accepted) {
      if (candidate.type === "repo_memory_operation") {
        activities.push({ index, type: candidate.type, operation: candidate.operation });
      } else {
        activities.push({ index, type: candidate.type });
      }
    }
    index += 1;
  }
  return activities;
}

function toolCallInputText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value === undefined) return undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

const TOKEN_USAGE_FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
] as const;

function tokenUsageSnapshot(payload: JsonRecord): CodexTurnTokenUsage | undefined {
  const info = isRecord(payload.info) ? payload.info : undefined;
  const usage = info && isRecord(info.total_token_usage) ? info.total_token_usage : undefined;
  if (!usage) return undefined;
  const snapshot = emptyTokenUsage();
  for (const field of TOKEN_USAGE_FIELDS) {
    const value = nonNegativeInteger(
      usage[field] ?? (field === "cache_write_input_tokens" ? 0 : undefined),
    );
    if (value === undefined) return undefined;
    snapshot[field] = value;
  }
  return snapshot;
}

function addTokenUsageDelta(
  total: CodexTurnTokenUsage,
  previous: CodexTurnTokenUsage,
  current: CodexTurnTokenUsage,
): CodexTurnTokenUsage {
  const next = { ...total };
  for (const field of TOKEN_USAGE_FIELDS) next[field] += current[field] - previous[field];
  return next;
}

function tokenUsageDecreased(previous: CodexTurnTokenUsage, current: CodexTurnTokenUsage): boolean {
  return TOKEN_USAGE_FIELDS.some((field) => current[field] < previous[field]);
}

function emptyTokenUsage(): CodexTurnTokenUsage {
  return {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  };
}

function nonNegativeInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined;
}

function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
