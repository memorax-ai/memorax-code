import { postBackendCommand } from "../../memorax-code-adapter-common/src/backend-command.mjs";
import { resolveBackendConnection } from "../../memorax-code-adapter-common/src/backend-connection.mjs";
import { buildPiTurnId } from "../../memorax-code-adapter-common/src/clients/pi-turn-id.mjs";
import { ensureBackendAvailable } from "../../memorax-code-adapter-common/src/hooks/ensure-backend-runner.mjs";
import { requestMemorySearchGuidance } from "../../memorax-code-adapter-common/src/hooks/memory-search-guidance.mjs";
import {
  evaluateMemorySkillReminder, markSupplementalReminderForSession, MEMORY_IMPACT_REMINDER_CONTEXT, personalMemoryReminderContext,
} from "../../memorax-code-adapter-common/src/hooks/memory-skill-reminder-hook.mjs";
import { buildProcedureMemoryContext } from "../../memorax-code-adapter-common/src/personal-memory/procedure-memory-context.mjs";
import { buildUserProfilePreferencesContext } from "../../memorax-code-adapter-common/src/personal-memory/user-profile-context.mjs";
import { PI_ADAPTER } from "./adapter-paths.mjs";
import { isManagedRuntimeEnabled, recordPiRuntimeObservation } from "./runtime-observation.mjs";

const invocation = "/skill:memorax-code";
const readinessBudgetMs = 5_000;
const maxPendingIdleInputs = 16;
const writebackRetryDelayMs = 150;
const retryableWritebackReasons = new Set(["decision_error", "transcript_changed", "turn_not_found", "turn_incomplete"]);

async function waitWithin(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise.then(() => true), new Promise(resolve => {
      timer = setTimeout(() => resolve(false), ms);
      timer.unref();
    })]);
  } finally { clearTimeout(timer); }
}

function debug(operation) {
  if (process.env[PI_ADAPTER.debugEnv] === "1") console.error("MemoraX Code Pi: " + operation + " failed.");
}

