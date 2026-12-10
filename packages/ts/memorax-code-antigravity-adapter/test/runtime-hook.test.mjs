import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { disableAntigravityAdapter, readAntigravityAdapterStatus } from "../src/config.mjs";
import { buildAntigravityTurnId } from "../src/transcript-envelope.mjs";
import { fixture, hook, hookInput, json, runNode } from "./support.mjs";

const user = (step_index, content) => ({ step_index, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", content });
const step = (step_index, type, source = "SYSTEM") => ({ step_index, type, source, status: "DONE" });

async function transcript(path, ...steps) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, steps.map(s => JSON.stringify(s) + "\n").join(""));
}

async function result(f, input, env) {
  const child = await hook(f, input, env);
  assert.equal(child.status, 0, child.stderr);
  const value = JSON.parse(child.stdout);
  assert.equal(child.stdout, JSON.stringify(value) + "\n");
  return value;
}

test("new native user steps register once, preserve path and prompt spaces, and separate user-only notices", async t => {
  const f = await fixture(t, { server: true });
  const cwd = join(f.root, "workspace "), log = join(f.root, "native ", "transcript.jsonl");
  const prompt = "  Read this code:\n```xml\n<USER_REQUEST>literal</USER_REQUEST>\n```  ";
  const input = hookInput(f, { cwd, transcriptPath: log, lastUserInput: prompt.trim() });
  const record = user(0, "truncated");
  await transcript(log, { ...record, created_at: "2024-01-01T00:00:00Z", truncated_fields: ["content"] });
  await transcript(join(dirname(log), "transcript_full.jsonl"), { ...record, created_at: "2024-01-01T00:00:00Z",
    content: `<CONTEXT_SUMMARY>summary</CONTEXT_SUMMARY>\n<USER_REQUEST>\n${prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>metadata</ADDITIONAL_METADATA>` });
  f.notice = "Synthetic quota notice for the user only.";
  const concurrent = await Promise.all([result(f, input), result(f, input)]);
  const accepted = concurrent.find(value => value.injectSteps);
  assert.equal(concurrent.filter(value => value.injectSteps).length, 1);
  const [notice, context] = accepted.injectSteps;
  assert.deepEqual(notice, { systemMessage: { systemMessage: "", metadata: { user_markdown: f.notice } } });
  assert.ok(context.systemMessage.systemMessage.includes("MEMORAX_CODE_MEMORY_CLI_TRACE_CLIENT=antigravity"));
  assert.ok(context.systemMessage.systemMessage.includes(`MEMORAX_CODE_MEMORY_CLI_TRACE_SESSION_ID=${input.conversationId}`));
  assert.ok(context.systemMessage.systemMessage.includes(`literal path: ${JSON.stringify(f.memoraxCodeHome)}`));
  assert.equal(context.systemMessage.systemMessage.includes(f.notice), false);
  const commands = f.requests.filter(entry => entry.path !== "/health");
  assert.deepEqual(commands.map(entry => entry.path), ["/memory/turn-start", "/memory/search-guidance", "/memory/skill-reminder"]);
  for (const { body } of commands) {
    assert.equal(body.cwd, cwd); assert.equal(body.workspaceKind, undefined);
    assert.equal(body.transcriptPath, log); assert.equal(body.turnId, buildAntigravityTurnId(0, prompt));
  }
  assert.equal(commands[0].body.prompt, prompt);
  assert.equal((await readAntigravityAdapterStatus(f.options)).antigravityHooks.runtimeObserved, true);
  const count = f.requests.length;
  await appendFile(log, JSON.stringify(step(1, "PLANNER_RESPONSE", "MODEL")) + "\n");
  assert.deepEqual(await result(f, input), {});
  assert.equal(f.requests.length, count);
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", lastUserInput: "not matching active turn" }), { decision: "stop" });
  assert.equal(f.requests.length, count);
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" }), { decision: "stop" });
  assert.deepEqual(f.requests.at(-1), { path: "/memory/writeback", body: { version: 1, client: "antigravity", sessionId: input.conversationId,
    transcriptPath: log, cwd, turnId: buildAntigravityTurnId(0, prompt), status: "completed" } });
  assert.deepEqual(await result(f, input), {});
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" }), { decision: "stop" });
  assert.equal(f.requests.length, count + 1);
});

