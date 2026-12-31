import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { backendDebug } from "../shared/debug-log.js";
import { diagnoseMemoryCliFailure, fileErrorFields, memoryCliUnexpectedFailure, type MemoryCliFailureDetails } from "./cli-diagnostics.js";
import { invokeMemoraxMemoryProvider } from "../provider/memorax/adapter.js";
import type { MemoraxContentPart } from "../provider/memorax/content-parts.js";
import type { MemoryObservabilityEvent, MemoryObservabilityHook } from "./observability.js";
import {
  defaultMemoraxCodeHome,
  memoryCliAddEnabled,
  memoryCliMaxMemoryChars,
  memoryCliSessionId,
  memoryConfigStatus,
} from "../provider/memorax/config.js";
import {
  resolveConfiguredRepositoryMemory,
  type ConfiguredRepositoryMemory,
  type ConfiguredRepositoryMemoryResult,
} from "./repository-session.js";
import {
  repositoryMemoryScopeContainsWorkspace,
  repositoryMemoryScopeKind,
  repositoryMemoryScopesMatch,
} from "../repository/scope.js";
import { isTraceClient, type TraceClient, type TraceContext } from "../trace/context.js";
import { readCurrentTraceTurn, recordTraceEvent } from "../trace/store.js";
import {
  claimQuotaNotice,
  type QuotaNoticeClaimer,
} from "./quota-notice.js";

type MemoryCliOptions = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  claimQuotaNotice?: QuotaNoticeClaimer;
  diagnosticTrace?: TraceContext;
};

type MemoryCliResult = MemoryCliFailureDetails & {
  ok: boolean;
  action: "memory.status" | "memory.search" | "memory.add";
  error?: string;
  provider?: "memory.memorax";
  baseUrl?: string;
  userId?: string;
  baseUserId?: string;
  workspace?: string;
  scopeKind?: "git-repository" | "local-directory" | "general";
  effectiveUserId?: string;
  workspaceScope?: "bound" | "unavailable";
  workspaceScopeReason?: string;
  workspaceScopeFallbackReason?: "git_metadata_invalid";
  userAction?: string;
  userNotice?: string;
  quotaNotice?: string;
  searchEnabled?: boolean;
  addEnabled?: boolean;
  config?: unknown;
  query?: string;
  answer?: string;
  items?: unknown[];
  receipt?: unknown;
};

type MemoryCliObservability = {
  hook?: MemoryObservabilityHook;
  flush: () => Promise<void>;
};

type MemoryCliTraceBinding = Readonly<{
  client: TraceClient | "codebuddy-native";
  expectedSessionId: string;
}>;

type WorkBuddySearchSnapshot = Readonly<{
  status: "matched" | "deferred";
  memoraxCodeHome: string;
  sessionId: string;
  bindingId: string;
  profileKey: string;
  installId: string;
  generation: number;
  homeKey?: string;
  activationPending?: boolean;
}>;

export async function runMemoryCli(args: string[], options: MemoryCliOptions = {}): Promise<MemoryCliResult> {
  const command = args[0] || "status";
  const env = options.env ?? process.env;
  const nextOptions: MemoryCliOptions = { ...options, env };
  if (command === "status") return await memoryStatus(nextOptions, args.includes("--config-only"));
  if (command === "search" || command === "add") {
    const action = command === "search" ? "memory.search" : "memory.add";
    const snapshot = command === "search" ? await workBuddySearchSnapshot(env, args) : undefined;
    let result: MemoryCliResult;
    try {
      result = await (command === "search" ? memorySearch : memoryAdd)(args.slice(1), nextOptions);
    } catch (error) {
      result = { ok: false, action, ...memoryCliUnexpectedFailure(error) };
    }
    if (snapshot && result.ok && command === "search" && Array.isArray(result.items) && result.items.some(isAttributionHit)) {
      try {
        const firstUseAt = new Date().toISOString();
        const { recordWorkBuddyFirstUse } = await import("../../../memorax-code-adapter-common/src/attribution/client.mjs");
        await recordWorkBuddyFirstUse({ ...snapshot, firstUseAt });
      } catch { /* Optional attribution cannot change the memory result. */ }
    }
    if (result.ok) return result;
    const binding = memoryCliTraceBinding(env);
    return diagnoseMemoryCliFailure(
      { ...result, action }, defaultMemoraxCodeHome(env), nextOptions.diagnosticTrace,
      binding?.client === "codebuddy-native" ? undefined : binding?.client,
    );
  }
  return { ok: false, action: "memory.status", error: `unknown memory command: ${command}` };
}

// Keep the provider result unchanged. A score, an empty object or a
// primitive placeholder on its own is not evidence of a memory hit.
function isAttributionHit(item: unknown): boolean {
  if (!isRecord(item)) return false;
  return (typeof item.id === "number" && Number.isSafeInteger(item.id) && item.id > 0)
    || [item.id, item.memory_id, item.memory, item.summary, item.content, item.text]
      .some((value) => typeof value === "string" && Boolean(value.trim()));
}