export default function registerPiExtension(pi, options) {
  const { memoraxCodeHome, piHome, runtimeDigest, memoraxCodeCommand } = options;
  const enabled = () => isManagedRuntimeEnabled(options);
  const reminderOptions = {
    runtime: PI_ADAPTER.client, adapterDir: PI_ADAPTER.stateDir, debugEnv: PI_ADAPTER.debugEnv,
    memoraxCodeHome, memorySkillInvocation: invocation, supplementalReminderAfterCompact: true,
    additionalReminderContext: personalMemoryReminderContext(invocation), memoryImpactContext: MEMORY_IMPACT_REMINDER_CONTEXT,
    buildCadenceReminderContext: () => buildProcedureMemoryContext({ memoraxCodeHome }),
    buildPersonalMemoryContext: () => buildUserProfilePreferencesContext({ memoraxCodeHome }),
  };
  let session;
  let activeRun;
  const pendingIdleInputs = [];
  const writebacks = new Set();

  function reset() {
    session?.lifetime.abort();
    session = undefined;
    activeRun = undefined;
    pendingIdleInputs.length = 0;
  }

  function live(ctx) {
    return session && session.id === ctx.sessionManager.getSessionId() && enabled();
  }

  async function post(path, body, timeoutMs, signal) {
    if (!enabled() || signal?.aborted) return;
    try {
      const response = await postBackendCommand({ connection: resolveBackendConnection({ memoraxCodeHome }),
        path, body, timeoutMs, signal, memoraxCodeHome });
      if (!response.ok) { await response.body?.cancel(); return; }
      return await response.json();
    } catch { if (!signal?.aborted) debug(path); }
  }

  pi.on("session_start", (_event, ctx) => {
    reset();
    if (!enabled()) return;
    const id = ctx.sessionManager.getSessionId();
    const current = { id, lifetime: new AbortController() };
    session = current;
    try { recordPiRuntimeObservation(options); } catch { debug("runtime observation"); }
    if (!enabled()) return;
    current.ready = ensureBackendAvailable({
      client: PI_ADAPTER.client, expectedRuntimeDigest: runtimeDigest, memoraxCodeCommand,
      ensureBackendValue: process.env[PI_ADAPTER.ensureEnv],
      shouldRecover: () => session === current && enabled(),
      resolveHomes: () => ({ memoraxCodeHome, piHome }),
      buildStartArgs: (homes, args) => ["start", "--home", homes.memoraxCodeHome, "--pi-home", homes.piHome, ...args],
    }, { sessionId: id }).catch(() => debug("Backend recovery"));
  });

  pi.on("input", (event, ctx) => {
    // Keep a bounded sliding buffer so earlier handled/failed inputs do not
    // poison the next human prompt while concurrent identical inputs stay rejected.
    if (live(ctx) && event.streamingBehavior === undefined) {
      if (pendingIdleInputs.length >= maxPendingIdleInputs) pendingIdleInputs.shift();
      pendingIdleInputs.push({ source: event.source, rawText: event.text });
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!live(ctx)) return;
    const inputs = pendingIdleInputs.splice(0);
    const current = session;
    activeRun?.controller.abort();
    activeRun = undefined;
    if (event.messageType !== "user" || typeof event.prompt !== "string") return;
    const manager = ctx.sessionManager;
    const cwd = manager.getCwd() || ctx.cwd;
    const transcriptPath = manager.getSessionFile();
    const lastInput = inputs.at(-1);
    const matchingInputs = inputs.filter(item => item.rawText === event.prompt);
    const writebackEligible = Boolean(transcriptPath && event.prompt.trim() && lastInput
      && matchingInputs.length === 1 && matchingInputs[0] === lastInput
      && ["interactive", "rpc"].includes(lastInput.source));
    // Expanded templates, Skill bodies, and extension-authored prompts never enter Trace or Jev.
    const prompt = writebackEligible ? event.prompt : "[Pi input ineligible for automatic writeback]";
    const anchorLeafId = manager.getLeafId() ?? null;
    const identity = { version: 1, client: PI_ADAPTER.client, sessionId: current.id, turnId: buildPiTurnId(prompt), cwd };
    const start = { ...identity, anchorLeafId, writebackEligible, prompt, ...(transcriptPath ? { transcriptPath } : {}) };
    const run = { identity, transcriptPath, anchorLeafId, writebackEligible, controller: new AbortController(),
      branchSwitched: false, lastAssistantEntryId: undefined, settling: false };
    activeRun = run;
    const signal = AbortSignal.any([current.lifetime.signal, run.controller.signal]);
    const stillCurrent = () => activeRun === run && !signal.aborted && enabled();
    let result;
    if (current.ready && await waitWithin(current.ready, readinessBudgetMs) && stillCurrent()) {
      result = await post("/memory/turn-start", start, readinessBudgetMs, signal);
    }
    if (!stillCurrent()) return;
    const accepted = result?.ok === true && result.recorded === true;
    if (result?.ok === true && typeof result.userNotice === "string" && result.userNotice.trim() && ctx.hasUI === true) {
      ctx.ui.notify(result.userNotice, "info");
    }
    // Do the network wait before claiming local reminder obligations. A late
    // guidance response must not recreate cadence state after uninstall.
    const guidance = accepted && writebackEligible
      ? await requestMemorySearchGuidance({ memoraxCodeHome, body: start, signal }) : undefined;
    if (!stillCurrent()) return;
    const reminder = await evaluateMemorySkillReminder({
      ...reminderOptions, signal,
      ...(guidance ? { evaluateSearchGuidance: () => guidance } : {}),
    }, identity);
    if (!stillCurrent()) {
      if (enabled()) reminder?.discard?.();
      return;
    }
    const context = reminder?.additionalContext;
    if (!context) return;
    if (accepted && reminder.reminder) {
      void post("/memory/skill-reminder", {
        ...identity, ...(transcriptPath ? { transcriptPath } : {}),
        content: reminder.reminder.content, triggers: reminder.reminder.triggers,
      }, 1000, signal);
    }
    if (event.systemPromptOptions?.sections) event.systemPromptOptions.sections["memorax_code"] = context;
    else return { systemPrompt: event.systemPrompt + "\n\n" + context };
  });

  pi.on("turn_end", (event, ctx) => {
    if (live(ctx) && activeRun && event.message?.role === "assistant" && typeof event.messageEntryId === "string") {
      activeRun.lastAssistantEntryId = event.messageEntryId;
    }
  });
  pi.on("session_compact", (_event, ctx) => {
    if (live(ctx)) markSupplementalReminderForSession(reminderOptions, session.id);
  });
  pi.on("session_tree", (_event, ctx) => {
    if (live(ctx) && activeRun) activeRun.branchSwitched = true;
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (!live(ctx)) return;
    pendingIdleInputs.length = 0;
    const run = activeRun;
    if (!run || run.settling) return;
    run.settling = true;
    const identity = { ...run.identity, anchorLeafId: run.anchorLeafId };
    let terminal;
    if (event.aborted === true) terminal = { status: "aborted" };
    else {
      const transcriptPath = ctx.sessionManager.getSessionFile();
      const leafEntryId = ctx.sessionManager.getLeafId();
      const skipReason = run.branchSwitched ? "branch_switched"
        : !run.transcriptPath ? "ephemeral_session"
          : !run.writebackEligible ? "non_human_or_skill_input"
            : transcriptPath !== run.transcriptPath ? "session_file_mismatch"
              : !run.lastAssistantEntryId?.trim() || !leafEntryId ? "assistant_entry_missing" : undefined;
      terminal = skipReason ? { status: "skipped", skipReason }
        : { status: "completed", transcriptPath, leafEntryId, assistantEntryId: run.lastAssistantEntryId };
    }
    const payload = { ...identity, ...terminal };
    const settle = (async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          await new Promise(resolve => setTimeout(resolve, writebackRetryDelayMs));
          if (activeRun !== run || !enabled()) return;
        }
        const response = await post("/memory/writeback", payload, 5_000);
        if (response?.ok === true) {
          if (response.scheduled === true || !retryableWritebackReasons.has(response.reason)) {
            if (activeRun === run) activeRun = undefined;
            return;
          }
        }
      }
    })();
    writebacks.add(settle);
    try { await settle; }
    finally {
      run.settling = false;
      writebacks.delete(settle);
    }
  });

  pi.on("session_shutdown", async () => {
    reset();
    if (writebacks.size) await waitWithin(Promise.allSettled([...writebacks]), 2_000);
  });
}
