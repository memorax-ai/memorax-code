import { isAbsolute } from "node:path";
import { isWireClientId, type ClientDescriptor } from "../../../memorax-code-adapter-common/src/clients/client-descriptors.mjs";
import { isRecord } from "../shared/record.js";
import { parseNativeMessageTimestamp } from "../shared/message-time.js";
import { parseSyntheticTurnId } from "../../../memorax-code-adapter-common/src/hooks/synthetic-turn-id.mjs";
import {
  antigravityNativeTranscriptSessionId,
  isAntigravityTranscriptPath,
  parseAntigravityTurnId,
} from "../../../memorax-code-adapter-common/src/clients/antigravity-turn-id.mjs";

import { parsePiTurnId } from "../../../memorax-code-adapter-common/src/clients/pi-turn-id.mjs";

export const MEMORY_HOOK_COMMAND_VERSION = 1 as const;
export const INVALID_MEMORY_HOOK_COMMAND = "invalid memory Hook command";

export type MemoryHookClient = ClientDescriptor["wireClientId"];

const BASE_COMMAND_KEYS = [
  "version",
  "client",
  "sessionId",
  "cwd",
  "workspaceKind",
] as const;
const PI_COMMAND_KEYS = ["version", "client", "sessionId", "cwd", "turnId", "transcriptPath"] as const;
const TURN_START_KEYS: Readonly<Record<MemoryHookClient, ReadonlySet<string>>> = {
  codex: new Set([...BASE_COMMAND_KEYS, "turnId", "prompt", "transcriptPath"]),
  "claude-code": new Set([...BASE_COMMAND_KEYS, "promptId", "prompt", "transcriptPath"]),
  opencode: new Set([...BASE_COMMAND_KEYS, "userMessageId", "prompt"]),
  dsh: new Set(["version", "client", "sessionId", "turn", "startSeq", "cwd", "prompt"]),
  codebuddy: new Set([...BASE_COMMAND_KEYS, "turnId", "prompt", "transcriptPath"]),
  workbuddy: new Set([...BASE_COMMAND_KEYS, "turnId", "prompt", "transcriptPath"]),
  trae: new Set([...BASE_COMMAND_KEYS, "turnId", "prompt"]),
  cursor: new Set([...BASE_COMMAND_KEYS, "turnId", "prompt", "transcriptPath", "databasePath"]),
  qoder: new Set([...BASE_COMMAND_KEYS, "turnId", "prompt", "transcriptPath"]),
  antigravity: new Set([...BASE_COMMAND_KEYS, "turnId", "prompt", "transcriptPath"]),
  pi: new Set([...PI_COMMAND_KEYS, "prompt", "anchorLeafId", "writebackEligible"]),
};
const WRITEBACK_KEYS: Readonly<Record<MemoryHookClient, ReadonlySet<string>>> = {
  codex: new Set([...BASE_COMMAND_KEYS, "turnId", "lastAssistantMessage", "transcriptPath"]),
  "claude-code": new Set([
    ...BASE_COMMAND_KEYS,
    "promptId",
    "lastAssistantMessage",
    "transcriptPath",
  ]),
  opencode: new Set([
    ...BASE_COMMAND_KEYS,
    "userMessageId",
    "assistantMessageId",
    "messages",
  ]),
  dsh: new Set([
    "version",
    "client",
    "sessionId",
    "turn",
    "startSeq",
    "endSeq",
    "cwd",
    "sessionHeader",
    "events",
  ]),
  codebuddy: new Set([...BASE_COMMAND_KEYS, "turnId", "transcriptPath"]),
  workbuddy: new Set([...BASE_COMMAND_KEYS, "turnId", "transcriptPath"]),
  trae: new Set([...BASE_COMMAND_KEYS, "turnId", "prompt", "lastAssistantMessage", "assistantObservedAt"]),
  cursor: new Set([...BASE_COMMAND_KEYS, "turnId", "transcriptPath", "databasePath", "phase", "responseDigest", "status"]),
  qoder: new Set([...BASE_COMMAND_KEYS, "turnId", "transcriptPath", "status"]),
  antigravity: new Set([...BASE_COMMAND_KEYS, "turnId", "transcriptPath", "status"]),
  pi: new Set([...PI_COMMAND_KEYS, "status", "anchorLeafId", "leafEntryId", "assistantEntryId", "skipReason"]),
};
const SKILL_REMINDER_KEYS: Readonly<Record<MemoryHookClient, ReadonlySet<string>>> = {
  codex: new Set([...BASE_COMMAND_KEYS, "turnId", "transcriptPath", "content", "triggers"]),
  "claude-code": new Set([...BASE_COMMAND_KEYS, "promptId", "transcriptPath", "content", "triggers"]),
  dsh: new Set(["version", "client", "sessionId", "turn", "cwd", "content", "triggers"]),
  opencode: new Set([...BASE_COMMAND_KEYS, "userMessageId", "content", "triggers"]),
  codebuddy: new Set([...BASE_COMMAND_KEYS, "turnId", "transcriptPath", "content", "triggers"]),
  workbuddy: new Set([...BASE_COMMAND_KEYS, "turnId", "transcriptPath", "content", "triggers"]),
  trae: new Set([...BASE_COMMAND_KEYS, "turnId", "content", "triggers"]),
  cursor: new Set([...BASE_COMMAND_KEYS, "turnId", "content", "triggers"]),
  qoder: new Set([...BASE_COMMAND_KEYS, "turnId", "transcriptPath", "content", "triggers"]),
  antigravity: new Set([...BASE_COMMAND_KEYS, "turnId", "transcriptPath", "content", "triggers"]),
  pi: new Set([...PI_COMMAND_KEYS, "content", "triggers"]),
};
const PRE_COMPACT_KEYS = {
  cursor: new Set([...BASE_COMMAND_KEYS, "turnId", "databasePath", "transcriptPath"]),
};