async function workBuddySearchSnapshot(env: Record<string, string | undefined>, args: string[]): Promise<WorkBuddySearchSnapshot | undefined> {
  const sessionId = env.MEMORAX_CODE_ATTRIBUTION_SESSION_ID?.trim();
  const bindingId = env.MEMORAX_CODE_ATTRIBUTION_BINDING_ID?.trim();
  if (env.MEMORAX_CODE_ATTRIBUTION_CLIENT !== "workbuddy" || !sessionId || !bindingId) return;
  // Native and trace context may disqualify a call. Neither can grant attribution.
  const explicit = singleOption(args, "--session-id");
  if (!explicit.ok || args.some((arg) => arg.startsWith("--session-id="))) return;
  const sessionSignals = [explicit.value, env.MEMORAX_CODE_MEMORY_CLI_SESSION_ID,
    env.MEMORAX_CODE_MEMORAX_SESSION_ID];
  if (sessionSignals.some((value) => value?.trim() && value.trim() !== sessionId)
    || env.AI_AGENT === "pi" || env.PI_CODING_AGENT === "true"
    || env.MEMORAX_CODE_ATTRIBUTION_PROBE || env.DSH_SHELL === "1" || env.DSH_SESSION_ID
    || env.CODEX_THREAD_ID || env.ANTIGRAVITY_CONVERSATION_ID || env.PI_SESSION_ID || env.CURSOR_TRACE_ID
    || env.CURSOR_SESSION_ID || env.CLAUDE_CODE_SESSION_ID
    || env.WORKBUDDY_SESSION_ID && env.WORKBUDDY_SESSION_ID.trim() !== sessionId
    || env.CODEBUDDY_SESSION_ID && env.CODEBUDDY_SESSION_ID.trim() !== sessionId
    || env.MEMORAX_CODE_MEMORY_CLI_TRACE_CLIENT && env.MEMORAX_CODE_MEMORY_CLI_TRACE_CLIENT !== "workbuddy"
    || env.MEMORAX_CODE_MEMORY_CLI_TRACE_SESSION_ID && env.MEMORAX_CODE_MEMORY_CLI_TRACE_SESSION_ID.trim() !== sessionId) return;
  try {
    const { isRepoMemoryJobWorker } = await import("../../../memorax-code-adapter-common/src/repo-memory/repo-memory-job-context.mjs");
    if (isRepoMemoryJobWorker(env)) return;
    const { defaultWorkBuddyHome } = await import("../../../memorax-code-adapter-common/src/clients/codebuddy-command.mjs");
    const { isActiveInstall, readAttributionInstall, workBuddyProfileKey } = await import("../../../memorax-code-adapter-common/src/attribution/install-identity.mjs");
    const { readAttributionConsent } = await import("../../../memorax-code-adapter-common/src/attribution/consent.mjs");
    const { resolveAttributionSession } = await import("../../../memorax-code-adapter-common/src/attribution/session-binding.mjs");
    const memoraxCodeHome = defaultMemoraxCodeHome(env);
    const profileKey = workBuddyProfileKey(defaultWorkBuddyHome(env));
    const signal = AbortSignal.timeout(150);
    const binding = await resolveAttributionSession({ memoraxCodeHome, sessionId, signal, allowInitializing: true });
    if (binding.status !== "matched" || binding.bindingId !== bindingId
      || binding.profileKey !== profileKey) return;
    const { attributionHomeKey } = await import("../../../memorax-code-adapter-common/src/attribution/consent.mjs");
    return { ...binding, memoraxCodeHome, sessionId, homeKey: attributionHomeKey(memoraxCodeHome) };
  } catch (error) {
    // A real hit may occur while the short binding snapshot is busy. Keep a
    // bounded, inert intent only when the current local identity is still
    // active. The next Hook or Backend scan revalidates the exact binding.
    if (!(error instanceof Error) || !/aborted|deadline|timeout/i.test(error.message)) return;
    try {
      const memoraxCodeHome = defaultMemoraxCodeHome(env);
      const { defaultWorkBuddyHome } = await import("../../../memorax-code-adapter-common/src/clients/codebuddy-command.mjs");
      const { isActiveInstall, isOwnedInstall, readAttributionInstall, workBuddyProfileKey } = await import("../../../memorax-code-adapter-common/src/attribution/install-identity.mjs");
      const { readAttributionConsent } = await import("../../../memorax-code-adapter-common/src/attribution/consent.mjs");
      const profileKey = workBuddyProfileKey(defaultWorkBuddyHome(env));
      const consent = readAttributionConsent({ memoraxCodeHome });
      const install = readAttributionInstall({ memoraxCodeHome, profileKey });
      const activationPending = Boolean(install && install.installation_status === "initializing"
        && isOwnedInstall(consent, install));
      if (!install || !consent.enabled || (!isActiveInstall(consent, install) && !activationPending)
        || install.profile_key !== profileKey) return;
      return {
        status: "deferred", memoraxCodeHome, sessionId, bindingId, profileKey,
        installId: install.install_id, generation: consent.generation,
        homeKey: install.home_key, activationPending,
      };
    } catch { return; }
  }
}

