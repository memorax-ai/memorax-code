#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { antigravityRepoMemoryAgentPath, antigravitySkillPath, nonBlankPath } from "../src/adapter-paths.mjs";
import { runAntigravityRepoMemoryJob } from "../src/native-repo-memory.mjs";
import { readAntigravityRuntimeObservation, writeAntigravityRuntimeObservation } from "../src/runtime-observation.mjs";
import {
  antigravityNativeTranscriptSessionId,
  buildAntigravityTurnId,
  extractAntigravityUserPrompt,
  isAntigravityTranscriptPath,
  parseAntigravityTurnId,
  readAntigravityInvocation,
} from "../src/transcript-envelope.mjs";

const runtimePath = fileURLToPath(import.meta.url);
const runtimeRoot = dirname(dirname(runtimePath));
const packagedCommon = new URL("../memorax-code-adapter-common/src/", import.meta.url);
const commonRoot = existsSync(packagedCommon) ? packagedCommon : new URL("../../memorax-code-adapter-common/src/", import.meta.url);
const load = path => import(new URL(path, commonRoot).href);
const { injectClientHookInput, readAdapterState, readStdinJson, withJsonFileLockAsync } = await load("config-utils.mjs");
const { writePrivateJsonRecord } = await load("runtime-record.mjs");
const { isRepoMemoryJobWorker } = await load("repo-memory/repo-memory-job-context.mjs");
const { sharedRepoMemoryPath } = await load("repo-memory/repo-memory-shared-bundle.mjs");
const { resolveBackendConnection } = await load("backend-connection.mjs");
const { postBackendCommand } = await load("backend-command.mjs");
const { runEnsureBackendHook } = await load("hooks/ensure-backend-runner.mjs");
const { requestMemorySearchGuidance } = await load("hooks/memory-search-guidance.mjs");
const { buildProcedureMemoryContext } = await load("personal-memory/procedure-memory-context.mjs");
const { buildUserProfilePreferencesContext } = await load("personal-memory/user-profile-context.mjs");
const {
  evaluateMemorySkillReminder, markSupplementalReminderForSession, MEMORY_IMPACT_REMINDER_CONTEXT, personalMemoryReminderContext,
} = await load("hooks/memory-skill-reminder-hook.mjs");

const TERMINAL_WRITEBACK_REASONS = new Set([
  "already_accepted_locally",
  "interrupted",
  "rolled_back",
  "turn_metadata_missing",
  "turn_metadata_mismatch",
]);

let output = {};
try {
  const input = await readStdinJson();
  if (input.hookEventName === "Stop") output = { decision: "stop" };
  if (!isRepoMemoryJobWorker()) output = await run(input) ?? output;
} catch (error) { debug(error); }
process.stdout.write(JSON.stringify(output) + "\n");

