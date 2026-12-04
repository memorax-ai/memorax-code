import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { nonBlankPath } from "../../../memorax-code-adapter-common/src/runtime-record.mjs";
import { parse } from "smol-toml";
import { CLIENT_DESCRIPTORS, type ClientDescriptor } from "../../../memorax-code-adapter-common/src/clients/client-descriptors.mjs";
import { createConfigFileIfMissingWithLock } from "../../../memorax-code-adapter-common/src/memorax-code-config-file.mjs";
import { renderDefaultConfigSections } from "../../../memorax-code-adapter-common/src/memorax-code-config-defaults.mjs";
import {
  MEMORAX_DEFAULT_BASE_URL,
  type MemoraxMemoryOutputLanguage,
} from "../../../memorax-code-adapter-common/src/memorax-defaults.mjs";

export type MemoraxCodeConfig = Readonly<{
  coding_sessions?: Readonly<{
    enabled?: boolean;
  }>;
  clients?: Readonly<Partial<Record<ClientDescriptor["id"], boolean>>>;
  memorax?: Readonly<{
    endpoint?: string;
    api_key?: string;
    user_id?: string;
    timeout_ms?: number;
  }>;
  jev?: Readonly<{
    enabled?: boolean;
    api_key?: string;
  }>;
  memory?: Readonly<{
    retrieval?: Readonly<{
      top_k?: number;
      k_dense?: number;
      k_sparse?: number;
      min_score?: number;
      max_context_chars?: number;
      max_item_chars?: number;
      render_by_memory_type?: boolean;
      memory_type_order?: readonly string[];
    }>;
    writeback?: Readonly<{
      enabled?: boolean;
      buffer_enabled?: boolean;
      buffer_max_turns?: number;
      buffer_max_age_ms?: number;
      buffer_max_chars?: number;
      max_message_chars?: number;
      chunk_enabled?: boolean;
      chunk_max_chars?: number;
      chunk_overlap_ratio?: number;
    }>;
    add?: Readonly<{
      content_type?: "dialogue" | "code" | "auto" | "work";
      mode?: "default" | "raw" | "pre_summarized";
      output_language?: MemoraxMemoryOutputLanguage;
    }>;
    cli?: Readonly<{
      add_enabled?: boolean;
      max_memory_chars?: number;
    }>;
    skill_reminder?: Readonly<{
      interval_turns?: number;
    }>;
    repo_update?: Readonly<{
      policy?:
        | "every-commit"
        | "commit-count"
        | "daily"
        | "pull-request"
        | "pull-request-or-daily"
        | "adaptive";
      commit_threshold?: number;
      cooldown_hours?: number;
    }>;
  }>;
  trace?: Readonly<Partial<Record<ClientDescriptor["traceClientId"], Readonly<{
    enabled?: boolean;
    capture_content?: boolean;
    retention_days?: number;
    max_event_chars?: number;
    max_file_bytes?: number;
  }>>>>;
}>;

export function codingSessionsEnabled(
  env: Record<string, string | undefined> = process.env,
  fileConfig?: MemoraxCodeConfig,
): boolean {
  const configured = env.MEMORAX_CODE_CODING_SESSIONS_ENABLED
    ?? fileConfig?.coding_sessions?.enabled;
  if (typeof configured === "boolean") return configured;
  return ["1", "true", "yes", "y", "on"].includes(
    String(configured ?? "").trim().toLowerCase(),
  );
}

export function defaultMemoraxCodeHome(env: Record<string, string | undefined> = process.env): string {
  return nonBlankPath(env.MEMORAX_CODE_HOME) ?? join(homedir(), ".memorax-code");
}

export function memoraxCodeConfigPath(memoraxCodeHome = defaultMemoraxCodeHome(process.env)): string {
  return join(memoraxCodeHome, "config.toml");
}