type MemoryHookCommandBase<Client extends MemoryHookClient> = Readonly<{
  version: typeof MEMORY_HOOK_COMMAND_VERSION;
  client: Client;
  sessionId: string;
  cwd?: string;
  workspaceKind?: string;
}>;

export type CodexTurnStartCommand = MemoryHookCommandBase<"codex"> & Readonly<{
  turnId?: string;
  prompt: string;
  transcriptPath: string;
}>;

export type ClaudeTurnStartCommand = MemoryHookCommandBase<"claude-code"> & Readonly<{
  promptId: string;
  prompt: string;
  transcriptPath: string;
}>;

export type OpenCodeTurnStartCommand = MemoryHookCommandBase<"opencode"> & Readonly<{
  userMessageId: string;
  prompt: string;
}>;

export type DshTurnStartCommand = MemoryHookCommandBase<"dsh"> & Readonly<{
  turn: number;
  startSeq: number;
  cwd: string;
  prompt: string;
}>;

export type CodeBuddyTurnStartCommand = MemoryHookCommandBase<"codebuddy"> & Readonly<{
  turnId: string;
  prompt: string;
  transcriptPath: string;
}>;

export type WorkBuddyTurnStartCommand = Omit<CodeBuddyTurnStartCommand, "client"> & Readonly<{ client: "workbuddy" }>;

export type TraeTurnStartCommand = MemoryHookCommandBase<"trae"> & Readonly<{
  turnId: string;
  prompt: string;
}>;

export type CursorTurnStartCommand = MemoryHookCommandBase<"cursor"> & Readonly<{
  databasePath: string;
  turnId: string;
  cwd?: string;
  prompt: string;
  transcriptPath?: string;
}>;

export type CursorPreCompactCommand = Readonly<{
  version: typeof MEMORY_HOOK_COMMAND_VERSION;
  client: "cursor";
  sessionId: string;
  turnId: string;
  cwd?: string;
  workspaceKind?: string;
  databasePath: string;
  transcriptPath?: string;
}>;

export type QoderTurnStartCommand = MemoryHookCommandBase<"qoder"> & Readonly<{
  turnId: string;
  cwd: string;
  prompt: string;
  transcriptPath: string;
}>;

export type AntigravityTurnStartCommand = MemoryHookCommandBase<"antigravity"> & Readonly<{
  turnId: string;
  prompt: string;
  transcriptPath: string;
}>;

type PiHookIdentity = MemoryHookCommandBase<"pi"> & Readonly<{
  turnId: string;
  cwd: string;
  transcriptPath?: string;
}>;

export type PiTurnStartCommand = PiHookIdentity & Readonly<{
  prompt: string;
  anchorLeafId: string | null;
  writebackEligible: boolean;
}>;

const PI_SKIP_REASONS = [
  "ephemeral_session", "non_human_or_skill_input", "branch_switched", "session_file_mismatch", "assistant_entry_missing",
] as const;
type PiSkipReason = typeof PI_SKIP_REASONS[number];

export type PiWritebackCommand = PiHookIdentity & Readonly<{ anchorLeafId: string | null }> & (
  | Readonly<{ status: "completed"; transcriptPath: string; leafEntryId: string; assistantEntryId: string }>
  | Readonly<{ status: "aborted"; leafEntryId?: string; assistantEntryId?: string }>
  | Readonly<{ status: "skipped"; skipReason: PiSkipReason }>
);

export type PiSkillReminderCommand = PiHookIdentity & Readonly<{ content: string; triggers: SkillReminderTrigger[] }>;

export type TurnStartCommand =
  | CodexTurnStartCommand
  | ClaudeTurnStartCommand
  | OpenCodeTurnStartCommand
  | DshTurnStartCommand
  | CodeBuddyTurnStartCommand
  | WorkBuddyTurnStartCommand
  | TraeTurnStartCommand
  | CursorTurnStartCommand
  | QoderTurnStartCommand
  | AntigravityTurnStartCommand
  | PiTurnStartCommand;

