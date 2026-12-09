import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { piAdapterPaths } from "../src/adapter-paths.mjs";
import { enablePiAdapter } from "../src/config.mjs";

export function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "memorax-pi-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options = { piHome: join(root, "pi home"), memoraxCodeHome: join(root, "memory home"),
    memoraxCodeCommand: join(root, "fixture-cli.mjs") };
  writeFileSync(options.memoraxCodeCommand, 'throw new Error("Unexpected lifecycle command");');
  const paths = piAdapterPaths(options);
  mkdirSync(paths.piHome);
  return { root, options, paths };
}

export const readJson = path => JSON.parse(readFileSync(path, "utf8"));

export async function hosted(t, { healthy = true, accepted = true, recover = false } = {}) {
  const env = fixture(t);
  const { options, paths, root } = env;
  if (recover) writeFileSync(options.memoraxCodeCommand,
    'import { writeFileSync } from "node:fs"; writeFileSync(' + JSON.stringify(join(root, "recovery.json")) +
    ', JSON.stringify({args: process.argv.slice(2), client: process.env.MEMORAX_CODE_HOOK_RECOVERY_CLIENT, digest: process.env.MEMORAX_CODE_HOOK_RECOVERY_DIGEST}));');
  const report = await enablePiAdapter(options);
  assert.equal(report.enabled, true, report.error);
  const factory = (await import(pathToFileURL(join(paths.extensionPath, "index.mjs")))).default;
  const hooks = new Map(), requests = [], notices = [];
  // Unit isolation: no host connection, credentials, native Pi, or external service.
  const original = {};
  for (const [key, value] of Object.entries({
    MEMORAX_CODE_BACKEND_URL: "http://127.0.0.1:7865", MEMORAX_CODE_PI_ENSURE_BACKEND: recover ? "1" : "0",
    MEMORAX_CODE_BACKEND_TOKEN: "fixture-only", MEMORAX_CODE_MEMORY_SKILL_REMINDER_INTERVAL_TURNS: "5",
  })) { original[key] = process.env[key]; process.env[key] = value; }
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const path = new URL(url).pathname, body = init.body && JSON.parse(init.body);
    requests.push({ path, body });
    if (path === "/health") return Response.json({ ok: healthy, service: "memorax-code-backend" });
    if (path === "/memory/turn-start") return Response.json({ ok: true, recorded: accepted, userNotice: "Fixture quota notice" });
    if (path === "/memory/search-guidance") return Response.json({ ok: true, decision: "search" });
    return Response.json({ ok: true });
  });
  const manager = { id: "fixture-session", cwd: join(root, "workspace "), file: join(root, "session.jsonl"), leaf: "anchor",
    getSessionId() { return this.id; }, getCwd() { return this.cwd; },
    getSessionFile() { return this.file; }, getLeafId() { return this.leaf; } };
  const ctx = { cwd: root, sessionManager: manager, hasUI: true, ui: { notify: (...args) => notices.push(args) } };
  const api = { on: (event, listener) => hooks.set(event, listener) };
  await factory(api);
  const emit = (name, event = {}) => hooks.get(name)(event, ctx);
  const posts = path => requests.filter(item => item.path === path).map(item => item.body);
  const submit = async (prompt, input = { source: "interactive", text: prompt }, event = {}) => {
    if (input) await emit("input", input);
    const start = { messageType: "user", prompt, systemPrompt: "Native system", systemPromptOptions: { sections: {} }, ...event };
    const result = await emit("before_agent_start", start);
    return { start, result };
  };
  return { ...env, factory, api, hooks, requests, notices, manager, ctx, emit, posts, submit };
}
