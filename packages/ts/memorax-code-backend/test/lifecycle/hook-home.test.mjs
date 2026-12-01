import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { writeBackendConnectionAuthority } from "../../../memorax-code-adapter-common/src/backend-connection.mjs";
import { codeBuddyAdapterLifecycle, workBuddyAdapterLifecycle } from "../../dist/clients/codebuddy/lifecycle.js";
import { antigravityAdapterLifecycle } from "../../dist/clients/antigravity/lifecycle.js";
import { cursorAdapterLifecycle } from "../../dist/clients/cursor/lifecycle.js";
import { traeAdapterLifecycle } from "../../dist/clients/trae/lifecycle.js";
import { backendServiceHome } from "../../dist/lifecycle/lock.js";
import { listen } from "../support/helpers.mjs";

const execFileAsync = promisify(execFile);

test("blank Backend home values fall back to the configured directory or user home", (t) => {
  t.mock.property(process, "env", { ...process.env });
  for (const blank of ["", " \t "]) {
    process.env.MEMORAX_CODE_HOME = blank;
    assert.equal(backendServiceHome(), join(homedir(), ".memorax-code"));
    process.env.MEMORAX_CODE_HOME = join(tmpdir(), "selected") + (process.platform === "win32" ? "\u00a0" : " ");
    assert.equal(backendServiceHome({ home: blank }), process.env.MEMORAX_CODE_HOME);
  }
});