export type MemoryHookTurnStartResult = Readonly<{
  ok: true;
  userNotice?: string;
  repoMemoryWorktree?: string;
}>;

export type CodexWritebackCommand = MemoryHookCommandBase<"codex"> & Readonly<{
  turnId?: string;
  lastAssistantMessage: string;
  transcriptPath?: string;
}>;

export type ClaudeWritebackCommand = MemoryHookCommandBase<"claude-code"> & Readonly<{
  promptId: string;
  lastAssistantMessage: string;
  transcriptPath: string;
}>;

export type OpenCodeWritebackCommand = MemoryHookCommandBase<"opencode"> & Readonly<{
  userMessageId: string;
  assistantMessageId: string;
  messages: readonly unknown[];
}>;

export type DshWritebackCommand = MemoryHookCommandBase<"dsh"> & Readonly<{
  turn: number;
  startSeq: number;
  endSeq: number;
  cwd: string;
  sessionHeader: Readonly<Record<string, unknown>>;
  events: readonly unknown[];
}>;

export type CodeBuddyWritebackCommand = MemoryHookCommandBase<"codebuddy"> & Readonly<{
  turnId: string;
  transcriptPath: string;
}>;

export type WorkBuddyWritebackCommand = Omit<CodeBuddyWritebackCommand, "client"> & Readonly<{ client: "workbuddy" }>;

export type TraeWritebackCommand = MemoryHookCommandBase<"trae"> & Readonly<{
  turnId: string;
  prompt: string;
  lastAssistantMessage: string;
  assistantObservedAt?: number;
}>;

export type CursorWritebackCommand = MemoryHookCommandBase<"cursor"> & Readonly<{
  databasePath: string;
  turnId: string;
  cwd?: string;
  transcriptPath?: string;
}> & (
  | Readonly<{ phase: "response"; responseDigest: string }>
  | Readonly<{ phase: "stop"; status: "completed" | "aborted" | "error" }>
);

export type WritebackCommand =
  | CodexWritebackCommand
  | ClaudeWritebackCommand
  | OpenCodeWritebackCommand
  | DshWritebackCommand
  | CodeBuddyWritebackCommand
  | WorkBuddyWritebackCommand
  | TraeWritebackCommand
  | CursorWritebackCommand
  | QoderWritebackCommand
  | AntigravityWritebackCommand
  | PiWritebackCommand;

export type QoderWritebackCommand = MemoryHookCommandBase<"qoder"> & Readonly<{
  turnId: string;
  cwd: string;
  transcriptPath: string;
  status: "completed" | "aborted";
}>;

export type AntigravityWritebackCommand = MemoryHookCommandBase<"antigravity"> & Readonly<{
  turnId: string;
  transcriptPath: string;
  status: "completed" | "aborted";
}>;

export type SkillReminderTrigger = "cadence" | "post_compaction" | "search_guidance";

export type CodexSkillReminderCommand = MemoryHookCommandBase<"codex"> & Readonly<{
  turnId: string;
  transcriptPath: string;
  content: string;
  triggers: SkillReminderTrigger[];
}>;

export type ClaudeSkillReminderCommand = MemoryHookCommandBase<"claude-code"> & Readonly<{
  promptId: string;
  transcriptPath: string;
  content: string;
  triggers: SkillReminderTrigger[];
}>;

export type DshSkillReminderCommand = MemoryHookCommandBase<"dsh"> & Readonly<{
  turn: number;
  cwd: string;
  content: string;
  triggers: SkillReminderTrigger[];
}>;

export type OpenCodeSkillReminderCommand = MemoryHookCommandBase<"opencode"> & Readonly<{
  userMessageId: string;
  content: string;
  triggers: SkillReminderTrigger[];
}>;

export type CodeBuddySkillReminderCommand = MemoryHookCommandBase<"codebuddy"> & Readonly<{
  turnId: string;
  transcriptPath: string;
  content: string;
  triggers: SkillReminderTrigger[];
}>;

export type WorkBuddySkillReminderCommand = Omit<CodeBuddySkillReminderCommand, "client"> & Readonly<{ client: "workbuddy" }>;

export type TraeSkillReminderCommand = MemoryHookCommandBase<"trae"> & Readonly<{
  turnId: string;
  content: string;
  triggers: SkillReminderTrigger[];
}>;

export type CursorSkillReminderCommand = MemoryHookCommandBase<"cursor"> & Readonly<{
  turnId: string;
  cwd?: string;
  content: string;
  triggers: SkillReminderTrigger[];
}>;

