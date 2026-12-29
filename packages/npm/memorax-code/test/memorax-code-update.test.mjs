import { linkNodeFixture } from "../../../../test/support/native-cli-fixture.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { stageAdapterCommon } from "./support/stage-package-fixture.mjs";
import { configureManagedDsh } from "./support/real-package-transition-fixture.mjs";
import { resolveNpmInvocation } from "../lib/npm-invocation.mjs";
import { freePort } from "../../../ts/memorax-code-backend/test/support/helpers.mjs";
import { writeBackendConnectionAuthority } from "../../../ts/memorax-code-adapter-common/src/backend-connection.mjs";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

test("an offline legacy recovery install obtains Backend permission and respects a later user stop", { timeout: 180_000 }, async (t) => {
  const source = await createPackageFixture("0.1.26-test");
  const backendRoot = join(packageRoot, "..", "..", "ts", "memorax-code-backend");
  const transitionId = "123e4567-e89b-42d3-a456-426614174000";
  const packageName = "memorax-code-offline-recovery-fixture";
  const env = { ...process.env, npm_config_cache: join(source, "npm-cache"), npm_config_update_notifier: "false",
    MEMORAX_CODE_AUTO_UPDATE: "0", MEMORAX_CODE_INSTALL_WATCHDOG: "0", MEMORAX_CODE_MEMORAX_WRITEBACK_ENABLED: "false",
    MEMORAX_CODE_DEFER_CLIENT_HOOK_RUNTIME_ACTIVATION: "1" };
  try {
    await cp(join(backendRoot, "dist"), join(source, "lib", "memorax-code-backend", "dist"), { recursive: true });
    await cp(join(backendRoot, "package.json"), join(source, "lib", "memorax-code-backend", "package.json"));
    await cp(join(backendRoot, "..", "memorax-code-dsh-adapter", "src"), join(source, "lib", "memorax-code-dsh-adapter", "src"), { recursive: true });
    await cp(join(backendRoot, "..", "memorax-code-dsh-adapter", "package.json"), join(source, "lib", "memorax-code-dsh-adapter", "package.json"));
    for (const entry of ["memorax-code-npm-preinstall", "memorax-code-plugin-postinstall"]) {
      await cp(join(packageRoot, "bin", entry + ".mjs"), join(source, "bin", entry + ".mjs"));
    }
    await writeFile(join(source, "between-hooks.mjs"), [
      'import { spawnSync } from "node:child_process";',
      'if (process.env.MEMORAX_CODE_TEST_REVOKE_AFTER_RETIRE === "1") {',
      '  const stopped = spawnSync(process.execPath, ["./bin/memorax-code.mjs", "stop", "--clients", "none", "--json"], { stdio: "inherit" });',
      '  if (stopped.status !== 0) process.exit(stopped.status ?? 1);',
      '}',
    ].join("\n"));
    const metadata = { name: packageName, version: "0.1.26-test", type: "module", memoraxCode: { updateRecoveryProtocol: 1 },
      bin: { "memorax-code": "bin/memorax-code.mjs" }, files: ["bin", "lib", "between-hooks.mjs"],
      dependencies: { "smol-toml": "1.8.0" }, bundleDependencies: ["smol-toml"],
      scripts: { preinstall: "node ./bin/memorax-code-npm-preinstall.mjs",
        postinstall: "node ./between-hooks.mjs && node ./bin/memorax-code-plugin-postinstall.mjs" } };
    await writeFile(join(source, "package.json"), JSON.stringify(metadata));
    const packed = offlineNpm(["pack", "--json", "--ignore-scripts", "--offline"], source, env);
    assert.equal(packed.status, 0, packed.stdout + packed.stderr);
    const fixedTarball = join(source, JSON.parse(packed.stdout)[0].filename);
    await cp(join(source, "bin", "memorax-code.mjs"), join(source, "bin", "legacy-main.mjs"));
    await writeFile(join(source, "bin", "memorax-code.mjs"), [
      '#!/usr/bin/env node',
      'if (process.argv[2] === "update" && process.argv.includes("--recover")) {',
      '  console.error("[PACKAGE_TRANSITION_NOT_RETIRED] package transition is still retiring"); process.exit(1);',
      '}',
      'await import("./legacy-main.mjs");',
    ].join("\n"));
    await writeFile(join(source, "package.json"), JSON.stringify({ ...metadata, version: "0.1.25" }));
    const oldPacked = offlineNpm(["pack", "--json", "--ignore-scripts", "--offline"], source, env);
    assert.equal(oldPacked.status, 0, oldPacked.stdout + oldPacked.stderr);
    const oldTarball = join(source, JSON.parse(oldPacked.stdout)[0].filename);

    for (const revision of ["absent", "stopped", "revoked-before-postinstall"]) {
      await t.test(revision, async () => {
        const prefix = join(source, "prefix-" + revision);
        const home = join(source, "home-" + revision);
        const selectedEnv = { ...env, MEMORAX_CODE_HOME: home };
        const installedRoot = join(prefix, process.platform === "win32" ? "node_modules" : "lib/node_modules", packageName);
        const cli = join(installedRoot, "bin", "memorax-code.mjs");
        const transitionPath = join(home, "runtime", "install", "package-transition.json");
        const permissionPath = join(home, "runtime", "install", "package-recovery.json");
        const port = await freePort();
        await mkdir(dirname(transitionPath), { recursive: true });
        await writeFile(join(home, "config.toml"), "[clients]\n" + ["codex", "claude", "dsh", "opencode", "codebuddy", "workbuddy", "trae", "cursor", "qoder", "antigravity", "pi"].map((id) => id + " = false").join("\n") + "\n");
        writeBackendConnectionAuthority({ memoraxCodeHome: home, url: `http://127.0.0.1:${port}` });
        const install = (tarball, extra = [], overrides = {}) => offlineNpm(["install", "-g", "--prefix", prefix,
          "--offline", "--no-audit", "--no-fund", "--foreground-scripts", "--force", ...extra, tarball], source, { ...selectedEnv, ...overrides });
        try {
          const old = install(oldTarball, ["--ignore-scripts"]);
          assert.equal(old.status, 0, old.stdout + old.stderr);
          await writeFile(transitionPath, JSON.stringify({ version: 1, state: "retiring", transitionId,
            startedAt: new Date(Date.now() - 20 * 60_000).toISOString(), sourceVersion: "0.1.25" }));
          if (revision !== "absent") await writeFile(permissionPath, JSON.stringify({ version: 1, stoppedId: "123e4567-e89b-42d3-a456-426614174009" }));
          const legacy = spawnSync(process.execPath, [cli, "update", "--recover", "--home", home], { env: selectedEnv, encoding: "utf8" });
          assert.equal(legacy.status, 1);
          assert.match(legacy.stderr, /PACKAGE_TRANSITION_NOT_RETIRED/);
          const ordinary = install(fixedTarball);
          assert.notEqual(ordinary.status, 0);
          assert.match(ordinary.stdout + ordinary.stderr, /PACKAGE_TRANSITION_PENDING/);
          const controlled = install(fixedTarball, [], { MEMORAX_CODE_RECOVER_RETIRING: "1",
            MEMORAX_CODE_TEST_REVOKE_AFTER_RETIRE: revision === "revoked-before-postinstall" ? "1" : "0" });
          if (revision === "revoked-before-postinstall") {
            assert.notEqual(controlled.status, 0);
            assert.match(controlled.stdout + controlled.stderr, /PACKAGE_RECOVERY_PERMISSION_INVALID/);
            assert.equal(JSON.parse(await readFile(transitionPath, "utf8")).state, "retired");
            assert.ok(JSON.parse(await readFile(permissionPath, "utf8")).stoppedId);
            await assert.rejects(readFile(join(home, "runtime", "backend", "backend.pid.json")), { code: "ENOENT" });
          } else {
            assert.equal(controlled.status, 0, controlled.stdout + controlled.stderr);
            await assert.rejects(readFile(transitionPath), { code: "ENOENT" });
            assert.deepEqual(JSON.parse(await readFile(permissionPath, "utf8")), { version: 1, transitionId });
            const status = spawnSync(process.execPath, [cli, "status", "--home", home, "--json"], { env: selectedEnv, encoding: "utf8" });
            assert.equal(status.status, 0, status.stdout + status.stderr);
            assert.equal(JSON.parse(status.stdout).backend.ok, true);
          }
        } finally {
          const stopped = spawnSync(process.execPath, [join(backendRoot, "dist", "memorax-code.js"), "stop", "--home", home, "--clients", "none", "--json"], { env: selectedEnv, encoding: "utf8" });
          assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
        }
      });
    }
  } finally { await rm(source, { recursive: true, force: true }); }
});