test("SessionStart and resumed foreground conversations recover under pinned homes; stale generations cannot revive", async t => {
  const f = await fixture(t, { server: true });
  f.healthy = false;
  const seen = join(f.root, "recovery.json");
  await writeFile(f.options.memoraxCodeCommand, `import {writeFileSync} from "node:fs";writeFileSync(${JSON.stringify(seen)},JSON.stringify(process.argv.slice(2)));console.log('{"ok":true}');\n`);
  const env = { MEMORAX_CODE_ANTIGRAVITY_ENSURE_TIMEOUT_MS: "200", MEMORAX_CODE_ANTIGRAVITY_START_TIMEOUT_MS: "3000" };
  const input = hookInput(f, { hookEventName: "SessionStart" });
  assert.deepEqual(await result(f, input, env), {});
  assert.deepEqual((await json(seen)).slice(0, 5), ["start", "--home", f.memoraxCodeHome, "--antigravity-home", f.antigravityHome]);
  assert.ok((await json(seen)).includes("--preserve-clients"));
  assert.ok((await readAntigravityAdapterStatus(f.options)).antigravityHooks.runtimeObserved);
  await rm(seen);
  await transcript(input.transcriptPath, user(3, "resumed prompt"));
  await result(f, { ...input, hookEventName: "PreInvocation" }, env);
  assert.ok(existsSync(seen));
  await rm(seen);
  let arrived, release;
  const firstHealth = new Promise(resolve => { arrived = resolve; });
  const released = new Promise(resolve => { release = resolve; });
  f.beforeReply = async ({ path }) => { if (path === "/health") { arrived(); await released; } };
  const pending = result(f, input, { ...env, MEMORAX_CODE_ANTIGRAVITY_ENSURE_TIMEOUT_MS: "3000" });
  try {
    await firstHealth;
    assert.equal((await disableAntigravityAdapter(f.options)).ok, true);
  } finally { release(); }
  assert.deepEqual(await pending, {});
  const count = f.requests.length;
  assert.deepEqual(await result(f, input), {});
  assert.deepEqual(await result(f, { ...input, hookEventName: "PreInvocation" }), {});
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "ERROR" }), { decision: "stop" });
  assert.equal(f.requests.length, count); assert.equal(existsSync(seen), false);
});

test("explicit no-workspace prompts and terminal Stop use the same identity; missing or mismatched Stop does not consume it", async t => {
  const f = await fixture(t, { server: true });
  const input = hookInput(f, { transcriptPath: undefined, artifactDirectoryPath: join(f.root, "brain", "session-1"), workspacePaths: [] });
  const path = join(input.artifactDirectoryPath, ".system_generated", "logs", "transcript.jsonl");
  for (const [index, terminationReason] of ["USER_CANCELED", "ERROR", "MAX_INVOCATIONS"].entries()) {
    await transcript(path, user(index, "prompt " + index));
    await result(f, input);
    for (const { body } of f.requests.filter(entry => entry.body)) {
      assert.equal(body.cwd, undefined);
      assert.equal(body.workspaceKind, "projectless");
    }
    const count = f.requests.length;
    assert.deepEqual(await result(f, { ...input, hookEventName: "Stop" }), { decision: "stop" });
    assert.deepEqual(await result(f, { ...input, workspacePaths: [f.root], hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" }), { decision: "stop" });
    assert.equal(f.requests.length, count);
    assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason }), { decision: "stop" });
    assert.equal(f.requests.at(-1).body.status, "aborted");
    assert.equal(f.requests.at(-1).body.turnId, buildAntigravityTurnId(index, "prompt " + index));
  }
});

test("checkpoint and explicit /compact each schedule just one supplemental reminder", async t => {
  const f = await fixture(t, { server: true });
  const directory = join(f.memoraxCodeHome, "personal-memory", "procedure-memory");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "checks.md"), "# Checks\n适用场景：验证插件时。\nInspect the checkpoint record.");
  const input = hookInput(f);
  await transcript(input.transcriptPath, user(0, "First"));
  const first = await result(f, input);
  const context = first.injectSteps.at(-1).systemMessage.systemMessage;
  assert.ok(context.includes(`Procedure directory: ${directory}`));
  assert.ok(context.includes("- checks.md — Checks | Use when: 验证插件时。"));
  assert.doesNotMatch(context, /Inspect the checkpoint record/);
  const firstCount = f.requests.length;
  await appendFile(input.transcriptPath, JSON.stringify(step(1, "CHECKPOINT")) + "\n");
  assert.deepEqual(await result(f, input), {});
  assert.equal(f.requests.length, firstCount);
  for (const [index, text] of [[2, "Second"], [3, "/compact"], [4, "Third"]]) {
    await appendFile(input.transcriptPath, JSON.stringify(user(index, text)) + "\n");
    const count = f.requests.length;
    const output = await result(f, input);
    if (text === "/compact") { assert.deepEqual(output, {}); assert.equal(f.requests.length, count); }
    else {
      assert.ok(output.injectSteps?.length);
      assert.doesNotMatch(output.injectSteps.at(-1).systemMessage.systemMessage, /Procedure directory:/);
      assert.ok(f.requests.at(-1).body.triggers.includes("post_compaction"));
    }
  }
});

