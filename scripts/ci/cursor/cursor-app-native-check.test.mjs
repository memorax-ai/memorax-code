import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createContext, isContext, runInNewContext } from "node:vm";
import { collectCursorAppBackendDiagnostics, collectCursorAppShellDiagnostics, collectCursorAppStopDiagnostics, collectCursorAppSubmissionDiagnostics, createCursorAppDriverDiagnostics } from "./cursor-app-diagnostics.mjs";
import { collectCursorAppHookTiming, projectCursorAppHookTiming, collectCursorAppSessionHookDiagnostics, projectCursorAppSessionHookDiagnostics,
  projectCursorAppHookReadinessFailure, projectCursorAppHookTimeline } from "./cursor-app-hook-diagnostics.mjs";
import { collectCursorAppSkillHookContext } from "./cursor-app-hook-context.mjs";
import { classifyCursorAppExecution, collectCursorAppNativeReport } from "./cursor-app-report.mjs";

const source = (await readFile(new URL("./cursor-app-native-check.mjs", import.meta.url), "utf8")).replaceAll("\r\n", "\n");
const privateCanary = "private-content-path-token-canary";
function check(value, code) { if (!value) throw Object.assign(new Error(code), { code }); }
function nativeContext(context) {
  return { check, Buffer, basename, dirname, join, once, createCursorAppDriverDiagnostics, collectCursorAppSkillHookContext, projectCursorAppHookTiming, collectCursorAppSubmissionDiagnostics,
    process: { platform: "darwin" }, appLaunch: 0, readyHookSessions: new Map(), activeHookTiming: undefined, appStartedAt: 0, userData: undefined,
    bounded: promise => promise, collectCursorAppSessionHookDiagnostics, projectCursorAppHookReadinessFailure,
    safeCode: error => /^CURSOR_(?:APP|AGENT|MOCK)_[A-Z0-9_]+$/.test(error?.code) ? error.code : "CURSOR_APP_CHECK_FAILED",
    hookConfigObserver: { snapshot: () => [] }, recordHookConfig() {}, checkpointReport() {}, beginHookTiming() {}, markHookSubmit() {}, markTimeline() {}, async observeHookTiming() {}, finishHookTiming() {}, async waitForHookReady() {}, async recordSubmissionFailure() {}, ...context };
}
function nativeFunction(name, context = {}) {
  const definition = source.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?(?=\\n(?:async )?function )`))?.[0];
  assert.ok(definition, name);
  return runInNewContext(`(${definition})`, isContext(context) ? context : nativeContext(context), { timeout: 100 });
}
// Defines native functions in one context, so they share launch, readiness and timing state as the check does.
function nativeScope(names, context) {
  const scope = createContext(nativeContext(context));
  for (const name of names) scope[name] = nativeFunction(name, scope);
  return scope;
}
function childProcess() {
  return Object.assign(new EventEmitter(), { pid: 201, exitCode: null, signalCode: null,
    stdout: new PassThrough(), stderr: new PassThrough() });
}

test("memory HTTP callback preserves split UTF-8 and rejects oversized or malformed requests", async (t) => {
  const body = source.split("memory = createServer(")[1]?.split("\n  await new Promise((resolve) => memory.listen(")[0].trim();
  assert.ok(body);
  const memoryRequests = [];
  const handler = runInNewContext(`(${body.slice(0, -2)})`, { check, memoryRequests, searchMemory: "synthetic memory" });
  let firstChunk;
  const server = createServer((request, response) => {
    request.once("data", () => firstChunk?.());
    return handler(request, response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const content = "Exact \u4e2d\u6587 \ud83e\uddea content";
  const bytes = Buffer.from(JSON.stringify({ messages: [{ role: "user", content }] }));
  for (const payload of [bytes, Buffer.alloc(1024 * 1024 + 1, "x"), Buffer.from(privateCanary)]) {
    const seen = new Promise((resolve) => { firstChunk = resolve; });
    let request;
    const reply = new Promise((resolve, reject) => {
      request = httpRequest({ host: "127.0.0.1", port: server.address().port, method: "POST",
        path: "/v1/memories/add", agent: false, headers: { authorization: "Token synthetic" } }, async (response) => {
        response.resume();
        await once(response, "end");
        resolve(response.statusCode);
      });
      request.once("error", reject);
    });
    const split = payload === bytes ? bytes.indexOf(Buffer.from("\u4e2d")) + 1 : 16;
    request.write(payload.subarray(0, split));
    await seen;
    request.end(payload.subarray(split));
    assert.equal(await reply, payload === bytes ? 200 : 400);
  }
  assert.equal(memoryRequests[0].body.messages[0].content, content);
  assert.equal(memoryRequests[0].authorization, "Token synthetic");
  assert.ok(memoryRequests.slice(1).every((request) => request.invalid === true));
});

test("candidate commands drain stderr, bound output/time and preserve redacted stop failure evidence", async () => {
  for (const mode of ["success", "failure", "invalid-json", "timeout", "overflow"]) {
    const child = childProcess(), report = {}, kills = [];
    let timer, cleared = false;
    const close = (code, signal = null) => {
      child.exitCode = code; child.signalCode = signal;
      child.stdout.end(); child.stderr.end(); child.emit("close", code, signal);
    };
    child.kill = (signal) => { kills.push(signal); queueMicrotask(() => close(null, signal)); };
    const command = nativeFunction("command", {
      process: { execPath: "/owned/node" }, packageRoot: "/owned/package", root: "/owned", env: {}, report,
      collectCursorAppStopDiagnostics,
      setTimeout(callback, milliseconds) { assert.equal(milliseconds, 30000); timer = callback; return timer; },
      clearTimeout(value) { assert.equal(value, timer); cleared = true; },
      spawn(file, args, options) {
        assert.equal(file, "/owned/node");
        assert.deepEqual(Array.from(args), [join("/owned/package", "bin/memorax-code.mjs"), "stop"]);
        assert.equal(options.shell, undefined);
        queueMicrotask(() => {
          child.stderr.write(privateCanary);
          if (mode === "timeout") return timer();
          if (mode === "overflow") return child.stdout.write("x".repeat(1024 * 1024 + 1));
          child.stdout.write(mode === "invalid-json" ? privateCanary : JSON.stringify({ ok: mode === "success", action: "stop",
            backend: { errorCode: "BACKEND_STOP_TIMEOUT", state: privateCanary } }));
          close(mode === "failure" ? 1 : 0);
        });
        return child;
      },
    });
    if (mode === "success") assert.equal((await command(["stop"], "CURSOR_APP_CANDIDATE_STOP")).ok, true);
    else {
      await assert.rejects(command(["stop"], "CURSOR_APP_CANDIDATE_STOP"), { code: "CURSOR_APP_CANDIDATE_STOP" });
      assert.equal(report.candidateStop.timedOut, mode === "timeout");
      assert.equal(report.candidateStop.outputOverflow, mode === "overflow");
    }
    assert.equal(cleared, true);
    assert.deepEqual(kills, ["timeout", "overflow"].includes(mode) ? ["SIGKILL"] : []);
    assert.equal(JSON.stringify(report).includes(privateCanary), false);
  }
});

test("failure collection reads existing diagnostics without replacing the original failure", async () => {
  const selector = "  const run = repoMemory?.failedRun ?? agent?.runs.at(-1);";
  const body = selector + source.split(selector)[1]?.split("\n}\nfinally {")[0];
  assert.ok(body);
  const run = { conversationId: "11111111-1111-1111-1111-111111111111", requestId: "22222222-2222-2222-2222-222222222222" };
  const identity = { sessionId: run.conversationId, turnId: run.requestId };
  for (const failed of [false, true]) for (const saved of [false, true]) for (const firstFailure of [false, true]) {
    const snapshot = saved ? collectCursorAppSkillHookContext({ run: { ...run,
      inputRequestContext: { hooksAdditionalContext: privateCanary } } }) : undefined;
    const report = { errorCode: "CURSOR_APP_ADD_TIMEOUT", ...(snapshot ? { skillHookContext: snapshot } : {}) };
    await runInNewContext(`(async () => {${body}})()`, { run, report,
      agent: { runs: firstFailure ? [run, { conversationId: privateCanary, requestId: privateCanary }] : [run] },
      repoMemory: firstFailure ? { failedRun: run } : undefined, collectCursorAppSkillHookContext,
      env: { MEMORAX_CODE_HOME: "/owned/state" }, userData: "/owned/app-data", collectCursorAppBackendDiagnostics,
      async collectCursorAppDiagnostics(input) { assert.deepEqual({ ...input }, { home: "/owned/state", ...identity }); return {}; },
      async collectCursorAppHookDiagnostics(input) { assert.deepEqual({ ...input }, { home: "/owned/app-data", ...identity }); return { readStatus: "absent" }; },
      async command(args) {
        assert.deepEqual(Array.from(args), ["logs", "--diagnostics", "--limit", "100", "--json", "--home", "/owned/state"]);
        if (failed) throw new Error(privateCanary);
        return { action: "diagnostics", ok: true, records: [] };
      },
    });
    assert.equal(report.errorCode, "CURSOR_APP_ADD_TIMEOUT");
    assert.equal(report.backendDiagnostics.readStatus, failed ? "unavailable" : "present");
    assert.equal(report.skillHookContext.matched, false);
    if (saved) assert.equal(report.skillHookContext, snapshot);
    else assert.deepEqual(report.skillHookContext, collectCursorAppSkillHookContext({ run, runs: [run] }));
    assert.equal(JSON.stringify(report).includes(privateCanary), false);
  }
});

test("App launch preserves the sandbox and isolated arguments with a longer Windows driver deadline", async () => {
  for (const platform of ["linux", "darwin", "win32"]) {
    const child = childProcess(), waits = [], argumentsSeen = [], readiness = [];
    const readyHookSessions = new Map([["old-session", 12]]);
    const page = { url: () => "file:///workbench.html", evaluate: async () => true, setDefaultTimeout() {} };
    const start = nativeFunction("startApp", {
      process: { platform }, readyHookSessions,
      async waitForHookReady(phase) { readiness.push(phase); },
      macos: platform === "darwin" ? { createDevToolsEndpointReader: () => ({ push() {}, get: () => "ws://127.0.0.1:12346" }) } : undefined,
      windows: platform === "win32" ? {} : undefined,
      appPath: "/owned/app", userData: "/owned/app-data", root: "/owned", workspace: "/owned/workspace",
      agent: { url: "http://127.0.0.1:12345" }, debugPort: 12346, env: {}, report: {}, AbortSignal,
      fetch: async () => ({ ok: true }), bounded: (promise) => promise,
      chromium: { connectOverCDP: async () => ({ contexts: () => [{ pages: () => [page] }] }) },
      async waitFor(predicate, code, deadline) { waits.push([code, deadline]); assert.equal(await predicate(), true); },
      async waitForDriverReady(predicate, deadline) { waits.push(["CURSOR_APP_DRIVER", deadline]); assert.equal(await predicate(), true); },
      spawn(file, args, options) {
        assert.equal(file, "/owned/app"); assert.equal(options.shell, undefined);
        argumentsSeen.push(...args);
        return child;
      },
    });
    await start();
    assert.deepEqual(readiness, ["config"]);
    assert.equal(readyHookSessions.size, 0);
    assert.equal(argumentsSeen.includes("--force-disable-user-env"), platform !== "linux");
    assert.ok(argumentsSeen.includes("--use-inmemory-secretstorage"));
    assert.ok(argumentsSeen.includes("--test-backend-url=http://127.0.0.1:12345"));
    assert.ok(argumentsSeen.includes("--remote-debugging-address=127.0.0.1"));
    assert.equal(argumentsSeen.some((arg) => ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu-sandbox"].includes(arg)), false);
    assert.equal(argumentsSeen.at(-1), "/owned/workspace");
    assert.deepEqual(waits.at(-1), ["CURSOR_APP_DRIVER", platform === "win32" ? 90000 : 30000]);
    child.stdout.end(); child.stderr.end();
  }
});

test("native sequence restores the original session after workspace switching without restarting Backend", async () => {
  const body = source.split('  report.stage = "app-start";')[1]?.split('  report.stage = "cleanup";')[0];
  const starts = [], stops = [], turns = [], commands = [];
  let sessions = 0;
  const context = { profile: "full", check, checkpointReport() {}, join, root: "/owned", firstWorkspace: "/owned/workspace", workspace: "/owned/workspace",
    report: { evidence: {} }, recoveryFixture: { prompt: "recovery" },
    async mkdir() {}, async startApp() { context.app = { pid: 201, exitCode: null, signalCode: null }; starts.push(context.workspace); },
    async stopApp() { stops.push(context.workspace); context.app.exitCode = 0; context.app = undefined; },
    async assertProcessesStopped(options) { assert.equal(options.includeBackend, false); },
    async openSession(id) { return id ?? ["session-a", "session-b", "session-deny"][sessions++]; },
    async runTurn(sessionId) { turns.push([sessionId, context.workspace]); }, assertWriteback() {}, assertSnapshot() {},
    async cli(action) { commands.push(action); return { cursorAdapter: { cursorHooks: { runtimeObserved: true } } }; },
    async interruptPendingShell() { context.interruption = { sessionId: "session-cancel" }; },
    async assertInterrupted(options) { assert.equal(options.recovered, true); },
    async runRepoMemoryWorker() { assert.equal(turns.length, 8); },
  };
  await runInNewContext(`(async () => {${body}})()`, context);
  assert.deepEqual(starts, ["/owned/workspace", "/owned/project-beta", "/owned/workspace"]);
  assert.deepEqual(stops, starts.slice(0, 2));
  assert.deepEqual(commands, ["status"]);
  assert.deepEqual(turns.map(([session]) => session), ["session-a", "session-a", "session-b",
    "session-a", "session-a", "session-a", "session-deny", "session-cancel"]);
  assert.equal(turns[2][1], "/owned/project-beta");
  assert.equal(turns[3][1], "/owned/workspace");
  assert.equal(context.report.evidence.sameSessionRecovered, true);
});

test("Skill submission supports both menu layouts and rejects missing or ambiguous exact titles and mentions", async () => {
  const legacy = ".ui-slash-menu__content:visible";
  const current = '[data-component="editor-suggest-list"][role="listbox"][aria-label="Slash commands"]:visible';
  const menu = (container, titles = ["/memorax-code"], visible = true) => ({ container, titles, visible });
  const cases = [
    { menus: [], mentionCount: 0 },
    { operation: "search", menus: [menu(legacy)], mentionCount: 1 },
    { operation: "add", menus: [menu(current)], mentionCount: 1 },
    { operation: "search", menus: [menu(current, ["/memorax-code-other", "/memorax-code"]),
      menu(legacy, ["/memorax-code"], false), menu("unrelated-listbox")], mentionCount: 1 },
    { operation: "search", menus: [], mentionCount: 0, suffix: "MENU" },
    { operation: "search", menus: [menu(current, ["/memorax-code-other", "prefix /memorax-code"])], mentionCount: 0, suffix: "MENU" },
    { operation: "add", menus: [menu(legacy), menu(current)], mentionCount: 1, suffix: "MENU" },
    { operation: "search", menus: [menu(current)], mentionCount: 0, suffix: "MENTION" },
  ];
  for (const { operation, menus, mentionCount, suffix } of cases) {
    const events = [], fixture = { operation, prompt: operation ? "/memorax-code synthetic prompt" : "synthetic prompt" };
    let text = "", attached = false;
    const input = { async fill(value) { events.push("fill"); text = value; attached = false; },
      async pressSequentially(value) { text += value; }, locator(selector) {
        assert.equal(selector, '[data-typeahead-type="cursor_skill"][data-mention-name="memorax-code"]');
        return { count: async () => mentionCount };
      },
      async press(key) { events.push(key); if (key === "Enter") { assert.equal(text, fixture.prompt); assert.equal(attached, Boolean(operation)); } } };
    const submit = nativeFunction("submitPrompt", { page: {
      locator(selector) {
        const containers = selector.split(", ");
        const selected = menus.filter((item) => item.visible && containers.includes(item.container));
        return { locator(titleSelector) {
          assert.equal(titleSelector, ".ui-slash-menu__item-title");
          return { filter: ({ hasText }) => {
            const matches = selected.flatMap((item) => item.titles.filter((title) => hasText.test(title)));
            return { count: async () => matches.length, async click() {
              assert.equal(matches.length, 1); attached = true; text = matches[0] + " ";
            } };
          } };
        } };
      },
      keyboard: { async insertText(value) { assert.equal(attached, true); text += value; } },
    }, async waitFor(predicate, code) { check(await predicate(), code); } });
    if (suffix) await assert.rejects(submit(input, fixture), { code: `CURSOR_APP_SKILL_${suffix}` });
    else await submit(input, fixture);
    assert.deepEqual(events, suffix ? ["fill"] : operation ? ["fill", "End", "Enter"] : ["fill", "Enter"]);
  }
});

test("Run and Skip bind completed clicks to the exact run and fail closed on identity or marker conflicts", async () => {
  for (const permission of [undefined, "deny"]) for (const mode of ["clicked", "click-failed", "wrong-session", "marker-exists"]) {
    if (!permission && mode === "marker-exists") continue;
    const run = { conversationId: mode === "wrong-session" ? "other-session" : "session", prompt: "prompt",
      pendingTool: { kind: "shell", toolCallId: "tool-id" }, shellApproval: { toolCallId: "tool-id", clicked: false } };
    const retry = { ...run, shellApproval: { toolCallId: "retry", clicked: false } };
    const agent = { errors: [], runs: [] }, turns = [], selectors = [];
    const locator = { locator(selector) { selectors.push(selector); return locator; },
      getByRole(role, options) {
        assert.equal(role, "button"); assert.equal(options.name, permission ? "Skip" : "Run");
        return { count: async () => 1, isVisible: async () => true,
          async click() { agent.runs.push(retry); check(mode !== "click-failed", "CLICK_FAILED"); } };
      } };
    const runTurn = nativeFunction("runTurn", { turns, agent, report: {}, workspace: "/owned/project-beta",
      page: { locator: () => locator }, denial: { marker: "/owned/marker" },
      async assertMarkerAbsent() { check(mode !== "marker-exists", "CURSOR_APP_PERMISSION_TOOL_EXECUTED"); },
      async submitPrompt() { agent.runs.push(run); },
      async waitFor(predicate) { await predicate(); check(false, "PENDING"); },
    });
    await assert.rejects(runTurn("session", { prompt: "prompt", ...(permission ? { permission } : { operation: "search" }) }),
      { code: mode === "wrong-session" ? "CURSOR_APP_SKILL_APPROVAL_IDENTITY" : mode === "click-failed" ? "CLICK_FAILED"
        : mode === "marker-exists" ? "CURSOR_APP_PERMISSION_TOOL_EXECUTED" : "PENDING" });
    assert.equal(run.shellApproval.clicked, !permission && mode === "clicked");
    assert.equal(run.shellRejection?.clicked, permission && mode === "clicked" ? true : undefined);
    assert.equal(retry.shellApproval.clicked, false);
    assert.equal(turns[0].workspaceName, "project-beta");
    if (mode !== "wrong-session") assert.ok(selectors.includes('[data-tool-call-id="tool-id"]:visible'));
  }
});

test("same-session recovery uses the primary input beside the cancelled turn editor and keeps native identity checks", async () => {
  for (const mode of ["recovered", "cancelled-history", "reused-id", "primary-missing", "primary-ambiguous"]) {
    const prior = { conversationId: "session", requestId: "old", userMessageId: "old", cancelled: true,
      completed: false, kvWrites: [], turnBlobId: Buffer.alloc(32) };
    const run = { conversationId: "session", prompt: "recovery", completed: true, userMessageId: "new",
      requestId: mode === "reused-id" ? "old" : "new", turnRefs: mode === "cancelled-history" ? [prior.turnBlobId] : [],
      kvReadCount: 0, kvReadResultCount: 0, kvWriteCount: 3, kvAckCount: 3,
      requestContextRequestCount: 1, requestContextResultCount: 1, requestContextCloseCount: 1 };
    const inline = { className: "ui-prompt-input-editor__input", value: "cancelled prompt" };
    const primary = { className: "aislash-editor-input", value: "" };
    const editors = [inline, ...(mode === "primary-missing" ? [] : [primary]),
      ...(mode === "primary-ambiguous" ? [{ ...primary }] : [])];
    const agent = { runs: [prior], errors: [] }, report = {}, submitted = [];
    const composer = { locator(selector) {
      assert.ok(selector.endsWith('[contenteditable="true"][role="textbox"]:visible'));
      const className = selector.match(/^\.([a-z_-]+)/)?.[1];
      const matches = editors.filter(editor => !className || editor.className === className);
      return { async fill(value) { check(matches.length === 1, "INPUT_LOCATOR_AMBIGUOUS"); matches[0].value = value; },
        async press(key) {
          check(matches.length === 1, "INPUT_LOCATOR_AMBIGUOUS");
          check(matches[0] === primary, "EDITED_TURN_SUBMITTED");
          assert.equal(key, "Enter"); assert.equal(primary.value, run.prompt);
          submitted.push({ sessionId: prior.conversationId, requestId: run.requestId }); agent.runs.push(run);
        } };
    } };
    const runTurn = nativeFunction("runTurn", { agent, report, turns: [], workspace: "/owned/workspace",
      page: { locator(selector) { assert.equal(selector, '[data-composer-id="session"][data-composer-status]:visible'); return composer; } },
      submitPrompt: nativeFunction("submitPrompt"),
      async waitFor(predicate) { check(report.stage !== "native-persistence", "VERIFIED"); assert.equal(await predicate(), true); },
    });
    const inputRejected = mode.startsWith("primary-");
    await assert.rejects(runTurn("session", { prompt: "recovery" }), { code: inputRejected ? "INPUT_LOCATOR_AMBIGUOUS"
      : mode === "recovered" ? "VERIFIED" : mode === "reused-id" ? "CURSOR_APP_REUSED_TURN_IDENTITY" : "CURSOR_APP_HISTORY_MISMATCH" });
    assert.equal(inline.value, "cancelled prompt");
    assert.equal(prior.requestId, "old");
    assert.deepEqual(submitted, inputRejected ? [] : [{ sessionId: "session", requestId: run.requestId }]);
    assert.equal(agent.runs[0], prior);
  }
});

test("interruption and recovery require terminal traces, discarded metadata and no late Add", async () => {
  for (const recovered of [false, true]) for (const mode of ["valid", "metadata", "materialized", "late-add", "tool-ran"]) {
    const old = { requestId: "old", cancelled: true, completed: false,
      cancellation: { actionReceived: true, rejected: true, execClosed: true, transportClosed: true, rstCode: 8 },
      kvWriteCount: 0, kvAckCount: 0, execRequestCount: 1, execResultCount: 0, execCloseCount: 0,
      requestContextRequestCount: 1, requestContextResultCount: 1, requestContextCloseCount: 1 };
    const next = { requestId: "new", conversationId: "session", prompt: "recovery", completed: true };
    const store = { readStatus: "present", versionMatched: true, clientMatched: true, sessionMatched: true,
      activePresent: true, turnMatched: true, metadataPresent: mode === "metadata" };
    const reads = [];
    const interrupted = nativeFunction("assertInterrupted", { interruption: { sessionId: "session", runIndex: 0, marker: "/owned/marker" },
      agent: { runs: [old, next] }, recoveryFixture: { prompt: "recovery" }, env: { MEMORAX_CODE_HOME: "/owned/state" },
      async assertMarkerAbsent() { check(mode !== "tool-ran", "CURSOR_APP_INTERRUPTION_TOOL_EXECUTED"); },
      async collectCursorAppDiagnostics({ turnId }) {
        reads.push(turnId);
        return turnId === "old" ? { turnStore: { ...store, state: "interrupted", stopStatus: "aborted", reason: "interrupted" },
          trace: { readStatus: "present", turnStartCount: 1, interruptedCount: 1, completedCount: 0, materializedCount: mode === "materialized" ? 1 : 0 } }
          : { turnStore: { ...store, state: "accepted", stopStatus: "completed" },
            trace: { turnStartCount: 1, completedCount: 1, interruptedCount: 0, materializedCount: 1 } };
      },
      assertWriteback() { check(mode !== "late-add", "EXACT_WRITEBACK_MISMATCH"); },
    });
    if (mode === "valid") { await interrupted({ recovered }); assert.deepEqual(reads, recovered ? ["old", "new"] : ["old"]); }
    else await assert.rejects(interrupted({ recovered }), { code: mode === "tool-ran" ? "CURSOR_APP_INTERRUPTION_TOOL_EXECUTED"
      : mode === "late-add" ? "EXACT_WRITEBACK_MISMATCH" : recovered && mode === "metadata" ? "CURSOR_APP_RECOVERY_HOOK" : "CURSOR_APP_INTERRUPTION_HOOK" });
  }
});

test("Skill tools require the exact manually attached body and full installed file before the reference", () => {
  for (const [platform, skillRoot, paths] of [["linux", "/owned/skill", { join }], ["win32", "D:\\owned\\skill", win32]]) {
    const installed = paths.join(skillRoot, "SKILL.md"), content = "# Installed Skill\n";
    const skillText = "---\r\nname: memorax-code\r\n---\r\n\r\n" + content;
    const match = { fullPath: platform === "win32" ? installed.replace("D:", "d:") : installed, content, manuallyAttached: true };
    const run = { conversationId: "session", prompt: "/memorax-code prompt", requestContextCloseCount: 1, turnRefs: [],
      requestContext: { hooksAdditionalContext: "MEMORAX_CODE_MEMORY_CLI_TRACE_CLIENT=cursor and MEMORAX_CODE_MEMORY_CLI_TRACE_SESSION_ID=session" } };
    const tools = nativeFunction("toolSteps", { process: { platform }, join: paths.join, skillRoot, skillText,
      interruption: undefined, agent: { runs: [run] }, turns: [{ sessionId: "session", prompt: run.prompt, operation: "search" }] });
    for (const [selected, suffix] of [[[match], undefined], [[match, match], "PATH"],
      [[{ ...match, fullPath: installed + "-other" }], "PATH"], [[{ ...match, manuallyAttached: false }], "TYPE"],
      [[{ ...match, content: content.trimEnd() }], "CONTENT"]]) {
      run.selectedCursorRules = selected;
      if (suffix) assert.throws(() => tools(run, []), { code: `CURSOR_APP_SKILL_ATTACHMENT_${suffix}` });
      else assert.equal(tools(run, []).path, installed);
    }
    assert.equal(tools(run, [{ kind: "read", path: installed, content: skillText }]).path,
      paths.join(skillRoot, "references/memorax-search.md"));
    assert.throws(() => tools(run, [{ kind: "read", path: installed, content }]), { code: "CURSOR_APP_SKILL_NOT_READ" });
  }
});

test("Skill Hook assertion consumes initial, dynamic and completed Exec contexts with exact session binding", () => {
  const sessionId = "11111111-1111-4111-8111-111111111111", other = "22222222-2222-4222-8222-222222222222";
  for (const location of ["initial", "dynamic", "exec"]) for (const current of [true, false]) {
    const content = "MEMORAX_CODE_MEMORY_CLI_TRACE_CLIENT=cursor and MEMORAX_CODE_MEMORY_CLI_TRACE_SESSION_ID=" + (current ? sessionId : other);
    const run = { conversationId: sessionId, prompt: "/memorax-code prompt", requestContextCloseCount: 1, turnRefs: [],
      requestContext: { hooksAdditionalContext: "" },
      selectedCursorRules: [{ fullPath: "/owned/skill/SKILL.md", content: "# Skill\n", manuallyAttached: true }] };
    if (location === "initial") run.inputRequestContext = { hooksAdditionalContext: content };
    if (location === "dynamic") run.requestContextParts = { dynamicContext: { hooksAdditionalContext: content } };
    if (location === "exec") run.execHookAdditionalContexts = [{ hookEventName: "sessionStart", content }];
    const tools = nativeFunction("toolSteps", { process: { platform: "linux" }, skillRoot: "/owned/skill", skillText: "# Skill\n",
      interruption: undefined, report: {}, agent: { runs: [run] }, turns: [{ sessionId, prompt: run.prompt, operation: "search" }] });
    if (current) assert.equal(tools(run, []).path, "/owned/skill/SKILL.md");
    else assert.throws(() => tools(run, []), { code: "CURSOR_APP_SKILL_HOOK_CONTEXT" });
  }
});

test("Skill Hook failure preserves the first context snapshot across transport retries", () => {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const first = { conversationId: sessionId, prompt: "/memorax-code prompt", requestContextCloseCount: 1, turnRefs: [],
    inputRequestContext: { hooksAdditionalContext: privateCanary } };
  const retry = { ...first, inputRequestContext: undefined, requestContext: { hooksAdditionalContext: "different context" } };
  const agent = { runs: [first] }, report = {};
  const tools = nativeFunction("toolSteps", { process: { platform: "linux" }, skillRoot: "/owned/skill", skillText: "# Skill\n",
    interruption: undefined, agent, report, turns: [{ sessionId, prompt: first.prompt, operation: "search" }] });
  assert.throws(() => tools(first, []), { code: "CURSOR_APP_SKILL_HOOK_CONTEXT" });
  const snapshot = report.skillHookContext;
  assert.equal(snapshot.current.initial.present, true);
  assert.equal(snapshot.current.fresh.present, false);
  agent.runs.push(retry);
  assert.throws(() => tools(retry, []), { code: "CURSOR_APP_SKILL_HOOK_CONTEXT" });
  assert.equal(report.skillHookContext, snapshot);
  assert.notDeepEqual(snapshot, collectCursorAppSkillHookContext({ run: retry, runs: agent.runs }));
  const marker = "MEMORAX_CODE_MEMORY_CLI_TRACE_CLIENT=cursor and MEMORAX_CODE_MEMORY_CLI_TRACE_SESSION_ID=" + sessionId;
  retry.execHookAdditionalContexts = [{ hookEventName: "sessionStart", content: marker }];
  retry.selectedCursorRules = [{ fullPath: "/owned/skill/SKILL.md", content: "# Skill\n", manuallyAttached: true }];
  assert.equal(tools(retry, []).path, "/owned/skill/SKILL.md");
  first.inputRequestContext.hooksAdditionalContext = marker;
  assert.equal(collectCursorAppSkillHookContext({ run: first, runs: agent.runs }).matched, true);
  assert.equal(report.skillHookContext, snapshot);
  assert.equal(snapshot.matched, false);
  assert.equal(JSON.stringify(snapshot).includes(privateCanary), false);
});

test("Skill shell steps bind the isolated endpoint, state and session with macOS network permission", () => {
  for (const platform of ["linux", "darwin", "win32"]) for (const operation of ["search", "add"]) {
    const run = { conversationId: "session", prompt: "prompt", requestContextCloseCount: 1 };
    const env = { MEMORAX_CODE_HOME: "/owned/state", MEMORAX_CODE_MEMORAX_ENDPOINT: "http://127.0.0.1:12345" };
    const tools = nativeFunction("toolSteps", { process: { platform }, env, interruption: undefined,
      agent: { runs: [run] }, turns: [{ sessionId: "session", prompt: "prompt", operation }],
      skillRoot: "/owned/skill", skillText: "installed", workspace: "/owned/workspace",
      referenceTexts: new Map([[operation, "reference"]]), skillQuery: "query", skillMemory: "memory", skillReason: "reason",
      assertCursorAppSkillReference: () => platform === "win32" ? "memorax-cli.cmd" : "memorax-cli",
      shellCommand: (args, environment) => JSON.stringify({ args, environment }),
    });
    const shell = tools(run, [{ kind: "read", path: join("/owned/skill", "SKILL.md"), content: "installed" },
      { kind: "read", path: join("/owned/skill", "references", `memorax-${operation}.md`), content: "reference" }]);
    const command = JSON.parse(shell.command);
    assert.deepEqual(command.environment, { ...env, MEMORAX_CODE_MEMORY_CLI_TRACE_CLIENT: "cursor",
      MEMORAX_CODE_MEMORY_CLI_TRACE_SESSION_ID: "session" });
    assert.deepEqual(command.args, [platform === "win32" ? "memorax-cli.cmd" : "memorax-cli", ...(operation === "search"
      ? ["search", "--query", "query", "--json"] : ["add", "--memory", "memory", "--type", "procedural", "--reason", "reason", "--json"])]);
    assert.equal(shell.networkAccess, platform === "darwin" ? true : undefined);
    assert.equal(shell.workingDirectory, "/owned/workspace");
  }
});

test("cleanup captures macOS descendants before closing even when capture fails", async () => {
  for (const failed of [false, true]) {
    const calls = [], app = childProcess(), observedMacosProcesses = new Map();
    const stop = nativeFunction("stopApp", { app, observedMacosProcesses, windows: undefined, page: {},
      macos: { async captureMacosDescendants() { calls.push("capture"); check(!failed, "AUDIT_FAILED"); return new Map([[201, "first"], [202, "second"]]); } },
      browser: { async close() { calls.push("close"); app.exitCode = 0; } }, bounded: (promise) => promise });
    if (failed) await assert.rejects(stop(), { code: "AUDIT_FAILED" }); else await stop();
    assert.deepEqual(calls, ["capture", "close"]);
    assert.deepEqual([...observedMacosProcesses], failed ? [] : [[201, "first"], [202, "second"]]);
  }
});

test("Windows cleanup waits for native child exit and releases listeners before owned fallback", async () => {
  for (const mode of ["quit-exit", "delayed-exit", "quit-no-exit", "no-page", "exited", "browser-error"]) {
    const app = childProcess(), calls = [];
    if (mode === "exited") app.exitCode = 0;
    const exit = () => { app.exitCode = 0; app.emit("exit", 0); app.emit("close", 0); };
    const stop = nativeFunction("stopApp", { app, macos: undefined, report: {}, env: {},
      page: ["no-page", "browser-error"].includes(mode) ? undefined : { evaluate: (callback) => callback() },
      window: { driver: { async executeCommand(command) {
        assert.equal(command, "workbench.action.quit"); calls.push("quit");
        assert.equal(app.listenerCount("exit"), 1);
        if (mode === "quit-exit") { exit(); throw new Error(privateCanary); }
      } } },
      async bounded(promise, code, milliseconds) {
        if (code === "CURSOR_APP_WINDOWS_QUIT_TIMEOUT") {
          assert.equal(milliseconds, 5000);
          let settled = false;
          promise.then(() => { settled = true; });
          for (let turn = 0; turn < 8; turn++) await Promise.resolve();
          if (mode !== "quit-exit") assert.equal(settled, false);
          if (mode === "delayed-exit") exit();
          else check(mode !== "quit-no-exit", code);
        }
        return promise;
      },
      browser: { async close() { calls.push("browser"); assert.equal(app.listenerCount("exit"), 0); check(mode !== "browser-error", "BROWSER_FAILED"); } },
      windows: { async stopWindowsApp(child) { assert.equal(child, app); calls.push("taskkill"); exit(); } },
      delay: () => new Promise(() => {}),
    });
    if (mode === "browser-error") await assert.rejects(stop(), { code: "BROWSER_FAILED" }); else await stop();
    assert.deepEqual(calls, [...(!["no-page", "exited", "browser-error"].includes(mode) ? ["quit"] : []), "browser",
      ...(["quit-no-exit", "no-page", "browser-error"].includes(mode) ? ["taskkill"] : [])]);
    assert.equal(app.listenerCount("exit"), 0);
    const completed = [...calls];
    await stop();
    assert.deepEqual(calls, completed);
  }
});

test("repeated Windows cleanup preserves the first stop snapshot and primary failure", async () => {
  const app = childProcess(), report = { errorCode: "CURSOR_APP_ADD_TIMEOUT" };
  const snapshots = [{ taskkillExitCode: 128, childExitCode: null }, { taskkillExitCode: 1, childExitCode: 0 }];
  let stops = 0;
  const stop = nativeFunction("stopApp", { app, report, macos: undefined, page: undefined, env: {},
    browser: { async close() {} }, bounded: (promise) => promise,
    windows: { async stopWindowsApp() { throw Object.assign(new Error("STOP_FAILED"), { code: "STOP_FAILED", windowsAppStop: snapshots[stops++] }); } },
  });
  await assert.rejects(stop(), { code: "STOP_FAILED" });
  await assert.rejects(stop(), { code: "STOP_FAILED" });
  assert.equal(report.windowsAppStop, snapshots[0]);
  assert.equal(report.errorCode, "CURSOR_APP_ADD_TIMEOUT");
  app.emit("close", 0);
});

test("Linux cleanup audits owned marker and package paths without claiming unrelated processes", async () => {
  const marker = "/owned/workspace/cancelled-marker";
  for (const [argv, includeBackend, expected] of [
    [["node", "-e", "script", marker], true, true], [["sh", "-c", `node '${marker}'`], true, true],
    [["/owned/app/cursor"], false, true], [["node", "/owned/package/backend.mjs"], true, true],
    [["node", "/owned/package/backend.mjs"], false, false], [["node", "/owned/state-other/tool"], true, false],
  ]) {
    const audit = nativeFunction("ownedProcessesRemain", { process: { pid: 1 }, macos: undefined, windows: undefined,
      appPath: "/owned/app/cursor", packageRoot: "/owned/package", env: { MEMORAX_CODE_HOME: "/owned/state" }, interruption: { marker },
      readdir: async () => ["1", "2", "self"], readFile: async () => argv.join("\0") });
    assert.equal(await audit({ includeBackend }), expected);
  }
});

test("failure capture retains the first rejected Shell rather than a retry", () => {
  const capture = source.match(/  const shellResult = collectCursorAppShellDiagnostics\([^\n]+\);\n  if \(shellResult\) report\.shellResult = shellResult;/)?.[0];
  const toolCallId = "11111111-1111-4111-8111-111111111111";
  const first = { error: "CURSOR_APP_EXEC_REJECTED", execRejection: { kind: "shell", toolCallId, rejectionKind: 2, exitCode: 127 },
    shellApproval: { toolCallId, clicked: true } };
  const report = {};
  runInNewContext(capture, { report, agent: { firstShellFailure: first, runs: [{ error: "retry" }] }, collectCursorAppShellDiagnostics });
  assert.deepEqual(report.shellResult, { rejectionKind: 2, approvalClicked: true, exitCode: 127 });
});

test("preflight rejects unsupported runtimes, Linux root and unowned Windows runners", () => {
  const body = source.split("\ntry {\n")[1]?.split("  // macOS Unix sockets")[0];
  for (const [platform, node, uid, code] of [["win32", "24.0.0"], ["linux", "24.0.0", 1000],
    ["linux", "24.0.0", 0, "CURSOR_APP_ISOLATION"], ["win32", "22.12.0", undefined, "CURSOR_APP_ARGUMENTS"]]) {
    const preflight = runInNewContext(`(() => {${body}})`, { check, checkpointReport() {}, expectedNodeMajor: node.split(".")[0],
      process: { platform, versions: { node }, argv: Array(8), getuid() { assert.notEqual(platform, "win32"); return uid; } } });
    if (code) assert.throws(preflight, { code }); else preflight();
  }
  const guard = source.split('  } else if (process.platform === "win32") {\n')[1]?.split("    windows = await import(")[0];
  for (const actions of ["true", undefined]) {
    const run = runInNewContext(`(() => {${guard}})`, { check,
      process: { env: { GITHUB_ACTIONS: actions, RUNNER_OS: "Windows" }, arch: "x64" } });
    if (actions) run(); else assert.throws(run, { code: "CURSOR_APP_WINDOWS_RUNNER" });
  }
});

test("readiness uses bounded independent gates on every platform and preserves failure before submission", async () => {
  for (const platform of ["linux", "darwin", "win32"]) for (const phase of ["config", "session"]) for (const ready of [false, true]) {
    const calls = [], report = {};
    const gate = nativeFunction("waitForHookReady", { process: { platform }, report,
      beginHookTiming(value, id) { calls.push([value, id]); },
      async observeHookTiming() { return { requiredUserHooksLoaded: ready, sessionStartReady: phase === "session" && ready }; },
      async waitFor(predicate, code) { calls.push(code); check(await predicate(), code); },
      finishHookTiming() { calls.push("snapshot"); },
    });
    if (ready) await gate(phase, "session");
    else await assert.rejects(gate(phase, "session"), { code: phase === "config"
      ? "CURSOR_APP_HOOK_CONFIG_READY_TIMEOUT" : "CURSOR_APP_SESSION_START_READY_TIMEOUT" });
    assert.equal(report.stage, phase === "config" ? "hook-config-ready" : "hook-session-ready");
    assert.equal(calls.at(-1), "snapshot");
    assert.deepEqual(calls[0], [phase, "session"]);
  }
});

test("new sessions wait for their Hook but resumed sessions do not require a new sessionStart", async () => {
  for (const resumed of [false, true]) {
    const calls = [], selected = "11111111-1111-4111-8111-111111111111";
    const open = nativeFunction("openSession", { report: {}, turns: [], agent: { runs: [] }, bounded: (promise) => promise,
      page: { async evaluate(callback, id) { return id ? undefined : { composerId: selected }; },
        locator: () => ({ count: async () => 1 }) },
      async waitFor(predicate) { assert.equal(await predicate(), true); },
      async waitForHookReady(phase, id) { calls.push([phase, id]); },
    });
    assert.equal(await open(resumed ? selected : undefined), selected);
    assert.deepEqual(calls, resumed ? [] : [["session", selected]]);
  }
});

// Hooks log lines as Windows writes them (CRLF, the owned Hook behind an encoded PowerShell command), at virtual times.
const hookBase = Date.parse("2026-10-27T09:00:00.000Z"), hookRule = "\u2550".repeat(87);
const hookSession = "11111111-1111-4111-8111-111111111111", hookForeign = "22222222-2222-4222-8222-222222222222";
const hookLine = (at, text) => "[" + new Date(hookBase + at).toISOString() + "] " + text + "\n";
const hookInitialized = at => hookLine(at, "Initializing Cursor Hooks Service...");
const hookLoaded = at => hookLine(at, "Loaded 5 user hook(s) for steps: sessionStart, beforeSubmitPrompt, preCompact, afterAgentResponse, stop");
function hookSessionStart(at, id) {
  const command = Buffer.from("node D:\\owned\\runtime-hook.mjs --memorax-code-cursor-hook-v1", "utf16le").toString("base64");
  const input = { hook_event_name: "sessionStart", conversation_id: id, session_id: id, generation_id: "", workspace_roots: ["D:\\owned\\workspace"] };
  return hookLine(at, "Hook step requested: sessionStart") + [hookRule, "sessionStart", hookRule,
    `Command: powershell -EncodedCommand ${command} (42ms) exit code: 0`, "", "INPUT:", JSON.stringify(input, null, 2), "", "OUTPUT:",
    JSON.stringify({ additional_context: `MEMORAX_CODE_MEMORY_CLI_TRACE_CLIENT=cursor and MEMORAX_CODE_MEMORY_CLI_TRACE_SESSION_ID=${id}` }, null, 2),
    "", "STDERR:", "", hookRule, ""].join("\n");
}
// Runs the real launch, session and readiness functions with the real Hooks log reader. Each poll delay advances virtual
// time and then appends the log events due by then; events are [at, launch directory, text].
async function readinessChain(t, platform, events) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cursor-native-readiness-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const pending = [...events].sort((a, b) => a[0] - b[0]), report = {}, stages = [], requests = [], reads = [];
  let clock = hookBase;
  const flush = async () => {
    while (pending.length && pending[0][0] <= clock - hookBase) {
      const [, launch, text] = pending.shift();
      const log = join(home, "logs", launch, "window1", `output_${launch}`, "cursor.hooks.workspaceId-fixture.log");
      await mkdir(dirname(log), { recursive: true });
      await appendFile(log, text.replaceAll("\n", "\r\n"));
    }
  };
  await flush();
  const child = childProcess();
  t.after(() => { child.stdout.end(); child.stderr.end(); });
  const page = { url: () => "file:///workbench.html", setDefaultTimeout() {},
    locator: () => ({ count: async () => 1, getAttribute: async () => "completed" }),
    async evaluate(callback, id) {
      const text = String(callback);
      if (text.includes("Boolean(window.driver)")) return true;
      if (text.includes("devGetComposerDataForTesting")) return { composerId: hookSession };
      if (text.includes("workbench.action.chat.open")) requests.push([id ? "resume" : "create", clock - hookBase]);
    } };
  const scope = nativeScope(["startApp", "openSession", "waitFor", "waitForHookReady", "beginHookTiming", "observeHookTiming", "finishHookTiming"], {
    process: { platform }, macos: undefined, windows: platform === "win32" ? {} : undefined, report, AbortSignal,
    Date: { now: () => clock }, async delay(milliseconds) { clock += milliseconds; await flush(); },
    userData: home, env: {}, turns: [], agent: { url: "http://127.0.0.1:1", runs: [] }, appPath: "/owned/app", root: "/owned",
    workspace: "/owned/workspace", debugPort: 1, spawn: () => child, fetch: async () => ({ ok: true }),
    chromium: { connectOverCDP: async () => ({ contexts: () => [{ pages: () => [page] }] }) },
    async waitForDriverReady(predicate) { assert.equal(await predicate(), true); },
    checkpointReport() { stages.push(report.stage); },
    collectCursorAppHookTiming(input) { reads.push(input.sessionId ?? null); return collectCursorAppHookTiming(input); } });
  return { scope, report, stages, requests, reads, now: () => clock - hookBase };
}

test("a new session is created only after this launch loads its Hooks and is submitted only after its own sessionStart", async (t) => {
  for (const platform of ["linux", "darwin", "win32"]) {
    // Configuration is reloading until 3s, and the session's own sessionStart is written at 6s without any submission.
    const chain = await readinessChain(t, platform, [[1000, "20261027T090000", hookInitialized(1000)],
      [1500, "20261027T090000", hookLine(1500, "Reloading hooks configuration...")], [3000, "20261027T090000", hookLoaded(3000)],
      [6000, "20261027T090000", hookSessionStart(6000, hookSession)]]);
    await chain.scope.startApp();
    assert.equal(await chain.scope.openSession(), hookSession);
    assert.deepEqual(chain.requests, [["create", 3000]], platform);
    assert.equal(chain.now(), 6000, platform);
    assert.deepEqual(chain.stages, ["hook-config-ready", "session-open", "hook-session-ready"], platform);
    assert.equal(chain.scope.appLaunch, 1, platform);
    assert.equal(chain.scope.readyHookSessions.get(hookSession), 6000, platform);
    assert.deepEqual(Array.from(chain.report.hookTimings, ({ phase, appLaunch }) => [phase, appLaunch]), [["config", 1], ["session", 1]], platform);
  }
});

test("another session's or an earlier launch's sessionStart cannot satisfy a session wait, which fails before submission", async (t) => {
  for (const platform of ["linux", "darwin", "win32"]) for (const own of [false, true]) {
    // An earlier launch ran this session's sessionStart; the current launch runs only another session's until 9s.
    const chain = await readinessChain(t, platform, [
      [-60000, "20261027T085900", hookInitialized(-60000) + hookLoaded(-59000) + hookSessionStart(-58000, hookSession)],
      [2000, "20261027T090000", hookInitialized(1000) + hookLoaded(2000)],
      [4000, "20261027T090000", hookSessionStart(4000, hookForeign)],
      ...own ? [[9000, "20261027T090000", hookSessionStart(9000, hookSession)]] : []]);
    await chain.scope.startApp();
    const submitted = [];
    const error = await chain.scope.openSession().then(() => { submitted.push(chain.now()); }, (caught) => caught);
    if (own) {
      assert.deepEqual(submitted, [9000], platform);
      continue;
    }
    assert.equal(error?.code, "CURSOR_APP_SESSION_START_READY_TIMEOUT", platform);
    assert.deepEqual(submitted, [], platform);
    assert.equal(chain.report.stage, "hook-session-ready", platform);
    const failure = chain.report.hookReadinessFailure;
    assert.equal(failure.phase, "session"); assert.equal(failure.appLaunch, 1); assert.equal(failure.timeoutKind, "overall");
    assert.equal(failure.waitElapsedMs, 30000);
    assert.equal(failure.lastObservation.requiredUserHooksLoaded, true); assert.equal(failure.lastObservation.sessionStartReady, false);
    assert.equal(failure.sessionDiagnosticsStatus, "completed");
    assert.equal(failure.sessionStart.currentLogFiles, 1); assert.equal(failure.sessionStart.unscopedRequests, 1);
    assert.equal(failure.sessionStart.ownedExecutionBlocks, 1); assert.equal(failure.sessionStart.filteredExecutionBlocks.session, 1);
    assert.deepEqual(failure.sessionStart.executions, []);
  }
});

test("a resumed session waits only for its launch's Hooks configuration, and Windows turns stay unobserved", async (t) => {
  for (const platform of ["linux", "darwin", "win32"]) {
    const chain = await readinessChain(t, platform, [[1000, "20261027T090000", hookInitialized(1000) + hookLoaded(1000)],
      [2000, "20261027T090000", hookSessionStart(2000, hookSession)],
      [20000, "20261027T090100", hookInitialized(20000) + hookLoaded(20000)]]);
    await chain.scope.startApp();
    await chain.scope.openSession();
    // The next launch logs no sessionStart for the resumed session.
    await chain.scope.startApp();
    assert.equal(chain.now(), 20000, platform);
    assert.equal(chain.scope.appLaunch, 2, platform);
    assert.equal(chain.scope.readyHookSessions.size, 0, platform);
    const reads = chain.reads.length;
    assert.equal(await chain.scope.openSession(hookSession), hookSession);
    assert.deepEqual(chain.requests.at(-1), ["resume", 20000], platform);
    assert.equal(chain.reads.length, reads, platform);
    assert.equal(chain.scope.activeHookTiming, undefined, platform);
    // Repo Memory starts its turn timing through the same function.
    chain.scope.beginHookTiming("turn", hookSession, { runIndex: 0, resumedSession: true });
    await chain.scope.observeHookTiming();
    assert.equal(chain.scope.activeHookTiming?.phase, platform === "win32" ? undefined : "turn", platform);
    assert.equal(chain.reads.length, reads + (platform === "win32" ? 0 : 1), platform);
  }
});

test("Hook timing binds observations to the first native attempt and snapshots contain no identity or path", async () => {
  const sessionId = "11111111-1111-4111-8111-111111111111", turnId = "22222222-2222-4222-8222-222222222222";
  const current = { phase: "turn", appLaunch: 1, sessionId, runIndex: 0, observedMs: { submit: 10 } };
  const first = { conversationId: sessionId, requestId: turnId }, retry = { conversationId: sessionId, requestId: "33333333-3333-4333-8333-333333333333" };
  const seen = [], readyHookSessions = new Map();
  const observe = nativeFunction("observeHookTiming", { activeHookTiming: current, appStartedAt: 1000,
    Date: { now: () => 1020 }, userData: "/owned/app-data", env: { MEMORAX_CODE_HOME: "/owned/state" },
    agent: { runs: [first, retry] }, readyHookSessions,
    async collectCursorAppHookTiming(input) {
      seen.push(input.turnId);
      return projectCursorAppHookTiming({ readStatus: "present", currentLogFiles: 1, requiredUserHooksLoaded: true, sessionStartReady: true });
    },
    async collectCursorAppDiagnostics(input) { assert.equal(input.turnId, turnId); return { trace: { readStatus: "present", turnStartCount: 1 } }; },
  });
  const timing = await observe();
  assert.deepEqual(seen, [turnId]);
  assert.deepEqual(timing.observedMs, { sessionStartReady: 20, submit: 10, modelRequest: 20, turnStart: 20 });
  assert.equal(timing.runIndex, 0);
  const report = {};
  const finish = nativeFunction("finishHookTiming", { activeHookTiming: current, report });
  finish(); finish();
  current.observedMs.submit = 999;
  assert.equal(report.hookTimings.length, 1);
  assert.equal(report.hookTimings[0].observedMs.submit, 10);
  for (const value of [sessionId, turnId, "/owned"]) assert.equal(JSON.stringify(report).includes(value), false);
});

test("submission observation happens immediately before Enter and does not replay input", async () => {
  const calls = [];
  const submit = nativeFunction("submitPrompt", { markHookSubmit() { calls.push("mark"); },
    page: {}, bounded: (promise) => promise });
  await submit({ async fill() { calls.push("fill"); }, async press(key) { calls.push(key); } }, { prompt: "synthetic" });
  assert.deepEqual(calls, ["fill", "mark", "Enter"]);
});

test("Windows process audit records each bounded result and cleanup cannot replace the earlier failure", async () => {
  const report = { stage: "workspace-switch", errorCode: "PRIMARY_FAILURE" }, calls = [];
  const first = { attempts: 2, timeoutCount: 2, finalStatus: "timeout" };
  const next = { attempts: 1, timeoutCount: 0, finalStatus: "clear" };
  const audit = nativeFunction("assertProcessesStopped", { report, process: { pid: 9 }, appPath: "/owned/app", packageRoot: "/owned/package",
    env: { MEMORAX_CODE_HOME: "/owned/state" }, interruption: undefined,
    windows: { projectWindowsProcessAuditDiagnostics: value => ({ ...value }),
      async waitForWindowsProcessesExit(options) {
        calls.push(options);
        if (calls.length === 1) throw Object.assign(new Error("QUERY_TIMEOUT"), { code: "QUERY_TIMEOUT", windowsProcessAudit: first });
        return next;
      } },
    ownedProcessesRemain() { assert.fail("must not nest the old Windows retry loop"); },
  });
  await assert.rejects(audit({ includeBackend: false }), { code: "QUERY_TIMEOUT" });
  await audit({ stage: "cleanup" });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].includeBackend, false);
  assert.equal(calls[1].includeBackend, true);
  assert.equal(report.windowsProcessAudits.length, 2);
  assert.equal(report.windowsProcessAudits[0].stage, "workspace-switch");
  assert.equal(report.windowsProcessAudits[0].finalStatus, "timeout");
  assert.equal(report.windowsProcessAudits[1].stage, "cleanup");
  assert.equal(report.errorCode, "PRIMARY_FAILURE");
});

test("Repo Memory timing observes the first submission before reporting its original failure", async () => {
  const body = source.split("async function runRepoMemoryWorker() {")[1]?.split("\ntry {")[0];
  assert.ok(body);
  const calls = [], agent = { runs: [], errors: [] }, report = { evidence: {} };
  const failure = "CURSOR_APP_REPO_MEMORY_DELEGATION_INVALID";
  const worker = runInNewContext("(async function () {" + body + ")", { check, checkpointReport() {}, basename, report, agent, turns: [], repoMemory: undefined,
    async stopApp() {}, async assertProcessesStopped() {}, async prepareRepoMemoryWorkspace() { return { repo: "/owned/repo" }; },
    async startApp() { calls.push("config-ready"); }, async openSession() { calls.push("session-ready"); return "parent-session"; },
    page: { locator(selector) {
      assert.equal(selector, '[data-composer-id="parent-session"][data-composer-status]:visible');
      return { locator(inputSelector) {
        assert.equal(inputSelector, '.aislash-editor-input[contenteditable="true"][role="textbox"]:visible');
        return {};
      } };
    } }, repoMemoryFixture: { prompt: "synthetic" },
    beginHookTiming(phase, sessionId, options) { calls.push([phase, sessionId, options.runIndex]); },
    async submitPrompt() { calls.push("submit"); agent.runs.push({ requestId: "first" }, { requestId: "retry" }); agent.errors.push(failure); },
    async observeHookTiming() { calls.push("observe"); },
    async waitFor(predicate) { await predicate(); },
  });
  await assert.rejects(worker(), { code: failure });
  assert.deepEqual(calls, ["config-ready", "session-ready", ["turn", "parent-session", 0], "submit", "observe"]);
});


test("submission failures retain the exact error and action phase without retrying or submitting later", async () => {
  for (const phase of ["fill", "type-skill", "select-skill", "verify-skill", "move-to-end", "insert-text", "enter"]) {
    const error = new Error(privateCanary), actions = [], records = [];
    const act = async (current) => { actions.push(current); if (current === phase) throw error; };
    const input = { fill: () => act("fill"), pressSequentially: () => act("type-skill"),
      press: key => act(key === "End" ? "move-to-end" : "enter"),
      locator: () => ({ count: async () => { await act("verify-skill"); return 1; } }) };
    const composer = {}, sessionId = privateCanary;
    const submit = nativeFunction("submitPrompt", {
      page: { locator: () => ({ locator: () => ({ filter: () => ({ count: async () => 1, click: () => act("select-skill") }) }) }),
        keyboard: { insertText: () => act("insert-text") } },
      async waitFor(predicate, code) { check(await predicate(), code); },
      async recordSubmissionFailure(value) { records.push(value); throw new Error("diagnostic read failed"); },
      markHookSubmit() { actions.push("mark"); },
    });
    await assert.rejects(submit(input, { operation: phase === "fill" ? undefined : "search", prompt: "/memorax-code synthetic" },
      { composer, sessionId }), failure => failure === error);
    assert.equal(records.length, 1);
    assert.equal(records[0].phase, phase);
    assert.equal(records[0].error, error);
    assert.equal(records[0].input, input);
    assert.equal(records[0].composer, composer);
    assert.equal(records[0].sessionId, sessionId);
    assert.equal(actions.at(-1), phase);
    assert.equal(actions.filter(action => action === phase).length, 1);
    assert.equal(actions.includes("mark"), phase === "enter");
  }
});

test("failed submission snapshots distinguish duplicate editors and never act on an ambiguous locator", async () => {
  for (const mode of ["unique", "duplicate", "absent", "not-editable", "different-session", "missing-session", "unknown-status"]) {
    const report = {}, calls = [], count = mode === "absent" ? 0 : mode === "duplicate" ? 2 : 1;
    const sessionId = privateCanary, error = Object.assign(new Error(privateCanary), { name: "TimeoutError" });
    const composer = { async count() { return mode === "absent" ? 0 : 1; },
      async getAttribute(name) { calls.push("status"); assert.equal(name, "data-composer-status"); return mode === "unknown-status" ? privateCanary : "cancelled"; },
      locator(selector) {
        assert.ok(['.aislash-editor-input[contenteditable="true"][role="textbox"]:visible',
          '.ui-prompt-input-editor__input[contenteditable="true"][role="textbox"]:visible'].includes(selector));
        calls.push(selector);
        return { count: async () => mode === "absent" ? 0 : selector.includes("aislash") || mode === "duplicate" ? 1 : 0 };
      } };
    const input = { async count() { return count; }, async isEditable() { calls.push("editable"); return mode !== "not-editable"; } };
    const capture = nativeFunction("recordSubmissionFailure", { report,
      async bounded(promise, code, timeout) { assert.equal(code, "CURSOR_APP_SUBMIT_DIAGNOSTICS_TIMEOUT"); assert.equal(timeout, 1000); return promise; },
      page: { async evaluate(fn, id) {
        const composerId = mode === "different-session" ? "different-synthetic-session" : mode === "missing-session" ? undefined : sessionId;
        const read = runInNewContext("(" + fn.toString() + ")", { window: { driver: { async executeCommand(command) {
          assert.equal(command, "workbench.action.devGetComposerDataForTesting");
          return { composerId, privateData: privateCanary };
        } } } });
        return read(id);
      } },
    });
    await capture({ composer, input, sessionId, phase: "fill", error });
    const value = report.nativeSubmit;
    assert.equal(value.readStatus, "present");
    assert.equal(value.failureKind, "timeout");
    assert.equal(value.inputCount, count);
    assert.equal(value.primaryInputCount, mode === "absent" ? 0 : 1);
    assert.equal(value.editingInputCount, mode === "duplicate" ? 1 : 0);
    assert.equal(value.editable, count === 1 ? mode !== "not-editable" : null);
    assert.equal(value.selectedSessionMatches, mode === "missing-session" ? null : mode !== "different-session");
    assert.equal(value.composerStatus, mode === "absent" ? "absent" : mode === "unknown-status" ? "other" : "cancelled");
    assert.equal(calls.includes("editable"), count === 1);
    assert.equal(calls.includes("status"), mode !== "absent");
    assert.equal(JSON.stringify(value).includes(privateCanary), false);
    await capture({ phase: "enter", error: new Error("later error") });
    assert.equal(report.nativeSubmit, value);
  }
});

test("unavailable submission diagnostics preserve the original phase and failure without inventing zero counts", async () => {
  for (const failure of ["read", "timeout"]) {
    const report = {}, error = new Error("strict mode violation " + privateCanary);
    const capture = nativeFunction("recordSubmissionFailure", { report,
      async bounded(promise) { await promise.catch(() => {}); throw new Error(privateCanary); },
      page: { evaluate: async () => true },
    });
    const composer = { count: async () => { if (failure === "read") throw new Error(privateCanary); return 1; },
      getAttribute: async () => "cancelled", locator: () => ({ count: async () => 1 }) };
    const input = { count: async () => 2 };
    await capture({ composer, input, sessionId: privateCanary, phase: "fill", error });
    assert.equal(report.nativeSubmit.readStatus, "unavailable");
    assert.equal(report.nativeSubmit.failureKind, "ambiguous");
    assert.equal(report.nativeSubmit.phase, "fill");
    for (const key of ["composerCount", "inputCount", "primaryInputCount", "editingInputCount", "editable", "selectedSessionMatches"]) {
      assert.equal(report.nativeSubmit[key], null);
    }
    assert.equal(JSON.stringify(report).includes(privateCanary), false);
  }
});


test("a hung diagnostic read cannot hold submission failure open beyond its own bounded budget", async () => {
  const report = {}, original = new Error("strict mode violation " + privateCanary);
  const bounded = nativeFunction("bounded", { setTimeout, clearTimeout });
  const capture = nativeFunction("recordSubmissionFailure", { report, bounded,
    page: { evaluate: async () => true } });
  const composer = { count: () => new Promise(() => {}), locator: () => ({ count: async () => 1 }) };
  const input = { count: async () => 2 };
  await capture({ composer, input, sessionId: privateCanary, phase: "fill", error: original });
  assert.equal(report.nativeSubmit.readStatus, "unavailable");
  assert.equal(report.nativeSubmit.phase, "fill");
  assert.equal(report.nativeSubmit.failureKind, "ambiguous");
  assert.equal(JSON.stringify(report).includes(privateCanary), false);
});


test("the pending-shell interruption fixture also submits only through its session's primary input", async () => {
  const actions = [], finished = new Error("submission observed"), sessionId = "interrupted-session";
  const input = { async fill(value) { actions.push(["fill", value]); }, async press(key) { actions.push(["press", key]); throw finished; } };
  const interrupt = nativeFunction("interruptPendingShell", { agent: { runs: [] }, report: {}, interruption: undefined,
    workspace: "/owned/workspace", interruptedFixture: { prompt: "synthetic interruption" }, async openSession() { return sessionId; },
    page: { locator(selector) {
      assert.equal(selector, '[data-composer-id="interrupted-session"][data-composer-status]:visible');
      return { locator(inputSelector) {
        assert.equal(inputSelector, '.aislash-editor-input[contenteditable="true"][role="textbox"]:visible');
        return input;
      } };
    } },
  });
  await assert.rejects(interrupt(), error => error === finished);
  assert.deepEqual(actions, [["fill", "synthetic interruption"], ["press", "Enter"]]);
});

test("restart identity follows ChildProcess lifetimes and accepts a recycled PID", async () => {
  const body = source.split('  report.stage = "app-restart";')[1].split('  await openSession(firstSession);')[0];
  for (const outcome of ["recycled-pid", "old-live", "new-closed", "same-child"]) {
    const old = { pid: 201, exitCode: null, signalCode: null };
    const context = { app: old, check, checkpointReport() {}, firstWorkspace: "/owned/workspace", workspace: "/owned/other",
      async stopApp() { if (outcome !== "old-live") old.exitCode = 0; },
      async assertProcessesStopped() {}, assertWriteback() {},
      async startApp() { context.app = outcome === "same-child" ? old
        : { pid: 201, exitCode: outcome === "new-closed" ? 0 : null, signalCode: null }; },
    };
    const run = runInNewContext("(async () => {" + body + "})", context);
    if (outcome === "recycled-pid") await run();
    else await assert.rejects(run(), { code: "CURSOR_APP_RESTART_IDENTITY" });
  }
});

test("macOS observations retire only after a complete clear audit and can be captured for the next launch", async () => {
  const observedMacosProcesses = new Map([[201, "first-launch"]]);
  let remains = true, fails = false;
  const audit = nativeFunction("assertProcessesStopped", { observedMacosProcesses, windows: undefined, macos: {},
    async ownedProcessesRemain() { if (fails) throw Object.assign(new Error("unavailable"), { code: "AUDIT_FAILED" }); return remains; },
    async delay() {},
  });
  await assert.rejects(audit(), { code: "CURSOR_APP_CLEANUP_DESCENDANTS" });
  assert.equal(observedMacosProcesses.get(201), "first-launch");
  fails = true;
  await assert.rejects(audit(), { code: "AUDIT_FAILED" });
  assert.equal(observedMacosProcesses.size, 1);
  fails = false; remains = false;
  await audit();
  assert.equal(observedMacosProcesses.size, 0);
  observedMacosProcesses.set(201, "second-launch");
  remains = true;
  await assert.rejects(audit(), { code: "CURSOR_APP_CLEANUP_DESCENDANTS" });
  assert.equal(observedMacosProcesses.get(201), "second-launch");
});

test("progress persistence failures preserve the first native failure and private fields never reach the writer", () => {
  const report = { status: "FAIL", stage: "native-submit", errorCode: "CURSOR_APP_DRIVER", evidence: {} };
  const persist = nativeFunction("checkpointReport", { report, memoryRequests: [], agent: undefined, activeHookTiming: undefined,
    reportDir: "/owned/report", expectedVersion: "3.21.18", expectedNodeMajor: "24",
    writeCursorAppProgress() { throw new Error(privateCanary); },
  });
  persist();
  assert.equal(report.errorCode, "CURSOR_APP_DRIVER");
  assert.equal(report.stage, "native-submit");
  assert.equal(JSON.stringify(report).includes(privateCanary), false);
});


test("driver readiness reports absent pages, absent drivers, evaluation rejection and success without changing page selection", async (t) => {
  for (const mode of ["page-absent", "driver-absent", "evaluation-rejected", "ready", "first-page-only", "cdp-failed"]) {
    let clock = 0, evaluations = 0;
    const child = childProcess(), report = { errorCode: "CURSOR_APP_DRIVER" }, selected = [], deadlines = [];
    t.after(() => { child.stdout.end(); child.stderr.end(); });
    const first = { url: () => "file:///" + privateCanary + "/workbench.html", setDefaultTimeout() {},
      async evaluate() {
        selected.push("first"); evaluations += 1;
        if (mode === "evaluation-rejected") throw new Error("Execution context was destroyed " + privateCanary);
        return mode === "ready" && evaluations >= 2;
      } };
    const second = { url: () => "file:///workbench.html?" + privateCanary,
      async evaluate() { selected.push("second"); return true; } };
    const bounded = nativeFunction("bounded", { setTimeout, clearTimeout });
    const waitFor = nativeFunction("waitFor", { app: child, bounded, Date: { now: () => clock },
      async delay(milliseconds) { assert.equal(milliseconds, 200); clock += mode === "ready" ? 200 : 90000; } });
    const waitForDriverReady = nativeFunction("waitForDriverReady", { app: child, Date: { now: () => clock }, setTimeout, clearTimeout,
      async delay(milliseconds) { assert.equal(milliseconds, 200); clock += mode === "ready" ? 200 : 90000; } });
    const original = Object.assign(new Error(privateCanary), { code: "SYNTHETIC_CDP_FAILURE" });
    const start = nativeFunction("startApp", {
      process: { platform: "win32" }, macos: undefined, windows: {}, report, AbortSignal,
      createCursorAppDriverDiagnostics: options => createCursorAppDriverDiagnostics({ ...options, now: () => clock }),
      appPath: "/owned/app", userData: "/owned/app-data", root: "/owned", workspace: "/owned/workspace", env: {},
      agent: { url: "http://127.0.0.1:12345" }, debugPort: 12346, spawn: () => child,
      fetch: async () => ({ ok: true }), bounded,
      chromium: { async connectOverCDP() {
        if (mode === "cdp-failed") throw original;
        return { contexts: () => [{ pages: () => mode === "page-absent" ? [] : mode === "first-page-only" ? [first, second] : [first] }] };
      } },
      async waitFor(predicate, code, deadline, onTimeout) { deadlines.push([code, deadline]); return waitFor(predicate, code, deadline, onTimeout); },
      async waitForDriverReady(predicate, deadline, driver) {
        deadlines.push(["CURSOR_APP_DRIVER", deadline]); return waitForDriverReady(predicate, deadline, driver);
      },
    });
    if (mode === "ready") await start();
    else await assert.rejects(start(), error => mode === "cdp-failed" ? error === original : error.code === "CURSOR_APP_DRIVER");
    const value = report.appDriver;
    assert.equal(report.errorCode, "CURSOR_APP_DRIVER");
    assert.equal(value.cdpConnected, mode !== "cdp-failed");
    assert.equal(value.outcome, mode === "ready" ? "ready" : "failed");
    assert.equal(value.timeoutKind, ["ready", "cdp-failed"].includes(mode) ? "none" : "overall");
    assert.equal(selected.includes("second"), false);
    if (mode === "cdp-failed") {
      assert.equal(value.firstProbe, null); assert.equal(value.waitElapsedMs, null); assert.equal(value.probeCount, 0);
    } else {
      assert.deepEqual(deadlines.at(-1), ["CURSOR_APP_DRIVER", 90000]);
      assert.equal(value.lastProbe.contextCount, 1);
      assert.equal(value.lastProbe.pageCount, mode === "page-absent" ? 0 : mode === "first-page-only" ? 2 : 1);
      assert.equal(value.lastProbe.workbenchCount, value.lastProbe.pageCount);
      assert.equal(value.lastProbe.evaluation, mode === "page-absent" ? "not-started" : mode === "evaluation-rejected" ? "rejected" : "resolved");
      assert.equal(value.lastProbe.driverState, mode === "ready" ? "ready" : ["driver-absent", "first-page-only"].includes(mode) ? "absent" : "unobserved");
      if (mode === "evaluation-rejected") assert.equal(value.lastProbe.evaluationFailure, "context-destroyed");
      if (mode === "ready") {
        assert.equal(value.firstProbe.driverState, "absent"); assert.equal(value.probeCount, 2);
        assert.equal(value.waitElapsedMs, 200);
      }
    }
    assert.equal(JSON.stringify(report).includes(privateCanary), false);
  }
});

// Virtual time for readiness tests: timers fire in due order (one may be made late), and pending promise work drains
// between them. External events such as an evaluation settling are scheduled at absolute times.
function virtualClock({ lateMs = () => 0 } = {}) {
  let clock = 0, sequence = 0;
  const timers = new Map();
  const at = (time, callback) => { const id = ++sequence; timers.set(id, { time, callback, id }); return id; };
  return { at, now: () => clock,
    setTimeout: (callback, milliseconds) => at(clock + milliseconds + lateMs(clock + milliseconds), callback),
    clearTimeout: id => { timers.delete(id); },
    async run() {
      for (let step = 0; step < 1000; step++) {
        for (let turn = 0; turn < 10; turn++) await new Promise(setImmediate);
        const [next] = [...timers.values()].sort((a, b) => a.time - b.time || a.id - b.id);
        if (!next) return;
        timers.delete(next.id); clock = Math.max(clock, next.time); next.callback();
      }
      throw new Error("virtual clock did not settle");
    } };
}
// Starts the App through the real readiness helper; evaluate(n) returns the n-th readiness evaluation's promise.
async function driverReadiness(t, { platform = "win32", lateMs, evaluate, events = () => {} }) {
  const clock = virtualClock({ lateMs }), child = childProcess(), report = {}, starts = [];
  let inFlight = 0, maxInFlight = 0, outcome, settledReport;
  t.after(() => { child.stdout.end(); child.stderr.end(); });
  const page = { url: () => "file:///workbench.html", setDefaultTimeout() {},
    evaluate(callback) {
      if (!String(callback).includes("Boolean(window.driver)")) return Promise.resolve();
      starts.push(clock.now()); inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      return Promise.resolve(evaluate(starts.length, clock)).finally(() => { inFlight -= 1; });
    } };
  const delay = milliseconds => new Promise(resolve => clock.setTimeout(resolve, milliseconds));
  const bounded = nativeFunction("bounded", { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const waitFor = nativeFunction("waitFor", { app: child, bounded, Date: { now: clock.now }, delay });
  const waitForDriverReady = nativeFunction("waitForDriverReady", { app: child, Date: { now: clock.now },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, delay });
  const start = nativeFunction("startApp", { process: { platform }, macos: undefined, windows: platform === "win32" ? {} : undefined,
    report, AbortSignal, Date: { now: clock.now },
    createCursorAppDriverDiagnostics: options => createCursorAppDriverDiagnostics({ ...options, now: clock.now }),
    appPath: "/owned/app", userData: "/owned/app-data", root: "/owned", workspace: "/owned/workspace", env: {},
    agent: { url: "http://127.0.0.1:12345" }, debugPort: 12346, spawn: () => child, fetch: async () => ({ ok: true }),
    bounded, waitFor, waitForDriverReady,
    chromium: { connectOverCDP: async () => ({ contexts: () => [{ pages: () => [page] }] }) } });
  events(clock, child);
  const done = start().then(() => ({ ok: true }), error => ({ ok: false, code: error.code }))
    .then(value => { outcome = { ...value, at: clock.now() }; settledReport = JSON.stringify(report); });
  await clock.run(); await done;
  return { outcome, report, settledReport, starts, maxInFlight, clock };
}
const settleAt = (clock, time, settle) => new Promise((resolve, reject) => clock.at(time, () => settle(resolve, reject)));

test("a slow driver evaluation stays the only one in flight and its result before the deadline counts", async (t) => {
  const run = await driverReadiness(t, { evaluate: (n, clock) => settleAt(clock, 7000, resolve => resolve(true)) });
  assert.deepEqual(run.outcome, { ok: true, at: 7000 });
  assert.deepEqual(run.starts, [0]);
  assert.equal(run.maxInFlight, 1);
  const value = run.report.appDriver;
  assert.equal(value.outcome, "ready"); assert.equal(value.timeoutKind, "none");
  assert.equal(value.probeCount, 1); assert.equal(value.slowProbeCount, 1);
  assert.equal(value.lastProbe.slowAtElapsedMs, 5000); assert.equal(value.lastProbe.completedElapsedMs, 7000);
  assert.equal(value.lastProbe.driverState, "ready"); assert.equal(value.waitElapsedMs, 7000);
});

test("a driver evaluation that never returns fails only at the strict deadline and late results cannot change it", async (t) => {
  for (const [platform, deadline] of [["win32", 90000], ["linux", 30000]]) {
    for (const late of [undefined, resolve => resolve(true),
      (resolve, reject) => reject(new Error("Target page, context or browser has been closed"))]) {
      const run = await driverReadiness(t, { platform,
        evaluate: (n, clock) => late ? settleAt(clock, deadline + 10, late) : new Promise(() => {}) });
      assert.deepEqual(run.outcome, { ok: false, code: "CURSOR_APP_DRIVER", at: deadline });
      assert.deepEqual(run.starts, [0]);
      const value = run.report.appDriver;
      assert.equal(value.outcome, "failed"); assert.equal(value.timeoutKind, "overall");
      assert.equal(value.waitElapsedMs, deadline); assert.equal(value.slowProbeCount, 1);
      assert.equal(value.lastProbe.evaluation, "pending"); assert.equal(value.lastProbe.slowAtElapsedMs, 5000);
      assert.equal(value.lastProbe.completedElapsedMs, null);
      assert.equal(JSON.stringify(run.report), run.settledReport);
    }
  }
});

test("a driver result observed after the deadline stays a failure when the deadline timer runs late", async (t) => {
  const run = await driverReadiness(t, { lateMs: time => time === 90000 ? 50 : 0,
    evaluate: (n, clock) => settleAt(clock, 90010, resolve => resolve(true)) });
  assert.deepEqual(run.outcome, { ok: false, code: "CURSOR_APP_DRIVER", at: 90010 });
  const value = run.report.appDriver;
  assert.equal(value.outcome, "failed"); assert.equal(value.timeoutKind, "overall");
  assert.equal(value.lastProbe.evaluation, "pending"); assert.equal(value.lastProbe.driverState, "unobserved");
  assert.equal(JSON.stringify(run.report), run.settledReport);
});

test("the App exiting during an in-flight driver evaluation fails at once without another evaluation", async (t) => {
  const run = await driverReadiness(t, { evaluate: (n, clock) => settleAt(clock, 20000, resolve => resolve(true)),
    events: (clock, child) => clock.at(6000, () => { child.exitCode = 0; child.emit("exit", 0, null); }) });
  assert.deepEqual(run.outcome, { ok: false, code: "CURSOR_APP_EXITED", at: 6000 });
  assert.deepEqual(run.starts, [0]);
  assert.equal(run.report.appDriver.outcome, "failed");
  assert.equal(run.report.appDriver.lastProbe.evaluation, "pending");
  assert.equal(JSON.stringify(run.report), run.settledReport);
});

test("slow false and rejected driver evaluations keep one in flight and never overrun the deadline", async (t) => {
  const run = await driverReadiness(t, { evaluate: (n, clock) => n === 1 ? settleAt(clock, 6000, resolve => resolve(false))
    : n === 2 ? settleAt(clock, 7200, (resolve, reject) => reject(new Error("Execution context was destroyed")))
      : true });
  assert.deepEqual(run.outcome, { ok: true, at: 7400 });
  assert.deepEqual(run.starts, [0, 6200, 7400]);
  assert.equal(run.maxInFlight, 1);
  assert.equal(run.report.appDriver.slowProbeCount, 1);
  assert.equal(run.report.appDriver.firstProbe.slowAtElapsedMs, 5000);
  assert.equal(run.report.appDriver.firstProbe.driverState, "absent");
  const tail = await driverReadiness(t, { platform: "linux", evaluate: (n, clock) => settleAt(clock, 29900, resolve => resolve(false)) });
  assert.deepEqual(tail.outcome, { ok: false, code: "CURSOR_APP_DRIVER", at: 30000 });
  assert.deepEqual(tail.starts, [0]);
});

test("a slow driver probe is recorded when its result arrives before a late slow timer", async (t) => {
  const settles = [["true", resolve => resolve(true)], ["false", resolve => resolve(false)],
    ["rejection", (resolve, reject) => reject(new Error("Execution context was destroyed"))]];
  for (const [label, settle] of settles) {
    const run = await driverReadiness(t, { lateMs: time => time === 5000 ? 3000 : 0,
      evaluate: (n, clock) => n === 1 ? settleAt(clock, 7000, settle) : true });
    assert.deepEqual(run.outcome, { ok: true, at: label === "true" ? 7000 : 7200 }, label);
    assert.deepEqual(run.starts, label === "true" ? [0] : [0, 7200], label);
    assert.equal(run.maxInFlight, 1, label);
    const value = run.report.appDriver;
    assert.equal(value.slowProbeCount, 1, label);
    assert.equal(value.firstProbe.slowAtElapsedMs, 7000, label);
    assert.equal(value.firstProbe.completedElapsedMs, 7000, label);
    assert.equal(value.firstProbe.evaluation, label === "rejection" ? "rejected" : "resolved", label);
  }
  // A slow timer that fires on time and the completed result do not count the same probe twice.
  const onTime = await driverReadiness(t, { evaluate: (n, clock) => settleAt(clock, 7000, resolve => resolve(true)) });
  assert.equal(onTime.report.appDriver.slowProbeCount, 1);
  assert.equal(onTime.report.appDriver.lastProbe.slowAtElapsedMs, 5000);
});

test("readiness observers and predicate errors keep their existing precedence", async () => {
  const observer = () => { throw new Error(privateCanary); };
  let clock = 0;
  const helper = nativeFunction("waitForDriverReady", { app: undefined, Date: { now: () => clock },
    setTimeout: (callback, milliseconds) => setImmediate(() => { clock += milliseconds; callback(); }), clearTimeout: clearImmediate,
    async delay() { assert.fail("a pending evaluation must not poll"); } });
  await assert.rejects(helper(() => new Promise(() => {}), 90000, { closeAt: observer, slow: observer, timeout: observer }),
    { code: "CURSOR_APP_DRIVER" });
  const original = Object.assign(new Error(privateCanary), { code: "SYNTHETIC_PREDICATE_FAILURE" });
  await assert.rejects(helper(() => { throw original; }, 90000, { closeAt() {}, slow() {}, timeout() {} }), error => error === original);
});

test("readiness timeout observers cannot replace predicate or overall timeout errors", async () => {
  const observer = () => { throw new Error(privateCanary); };
  const bounded = nativeFunction("bounded", { setTimeout: callback => setImmediate(callback), clearTimeout: clearImmediate });
  await assert.rejects(bounded(new Promise(() => {}), "CURSOR_APP_DRIVER", 5000, observer), { code: "CURSOR_APP_DRIVER" });
  let clock = 0;
  const waitFor = nativeFunction("waitFor", { app: undefined, bounded: promise => promise, Date: { now: () => clock },
    async delay() { clock = 90000; } });
  await assert.rejects(waitFor(() => false, "CURSOR_APP_DRIVER", 90000, observer), { code: "CURSOR_APP_DRIVER" });
});


async function readinessFailureFixture(options = {}) {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const current = { phase: "session", appLaunch: 1, sessionId, runIndex: null, observedMs: {} };
  const report = {}, readyHookSessions = new Map(), collected = [], checkpoints = [], deadlines = [], polls = [];
  let clock = 0, resolveRead, resolveDiagnostics, timerId = 0, reads = 0, predicateTimers = 0;
  const timers = new Set();
  const original = Object.assign(new Error(privateCanary), { code: "CURSOR_APP_HOOK_LOG_READ_FAILED" });
  const bounded = nativeFunction("bounded", {
    setTimeout(callback, milliseconds) {
      const id = ++timerId; timers.add(id); deadlines.push(milliseconds);
      if (milliseconds === 5000) predicateTimers += 1;
      if (milliseconds === 5000 && (options.predicateTimeout || options.predicateTimeoutAfterObservation && predicateTimers === 2)
        || options.diagnosticTimeout && milliseconds === 1000) {
        queueMicrotask(() => { if (timers.has(id)) { clock += milliseconds; callback(); } });
      }
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  });
  const waitFor = nativeFunction("waitFor", { app: undefined, bounded, Date: { now: () => clock },
    async delay(milliseconds) { polls.push(milliseconds); clock += 15000; } });
  const observe = nativeFunction("observeHookTiming", { activeHookTiming: current, appStartedAt: 0,
    userData: "/owned/app-data", agent: { runs: [] }, readyHookSessions, Date: { now: () => clock },
    async collectCursorAppHookTiming() {
      reads += 1;
      if (options.readRejected) throw original;
      if (options.predicateTimeout || options.predicateTimeoutAfterObservation && reads === 2) return new Promise(resolve => { resolveRead = resolve; });
      return projectCursorAppHookTiming({ phase: "session", readStatus: "present", currentLogFiles: 1,
        requiredUserHooksLoaded: true, sessionStartReady: false });
    },
  });
  const finish = nativeFunction("finishHookTiming", { activeHookTiming: current, report });
  const gate = nativeFunction("waitForHookReady", { process: { platform: options.platform ?? "darwin" }, activeHookTiming: current,
    appLaunch: 1, appStartedAt: 0, userData: "/owned/app-data", report, bounded, waitFor, Date: { now: () => clock },
    beginHookTiming(phase, id) { assert.equal(phase, "session"); assert.equal(id, sessionId); },
    observeHookTiming: observe, finishHookTiming: finish,
    checkpointReport() { checkpoints.push(JSON.parse(JSON.stringify(report))); },
    async collectCursorAppSessionHookDiagnostics(input) {
      collected.push({ ...input });
      if (options.diagnosticRejected) throw new Error(privateCanary);
      if (options.diagnosticTimeout) return new Promise(resolve => { resolveDiagnostics = resolve; });
      return projectCursorAppSessionHookDiagnostics({ readStatus: "present", filesRead: 1, currentLogFiles: 1,
        unscopedRequests: 1, ownedExecutionBlocks: 1, filteredExecutionBlocks: { parse: 1 }, executions: [] });
    },
  });
  let error;
  try { await gate("session", sessionId); } catch (caught) { error = caught; }
  return { report, error, original, current, readyHookSessions, collected, checkpoints, deadlines, polls,
    sessionId, resolveRead, resolveDiagnostics, timers };
}

test("first-session overall timeout preserves the last completed observation and collects without a model turn", async () => {
  const value = await readinessFailureFixture();
  assert.equal(value.error.code, "CURSOR_APP_SESSION_START_READY_TIMEOUT");
  const failure = value.report.hookReadinessFailure;
  assert.equal(failure.timeoutKind, "overall");
  assert.equal(failure.waitElapsedMs, 30000);
  assert.equal(failure.lastObservationElapsedMs, 15000);
  assert.equal(failure.observationPending, false);
  assert.equal(failure.lastObservation.requiredUserHooksLoaded, true);
  assert.equal(failure.lastObservation.sessionStartReady, false);
  assert.equal(failure.sessionDiagnosticsStatus, "completed");
  assert.equal(failure.sessionStart.filteredExecutionBlocks.parse, 1);
  assert.deepEqual(value.collected, [{ home: "/owned/app-data", startedAt: 0, sessionId: value.sessionId }]);
  assert.deepEqual(value.deadlines, [5000, 5000, 1000]);
  assert.deepEqual(value.polls, [200, 200]);
  assert.equal(value.checkpoints[1].hookReadinessFailure.sessionDiagnosticsStatus, "not-requested");
  assert.equal(value.checkpoints[1].errorCode, "CURSOR_APP_SESSION_START_READY_TIMEOUT");
  assert.equal(value.report.hookTimings.length, 1);
  assert.equal(value.timers.size, 0);
  for (const secret of [value.sessionId, "/owned/app-data", privateCanary]) assert.equal(JSON.stringify(value.report).includes(secret), false);
});

test("a pending readiness read retains its 5s timeout and cannot mutate the frozen failure after resolving", async () => {
  const value = await readinessFailureFixture({ predicateTimeout: true });
  assert.equal(value.error.code, "CURSOR_APP_SESSION_START_READY_TIMEOUT");
  const failure = value.report.hookReadinessFailure;
  assert.equal(failure.timeoutKind, "predicate");
  assert.equal(failure.waitElapsedMs, 5000);
  assert.equal(failure.lastObservationElapsedMs, null);
  assert.equal(failure.lastObservation, null);
  assert.equal(failure.observationPending, true);
  const before = JSON.stringify(value.report);
  value.resolveRead({ readStatus: "present", currentLogFiles: 1, requiredUserHooksLoaded: true, sessionStartReady: true });
  await new Promise(setImmediate);
  assert.equal(JSON.stringify(value.report), before);
  assert.equal(value.readyHookSessions.size, 0);
  assert.equal(value.current.snapshot, undefined);
  assert.equal(value.timers.size, 0);
});

test("failed or late diagnostic collection cannot replace the first readiness error or infer a turn", async () => {
  for (const diagnosticTimeout of [false, true]) {
    const value = await readinessFailureFixture({ readRejected: true, diagnosticRejected: !diagnosticTimeout, diagnosticTimeout });
    assert.equal(value.error, value.original);
    const failure = value.report.hookReadinessFailure;
    assert.equal(failure.code, "CURSOR_APP_HOOK_LOG_READ_FAILED");
    assert.equal(failure.timeoutKind, "none");
    assert.equal(failure.observationPending, false);
    assert.equal(failure.sessionDiagnosticsStatus, diagnosticTimeout ? "timeout" : "failed");
    assert.equal(failure.sessionStart.readStatus, "unavailable");
    assert.equal(Object.hasOwn(value.collected[0], "turnId"), false);
    const before = JSON.stringify(value.report);
    value.resolveDiagnostics?.({ readStatus: "present", unscopedRequests: 99, raw: privateCanary });
    await new Promise(setImmediate);
    assert.equal(JSON.stringify(value.report), before);
    assert.equal(value.timers.size, 0);
  }
});

test("a later pending readiness read preserves the previous completed observation", async () => {
  const value = await readinessFailureFixture({ predicateTimeoutAfterObservation: true });
  const failure = value.report.hookReadinessFailure;
  assert.equal(failure.timeoutKind, "predicate");
  assert.equal(failure.waitElapsedMs, 20000);
  assert.equal(failure.lastObservationElapsedMs, 0);
  assert.equal(failure.lastObservation.requiredUserHooksLoaded, true);
  assert.equal(failure.lastObservation.sessionStartReady, false);
  assert.equal(failure.observationPending, true);
  const before = JSON.stringify(value.report);
  value.resolveRead({ requiredUserHooksLoaded: true, sessionStartReady: true });
  await new Promise(setImmediate);
  assert.equal(JSON.stringify(value.report), before);
  assert.equal(value.readyHookSessions.size, 0);
});

test("an outer timeout during session diagnostics recovers the first failure from its earlier checkpoint", async () => {
  const value = await readinessFailureFixture({ diagnosticTimeout: true });
  const checkpoint = { status: "FAIL", client: "cursor", kind: "app-native-session-flows", platform: "darwin",
    node: "24.22.0", version: "3.21.18", evidence: {}, ...value.checkpoints[1] };
  const output = await collectCursorAppNativeReport({ expected: { expectedVersion: "3.21.18", platform: "darwin" },
    fallback: { status: "FAIL", evidence: {} }, execution: classifyCursorAppExecution({ code: "ETIMEDOUT" }),
    exitErrorCode: "CURSOR_APP_NATIVE_EXIT", async readReport(name) {
      if (name === "report.json") throw Object.assign(new Error(privateCanary), { code: "ENOENT" });
      return JSON.stringify(checkpoint);
    } });
  assert.equal(output.errorCode, "CURSOR_APP_SESSION_START_READY_TIMEOUT");
  assert.equal(output.hookReadinessFailure.code, output.errorCode);
  assert.equal(output.hookReadinessFailure.sessionDiagnosticsStatus, "not-requested");
  assert.equal(output.hookReadinessFailure.lastObservation.requiredUserHooksLoaded, true);
  assert.equal(output.nativeExecution.status, "timeout");
  assert.equal(output.nativeExecution.reportSource, "progress");
  assert.equal(output.nativeExecution.finalReport, "missing");
  assert.equal(output.stage, "hook-session-ready");
  assert.equal(JSON.stringify(output).includes(privateCanary), false);
});

test("Windows readiness failures keep the frozen first failure and recover it from the progress checkpoint", async () => {
  const overall = await readinessFailureFixture({ platform: "win32" });
  assert.equal(overall.error.code, "CURSOR_APP_SESSION_START_READY_TIMEOUT");
  assert.equal(overall.report.hookReadinessFailure.timeoutKind, "overall");
  assert.equal(overall.report.hookReadinessFailure.sessionDiagnosticsStatus, "completed");
  assert.deepEqual(overall.deadlines, [5000, 5000, 1000]);
  const pending = await readinessFailureFixture({ platform: "win32", predicateTimeout: true });
  assert.equal(pending.report.hookReadinessFailure.timeoutKind, "predicate");
  const before = JSON.stringify(pending.report);
  pending.resolveRead({ readStatus: "present", currentLogFiles: 1, requiredUserHooksLoaded: true, sessionStartReady: true });
  await new Promise(setImmediate);
  assert.equal(JSON.stringify(pending.report), before);
  assert.equal(pending.readyHookSessions.size, 0);
  const late = await readinessFailureFixture({ platform: "win32", diagnosticTimeout: true });
  const checkpoint = { status: "FAIL", client: "cursor", kind: "app-native-session-flows", platform: "win32",
    node: "24.22.0", version: "3.27.14", evidence: {}, ...late.checkpoints[1],
    hookTimings: [projectCursorAppHookTiming({ phase: "session", appLaunch: 1 })] };
  const output = await collectCursorAppNativeReport({ expected: { expectedVersion: "3.27.14", platform: "win32" },
    fallback: { status: "FAIL", evidence: {} }, execution: classifyCursorAppExecution({ code: "ETIMEDOUT" }),
    exitErrorCode: "CURSOR_APP_NATIVE_EXIT", async readReport(name) {
      if (name === "report.json") throw Object.assign(new Error(privateCanary), { code: "ENOENT" });
      return JSON.stringify(checkpoint);
    } });
  assert.equal(output.errorCode, "CURSOR_APP_SESSION_START_READY_TIMEOUT");
  assert.equal(output.stage, "hook-session-ready");
  assert.equal(output.hookReadinessFailure.code, output.errorCode);
  assert.equal(output.hookReadinessFailure.sessionDiagnosticsStatus, "not-requested");
  // Windows reports keep the readiness failure but still carry no per-phase Hook timing.
  assert.equal(Object.hasOwn(output, "hookTimings"), false);
  assert.equal(JSON.stringify(output).includes(privateCanary), false);
});

test("timeline marks record launches, new sessions and the step before Enter on every platform without waiting", async () => {
  let now = 100;
  const checkTimeline = { launches: [], sessions: [] };
  const mark = nativeFunction("markTimeline", { checkTimeline, Date: { now: () => now } });
  mark("launch"); now = 120; mark("create", "first", 105); now = 130; mark("submit", "first"); mark("submit", "unknown");
  now = 200; mark("launch"); now = 210; mark("submit", "first");
  assert.deepEqual(JSON.parse(JSON.stringify(checkTimeline)), { launches: [100, 200], sessions: [{ id: "first", launch: 1,
    requestedAt: 105, observedAt: 120, submits: [{ launch: 1, at: 130 }, { launch: 2, at: 210 }] }] });
  // The launch mark comes right before the spawn on every platform.
  for (const platform of ["linux", "darwin", "win32"]) {
    const order = [], stop = new Error("spawn observed");
    const start = nativeFunction("startApp", { process: { platform }, report: {}, macos: undefined, windows: platform === "win32" ? {} : undefined,
      appPath: "/owned/app", root: "/owned", workspace: "/owned/workspace", agent: { url: "http://127.0.0.1:1" }, debugPort: 1, env: {},
      markTimeline(kind) { order.push(kind); }, spawn() { order.push("spawn"); throw stop; } });
    await assert.rejects(start(), (error) => error === stop);
    assert.deepEqual(order, ["launch", "spawn"], platform);
  }
  const selected = "11111111-1111-4111-8111-111111111111", marks = [], order = [];
  for (const resumed of [false, true]) {
    const open = nativeFunction("openSession", { report: {}, turns: [], agent: { runs: [] }, bounded: (promise) => promise,
      Date: { now: () => { order.push("now"); return 7; } }, markTimeline(...args) { marks.push(args); },
      page: { async evaluate(callback, id) { order.push("evaluate"); return id ? undefined : { composerId: selected }; },
        locator: () => ({ count: async () => 1 }) },
      async waitFor(predicate) { assert.equal(await predicate(), true); } });
    await open(resumed ? selected : undefined);
  }
  assert.deepEqual(order.slice(0, 2), ["now", "evaluate"]);
  assert.deepEqual(marks, [["create", selected, 7]]);
  const calls = [];
  const submit = nativeFunction("submitPrompt", { markHookSubmit() { calls.push("mark"); },
    markTimeline(kind, id) { calls.push(`${kind}:${id}`); }, page: {}, bounded: (promise) => promise });
  await submit({ async fill() { calls.push("fill"); }, async press(key) { calls.push(key); } }, { prompt: "synthetic" }, { sessionId: "first" });
  assert.deepEqual(calls, ["fill", "mark", "submit:first", "Enter"]);
  const actions = [], finished = new Error("submission observed");
  const input = { async fill() { actions.push("fill"); }, async press(key) { actions.push(key); throw finished; } };
  const interrupt = nativeFunction("interruptPendingShell", { agent: { runs: [] }, report: {}, interruption: undefined,
    workspace: "/owned/workspace", interruptedFixture: { prompt: "synthetic interruption" }, async openSession() { return "interrupted"; },
    markTimeline(kind, id) { actions.push(`${kind}:${id}`); }, page: { locator: () => ({ locator: () => input }) } });
  await assert.rejects(interrupt(), (error) => error === finished);
  assert.deepEqual(actions, ["fill", "submit:interrupted", "Enter"]);
});

test("the final Hook timeline has its own time and size budget and never replaces the result", async () => {
  const value = { collection: "completed", readStatus: "present", filesRead: 4, launches: [{ launch: 1, logFiles: 1 }] };
  for (const outcome of ["completed", "timeout", "failed", "oversized"]) {
    const report = { status: "FAIL", errorCode: "CURSOR_APP_SESSION", stage: "session-open", evidence: { cleanup: true },
      ...(outcome === "oversized" ? { padding: "x".repeat(60 * 1024) } : {}) };
    const before = JSON.stringify(report), calls = [], waits = [];
    const record = nativeFunction("recordHookTimeline", { report, userData: "/owned/app-data", agent: { runs: ["run"] },
      checkTimeline: { launches: [1], sessions: [{ id: "first" }] }, projectCursorAppHookTimeline,
      collectCursorAppHookTimeline(input) {
        calls.push(input);
        return outcome === "timeout" ? new Promise(() => {}) : outcome === "failed" ? Promise.reject(new Error(privateCanary)) : Promise.resolve(value);
      },
      async bounded(promise, code, timeoutMs, onTimeout) {
        calls.push([code, timeoutMs]);
        if (outcome !== "timeout") return promise;
        onTimeout();
        throw Object.assign(new Error(code), { code });
      },
      async delay(milliseconds) { waits.push(milliseconds); } });
    await record();
    const { hookTimeline, ...rest } = report;
    assert.equal(JSON.stringify(rest), before, outcome);
    assert.equal(hookTimeline.collection, outcome);
    assert.equal(hookTimeline.readStatus, ["completed", "oversized"].includes(outcome) ? "present" : "unavailable");
    assert.equal(hookTimeline.launches.length, outcome === "completed" ? 1 : 0);
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ home: "/owned/app-data", launches: [1], sessions: [{ id: "first" }], runs: ["run"], hookConfigs: [] },
      ["CURSOR_APP_HOOK_TIMELINE_TIMEOUT", 2000]]);
    // A timed-out read gets a bounded chance to close its log before state cleanup.
    assert.deepEqual(waits, outcome === "timeout" ? [5000] : []);
    assert.equal(JSON.stringify(report).includes(privateCanary), false);
  }
  const final = source.slice(source.indexOf("\n}\nfinally {"));
  assert.ok(final.indexOf('report.status = "PASS"') < final.indexOf("await recordHookTimeline()")
    && final.indexOf("await recordHookTimeline()") < final.indexOf("await rm(root"));
});


test("synthetic login timing and pending config samples preserve native command order and the first failure", async () => {
  for (const failed of [false, true]) {
    const child = childProcess(), commands = [], samples = [], readiness = [], checkTimeline = { launches: [], sessions: [] };
    const failure = Object.assign(new Error("synthetic authentication failed"), { code: "CURSOR_APP_FAKE_AUTH_TIMEOUT" });
    const driver = {
      async executeCommand(name) { commands.push(name); if (failed && name === "workbench.action.devAutoLoginFakeForTesting") throw failure; },
      async whenWorkbenchRestored() { commands.push("restored"); },
    };
    const page = { url: () => "file:///workbench.html", setDefaultTimeout() {},
      async evaluate(callback) { return runInNewContext('(' + callback.toString() + ')()', { window: { driver } }); } };
    const scope = nativeScope(["recordHookConfig", "markTimeline", "startApp"], {
      process: { platform: "linux" }, checkTimeline, report: {}, macos: undefined, windows: undefined,
      hookConfigObserver: { sample(input) { samples.push(input); return new Promise(() => {}); } },
      appPath: "/owned/app", userData: "/owned/data", root: "/owned", workspace: "/owned/workspace",
      agent: { url: "http://127.0.0.1:12345" }, debugPort: 12346, env: { CURSOR_HOME: "/owned/cursor" }, AbortSignal,
      fetch: async () => ({ ok: true }), bounded: promise => promise,
      chromium: { connectOverCDP: async () => ({ contexts: () => [{ pages: () => [page] }] }) },
      async waitFor(predicate) { assert.equal(await predicate(), true); },
      async waitForDriverReady(predicate) { assert.equal(await predicate(), true); },
      async waitForHookReady(phase) { readiness.push(phase); }, spawn: () => child,
    });
    if (failed) await assert.rejects(scope.startApp(), error => error === failure); else await scope.startApp();
    assert.deepEqual(commands, ["workbench.action.devSetApplicationStorageForTesting", "workbench.action.devAutoLoginFakeForTesting", ...failed ? [] : ["restored"]]);
    assert.deepEqual(readiness, failed ? [] : ["config"]);
    assert.deepEqual(samples.map(x => x.phase), ["launch", "login-start", "login-end"]);
    assert.ok(samples.every(x => x.home === "/owned/cursor" && x.launch === 1 && x.startedAt === scope.appStartedAt));
    assert.equal(checkTimeline.logins.length, 1);
    assert.ok(checkTimeline.logins[0].startedAt <= checkTimeline.logins[0].endedAt);
    assert.equal(checkTimeline.sessions.length, 0);
    child.stdout.end(); child.stderr.end();
  }
});


test("actual Skill completion callbacks select the active probe or full turn's incremental request", () => {
  for (const profile of ["probe", "full"]) for (const operation of ["search", "add"]) {
    const preceding = Array.from({ length: profile === "probe" ? 1 : 4 }, () => ({ prompt: "normal" }));
    if (operation === "add") preceding.push({ prompt: "search", operation: "search" });
    const fixture = { sessionId: "session", prompt: operation, operation, workspaceName: "workspace" };
    const requestIndex = profile === "probe" ? operation === "search" ? 1 : 3 : operation === "search" ? 4 : 6;
    const request = { path: `/v1/memories/${operation}`, body: { synthetic: operation } };
    const memoryRequests = Array.from({ length: requestIndex }, () => ({ path: "/v1/memories/add", body: { unrelated: true } }));
    memoryRequests.push(request);
    const run = { prompt: operation, conversationId: "session", requestContextCloseCount: 1 };
    let checked = 0;
    const tools = nativeFunction("toolSteps", { profile, interruption: undefined, turns: [...preceding, fixture], memoryRequests,
      skillRoot: "/owned/skill", skillText: "installed", referenceTexts: new Map([[operation, "reference"]]),
      assertSkillMemory(actualOperation, result, actualRequest, workspaceName) {
        assert.equal(actualOperation, operation); assert.equal(result.synthetic, operation);
        assert.equal(actualRequest, request); assert.equal(workspaceName, "workspace"); checked++;
      } });
    const results = [{ kind: "read", path: "/owned/skill/SKILL.md", content: "installed" },
      { kind: "read", path: `/owned/skill/references/memorax-${operation}.md`, content: "reference" },
      { kind: "shell", exitCode: 0, stdout: JSON.stringify({ synthetic: operation }) }];
    tools(run, results); assert.equal(checked, 1);
    memoryRequests[requestIndex] = undefined;
    assert.throws(() => tools(run, results));
  }
});