export function renderDefaultMemoraxCodeConfig(): string {
  return [
    "# MemoraX Code local config.",
    "# This file is read from $MEMORAX_CODE_HOME/config.toml.",
    "# Environment variables still override values written here.",
    "# See docs/configuration.md for advanced tuning fields and effective defaults.",
    "",
    "[coding_sessions]",
    "enabled = true # Attach locally redacted completed coding Turns to automatic QA Add requests.",
    "",
    "# Client integrations managed by `memorax-code start|status|stop|uninstall`.",
    "[clients]",
    "codex = true",
    "claude = true",
    "dsh = true",
    "opencode = true",
    "",
    "# MemoraX remote-memory connection. Credentials may also come from the environment.",
    "[memorax]",
    `# endpoint = "${MEMORAX_DEFAULT_BASE_URL}" # MemoraX service URL.`,
    '# api_key = "" # MemoraX API key used by the local Backend.',
    '# user_id = "" # MemoraX base user ID; requests derive a workspace-scoped namespace.',
    "",
    renderDefaultConfigSections(),
  ].join("\n");
}

export async function seedMissingMemoraxCodeConfig(
  memoraxCodeHome = defaultMemoraxCodeHome(process.env),
): Promise<boolean> {
  const path = memoraxCodeConfigPath(memoraxCodeHome);
  return createConfigFileIfMissingWithLock(path, renderDefaultMemoraxCodeConfig());
}

export function loadMemoraxCodeConfig(
  memoraxCodeHome = defaultMemoraxCodeHome(process.env),
  options: { warn?: (message: string) => void } = {},
): MemoraxCodeConfig {
  const path = memoraxCodeConfigPath(memoraxCodeHome);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return {};
    (options.warn ?? console.warn)(`failed to read MemoraX Code config ${path}: ${errorMessage(error)}`);
    return {};
  }

  try {
    return normalizeMemoraxCodeConfig(parse(text));
  } catch {
    // Parser errors may include source lines containing credentials.
    (options.warn ?? console.warn)(`failed to parse MemoraX Code config ${path}`);
    return {};
  }
}

