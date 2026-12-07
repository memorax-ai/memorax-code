#!/usr/bin/env node
import { configureNativeProfile, writeSuiteReceipt } from "../shared/native-profile.mjs";
const { profile, includeRepoMemory } = configureNativeProfile();
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { check, createNativeHarness, fixtureKey, fixtureModel, fixtureUser, searchResult, sendResponses, stopNativeProcessTree, waitFor } from "./codex-native-support.mjs";
import { assertCompleteText, assertNoForeignContent, assertSearchResult, assertSkillReferenceContract, assertSkillWritebackText,
  assertWritebackMessages, expectedSearchAnswer, redactExpectedFixtureText, selectNativeTurnContent } from "./codex-native-content-check.mjs";

const report = { status: "FAIL", scope: "native_codex_installed_plugin_mock_memorax", platform: process.platform,
  paidModelRequests: 0, modelQualityEvaluated: false, checks: [],
  contentContract: "current response-item-first text extraction", allowsAdditionalContent: true,
  rawTrajectoryValidated: false, contentChecks: [] };
const reasoningCanary = "REASONING_MUST_STAY_LOCAL";
const commentaryCanary = "COMMENTARY_MUST_STAY_LOCAL";
const toolCanary = "TOOL_OUTPUT_MUST_STAY_LOCAL";
const redactionCanary = "sk_nativeFixtureOnlyAbcdefghijklmnop";
const expectedTurns = [];
const workspaceControls = new Map();
let harness, stage = "prerequisites";
try {
  check(process.argv.length === 4, "EXPECTED_INSTALLED_PACKAGE_AND_CODEX_PATHS");
  harness = await createNativeHarness({ packageRoot: process.argv[2], codexCommand: process.argv[3] });
  stage = "installed plugin setup";
  const status = await harness.setup();
  check(harness.modelRequests.length === 0 && harness.memoryRequests.length === 0, "SETUP_MADE_MEMORY_OR_MODEL_REQUESTS");
  report.codexVersion = harness.codexVersion;
  report.checks.push("real Codex, installed plugin, trusted Hooks and Backend ready");

  stage = "native first turn and filtering";
  const ordinaryPrompt = "第一段 🧪：Explain why parser input must be validated before use.\n\n第二段：Keep this middle requirement intact, including café and 日本語.\n\n第三段：Finish with the boundary between parsing and interpretation.";
  const firstPrompt = ordinaryPrompt + (profile === "probe" ? ` Synthetic credential: ${redactionCanary}` : "");
  const expectedFirstPrompt = firstPrompt.replaceAll(redactionCanary, "[REDACTED:API_KEY]");
  const firstAnswer = "第一段：Validate parser input before interpreting it.\n\n第二段 🧪：Preserve every required field and Unicode value such as café and 日本語.\n\n第三段：Reject incomplete input at the parser boundary.";
  workspaceControls.set(basename(harness.workspace), [firstPrompt, firstAnswer]);
  const first = await turn({ prompt: firstPrompt, expectedPrompt: expectedFirstPrompt, answer: firstAnswer,
    steps: [(_body, response) => sendResponses(response, { output: [
      { type: "reasoning", id: "reasoning-fixture", summary: [{ type: "summary_text", text: reasoningCanary }] },
      message(commentaryCanary, "commentary"), message(firstAnswer),
    ] })] });
  check(inputText(harness.modelRequests[0].body).includes("MemoraX Code reminder:"), "NATIVE_HOOK_REMINDER_NOT_IN_MODEL_CONTEXT");
  report.checks.push("native SessionStart/UserPromptSubmit/Stop chain preserves complete selected multi-paragraph Unicode text");

  if (profile === "full") {
    stage = "native resume and tool-output filtering";
    await turn({ sessionId: first, prompt: "Continue the parser lesson after checking a local marker.",
      answer: "The resumed parser conversation retains its original scope.", steps: [
        (body, response) => sendResponses(response, { output: [shellCall(body,
          nodeCommand(["-e", `process.stdout.write(${JSON.stringify(toolCanary)})`]), "filter-tool")] }),
        (body, response) => {
          check(inputText(body).includes(toolCanary), "NATIVE_TOOL_RESULT_NOT_RETURNED_TO_MODEL");
          sendResponses(response, { output: [message("The resumed parser conversation retains its original scope.")] });
        },
      ] });
    report.checks.push("exec resume keeps the native session and preserves selected content");

    stage = "native sensitive-content filtering";
    await turn({ sessionId: first, prompt: `Keep the parser lesson. Test credential: ${redactionCanary}`,
      expectedPrompt: "Keep the parser lesson. Test credential: [REDACTED:API_KEY]",
      answer: "Keep credentials outside source files." });
    report.checks.push("synthetic credential is redacted before outgoing automatic Add");

    stage = "second native session and workspace isolation";
    const secondWorkspace = join(harness.root, "project-beta");
    await mkdir(secondWorkspace);
    const secondPrompt = "Describe the separate workspace invariant.";
    const secondAnswer = "This answer belongs only to the separate workspace.";
    workspaceControls.set(basename(secondWorkspace), [secondPrompt, secondAnswer]);
    const second = await turn({ cwd: secondWorkspace, prompt: secondPrompt, answer: secondAnswer });
    check(second !== first, "NATIVE_SESSIONS_NOT_DISTINCT");
    report.checks.push("new native session uses a distinct workspace scope");

    stage = "direct installed memory commands";
    const directQuery = "Parser validation: which boundary was established?";
    const directMemory = "Validate parser input before interpreting structured data.";
    const directReason = "Preserve the parser validation invariant.";
    const beforeDirect = harness.memoryRequests.length;
    const searched = JSON.parse((await harness.runMemory(["search", "--query", directQuery, "--session-id", first, "--json"])).stdout);
    assertSearchResult(searched, { query: directQuery, memory: searchResult });
    const searchedText = await harness.runMemory(["search", "--query", directQuery, "--session-id", first]);
    check(searchedText.stdout.trim() === expectedSearchAnswer(searchResult), "NATIVE_SEARCH_DEFAULT_OUTPUT_MISMATCH");
    const added = JSON.parse((await harness.runMemory(["add", "--memory", directMemory, "--type", "procedural",
      "--reason", directReason, "--session-id", first, "--json"])).stdout);
    check(added.ok === true && added.receipt?.accepted === true, "DIRECT_ADD_NOT_ACCEPTED");
    for (const result of [searched, added]) check(result.baseUserId === fixtureUser
      && result.effectiveUserId === `${fixtureUser}@${basename(harness.workspace)}`
      && result.workspace === basename(harness.workspace) && result.scopeKind === "local-directory"
      && result.workspaceScope === "bound", "DIRECT_MEMORY_SCOPE_RESULT_MISMATCH");
    check(harness.memoryRequests.length === beforeDirect + 3, "DIRECT_MEMORY_REQUEST_COUNT_MISMATCH");
    verifyExplicitRequest(harness.memoryRequests[beforeDirect], { operation: "search", value: directQuery });
    verifyExplicitRequest(harness.memoryRequests[beforeDirect + 1], { operation: "search", value: directQuery });
    verifyExplicitRequest(harness.memoryRequests[beforeDirect + 2], { operation: "add", value: directMemory, reason: directReason, sessionId: first });
    report.checks.push("direct installed Search validates answer, items, receipt and default text; each CLI invocation issues one scoped request");
  }

  if (profile === "full" || includeRepoMemory) {
    stage = "installed background launcher shared global configuration";
    report.backgroundGlobalConfiguration = await verifyBackgroundGlobalConfiguration();
    report.checks.push("installed Repo Memory launcher and foreground both use the configured global model and provider");

  }

  const skillRoot = join(status.codexAdapter.codexSkills.rootPath, "memorax-code");
  const installedManifest = JSON.parse(await readFile(join(skillRoot, "..", "..", ".codex-plugin", "plugin.json"), "utf8"));
  check(installedManifest.name === "memorax-code-codex-adapter", "NATIVE_SKILL_PLUGIN_IDENTITY_MISMATCH");
  const skillName = `${installedManifest.name}:memorax-code`;
  report.skillInvocation = `$${skillName}`;
  for (const operation of ["search", "add"]) {
    stage = `native Skill ${operation}`;
    const reference = join(skillRoot, "references", `memorax-${operation}.md`);
    const referenceText = await readFile(reference, "utf8");
    const executable = assertSkillReferenceContract(referenceText, operation, process.platform);
    const query = "Native Skill parser validation: which invariant applies?";
    const memory = "The native Skill preserves parser validation before interpretation.";
    const reason = "Keep the verified parser validation lesson.";
    const args = operation === "search" ? ["search", "--query", query, "--json"]
      : ["add", "--memory", memory, "--type", "procedural", "--reason", reason, "--json"];
    const command = shellCommand([executable, ...args]);
    const before = harness.memoryRequests.length;
    const prompt = `$${skillName} Use coding memory ${operation} for the parser validation lesson.`;
    const answer = `Native Skill ${operation} completed through the installed memory CLI.`;
    await turn({ sessionId: first, prompt, answer, kind: `skill-${operation}`, extraMemoryRequests: 1, steps: [
      (body, response) => {
        check(inputText(body).includes("# MemoraX Code") && inputText(body).includes("## Authority Router"), "NATIVE_SKILL_NOT_LOADED");
        sendResponses(response, { output: [shellCall(body, nodeCommand(["-e",
          'process.stdout.write(require("node:fs").readFileSync(process.argv[1], "utf8")); console.log("\\nNATIVE_SKILL_SESSION=" + JSON.stringify({ thread: process.env.CODEX_THREAD_ID ?? null, memoryCli: process.env.MEMORAX_CODE_MEMORY_CLI_SESSION_ID ?? null, memorax: process.env.MEMORAX_CODE_MEMORAX_SESSION_ID ?? null }));', reference]), `read-${operation}`)] });
      },
      (body, response) => {
        check(inputText(body).includes(referenceText.split("\n")[0])
          && inputText(body).includes(referenceText.trim().split("\n").at(-1)), "NATIVE_SKILL_REFERENCE_NOT_READ");
        const result = body.input.filter((item) => item.type === "function_call_output" && item.call_id === `read-${operation}`);
        check(result.length === 1 && typeof result[0].output === "string", "NATIVE_SKILL_REFERENCE_TOOL_RESULT_MISSING");
        const sessions = result[0].output.split(/\r?\n/).filter((line) => line.startsWith("NATIVE_SKILL_SESSION="));
        check(sessions.length === 1, "NATIVE_SKILL_SESSION_ENV_MISSING");
        const session = JSON.parse(sessions[0].slice("NATIVE_SKILL_SESSION=".length));
        check(session.thread === first && session.memoryCli === null && session.memorax === null, "NATIVE_SKILL_SESSION_ENV_MISMATCH");
        sendResponses(response, { output: [shellCall(body, command, `memory-${operation}`)] });
      },
      (body, response) => {
        const result = toolJsonResult(body, `memory-${operation}`);
        if (operation === "search") assertSearchResult(result, { query, memory: searchResult });
        else check(result.ok === true && result.action === "memory.add" && result.receipt?.accepted === true,
          "NATIVE_SKILL_MEMORY_RESULT_MISSING");
        sendResponses(response, { output: [message(answer)] });
      },
    ] });
    const request = harness.memoryRequests[before];
    // CODEX_THREAD_ID binds native scope. Without a CLI session override, Add uses the documented CLI session.
    verifyExplicitRequest(request, { operation, value: operation === "search" ? query : memory, reason, sessionId: "memorax-cli" });
    report.checks.push(`scripted Skill ${operation}: loaded router, validated installed reference executable, ran that executable on PATH and validated CLI result`);
  }

  stage = "native identities, selected content coverage and outbound fixture checks";
  await verifyNativeRollouts();
  check(harness.serverErrors.length === 0, "LOCAL_RECEIVER_REPORTED_FAILURE");
  check(harness.modelRequests.length === (profile === "probe" ? 7 : 11), "UNEXPECTED_NATIVE_MODEL_REQUEST_COUNT");
  check(harness.memoryRequests.length === (profile === "probe" ? 5 : 11), "UNEXPECTED_TOTAL_MEMORY_REQUEST_COUNT");
  check(harness.memoryRequests.filter((request) => request.path === "/v1/memories/search").length === (profile === "probe" ? 1 : 3), "UNEXPECTED_AUTOMATIC_SEARCH");
  for (const request of harness.memoryRequests) {
    check(request.authorization === `Token ${fixtureKey}`, "MEMORY_AUTHORIZATION_MISMATCH");
    const payload = JSON.stringify(request.body);
    for (const excluded of [fixtureKey, redactionCanary]) {
      check(!payload.includes(excluded), "SENSITIVE_FIXTURE_ENTERED_MEMORY_PAYLOAD");
    }
    check(!payload.includes(reasoningCanary), "REASONING_FIXTURE_ENTERED_MEMORY_PAYLOAD");
    if (Array.isArray(request.body.messages)) {
      const workspace = request.body.metadata?.memorax_code_workspace;
      check(workspaceControls.has(workspace), "NATIVE_OUTBOUND_WORKSPACE_UNKNOWN");
      const foreign = [...workspaceControls].filter(([name]) => name !== workspace).flatMap(([, fragments]) => fragments);
      assertNoForeignContent(request.body.messages, foreign);
      if (request.body.coding_context) {
        const context = JSON.stringify(request.body.coding_context);
        for (const fragment of foreign) check(!context.includes(JSON.stringify(fragment).slice(1, -1)), "NATIVE_FOREIGN_CONTENT");
      }
    }
  }
  report.checks.push("all outgoing messages, including additional context, exclude the other workspace's unique fixture text");
  // Additional content describes QA messages, not the separate archive attachment.
  const outbound = JSON.stringify(harness.memoryRequests.map((request) => request.body.messages));
  report.additionalContent = { syntheticSourcePathIncluded: outbound.includes(harness.root),
    reasoningFixtureIncluded: outbound.includes(reasoningCanary), commentaryFixtureIncluded: outbound.includes(commentaryCanary),
    toolFixtureIncluded: outbound.includes(toolCanary) };
  report.status = "PASS";
  report.nativeSessions = profile === "probe" ? 1 : 2;
  report.nativeTurns = expectedTurns.length;
  report.mainChainModelRequests = harness.modelRequests.length;
  report.modelRequests = harness.modelRequests.length + (profile === "full" || includeRepoMemory ? 2 : 0);
  report.memoryRequests = { automaticAdd: expectedTurns.length, explicitAdd: profile === "probe" ? 1 : 2, explicitSearch: profile === "probe" ? 1 : 3 };
  report.skillExecutionMode = "scripted model commands; natural-language instruction following is not evaluated";
  report.explicitMemoryScope = { requestsValidated: profile === "probe" ? 2 : 5, scope: "workspace-name.v1", searchSessionField: "absent",
    directAddSessionSource: "--session-id", nativeSkillScopeSource: "CODEX_THREAD_ID", nativeSkillAddSessionSource: "memorax-cli default" };
  report.model = fixtureModel;
  report.provider = "local_native";
} catch (error) {
  report.stage = stage;
  report.error = error.nativeCode ?? "NATIVE_CHECK_FAILED_PRIVATE_OUTPUT_SUPPRESSED";
  if (Number.isInteger(error.code)) report.commandExitCode = error.code;
  if (harness) {
    report.observedModelRequests = harness.modelRequests.length;
    report.observedMemoryRequests = harness.memoryRequests.length;
    report.receiverErrors = harness.serverErrors;
  }
} finally {
  try { await harness?.close(); report.cleanup = "PASS"; }
  catch (error) { report.status = "FAIL"; report.cleanup = error.nativeCode ?? "NATIVE_CLEANUP_FAILED"; }
}
writeSuiteReceipt("codex-native-check", report);
console.log(JSON.stringify(report, null, 2));
if (report.status !== "PASS") process.exitCode = 1;

