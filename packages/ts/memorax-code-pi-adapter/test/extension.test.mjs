import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { disablePiAdapter, enablePiAdapter, readPiAdapterStatus, removePiAdapter } from "../src/config.mjs";
import { hosted, readJson } from "./support.mjs";

const startPath = "/memory/turn-start", endPath = "/memory/writeback", guidancePath = "/memory/search-guidance";

test("factory is passive; a persisted interactive turn registers, adds a section and settles only once", async t => {
  const { emit, options, requests, hooks, notices, paths, manager, submit, posts } = await hosted(t);
  assert.equal(requests.length, 0);
  assert.ok(!existsSync(paths.observationPath));
  assert.ok(!hooks.has("agent_end"));
  await emit("session_start");
  assert.equal((await readPiAdapterStatus(options)).runtimeObserved, true);
  const { start, result } = await submit("  literal question ");
  assert.equal(result, undefined);
  const [turn] = posts(startPath), section = start.systemPromptOptions.sections.memorax_code;
  assert.deepEqual(turn, { version: 1, client: "pi", sessionId: manager.id, turnId: turn.turnId,
    cwd: manager.cwd, prompt: "  literal question ", transcriptPath: manager.file, anchorLeafId: "anchor", writebackEligible: true });
  assert.match(section, /Jev selected Coding Memory search/);
  assert.equal(section.includes("Fixture quota notice"), false);
  assert.deepEqual(notices, [["Fixture quota notice", "info"]]);
  assert.deepEqual(posts(guidancePath), [turn]);
  assert.equal(posts("/memory/skill-reminder")[0].content, section);
  await emit("turn_end", { message: { role: "assistant" }, messageEntryId: "tool-using-assistant" });
  await emit("turn_end", { message: { role: "assistant" }, messageEntryId: "final-answer" });
  manager.leaf = "post-answer-compaction";
  await Promise.all([emit("agent_settled", { aborted: false }), emit("agent_settled", { aborted: false })]);
  assert.deepEqual(posts(endPath), [{ version: 1, client: "pi", sessionId: manager.id, cwd: manager.cwd,
    turnId: turn.turnId, anchorLeafId: "anchor", transcriptPath: manager.file, leafEntryId: manager.leaf,
    assistantEntryId: "final-answer", status: "completed" }]);
});

test("post-compaction context uses the shared profile and procedure policies; quota stays out of headless prompts", async t => {
  const { ctx, paths, emit, submit, posts, notices } = await hosted(t);
  ctx.hasUI = false;
  const procedures = join(paths.memoraxCodeHome, "personal-memory", "procedure-memory");
  mkdirSync(procedures, { recursive: true });
  writeFileSync(join(procedures, "fixture.md"), "# Testing\nUse when: validating fixtures.\nCheck fixture output.");
  const profile = join(paths.memoraxCodeHome, "personal-memory", "user-profile");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "preferences.md"), [
    "---", "schema: user_profile_memory.v0.1", "scope: user", "owner: user-profile-memory", "trust_state: user_stated",
    "active_count: 1", "total_count: 1", "---", "## Preference pref_fixture", "- Status: active", "- Type: communication",
    "- Confidence: user_stated", "- Created: 2026-01-01", "- Updated: 2026-01-01", "- Description: Use the fixture notation.",
  ].join("\n"));
  await emit("session_start");
  const { result } = await submit("first", undefined, { systemPromptOptions: undefined });
  assert.match(result.systemPrompt, /^Native system\n\n/);
  assert.ok(result.systemPrompt.includes(`Procedure directory: ${procedures}`));
  assert.ok(result.systemPrompt.includes("- fixture.md — Testing | Use when: validating fixtures."));
  assert.doesNotMatch(result.systemPrompt, /Check fixture output/);
  assert.match(result.systemPrompt, /Use the fixture notation/);
  assert.ok(!result.systemPrompt.includes("Fixture quota notice"));
  await emit("agent_settled", { aborted: true });
  await emit("session_compact");
  const after = await submit("after compaction");
  assert.match(after.start.systemPromptOptions.sections.memorax_code, /Use the fixture notation/);
  assert.doesNotMatch(after.start.systemPromptOptions.sections.memorax_code, /Procedure directory:/);
  assert.ok(posts("/memory/skill-reminder").at(-1).triggers.includes("post_compaction"));
  assert.deepEqual(notices, []);
});