test("real v0.1.25 restores quiesced DSH after package rollback but still rejects retiring", { timeout: 180_000 }, async (t) => {
  const repoRoot = join(packageRoot, "..", "..", "..");
  const release = spawnSync("git", ["rev-parse", "--verify", "refs/tags/v0.1.25^{commit}"], { cwd: repoRoot, encoding: "utf8" });
  assert.ifError(release.error);
  if (release.status !== 0) {
    const shallow = spawnSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: repoRoot, encoding: "utf8" });
    assert.ifError(shallow.error);
    assert.equal(shallow.status, 0, shallow.stderr);
    const tagRef = spawnSync("git", ["show-ref", "--verify", "--quiet", "refs/tags/v0.1.25"], { cwd: repoRoot, encoding: "utf8" });
    assert.ifError(tagRef.error);
    if (process.env.MEMORAX_CODE_REQUIRE_RELEASE_TAG_TESTS !== "1"
      && shallow.stdout.trim() === "true" && tagRef.status === 1) {
      t.skip("the v0.1.25 source tag is absent from this shallow checkout");
      return;
    }
    assert.equal(release.status, 0, `requires a valid v0.1.25 source tag: ${release.stderr}`);
  }
  const root = await mkdtemp(join(tmpdir(), "memorax-code-v0125-rollback-"));
  const candidate = await createPackageFixture("0.1.26-test");
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(candidate, { recursive: true, force: true }); });
  const backendRoot = join(repoRoot, "packages", "ts", "memorax-code-backend");
  const archiveRoot = join(root, "v0.1.25");
  const archivePath = join(root, "v0.1.25.tar");
  await mkdir(archiveRoot);
  const run = (command, args, cwd, env = process.env) => {
    const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result;
  };
  run("git", ["archive", "v0.1.25", "--output", archivePath], repoRoot);
  run("tar", ["-xf", archivePath, "-C", archiveRoot], root);
  const oldBackend = join(archiveRoot, "packages", "ts", "memorax-code-backend");
  await symlink(join(backendRoot, "node_modules"), join(oldBackend, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  run(process.execPath, [join(backendRoot, "node_modules", "typescript", "bin", "tsc")], oldBackend);
  // The release's own assembler reads its archived tracked-file inventory from
  // a private index. Neither its source nor the working index is rewritten.
  const archiveEnv = { ...process.env,
    GIT_DIR: run("git", ["rev-parse", "--absolute-git-dir"], repoRoot).stdout.trim(),
    GIT_WORK_TREE: archiveRoot, GIT_INDEX_FILE: join(root, "archive.index") };
  run("git", ["read-tree", "v0.1.25"], archiveRoot, archiveEnv);
  run(process.execPath, [join(archiveRoot, "scripts", "build-npm-packages.mjs")], archiveRoot, archiveEnv);
  const oldPackage = join(archiveRoot, "dist", "npm", "memorax-code");
  const oldManifest = JSON.parse(await readFile(join(oldPackage, "package.json"), "utf8"));
  assert.equal(oldManifest.version, "0.1.25");
  await cp(join(backendRoot, "dist"), join(candidate, "lib", "memorax-code-backend", "dist"), { recursive: true });
  await cp(join(backendRoot, "package.json"), join(candidate, "lib", "memorax-code-backend", "package.json"));
  const dshRoot = join(backendRoot, "..", "memorax-code-dsh-adapter");
  for (const path of ["src", "hooks", "package.json", "cordis.patch.yml"]) {
    await cp(join(dshRoot, path), join(candidate, "lib", "memorax-code-dsh-adapter", path), { recursive: true });
  }
  await cp(join(backendRoot, "..", "memorax-code-codex-adapter", "skills", "memorax-code"),
    join(candidate, "lib", "memorax-code-dsh-adapter", "skills", "memorax-code"), { recursive: true });
  for (const entry of ["memorax-code-npm-preinstall", "memorax-code-plugin-postinstall"]) {
    await cp(join(packageRoot, "bin", entry + ".mjs"), join(candidate, "bin", entry + ".mjs"));
  }
  await writeFile(join(candidate, "bin", "fail-after-retire.mjs"), "process.exit(23);\n");
  const userHome = join(root, "user");
  const home = join(root, "state");
  const port = await freePort();
  const env = { ...process.env, HOME: userHome, USERPROFILE: userHome,
    APPDATA: join(userHome, "AppData", "Roaming"), LOCALAPPDATA: join(userHome, "AppData", "Local"),
    MEMORAX_CODE_HOME: home, DSH_HOME: join(userHome, ".dsh"),
    npm_config_cache: join(root, "npm-cache"), npm_config_update_notifier: "false",
    MEMORAX_CODE_AUTO_UPDATE: "0", MEMORAX_CODE_INSTALL_WATCHDOG: "0", MEMORAX_CODE_MEMORAX_WRITEBACK_ENABLED: "false",
    MEMORAX_CODE_DEFER_CLIENT_HOOK_RUNTIME_ACTIVATION: "1", MEMORAX_CODE_BACKEND_HOST: "127.0.0.1",
    MEMORAX_CODE_BACKEND_PORT: String(port), MEMORAX_CODE_BACKEND_TOKEN: "rollback-fixture-token" };
  await mkdir(userHome, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "config.toml"), "[clients]\n" +
    ["codex", "claude", "dsh", "opencode", "codebuddy", "workbuddy", "trae", "cursor", "qoder", "antigravity", "pi"]
      .map(id => id + " = false").join("\n") +
    '\n[memorax]\napi_key = "rollback-fixture-key"\nuser_id = "rollback-fixture-user"\nendpoint = "http://127.0.0.1:1"\n');
  const fixture = { root, home, env };
  await configureManagedDsh(fixture);
  const tarballs = [];
  for (const source of [oldPackage, candidate]) {
    // Bundle the already-installed parser so both tarballs install offline;
    // all v0.1.25 runtime code and its version come from the actual tag.
    await cp(join(backendRoot, "node_modules", "smol-toml"), join(source, "node_modules", "smol-toml"), { recursive: true });
    const manifestPath = join(source, "package.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.bundleDependencies = ["smol-toml"];
    if (source === candidate) manifest.scripts.preinstall += " && node ./bin/fail-after-retire.mjs";
    await writeFile(manifestPath, JSON.stringify(manifest));
    const packed = offlineNpm(["pack", "--json", "--ignore-scripts", "--offline", "--pack-destination", root], source, env);
    assert.equal(packed.status, 0, packed.stdout + packed.stderr);
    tarballs.push(join(root, JSON.parse(packed.stdout)[0].filename));
  }
  const prefix = join(root, "prefix");
  const installedRoot = join(prefix, process.platform === "win32" ? "node_modules" : "lib/node_modules", "@memorax", "memorax-code");
  const cli = join(installedRoot, "bin", "memorax-code.mjs");
  const transitionPath = join(home, "runtime", "install", "package-transition.json");
  const pidPath = join(home, "runtime", "backend", "backend.pid.json");
  const install = (tarball, extra = []) => offlineNpm(["install", "-g", "--prefix", prefix,
    "--offline", "--no-audit", "--no-fund", "--foreground-scripts", ...extra, tarball], root, env);
  let completed = false;
  try {
    const initial = install(tarballs[0], ["--ignore-scripts"]);
    assert.equal(initial.status, 0, initial.stdout + initial.stderr);
    const started = run(process.execPath, [cli, "start", "--home", home, "--clients", "dsh", "--json"], root, env);
    const originalBackend = JSON.parse(started.stdout).backend.state;
    const originalDshState = JSON.parse(await readFile(fixture.dshStatePath, "utf8"));
    const originalProfile = await readFile(fixture.dshProfilePath, "utf8");
    assert.equal(originalDshState.enabled, true);
    await writeFile(fixture.dshCallsPath, "");
    const failed = install(tarballs[1]);
    assert.equal(failed.status, 23, failed.stdout + failed.stderr);
    const retired = JSON.parse(await readFile(transitionPath, "utf8"));
    assert.equal(retired.state, "retired");
    const quiesced = JSON.parse(await readFile(fixture.dshStatePath, "utf8"));
    assert.equal(quiesced.enabled, false);
    assert.equal(quiesced.runtimeBundleRoot, originalDshState.runtimeBundleRoot);
    assert.deepEqual(quiesced.profiles, originalDshState.profiles);
    assert.equal(await readFile(fixture.dshProfilePath, "utf8"), originalProfile);
    assert.equal(await readFile(fixture.dshCallsPath, "utf8"), "");
    await assert.rejects(readFile(pidPath), { code: "ENOENT" });

    // Replay package-file rollback with the genuine offline release, without
    // lifecycle scripts consuming the pending transition during installation.
    const rollback = install(tarballs[0], ["--ignore-scripts", "--force"]);
    assert.equal(rollback.status, 0, rollback.stdout + rollback.stderr);
    assert.equal(JSON.parse(await readFile(join(installedRoot, "package.json"), "utf8")).version, "0.1.25");
    const transitionSource = "lib/package-transition.mjs";
    assert.equal(await readFile(join(installedRoot, transitionSource), "utf8"),
      await readFile(join(oldPackage, transitionSource), "utf8"));
    const { retiredAt: _retiredAt, ...retiring } = retired;
    await writeFile(transitionPath, JSON.stringify({ ...retiring, state: "retiring" }));
    const rejected = spawnSync(process.execPath, [cli, "update", "--recover", "--home", home], { env, encoding: "utf8" });
    assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
    assert.match(rejected.stderr, /PACKAGE_TRANSITION_NOT_RETIRED/);
    assert.equal(JSON.parse(await readFile(transitionPath, "utf8")).state, "retiring");
    assert.equal(JSON.parse(await readFile(fixture.dshStatePath, "utf8")).enabled, false);
    await assert.rejects(readFile(pidPath), { code: "ENOENT" });

    await writeFile(transitionPath, JSON.stringify(retired));
    run(process.execPath, [join(installedRoot, "bin", "memorax-code-plugin-postinstall.mjs")], installedRoot, env);
    await assert.rejects(readFile(transitionPath), { code: "ENOENT" });
    const restored = JSON.parse(await readFile(pidPath, "utf8"));
    assert.ok(Number.isSafeInteger(restored.pid));
    assert.notEqual(restored.instanceId, originalBackend.instanceId);
    const health = await fetch(`http://127.0.0.1:${port}/health`).then(response => response.json());
    assert.equal(health.instanceId, restored.instanceId);
    assert.equal(JSON.parse(await readFile(fixture.dshStatePath, "utf8")).enabled, true);
    const status = JSON.parse(run(process.execPath, [cli, "status", "--home", home, "--clients", "dsh", "--json"], root, env).stdout);
    assert.equal(status.backend.ok, true);
    assert.equal(status.dshAdapter.enabled, true);
    assert.equal(await readFile(fixture.dshProfilePath, "utf8"), originalProfile);
    completed = true;
  } finally {
    const stopped = spawnSync(process.execPath, [join(backendRoot, "dist", "memorax-code.js"), "stop", "--home", home, "--clients", "none", "--json"], {
      cwd: root, env, encoding: "utf8", timeout: 60_000,
    });
    if (completed) assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  }
});