export type SkillReminderCommand =
  | CodexSkillReminderCommand
  | ClaudeSkillReminderCommand
  | DshSkillReminderCommand
  | OpenCodeSkillReminderCommand
  | CodeBuddySkillReminderCommand
  | WorkBuddySkillReminderCommand
  | TraeSkillReminderCommand
  | CursorSkillReminderCommand
  | QoderSkillReminderCommand
  | AntigravitySkillReminderCommand
  | PiSkillReminderCommand;

export type QoderSkillReminderCommand = MemoryHookCommandBase<"qoder"> & Readonly<{
  turnId: string;
  cwd: string;
  transcriptPath: string;
  content: string;
  triggers: SkillReminderTrigger[];
}>;

export type AntigravitySkillReminderCommand = MemoryHookCommandBase<"antigravity"> & Readonly<{
  turnId: string;
  transcriptPath: string;
  content: string;
  triggers: SkillReminderTrigger[];
}>;

export type MemoryHookCommandParseResult<Command> =
  | { ok: true; command: Command }
  | { ok: false; error: typeof INVALID_MEMORY_HOOK_COMMAND };

export function parsePreCompactCommand(
  value: unknown,
): MemoryHookCommandParseResult<CursorPreCompactCommand> {
  if (!isRecord(value)) return invalidCommand();
  const base = parseCommandBase(value, PRE_COMPACT_KEYS);
  if (!base || base.client !== "cursor") return invalidCommand();
  const turnId = requiredStringField(value, "turnId");
  const databasePath = requiredContentField(value, "databasePath");
  const transcriptPath = optionalContentField(value, "transcriptPath");
  if (!turnId || !validCursorIdentity(base.sessionId, turnId)
    || !validExclusiveWorkspace(base)
    || !databasePath || !isAbsolute(databasePath) || databasePath.includes("\0")
    || !transcriptPath.ok || (transcriptPath.value
      && (!isAbsolute(transcriptPath.value) || transcriptPath.value.includes("\0")))) return invalidCommand();
  return { ok: true, command: {
    version: MEMORY_HOOK_COMMAND_VERSION, client: "cursor", sessionId: base.sessionId,
    turnId, ...(base.cwd ? { cwd: base.cwd } : {}),
    ...(base.workspaceKind ? { workspaceKind: base.workspaceKind } : {}), databasePath,
    ...(transcriptPath.value ? { transcriptPath: transcriptPath.value } : {}),
  } };
}

export function parseTurnStartCommand(
  value: unknown,
): MemoryHookCommandParseResult<TurnStartCommand> {
  if (!isRecord(value)) return invalidCommand();
  const base = parseCommandBase(value, TURN_START_KEYS);
  if (!base) return invalidCommand();
  if (base.client === "pi") {
    const prompt = requiredContentField(value, "prompt");
    if (!prompt || prompt.includes("\0")) return invalidCommand();
    const identity = piCommandIdentity(value, base, prompt);
    const { writebackEligible, anchorLeafId } = value;
    if (!identity || (anchorLeafId !== null && !piIdentifier(anchorLeafId))
      || typeof writebackEligible !== "boolean" || (writebackEligible && !identity.transcriptPath)) return invalidCommand();
    return { ok: true, command: { ...identity, anchorLeafId, prompt, writebackEligible } };
  }
  if (base.client === "antigravity") {
    const prompt = requiredContentField(value, "prompt");
    if (!prompt) return invalidCommand();
    const identity = antigravityCommandIdentity(value, base, prompt);
    if (!identity) return invalidCommand();
    return { ok: true, command: { ...base, client: "antigravity", ...identity, prompt } };
  }
  if (base.client === "qoder") {
    const identity = qoderCommandIdentity(value, base);
    const prompt = requiredContentField(value, "prompt");
    if (!identity || !prompt) return invalidCommand();
    return { ok: true, command: { ...base, client: "qoder", ...identity, prompt } };
  }
  if (base.client === "cursor") {
    const databasePath = requiredContentField(value, "databasePath");
    if (!databasePath || !isAbsolute(databasePath) || databasePath.includes("\0")) return invalidCommand();
    const turnId = requiredStringField(value, "turnId");
    const transcriptPath = optionalContentField(value, "transcriptPath");
    if (!turnId || !validCursorIdentity(base.sessionId, turnId) || !validExclusiveWorkspace(base)
      || typeof value.prompt !== "string" || !transcriptPath.ok) return invalidCommand();
    return { ok: true, command: { ...base, client: "cursor", turnId, databasePath,
      prompt: value.prompt, ...(transcriptPath.value ? { transcriptPath: transcriptPath.value } : {}) } };
  }
  const prompt = base.client === "trae"
    ? requiredContentField(value, "prompt")
    : requiredStringField(value, "prompt");
  if (!prompt) return invalidCommand();
  if (base.client === "dsh") {
    const turn = positiveSafeIntegerField(value, "turn");
    const startSeq = nonNegativeSafeIntegerField(value, "startSeq");
    if (!turn || startSeq === undefined || !base.cwd) return invalidCommand();
    return {
      ok: true,
      command: {
        ...base,
        client: "dsh",
        turn,
        startSeq,
        cwd: base.cwd,
        prompt,
      },
    };
  }
  if (base.client === "codex") {
    const transcriptPath = requiredStringField(value, "transcriptPath");
    const turnId = optionalStringField(value, "turnId");
    if (!transcriptPath || !turnId.ok) return invalidCommand();
    return {
      ok: true,
      command: {
        ...base,
        client: "codex",
        prompt,
        transcriptPath,
        ...(turnId.value ? { turnId: turnId.value } : {}),
      },
    };
  }
  if (base.client === "opencode") {
    const userMessageId = requiredStringField(value, "userMessageId");
    if (!userMessageId) return invalidCommand();
    return {
      ok: true,
      command: {
        ...base,
        client: "opencode",
        userMessageId,
        prompt,
      },
    };
  }
  if (base.client === "codebuddy" || base.client === "workbuddy") {
    const turnId = requiredStringField(value, "turnId");
    const transcriptPath = requiredStringField(value, "transcriptPath");
    if (!turnId || !transcriptPath || !parseSyntheticTurnId("boundary", base.sessionId, turnId, prompt)) return invalidCommand();
    return { ok: true, command: { ...base, client: base.client, turnId, prompt, transcriptPath } };
  }
  if (base.client === "trae") {
    const turnId = requiredStringField(value, "turnId");
    if (!turnId || !parseSyntheticTurnId("createdAt", base.sessionId, turnId, prompt)) return invalidCommand();
    return { ok: true, command: { ...base, client: "trae", turnId, prompt } };
  }
  const promptId = requiredStringField(value, "promptId");
  const transcriptPath = requiredStringField(value, "transcriptPath");
  if (!promptId || !transcriptPath) return invalidCommand();
  return {
    ok: true,
    command: {
      ...base,
      client: "claude-code",
      promptId,
      prompt,
      transcriptPath,
    },
  };
}

