import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { repoMemoryRepositoryPath } from "../src/repo-memory/repo-memory-repository.mjs";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "repo-memory-git-metadata-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, "main");
  const common = join(main, ".git");
  const worktree = join(root, "linked");
  const admin = join(common, "worktrees", "linked");
  mkdirSync(join(common, "objects"), { recursive: true });
  mkdirSync(join(common, "refs"));
  mkdirSync(admin, { recursive: true });
  mkdirSync(worktree);
  const marker = join(worktree, ".git");
  writeFileSync(join(common, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(marker, "gitdir: " + relative(worktree, admin) + "\n");
  writeFileSync(join(admin, "HEAD"), "ref: refs/heads/topic\n");
  writeFileSync(join(admin, "commondir"), "../..\n");
  writeFileSync(join(admin, "gitdir"), relative(admin, marker) + "\n");
  return { root, main, common, worktree, admin, marker };
}

test("Repo Memory uses the canonical workspace without Git and the common directory for linked worktrees", t => {
  const f = fixture(t);
  const plain = join(f.root, "plain");
  mkdirSync(plain);
  assert.equal(repoMemoryRepositoryPath(plain), plain);
  assert.deepEqual(readdirSync(plain), []);
  const file = join(plain, "file.txt");
  writeFileSync(file, "fixture");
  assert.throws(() => repoMemoryRepositoryPath(file));
  assert.equal(repoMemoryRepositoryPath(f.main), f.common);
  assert.equal(repoMemoryRepositoryPath(f.worktree), f.common);
  for (const prefix of ["GITDIR:\t", "GitDir:    ", "gitdir:"]) {
    writeFileSync(f.marker, prefix + f.admin + "\r\n");
    assert.equal(repoMemoryRepositoryPath(f.worktree), f.common, prefix);
  }
});

test("Repo Memory verifies symbolic and detached HEAD values in the worktree Git directory", t => {
  const { main, common, worktree, admin } = fixture(t);
  for (const [workspace, gitDir] of [[main, common], [worktree, admin]]) {
    const head = join(gitDir, "HEAD");
    for (const value of ["ref: refs/heads/topic", "aB".repeat(20), "Cd".repeat(32)]) {
      writeFileSync(head, value);
      assert.equal(repoMemoryRepositoryPath(workspace), common);
    }
    for (const value of ["", "ref: HEAD", "ref: refs/", "c".repeat(39), "d".repeat(41), "x".repeat(64)]) {
      writeFileSync(head, value);
      assert.throws(() => repoMemoryRepositoryPath(workspace), undefined, value);
    }
    rmSync(head);
    assert.throws(() => repoMemoryRepositoryPath(workspace));
    mkdirSync(head);
    assert.throws(() => repoMemoryRepositoryPath(workspace));
  }
});

for (const name of [".git", "HEAD", "commondir", "gitdir"]) {
  test("Repo Memory accepts one 4096-byte line and rejects malformed " + name + " metadata", t => {
    const { worktree, common, admin, marker } = fixture(t);
    const path = name === ".git" ? marker : join(admin, name);
    const line = readFileSync(path, "utf8").trimEnd();
    const padded = line + " ".repeat(4095 - Buffer.byteLength(line));
    writeFileSync(path, padded + "\n");
    assert.equal(repoMemoryRepositoryPath(worktree), common);
    for (const text of [padded + " \n", line + "\0\n", "\n" + line, line + "\n\n", line + "\r", line + "\n" + line]) {
      writeFileSync(path, text);
      assert.throws(() => repoMemoryRepositoryPath(worktree));
    }
  });
}

test("Repo Memory needs an objects directory and either a refs or reftable directory", t => {
  const { main, common } = fixture(t);
  const refs = join(common, "refs");
  const reftable = join(common, "reftable");
  rmSync(refs, { recursive: true });
  assert.throws(() => repoMemoryRepositoryPath(main));
  writeFileSync(refs, "regular file");
  writeFileSync(reftable, "regular file");
  assert.throws(() => repoMemoryRepositoryPath(main));
  rmSync(reftable);
  mkdirSync(reftable);
  assert.equal(repoMemoryRepositoryPath(main), common);
  const objects = join(common, "objects");
  rmSync(objects, { recursive: true });
  writeFileSync(objects, "regular file");
  assert.throws(() => repoMemoryRepositoryPath(main));
});

test("Repo Memory verifies Git pointer targets, worktree placement and the backlink", t => {
  const { root, common, worktree, admin, marker } = fixture(t);
  const head = join(common, "HEAD");
  writeFileSync(marker, "gitdir: " + head);
  assert.throws(() => repoMemoryRepositoryPath(worktree));
  writeFileSync(marker, "gitdir: " + admin);
  writeFileSync(join(admin, "commondir"), head);
  assert.throws(() => repoMemoryRepositoryPath(worktree));
  writeFileSync(join(admin, "commondir"), common);
  writeFileSync(join(admin, "gitdir"), head);
  assert.throws(() => repoMemoryRepositoryPath(worktree));
  const misplaced = join(root, "misplaced");
  renameSync(admin, misplaced);
  writeFileSync(join(misplaced, "gitdir"), marker);
  writeFileSync(marker, "gitdir: " + misplaced);
  assert.throws(() => repoMemoryRepositoryPath(worktree));
});

function createTestLink(t, target, path, kind) {
  try {
    symlinkSync(target, path, kind);
    return true;
  } catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) throw error;
    t.skip("creating test symlinks requires Windows symlink privileges");
    return false;
  }
}

test("Repo Memory rejects live and dangling .git directory links", t => {
  const { root, worktree, marker, common } = fixture(t);
  rmSync(marker);
  if (!createTestLink(t, common, marker, process.platform === "win32" ? "junction" : "dir")) return;
  assert.throws(() => repoMemoryRepositoryPath(worktree));
  renameSync(common, join(root, "moved"));
  assert.throws(() => repoMemoryRepositoryPath(worktree));
});

for (const name of ["commondir", "HEAD", "gitdir"]) {
  test("Repo Memory rejects live and dangling " + name + " file links", t => {
    const { root, main, common, worktree, admin } = fixture(t);
    // The main repository has objects and refs, so a dangling commondir must
    // still fail even where treating it as absent would yield a usable root.
    const target = join(root, "pointer-target");
    const isCommon = name === "commondir";
    const path = join(isCommon ? common : admin, name);
    const workspace = isCommon ? main : worktree;
    if (isCommon) writeFileSync(target, ".\n");
    else renameSync(path, target);
    if (!createTestLink(t, target, path, "file")) return;
    assert.throws(() => repoMemoryRepositoryPath(workspace));
    rmSync(target);
    assert.throws(() => repoMemoryRepositoryPath(workspace));
  });
}