test("malformed, system-only, worker, conflicting and unreadable native inputs fail before transport", async t => {
  const f = await fixture(t, { server: true }), input = hookInput(f);
  assert.deepEqual(await result(f, "invalid json"), {});
  assert.deepEqual(await result(f, { hookEventName: "Stop" }), { decision: "stop" });
  await transcript(input.transcriptPath, step(0, "SYSTEM_MESSAGE"));
  assert.deepEqual(await result(f, { ...input, lastUserInput: "never an authority" }), {});
  assert.equal((await readAntigravityAdapterStatus(f.options)).antigravityHooks.runtimeObserved, false);
  await transcript(input.transcriptPath, user(0, "native"));
  const worker = { MEMORAX_CODE_REPO_MEMORY_JOB_KIND: "repo-memory", MEMORAX_CODE_REPO_MEMORY_JOB_ID: "20250101000000000-build-fixture-aabbccdd",
    MEMORAX_CODE_REPO_MEMORY_JOB_RUN_ID: "a".repeat(32) };
  assert.deepEqual(await result(f, input, worker), {});
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "ERROR" }, worker), { decision: "stop" });
  for (const overrides of [{ conversationId: "a/../b" }, { conversationId: "a..b" }, { conversationId: "not valid" },
    { cwd: "relative" }, { cwd: "" }, { workspacePaths: "not-an-array" }, { cwd: undefined, workspacePaths: ["relative"] },
    { transcriptPath: join(f.root, "brain", "other-session", ".system_generated", "logs", "transcript.jsonl") },
    { transcriptPath: f.root + "/../transcript.jsonl" }, { transcriptPath: f.root + "/transcript.jsonl\0" },
    { hookEventName: "SessionStart", transcriptPath: join(f.root, "brain", "other-session", ".system_generated", "logs", "transcript.jsonl") },
    { hookEventName: "PreToolUse" }, { lastUserInput: "different" }]) assert.deepEqual(await result(f, { ...input, ...overrides }), {});
  await transcript(input.transcriptPath, user(0, "<USER_REQUEST>incomplete"));
  assert.deepEqual(await result(f, input), {});
  await transcript(input.transcriptPath, { ...user(0, "short"), truncated_fields: ["content"], created_at: "different" });
  const full = join(f.root, "transcript_full.jsonl");
  assert.deepEqual(await result(f, input), {});
  await transcript(full, { ...user(0, "full"), created_at: "other" });
  assert.deepEqual(await result(f, input), {});
  if (process.platform !== "win32") {
    await transcript(input.transcriptPath, user(0, "native"));
    const link = join(f.root, "linked");
    await symlink(f.root, link, "dir");
    assert.deepEqual(await result(f, { ...input, transcriptPath: join(link, "transcript.jsonl") }), {});
  }
  assert.deepEqual(f.requests, []);
});

test("unrecorded prompts can receive local reminders, but do not request or report search guidance", async t => {
  const f = await fixture(t, { server: true });
  f.recorded = false;
  const input = hookInput(f, { cwd: undefined, workspacePaths: [f.root] });
  await transcript(input.transcriptPath, user(0, "native"));
  const output = await result(f, input);
  assert.ok(output.injectSteps.length);
  assert.deepEqual(f.requests.map(entry => entry.path), ["/health", "/memory/turn-start"]);
  assert.equal(f.requests.at(-1).body.cwd, f.root);
});