export function parseWritebackCommand(
  value: unknown,
): MemoryHookCommandParseResult<WritebackCommand> {
  if (!isRecord(value)) return invalidCommand();
  const base = parseCommandBase(value, WRITEBACK_KEYS);
  if (!base) return invalidCommand();
  if (base.client === "pi") {
    const identity = piCommandIdentity(value, base);
    const { anchorLeafId, leafEntryId, assistantEntryId, status, skipReason } = value;
    if (!identity || (anchorLeafId !== null && !piIdentifier(anchorLeafId))) return invalidCommand();
    if (status === "skipped") {
      if (!PI_SKIP_REASONS.some(reason => reason === skipReason)
        || Object.hasOwn(value, "leafEntryId") || Object.hasOwn(value, "assistantEntryId")) return invalidCommand();
      return { ok: true, command: { ...identity, anchorLeafId, status, skipReason: skipReason as PiSkipReason } };
    }
    if (Object.hasOwn(value, "skipReason")) return invalidCommand();
    if (status === "aborted") {
      if ((Object.hasOwn(value, "leafEntryId") && !piIdentifier(leafEntryId))
        || (Object.hasOwn(value, "assistantEntryId") && !piIdentifier(assistantEntryId))) return invalidCommand();
      return { ok: true, command: { ...identity, anchorLeafId, status,
        ...(typeof leafEntryId === "string" ? { leafEntryId } : {}),
        ...(typeof assistantEntryId === "string" ? { assistantEntryId } : {}) } };
    }
    if (status !== "completed" || !identity.transcriptPath || !piIdentifier(leafEntryId)
      || !piIdentifier(assistantEntryId)) return invalidCommand();
    return { ok: true, command: { ...identity, transcriptPath: identity.transcriptPath, anchorLeafId, leafEntryId, assistantEntryId, status } };
  }
  if (base.client === "antigravity") {
    const identity = antigravityCommandIdentity(value, base);
    if (!identity || (value.status !== "completed" && value.status !== "aborted")) return invalidCommand();
    return { ok: true, command: { ...base, client: "antigravity", ...identity, status: value.status } };
  }
  if (base.client === "qoder") {
    const identity = qoderCommandIdentity(value, base);
    if (!identity || (value.status !== "completed" && value.status !== "aborted")) return invalidCommand();
    return { ok: true, command: { ...base, client: "qoder", ...identity, status: value.status } };
  }
  if (base.client === "cursor") {
    const databasePath = requiredContentField(value, "databasePath");
    if (!databasePath || !isAbsolute(databasePath) || databasePath.includes("\0")) return invalidCommand();
    const turnId = requiredStringField(value, "turnId");
    const transcriptPath = optionalContentField(value, "transcriptPath");
    if (!turnId || !validCursorIdentity(base.sessionId, turnId) || !validExclusiveWorkspace(base) || !transcriptPath.ok) return invalidCommand();
    const cursorBase = { ...base, client: "cursor" as const, turnId, databasePath,
      ...(transcriptPath.value ? { transcriptPath: transcriptPath.value } : {}) };
    if (value.phase === "response" && typeof value.responseDigest === "string"
      && /^[a-f0-9]{64}$/.test(value.responseDigest) && !Object.hasOwn(value, "status")) {
      return { ok: true, command: { ...cursorBase, phase: "response", responseDigest: value.responseDigest } };
    }
    if (value.phase === "stop" && (value.status === "completed" || value.status === "aborted" || value.status === "error")
      && !Object.hasOwn(value, "responseDigest")) {
      return { ok: true, command: { ...cursorBase, phase: "stop", status: value.status } };
    }
    return invalidCommand();
  }
  if (base.client === "dsh") {
    const turn = positiveSafeIntegerField(value, "turn");
    const startSeq = nonNegativeSafeIntegerField(value, "startSeq");
    const endSeq = nonNegativeSafeIntegerField(value, "endSeq");
    if (
      !turn
      || startSeq === undefined
      || endSeq === undefined
      || endSeq < startSeq
      || !base.cwd
      || !isRecord(value.sessionHeader)
      || !Array.isArray(value.events)
    ) return invalidCommand();
    return {
      ok: true,
      command: {
        ...base,
        client: "dsh",
        turn,
        startSeq,
        endSeq,
        cwd: base.cwd,
        sessionHeader: value.sessionHeader,
        events: value.events,
      },
    };
  }
  if (base.client === "opencode") {
    const userMessageId = requiredStringField(value, "userMessageId");
    const assistantMessageId = requiredStringField(value, "assistantMessageId");
    if (!userMessageId || !assistantMessageId || !Array.isArray(value.messages)) {
      return invalidCommand();
    }
    return {
      ok: true,
      command: {
        ...base,
        client: "opencode",
        userMessageId,
        assistantMessageId,
        messages: value.messages,
      },
    };
  }
  if (base.client === "codebuddy" || base.client === "workbuddy") {
    const turnId = requiredStringField(value, "turnId");
    const transcriptPath = requiredStringField(value, "transcriptPath");
    if (!turnId || !transcriptPath || !parseSyntheticTurnId("boundary", base.sessionId, turnId)) return invalidCommand();
    return { ok: true, command: { ...base, client: base.client, turnId, transcriptPath } };
  }
  if (base.client === "trae") {
    const turnId = requiredStringField(value, "turnId");
    const prompt = requiredContentField(value, "prompt");
    const lastAssistantMessage = requiredContentField(value, "lastAssistantMessage");
    if (!turnId || !prompt || !lastAssistantMessage || !parseSyntheticTurnId("createdAt", base.sessionId, turnId, prompt)) {
      return invalidCommand();
    }
    const assistantObservedAt = typeof value.assistantObservedAt === "number"
      ? parseNativeMessageTimestamp(value.assistantObservedAt) : undefined;
    if (value.assistantObservedAt !== undefined && assistantObservedAt === undefined) {
      return invalidCommand();
    }
    return { ok: true, command: {
      ...base, client: "trae", turnId, prompt, lastAssistantMessage,
      ...(assistantObservedAt === undefined ? {} : { assistantObservedAt }),
    } };
  }
  const lastAssistantMessage = requiredStringField(value, "lastAssistantMessage");
  if (!lastAssistantMessage) return invalidCommand();
  if (base.client === "codex") {
    const turnId = optionalStringField(value, "turnId");
    const transcriptPath = optionalStringField(value, "transcriptPath");
    if (!turnId.ok || !transcriptPath.ok) return invalidCommand();
    return {
      ok: true,
      command: {
        ...base,
        client: "codex",
        lastAssistantMessage,
        ...(turnId.value ? { turnId: turnId.value } : {}),
        ...(transcriptPath.value ? { transcriptPath: transcriptPath.value } : {}),
      },
    };
  }
  const promptId = requiredStringField(value, "promptId");
  const transcriptPath = requiredStringField(value, "transcriptPath");
  if (!promptId || !transcriptPath) return invalidCommand();
  return {
    ok: true,
    command: {
      ...base,
      client: "claude-code",
      promptId,
      lastAssistantMessage,
      transcriptPath,
    },
  };
}

