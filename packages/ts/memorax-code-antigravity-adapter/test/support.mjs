import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enableAntigravityAdapter } from "../src/config.mjs";

export async function fixture(t, { install = true, server = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "memorax-antigravity-test-"));
  const home = join(root, "user");
  const antigravityHome = join(home, ".gemini", "config");
  const memoraxCodeHome = join(root, "state");
  const skillSourcePath = join(root, "skill-source");
  const memoraxCodeCommand = join(root, "lifecycle.mjs");
  await Promise.all([mkdir(antigravityHome, { recursive: true }), mkdir(skillSourcePath, { recursive: true })]);
  await writeFile(join(skillSourcePath, "SKILL.md"), "---\nname: memorax-code\ndescription: Synthetic test Skill.\n---\nUse memorax-cli.\n");
  await writeFile(memoraxCodeCommand, "process.stdout.write(JSON.stringify({ok:true}));\n");
  const options = { antigravityHome, memoraxCodeHome, skillSourcePath, memoraxCodeCommand };
  const value = { root, home, antigravityHome, memoraxCodeHome, options, requests: [], recorded: true, healthy: true };
  if (server) {
    value.server = createServer(async (request, response) => {
      let text = "";
      for await (const part of request) text += part;
      const body = text ? JSON.parse(text) : undefined;
      value.requests.push({ path: request.url, body });
      await value.beforeReply?.({ path: request.url, body });

      let reply = { ok: true };
      if (request.url === "/health") reply = { ok: value.healthy, service: "memorax-code-backend" };
      if (request.url === "/memory/turn-start") reply = { ok: true, recorded: value.recorded, userNotice: value.notice, repoMemoryWorktree: value.repoMemoryWorktree };
      if (request.url === "/memory/search-guidance") reply = value.searchGuidance ?? { ok: true, decision: "skip" };
      if (request.url === "/memory/writeback") {
        reply = value.writebackReply?.(body)
          ?? (body?.status === "completed" ? { ok: true, scheduled: true } : { ok: true, scheduled: false, reason: "interrupted" });
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(reply));
    });
    await new Promise((resolve) => value.server.listen(0, "127.0.0.1", resolve));
  }
  t.after(async () => {
    if (value.server) await new Promise((resolve) => value.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  if (install) {
    const installed = await enableAntigravityAdapter(options);
    if (!installed.ok) throw new Error(JSON.stringify(installed));
    value.installed = installed;
    value.runtimePath = installed.runtimePath;
  }
  return value;
}

export function runNode(args, { cwd, env, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], timeout: 15_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (part) => { stdout += part; });
    child.stderr.on("data", (part) => { stderr += part; });
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
    child.stdin.end(input === undefined ? "" : typeof input === "string" ? input : JSON.stringify(input));
  });
}

export function hookInput(value, overrides = {}) {
  return {
    hookEventName: "PreInvocation", conversationId: "session-1", cwd: value.root,
    transcriptPath: join(value.root, "transcript.jsonl"),
    ...overrides,
  };
}

export function hook(value, input, overrides = {}) {
  return runNode([value.runtimePath], {
    cwd: value.root,
    env: {
      PATH: process.env.PATH,
      ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, USERPROFILE: value.home, APPDATA: join(value.home, "AppData", "Roaming"), LOCALAPPDATA: join(value.home, "AppData", "Local") } : {}),
      HOME: value.home, ANTIGRAVITY_CONFIG_DIR: value.antigravityHome, MEMORAX_CODE_HOME: value.memoraxCodeHome,
      ...(value.server ? { MEMORAX_CODE_BACKEND_URL: `http://127.0.0.1:${value.server.address().port}` } : {}),
      ...overrides,
    },
    input,
  });
}

export async function json(path) {
  return JSON.parse(await readFile(path, "utf8"));
}
