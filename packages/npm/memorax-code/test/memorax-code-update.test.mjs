import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { stageAdapterCommon } from "./support/stage-package-fixture.mjs";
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
        await writeFile(join(home, "config.toml"), "[clients]\n" + ["codex", "claude", "dsh", "opencode", "codebuddy", "workbuddy", "trae", "cursor", "qoder", "antigravity"].map((id) => id + " = false").join("\n") + "\n");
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
      await symlink(basename(npmStubModule), npmStub);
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
