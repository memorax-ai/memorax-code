import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { disablePiAdapter, enablePiAdapter, readPiAdapterStatus, removePiAdapter } from "../src/config.mjs";
import { fixture, readJson } from "./support.mjs";

test("install, disable, repair and remove only the marker-owned Pi resources", async t => {
  const { paths, options } = fixture(t);
  const settings = join(paths.piHome, "settings.json"), unrelated = join(paths.piHome, "independent.txt");
  writeFileSync(settings, '{"provider":"fixture"}\n');
  writeFileSync(unrelated, "keep");
  const first = await enablePiAdapter(options);
  assert.equal(first.enabled, true, first.error);
  assert.equal(first.runtimeObserved, false);
  assert.ok(first.piSkills.ok && first.piExtension.configured);
  const state = readJson(paths.statePath);
  assert.equal(state.runtimePath, join(paths.runtimeRoot, state.runtimeDigest, "src", "extension.mjs"));
  assert.equal(state.installPending, false);
  // A killed process may have committed state but left the retired native tree in scratch.
  const scratch = join(paths.piHome, ".memorax-code-pi-" + state.transactionId);
  mkdirSync(scratch);
  writeFileSync(join(scratch, ".memorax-code-package.json"), paths.statePath);
  mkdirSync(join(scratch, "old-skill"));
  assert.equal((await enablePiAdapter(options)).changed, false);
  assert.ok(!existsSync(scratch));
  assert.deepEqual(readJson(join(paths.extensionPath, "package.json")), { type: "module", pi: { extensions: ["./index.mjs"] },
    memoraxCode: { owner: "memorax-code-pi-adapter", version: 1 } });
  assert.match(readFileSync(join(paths.extensionPath, "index.mjs"), "utf8"), /^\/\/ Managed by MemoraX Code/);
  assert.deepEqual(readJson(join(paths.skillPath, ".memorax-code-package.json")), {
    version: 1, owner: "memorax-code-pi-adapter", skillDigest: state.skillDigest,
    memoraxCodeHome: options.memoraxCodeHome, memoraxCodeCommand: options.memoraxCodeCommand,
  });
  assert.equal((await disablePiAdapter(options)).ok, true);
  assert.equal(readJson(paths.statePath).enabled, false);
  assert.ok(!existsSync(paths.extensionPath) && !existsSync(paths.skillPath) && existsSync(first.runtimePath));
  assert.equal((await enablePiAdapter(options)).enabled, true);
  assert.equal((await removePiAdapter(options)).removed, true);
  assert.ok(!existsSync(paths.extensionPath) && !existsSync(paths.skillPath) && !existsSync(paths.root));
  assert.equal((await removePiAdapter(options)).removed, false);
  assert.equal(readFileSync(settings, "utf8"), '{"provider":"fixture"}\n');
  assert.equal(readFileSync(unrelated, "utf8"), "keep");
});

test("unmanaged resources, user edits and symlinked containers cannot be adopted or removed", async t => {
  const { root, paths, options } = fixture(t);
  for (const [path, reason] of [[paths.extensionPath, "extension_conflict"], [paths.skillPath, "skill_conflict"]]) {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "personal.txt"), "keep");
    assert.equal((await enablePiAdapter(options)).reason, reason);
    assert.equal(readFileSync(join(path, "personal.txt"), "utf8"), "keep");
    fs.rmSync(path, { recursive: true });
  }
  fs.rmdirSync(dirname(paths.extensionPath));
  symlinkSync(root, dirname(paths.extensionPath), process.platform === "win32" ? "junction" : "dir");
  assert.equal((await enablePiAdapter(options)).reason, "extension_conflict");
  fs.unlinkSync(dirname(paths.extensionPath));
  assert.ok((await enablePiAdapter(options)).enabled);
  writeFileSync(join(paths.extensionPath, "notes.txt"), "keep");
  assert.equal((await disablePiAdapter(options)).reason, "extension_conflict");
  assert.equal(readJson(paths.statePath).enabled, false);
  assert.equal((await removePiAdapter(options)).reason, "extension_conflict");
  assert.equal(readFileSync(join(paths.extensionPath, "notes.txt"), "utf8"), "keep");
  fs.unlinkSync(join(paths.extensionPath, "notes.txt"));
  const marker = join(paths.skillPath, ".memorax-code-package.json");
  writeFileSync(marker, JSON.stringify({ ...readJson(marker), memoraxCodeCommand: root }));
  assert.equal((await removePiAdapter(options)).reason, "skill_conflict");
  assert.ok(existsSync(paths.skillPath));
});

test("an interrupted upgrade remains disabled until the exact installation is repaired", async t => {
  const { options, paths } = fixture(t);
  const original = await enablePiAdapter(options);
  const old = readJson(paths.statePath);
  writeFileSync(paths.statePath, JSON.stringify({ ...old, enabled: false, installPending: true }));
  assert.equal((await readPiAdapterStatus(options)).reason, "install_incomplete");
  const upgraded = await enablePiAdapter({ ...options, memoraxCodeCommand: join(paths.piHome, "replacement.mjs") });
  assert.ok(upgraded.enabled && upgraded.runtimeDigest !== original.runtimeDigest, upgraded.error);
  assert.equal(readJson(paths.statePath).installPending, false);
  assert.equal((await enablePiAdapter({ ...options, piHome: join(paths.piHome, "elsewhere") })).reason, "state_invalid");
  writeFileSync(upgraded.runtimePath, "// corrupt generation");
  assert.equal((await readPiAdapterStatus(options)).enabled, false);
  assert.equal((await enablePiAdapter({ ...options, memoraxCodeCommand: join(paths.piHome, "replacement.mjs") })).reason, "runtime_invalid");
});

test("a failed extension publication rolls back the new Skill, runtime and state", async t => {
  const { options, paths } = fixture(t);
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === paths.extensionPath) throw Object.assign(new Error("Cannot publish fixture extension"), { code: "EROFS" });
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    assert.equal((await enablePiAdapter(options)).ok, false);
  } finally { fs.renameSync = rename; syncBuiltinESMExports(); }
  assert.ok(!existsSync(paths.statePath) && !existsSync(paths.skillPath) && !existsSync(paths.extensionPath));
  assert.deepEqual(readdirSync(paths.runtimeRoot), []);
  assert.equal((await enablePiAdapter(options)).enabled, true);
});

test("status, disable and remove honor the recorded custom piHome when no override is given", async t => {
  const { root, options, paths } = fixture(t);
  const originalEnv = process.env.PI_CODING_AGENT_DIR;
  delete process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (originalEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalEnv;
  });
  assert.equal((await enablePiAdapter(options)).enabled, true);
  const unqualified = { memoraxCodeHome: options.memoraxCodeHome };
  const inspected = await readPiAdapterStatus(unqualified);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.enabled, true);
  assert.equal(inspected.piHome, paths.piHome);
  assert.equal((await disablePiAdapter({ ...unqualified, piHome: join(root, "other-pi") })).reason, "state_invalid");
  assert.equal(readJson(paths.statePath).enabled, true);
  const disabled = await disablePiAdapter(unqualified);
  assert.equal(disabled.ok, true);
  assert.equal(disabled.enabled, false);
  assert.equal(readJson(paths.statePath).enabled, false);
  assert.ok(!existsSync(paths.extensionPath) && !existsSync(paths.skillPath));
  assert.equal((await removePiAdapter(unqualified)).removed, true);
  assert.ok(!existsSync(paths.root));
});
