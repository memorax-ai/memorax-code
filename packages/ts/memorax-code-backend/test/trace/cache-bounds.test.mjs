import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CODEX_TRACE_DEFAULT_CONFIG, tracePaths } from "../../dist/trace/config.js";
import { traceContextFromHookBody } from "../../dist/trace/context.js";
import { pruneExpiredCodexTraceSessions, recordCodexTraceEvent } from "../../dist/trace/store.js";

async function temporaryHome(t) {
  const home = await mkdtemp(join(tmpdir(), "memorax-trace-cache-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function writeEvent(home, sessionId, now, eventId) {
  return recordCodexTraceEvent({
    memoraxCodeHome: home,
    config: CODEX_TRACE_DEFAULT_CONFIG,
    traceContext: traceContextFromHookBody({ session_id: sessionId }),
    type: "memory_retrieve",
    now: () => now,
    eventId,
  });
}

async function eventIds(path) {
  return (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line).event_id);
}

test("trace cache pressure keeps recently written counters and rechecks evicted event IDs on disk", async (t) => {
  const home = await temporaryHome(t);
  const now = new Date();
  const paths = tracePaths(home);
  const clippedId = `${"x".repeat(199)} `;
  await writeEvent(home, "retired", now);
  await writeEvent(home, "retained", now);
  await writeEvent(home, "retained", now, "saved");
  await writeEvent(home, "active", now);
  await rm(paths.sessionDir("retired"), { recursive: true });
  await appendFile(paths.eventsJsonl("retained"), `{"event_id":"external"}\n${JSON.stringify({ event_id: clippedId })}\n`);

  for (let start = 0; start < 128; start += 8) {
    await Promise.all(Array.from({ length: 8 }, (_, i) => writeEvent(home, `session-${start + i}`, now)));
    if (start === 64) await writeEvent(home, "active", now);
  }

  const later = new Date(now.getTime() + 1);
  await writeEvent(home, "active", later);
  assert.equal((await eventIds(paths.eventsJsonl("active"))).at(-1), `evt_${later.getTime()}_3`);

  await writeEvent(home, "retired", now);
  assert.deepEqual(await eventIds(paths.eventsJsonl("retired")), [`evt_${now.getTime()}_1`]);
  for (const id of ["saved", "external", `${clippedId}suffix`]) {
    assert.deepEqual(await writeEvent(home, "retained", now, id), { written: false, reason: "duplicate_event" });
  }
  await writeEvent(home, "retained", now);
  assert.deepEqual(await eventIds(paths.eventsJsonl("retained")), [
    `evt_${now.getTime()}_1`, "saved", "external", clippedId, `evt_${now.getTime()}_2`,
  ]);
});

test("retention clears event counters and duplicate IDs before reusing a pruned session path", async (t) => {
  const home = await temporaryHome(t);
  const now = new Date();
  const later = new Date(now.getTime() + 8 * 24 * 60 * 60 * 1000);
  const path = tracePaths(home).eventsJsonl("expired");
  await writeEvent(home, "expired", now);
  await writeEvent(home, "expired", now, "stable-id");
  await pruneExpiredCodexTraceSessions({ memoraxCodeHome: home, config: CODEX_TRACE_DEFAULT_CONFIG, now: () => later });
  await assert.rejects(stat(path), { code: "ENOENT" });
  await writeEvent(home, "expired", later);
  assert.equal((await writeEvent(home, "expired", later, "stable-id")).written, true);
  assert.deepEqual(await eventIds(path), [`evt_${later.getTime()}_1`, "stable-id"]);
});

test("retention debounce drops old roots under pressure and resumes pruning without a fresh disk marker", async (t) => {
  const home = await temporaryHome(t);
  const now = new Date();
  const old = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);
  const stale = tracePaths(home).sessionDir("stale");
  const options = { config: CODEX_TRACE_DEFAULT_CONFIG, now: () => now };
  await pruneExpiredCodexTraceSessions({ ...options, memoraxCodeHome: home });
  await mkdir(stale, { recursive: true });
  await utimes(stale, old, old);
  await writeEvent(home, "active", now);
  assert.ok((await stat(stale)).isDirectory());
  for (let i = 0; i < 128; i++) {
    await pruneExpiredCodexTraceSessions({ ...options, memoraxCodeHome: join(home, `root-${i}`) });
  }
  await writeEvent(home, "active", now);
  await assert.rejects(stat(stale), { code: "ENOENT" });
});