async function turn({ prompt, answer, sessionId, cwd = harness.workspace, expectedPrompt = prompt, kind = "ordinary", extraMemoryRequests = 0,
  steps = [(_body, response) => sendResponses(response, { output: [message(answer)] })] }) {
  let step = 0;
  const beforeMemory = harness.memoryRequests.length;
  harness.setModelHandler(async (body, response) => {
    check(body.model === fixtureModel, "NATIVE_MODEL_SUBSTITUTION");
    check(step < steps.length, "UNEXPECTED_NATIVE_MODEL_CONTINUATION");
    await steps[step++](body, response);
  });
  const args = ["exec", ...(sessionId ? ["resume"] : []), "--strict-config", "--ignore-rules",
    "--skip-git-repo-check", "--json", ...(sessionId ? [sessionId] : []), prompt];
  const output = await harness.runCodex(args, { cwd });
  const events = output.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  check(!events.some((event) => ["error", "turn.failed"].includes(event.type)
    || event.item?.type === "error"), "NATIVE_TURN_REPORTED_ERROR");
  const threads = events.filter((event) => event.type === "thread.started");
  const completed = events.filter((event) => event.type === "turn.completed");
  const messages = events.filter((event) => event.type === "item.completed" && event.item?.type === "agent_message");
  check(threads.length === 1 && completed.length === 1, "NATIVE_TURN_RESULT_MISMATCH");
  assertCompleteText(messages.at(-1)?.item.text, answer, "NATIVE_FINAL_CONTENT_INCOMPLETE");
  check(step === steps.length, "NATIVE_MODEL_STEPS_NOT_EXERCISED");
  const nativeSession = threads[0].thread_id;
  check(typeof nativeSession === "string" && (!sessionId || sessionId === nativeSession), "NATIVE_RESUME_SESSION_MISMATCH");
  await waitFor(() => harness.memoryRequests.length >= beforeMemory + 1 + extraMemoryRequests, "NATIVE_STOP_DID_NOT_WRITE_BACK");
  check(harness.memoryRequests.length === beforeMemory + 1 + extraMemoryRequests, "NATIVE_TURN_MEMORY_REQUEST_COUNT_MISMATCH");
  const automatic = harness.memoryRequests.slice(beforeMemory).filter((request) => request.body.metadata?.idempotency_key?.startsWith("automatic:codex:"));
  check(automatic.length === 1, "EXPECTED_ONE_AUTOMATIC_ADD_PER_NATIVE_TURN");
  const body = automatic[0].body;
  assertWritebackMessages(body.messages);
  check(body.session_id === nativeSession && body.metadata.memorax_code_session_id === nativeSession, "NATIVE_WRITEBACK_SESSION_MISMATCH");
  check(body.user_id === `${fixtureUser}@${basename(cwd)}` && body.metadata.memorax_code_workspace === basename(cwd)
    && body.metadata.memorax_code_memory_scope === "workspace-name.v1", "NATIVE_WRITEBACK_SCOPE_MISMATCH");
  const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
  check(body.content_type === "auto" && body.mode === "default",
    "NATIVE_WRITEBACK_ROUTE_MISMATCH");
  const context = body.coding_context;
  check(context?.schema_version === 1 && context.redaction_version === 1
    && context.client === "codex" && context.session_id === nativeSession, "NATIVE_CODING_CONTEXT_IDENTITY_MISMATCH");
  check(typeof context.batch_id === "string" && /^[0-9a-f]{64}$/.test(context.batch_id), "NATIVE_CODING_CONTEXT_BATCH_ID_INVALID");
  check(Array.isArray(context.turns) && context.turns.length === 1
    && typeof context.turns[0]?.turn_id === "string" && context.turns[0].turn_id.length > 0, "NATIVE_CODING_CONTEXT_TURNS_INVALID");
  check(Array.isArray(context.items) && context.items.length === context.turns[0].item_count && context.items.length >= 2,
    "NATIVE_CODING_CONTEXT_ITEMS_INVALID");
  check(context.items.some((item) => item?.type === "message" && item.role === "user")
    && context.items.some((item) => item?.type === "message" && item.role === "assistant" && item.phase === "final_answer"),
    "NATIVE_CODING_CONTEXT_MESSAGES_MISSING");
  check(body.metadata.idempotency_key === `automatic:codex:${hash(body.user_id)}:${nativeSession}:${hash(body.messages[0].content)}:${hash(body.messages[1].content)}:auto:turn:${hash(body.coding_context.turns[0].turn_id)}`,
    "NATIVE_WRITEBACK_IDEMPOTENCY_MISMATCH");
  expectedTurns.push({ sessionId: nativeSession, prompt, expectedPrompt, answer, cwd, body, kind });
  return nativeSession;
}