export function parseSkillReminderCommand(
  value: unknown,
): MemoryHookCommandParseResult<SkillReminderCommand> {
  if (!isRecord(value)) return invalidCommand();
  const base = parseCommandBase(value, SKILL_REMINDER_KEYS);
  if (!base) return invalidCommand();
  const content = requiredContentField(value, "content");
  const triggers = skillReminderTriggers(value.triggers);
  if (!content || !triggers) return invalidCommand();
  if (base.client === "pi") {
    const identity = piCommandIdentity(value, base);
    if (!identity || content.includes("\0")) return invalidCommand();
    return { ok: true, command: { ...identity, content, triggers } };
  }
  if (base.client === "antigravity") {
    const identity = antigravityCommandIdentity(value, base);
    if (!identity) return invalidCommand();
    return { ok: true, command: { ...base, client: "antigravity", ...identity, content, triggers } };
  }
  if (base.client === "qoder") {
    const identity = qoderCommandIdentity(value, base);
    if (!identity) return invalidCommand();
    return { ok: true, command: { ...base, client: "qoder", ...identity, content, triggers } };
  }
  if (base.client === "cursor") {
    const turnId = requiredStringField(value, "turnId");
    if (!turnId || !validCursorIdentity(base.sessionId, turnId) || !validExclusiveWorkspace(base)) return invalidCommand();
    return { ok: true, command: { ...base, client: "cursor", turnId, content, triggers } };
  }
  if (base.client === "dsh") {
    const turn = positiveSafeIntegerField(value, "turn");
    if (!turn || !base.cwd) return invalidCommand();
    return {
      ok: true,
      command: {
        ...base,
        client: "dsh",
        turn,
        cwd: base.cwd,
        content,
        triggers,
      },
    };
  }
  if (base.client === "opencode") {
    const userMessageId = requiredStringField(value, "userMessageId");
    if (!userMessageId) return invalidCommand();
    return {
      ok: true,
      command: {
        ...base,
        client: "opencode",
        userMessageId,
        content,
        triggers,
      },
    };
  }
  if (base.client === "codebuddy" || base.client === "workbuddy") {
    const turnId = requiredStringField(value, "turnId");
    const transcriptPath = requiredStringField(value, "transcriptPath");
    if (!turnId || !transcriptPath || !parseSyntheticTurnId("boundary", base.sessionId, turnId)) return invalidCommand();
    return { ok: true, command: { ...base, client: base.client, turnId, transcriptPath, content, triggers } };
  }
  if (base.client === "trae") {
    const turnId = requiredStringField(value, "turnId");
    if (!turnId || !parseSyntheticTurnId("createdAt", base.sessionId, turnId)) return invalidCommand();
    return { ok: true, command: { ...base, client: "trae", turnId, content, triggers } };
  }
  const transcriptPath = requiredStringField(value, "transcriptPath");
  if (!transcriptPath) return invalidCommand();
  if (base.client === "codex") {
    const turnId = requiredStringField(value, "turnId");
    if (!turnId) return invalidCommand();
    return {
      ok: true,
      command: {
        ...base,
        client: "codex",
        turnId,
        transcriptPath,
        content,
        triggers,
      },
    };
  }
  if (base.client !== "claude-code") return invalidCommand();
  const promptId = requiredStringField(value, "promptId");
  if (!promptId) return invalidCommand();
  return {
    ok: true,
    command: {
      ...base,
      client: "claude-code",
      promptId,
      transcriptPath,
      content,
      triggers,
    },
  };
}