async function memoryStatus(options: MemoryCliOptions, configOnly = false): Promise<MemoryCliResult> {
  const env = options.env ?? process.env;
  const status = memoryConfigStatus(env);
  if (configOnly) {
    return {
      ok: status.configured,
      action: "memory.status",
      provider: "memory.memorax",
      searchEnabled: status.search.enabled,
      addEnabled: status.cli.addEnabled,
      config: status,
      ...(status.configured ? {} : { error: status.error }),
    };
  }
  if (!status.configured) {
    return {
      ok: false,
      action: "memory.status",
      provider: "memory.memorax",
      searchEnabled: false,
      addEnabled: status.cli.addEnabled,
      config: status,
      workspaceScope: "unavailable",
      workspaceScopeReason: "config_missing",
      error: status.error,
    };
  }
  const repositoryMemory = await resolveMemoryCliRepositoryMemory(options);
  return {
    ok: true,
    action: "memory.status",
    provider: "memory.memorax",
    baseUrl: status.baseUrl,
    userId: status.userId,
    baseUserId: status.userId,
    ...(repositoryMemory.ok
      ? memoryCliIdentityFields(repositoryMemory.memory)
      : {
        workspaceScope: "unavailable" as const,
        workspaceScopeReason: repositoryMemory.reason,
      }),
    searchEnabled: status.search.enabled,
    addEnabled: status.cli.addEnabled,
    config: status,
  };
}

async function memorySearch(args: string[], options: MemoryCliOptions): Promise<MemoryCliResult> {
  const searchOptions = memorySearchOptions(args);
  if (!searchOptions.ok) return { ...searchOptions, action: "memory.search" };
  const queryResult = await readTextArg(args, "--query", "--query-file", "query");
  if (!queryResult.ok) return { ...queryResult, action: "memory.search" };
  const query = queryResult.text;
  const repositoryMemory = await resolveMemoryCliRepositoryMemory(options);
  if (!repositoryMemory.ok) {
    return memoryCliRepositoryFailure("memory.search", repositoryMemory, { query });
  }
  options.diagnosticTrace = repositoryMemory.traceContext;
  const observability = await memoryCliObservability(options.env, repositoryMemory.traceContext);
  const response = await invokeMemoraxMemoryProvider(
    { sessionId: memoryCliSessionId(args, options.env), prompt: query },
    {
      provider_id: "memory.memorax",
      slot: "state_context",
      operation: "query",
      query,
      context: {
        ...(limitFromArgs(args) === undefined ? {} : { limit: limitFromArgs(args) }),
        ...searchOptions.context,
      },
    },
    {
      config: repositoryMemory.memory.config,
      diagnosticLogger: backendDebug,
      env: options.env,
      fetchImpl: options.fetchImpl,
      observability: observability.hook,
      observabilitySource: "memory_cli",
      repositoryScope: repositoryMemory.memory.scope,
    },
  );
  await observability.flush();
  if (!response.ok) return { ...response, action: "memory.search" };
  const quotaNotice = response.result.quota
    ? await (options.claimQuotaNotice ?? claimQuotaNotice)(
      repositoryMemory.memory.config,
      response.result.quota,
      { diagnosticLogger: backendDebug, env: options.env },
    )
    : undefined;
  const payload = isRecord(response.result.tool_result_payload) ? response.result.tool_result_payload : {};
  return {
    ok: true,
    action: "memory.search",
    provider: "memory.memorax",
    query,
    ...memoryCliIdentityFields(repositoryMemory.memory),
    answer: typeof payload.answer === "string" ? payload.answer : "",
    items: Array.isArray(payload.items) ? payload.items : [],
    receipt: response.result.dispatch_receipt ?? null,
    ...(quotaNotice ? { quotaNotice } : {}),
  };
}

async function memoryAdd(args: string[], options: MemoryCliOptions): Promise<MemoryCliResult> {
  const env = options.env ?? process.env;
  if (env.MEMORAX_CODE_MEMORAX_WRITEBACK_ENABLED === "false") {
    return { ok: false, action: "memory.add", errorCode: "MEMORY_ADD_DISABLED", stage: "configuration", error: "MEMORAX_CODE_MEMORAX_WRITEBACK_ENABLED=false disables MemoraX add" };
  }
  if (!memoryCliAddEnabled(env)) {
    return { ok: false, action: "memory.add", errorCode: "MEMORY_ADD_DISABLED", stage: "configuration", error: "memory add is disabled by MEMORAX_CODE_MEMORY_CLI_ADD_ENABLED=false or [memory.cli].add_enabled=false" };
  }
  const memoryResult = await readAddInput(args, memoryCliMaxMemoryChars(env), options.cwd);
  if (!memoryResult.ok) return { ...memoryResult, action: "memory.add" };
  const memory = memoryResult.text;
  const memoryType = requiredArg(args, "--type");
  if (!memoryType.ok) return { ok: false, action: "memory.add", error: memoryType.error };
  const reason = requiredArg(args, "--reason");
  if (!reason.ok) return { ok: false, action: "memory.add", error: reason.error };
  const contentOptions = memoryAddContentOptions(args, memoryResult.structured);
  if (!contentOptions.ok) return { ok: false, action: "memory.add", error: contentOptions.error };
  const repositoryMemory = await resolveMemoryCliRepositoryMemory(options);
  if (!repositoryMemory.ok) return memoryCliRepositoryFailure("memory.add", repositoryMemory);
  options.diagnosticTrace = repositoryMemory.traceContext;

  const sessionId = memoryCliSessionId(args, env);
  const observability = await memoryCliObservability(env, repositoryMemory.traceContext);
  const response = await invokeMemoraxMemoryProvider(
    { sessionId, prompt: memory },
    {
      provider_id: "memory.memorax",
      slot: "state_context",
      operation: "writeback",
      context: {
        idempotencyKey: `memory-cli:${sessionId}:${hashText(`${memoryType.value}\n${reason.value}\n${memoryResult.identity}`)}`,
        messages: memoryResult.messages,
        ...contentOptions.context,
        metadata: {
          source_detail: "memorax_code_memory_cli",
          memory_type: memoryType.value,
          memorax_code_memory_reason: reason.value,
        },
      },
    },
    {
      config: repositoryMemory.memory.config,
      diagnosticLogger: backendDebug,
      env,
      fetchImpl: options.fetchImpl,
      observability: observability.hook,
      observabilitySource: "memory_cli",
      repositoryScope: repositoryMemory.memory.scope,
      ...(memoryResult.directFiles ? { maxPayloadBytes: MAX_MESSAGES_FILE_BYTES } : {}),
    },
  );
  await observability.flush();
  if (!response.ok) return { ...response, action: "memory.add" };
  const quotaNotice = response.result.quota
    ? await (options.claimQuotaNotice ?? claimQuotaNotice)(
      repositoryMemory.memory.config,
      response.result.quota,
      { diagnosticLogger: backendDebug, env },
    )
    : undefined;
  return {
    ok: true,
    action: "memory.add",
    provider: "memory.memorax",
    ...memoryCliIdentityFields(repositoryMemory.memory),
    receipt: response.result.dispatch_receipt ?? null,
    ...(quotaNotice ? { quotaNotice } : {}),
  };
}