test("lifecycle participants and deployed prompt Hooks share the environment home for requests and reminders", { timeout: 20_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-hook-homes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const neighbor = join(root, "selected = env");
  const selected = neighbor + (process.platform === "win32" ? "\u00a0" : " ");
  async function receiver(home) {
    const requests = [];
    const server = createServer(async (request, response) => {
      let text = "";
      for await (const chunk of request) text += chunk;
      const { client, turnId, triggers } = text ? JSON.parse(text) : {};
      requests.push({ path: request.url, client, turnId, triggers });
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ ok: true, recorded: true }));
    });
    let url;
    try {
      server.listen(0, "::1");
      await once(server, "listening");
      url = `http://[::1]:${server.address().port}`;
    } catch (error) {
      if (!["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT"].includes(error.code)) throw error;
      url = await listen(server);
    }
    t.after(() => new Promise((resolve) => server.close(resolve)));
    writeBackendConnectionAuthority({ memoraxCodeHome: home, url });
    return { url, requests };
  }
  const selectedReceiver = await receiver(selected);
  const neighborReceiver = await receiver(neighbor);
  await writeFile(join(selected, "config.toml"), "[memory.skill_reminder]\ninterval_turns = 1\n");
  await writeFile(join(neighbor, "config.toml"), "[memory.skill_reminder]\ninterval_turns = 99\n");

  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
    APPDATA: join(root, "appdata"), LOCALAPPDATA: join(root, "localappdata"), MEMORAX_CODE_HOME: selected,
    CODEBUDDY_HOME: join(root, "codebuddy"), WORKBUDDY_HOME: join(root, "workbuddy"),
    TRAE_CN_HOME: join(root, "trae"), CURSOR_HOME: join(root, "cursor"),
    MEMORAX_CODE_CODEBUDDY_COMMAND: process.execPath, MEMORAX_CODE_WORKBUDDY_COMMAND: process.execPath,
    MEMORAX_CODE_CODEBUDDY_ENSURE_BACKEND: "false", MEMORAX_CODE_TRAE_ENSURE_BACKEND: "false",
    MEMORAX_CODE_CURSOR_ENSURE_BACKEND: "false", MEMORAX_CODE_ANTIGRAVITY_ENSURE_BACKEND: "false",
    ANTIGRAVITY_CONFIG_DIR: join(root, "antigravity"),
  };
  t.mock.property(process, "env", env);
  const transcript = join(root, "fixture.jsonl");
  await writeFile(transcript, "");
  const antigravityTranscript = join(root, "transcript.jsonl");
  await writeFile(antigravityTranscript, JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", content: "fixture" }) + "\n");
  const sessionId = randomUUID();
  const prompt = { hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt: "fixture", cwd: root };
  for (const [client, lifecycle, mode, input] of [
    ["codebuddy", codeBuddyAdapterLifecycle, "managed-user-prompt", { ...prompt, transcript_path: transcript }],
    ["workbuddy", workBuddyAdapterLifecycle, "managed-user-prompt", { ...prompt, transcript_path: transcript }],
    ["trae", traeAdapterLifecycle, "--memorax-code-trae-hook-v1", prompt],
    ["antigravity", antigravityAdapterLifecycle, "--memorax-code-antigravity-hook-v1", {
      hookEventName: "PreInvocation", conversationId: sessionId, cwd: root, workspacePaths: [root],
      transcriptPath: antigravityTranscript, lastUserInput: "fixture",
    }],
    ["cursor", cursorAdapterLifecycle, "--memorax-code-cursor-hook-v1", {
      hook_event_name: "beforeSubmitPrompt", conversation_id: sessionId, generation_id: randomUUID(), workspace_roots: [root], prompt: "fixture",
    }],
  ]) {
    const clientHome = join(root, client);
    const selectedDir = join(selected, "adapters", client);
    const neighborDir = join(neighbor, "adapters", client);
    const reminderFile = "memory-skill-reminders.json";
    const priorState = { version: 1, runtime: client, sessions: { [sessionId]: { turnCount: 1 } } };
    const neighborBytes = Buffer.from(JSON.stringify(priorState, null, 2) + "\n");
    await mkdir(selectedDir, { recursive: true });
    await mkdir(neighborDir, { recursive: true });
    await writeFile(join(selectedDir, reminderFile), JSON.stringify(priorState));
    await writeFile(join(neighborDir, reminderFile), neighborBytes);

    const report = await lifecycle.prepareEnable({
      argv: ["--clients", client, `--${client}-home`, clientHome], serviceOptions: {}, backendUrl: selectedReceiver.url,
    });
    assert.equal(report.enabled, true, report.error);
    let hook;
    if (client === "codebuddy" || client === "workbuddy") {
      const installation = JSON.parse(await readFile(join(selectedDir, "installation.json"), "utf8"));
      assert.equal(installation.client, client);
      assert.equal(installation.codeBuddyHome, clientHome);
      const metadata = JSON.parse(await readFile(join(report.marketplacePath, ".memorax-code-package.json"), "utf8"));
      assert.equal(metadata.memoraxCodeHome, selected);
      hook = join(report.marketplacePath, "hooks", "runtime-hook.mjs");
    } else {
      assert.equal(report.statePath, join(selectedDir, "state.json"));
      const state = JSON.parse(await readFile(report.statePath, "utf8"));
      assert.equal(state.runtimePath, join(selectedDir, "runtime", "generations", state.runtimeDigest, "hooks", "runtime-hook.mjs"));
      hook = state.runtimePath;
    }

    const child = execFileAsync(process.execPath, [hook, mode], { env, cwd: root, signal: t.signal });
    child.child.stdin.end(JSON.stringify(input));
    await child;
    const requests = selectedReceiver.requests.filter((request) => request.client === client);
    const starts = requests.filter((request) => request.path === "/memory/turn-start");
    assert.equal(starts.length, 1, client);
    assert.deepEqual(await readFile(join(neighborDir, reminderFile)), neighborBytes, client);
    const reminders = requests.filter((request) => request.path === "/memory/skill-reminder");
    assert.deepEqual(reminders.map((request) => request.triggers), [["cadence"]], client);
    const session = JSON.parse(await readFile(join(selectedDir, reminderFile), "utf8")).sessions[sessionId];
    assert.equal(session.turnCount, 2, client);
    assert.equal(session.lastTurnId, starts[0].turnId, client);
    assert.deepEqual(await readdir(neighborDir), [reminderFile], client);
    assert.deepEqual(neighborReceiver.requests, [], client);
  }
});