function parseCommandBase(
  value: Record<string, unknown>,
  allowedKeys: Readonly<Partial<Record<MemoryHookClient, ReadonlySet<string>>>>,
): MemoryHookCommandBase<MemoryHookClient> | undefined {
  if (value.version !== MEMORY_HOOK_COMMAND_VERSION) return undefined;
  const client = value.client;
  if (!isWireClientId(client)) return undefined;
  const clientKeys = allowedKeys[client];
  if (!clientKeys || Object.keys(value).some((key) => !clientKeys.has(key))) return undefined;
  const sessionId = requiredStringField(value, "sessionId");
  if (!sessionId) return undefined;
  // Filesystem paths retain meaningful whitespace supplied by native Hooks.
  const cwd = client === "cursor" || client === "qoder" || client === "antigravity" || client === "pi"
    ? optionalContentField(value, "cwd") : optionalStringField(value, "cwd");
  const workspaceKind = optionalStringField(value, "workspaceKind");
  if (!cwd.ok || !workspaceKind.ok) return undefined;
  return {
    version: MEMORY_HOOK_COMMAND_VERSION,
    client,
    sessionId,
    ...(cwd.value ? { cwd: cwd.value } : {}),
    ...(workspaceKind.value ? { workspaceKind: workspaceKind.value } : {}),
  };
}

function piSessionId(value: unknown): value is string {
  // Matches upstream Pi SessionManager assertValidSessionId (alphanumeric ends, no path separators or colons).
  return typeof value === "string" && value.length <= 256
    && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(value);
}

function piIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,256}$/.test(value) && value !== "." && !value.includes("..");
}

function validPiPath(path: string): boolean {
  return isAbsolute(path) && !path.includes("\0") && !path.split(/[\\/]/).includes("..");
}