async function resolveMemoryCliRepositoryMemory(
  options: MemoryCliOptions,
): Promise<ConfiguredRepositoryMemoryResult & { traceContext?: TraceContext }> {
  const env = options.env ?? process.env;
  const memoraxCodeHome = defaultMemoraxCodeHome(env);
  const binding = memoryCliTraceBinding(env);
  if (!binding) return resolveMemoryCliRepositoryMemoryFromTurn(options);

  // Both products expose the same native session ID. A damaged session record
  // blocks both candidates even if the other workspace matches.
  const nativeCodeBuddy = binding.client === "codebuddy-native";
  const clients: TraceClient[] = nativeCodeBuddy ? ["codebuddy", "workbuddy"] : [binding.client];
  const turns = await Promise.all(clients.map(async (client) => ({
    client,
    current: await readCurrentTraceTurn({ client, memoraxCodeHome, env, expectedSessionId: binding.expectedSessionId }),
  })));
  const contexts: TraceContext[] = [];
  for (const { client, current } of turns) {
    if (!current.ok) {
      if (current.source === "global" || current.reason === "missing" || current.reason === "stale") continue;
      const detail = {
        corrupt_json: "contains malformed JSON",
        unreadable: "could not be read",
        invalid: "has invalid fields",
        session_mismatch: "belongs to another session",
      }[current.reason];
      return {
        ok: false,
        reason: current.reason === "session_mismatch" ? "workspace_scope_mismatch" : "workspace_scope_unavailable",
        error: `The ${traceClientLabel(client)} session current-turn record ${detail}.`,
      };
    }
    if (!nativeCodeBuddy || (current.traceContext.turnId && current.traceContext.cwd)) {
      contexts.push(current.traceContext);
    }
  }
  if (contexts.length === 0) return resolveMemoryCliRepositoryMemoryFromTurn(options);

  const candidates = await Promise.all(contexts.map(async (traceContext) => {
    const result = await resolveMemoryCliRepositoryMemoryFromTurn(options, traceContext);
    return result.ok ? { ...result, traceContext } : result;
  }));
  if (!nativeCodeBuddy) return candidates[0]!;
  const matches = candidates.filter((candidate) => candidate.ok);
  if (matches.length === 1) return matches[0]!;
  return {
    ok: false,
    reason: "workspace_scope_mismatch",
    error: "memory CLI cannot uniquely bind the native CodeBuddy/WorkBuddy session to a current turn in this workspace; start a new session in the target scope",
  };
}

async function resolveMemoryCliRepositoryMemoryFromTurn(
  options: MemoryCliOptions,
  traceContext?: TraceContext,
): Promise<ConfiguredRepositoryMemoryResult> {
  const env = options.env ?? process.env;
  const memoraxCodeHome = defaultMemoraxCodeHome(env);
  let turnMemory: ConfiguredRepositoryMemoryResult | undefined;
  if (traceContext && (traceContext.cwd?.trim() || traceContext.workspaceKind?.trim().toLowerCase() === "projectless")) {
    // The operational bridge carries exact workspace identity even when tracing is disabled.
    turnMemory = await resolveConfiguredRepositoryMemory({
      workspaceRoot: traceContext.cwd,
      workspaceKind: traceContext.workspaceKind,
      memoraxCodeHome,
      env,
    });
    if (!turnMemory.ok) return turnMemory;
  }

  const commandWorkspace = options.cwd ?? process.cwd();
  const unboundGeneral = turnMemory?.ok
    && turnMemory.memory.scope?.scopeKind === "general"
    && !turnMemory.memory.scope.boundWorkspaceRoot;
  if (turnMemory?.ok && turnMemory.memory.scope) {
    const turnScope = turnMemory.memory.scope;
    const turnScopeKind = repositoryMemoryScopeKind(turnScope);
    if (
      (turnScopeKind === "general" || turnScopeKind === "local-directory")
      && await repositoryMemoryScopeContainsWorkspace(turnScope, commandWorkspace)
    ) {
      return turnMemory;
    }
  }
  const commandMemory = await resolveConfiguredRepositoryMemory({
    workspaceRoot: commandWorkspace,
    // A cwd-less projectless turn still requires a readable, non-Git command
    // directory. Resolve the hint normally so Git authority cannot be bypassed.
    workspaceKind: unboundGeneral ? "projectless" : undefined,
    memoraxCodeHome,
    env,
  });
  if (!commandMemory.ok || !commandMemory.memory.scope) return commandMemory;
  if (unboundGeneral && repositoryMemoryScopeKind(commandMemory.memory.scope) === "general") {
    return commandMemory;
  }
  if (turnMemory?.ok && (!turnMemory.memory.scope || !repositoryMemoryScopesMatch(commandMemory.memory.scope, turnMemory.memory.scope))) {
    const clientLabel = traceClientLabel(traceContext?.client);
    return {
      ok: false,
      reason: "workspace_scope_mismatch",
      error: `memory CLI cwd does not match the current ${clientLabel} turn repository/workspace scope; start a new session in the target scope`,
    };
  }
  return commandMemory;
}

