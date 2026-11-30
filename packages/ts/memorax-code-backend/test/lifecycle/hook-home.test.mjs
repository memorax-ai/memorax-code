import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { writeBackendConnectionAuthority } from "../../../memorax-code-adapter-common/src/backend-connection.mjs";
import { codeBuddyInstallPath, enableCodeBuddyAdapter } from "../../../memorax-code-codebuddy-adapter/src/config.mjs";
import { enableCursorAdapter } from "../../../memorax-code-cursor-adapter/src/config.mjs";
import { enableTraeAdapter } from "../../../memorax-code-trae-adapter/src/config.mjs";
import { listen } from "../support/helpers.mjs";

const execFileAsync = promisify(execFile);

test("installed CodeBuddy, Trae and Cursor Hooks send only to the selected home", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-hook-homes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const neighbor = join(root, "selected = env");
  const selected = neighbor + (process.platform === "win32" ? "\u00a0" : " ");
  async function receiver(home) {
    const requests = [];
    const server = createServer(async (request, response) => {
      let text = "";
      for await (const chunk of request) text += chunk;
      requests.push({ path: request.url, client: text ? JSON.parse(text).client : undefined });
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
    return requests;
  }
  const selectedRequests = await receiver(selected);
  const neighborRequests = await receiver(neighbor);
  const transcript = join(root, "fixture.jsonl");
  await writeFile(transcript, "");
  const codeBuddyHome = join(root, "codebuddy");
  const traeHome = join(root, "trae");
  const cursorHome = join(root, "cursor");
  const options = { memoraxCodeHome: selected, memoraxCodeCommand: process.execPath };
  const codebuddy = await enableCodeBuddyAdapter({ ...options, client: "codebuddy", codeBuddyHome, codeBuddyCommand: "fixture-codebuddy" });
  const trae = await enableTraeAdapter({ ...options, traeHome });
  const cursor = await enableCursorAdapter({ ...options, cursorHome });
  for (const result of [codebuddy, trae, cursor]) assert.equal(result.ok, true, result.error);
  const runtimePath = async (report) => JSON.parse(await readFile(report.statePath, "utf8")).runtimePath;
  const sessionId = randomUUID();
  const prompt = { hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt: "fixture", cwd: root };
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
    APPDATA: join(root, "appdata"), LOCALAPPDATA: join(root, "localappdata"),
    MEMORAX_CODE_HOME: selected, CODEBUDDY_HOME: codeBuddyHome, TRAE_CN_HOME: traeHome, CURSOR_HOME: cursorHome,
    MEMORAX_CODE_CODEBUDDY_ENSURE_BACKEND: "false", MEMORAX_CODE_TRAE_ENSURE_BACKEND: "false", MEMORAX_CODE_CURSOR_ENSURE_BACKEND: "false",
  };
  for (const [client, hook, mode, input] of [
    ["codebuddy", join(codeBuddyInstallPath(codeBuddyHome), "hooks", "runtime-hook.mjs"), "managed-user-prompt", { ...prompt, transcript_path: transcript }],
    ["trae", await runtimePath(trae), "--memorax-code-trae-hook-v1", prompt],
    ["cursor", await runtimePath(cursor), "--memorax-code-cursor-hook-v1", {
      hook_event_name: "beforeSubmitPrompt", conversation_id: sessionId, generation_id: randomUUID(), workspace_roots: [root], prompt: "fixture",
    }],
  ]) {
    const child = execFileAsync(process.execPath, [hook, mode], { env, cwd: root, timeout: 5_000 });
    child.child.stdin.end(JSON.stringify(input));
    await child;
    assert.equal(selectedRequests.filter((request) => request.path === "/memory/turn-start" && request.client === client).length, 1, client);
    assert.deepEqual(neighborRequests, [], client);
  }
});