function offlineNpm(args, cwd, env) {
  const invocation = resolveNpmInvocation(args, { env });
  return spawnSync(invocation.command, invocation.args, { cwd, env, encoding: "utf8", timeout: 45_000 });
}

test("manual and automatic updates never forward the one-shot retiring recovery install flag", async (t) => {
  for (const automatic of [false, true]) {
    await t.test(automatic ? "automatic" : "manual", async () => {
      const root = await createPackageFixture("0.1.25");
      const home = join(root, "home");
      try {
        await mkdir(join(home, "runtime", "setup"), { recursive: true });
        await writeFile(join(home, "runtime", "setup", "setup-completion.json"), JSON.stringify({
          version: 1, state: "complete", completedAt: new Date().toISOString(), completedByVersion: "0.1.25",
        }));
        await writeFile(join(root, "lib", "npm-invocation.mjs"), [
          'import { writeFileSync } from "node:fs";',
          'export async function runNpmCommand(_args, { env }) {',
          '  writeFileSync(new URL("../captured-env.json", import.meta.url), JSON.stringify({ flag: env.MEMORAX_CODE_RECOVER_RETIRING ?? null }));',
          '  return { exitCode: 23, signal: null };',
          '}',
          'export function resolveNpmInvocation() { return { command: process.execPath, args: ["-e", \'console.log(JSON.stringify("0.1.26"))\'] }; }',
          'export function resolveNpmExecPath() {}',
          'export function npmCommandCwd() { return process.cwd(); }',
          'export function waitForChildProcess() { throw new Error("fixture must not run setup"); }',
        ].join("\n"));
        const result = spawnSync(process.execPath, [join(root, "bin", "memorax-code.mjs"), "update",
          ...(automatic ? ["--automatic"] : []), "--home", home], {
          env: { ...process.env, MEMORAX_CODE_RECOVER_RETIRING: "1", MEMORAX_CODE_AUTO_UPDATE: "1" }, encoding: "utf8",
        });
        assert.equal(result.status, automatic ? 1 : 23, result.stdout + result.stderr);
        assert.deepEqual(JSON.parse(await readFile(join(root, "captured-env.json"), "utf8")), { flag: null });
      } finally { await rm(root, { recursive: true, force: true }); }
    });
  }
});