function verifyExplicitRequest(request, { operation, value, reason, sessionId }) {
  check(request.method === "POST" && request.path === `/v1/memories/${operation}`
    && request.authorization === `Token ${fixtureKey}`, "EXPLICIT_MEMORY_TRANSPORT_MISMATCH");
  const body = request.body;
  check(!Object.hasOwn(body, "coding_context"), "EXPLICIT_MEMORY_CODING_CONTEXT_PRESENT");
  check(body.user_id === `${fixtureUser}@${basename(harness.workspace)}`, "EXPLICIT_MEMORY_SCOPE_MISMATCH");
  if (operation === "search") {
    check(body.query === value && !Object.hasOwn(body, "session_id") && !Object.hasOwn(body, "metadata"), "EXPLICIT_SEARCH_PAYLOAD_MISMATCH");
    return;
  }
  check(body.session_id === sessionId && body.metadata?.memorax_code_session_id === sessionId,
    "EXPLICIT_ADD_SESSION_MISMATCH");
  check(body.metadata.memorax_code_base_user_id === fixtureUser
    && body.metadata.memorax_code_workspace === basename(harness.workspace)
    && body.metadata.memorax_code_memory_scope === "workspace-name.v1"
    && !Object.hasOwn(body.metadata, "memorax_code_branch_id"), "EXPLICIT_ADD_SCOPE_METADATA_MISMATCH");
  check(JSON.stringify(body.messages?.map(({ role, content }) => ({ role, content })))
    === JSON.stringify([{ role: "user", content: value }]), "EXPLICIT_ADD_CONTENT_MISMATCH");
  const hash = createHash("sha256").update(`procedural\n${reason}\n${value}`).digest("hex").slice(0, 16);
  check(body.metadata.idempotency_key === `memory-cli:${sessionId}:${hash}`
    && body.metadata.source_detail === "memorax_code_memory_cli" && body.metadata.memory_type === "procedural"
    && body.metadata.memorax_code_memory_reason === reason, "EXPLICIT_ADD_METADATA_MISMATCH");
}

