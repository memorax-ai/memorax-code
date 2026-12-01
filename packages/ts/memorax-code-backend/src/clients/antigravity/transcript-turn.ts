import { lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import {
  antigravityNativeTranscriptSessionId,
  extractAntigravityUserPrompt,
  isAntigravityTranscriptPath,
  parseAntigravityTurnId,
} from "../../../../memorax-code-adapter-common/src/clients/antigravity-turn-id.mjs";
import { readStableRegularUtf8File } from "../../../../memorax-code-adapter-common/src/stable-regular-file.mjs";
import { parseNativeMessageTimestamp } from "../../shared/message-time.js";
import { isRecord } from "../../shared/record.js";

export const MAX_ANTIGRAVITY_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

type Step = Record<string, unknown> & {
  step_index: number; type: string; source: string; status: string; truncated_fields?: string[];
};
type Failure = {
  ok: false;
  reason: "transcript_unavailable" | "transcript_too_large" | "transcript_changed" | "malformed_transcript"
    | "transcript_session_mismatch" | "turn_metadata_mismatch" | "turn_not_found" | "user_prompt_missing"
    | "turn_prompt_mismatch" | "assistant_message_missing" | "turn_incomplete";
};
export type AntigravityTranscriptTurnResult = Failure | {
  ok: true;
  turn: { userPrompt: string; assistantReply: string; userTimestamp?: number; assistantTimestamp?: number };
};

export async function readAntigravityTranscriptTurn(input: {
  sessionId: string; turnId: string; transcriptPath: string;
}): Promise<AntigravityTranscriptTurnResult> {
  const { transcriptPath, turnId, sessionId } = input;
  if (!isAbsolute(transcriptPath) || transcriptPath.includes("\0") || transcriptPath.split(/[\\/]/).includes("..")
    || !isAntigravityTranscriptPath(transcriptPath)) return { ok: false, reason: "transcript_unavailable" };
  const normalizedPath = normalize(transcriptPath);
  const cid = antigravityNativeTranscriptSessionId(normalizedPath);
  if (cid !== undefined && cid !== sessionId) return { ok: false, reason: "transcript_session_mismatch" };
  const identity = parseAntigravityTurnId(turnId);
  if (!identity) return { ok: false, reason: "turn_metadata_mismatch" };
  const sessionDirs = cid !== undefined ? await snapshotRegularDirs(nativeSessionDirs(normalizedPath)) : undefined;
  if (cid !== undefined && !sessionDirs) return { ok: false, reason: "transcript_unavailable" };

  // Real Antigravity hosts may pass transcript_full.jsonl in transcriptPath.
  // Prefer the compact sibling when present so large full logs are opened only
  // for specifically marked truncated fields, while still rejecting symlinks.
  let compactPath = normalizedPath;
  let fullPath: string | undefined = join(dirname(normalizedPath), "transcript_full.jsonl");
  if (basename(normalizedPath) === "transcript_full.jsonl") {
    try {
      if (!(await lstat(normalizedPath)).isFile()) return { ok: false, reason: "transcript_unavailable" };
    } catch {
      return { ok: false, reason: "transcript_unavailable" };
    }
    const siblingCompact = join(dirname(normalizedPath), "transcript.jsonl");
    try {
      await lstat(siblingCompact);
      compactPath = siblingCompact;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        compactPath = normalizedPath;
        fullPath = undefined;
      } else {
        return { ok: false, reason: "transcript_unavailable" };
      }
    }
  }

  const compact = await readSteps(compactPath);
  if (!compact.ok) return compact;
  const steps = compact.steps;
  const start = steps.findIndex((step) => step.step_index === identity.stepIndex);
  if (start === -1) return { ok: false, reason: "turn_not_found" };
  const human = steps[start]!;
  if (human.type !== "USER_INPUT" || human.source !== "USER_EXPLICIT" || human.status !== "DONE") {
    return { ok: false, reason: "turn_metadata_mismatch" };
  }

  // The compact log defines order and Turn boundaries. Its sibling can expand
  // only the specifically marked fields of a record with the same native identity.
  let full: Awaited<ReturnType<typeof readSteps>> | undefined;
  async function expanded(step: Step, fields: readonly ("content" | "tool_calls")[]): Promise<Failure | { ok: true; step: Step }> {
    const needed = fields.filter((field) => step.truncated_fields?.includes(field));
    if (needed.length === 0) return { ok: true, step };
    if (!fullPath) {
      return { ok: false, reason: needed.includes("content") ? "malformed_transcript" : "turn_incomplete" };
    }
    full ??= await readSteps(fullPath);
    if (!full.ok) return full;
    const exact = full.steps.find((entry) => entry.step_index === step.step_index);
    if (!exact || exact.type !== step.type || exact.source !== step.source || exact.status !== step.status
      || exact.created_at !== step.created_at
      || (needed.includes("content") && exact.truncated_fields?.includes("content"))) {
      return { ok: false, reason: "malformed_transcript" };
    }
    if (fields.includes("tool_calls") && (hasToolCalls(exact.tool_calls) || exact.truncated_fields?.includes("tool_calls"))) {
      return { ok: false, reason: "turn_incomplete" };
    }
    const merged: Step = { ...step };
    for (const field of needed) merged[field] = exact[field];
    return { ok: true, step: merged };
  }

  const user = await expanded(human, ["content"]);
  if (!user.ok) return user;
  const userPrompt = extractAntigravityUserPrompt(user.step.content);
  if (userPrompt === undefined) return { ok: false, reason: "malformed_transcript" };
  if (!userPrompt.trim()) return { ok: false, reason: "user_prompt_missing" };
  if (!parseAntigravityTurnId(turnId, userPrompt)) return { ok: false, reason: "turn_prompt_mismatch" };

  let lastPlanner = -1;
  let end = start + 1;
  for (; end < steps.length; end++) {
    const record = steps[end]!;
    if (record.type === "CHECKPOINT" || (record.type === "USER_INPUT" && record.source === "USER_EXPLICIT")) break;
    if (record.type === "ERROR_MESSAGE") return { ok: false, reason: "assistant_message_missing" };
    if (record.type === "PLANNER_RESPONSE") {
      if (record.source !== "MODEL") return { ok: false, reason: "malformed_transcript" };
      if (record.status !== "DONE") return { ok: false, reason: "turn_incomplete" };
      lastPlanner = end;
    } else if (record.status !== "DONE" && !(record.type === "GENERIC" && (record.status === "ERROR" || record.status === "RUNNING"))) {
      return { ok: false, reason: "turn_incomplete" };
    }
  }
  if (lastPlanner === -1) return { ok: false, reason: "assistant_message_missing" };
  if (steps.slice(lastPlanner + 1, end).some((record) => record.type !== "GENERIC" || record.status !== "DONE")) {
    return { ok: false, reason: "turn_incomplete" };
  }
  const compactFinal = steps[lastPlanner]!;
  if (hasToolCalls(compactFinal.tool_calls)) return { ok: false, reason: "turn_incomplete" };
  const final = await expanded(compactFinal, ["content", "tool_calls"]);
  if (!final.ok) return final;
  if (hasToolCalls(final.step.tool_calls)) return { ok: false, reason: "turn_incomplete" };
  if (sessionDirs && !await sameRegularDirs(sessionDirs)) return { ok: false, reason: "transcript_changed" };
  const assistantReply = final.step.content;
  if (typeof assistantReply !== "string" || !assistantReply.trim()) return { ok: false, reason: "assistant_message_missing" };
  return { ok: true, turn: {
    userPrompt, assistantReply,
    userTimestamp: parseNativeMessageTimestamp(human.created_at),
    assistantTimestamp: parseNativeMessageTimestamp(final.step.created_at),
  } };
}