async function run(input) {
  const event = input.hookEventName;
  if (!["SessionStart", "PreInvocation", "Stop"].includes(event)) return;
  const sessionId = input.conversationId;
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9._:-]{1,256}$/.test(sessionId) || sessionId.includes("..")) return;
  const hasTranscriptInput = input.transcriptPath !== undefined || input.artifactDirectoryPath !== undefined;
  const explicitTranscript = absolutePath(input.transcriptPath);
  const artifactDirectory = absolutePath(input.artifactDirectoryPath);
  if (input.transcriptPath !== undefined && !explicitTranscript) return;
  if (input.artifactDirectoryPath !== undefined && !artifactDirectory) return;
  const transcriptPath = explicitTranscript
    ?? (artifactDirectory && join(artifactDirectory, ".system_generated", "logs", "transcript.jsonl"));
  if (hasTranscriptInput || event !== "SessionStart") {
    if (!transcriptPath || !isAntigravityTranscriptPath(transcriptPath)) return;
    const pathSession = antigravityNativeTranscriptSessionId(transcriptPath);
    if (pathSession !== undefined && pathSession !== sessionId) return;
    const normalizedArtifact = artifactDirectory && normalize(artifactDirectory);
    const artifactSession = normalizedArtifact && /[\\/]brain[\\/]([^\\/]+)(?:[\\/]|$)/.exec(normalizedArtifact)?.[1];
    if (artifactSession !== undefined && artifactSession !== sessionId) return;
    if (explicitTranscript && normalizedArtifact && /[\\/]brain[\\/]([^\\/]+)[\\/]?$/.test(normalizedArtifact)
      && (pathSession === undefined || !sameBrainTranscript(explicitTranscript, normalizedArtifact))) return;
  }
  const metadata = readAdapterState(join(runtimeRoot, ".memorax-code-package.json"));
  const home = absolutePath(metadata?.memoraxCodeHome), antigravityHome = absolutePath(metadata?.antigravityHome);
  if (metadata?.version !== 1 || !home || !antigravityHome || !/^[a-f0-9]{64}$/.test(metadata.runtimeDigest)) return;
  const active = () => enabled(home, antigravityHome, metadata.runtimeDigest);
  if (!active()) return;
  const observation = { memoraxCodeHome: home, antigravityHome, runtimeDigest: metadata.runtimeDigest };
  const ensureBackend = async () => {
    injectClientHookInput(input);
    await runEnsureBackendHook({
      client: "antigravity", pluginRoot: runtimeRoot,
      ensureBackendValue: process.env.MEMORAX_CODE_ANTIGRAVITY_ENSURE_BACKEND ?? process.env.MEMORAX_CODE_ANTIGRAVITY_HOOK_ENSURE_BACKEND,
      healthTimeoutValue: process.env.MEMORAX_CODE_ANTIGRAVITY_ENSURE_TIMEOUT_MS,
      startTimeoutValue: process.env.MEMORAX_CODE_ANTIGRAVITY_START_TIMEOUT_MS,
      memoraxCodeCommand: nonBlankPath(process.env.MEMORAX_CODE_ANTIGRAVITY_LIFECYCLE_COMMAND) ?? nonBlankPath(process.env.MEMORAX_CODE_COMMAND),
      shouldRecover: active, resolveHomes: () => ({ memoraxCodeHome: home, antigravityHome }),
      buildStartArgs: (homes, args) => ["start", "--home", homes.memoraxCodeHome, "--antigravity-home", homes.antigravityHome, ...args],
      debug,
    });
  };
  if (event === "SessionStart") {
    await writeAntigravityRuntimeObservation(observation);
    await ensureBackend();
    return;
  }

  const workspace = resolveWorkspace(input);
  if (!workspace) return;

  const statePath = join(home, "adapters", "antigravity", "sessions", createHash("sha256").update(sessionId).digest("hex") + ".json");
  const command = { version: 1, client: "antigravity", sessionId, transcriptPath, ...workspace };
  const save = state => writePrivateJsonRecord(statePath, state, { durableBoundary: home });
  if (event === "Stop") {
    const reason = input.terminationReason;
    if (typeof reason !== "string" || !reason.trim()) return;
    await withJsonFileLockAsync(statePath, async () => {
      if (!active()) return;
      const state = readSession(statePath, sessionId);
      const turn = state.activeTurn;
      if (!turn || turn.transcriptPath !== transcriptPath || turn.cwd !== workspace.cwd || turn.workspaceKind !== workspace.workspaceKind) return;
      const hasLastUserInput = typeof input.lastUserInput === "string" && input.lastUserInput.trim().length > 0;
      if (hasLastUserInput && !matchesUserInput(turn.turnId, input.lastUserInput)) return;
      const turnDigest = parseAntigravityTurnId(turn.turnId)?.promptDigest;
      // When this turn superseded an open prior turn, Stop without a distinct
      // matching prompt cannot prove it does not belong to the older turn.
      if (turn.supersededPromptDigests?.length && (!hasLastUserInput || turn.supersededPromptDigests.includes(turnDigest))) return;
      const status = reason === "NO_TOOL_CALL" ? "completed" : "aborted";
      const response = await post(home, "/memory/writeback", { ...command, turnId: turn.turnId, status });
      if (response?.ok === true && (response.scheduled === true || TERMINAL_WRITEBACK_REASONS.has(response.reason))) {
        delete state.activeTurn;
        save(state);
      }
    }, { timeoutMs: 20_000 });
    return;
  }

  const invocation = await readAntigravityInvocation(transcriptPath);
  if (!invocation) return;
  const reminderOptions = { adapterDir: "antigravity", runtime: "antigravity", debugEnv: "MEMORAX_CODE_ANTIGRAVITY_HOOK_DEBUG",
    memoraxCodeHome: home, supplementalReminderAfterCompact: true };
  const registration = await withJsonFileLockAsync(statePath, async () => {
    if (!active()) return;
    const state = readSession(statePath, sessionId);
    const observed = await readAntigravityRuntimeObservation(home);
    if (observed?.runtimeDigest !== metadata.runtimeDigest || observed.antigravityHome !== antigravityHome) {
      await writeAntigravityRuntimeObservation(observation);
    }
    const { latestCheckpointStep, stepIndex } = invocation;
    if (latestCheckpointStep > state.lastCheckpointStep) {
      state.lastCheckpointStep = latestCheckpointStep;
      markSupplementalReminderForSession(reminderOptions, sessionId);
      save(state);
    }
    if (stepIndex <= state.lastHandledStepIndex) return;
    const prompt = await invocation.readPrompt();
    if (prompt !== undefined && (!prompt.trim() || prompt.trim() === "/compact")) {
      if (prompt.trim() === "/compact") markSupplementalReminderForSession(reminderOptions, sessionId);
      state.lastHandledStepIndex = stepIndex;
      delete state.activeTurn;
      save(state);
      return;
    }
    const turnId = prompt === undefined ? undefined : buildAntigravityTurnId(stepIndex, prompt);
    if (!turnId || (typeof input.lastUserInput === "string" && input.lastUserInput.trim()
      && !matchesUserInput(turnId, input.lastUserInput))) {
      // Stop has no native turn ID. Never let an uncorrelated new prompt
      // complete the previous active turn.
      if (state.activeTurn) { delete state.activeTurn; save(state); }
      return;
    }
    await ensureBackend();
    if (!active()) return;
    const superseded = state.activeTurn;
    const supersededPromptDigests = superseded
      ? [...new Set([...(superseded.supersededPromptDigests ?? []), parseAntigravityTurnId(superseded.turnId)?.promptDigest].filter(Boolean))].slice(-16)
      : undefined;
    state.lastHandledStepIndex = stepIndex;
    delete state.activeTurn;
    save(state);
    const turnStart = { ...command, turnId, prompt };
    const response = await post(home, "/memory/turn-start", turnStart);
    if (active() && response?.ok === true && response.recorded === true) {
      state.activeTurn = {
        turnId, stepIndex, transcriptPath, ...workspace,
        ...(supersededPromptDigests?.length ? { supersededPromptDigests } : {}),
      };
      save(state);
    }
    return { turnStart, response };
  }, { timeoutMs: 25_000 });
  if (!registration || !active()) return;
  return await reminderOutput({ ...registration, home, antigravityHome, active, reminderOptions });
}