test("only an intact installed subagent gets a missing-bundle ticket, which never enters Backend traffic", async t => {
  const f = await fixture(t, { server: true });
  const repo = join(f.root, "native repo");
  await mkdir(repo);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Antigravity Test", "-c", "user.email=test@example.invalid", ...args], { cwd: repo });
  git("init", "--quiet", "-b", "main");
  git("commit", "--quiet", "--allow-empty", "-m", "initial");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  f.repoMemoryWorktree = repo;
  const input = hookInput(f);
  const agentPath = f.installed.antigravityRepoMemoryAgent.path;
  const agent = await readFile(agentPath);
  await writeFile(agentPath, "Edited by the user.");
  await transcript(input.transcriptPath, user(0, "First"));
  const first = await result(f, input);
  assert.equal(JSON.stringify(first).includes("--ticket"), false);
  assert.equal(existsSync(join(f.memoraxCodeHome, "repo-memory-jobs")), false);
  await writeFile(agentPath, agent);
  await transcript(input.transcriptPath, user(1, "Second"));
  const next = await result(f, input);
  const text = next.injectSteps.at(-1).systemMessage.systemMessage;
  const delegation = JSON.parse(text.split("\n").at(-1));
  assert.deepEqual([delegation.TypeName, delegation.Role], ["memorax-repo-memory", "Repo Memory Builder"]);
  const invocation = (instructions, operation) => instructions.split("\n").filter(line => line.startsWith('{"executable"'))
    .map(line => JSON.parse(line)).find(command => command.args[1] === operation);
  const claim = invocation(delegation.Prompt, "claim");
  const invoke = async command => {
    assert.equal(command.executable, process.execPath);
    const child = await runNode(command.args, { cwd: repo, env: { PATH: process.env.PATH, HOME: f.home,
      USERPROFILE: f.home, SystemRoot: process.env.SystemRoot, ...command.env } });
    return JSON.parse(child.stdout);
  };
  const claimed = await invoke(claim);
  assert.equal(claimed.status, "claimed");
  const aborted = await invoke(invocation(claimed.instructions, "abort"));
  assert.equal(aborted.status, "failed");
  const traffic = JSON.stringify(f.requests);
  assert.equal(traffic.includes(claim.args[claim.args.indexOf("--ticket") + 1]), false);
  assert.equal(traffic.includes("--ticket"), false);
});