async function verifyNativeRollouts() {
  const paths = (await readdir(join(harness.codexHome, "sessions"), { recursive: true })).filter((path) => path.endsWith(".jsonl"));
  check(paths.length === (profile === "probe" ? 1 : 2), "NATIVE_ROLLOUT_COUNT_MISMATCH");
  const turnIds = new Set();
  for (const path of paths) {
    const records = (await readFile(join(harness.codexHome, "sessions", path), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
    const meta = records.find((record) => record.type === "session_meta")?.payload;
    check(meta?.model_provider === "local_native" && meta.cli_version === harness.codexVersion, "NATIVE_ROLLOUT_PROVIDER_MISMATCH");
    const expected = expectedTurns.filter((turn) => turn.sessionId === meta.id);
    const starts = records.filter((record) => record.type === "event_msg" && record.payload.type === "task_started");
    check(starts.length === expected.length, "NATIVE_ROLLOUT_TURN_COUNT_MISMATCH");
    for (const start of starts) { check(typeof start.payload.turn_id === "string", "NATIVE_TURN_ID_MISSING"); turnIds.add(start.payload.turn_id); }
    const workspaces = await Promise.all(expected.map((turn) => realpath(turn.cwd)));
    for (const context of records.filter((record) => record.type === "turn_context")) {
      check(context.payload.model === fixtureModel && workspaces.includes(await realpath(context.payload.cwd)), "NATIVE_ROLLOUT_CONTEXT_MISMATCH");
    }
    for (const [index, turn] of expected.entries()) {
      check(turn.body.coding_context.turns[0].turn_id === starts[index].payload.turn_id, "NATIVE_CODING_CONTEXT_TURN_MISMATCH");
      const selected = selectNativeTurnContent(records, { sessionId: turn.sessionId, turnId: starts[index].payload.turn_id });
      if (turn.kind === "ordinary") assertCompleteText(selected.user.content, turn.prompt, "NATIVE_SUBMITTED_PROMPT_INCOMPLETE");
      assertCompleteText(selected.assistant.content, turn.answer, "NATIVE_FIXTURE_ANSWER_INCOMPLETE");
      const fixture = { apiKey: redactionCanary, paths: [harness.root, harness.packageRoot] };
      const sentUser = turn.body.messages[0].content;
      const userCoverage = turn.kind === "ordinary"
        ? assertCompleteText(sentUser, redactExpectedFixtureText(selected.user.content, fixture), "NATIVE_SELECTED_USER_CONTENT_INCOMPLETE")
        : assertSkillWritebackText(sentUser, selected.user.content, fixture);
      const assistantCoverage = assertCompleteText(turn.body.messages[1].content, selected.assistant.content, "NATIVE_SELECTED_ASSISTANT_CONTENT_INCOMPLETE");
      check(turn.body.messages[0].timestamp === selected.user.timestamp
        && selected.assistant.timestamps.includes(turn.body.messages[1].timestamp), "NATIVE_MESSAGE_TIMESTAMP_MISMATCH");
      const timeSources = turn.body.metadata.memorax_code_timestamp_sources;
      check(Array.isArray(timeSources) && timeSources.length === turn.body.messages.length
        && timeSources[0] === "native" && timeSources[1] === "native"
        && timeSources.every((source) => ["native", "observed", "unspecified"].includes(source)), "NATIVE_MESSAGE_TIME_AUTHORITY_MISMATCH");
      const originalUserPromptIncluded = turn.body.messages.some((message) => {
        if (message.role !== "user") return false;
        try { assertCompleteText(message.content, turn.expectedPrompt); return true; } catch { return false; }
      });
      report.contentChecks.push({ case: turn.kind, userSource: selected.user.source, assistantSource: selected.assistant.source,
        selectedUserChars: Array.from(selected.user.content.trim()).length, sentUserChars: Array.from(sentUser).length,
        userRequiredFragments: userCoverage.requiredFragments, assistantRequiredFragments: assistantCoverage.requiredFragments,
        selectedContentComplete: !userCoverage.truncated, userContentTruncated: userCoverage.truncated ?? false, originalUserPromptIncluded,
        additionalContentObserved: userCoverage.additionalContentObserved || assistantCoverage.additionalContentObserved || turn.body.messages.length > 2 });
    }
  }
  check(turnIds.size === expectedTurns.length, "NATIVE_TURN_IDS_NOT_DISTINCT");
}

async function verifyBackgroundGlobalConfiguration() {
  const background = await createNativeHarness({ packageRoot: harness.packageRoot, codexCommand: harness.codexCommand,
    label: "inheritance", writeback: false });
  const ownedPids = new Set();
  const jobsRoot = join(background.stateHome, "repo-memory-jobs");
  const repository = await realpath(background.workspace);
  const received = { foreground: 0, background: 0 };
  async function jobs() {
    const files = await readdir(jobsRoot, { recursive: true }).catch((error) => {
      if (error.code === "ENOENT") return []; throw error;
    });
    const result = [];
    for (const file of files.filter((path) => basename(path) === "job.json")) {
      const job = JSON.parse(await readFile(join(jobsRoot, file), "utf8"));
      check(job.repo === repository && job.runner === "codex" && job.jobId === basename(dirname(file)),
        "BACKGROUND_JOB_AUTHORITY_MISMATCH");
      for (const pid of [job.workerPid, job.childPid]) if (Number.isInteger(pid) && pid > 0) ownedPids.add(pid);
      result.push(job);
    }
    return result;
  }
  try {
    const gitName = process.platform === "win32" ? "git.exe" : "git";
    const gitCandidates = (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((path) => join(path, gitName));
    let gitCommand;
    for (const path of gitCandidates) if (await stat(path).then((info) => info.isFile(), () => false)) { gitCommand = path; break; }
    check(gitCommand, "BACKGROUND_FIXTURE_REQUIRES_GIT");
    background.env.PATH += `${delimiter}${dirname(gitCommand)}`;
    Object.assign(background.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(background.home, "missing-git-config"),
      MEMORAX_CODE_REPO_MEMORY_JOB_TIMEOUT_MS: "20000", MEMORAX_CODE_REPO_MEMORY_JOB_KILL_GRACE_MS: "1000" });
    const git = (args) => promisify(execFile)(gitCommand, args, { cwd: repository, env: background.env, timeout: 10_000, windowsHide: true });
    await git(["init", "--quiet"]);
    await git(["-c", "user.name=Native Fixture", "-c", "user.email=native@example.invalid", "commit", "--allow-empty",
      "--no-gpg-sign", "--quiet", "-m", "test: native model inheritance fixture"]);
    await git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    await git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    const snapshotHead = (await git(["rev-parse", "HEAD"])).stdout.trim();
    await background.setup();
    background.setModelHandler((body, response) => {
      check(body.model === fixtureModel, "BACKGROUND_MODEL_SUBSTITUTION");
      const kind = inputText(body).includes("This invocation is the authorized background repo-memory worker.") ? "background" : "foreground";
      received[kind] += 1;
      check(received[kind] === 1, "UNEXPECTED_BACKGROUND_MODEL_CONTINUATION");
      sendResponses(response, { output: [message(kind === "background" ? "BACKGROUND_MODEL_INHERITANCE_ONLY" : "FOREGROUND_MODEL_INHERITANCE_ONLY")] });
    });
    const foreground = await background.runCodex(["exec", "--strict-config", "--ignore-rules", "--json",
      "Check the current repository model inheritance fixture."]);
    const events = foreground.stdout.trim().split(/\r?\n/).map(JSON.parse);
    const foregroundId = events.find((event) => event.type === "thread.started")?.thread_id;
    check(foregroundId && events.some((event) => event.type === "turn.completed"), "BACKGROUND_FOREGROUND_TURN_FAILED");
    await waitFor(async () => {
      const observed = await jobs();
      return observed.length === 1 && ["failed", "succeeded"].includes(observed[0].status);
    }, "BACKGROUND_JOB_DID_NOT_FINISH", 40_000);
    const [job] = await jobs();
    check(job.snapshotHead === snapshotHead && job.sharedSnapshot?.head === snapshotHead
      && job.sharedSnapshot.ref === "refs/remotes/origin/main" && job.sharedSnapshot.baseHead === null,
    "BACKGROUND_SHARED_SNAPSHOT_MISMATCH");
    const sourceRepo = join(await realpath(jobsRoot), job.jobId, "source");
    const failureReasons = ["snapshot_prepare_failed", "startup_ownership_lost", "worker_start_failed", "worker_interrupted",
      "codex_timeout", "codex_spawn_failed", "codex_exit_nonzero", "final_message_missing", "snapshot_changed",
      "artifact_validation_failed", "profile_head_mismatch", "job_ownership_lost", "shared_publication_rejected"];
    report.backgroundGlobalConfiguration = {
      status: "FAIL", foregroundRequests: received.foreground, backgroundRequests: received.background,
      jobStatus: job.status, failureReason: failureReasons.includes(job.failureReason) ? job.failureReason : "other",
      exitCode: Number.isSafeInteger(job.exitCode) ? job.exitCode : null,
      validationExitCode: Number.isSafeInteger(job.validationExitCode) ? job.validationExitCode : null,
    };
    check(job.status === "failed" && job.failureReason === "artifact_validation_failed" && job.exitCode === 0,
      "BACKGROUND_NOOP_JOB_RESULT_MISMATCH");
    check(typeof job.prompt === "string" && job.prompt === job.command?.at(-1), "BACKGROUND_JOB_PROMPT_MISSING");
    check(received.foreground === 1 && received.background === 1 && background.modelRequests.length === 2,
      "BACKGROUND_REQUEST_EVIDENCE_MISSING");
    check(background.memoryRequests.length === 0 && background.serverErrors.length === 0, "BACKGROUND_UNEXPECTED_MEMORY_OR_RECEIVER_ACTIVITY");
    const files = (await readdir(join(background.codexHome, "sessions"), { recursive: true })).filter((path) => path.endsWith(".jsonl"));
    check(files.length === 2, "BACKGROUND_NATIVE_SESSION_COUNT_MISMATCH");
    const ids = new Set();
    const observedPermissions = {};
    let workerObserved = false;
    let workerContent;
    for (const file of files) {
      const records = (await readFile(join(background.codexHome, "sessions", file), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
      const metadata = records.find((record) => record.type === "session_meta")?.payload;
      check(metadata?.model_provider === "local_native" && metadata.cli_version === background.codexVersion, "BACKGROUND_NATIVE_PROVIDER_MISMATCH");
      ids.add(metadata.id);
      const contexts = records.filter((record) => record.type === "turn_context");
      check(contexts.length >= 1, "BACKGROUND_NATIVE_CONTEXT_MISSING");
      // The worker removes its checkout; canonicalize its surviving parent to retain path-alias checks.
      const expectedCwd = metadata.id === foregroundId ? repository : sourceRepo;
      for (const context of contexts) {
        check(context.payload.model === fixtureModel && typeof context.payload.cwd === "string", "BACKGROUND_NATIVE_CONTEXT_MISMATCH");
        const actualCwd = metadata.id === foregroundId ? await realpath(context.payload.cwd)
          : join(await realpath(dirname(context.payload.cwd)), basename(context.payload.cwd));
        check(actualCwd === expectedCwd, "BACKGROUND_NATIVE_CONTEXT_MISMATCH");
      }
      observedPermissions[metadata.id === foregroundId ? "foreground" : "background"] = contexts.map(({ payload }) => {
        check(["untrusted", "on-failure", "on-request", "never"].includes(payload.approval_policy), "BACKGROUND_NATIVE_APPROVAL_POLICY_UNSUPPORTED");
        const sandbox = payload.sandbox_policy;
        check(["danger-full-access", "read-only", "workspace-write", "external-sandbox"].includes(sandbox?.type),
          "BACKGROUND_NATIVE_SANDBOX_POLICY_UNSUPPORTED");
        const network = sandbox.network_access;
        check(network === undefined || typeof network === "boolean" || ["enabled", "restricted"].includes(network),
          "BACKGROUND_NATIVE_NETWORK_POLICY_UNSUPPORTED");
        return { approval_policy: payload.approval_policy,
          sandbox_policy: { type: sandbox.type, ...(network === undefined ? {} : { network_access: network }) } };
      });
      if (metadata.id !== foregroundId) {
        const starts = records.filter((record) => record.type === "event_msg" && record.payload.type === "task_started");
        check(starts.length === 1 && typeof starts[0].payload.turn_id === "string", "BACKGROUND_NATIVE_WORKER_TURN_MISSING");
        const selected = selectNativeTurnContent(records, { sessionId: metadata.id, turnId: starts[0].payload.turn_id });
        const coverage = assertCompleteText(selected.user.content, job.prompt, "BACKGROUND_NATIVE_WORKER_PROMPT_INCOMPLETE");
        workerObserved = true;
        workerContent = { source: selected.user.source, completeJobPromptIncluded: true,
          additionalContentObserved: coverage.additionalContentObserved };
      }
    }
    check(ids.size === 2 && ids.has(foregroundId) && workerObserved, "BACKGROUND_NATIVE_WORKER_IDENTITY_MISSING");
    await waitFor(() => [...ownedPids].every((pid) => !processAlive(pid)), "BACKGROUND_PROCESS_REMAINS");
    return { status: "PASS", codexVersion: background.codexVersion, model: fixtureModel, provider: "local_native", foregroundRequests: 1, backgroundRequests: 1,
      distinctNativeSessions: 2, jobStatus: "failed", expectedFailure: "artifact_validation_failed",
      repoMemoryBuildValidated: false, modelOverrideInheritanceValidated: false,
      permissionInheritanceValidated: false, observedPermissions, workerContent };
  } finally {
    await jobs().catch(() => {});
    for (const pid of ownedPids) if (processAlive(pid)) {
      await stopNativeProcessTree({ pid, kill: () => process.kill(pid, "SIGKILL") }, background.env);
    }
    await background.close();
  }
}
function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

function message(text, phase = "final_answer") {
  return { type: "message", role: "assistant", phase, content: [{ type: "output_text", text }] };
}
function shellQuote(value) {
  return process.platform === "win32" ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`;
}
function nodeCommand(args) {
  return shellCommand([process.execPath, ...args]);
}
function shellCommand(args) {
  return `${process.platform === "win32" ? "& " : ""}${args.map(shellQuote).join(" ")}`;
}
function toolJsonResult(body, callId) {
  const results = body.input.filter((item) => item.type === "function_call_output" && item.call_id === callId);
  check(results.length === 1 && typeof results[0].output === "string", "NATIVE_SKILL_CLI_TOOL_RESULT_MISSING");
  const output = results[0].output;
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  check(start >= 0 && end > start, "NATIVE_SKILL_CLI_RESULT_JSON_MISSING");
  try { return JSON.parse(output.slice(start, end + 1)); }
  catch { check(false, "NATIVE_SKILL_CLI_RESULT_JSON_INVALID"); }
}
function shellCall(body, command, callId) {
  const tools = body.tools.flatMap((tool) => tool.type === "namespace"
    ? tool.tools.map((nested) => ({ ...nested, namespace: tool.name })) : [tool]);
  const tool = tools.find((entry) => entry.name === "exec_command") ?? tools.find((entry) => entry.name === "shell_command");
  check(tool, "NATIVE_SHELL_TOOL_NOT_AVAILABLE");
  return { type: "function_call", call_id: callId, name: tool.name, ...(tool.namespace ? { namespace: tool.namespace } : {}),
    arguments: JSON.stringify(tool.name === "exec_command" ? { cmd: command, max_output_tokens: 15000 } : { command, timeout_ms: 15000 }) };
}
function inputText(body) {
  const text = [];
  function visit(value) {
    if (typeof value === "string") {
      text.push(value);
      if (value.startsWith("{") || value.startsWith("[")) { try { visit(JSON.parse(value)); } catch {} }
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") Object.values(value).forEach(visit);
  }
  visit(body.input); visit(body.instructions);
  return text.join("\n");
}