async function reminderOutput({ turnStart, response, home, antigravityHome, active, reminderOptions }) {
  const { prompt, ...command } = turnStart;
  const { sessionId } = command;
  const recorded = response?.ok === true && response.recorded === true;
  const repoMemoryWorktree = absolutePath(response?.repoMemoryWorktree);
  let delegation;
  if (recorded && repoMemoryWorktree) {
    try {
      if (!existsSync(join(sharedRepoMemoryPath(home, repoMemoryWorktree), "baseline.json"))) {
        const agentPath = antigravityRepoMemoryAgentPath(antigravityHome);
        if (!(await lstat(agentPath)).isFile()) throw new Error("Antigravity Repo Memory agent is not a regular file");
        const agent = await readFile(agentPath);
        const expected = await readFile(join(runtimeRoot, "agents", "memorax-repo-memory.md"));
        if (createHash("sha256").update(agent).digest("hex") !== createHash("sha256").update(expected).digest("hex")) {
          throw new Error("Antigravity Repo Memory agent changed");
        }
        const decision = runAntigravityRepoMemoryJob(["maintain", "--repo", repoMemoryWorktree], {
          memoraxCodeHome: home, sessionId,
          assertEnabled: () => { if (!active()) throw new Error("Antigravity Repo Memory runtime disabled"); },
          helperPath: join(runtimeRoot, "hooks", "repo-memory-job.mjs"),
          validatorPath: join(antigravitySkillPath(antigravityHome), "scripts", "repo-memory.mjs"),
        });
        delegation = decision.job?.delegation;
      }
    } catch (error) { debug(error); }
  }
  const personal = { adapterDir: "antigravity", sessionKeyPrefix: "antigravity", debugEnv: reminderOptions.debugEnv, memoraxCodeHome: home };
  const invocation = "the `memorax-code` skill";
  const reminder = await evaluateMemorySkillReminder({
    ...reminderOptions, remindOnFirstTurn: true, requireTranscriptPath: true, memorySkillInvocation: invocation,
    ...(recorded ? { evaluateSearchGuidance: () => requestMemorySearchGuidance({ body: turnStart, memoraxCodeHome: home }) } : {}),
    additionalReminderContext: personalMemoryReminderContext(invocation), memoryImpactContext: MEMORY_IMPACT_REMINDER_CONTEXT,
    buildCadenceReminderContext: () => buildProcedureMemoryContext(personal),
    buildPersonalMemoryContext: () => buildUserProfilePreferencesContext(personal),
  }, { ...command, hookEventName: "UserPromptSubmit" });
  const context = [
    reminder?.additionalContext,
    recorded && (reminder?.additionalContext || delegation) ? maintenanceContext(home, sessionId) : undefined,
    delegation ? "MemoraX Code missing Repo Memory build: invoke Antigravity's invoke_subagent tool once with these exact arguments, then continue the foreground task without waiting:\n" + JSON.stringify(delegation) : undefined,
  ].filter(Boolean).join("\n\n");
  const notice = response?.ok === true && typeof response.userNotice === "string" ? response.userNotice.trim() : undefined;
  const injectSteps = [];
  if (notice) injectSteps.push({ systemMessage: { systemMessage: "", metadata: { user_markdown: notice } } });
  if (context) injectSteps.push({ systemMessage: { systemMessage: context } });
  if (recorded && reminder?.reminder?.turnId) await post(home, "/memory/skill-reminder", {
    ...command, content: reminder.reminder.content, triggers: reminder.reminder.triggers,
  }, 1000);
  return injectSteps.length ? { injectSteps } : {};
}

