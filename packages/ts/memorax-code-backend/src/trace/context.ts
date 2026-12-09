import { CLIENT_DESCRIPTORS, type ClientDescriptor } from "../../../memorax-code-adapter-common/src/clients/client-descriptors.mjs";
import {
  memoryProjectFromUnknown,
  resolveMemoryProject,
  type MemoryProjectIdentity,
} from "./project.js";

export type TraceContextOrigin =
  | "codex-hook-body"
  | "claude-hook-body"
  | "dsh-cordis-turn-start"
  | "dsh-cordis-reminder"
  | "dsh-session-event-log"
  | "opencode-hook-body"
  | "codebuddy-hook-body"
  | "workbuddy-hook-body"
  | "trae-hook-body"
  | "cursor-hook-body"
  | "qoder-hook-body"
  | "antigravity-hook-body"
  | "pi-hook-body"
  | "current-turn-file"
  | "manual";
export type TraceClient = ClientDescriptor["traceClientId"];

export type TraceRelatedTurn = Readonly<{
  turnId?: string;
  requestId?: string;
  nativeRequestId?: string;
  contextOrigin: TraceContextOrigin;
  capturedAt: string;
}>;

export type TraceContext = Readonly<{
  schemaVersion: "1";
  client: TraceClient;
  sessionId: string;
  turnId?: string;
  threadId?: string;
  nativeRequestId?: string;
  requestId?: string;
  transcriptPath?: string;
  cwd?: string;
  memoryProject?: MemoryProjectIdentity;
  workspaceKind?: string;
  contextOrigin: TraceContextOrigin;
  capturedAt: string;
}>;

export function traceContextFromHookBody(
  body: unknown,
  capturedAt = new Date().toISOString(),
): TraceContext | undefined {
  return traceContextFromCodexHookBody(body, capturedAt);
}

function traceContextFromCodexHookBody(
  body: unknown,
  capturedAt = new Date().toISOString(),
): TraceContext | undefined {
  if (!isRecord(body)) return undefined;
  const sessionId = stringField(body, "session_id") ?? stringField(body, "sessionId");
  if (!sessionId) return undefined;
  const cwd = stringField(body, "cwd");
  return pruneTraceContext({
    schemaVersion: "1",
    client: "codex",
    sessionId,
    turnId: stringField(body, "turn_id") ?? stringField(body, "turnId"),
    threadId: stringField(body, "thread_id") ?? stringField(body, "threadId"),
    nativeRequestId: stringField(body, "native_request_id") ?? stringField(body, "nativeRequestId"),
    requestId: stringField(body, "request_id") ?? stringField(body, "requestId"),
    transcriptPath: stringField(body, "transcript_path") ?? stringField(body, "transcriptPath"),
    cwd,
    memoryProject: resolveMemoryProject(cwd),
    workspaceKind: stringField(body, "workspace_kind") ?? stringField(body, "workspaceKind"),
    contextOrigin: "codex-hook-body",
    capturedAt,
  });
}

export function traceContextFromClaudeHookBody(
  body: unknown,
  capturedAt = new Date().toISOString(),
): TraceContext | undefined {
  if (!isRecord(body)) return undefined;
  const sessionId = stringField(body, "session_id") ?? stringField(body, "sessionId");
  if (!sessionId) return undefined;
  const cwd = stringField(body, "cwd");
  return pruneTraceContext({
    schemaVersion: "1",
    client: "claude",
    sessionId,
    turnId: stringField(body, "prompt_id") ?? stringField(body, "promptId"),
    transcriptPath: stringField(body, "transcript_path") ?? stringField(body, "transcriptPath"),
    cwd,
    memoryProject: resolveMemoryProject(cwd),
    workspaceKind: stringField(body, "workspace_kind") ?? stringField(body, "workspaceKind"),
    contextOrigin: "claude-hook-body",
    capturedAt,
  });
}

export function traceContextFromOpenCodeHookBody(
  body: unknown,
  capturedAt = new Date().toISOString(),
): TraceContext | undefined {
  if (!isRecord(body)) return undefined;
  const sessionId = stringField(body, "sessionId");
  const turnId = stringField(body, "userMessageId");
  if (!sessionId || !turnId) return undefined;
  const cwd = stringField(body, "cwd");
  return pruneTraceContext({
    schemaVersion: "1",
    client: "opencode",
    sessionId,
    turnId,
    cwd,
    memoryProject: resolveMemoryProject(cwd),
    workspaceKind: stringField(body, "workspaceKind"),
    contextOrigin: "opencode-hook-body",
    capturedAt,
  });
}