function piCommandIdentity(
  value: Record<string, unknown>, base: MemoryHookCommandBase<MemoryHookClient>, prompt?: string,
): PiHookIdentity | undefined {
  const turnId = requiredContentField(value, "turnId");
  const transcript = optionalContentField(value, "transcriptPath");
  if (!turnId || !parsePiTurnId(turnId, prompt) || !piSessionId(value.sessionId)
    || !base.cwd || !validPiPath(base.cwd) || !transcript.ok
    || (transcript.value && (!validPiPath(transcript.value) || !transcript.value.endsWith(".jsonl")))) return undefined;
  return { ...base, client: "pi", cwd: base.cwd, turnId, ...(transcript.value ? { transcriptPath: transcript.value } : {}) };
}

function antigravityCommandIdentity(
  value: Record<string, unknown>, base: MemoryHookCommandBase<MemoryHookClient>, prompt?: string,
) {
  const turnId = requiredContentField(value, "turnId");
  const transcriptPath = requiredContentField(value, "transcriptPath");
  if (!turnId || !parseAntigravityTurnId(turnId, prompt)
    || !/^[A-Za-z0-9._:-]{1,256}$/.test(base.sessionId) || base.sessionId.includes("..")
    || !validExclusiveWorkspace(base) || base.cwd?.split(/[\\/]/).includes("..")
    || !transcriptPath || !isAbsolute(transcriptPath) || transcriptPath.includes("\0")
    || transcriptPath.split(/[\\/]/).includes("..")
    || !isAntigravityTranscriptPath(transcriptPath)) return undefined;
  const cid = antigravityNativeTranscriptSessionId(transcriptPath);
  if (cid !== undefined && cid !== base.sessionId) return undefined;
  return { turnId, transcriptPath };
}

function qoderCommandIdentity(value: Record<string, unknown>, base: MemoryHookCommandBase<MemoryHookClient>) {
  const turnId = requiredStringField(value, "turnId");
  const transcriptPath = requiredContentField(value, "transcriptPath");
  const cwd = base.cwd;
  const identity = /^[A-Za-z0-9._:-]{1,256}$/;
  if (!turnId || !identity.test(turnId) || !identity.test(base.sessionId)
    || (base.workspaceKind !== undefined && base.workspaceKind !== "projectless")
    || !cwd || !isAbsolute(cwd) || cwd.includes("\0")
    || !transcriptPath || !isAbsolute(transcriptPath) || transcriptPath.includes("\0")) return undefined;
  return { turnId, transcriptPath, cwd };
}

function positiveSafeIntegerField(
  value: Record<string, unknown>,
  key: string,
): number | undefined {
  const field = value[key];
  return typeof field === "number" && Number.isSafeInteger(field) && field > 0
    ? field
    : undefined;
}

function nonNegativeSafeIntegerField(
  value: Record<string, unknown>,
  key: string,
): number | undefined {
  const field = value[key];
  return typeof field === "number" && Number.isSafeInteger(field) && field >= 0
    ? field
    : undefined;
}

function requiredStringField(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const field = value[key];
  return typeof field === "string" && field.trim() ? field.trim() : undefined;
}

function requiredContentField(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const field = value[key];
  return typeof field === "string" && field.trim() ? field : undefined;
}

function skillReminderTriggers(value: unknown): SkillReminderTrigger[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const triggers: SkillReminderTrigger[] = [];
  for (const trigger of value) {
    if (trigger !== "cadence" && trigger !== "post_compaction" && trigger !== "search_guidance") return undefined;
    if (!triggers.includes(trigger)) triggers.push(trigger);
  }
  return triggers;
}

function optionalStringField(
  value: Record<string, unknown>,
  key: string,
): { ok: true; value?: string } | { ok: false } {
  if (!Object.prototype.hasOwnProperty.call(value, key)) return { ok: true };
  const field = requiredStringField(value, key);
  return field ? { ok: true, value: field } : { ok: false };
}

function optionalContentField(
  value: Record<string, unknown>,
  key: string,
): { ok: true; value?: string } | { ok: false } {
  if (!Object.prototype.hasOwnProperty.call(value, key)) return { ok: true };
  const field = requiredContentField(value, key);
  return field ? { ok: true, value: field } : { ok: false };
}

function validCursorIdentity(sessionId: string, turnId: string | undefined): boolean {
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  return uuid.test(sessionId) && typeof turnId === "string" && uuid.test(turnId);
}

function validExclusiveWorkspace(base: Readonly<{ cwd?: string; workspaceKind?: string }>): boolean {
  if (base.workspaceKind !== undefined && base.workspaceKind !== "projectless") return false;
  if (!base.cwd) return base.workspaceKind === "projectless";
  return base.workspaceKind === undefined && isAbsolute(base.cwd) && !base.cwd.includes("\0");
}

function invalidCommand<Command>(): MemoryHookCommandParseResult<Command> {
  return { ok: false, error: INVALID_MEMORY_HOOK_COMMAND };
}