test("protojson-omitted SessionStart and projectless fields recover and bind General scope", async t => {
  const f = await fixture(t, { server: true });
  f.healthy = false;
  const seen = join(f.root, "session-start-recovery.json");
  await writeFile(f.options.memoraxCodeCommand, `import {writeFileSync} from "node:fs";writeFileSync(${JSON.stringify(seen)},JSON.stringify(process.argv.slice(2)));console.log('{"ok":true}');\n`);
  const env = { MEMORAX_CODE_ANTIGRAVITY_ENSURE_TIMEOUT_MS: "200", MEMORAX_CODE_ANTIGRAVITY_START_TIMEOUT_MS: "3000" };
  assert.deepEqual(await result(f, { hookEventName: "SessionStart", conversationId: "session-protojson" }, env), {});
  assert.ok(existsSync(seen));
  assert.equal((await readAntigravityAdapterStatus(f.options)).antigravityHooks.runtimeObserved, true);

  f.healthy = true;
  const log = join(f.root, "protojson", "transcript.jsonl");
  await transcript(log, user(0, "No workspace prompt."));
  const omittedWorkspace = { hookEventName: "PreInvocation", conversationId: "session-protojson", transcriptPath: log };
  const pre = await result(f, omittedWorkspace);
  assert.ok(pre.injectSteps?.length);
  const startReq = f.requests.find(entry => entry.path === "/memory/turn-start");
  assert.equal(startReq.body.cwd, undefined);
  assert.equal(startReq.body.workspaceKind, "projectless");
  assert.deepEqual(await result(f, { ...omittedWorkspace, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" }), { decision: "stop" });
  const writebackReq = f.requests.at(-1);
  assert.equal(writebackReq.path, "/memory/writeback");
  assert.equal(writebackReq.body.cwd, undefined);
  assert.equal(writebackReq.body.workspaceKind, "projectless");
  assert.equal(writebackReq.body.status, "completed");
});

test("unrecorded or failed turn-start leaves activeTurn unarmed and unwrapped literal <USER_REQUEST> correlates", async t => {
  const f = await fixture(t, { server: true });
  const input = hookInput(f);
  await transcript(input.transcriptPath, user(0, "Turn 0"));
  assert.ok((await result(f, input)).injectSteps?.length);
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" }), { decision: "stop" });
  assert.equal(f.requests.at(-1).path, "/memory/writeback");

  // Turn 1: Backend returns recorded: false -> Stop must not send /memory/writeback.
  f.recorded = false;
  await appendFile(input.transcriptPath, JSON.stringify(user(1, "Turn 1 unrecorded")) + "\n");
  await result(f, input);
  const afterUnrecorded = f.requests.length;
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" }), { decision: "stop" });
  assert.equal(f.requests.length, afterUnrecorded);

  // Turn 2: /memory/turn-start transport failure -> Stop must not send /memory/writeback.
  f.recorded = true;
  f.beforeReply = async ({ path }) => { if (path === "/memory/turn-start") throw new Error("boom"); };
  await appendFile(input.transcriptPath, JSON.stringify(user(2, "Turn 2 transport error")) + "\n");
  const unreachable = await result(f, input, { MEMORAX_CODE_BACKEND_URL: "http://127.0.0.1:1" });
  assert.ok(unreachable.injectSteps === undefined || Array.isArray(unreachable.injectSteps));
  f.beforeReply = undefined;
  const afterFailed = f.requests.length;
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" }), { decision: "stop" });
  assert.equal(f.requests.length, afterFailed);

  // Turn 3: raw unwrapped lastUserInput starting literally with <USER_REQUEST>.
  const literal = "<USER_REQUEST> example literal prompt";
  await appendFile(input.transcriptPath, JSON.stringify(user(3, `<USER_REQUEST>\n${literal}\n</USER_REQUEST>`)) + "\n");
  await result(f, { ...input, lastUserInput: literal });
  const turn3Start = f.requests.find(entry => entry.path === "/memory/turn-start" && entry.body.prompt === literal);
  assert.ok(turn3Start);
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" }), { decision: "stop" });
  assert.equal(f.requests.at(-1).path, "/memory/writeback");
  assert.equal(f.requests.at(-1).body.turnId, buildAntigravityTurnId(3, literal));
});

test("late Stop cannot abort or consume a superseding turn; retained rejection allows Hook retry", async t => {
  const f = await fixture(t, { server: true });
  const input = hookInput(f);

  // Turn 0 starts and stays open (no Stop yet); Turn 1 supersedes with a different prompt.
  await transcript(input.transcriptPath, user(0, "First prompt"));
  await result(f, { ...input, lastUserInput: "First prompt" });
  await appendFile(input.transcriptPath, JSON.stringify(user(1, "Second prompt")) + "\n");
  await result(f, { ...input, lastUserInput: "Second prompt" });
  const afterTurn1Start = f.requests.length;

  // Late Stop for Turn 0 (different prompt) and Stop missing lastUserInput must leave Turn 1 intact.
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "USER_CANCELED", lastUserInput: "First prompt" }), { decision: "stop" });
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "USER_CANCELED" }), { decision: "stop" });
  assert.equal(f.requests.length, afterTurn1Start);

  // Turn 1 Stop hits retained decision_error, keeps activeTurn, then succeeds on retry.
  f.writebackReply = () => ({ ok: true, scheduled: false, reason: "decision_error" });
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", lastUserInput: "Second prompt" }), { decision: "stop" });
  assert.equal(f.requests.at(-1).path, "/memory/writeback");
  assert.equal(f.requests.at(-1).body.turnId, buildAntigravityTurnId(1, "Second prompt"));

  f.writebackReply = undefined;
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", lastUserInput: "Second prompt" }), { decision: "stop" });
  const afterRetrySuccess = f.requests.length;
  assert.equal(f.requests.at(-1).path, "/memory/writeback");
  assert.equal(f.requests.at(-1).body.turnId, buildAntigravityTurnId(1, "Second prompt"));

  // Once accepted, a duplicate Stop is a no-op.
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", lastUserInput: "Second prompt" }), { decision: "stop" });
  assert.equal(f.requests.length, afterRetrySuccess);

  // Same-prompt supersede: Turn 2 ("Continue") stays open, Turn 3 ("Continue") supersedes it.
  // Stop with "Continue" or omitted lastUserInput cannot disambiguate Turn 2 vs Turn 3.
  await appendFile(input.transcriptPath, JSON.stringify(user(2, "Continue")) + "\n");
  await result(f, { ...input, lastUserInput: "Continue" });
  await appendFile(input.transcriptPath, JSON.stringify(user(3, "Continue")) + "\n");
  await result(f, { ...input, lastUserInput: "Continue" });
  const afterSamePromptSupersede = f.requests.length;
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", lastUserInput: "Continue" }), { decision: "stop" });
  assert.deepEqual(await result(f, { ...input, hookEventName: "Stop", terminationReason: "USER_CANCELED" }), { decision: "stop" });
  assert.equal(f.requests.length, afterSamePromptSupersede);
});