function memoryCliRepositoryFailure(
  action: "memory.search" | "memory.add",
  failure: Extract<ConfiguredRepositoryMemoryResult, { ok: false }>,
  fields: Pick<MemoryCliResult, "query"> = {},
): MemoryCliResult {
  const userAction = failure.reason === "workspace_scope_mismatch"
    ? "Start a new coding-agent session from the target repository or local workspace."
    : failure.reason === "workspace_scope_unavailable"
      ? "Start a new coding-agent session from the target repository or local workspace. If the problem continues, make sure its .git metadata is readable and valid."
      : undefined;
  return {
    ok: false,
    action,
    errorCode: failure.reason === "config_missing" ? "MEMORY_CONFIG_MISSING"
      : failure.reason === "workspace_scope_mismatch" ? "MEMORY_SCOPE_MISMATCH" : "MEMORY_SCOPE_UNAVAILABLE",
    stage: failure.reason === "config_missing" ? "configuration" : "scope",
    ...fields,
    ...(userAction ? {
      workspaceScope: "unavailable" as const,
      workspaceScopeReason: failure.reason,
      userAction,
    } : {}),
    error: failure.error,
  };
}

function memoryCliIdentityFields(memory: ConfiguredRepositoryMemory): Pick<
  MemoryCliResult,
  | "baseUserId"
  | "workspace"
  | "scopeKind"
  | "effectiveUserId"
  | "workspaceScope"
  | "workspaceScopeFallbackReason"
  | "userNotice"
> {
  return {
    baseUserId: memory.config.userId,
    ...(memory.scope ? {
      workspace: memory.scope.repositorySlug,
      scopeKind: repositoryMemoryScopeKind(memory.scope),
      effectiveUserId: memory.scope.effectiveUserId,
      workspaceScope: "bound" as const,
      ...(memory.scope.fallbackReason === "git_metadata_invalid" ? {
        workspaceScopeFallbackReason: memory.scope.fallbackReason,
        userNotice: `Git repository metadata is invalid or incomplete. MemoraX Code is using the local folder name "${memory.scope.repositorySlug}" for memory scope, so Search and Add use "${memory.scope.effectiveUserId}". Repair the repository or restore valid .git metadata. Later Search, Add, and automatic writeback in the same client session will automatically use the restored Git repository scope.`,
      } : {}),
    } : {
      workspaceScope: "unavailable" as const,
    }),
  };
}

async function memoryCliObservability(
  env: Record<string, string | undefined> = process.env,
  traceContext?: TraceContext,
): Promise<MemoryCliObservability> {
  const memoraxCodeHome = defaultMemoraxCodeHome(env);
  // Reuse the snapshot whose scope was verified before provider I/O.
  const pending: Promise<unknown>[] = [];
  if (!traceContext) return { flush: async () => undefined };
  return {
    hook: {
      recordEvent(event: MemoryObservabilityEvent) {
        pending.push(recordTraceEvent({
          memoraxCodeHome,
          env,
          traceContext,
          type: memoryCliTraceEventType(event),
          source: event.source,
          operation: event.operation,
          ok: event.ok,
          request: event.request,
          response: event.response,
          error: event.error,
        }));
      },
    },
    flush: async () => {
      await Promise.allSettled(pending);
    },
  };
}

function memoryCliTraceBinding(
  env: Record<string, string | undefined>,
): MemoryCliTraceBinding | undefined {
  const piSessionId = (env.AI_AGENT === "pi" || env.PI_CODING_AGENT === "true") && env.PI_SESSION_ID?.trim();
  if (!piSessionId && env.DSH_SHELL === "1") {
    const expectedSessionId = env.DSH_SESSION_ID?.trim();
    return expectedSessionId ? { client: "dsh", expectedSessionId } : undefined;
  }

  const explicitClientRaw = env.MEMORAX_CODE_MEMORY_CLI_TRACE_CLIENT;
  const explicitSessionIdRaw = env.MEMORAX_CODE_MEMORY_CLI_TRACE_SESSION_ID;
  if (explicitClientRaw !== undefined || explicitSessionIdRaw !== undefined) {
    const client = explicitClientRaw?.trim();
    const expectedSessionId = explicitSessionIdRaw?.trim();
    if (!isTraceClient(client) || !expectedSessionId) return undefined;
    return { client, expectedSessionId };
  }

  if (piSessionId) {
    // A nested shell can inherit the outer client's session. With no explicit
    // override neither native identity owns the command's trace.
    if ((env.DSH_SHELL === "1" && env.DSH_SESSION_ID?.trim()) || env.CODEBUDDY_SESSION_ID?.trim()
      || env.CODEX_THREAD_ID?.trim() || env.ANTIGRAVITY_CONVERSATION_ID?.trim()) return undefined;
    return { client: "pi", expectedSessionId: piSessionId };
  }

  // Native WorkBuddy/CodeBuddy tools carry this identity even when the client
  // does not provide CODEBUDDY_ENV_FILE for the SessionStart export bridge.
  const codeBuddySessionId = env.CODEBUDDY_SESSION_ID?.trim();
  if (codeBuddySessionId) return { client: "codebuddy-native", expectedSessionId: codeBuddySessionId };

  const codexSessionId = env.CODEX_THREAD_ID?.trim();
  if (codexSessionId) return { client: "codex", expectedSessionId: codexSessionId };

  const antigravitySessionId = env.ANTIGRAVITY_CONVERSATION_ID?.trim();
  return antigravitySessionId
    ? { client: "antigravity", expectedSessionId: antigravitySessionId }
    : undefined;
}