test("only a unique unexpanded human idle input can write back or request guidance", async t => {
  const { emit, submit, posts, manager } = await hosted(t);
  await emit("session_start");
  const text = "expanded text";
  for (const inputs of [
    [], [{ text, source: "extension" }], [{ text: "/skill:memorax-code", source: "interactive" }],
    [{ text: "/template", source: "rpc" }], [{ text, source: "rpc", streamingBehavior: "steer" }],
    [{ text, source: "rpc", streamingBehavior: "followUp" }],
    Array.from({ length: 8 }, () => ({ text, source: "interactive" })),
  ]) {
    for (const input of inputs) await emit("input", input);
    await submit(text, null);
    const start = posts(startPath).at(-1);
    assert.equal(start.writebackEligible, false);
    assert.notEqual(start.prompt, text);
    await emit("agent_settled", {});
    const end = posts(endPath).at(-1);
    assert.equal(end.turnId, start.turnId);
    assert.equal(end.skipReason, "non_human_or_skill_input");
    assert.equal(end.status, "skipped");
    assert.ok(!Object.hasOwn(end, "leafEntryId"));
  }
  manager.file = undefined;
  await submit(text);
  assert.equal(posts(startPath).at(-1).writebackEligible, false);
  assert.equal(Object.hasOwn(posts(startPath).at(-1), "transcriptPath"), false);
  await emit("agent_settled", {});
  assert.equal(posts(endPath).at(-1).skipReason, "ephemeral_session");
  assert.deepEqual(posts(guidancePath), []);
  await submit("private custom message", null, { messageType: "custom" });
  const n = posts(endPath).length;
  await emit("agent_settled", {});
  assert.equal(posts(endPath).length, n);
});

test("aborts, switched branches, missing final IDs and changed or vanished files explicitly close the start", async t => {
  const { emit, submit, manager, posts } = await hosted(t);
  await emit("session_start");
  const file = manager.file;
  for (const terminal of ["aborted", "branch_switched", "assistant_entry_missing", "replaced", "disappeared"]) {
    manager.file = file;
    await submit("question", { text: "question", source: "rpc" });
    assert.equal(posts(startPath).at(-1).writebackEligible, true);
    if (terminal !== "assistant_entry_missing") await emit("turn_end", { message: { role: "assistant" }, messageEntryId: "final" });
    if (terminal === "branch_switched") await emit("session_tree");
    if (terminal === "replaced") manager.file = file + ".new";
    if (terminal === "disappeared") manager.file = undefined;
    await emit("agent_settled", { aborted: terminal === "aborted" });
    const end = posts(endPath).at(-1);
    assert.equal(end.turnId, posts(startPath).at(-1).turnId);
    assert.equal(end.status, terminal === "aborted" ? "aborted" : "skipped");
    assert.equal(end.skipReason, terminal === "aborted" ? undefined
      : ["replaced", "disappeared"].includes(terminal) ? "session_file_mismatch" : terminal);
    assert.ok(!Object.hasOwn(end, "assistantEntryId") && !Object.hasOwn(end, "transcriptPath"));
  }
});

test("unaccepted turns do not request guidance or trace a reminder", async t => {
  const { emit, submit, posts } = await hosted(t, { accepted: false });
  await emit("session_start");
  const { start } = await submit("question");
  assert.match(start.systemPromptOptions.sections.memorax_code, /\/skill:memorax-code/);
  assert.deepEqual(posts(guidancePath), []);
  assert.deepEqual(posts("/memory/skill-reminder"), []);
});

test("a guidance response arriving after uninstall cannot recreate reminder state", async t => {
  const { options, paths, emit, submit } = await hosted(t);
  let entered, resume;
  const reached = new Promise(resolve => { entered = resolve; });
  const release = new Promise(resolve => { resume = resolve; });
  const backend = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).pathname === guidancePath) { entered(); await release; }
    return backend(url, init);
  });
  await emit("session_start");
  const pending = submit("question");
  await reached;
  try { assert.equal((await removePiAdapter(options)).removed, true); }
  finally { resume(); }
  assert.equal((await pending).start.systemPromptOptions.sections.memorax_code, undefined);
  assert.ok(!existsSync(paths.root));
});