test("mismatched artifact/transcript roots, symlinked session dirs, non-content truncation, and corrupt installPending", async t => {
  const f = await fixture(t, { server: true });
  const brainA = join(f.root, "a", "brain", "session-1");
  const brainB = join(f.root, "b", "brain", "session-1");
  const logA = join(brainA, ".system_generated", "logs", "transcript.jsonl");
  const logB = join(brainB, ".system_generated", "logs", "transcript.jsonl");
  await transcript(logA, { ...user(0, "Non-content truncated prompt"), truncated_fields: ["attachments"] });
  await transcript(logB, user(0, "Other root prompt"));

  // Mismatched explicit artifactDirectoryPath vs transcriptPath or foreign brain session must fail before transport.
  assert.deepEqual(await result(f, hookInput(f, {
    artifactDirectoryPath: join(f.root, "a", "brain", "other-session"),
    transcriptPath: logA,
  })), {});
  assert.deepEqual(await result(f, hookInput(f, {
    artifactDirectoryPath: brainA,
    transcriptPath: logB,
  })), {});
  assert.deepEqual(f.requests, []);

  // Symlinked native <cid> directory is rejected even when logs/ and transcript.jsonl are regular.
  if (process.platform !== "win32") {
    const linkedBrain = join(f.root, "c", "brain", "session-1");
    await mkdir(dirname(linkedBrain), { recursive: true });
    await symlink(brainA, linkedBrain, "dir");
    assert.deepEqual(await result(f, hookInput(f, {
      artifactDirectoryPath: linkedBrain,
      transcriptPath: join(linkedBrain, ".system_generated", "logs", "transcript.jsonl"),
    })), {});
    assert.deepEqual(f.requests, []);
  }

  // Consistent brain/<cid> with non-content truncated_fields succeeds without transcript_full.jsonl.
  const ok = await result(f, hookInput(f, { artifactDirectoryPath: brainA, transcriptPath: logA }));
  assert.ok(ok.injectSteps?.length);
  assert.equal(f.requests.find(entry => entry.path === "/memory/turn-start")?.body.prompt, "Non-content truncated prompt");

  // Real agy hosts pass transcript_full.jsonl alongside artifactDirectoryPath: accepts and prefers compact sibling.
  const fullA = join(brainA, ".system_generated", "logs", "transcript_full.jsonl");
  await transcript(fullA, user(0, "Non-content truncated prompt"), user(1, "Full path prompt"));
  await appendFile(logA, JSON.stringify(user(1, "Full path prompt")) + "\n");
  await result(f, hookInput(f, { artifactDirectoryPath: brainA, transcriptPath: fullA, lastUserInput: "Full path prompt" }));
  assert.equal(f.requests.find(entry => entry.path === "/memory/turn-start" && entry.body.prompt === "Full path prompt")?.body.transcriptPath, fullA);
  assert.deepEqual(await result(f, hookInput(f, {
    hookEventName: "Stop", artifactDirectoryPath: brainA, transcriptPath: fullA,
    terminationReason: "NO_TOOL_CALL", lastUserInput: "Full path prompt",
  })), { decision: "stop" });
  assert.equal(f.requests.at(-1).path, "/memory/writeback");
  assert.equal(f.requests.at(-1).body.transcriptPath, fullA);

  // Non-boolean installPending blocks both the Hook and the Repo Memory helper.
  const state = await json(f.installed.statePath);
  await writeFile(f.installed.statePath, JSON.stringify({ ...state, installPending: "yes" }));
  const countBeforeCorrupt = f.requests.length;
  await appendFile(logA, JSON.stringify(user(2, "Blocked by corrupt state")) + "\n");
  assert.deepEqual(await result(f, hookInput(f, { artifactDirectoryPath: brainA, transcriptPath: logA })), {});
  assert.equal(f.requests.length, countBeforeCorrupt);

  const helper = join(dirname(f.runtimePath), "repo-memory-job.mjs");
  const worker = await runNode([helper, "maintain", "--repo", f.root], {
    cwd: f.root,
    env: { PATH: process.env.PATH, HOME: f.home, USERPROFILE: f.home, MEMORAX_CODE_HOME: f.memoraxCodeHome },
  });
  assert.equal(worker.status, 1);
});
