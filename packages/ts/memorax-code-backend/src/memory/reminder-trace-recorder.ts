import { traceClientForWireClient } from "../../../memorax-code-adapter-common/src/clients/client-descriptors.mjs";
import type { MemoryDiagnosticLogger } from "./observability.js";
import {
  parseSkillReminderCommand,
  type SkillReminderCommand,
} from "./hook-command.js";
import { TRACE_HOOK_BODY_PARSERS, traceContextFromDshSkillReminder } from "../trace/context.js";
import { recordTraceEvent } from "../trace/store.js";

const REMINDER_SOURCES = {
  codex: "codex-hook",
  "claude-code": "claude-hook",
  dsh: "dsh-cordis",
  opencode: "opencode-plugin",
  codebuddy: "codebuddy-hook",
  workbuddy: "workbuddy-hook",
  trae: "trae-hook",
  cursor: "cursor-hook",
  qoder: "qoder-hook",
  antigravity: "antigravity-hook",
  pi: "pi-extension",
} satisfies Record<SkillReminderCommand["client"], string>;

export type MemoryReminderTraceRecorderOptions = {
  diagnosticLogger?: MemoryDiagnosticLogger;
  env?: Record<string, string | undefined>;
  memoraxCodeHome?: string;
};

export type MemoryReminderTraceRecorder = {
  recordSkillReminder(body: unknown): Promise<{ ok: true }>;
};

export function createMemoryReminderTraceRecorder(
  options: MemoryReminderTraceRecorderOptions = {},
): MemoryReminderTraceRecorder {
  return {
    async recordSkillReminder(body) {
      // Success acknowledges a best-effort recording attempt, not delivery to the client.
      const parsed = parseSkillReminderCommand(body);
      if (!parsed.ok) {
        options.diagnosticLogger?.("memory_hook.skill_reminder_invalid", {
          error: parsed.error,
        });
        return { ok: true };
      }
      const request = parsed.command;
      const client = traceClientForWireClient(request.client);
      const traceContext = client === "dsh"
        ? traceContextFromDshSkillReminder(request)
        : TRACE_HOOK_BODY_PARSERS[client](request);
      await recordTraceBestEffort("memory_hook.skill_reminder_event", recordTraceEvent({
        memoraxCodeHome: options.memoraxCodeHome,
        env: options.env,
        traceContext,
        type: "skill_reminder",
        source: REMINDER_SOURCES[request.client],
        operation: "reminder",
        ok: true,
        request: {
          triggers: request.triggers,
        },
        response: {
          role: request.client === "pi" ? "system" : request.client === "dsh" ? "user" : "developer",
          content: request.content,
        },
      }), options.diagnosticLogger);
      options.diagnosticLogger?.("memory_hook.skill_reminder", {
        client: request.client,
        sessionId: request.sessionId,
        turnId: traceContext?.turnId,
        triggers: request.triggers,
        contentChars: request.content.length,
      });
      return { ok: true };
    },
  };
}

async function recordTraceBestEffort(
  label: string,
  promise: Promise<unknown>,
  diagnosticLogger?: MemoryDiagnosticLogger,
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    diagnosticLogger?.("memory_trace.write_failed", {
      label,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