export function traceContextFromCodeBuddyHookBody(
  body: unknown,
  capturedAt = new Date().toISOString(),
): TraceContext | undefined {
  if (!isRecord(body)) return undefined;
  const sessionId = stringField(body, "session_id") ?? stringField(body, "sessionId");
  if (!sessionId) return undefined;
  if (body.client !== undefined && body.client !== "codebuddy" && body.client !== "workbuddy") return undefined;
  const client = body.client ?? "codebuddy";
  const cwd = stringField(body, "cwd");
  return pruneTraceContext({
    schemaVersion: "1",
    client,
    sessionId,
    turnId: stringField(body, "turn_id") ?? stringField(body, "turnId"),
    transcriptPath: stringField(body, "transcript_path") ?? stringField(body, "transcriptPath"),
    cwd,
    memoryProject: resolveMemoryProject(cwd),
    workspaceKind: stringField(body, "workspace_kind") ?? stringField(body, "workspaceKind"),
    contextOrigin: `${client}-hook-body`,
    capturedAt,
  });
}

export function traceContextFromTraeHookBody(
  body: unknown,
  capturedAt = new Date().toISOString(),
): TraceContext | undefined {
  if (!isRecord(body)) return undefined;
  const sessionId = stringField(body, "session_id") ?? stringField(body, "sessionId");
  const turnId = stringField(body, "turn_id") ?? stringField(body, "turnId");
  if (!sessionId || !turnId) return undefined;
  const cwd = stringField(body, "cwd");
  return pruneTraceContext({
    schemaVersion: "1",
    client: "trae",
    sessionId,
    turnId,
    cwd,
    memoryProject: resolveMemoryProject(cwd),
    workspaceKind: stringField(body, "workspace_kind") ?? stringField(body, "workspaceKind"),
    contextOrigin: "trae-hook-body",
    capturedAt,
  });
}

export function traceContextFromQoderHookBody(
  body: unknown,
  capturedAt = new Date().toISOString(),
): TraceContext | undefined {
  return traceContextFromTranscriptHook("qoder", body, capturedAt);
}

export function traceContextFromAntigravityHookBody(
  body: unknown,
  capturedAt = new Date().toISOString(),
): TraceContext | undefined {
  return traceContextFromTranscriptHook("antigravity", body, capturedAt);
}

export function traceContextFromPiHookBody(
  body: unknown,
  capturedAt = new Date().toISOString(),
): TraceContext | undefined {
  return traceContextFromTranscriptHook("pi", body, capturedAt);
}

function traceContextFromTranscriptHook(
  client: "qoder" | "antigravity" | "pi", body: unknown, capturedAt: string,
): TraceContext | undefined {
  if (!isRecord(body) || body.client !== client) return undefined;
  const sessionId = stringField(body, "sessionId");
  const turnId = stringField(body, "turnId");
  if (!sessionId || !turnId) return undefined;
  const cwd = pathField(body, "cwd");
  return pruneTraceContext({
    schemaVersion: "1", client, sessionId, turnId,
    transcriptPath: pathField(body, "transcriptPath"),
    cwd, memoryProject: resolveMemoryProject(cwd),
    workspaceKind: stringField(body, "workspaceKind"),
    contextOrigin: `${client}-hook-body`, capturedAt,
  });
}

export function traceContextFromDshTurnStart(
  body: unknown,
  capturedAt = new Date().toISOString(),
): TraceContext | undefined {
  return traceContextFromDshBody(body, "dsh-cordis-turn-start", capturedAt);
}

export function traceContextFromCursorHookBody(
  body: unknown,
  capturedAt = new Date().toISOString(),
): TraceContext | undefined {
  if (!isRecord(body) || (body.client !== undefined && body.client !== "cursor")) return undefined;
  const sessionId = stringField(body, "sessionId") ?? stringField(body, "conversation_id");
  const turnId = stringField(body, "turnId") ?? stringField(body, "generation_id");
  if (!sessionId || !turnId) return undefined;
  const cwd = pathField(body, "cwd");
  return pruneTraceContext({
    schemaVersion: "1", client: "cursor", sessionId, turnId,
    transcriptPath: pathField(body, "transcriptPath") ?? pathField(body, "transcript_path"),
    cwd, memoryProject: resolveMemoryProject(cwd),
    workspaceKind: stringField(body, "workspaceKind"),
    contextOrigin: "cursor-hook-body", capturedAt,
  });
}

export function traceContextFromDshSkillReminder(
  body: unknown,
  capturedAt = new Date().toISOString(),
): TraceContext | undefined {
  return traceContextFromDshBody(body, "dsh-cordis-reminder", capturedAt);
}