function hasToolCalls(value: unknown): boolean {
  return value !== undefined && (!Array.isArray(value) || value.length > 0);
}

function nativeSessionDirs(transcriptPath: string): [string, string] {
  const systemGenerated = dirname(dirname(transcriptPath));
  return [systemGenerated, dirname(systemGenerated)];
}

async function snapshotRegularDirs(paths: readonly string[]) {
  try {
    const snapshots: Array<{ path: string; dev: number; ino: number }> = [];
    for (const path of paths) {
      const info = await lstat(path);
      if (!info.isDirectory()) return undefined;
      snapshots.push({ path, dev: info.dev, ino: info.ino });
    }
    return snapshots;
  } catch {
    return undefined;
  }
}

async function sameRegularDirs(snapshots: ReadonlyArray<{ path: string; dev: number; ino: number }>): Promise<boolean> {
  try {
    for (const entry of snapshots) {
      const info = await lstat(entry.path);
      if (!info.isDirectory() || info.dev !== entry.dev || info.ino !== entry.ino) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function readSteps(path: string): Promise<Failure | { ok: true; steps: Step[] }> {
  const file = await readStableRegularUtf8File(path, MAX_ANTIGRAVITY_TRANSCRIPT_BYTES);
  if (!file.ok) return file;
  const steps: Step[] = [];
  let previous = -1;
  for (const line of file.text.split("\n")) {
    if (!line.trim()) continue;
    let entry: unknown;
    try { entry = JSON.parse(line); }
    catch { return { ok: false, reason: "malformed_transcript" }; }
    if (!isRecord(entry) || typeof entry.step_index !== "number" || !Number.isSafeInteger(entry.step_index)
      || entry.step_index <= previous || !validLabel(entry.type) || !validLabel(entry.source) || !validLabel(entry.status)
      || (typeof entry.created_at === "string" && entry.created_at.includes("\0"))
      || (entry.truncated_fields !== undefined
        && (!Array.isArray(entry.truncated_fields) || !entry.truncated_fields.every(validLabel)))) {
      return { ok: false, reason: "malformed_transcript" };
    }
    steps.push(entry as Step);
    previous = entry.step_index;
  }
  return { ok: true, steps };
}

function validLabel(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}