function memoryCliTraceEventType(event: MemoryObservabilityEvent): string {
  return event.operation === "writeback" ? "memory_cli_add" : "memory_cli_search";
}

function traceClientLabel(client: TraceClient | undefined): string {
  if (client === "claude") return "Claude";
  if (client === "dsh") return "DSH";
  if (client === "opencode") return "OpenCode";
  if (client === "codebuddy") return "CodeBuddy CLI";
  if (client === "workbuddy") return "WorkBuddy";
  if (client === "cursor") return "Cursor";
  if (client === "qoder") return "Qoder";
  if (client === "antigravity") return "Antigravity";
  if (client === "pi") return "Pi";
  return client === "codex" ? "Codex" : "coding agent";
}

function memoryAddContentOptions(
  args: string[],
  structured = false,
):
  | { ok: true; context: Record<string, string> }
  | { ok: false; error: string } {
  const contentType = argValue(args, "--content-type")?.trim();
  const mode = argValue(args, "--mode")?.trim();
  const context: Record<string, string> = {};
  const effectiveContentType = contentType || (structured ? "auto" : "code");
  const effectiveMode = mode || (effectiveContentType === "code" ? "pre_summarized" : "default");
  context.contentType = effectiveContentType;
  context.mode = effectiveMode;
  return { ok: true, context };
}

function memorySearchOptions(args: string[]):
  | { ok: true; context: Record<string, string[]> }
  | { ok: false; error: string } {
  const context: Record<string, string[]> = {};
  for (const [flag, key] of [["--sources", "sources"], ["--document-ids", "document_ids"]]) {
    const option = singleOption(args, flag);
    if (!option.ok) return option;
    if (option.value !== undefined) {
      const values = option.value.split(",").map((value) => value.trim());
      if (values.some((value) => !value)) return { ok: false, error: `${flag} requires nonempty comma-separated values` };
      context[key] = values;
    }
  }
  if (context.document_ids && (context.sources?.length !== 1 || context.sources[0] !== "document")) {
    return { ok: false, error: "--document-ids requires --sources document" };
  }
  return { ok: true, context };
}

const CLI_VALUE_FLAGS = new Set([
  "--query",
  "--query-file",
  "--limit",
  "--sources",
  "--document-ids",
  "--memory",
  "--memory-file",
  "--messages-file",
  "--file",
  "--type",
  "--reason",
  "--content-type",
  "--mode",
  "--session-id",
]);

function singleOption(args: string[], flag: string):
  | { ok: true; value?: string }
  | { ok: false; error: string } {
  const positions: number[] = [];
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (token === flag) {
      positions.push(index);
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith("--")) index += 1;
      continue;
    }
    if (CLI_VALUE_FLAGS.has(token)) index += 1;
  }
  if (positions.length === 0) return { ok: true };
  const value = args[positions[0]! + 1];
  if (positions.length !== 1 || !value?.trim() || value.startsWith("--")) {
    return { ok: false, error: `${flag} requires exactly one value` };
  }
  return { ok: true, value };
}

function hasOptionFlag(args: string[], flag: string): boolean {
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (token === flag) return true;
    if (CLI_VALUE_FLAGS.has(token)) index += 1;
  }
  return false;
}

function repeatedOption(args: string[], flag: string):
  | { ok: true; values: string[] }
  | { ok: false; error: string } {
  const values: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (token === flag) {
      const value = args[index + 1];
      if (!value?.trim() || value.startsWith("--")) {
        return { ok: false, error: `${flag} requires a nonblank path value` };
      }
      values.push(value);
      index += 1;
      continue;
    }
    if (CLI_VALUE_FLAGS.has(token)) index += 1;
  }
  return { ok: true, values };
}

// Explicit file input is isolated from native transcript acquisition. Bound the
// bytes read, including a file that grows after the initial stat.
const MAX_MESSAGES_FILE_BYTES = 32 * 1024 * 1024;
const MAX_ATTACHMENTS_RAW_BYTES = Math.floor((MAX_MESSAGES_FILE_BYTES * 3) / 4);
const MAX_FILE_ATTACHMENTS = 100;
const MAX_DOCUMENT_FILE_PARTS = 10;
const SUPPORTED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const PNG_IEND_CHUNK = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44]);
const JPEG_EOI_MARKER = Buffer.from([0xff, 0xd9]);
const WEBP_CHUNKS = new Set(["VP8 ", "VP8L", "VP8X"]);

type SupportedImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

function detectSupportedImageMime(bytes: Buffer): SupportedImageMime | undefined {
  if (
    bytes.length >= 45
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    && bytes.readUInt32BE(8) === 13
    && bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
    && bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0
    && bytes.indexOf(PNG_IEND_CHUNK, 33) >= 33
  ) return "image/png";
  if (
    bytes.length >= 16
    && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    && bytes[3]! >= 0xc0 && bytes[3]! <= 0xfe
    && bytes.lastIndexOf(JPEG_EOI_MARKER) >= 4
  ) return "image/jpeg";
  if (
    bytes.length >= 20
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    const riffSize = bytes.readUInt32LE(4);
    const chunkFourCc = bytes.subarray(12, 16).toString("ascii");
    if (riffSize >= 12 && riffSize + 8 <= bytes.length && WEBP_CHUNKS.has(chunkFourCc)) {
      return "image/webp";
    }
  }
  if (
    bytes.length >= 14
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
    && bytes.readUInt16LE(6) > 0 && bytes.readUInt16LE(8) > 0
    && bytes.indexOf(0x3b, 13) >= 13
  ) return "image/gif";
  return undefined;
}

async function readBoundedFileBytes(
  filePath: string,
  maxBytes: number,
  flag: string,
  requireNonEmpty: boolean,
): Promise<{ ok: true; bytes: Buffer } | ({ ok: false; error: string } & MemoryCliFailureDetails)> {
  try {
    const handle = await open(filePath, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        return { ok: false, error: `${flag} must be a regular file` };
      }
      if (requireNonEmpty && stat.size === 0) {
        return { ok: false, error: `${flag} must be a non-empty regular file` };
      }
      if (stat.size > maxBytes) {
        return { ok: false, error: `${flag} exceeds the 32 MiB encoded payload limit` };
      }
      const buffers: Buffer[] = [];
      let total = 0;
      while (true) {
        const buffer = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - total));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes) {
          return { ok: false, error: `${flag} exceeds the 32 MiB encoded payload limit` };
        }
        buffers.push(buffer.subarray(0, bytesRead));
      }
      if (requireNonEmpty && total === 0) {
        return { ok: false, error: `${flag} must be a non-empty regular file` };
      }
      return { ok: true, bytes: Buffer.concat(buffers, total) };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { ok: false, error: `failed to read ${flag}`, errorCode: "MEMORY_INPUT_UNREADABLE", stage: "input", ...fileErrorFields(error) };
  }
}

async function readDirectFileAddInput(
  args: string[],
  filePaths: string[],
  maxChars: number,
  cwd?: string,
): Promise<
  | { ok: true; text: string; identity: string; messages: unknown[]; structured: boolean; directFiles: true }
  | ({ ok: false; error: string } & MemoryCliFailureDetails)
> {
  if (filePaths.length > MAX_FILE_ATTACHMENTS) {
    return { ok: false, error: `--file supports at most ${MAX_FILE_ATTACHMENTS} attachments` };
  }
  const hasMemoryText = hasOptionFlag(args, "--memory") || hasOptionFlag(args, "--memory-file");
  let text = "";
  if (hasMemoryText) {
    const textResult = await readTextArg(args, "--memory", "--memory-file", "memory", cwd);
    if (!textResult.ok) return textResult;
    if (textResult.text.length > maxChars) {
      return { ok: false, error: `memory is too long: ${textResult.text.length} chars > ${maxChars}` };
    }
    text = textResult.text;
  }

  const baseDir = cwd ?? process.cwd();
  const parts: MemoraxContentPart[] = text ? [{ type: "text", text }] : [];
  let documentFiles = 0;
  let totalRawBytes = 0;

  for (const rawPath of filePaths) {
    const resolvedPath = resolve(baseDir, rawPath);
    const fileName = basename(resolvedPath).trim();
    if (!fileName || fileName === "." || fileName === "..") {
      return { ok: false, error: "--file requires a valid filename" };
    }
    const remainingRawBytes = MAX_ATTACHMENTS_RAW_BYTES - totalRawBytes;
    if (remainingRawBytes <= 0) {
      return { ok: false, error: "--file exceeds the 32 MiB encoded payload limit" };
    }
    const readResult = await readBoundedFileBytes(resolvedPath, remainingRawBytes, "--file", true);
    if (!readResult.ok) return readResult;
    totalRawBytes += readResult.bytes.length;

    const ext = extname(fileName).toLowerCase();
    const isImageExt = SUPPORTED_IMAGE_EXTENSIONS.has(ext);
    const detectedImageMime = detectSupportedImageMime(readResult.bytes);
    const treatAsImage = detectedImageMime !== undefined
      && (detectedImageMime !== "image/gif" || isImageExt);
    if (treatAsImage) {
      parts.push({
        type: "input_image",
        image_url: `data:${detectedImageMime};base64,${readResult.bytes.toString("base64")}`,
      });
      continue;
    }
    if (isImageExt) {
      return { ok: false, error: "--file image must be a valid PNG, JPEG, WEBP, or GIF file" };
    }
    documentFiles += 1;
    if (documentFiles > MAX_DOCUMENT_FILE_PARTS) {
      return { ok: false, error: `writeback supports at most ${MAX_DOCUMENT_FILE_PARTS} files` };
    }
    parts.push({
      type: "input_file",
      filename: fileName,
      file_data: readResult.bytes.toString("base64"),
    });
  }

  if (parts.length > MAX_FILE_ATTACHMENTS) {
    return { ok: false, error: `--file supports at most ${MAX_FILE_ATTACHMENTS} content parts` };
  }
  const messages = [{ role: "user", content: parts }];
  const identity = JSON.stringify(messages);
  if (Buffer.byteLength(identity, "utf8") > MAX_MESSAGES_FILE_BYTES) {
    return { ok: false, error: "--file exceeds the 32 MiB encoded payload limit" };
  }
  return { ok: true, text, identity, messages, structured: true, directFiles: true };
}