function maintenanceContext(home, sessionId) {
  return [
    `For every memorax-cli invocation in this conversation, set MEMORAX_CODE_MEMORY_CLI_TRACE_CLIENT=antigravity and MEMORAX_CODE_MEMORY_CLI_TRACE_SESSION_ID=${sessionId} in the command environment. Set MEMORAX_CODE_HOME to this literal path: ${JSON.stringify(home)}. Quote it for the active shell; shell tools need not inherit Hook variables.`,
    `MemoraX Code Repo Memory maintenance for this Antigravity session: ${JSON.stringify({
      executable: process.execPath, helper: join(runtimeRoot, "hooks", "repo-memory-job.mjs"), env: { MEMORAX_CODE_HOME: home },
    })}`,
    "For repo-read maintenance, use this executable with arguments: helper, maintain, --repo, and the resolved repository path. Explicitly apply the supplied environment and quote paths as literal arguments for the active shell.",
    "If the helper returns job.delegation, pass its exact TypeName, Role, and Prompt to Antigravity's native invoke_subagent tool. Continue the foreground task without waiting. A delegation is not a completed job. If native delegation is unavailable, skip maintenance without a CLI or foreground authoring fallback.",
    "This current-session helper takes precedence over any Skill-relative helper. If it is missing or fails, stop maintenance. Keep the shared repo-read demand gate and update policy.",
  ].join("\n");
}