function project(cwd) {
  return traceContextFromHookBody({ session_id: "project", cwd }).memoryProject;
}

test("invalid Hook working directories preserve turn identity without inheriting the parent project", async (t) => {
  const repo = await temporaryHome(t);
  const readme = join(repo, "README.md");
  const loop = join(repo, "loop");
  await mkdir(join(repo, ".git"));
  await writeFile(readme, "readme\n");
  await symlink(loop, loop, process.platform === "win32" ? "junction" : "dir");

  for (const [label, cwd] of [
    ["regular file", readme],
    ["child of a regular file", join(readme, "child")],
    ["symbolic link loop", loop],
    ["overlong path component", join(repo, "x".repeat(512))],
    ["embedded NUL", join(repo, "invalid\0component")],
  ]) {
    await t.test(label, () => {
      const context = traceContextFromHookBody({ cwd, session_id: "s1", turn_id: "t1" });
      assert.equal(context.sessionId, "s1");
      assert.equal(context.turnId, "t1");
      assert.equal(context.memoryProject, undefined);
    });
  }
});

test("trace project IDs hash canonical roots for files and directories and reject a symlinked Git marker", async (t) => {
  const home = await temporaryHome(t);
  const directory = join(home, "Main");
  const worktree = join(directory, "Worktree");
  const linked = join(directory, "Linked");
  await mkdir(join(directory, ".git"), { recursive: true });
  await mkdir(worktree);
  await writeFile(join(worktree, ".git"), "gitdir: ../.git/worktrees/Worktree\n");
  await mkdir(linked);
  await symlink(join(directory, ".git"), join(linked, ".git"), "junction");
  for (const [cwd, label] of [[directory, "Main"], [worktree, "Worktree"]]) {
    const digest = createHash("sha256").update(await realpath(cwd)).digest("hex").slice(0, 32);
    assert.deepEqual(project(cwd), { projectId: `repo:${digest}`, projectLabel: label });
  }
  assert.equal(project(linked), undefined);
});

test("trace project lookup forgets the oldest CWD after 1024 other project lookups", async (t) => {
  const home = await temporaryHome(t);
  const marker = join(home, ".git");
  await mkdir(marker);
  const identity = project(home);
  assert.ok(identity);
  for (let i = 0; i < 1024; i++) {
    assert.deepEqual(project(join(home, `cwd-${i}`)), identity);
  }
  await rm(marker, { recursive: true });
  assert.deepEqual(project(join(home, "cwd-1023")), identity);
  assert.equal(project(home), undefined);
});

test("an inaccessible Git marker omits the project without interrupting the trace turn", {
  skip: process.platform === "win32",
}, async (t) => {
  const home = await temporaryHome(t);
  const cwd = join(home, "private-workspace");
  const marker = join(cwd, ".git");
  await mkdir(join(home, ".git"));
  await mkdir(marker, { recursive: true });
  await chmod(cwd, 0o000);
  try {
    try {
      await lstat(marker);
      return t.skip("this user can traverse mode-000 directories");
    } catch (error) {
      if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
    }
    const context = traceContextFromHookBody({ cwd, session_id: "session", turn_id: "turn" });
    assert.equal(context.sessionId, "session");
    assert.equal(context.turnId, "turn");
    assert.equal(context.memoryProject, undefined);
  } finally {
    await chmod(cwd, 0o700);
  }
});