test("Backend recovery passes preserve-clients and generation authority to the lifecycle command", async t => {
  const { root, paths, emit, submit } = await hosted(t, { recover: true, healthy: false });
  assert.equal(existsSync(join(root, "recovery.json")), false);
  await emit("session_start");
  await submit("start");
  const recovery = readJson(join(root, "recovery.json"));
  assert.equal(recovery.client, "pi");
  assert.equal(recovery.digest, readJson(paths.statePath).runtimeDigest);
  assert.ok(recovery.args.includes("--preserve-clients"));
  assert.equal(recovery.args[recovery.args.indexOf("--pi-home") + 1], paths.piHome);
});

test("cached handlers and thin loaders stay silent when disabled, pending, superseded or removed", async t => {
  const { options, paths, requests, emit, submit, factory } = await hosted(t, { recover: true, healthy: false });
  const old = readJson(paths.statePath);
  writeFileSync(paths.statePath, JSON.stringify({ ...old, installPending: true }));
  const noRegistrations = { on: () => assert.fail("inactive loader registered a handler") };
  await factory(noRegistrations);
  await emit("session_start");
  assert.ok(!existsSync(paths.observationPath));
  writeFileSync(paths.statePath, JSON.stringify(old));
  assert.ok((await disablePiAdapter(options)).ok);
  await factory(noRegistrations);
  await emit("session_start");
  await submit("after stop");
  assert.deepEqual(requests, []);
  const next = await enablePiAdapter({ ...options, memoraxCodeCommand: join(paths.piHome, "new-cli.mjs") });
  assert.ok(next.enabled && next.runtimeDigest !== old.runtimeDigest);
  await emit("session_start");
  assert.ok(!existsSync(paths.observationPath));
  assert.deepEqual(requests, []);
  await removePiAdapter(options);
  await factory(noRegistrations);
  await emit("session_shutdown");
  assert.ok(!existsSync(paths.root));
});

test("earlier handled idle inputs do not break the following human turn", async t => {
  const { emit, submit, posts } = await hosted(t);
  await emit("session_start");
  for (const handled of ["/ping", "/status", "handled earlier"]) {
    await emit("input", { source: "interactive", text: handled });
  }
  await submit("Fix the parser bug");
  assert.equal(posts(startPath).at(-1).writebackEligible, true);
  assert.equal(posts(startPath).at(-1).prompt, "Fix the parser bug");
  await emit("turn_end", { message: { role: "assistant" }, messageEntryId: "final-ok" });
  await emit("agent_settled", { aborted: false });
  assert.equal(posts(endPath).at(-1).status, "completed");

  // Earlier handled input matching a later transformed output must not authorize writeback.
  await emit("input", { source: "interactive", text: "expanded target" });
  await emit("input", { source: "interactive", text: "short alias" });
  await submit("expanded target", null);
  assert.equal(posts(startPath).at(-1).writebackEligible, false);
});

test("agent_settled retries recoverable writeback rejection once and clears settling state", async t => {
  const { emit, submit, posts } = await hosted(t);
  const baseFetch = globalThis.fetch;
  let writebackCalls = 0;
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const path = new URL(url).pathname;
    if (path === endPath) {
      writebackCalls++;
      if (writebackCalls === 1) {
        const res = await baseFetch(url, init);
        await res.body?.cancel();
        return Response.json({ ok: true, scheduled: false, reason: "decision_error" });
      }
      const res = await baseFetch(url, init);
      await res.body?.cancel();
      return Response.json({ ok: true, scheduled: true });
    }
    return baseFetch(url, init);
  });
  await emit("session_start");
  await submit("Retry recoverable rejection");
  await emit("turn_end", { message: { role: "assistant" }, messageEntryId: "final-retry" });
  await emit("agent_settled", { aborted: false });
  assert.equal(writebackCalls, 2);
  const delivered = posts(endPath);
  assert.equal(delivered.length, 2);
  assert.deepEqual(delivered[0], delivered[1]);
  // After acceptance, a duplicate agent_settled must not send again.
  await emit("agent_settled", { aborted: false });
  assert.equal(writebackCalls, 2);
});
