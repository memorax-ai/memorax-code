import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { requireCheck, terminate, waitForExit } from "./platform-support.mjs";

export async function fixture(context, mode, path, session = "") {
  const child = spawn(process.execPath, [fileURLToPath(new URL("platform-fixture.mjs", import.meta.url)), mode, path, session], {
    env: context.env, cwd: context.workspace, detached: process.platform !== "win32", stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
  });
  context.children.add(child);
  await new Promise((done, reject) => {
    const fail = () => { clearTimeout(timer); reject(Object.assign(new Error("PLATFORM_FIXTURE_FAILED"), { code: "PLATFORM_FIXTURE_FAILED" })); };
    const timer = setTimeout(fail, 15000);
    child.once("error", fail); child.once("exit", fail);
    child.once("message", (message) => {
      if (message?.ready !== true) return fail();
      clearTimeout(timer); child.removeListener("exit", fail); child.removeListener("error", fail); done();
    });
  });
  return async () => {
    if (child.connected) child.send("release");
    try { await waitForExit(child.pid); requireCheck(child.exitCode === 0, "PLATFORM_FIXTURE_EXIT_FAILED"); }
    finally { await terminate(child); }
  };
}
export function installedModule(context, relative) {
  return import(pathToFileURL(join(context.packageRoot, "lib", relative)).href);
}
export async function checkNativePaths(context) {
  const { cursorDatabasePath } = await installedModule(context, "memorax-code-cursor-adapter/src/native-database-path.mjs");
  const base = process.platform === "darwin" ? join(context.env.HOME, "Library/Application Support")
    : process.platform === "win32" ? context.env.APPDATA : context.env.XDG_CONFIG_HOME;
  const expected = join(base, "Cursor/User/globalStorage/state.vscdb");
  assert.equal(cursorDatabasePath({ env: context.env, home: context.env.HOME }), expected);
  assert.equal(cursorDatabasePath({ env: { MEMORAX_CODE_CURSOR_DATABASE_PATH: "relative/state.vscdb" }, home: context.env.HOME }), undefined);
  const { defaultCodeBuddyHome, defaultWorkBuddyHome } = await installedModule(context, "memorax-code-adapter-common/src/clients/codebuddy-command.mjs");
  assert.equal(defaultCodeBuddyHome(context.env, context.env.HOME), context.env.CODEBUDDY_HOME);
  assert.equal(defaultWorkBuddyHome(context.env, context.env.HOME), context.env.WORKBUDDY_HOME);
  return expected;
}
export async function checkSqlite(context) {
  const path = await checkNativePaths(context);
  const { readCursorDatabaseSnapshot } = await installedModule(context, "memorax-code-backend/dist/clients/cursor/database-snapshot.js");
  const input = { databasePath: path, sessionId: "33333333-3333-4333-8333-333333333333" };
  if (Number(process.versions.node.split(".")[0]) === 20) {
    assert.deepEqual(await readCursorDatabaseSnapshot(input), { ok: false, reason: "database_runtime_unavailable", retryable: false });
    return "SQLITE_RUNTIME_UNAVAILABLE_CONFIRMED";
  }
  await mkdir(join(path, ".."), { recursive: true });
  const release = await fixture(context, "sqlite", path, input.sessionId);
  try {
    const before = await Promise.all([`${path}-wal`, `${path}-shm`].map((file) => stat(file)));
    const result = await readCursorDatabaseSnapshot(input);
    if (result.ok) assert.equal(result.snapshot.latestGenerationId, "11111111-1111-4111-8111-111111111111");
    else assert.deepEqual(result, { ok: false, reason: "database_unavailable", retryable: true });
    const after = await Promise.all([`${path}-wal`, `${path}-shm`].map((file) => stat(file)));
    assert.deepEqual(after.map(({ ino, size }) => ({ ino, size })), before.map(({ ino, size }) => ({ ino, size })));
  } finally { await release(); }
  const committed = await readCursorDatabaseSnapshot(input);
  assert.equal(committed.ok, true);
  assert.equal(committed.snapshot.latestGenerationId, "22222222-2222-4222-8222-222222222222");
  return "SQLITE_WAL_SNAPSHOT_CONFIRMED";
}
export async function checkJsonl(context) {
  const path = join(context.workspace, "synthetic 半行.jsonl"), sessionId = "session-platform";
  const { readClaudeTranscriptTurn } = await installedModule(context, "memorax-code-backend/dist/clients/claude/transcript-turn.js");
  const release = await fixture(context, "jsonl", path, sessionId);
  const input = { transcriptPath: path, sessionId, promptId: "prompt" };
  try { assert.deepEqual(await readClaudeTranscriptTurn(input), { ok: false, reason: "assistant_message_missing" }); }
  finally { await release(); }
  const result = await readClaudeTranscriptTurn(input);
  assert.equal(result.ok, true);
  assert.equal(result.turn.assistantReply, "Synthetic answer 空间");
  assert.equal(result.turn.sessionId, sessionId);
}