export function traceContextFromDshSessionEventLog(
  body: unknown,
  capturedAt = new Date().toISOString(),
): TraceContext | undefined {
  return traceContextFromDshBody(body, "dsh-session-event-log", capturedAt);
}

// DSH derives its trace context from the particular Cordis event.
export const TRACE_HOOK_BODY_PARSERS = {
  codex: traceContextFromCodexHookBody,
  claude: traceContextFromClaudeHookBody,
  opencode: traceContextFromOpenCodeHookBody,
  codebuddy: traceContextFromCodeBuddyHookBody,
  workbuddy: traceContextFromCodeBuddyHookBody,
  trae: traceContextFromTraeHookBody,
  cursor: traceContextFromCursorHookBody,
  qoder: traceContextFromQoderHookBody,
  antigravity: traceContextFromAntigravityHookBody,
  pi: traceContextFromPiHookBody,
} satisfies Record<Exclude<TraceClient, "dsh">, typeof traceContextFromCodexHookBody>;

export function traceContextFromCurrentTurnRecord(
  value: unknown,
): TraceContext | undefined {
  if (!isRecord(value)) return undefined;
  const trace = isRecord(value.trace) ? value.trace : value;
  const sessionId = stringField(trace, "session_id") ?? stringField(trace, "sessionId");
  if (!sessionId) return undefined;
  const capturedAt = stringField(trace, "captured_at") ?? stringField(trace, "capturedAt");
  if (!capturedAt || !Number.isFinite(Date.parse(capturedAt))) return undefined;
  const client = stringField(trace, "client");
  if (!isTraceClient(client)) return undefined;
  const readPathField = (client === "cursor" || client === "qoder" || client === "antigravity" || client === "pi") ? pathField : stringField;
  const cwd = readPathField(trace, "cwd");
  return pruneTraceContext({
    schemaVersion: "1",
    client,
    sessionId,
    turnId: stringField(trace, "turn_id") ?? stringField(trace, "turnId"),
    threadId: stringField(trace, "thread_id") ?? stringField(trace, "threadId"),
    nativeRequestId: stringField(trace, "native_request_id") ?? stringField(trace, "nativeRequestId"),
    requestId: stringField(trace, "request_id") ?? stringField(trace, "requestId"),
    transcriptPath: readPathField(trace, "transcript_path") ?? readPathField(trace, "transcriptPath"),
    cwd,
    memoryProject: memoryProjectFromUnknown(trace.memory_project)
      ?? memoryProjectFromUnknown(trace.memoryProject)
      ?? resolveMemoryProject(cwd),
    workspaceKind: stringField(trace, "workspace_kind") ?? stringField(trace, "workspaceKind"),
    contextOrigin: "current-turn-file",
    capturedAt,
  });
}

export function traceContextJson(context: TraceContext): Record<string, unknown> {
  return pruneRecord({
    client: context.client,
    session_id: context.sessionId,
    turn_id: context.turnId,
    thread_id: context.threadId,
    native_request_id: context.nativeRequestId,
    request_id: context.requestId,
    transcript_path: context.transcriptPath,
    cwd: context.cwd,
    memory_project: context.memoryProject ? {
      project_id: context.memoryProject.projectId,
      project_label: context.memoryProject.projectLabel,
    } : undefined,
    workspace_kind: context.workspaceKind,
    context_origin: context.contextOrigin,
    captured_at: context.capturedAt,
  });
}

function pruneTraceContext(value: TraceContext): TraceContext {
  return pruneRecord(value) as TraceContext;
}

function pruneRecord<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

export function isTraceClient(value: unknown): value is TraceClient {
  return CLIENT_DESCRIPTORS.some(({ traceClientId }) => traceClientId === value);
}

function traceContextFromDshBody(
  body: unknown,
  contextOrigin: Extract<
    TraceContextOrigin,
    "dsh-cordis-turn-start" | "dsh-cordis-reminder" | "dsh-session-event-log"
  >,
  capturedAt: string,
): TraceContext | undefined {
  if (!isRecord(body)) return undefined;
  const sessionId = stringField(body, "session_id") ?? stringField(body, "sessionId");
  const turn = body.turn;
  if (!sessionId || typeof turn !== "number" || !Number.isSafeInteger(turn) || turn <= 0) {
    return undefined;
  }
  const cwd = stringField(body, "cwd");
  if (!cwd) return undefined;
  return pruneTraceContext({
    schemaVersion: "1",
    client: "dsh",
    sessionId,
    turnId: String(turn),
    cwd,
    memoryProject: resolveMemoryProject(cwd),
    contextOrigin,
    capturedAt,
  });
}

function pathField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
