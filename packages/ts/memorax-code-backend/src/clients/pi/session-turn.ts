import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { readStableRegularUtf8File } from "../../../../memorax-code-adapter-common/src/stable-regular-file.mjs";
import { parseNativeMessageTimestamp } from "../../shared/message-time.js";
import { isRecord } from "../../shared/record.js";

type TurnInput = Readonly<{
  transcriptPath: string; sessionId: string; cwd: string; prompt: string;
  anchorLeafId: string | null; leafEntryId: string; assistantEntryId: string;
}>;
type Entry = {
  type: string; id: string; parentId: string | null;
  message?: Record<string, unknown>; targetId?: string;
};
type TurnResult =
  | { ok: true; turn: { userPrompt: string; assistantReply: string; userTimestamp?: number; assistantTimestamp?: number } }
  | { ok: false; reason: "transcript_unavailable" | "transcript_too_large" | "transcript_changed" | "malformed_transcript"
    | "transcript_session_mismatch" | "transcript_workspace_mismatch" | "turn_not_found" | "turn_chain_invalid"
    | "turn_branch_mismatch" | "turn_ambiguous" | "turn_edited" | "turn_prompt_mismatch" | "assistant_entry_mismatch"
    | "assistant_message_missing" | "turn_incomplete" };

export async function readPiSessionTurn(input: TurnInput): Promise<TurnResult> {
  const file = await readStableRegularUtf8File(input.transcriptPath, 32 * 1024 * 1024);
  if (!file.ok) return file;
  const lines = file.text.split("\n");
  const header = parseRecord(lines[0]);
  if (!header || header.type !== "session" || (header.version !== 2 && header.version !== 3)) {
    return { ok: false, reason: "malformed_transcript" };
  }
  if (header.id !== input.sessionId) return { ok: false, reason: "transcript_session_mismatch" };
  if (typeof header.cwd !== "string" || !isAbsolute(header.cwd)) return { ok: false, reason: "transcript_workspace_mismatch" };
  try {
    const [headerCwd, commandCwd] = await Promise.all([realpath(header.cwd), realpath(input.cwd)]);
    if (headerCwd !== commandCwd) return { ok: false, reason: "transcript_workspace_mismatch" };
  } catch {
    return { ok: false, reason: "transcript_workspace_mismatch" };
  }

  const entries = new Map<string, Entry>();
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index];
    if (!line.trim()) continue;
    const value = parseRecord(line);
    if (!value || !nonBlank(value.type) || value.type === "session" || !nonBlank(value.id) || entries.has(value.id)
      || (value.parentId !== null && !nonBlank(value.parentId))) return { ok: false, reason: "malformed_transcript" };
    const entry: Entry = { type: value.type, id: value.id, parentId: value.parentId };
    if (entry.type === "message") {
      if (!isRecord(value.message) || !nonBlank(value.message.role)) return { ok: false, reason: "malformed_transcript" };
      entry.message = value.message;
    } else if (entry.type === "context_edit") {
      if (!nonBlank(value.targetId)) return { ok: false, reason: "malformed_transcript" };
      entry.targetId = value.targetId;
    }
    entries.set(entry.id, entry);
  }
  return selectTurn(entries, input);
}

function selectTurn(entries: Map<string, Entry>, input: TurnInput): TurnResult {
  if (!entries.has(input.leafEntryId)) return { ok: false, reason: "turn_not_found" };
  if (input.anchorLeafId !== null && !entries.has(input.anchorLeafId)) return { ok: false, reason: "turn_branch_mismatch" };
  const segment: Entry[] = [];
  const seen = new Set<string>();
  const edits = new Set<string>();
  let inSegment = true;
  for (let id: string | null = input.leafEntryId; id !== null;) {
    const entry = entries.get(id);
    if (!entry || seen.has(id)) return { ok: false, reason: "turn_chain_invalid" };
    seen.add(id);
    if (entry.targetId !== undefined) edits.add(entry.targetId);
    if (id === input.anchorLeafId) inSegment = false;
    if (inSegment) segment.push(entry);
    id = entry.parentId;
  }
  if (input.anchorLeafId !== null && inSegment) return { ok: false, reason: "turn_branch_mismatch" };
  segment.reverse();

  const users = segment.filter(entry => entry.message?.role === "user");
  if (users.length === 0) return { ok: false, reason: "turn_not_found" };
  if (users.length > 1) return { ok: false, reason: "turn_ambiguous" };
  const user = users[0];
  if (edits.has(user.id)) return { ok: false, reason: "turn_edited" };
  const userContent = user.message!.content;
  const userPrompt = typeof userContent === "string" ? userContent : textBlocks(userContent);
  if (userPrompt !== input.prompt) return { ok: false, reason: "turn_prompt_mismatch" };

  let assistant: Entry | undefined;
  let trailingToolResult = false;
  for (let index = segment.indexOf(user) + 1; index < segment.length; index++) {
    const entry = segment[index];
    if (entry.message?.role === "assistant") {
      assistant = entry;
      trailingToolResult = false;
    } else if (entry.message?.role === "toolResult") {
      trailingToolResult = true;
    }
  }
  if (!assistant) return { ok: false, reason: "assistant_message_missing" };
  if (edits.has(assistant.id)) return { ok: false, reason: "turn_edited" };
  if (assistant.id !== input.assistantEntryId) return { ok: false, reason: "assistant_entry_mismatch" };
  const message = assistant.message!;
  if (message.stopReason !== "stop") {
    const pending = message.stopReason === "toolUse" || message.stopReason === "pending" || message.stopReason === "deferred";
    return { ok: false, reason: pending ? "turn_incomplete" : "assistant_message_missing" };
  }
  if (trailingToolResult) return { ok: false, reason: "turn_incomplete" };
  const assistantReply = textBlocks(message.content);
  if (!assistantReply?.trim()) return { ok: false, reason: "assistant_message_missing" };
  return { ok: true, turn: {
    userPrompt, assistantReply,
    userTimestamp: parseNativeMessageTimestamp(user.message!.timestamp),
    assistantTimestamp: parseNativeMessageTimestamp(message.timestamp),
  } };
}

function parseRecord(line: string) {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch { return undefined; }
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim()) && !value.includes("\0");
}

function textBlocks(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) return undefined;
    if (block.type !== "text") continue;
    if (typeof block.text !== "string") return undefined;
    parts.push(block.text);
  }
  // Pi preserves the separators inside the text blocks themselves.
  return parts.join("");
}