export function loadLifecycleMemoraxCodeConfig(
  memoraxCodeHome = defaultMemoraxCodeHome(process.env),
): MemoraxCodeConfig {
  const path = memoraxCodeConfigPath(memoraxCodeHome);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return {};
    throw new Error(`failed to read MemoraX Code lifecycle config ${path}: ${errorMessage(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch {
    throw new Error(`failed to parse MemoraX Code lifecycle config ${path}`);
  }
  validateRawLifecycleConfig(parsed, path);
  return normalizeMemoraxCodeConfig(parsed);
}

function normalizeMemoraxCodeConfig(value: unknown): MemoraxCodeConfig {
  const root = recordValue(value);
  const codingSessions = recordValue(root?.coding_sessions);
  const clients = recordValue(root?.clients);
  const memorax = recordValue(root?.memorax);
  const jev = recordValue(root?.jev);
  const memory = recordValue(root?.memory);
  const trace = recordValue(root?.trace);
  const retrieval = recordValue(memory?.retrieval);
  const writeback = recordValue(memory?.writeback);
  const add = recordValue(memory?.add);
  const cli = recordValue(memory?.cli);
  const skillReminder = recordValue(memory?.skill_reminder);
  const repoUpdate = recordValue(memory?.repo_update);
  const traceSections = CLIENT_DESCRIPTORS.map(({ id, traceClientId }) => {
    // Older WorkBuddy installations stored their trace preferences under codebuddy.
    const section = recordValue(trace?.[id]) ?? (id === "workbuddy" ? recordValue(trace?.codebuddy) : undefined);
    return [traceClientId, prune({
      enabled: booleanField(section, "enabled"),
      capture_content: booleanField(section, "capture_content"),
      retention_days: numberField(section, "retention_days"),
      max_event_chars: numberField(section, "max_event_chars"),
      max_file_bytes: numberField(section, "max_file_bytes"),
    })];
  });

  return (prune({
    coding_sessions: prune({
      enabled: booleanField(codingSessions, "enabled"),
    }),
    clients: prune(Object.fromEntries(CLIENT_DESCRIPTORS.map(({ id }) => [id, booleanField(clients, id)]))),
    memorax: prune({
      endpoint: stringField(memorax, "endpoint"),
      api_key: stringField(memorax, "api_key"),
      user_id: stringField(memorax, "user_id"),
      timeout_ms: numberField(memorax, "timeout_ms"),
    }),
    jev: prune({
      enabled: booleanField(jev, "enabled"),
      api_key: stringField(jev, "api_key"),
    }),
    memory: prune({
      retrieval: prune({
        top_k: numberField(retrieval, "top_k"),
        k_dense: numberField(retrieval, "k_dense"),
        k_sparse: numberField(retrieval, "k_sparse"),
        min_score: numberField(retrieval, "min_score"),
        max_context_chars: numberField(retrieval, "max_context_chars"),
        max_item_chars: numberField(retrieval, "max_item_chars"),
        render_by_memory_type: booleanField(retrieval, "render_by_memory_type"),
        memory_type_order: stringArrayField(retrieval, "memory_type_order"),
      }),
      writeback: prune({
        enabled: booleanField(writeback, "enabled"),
        buffer_enabled: booleanField(writeback, "buffer_enabled"),
        buffer_max_turns: numberField(writeback, "buffer_max_turns"),
        buffer_max_age_ms: numberField(writeback, "buffer_max_age_ms"),
        buffer_max_chars: numberField(writeback, "buffer_max_chars"),
        max_message_chars: numberField(writeback, "max_message_chars"),
        chunk_enabled: booleanField(writeback, "chunk_enabled"),
        chunk_max_chars: numberField(writeback, "chunk_max_chars"),
        chunk_overlap_ratio: numberField(writeback, "chunk_overlap_ratio"),
      }),
      add: prune({
        content_type: stringField(add, "content_type"),
        mode: stringField(add, "mode"),
        output_language: stringField(add, "output_language"),
      }),
      cli: prune({
        add_enabled: booleanField(cli, "add_enabled"),
        max_memory_chars: numberField(cli, "max_memory_chars"),
      }),
      skill_reminder: prune({
        interval_turns: numberField(skillReminder, "interval_turns"),
      }),
      repo_update: prune({
        policy: repoMemoryUpdatePolicyField(repoUpdate, "policy"),
        commit_threshold: numberField(repoUpdate, "commit_threshold"),
        cooldown_hours: numberField(repoUpdate, "cooldown_hours"),
      }),
    }),
    trace: prune(Object.fromEntries(traceSections)),
  }) ?? {}) as MemoraxCodeConfig;
}

function validateRawLifecycleConfig(value: unknown, path: string): void {
  const root = tableValue(value);
  if (!root) throw invalidLifecycleConfig(path, "config root must be a table");

  const rawClients = root.clients;
  if (rawClients !== undefined) {
    const clients = tableValue(rawClients);
    if (!clients) throw invalidLifecycleConfig(path, "clients must be a table");
    for (const { id: field } of CLIENT_DESCRIPTORS) {
      if (clients[field] !== undefined && typeof clients[field] !== "boolean") {
        throw invalidLifecycleConfig(path, `clients.${field} must be a boolean`);
      }
    }
  }
}

function invalidLifecycleConfig(path: string, detail: string): Error {
  return new Error(`invalid MemoraX Code lifecycle config ${path}: ${detail}`);
}

function tableValue(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? value as Record<string, unknown>
    : undefined;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function repoMemoryUpdatePolicyField(
  record: Record<string, unknown> | undefined,
  key: string,
): NonNullable<NonNullable<MemoraxCodeConfig["memory"]>["repo_update"]>["policy"] | undefined {
  const value = stringField(record, key);
  return value === "every-commit"
    || value === "commit-count"
    || value === "daily"
    || value === "pull-request"
    || value === "pull-request-or-daily"
    || value === "adaptive"
    ? value
    : undefined;
}

function numberField(record: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanField(record: Record<string, unknown> | undefined, key: string): boolean | undefined {
  const value = record?.[key];
  return typeof value === "boolean" ? value : undefined;
}

function stringArrayField(record: Record<string, unknown> | undefined, key: string): string[] | undefined {
  const value = record?.[key];
  if (!Array.isArray(value)) return undefined;
  const items = value.map((item) => typeof item === "string" ? item.trim() : "").filter(Boolean);
  return items.length ? items : undefined;
}

function prune(values: Record<string, unknown>): Record<string, unknown> | undefined {
  const entries = Object.entries(values).filter(([, value]) => value !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