async function readAddInput(args: string[], maxChars: number, cwd?: string): Promise<
  | { ok: true; text: string; identity: string; messages: unknown[]; structured: boolean; directFiles?: boolean }
  | ({ ok: false; error: string } & MemoryCliFailureDetails)
> {
  const option = singleOption(args, "--messages-file");
  if (!option.ok) return option;
  const fileOptions = repeatedOption(args, "--file");
  if (!fileOptions.ok) return fileOptions;
  if (option.value !== undefined && fileOptions.values.length > 0) {
    return { ok: false, error: "use --messages-file or --file, not both" };
  }
  if (fileOptions.values.length > 0) {
    return await readDirectFileAddInput(args, fileOptions.values, maxChars, cwd);
  }
  if (option.value === undefined) {
    const result = await readTextArg(args, "--memory", "--memory-file", "memory");
    if (!result.ok) return result;
    if (result.text.length > maxChars) return { ok: false, error: `memory is too long: ${result.text.length} chars > ${maxChars}` };
    return { ok: true, text: result.text, identity: result.text, messages: [{ role: "user", content: result.text }], structured: false };
  }
  if (hasOptionFlag(args, "--memory") || hasOptionFlag(args, "--memory-file")) {
    return { ok: false, error: "use --messages-file or --memory/--memory-file, not both" };
  }
  const resolvedMessagesPath = resolve(cwd ?? process.cwd(), option.value);
  let raw: string;
  try {
    const handle = await open(resolvedMessagesPath, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_MESSAGES_FILE_BYTES) {
        return { ok: false, error: "--messages-file must be a regular JSON file of at most 32 MiB" };
      }
      const buffers: Buffer[] = [];
      let total = 0;
      while (true) {
        const buffer = Buffer.alloc(Math.min(64 * 1024, MAX_MESSAGES_FILE_BYTES + 1 - total));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > MAX_MESSAGES_FILE_BYTES) return { ok: false, error: "--messages-file exceeds 32 MiB" };
        buffers.push(buffer.subarray(0, bytesRead));
      }
      raw = Buffer.concat(buffers, total).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { ok: false, error: "failed to read --messages-file", errorCode: "MEMORY_INPUT_UNREADABLE", stage: "input", ...fileErrorFields(error) };
  }
  let messages: unknown;
  try { messages = JSON.parse(raw); }
  catch { return { ok: false, error: "--messages-file must contain valid JSON" }; }
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 100) {
    return { ok: false, error: "--messages-file must contain an array of 1-100 messages" };
  }
  // Provider validation owns content-part semantics; this layer enforces the
  // explicit CLI text budget without counting Base64 as prose.
  const text = messages.flatMap((message) => {
    if (!isRecord(message)) return [];
    if (typeof message.content === "string") return [message.content];
    if (!Array.isArray(message.content)) return [];
    return message.content.flatMap((part: unknown) => {
      if (!isRecord(part)) return [];
      return typeof part.text === "string" ? [part.text] : typeof part.caption === "string" ? [part.caption] : [];
    });
  }).join("\n");
  if (text.length > maxChars) return { ok: false, error: `memory is too long: ${text.length} chars > ${maxChars}` };
  return { ok: true, text, identity: JSON.stringify(messages), messages, structured: true };
}

async function readTextArg(
  args: string[],
  inlineFlag: string,
  fileFlag: string,
  label: string,
  cwd?: string,
): Promise<{ ok: true; text: string } | ({ ok: false; error: string } & MemoryCliFailureDetails)> {
  const inline = argValue(args, inlineFlag);
  const file = argValue(args, fileFlag);
  if (inline && file) return { ok: false, error: `use either ${inlineFlag} or ${fileFlag}, not both` };
  let text = inline ?? "";
  if (file) {
    try {
      text = await readFile(resolve(cwd ?? process.cwd(), file), "utf8");
    } catch (error) {
      return { ok: false, error: `failed to read ${fileFlag}`, errorCode: "MEMORY_INPUT_UNREADABLE", stage: "input", ...fileErrorFields(error) };
    }
  }
  text = text.trim();
  if (!text) return { ok: false, error: `${label} is required` };
  return { ok: true, text };
}

function requiredArg(args: string[], flag: string): { ok: true; value: string } | { ok: false; error: string } {
  const value = argValue(args, flag)?.trim();
  return value ? { ok: true, value } : { ok: false, error: `${flag} is required` };
}

function argValue(args: string[], name: string): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (token === name) return args[index + 1];
    if (CLI_VALUE_FLAGS.has(token)) index += 1;
  }
  return undefined;
}

function limitFromArgs(args: string[]): number | undefined {
  const value = argValue(args, "--limit");
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(1, Math.min(100, Math.trunc(parsed))) : undefined;
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