function readSession(path, sessionId) {
  const state = readAdapterState(path);
  if (state === undefined) return { version: 1, sessionId, lastHandledStepIndex: -1, lastCheckpointStep: -1 };
  if (state?.version !== 1 || state.sessionId !== sessionId || ![state.lastHandledStepIndex, state.lastCheckpointStep]
    .every(index => Number.isSafeInteger(index) && index >= -1)) throw new Error("Invalid Antigravity session state");
  const turn = state.activeTurn;
  if (turn !== undefined && (!turn || parseAntigravityTurnId(turn.turnId)?.stepIndex !== turn.stepIndex || turn.stepIndex !== state.lastHandledStepIndex
    || !absolutePath(turn.transcriptPath) || !(turn.workspaceKind === "projectless" && turn.cwd === undefined
      || turn.workspaceKind === undefined && absolutePath(turn.cwd))
    || (turn.supersededPromptDigests !== undefined && (!Array.isArray(turn.supersededPromptDigests)
      || !turn.supersededPromptDigests.every(digest => typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)))))) {
    throw new Error("Invalid Antigravity active turn");
  }
  return state;
}

function enabled(home, antigravityHome, runtimeDigest) {
  try {
    const state = readAdapterState(join(home, "adapters", "antigravity", "state.json"));
    return state?.version === 1 && state.runtime === "antigravity" && state.integration === "hooks"
      && state.enabled === true && (state.installPending === undefined || state.installPending === false)
      && state.antigravityHome === antigravityHome
      && state.runtimeDigest === runtimeDigest
      && state.runtimePath === join(home, "adapters", "antigravity", "runtime", "generations", runtimeDigest, "hooks", "runtime-hook.mjs")
      && realpathSync(state.runtimePath) === runtimePath;
  } catch { return false; }
}

async function post(home, path, body, timeoutMs = 12_000) {
  try {
    const connection = resolveBackendConnection({ memoraxCodeHome: home });
    const response = await postBackendCommand({ connection, path, body, timeoutMs, memoraxCodeHome: home });
    if (!response.ok) { await response.body?.cancel(); return undefined; }
    return await response.json();
  } catch (error) { debug(error); return undefined; }
}

function resolveWorkspace(input) {
  if (input.workspacePaths !== undefined && !Array.isArray(input.workspacePaths)) return undefined;
  const workspaces = input.workspacePaths;
  if (Array.isArray(workspaces) && workspaces.length === 0) return { workspaceKind: "projectless" };
  // Proto3 protojson omits empty repeated workspacePaths and empty cwd in no-workspace chats.
  if (workspaces === undefined && input.cwd === undefined) return { workspaceKind: "projectless" };
  if (input.cwd !== undefined) {
    const cwd = absolutePath(input.cwd);
    return cwd ? { cwd } : undefined;
  }
  const first = absolutePath(workspaces?.[0]);
  return first ? { cwd: first } : undefined;
}

function matchesUserInput(turnId, userInput) {
  if (typeof userInput !== "string" || !userInput.trim()) return false;
  return Boolean(parseAntigravityTurnId(turnId, userInput)
    || parseAntigravityTurnId(turnId, extractAntigravityUserPrompt(userInput) ?? ""));
}

function sameBrainTranscript(explicitTranscript, artifactDirectory) {
  const normalized = normalize(explicitTranscript);
  const expected = [
    join(artifactDirectory, ".system_generated", "logs", "transcript.jsonl"),
    join(artifactDirectory, ".system_generated", "logs", "transcript_full.jsonl"),
  ];
  if (expected.some(candidate => resolve(normalized) === resolve(candidate))) return true;
  if (!/[\\/]\.system_generated[\\/]logs[\\/]transcript(?:_full)?\.jsonl$/.test(normalized)) return false;
  try {
    return realpathSync(dirname(dirname(dirname(normalized)))) === realpathSync(artifactDirectory);
  } catch {
    return false;
  }
}

function absolutePath(value) {
  return nonBlankPath(value) && isAbsolute(value) && !value.split(/[\\/]/).includes("..") ? value : undefined;
}

function debug(error) {
  if (process.env.MEMORAX_CODE_ANTIGRAVITY_HOOK_DEBUG === "1") console.error(error?.code ?? "ANTIGRAVITY_HOOK_FAILED");
}