async function createPackageFixture(version) {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-update-test-"));
  await mkdir(join(root, "bin"), { recursive: true });
  await mkdir(join(root, "lib"), { recursive: true });
  await cp(join(packageRoot, "bin", "memorax-code.mjs"), join(root, "bin", "memorax-code.mjs"));
  for (const name of ["automatic-update", "package-update", "package-transition"]) {
    await cp(join(packageRoot, "lib", name + ".mjs"), join(root, "lib", name + ".mjs"));
  }
  await cp(join(packageRoot, "lib", "update-diagnostics.mjs"), join(root, "lib", "update-diagnostics.mjs"));
  await cp(join(packageRoot, "lib", "setup-diagnostics.mjs"), join(root, "lib", "setup-diagnostics.mjs"));
  await cp(join(packageRoot, "lib", "client-hook-runtime.mjs"), join(root, "lib", "client-hook-runtime.mjs"));
  await cp(join(packageRoot, "lib", "node-version.mjs"), join(root, "lib", "node-version.mjs"));
  await cp(join(packageRoot, "lib", "npm-invocation.mjs"), join(root, "lib", "npm-invocation.mjs"));
  await stageAdapterCommon(root);
  await cp(join(packageRoot, "..", "..", "ts", "memorax-code-backend", "node_modules", "smol-toml"), join(root, "node_modules", "smol-toml"), { recursive: true });
  await cp(join(packageRoot, "lib", "run-entrypoint.mjs"), join(root, "lib", "run-entrypoint.mjs"));
  await cp(join(packageRoot, "lib", "setup-api-key-input.mjs"), join(root, "lib", "setup-api-key-input.mjs"));
  await cp(join(packageRoot, "lib", "resolve-claude-command.mjs"), join(root, "lib", "resolve-claude-command.mjs"));
  await cp(join(packageRoot, "lib", "resolve-codex-command.mjs"), join(root, "lib", "resolve-codex-command.mjs"));
  await cp(join(packageRoot, "lib", "resolve-codebuddy-command.mjs"), join(root, "lib", "resolve-codebuddy-command.mjs"));
  await cp(join(packageRoot, "lib", "windows-cli-invocation.mjs"), join(root, "lib", "windows-cli-invocation.mjs"));
  await cp(join(packageRoot, "lib", "windows-user-path.mjs"), join(root, "lib", "windows-user-path.mjs"));
  await cp(join(packageRoot, "lib", "vscode-extension-command.mjs"), join(root, "lib", "vscode-extension-command.mjs"));
  const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  manifest.version = version;
  await writeFile(join(root, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return root;
}

function runUpdate(root, ...args) {
  return spawnSync(process.execPath, [join(root, "bin", "memorax-code.mjs"), "update", ...args], {
    encoding: "utf8",
  });
}

test("memorax-code update preserves the installed release channel", async (t) => {
  for (const [name, version, channel] of [
    ["preview", "0.0.1-preview.1", "preview"],
    ["stable", "0.0.1", "latest"],
  ]) {
    await t.test(name, async () => {
      const root = await createPackageFixture(version);
      try {
        const result = runUpdate(root, "--dry-run");
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
          result.stdout.trim(),
          `npm install -g @memorax/memorax-code@${channel}`,
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("memorax-code update supports explicit channel selection and force", async () => {
  const root = await createPackageFixture("0.0.1-preview.1");
  try {
    const latest = runUpdate(root, "--latest", "--dry-run");
    assert.equal(latest.status, 0, latest.stderr);
    assert.equal(
      latest.stdout.trim(),
      "npm install -g @memorax/memorax-code@latest",
    );

    const previewForce = runUpdate(root, "--force", "--preview", "--dry-run");
    assert.equal(previewForce.status, 0, previewForce.stderr);
    assert.equal(
      previewForce.stdout.trim(),
      "npm install -g @memorax/memorax-code@preview --force",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memorax-code update rejects conflicting channels and recovery options", async () => {
  const root = await createPackageFixture("0.0.1-preview.1");
  try {
    const result = runUpdate(root, "--preview", "--latest", "--dry-run");
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--preview and --latest cannot be used together/);
    for (const option of ["--preview", "--latest", "--force", "--dry-run", "--automatic"]) {
      const recovery = runUpdate(root, "--recover", option);
      assert.equal(recovery.status, 2);
      assert.match(recovery.stderr, /--recover cannot be combined/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memorax-code update resolves argument and environment homes before npm changes cwd", async () => {
  const root = await realpath(await createPackageFixture("0.0.1"));
  const fakeBin = join(root, "fake-bin");
  const capturePath = join(root, "npm-invocation.json");
  const userHome = join(root, "user-home");
  const relativeHome = "./custom = memorax-code home ";
  const memoraxCodeHome = join(root, relativeHome);
  try {
    await mkdir(fakeBin, { recursive: true });
    await mkdir(userHome, { recursive: true });
    const npmStub = join(fakeBin, "npm");
    const npmStubModule = `${npmStub}.mjs`;
    await writeFile(npmStubModule, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.env.MEMORAX_CODE_UPDATE_CAPTURE, JSON.stringify({",
      "  args: process.argv.slice(2),",
      "  cwd: process.cwd(),",
      "  memoraxCodeHome: process.env.MEMORAX_CODE_HOME,",
      "}));",
      "",
    ].join("\n"));
    if (process.platform !== "win32") {
      await chmod(npmStubModule, 0o755);
      await linkNodeFixture(npmStubModule, npmStub);
    }

    for (const [args, envHome] of [
      [["--home", relativeHome], join(root, "wrong-home")],
      [["--home", relativeHome, "--home=other"], join(root, "wrong-home")],
      [["--home=other", "--home", relativeHome], join(root, "wrong-home")],
      [["--home", relativeHome, "--home", "other"], join(root, "wrong-home")],
      [[`--home=${relativeHome}`, "--home=other"], join(root, "wrong-home")],
      [[], relativeHome],
    ]) {
      const result = spawnSync(
        process.execPath,
        [join(root, "bin", "memorax-code.mjs"), "update", ...args],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: userHome,
            PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}`,
            MEMORAX_CODE_UPDATE_CAPTURE: capturePath,
            MEMORAX_CODE_NPM_EXEC_PATH: npmStubModule,
            MEMORAX_CODE_HOME: envHome,
          },
        },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(await readFile(capturePath, "utf8")), {
        args: [
          "install",
          "-g",
          "@memorax/memorax-code@latest",
        ],
        cwd: userHome,
        memoraxCodeHome,
      });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("manual update retains npm failure status and emits a safe diagnostic by default", async (t) => {
  for (const mode of ["spawn", "exit"]) {
    await t.test(mode, async () => {
      const root = await createPackageFixture("0.1.9");
      const home = join(root, "isolated-home");
      try {
        await writeFile(join(root, "lib", "npm-invocation.mjs"), [
          'export async function runNpmCommand() {',
          mode === "spawn"
            ? '  throw Object.assign(new Error("private-npm-error-canary"), { code: "EACCES" });'
            : '  return { exitCode: 7, signal: null };',
          '}',
          'export { runNpmCommand as resolveNpmInvocation, runNpmCommand as resolveNpmExecPath, runNpmCommand as npmCommandCwd, runNpmCommand as waitForChildProcess };',
        ].join("\n"));
        const result = runUpdate(root, "--home", home);
        assert.equal(result.status, mode === "spawn" ? 1 : 7, result.stderr);
        assert.match(result.stderr, /\[UPDATE_INSTALL_FAILED\] install:/);
        assert.doesNotMatch(result.stderr, /private-npm-error-canary/);
        const directory = join(home, "runtime", "diagnostics");
        const files = await readdir(directory);
        assert.equal(files.length, 1);
        const text = await readFile(join(directory, files[0]), "utf8");
        const record = JSON.parse(text);
        assert.equal(record.errorCode, "UPDATE_INSTALL_FAILED");
        assert.equal(record.stage, "install");
        assert.equal(record.systemCode, mode === "spawn" ? "EACCES" : undefined);
        assert.equal(record.commandExitCode, mode === "exit" ? 7 : undefined);
        assert.equal(text.includes(root), false);
        assert.doesNotMatch(text, /private-npm-error-canary/);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("manual and automatic npm failures reuse their lifecycle hook diagnostic", async (t) => {
  for (const [mode, hook] of [["manual", "memorax-code-npm-preinstall.mjs"], ["automatic", "memorax-code-plugin-postinstall.mjs"]]) {
    await t.test(mode, async () => {
      const root = await createPackageFixture("0.1.9");
      const home = join(root, "isolated-home");
      try {
        await cp(join(packageRoot, "bin", hook), join(root, "bin", hook));
        await cp(join(packageRoot, "lib", "package-transition.mjs"), join(root, "lib", "package-transition.mjs"));
        for (const directory of ["backend", "install", "setup"]) await mkdir(join(home, "runtime", directory), { recursive: true });
        await writeFile(join(home, "runtime", "backend", "backend.pid.json"), "{}");
        await writeFile(join(home, "runtime", "setup", "setup-completion.json"), JSON.stringify({
          version: 1, state: "complete", completedAt: "2026-08-30T08:00:00.000Z", completedByVersion: "0.1.9",
        }));
        await writeFile(join(root, "lib", "npm-invocation.mjs"), [
          'import { spawnSync } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          'import { fileURLToPath } from "node:url";',
          'import { join } from "node:path";',
          'export async function runNpmCommand(args, options) {',
          '  writeFileSync(join(options.env.MEMORAX_CODE_HOME, "runtime", "install", "package-transition.json"), "{private-transition-canary");',
          '  writeFileSync(new URL("../relay-path.txt", import.meta.url), options.env.MEMORAX_CODE_UPDATE_DIAGNOSTIC_PATH);',
          `  const child = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/${hook}", import.meta.url))], options);`,
          '  if (child.status !== 1) throw new Error("expected fixture hook failure");',
          '  return { exitCode: 7, signal: null };',
          '}',
          'export function resolveNpmInvocation() { return { command: process.execPath, args: ["-e", \'console.log(JSON.stringify("0.1.10"))\'] }; }',
          'export function npmCommandCwd() { return process.cwd(); }',
          'export function resolveNpmExecPath() {}',
          'export function waitForChildProcess() { throw new Error("setup must not run after install failure"); }',
        ].join("\n"));
        const result = runUpdate(root, ...(mode === "automatic" ? ["--automatic"] : []), "--home", home);
        assert.equal(result.status, mode === "automatic" ? 1 : 7, result.stderr);
        assert.match(result.stderr, /\[PACKAGE_TRANSITION_RECORD_INVALID\] transition_read:.*malformed_json/);
        assert.doesNotMatch(result.stderr, /UPDATE_INSTALL_FAILED|private-transition-canary/);
        const directory = join(home, "runtime", "diagnostics");
        const files = await readdir(directory);
        assert.equal(files.length, 1);
        const text = await readFile(join(directory, files[0]), "utf8");
        const record = JSON.parse(text);
        assert.equal(record.operation, mode === "manual" ? "install.retire" : "install.restore");
        assert.equal(record.recordReason, "malformed_json");
        assert.ok(result.stderr.includes(files[0].slice(0, -5)));
        assert.equal(text.includes(root), false);
        assert.doesNotMatch(text, /private-transition-canary|nonce/);
        const relayPath = await readFile(join(root, "relay-path.txt"), "utf8");
        await assert.rejects(readdir(dirname(relayPath)), { code: "ENOENT" });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("memorax-code update rejects a missing home value", async () => {
  const root = await createPackageFixture("0.0.1");
  try {
    for (const args of [
      ["--home"], ["--home="], ["--home", "  "], ["--home", "--latest"],
      ["--home", root, "--home"], [`--home=${root}`, "--home= "],
    ]) {
      const result = runUpdate(root, "--dry-run", ...args);
      assert.equal(result.status, 2, args.join(" "));
      assert.equal(result.stderr.trim(), "memorax-code update: --home requires a directory");
      assert.match(result.stdout, /^Usage: memorax-code update/m);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
