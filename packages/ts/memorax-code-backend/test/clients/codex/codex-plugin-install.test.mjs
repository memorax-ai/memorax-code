import { nativeCliCommand, writeNativeCliFixture } from "../../../../../../test/support/native-cli-fixture.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  activateCodexPlugin,
  installCodexPlugin,
  isCodexPluginActive,
  isCodexPluginStaged,
  removeCodexPlugin,
} from "../../../dist/clients/codex/plugin-install.js";

const cliPath = fileURLToPath(new URL("../../../dist/memorax-code.js", import.meta.url));
const bundledCodexManifestPath = fileURLToPath(new URL(
  "../../../../memorax-code-codex-adapter/.codex-plugin/plugin.json",
  import.meta.url,
));
const TEST_PREVIOUS_PLUGIN_VERSION = "0.0.9";

async function runMemoraxCode(args, env) {
  return await new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function canonicalCodexFixture() {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-versioned-update-"));
  const home = join(root, "home");
  const codexHome = join(home, "codex-home");
  const marketplaceRoot = join(codexHome, ".memorax-code", "marketplaces", "memorax-code");
  const marketplacePath = join(marketplaceRoot, ".agents", "plugins", "marketplace.json");
  const sourceA = join(marketplaceRoot, "plugins", "memorax-code-codex-adapter");
  const cacheRoot = join(
    codexHome,
    "plugins",
    "cache",
    "memorax-code",
    "memorax-code-codex-adapter",
  );
  const cacheA = join(cacheRoot, TEST_PREVIOUS_PLUGIN_VERSION);
  const version = JSON.parse(await readFile(bundledCodexManifestPath, "utf8")).version;
  await mkdir(join(sourceA, ".codex-plugin"), { recursive: true });
  await mkdir(join(cacheA, ".codex-plugin"), { recursive: true });
  await mkdir(join(cacheA, "skills", "memorax-code"), { recursive: true });
  await writeFile(join(sourceA, "sentinel.txt"), "source A\n");
  await writeFile(join(cacheA, "sentinel.txt"), "cache A\n");
  await writeFile(
    join(cacheA, ".codex-plugin", "plugin.json"),
    `${JSON.stringify({ name: "memorax-code-codex-adapter", version: TEST_PREVIOUS_PLUGIN_VERSION })}\n`,
  );
  await writeFile(join(cacheA, "skills", "memorax-code", "SKILL.md"), "---\nname: memorax-code\n---\n");
  await mkdir(join(marketplaceRoot, ".agents", "plugins"), { recursive: true });
  await writeFile(marketplacePath, `${JSON.stringify({
    name: "memorax-code",
    plugins: [{
      name: "memorax-code-codex-adapter",
      source: { source: "local", path: "./plugins/memorax-code-codex-adapter" },
      policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
      category: "Productivity",
    }],
  }, null, 2)}\n`);
  return {
    root,
    home,
    codexHome,
    marketplaceRoot,
    marketplacePath,
    sourceA,
    cacheRoot,
    cacheA,
    version,
    env: { HOME: home, CODEX_HOME: codexHome },
  };
}

async function assertPluginCodexCommand(pluginRoot, expected) {
  const moduleUrl = pathToFileURL(join(
    pluginRoot,
    "memorax-code-adapter-common",
    "src",
    "clients",
    "codex-command.mjs",
  ));
  moduleUrl.searchParams.set("root", pluginRoot);
  const { resolveHookCodexCommand } = await import(moduleUrl.href);
  assert.equal(resolveHookCodexCommand({ env: {}, pluginRoot }), expected);
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("Codex plugin readiness requires a manifest and the canonical memory skill", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-plugin-readiness-"));
  const codexHome = join(root, "codex-home");
  const stagedRoot = join(codexHome, ".memorax-code", "plugins", "memorax-code-codex-adapter");
  const activeRoot = join(
    codexHome,
    "plugins",
    "cache",
    "memorax-code",
    "memorax-code-codex-adapter",
    "0.1.0",
  );
  try {
    await mkdir(join(stagedRoot, "skills", "memorax-code"), { recursive: true });
    await writeFile(join(stagedRoot, "skills", "memorax-code", "SKILL.md"), "---\nname: memorax-code\n---\n");
    assert.equal(isCodexPluginStaged({ codexHome }), false);
    await mkdir(join(stagedRoot, ".codex-plugin"), { recursive: true });
    await writeFile(join(stagedRoot, ".codex-plugin", "plugin.json"), "{}\n");
    assert.equal(isCodexPluginStaged({ codexHome }), true);
    assert.equal(isCodexPluginActive({ codexHome }), false);

    await mkdir(join(activeRoot, "skills", "memorax-code"), { recursive: true });
    await writeFile(join(activeRoot, "skills", "memorax-code", "SKILL.md"), "---\nname: memorax-code\n---\n");
    assert.equal(isCodexPluginActive({ codexHome }), false);
    await mkdir(join(activeRoot, ".codex-plugin"), { recursive: true });
    await writeFile(join(activeRoot, ".codex-plugin", "plugin.json"), "{}\n");
    assert.equal(isCodexPluginActive({ codexHome }), true);
    await rm(join(activeRoot, "skills"), { recursive: true, force: true });
    assert.equal(isCodexPluginActive({ codexHome }), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("codex-plugin install uses CODEX_HOME and registers the personal marketplace", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-plugin-install-"));
  const home = join(root, "home");
  const codexHome = join(home, "codex-home");
  const codexCommand = process.platform === "win32" ? nativeCliCommand(root, "codex") : join(root, "Codex.app", "Contents", "Resources", "codex");
  const npmExecPath = join(root, "npm-cli.js");
  try {
    await mkdir(home, { recursive: true });
    await mkdir(join(root, "Codex.app", "Contents", "Resources"), { recursive: true });
    await writeNativeCliFixture(codexCommand, "codex", "#!/usr/bin/env node\nprocess.exit(0);\n");
    await writeFile(npmExecPath, "// test npm entrypoint\n");
    const result = await runMemoraxCode(["codex-plugin", "install", "--json"], {
      HOME: home,
      CODEX_HOME: codexHome,
      CODEX_CLI_PATH: codexCommand,
      MEMORAX_CODE_NPM_EXEC_PATH: npmExecPath,
    });

    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.action, "codex-plugin-install");
    assert.equal(report.registrationMode, "bootstrap");
    assert.equal(report.codexHome, codexHome);
    assert.equal(report.startsBackend, false);

    const stagedPluginRoot = join(codexHome, ".memorax-code", "plugins", "memorax-code-codex-adapter");
    const pluginManifest = JSON.parse(await readFile(join(stagedPluginRoot, ".codex-plugin", "plugin.json"), "utf8"));
    assert.equal(pluginManifest.name, "memorax-code-codex-adapter");
    assert.equal(pluginManifest.interface.logo, "./assets/logo.png");
    assert.equal(pluginManifest.interface.composerIcon, "./assets/composer-icon.png");
    await stat(join(stagedPluginRoot, "assets", "logo.png"));
    await stat(join(stagedPluginRoot, "assets", "composer-icon.png"));
    const metadata = JSON.parse(await readFile(join(stagedPluginRoot, ".memorax-code-package.json"), "utf8"));
    assert.equal(metadata.version, 1);
    assert.match(metadata.memoraxCodeCommand, /memorax-code\.js|memorax-code\.mjs/);
    assert.equal(metadata.codexCommand, codexCommand);
    assert.equal(metadata.npmExecPath, npmExecPath);
    await assertPluginCodexCommand(stagedPluginRoot, codexCommand);

    const stagedPluginData = join(root, "plugin-data-staged");
    await assertCaptureHookRuns({
      pluginRoot: stagedPluginRoot,
      pluginData: stagedPluginData,
      home,
      codexHome,
      root,
      sessionId: "test-session",
    });

    const cachedPluginRoot = join(codexHome, "plugins", "cache", "personal", "memorax-code-codex-adapter", "0.1.0");
    await mkdir(join(codexHome, "plugins", "cache", "personal", "memorax-code-codex-adapter"), { recursive: true });
    await cp(stagedPluginRoot, cachedPluginRoot, { recursive: true });
    await assertPluginCodexCommand(cachedPluginRoot, codexCommand);
    await assertCaptureHookRuns({
      pluginRoot: cachedPluginRoot,
      pluginData: join(root, "plugin-data-cache"),
      home,
      codexHome,
      root,
      sessionId: "test-cache-session",
    });

    const marketplacePath = join(home, ".agents", "plugins", "marketplace.json");
    assert.equal(report.marketplacePath, marketplacePath);
    const marketplace = JSON.parse(await readFile(marketplacePath, "utf8"));
    assert.equal(marketplace.name, "personal");
    assert.deepEqual(marketplace.interface, { displayName: "Personal" });
    assert.deepEqual(marketplace.plugins, [{
      name: "memorax-code-codex-adapter",
      source: {
        source: "local",
        path: "./codex-home/.memorax-code/plugins/memorax-code-codex-adapter",
      },
      policy: {
        installation: "AVAILABLE",
        authentication: "ON_INSTALL",
      },
      category: "Productivity",
    }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("codex-plugin install refreshes an existing explicit CLI marketplace source", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-plugin-refresh-marketplace-"));
  const home = join(root, "home");
  const codexHome = join(home, "codex-home");
  const cliMarketplaceRoot = join(codexHome, ".memorax-code", "marketplaces", "memorax-code");
  const pluginRoot = join(cliMarketplaceRoot, "plugins", "memorax-code-codex-adapter");
  try {
    await mkdir(pluginRoot, { recursive: true });
    await writeFile(join(pluginRoot, "stale.txt"), "stale plugin source\n");

    const result = await runMemoraxCode(["codex-plugin", "install", "--json"], {
      HOME: home,
      CODEX_HOME: codexHome,
    });

    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    await assert.rejects(readFile(join(pluginRoot, "stale.txt"), "utf8"), /ENOENT/);
    const marketplace = JSON.parse(await readFile(join(cliMarketplaceRoot, ".agents", "plugins", "marketplace.json"), "utf8"));
    assert.equal(marketplace.name, "memorax-code");
    const pluginManifest = JSON.parse(await readFile(join(pluginRoot, ".codex-plugin", "plugin.json"), "utf8"));
    assert.equal(pluginManifest.name, "memorax-code-codex-adapter");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bootstrap install and activation reuse complete artifacts and repair drift", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-reuse-"));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const options = { homeDir: root, codexHome: join(root, "codex"), codexCommand: join(root, process.platform === "win32" ? "missing-codex.exe" : "missing-codex"), workspace: root };
  const first = await installCodexPlugin(options);
  const source = first.pluginSourcePath;
  const marketplaceRoot = join(options.codexHome, ".memorax-code", "marketplaces", "memorax-code");
  const marketplacePlugin = join(marketplaceRoot, "plugins", "memorax-code-codex-adapter");
  const originalRemove = fs.rm;
  let protect = true;
  t.mock.method(fs, "rm", async (path, ...args) => {
    if (protect && [source, marketplaceRoot].includes(path) && await stat(path).then(() => true, () => false)) {
      throw new Error("Deleting an unchanged plugin requires confirmation");
    }
    return originalRemove(path, ...args);
  });
  syncBuiltinESMExports();
  await installCodexPlugin(options);
  // A missing fake CLI stops activation after local staging, without touching a native client.
  await assert.rejects(activateCodexPlugin(options), (error) => {
    assert.match(error.message, /codex plugin list failed:.*ENOENT/);
    assert.deepEqual(error.failure, { stage: "plugin-list", errorCode: "CLIENT_PLUGIN_LIST_FAILED", systemCode: "ENOENT", failureReason: "not_found" });
    assert.equal(JSON.stringify(error.failure).includes(root), false);
    return true;
  });
  await installCodexPlugin(options);
  const expectedHook = await readFile(join(source, "hooks", "runtime-hook.mjs"));
  protect = false;
  await rm(join(source, "hooks", "runtime-hook.mjs"));
  await writeFile(join(marketplacePlugin, "stale.txt"), "old artifact");
  await installCodexPlugin(options);
  assert.deepEqual(await readFile(join(source, "hooks", "runtime-hook.mjs")), expectedHook);
  await assert.rejects(stat(join(marketplacePlugin, "stale.txt")), /ENOENT/);
  await writeFile(join(source, "src", "config.mjs"), "// modified installed source\n");
  await installCodexPlugin(options);
  assert.doesNotMatch(await readFile(join(source, "src", "config.mjs"), "utf8"), /modified installed source/);
  protect = true;
  await installCodexPlugin(options);
});

test("Codex plugin personal-memory home follows CLI precedence and repairs bootstrap metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-personal-home-"));
  const home = join(root, "home");
  const codexHome = join(root, "codex");
  const memoraxCodeHome = join(root, "custom memory") + (process.platform === "win32" ? "\u00a0" : " ");
  const env = { HOME: home, CODEX_HOME: codexHome, MEMORAX_CODE_HOME: join(root, "environment memory") };
  try {
    const installed = await runMemoraxCode(["codex-plugin", "install", "--home", memoraxCodeHome, "--json"], env);
    assert.equal(installed.code, 0, `${installed.stdout}\n${installed.stderr}`);
    const pluginRoot = JSON.parse(installed.stdout).pluginSourcePath;
    const metadataPath = join(pluginRoot, ".memorax-code-package.json");
    const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
    assert.equal(metadata.memoraxCodeHome, memoraxCodeHome);
    delete metadata.memoraxCodeHome;
    await writeFile(metadataPath, `${JSON.stringify(metadata)}\n`);
    const repaired = await runMemoraxCode(["codex-plugin", "install", `--home=${memoraxCodeHome}`, "--json"], env);
    assert.equal(repaired.code, 0, `${repaired.stdout}\n${repaired.stderr}`);
    const currentMetadata = await readFile(metadataPath, "utf8");
    assert.equal(JSON.parse(currentMetadata).memoraxCodeHome, memoraxCodeHome);
    const repeated = await runMemoraxCode(["codex-plugin", "install", "--home", memoraxCodeHome, "--json"], env);
    assert.equal(repeated.code, 0, `${repeated.stdout}\n${repeated.stderr}`);
    assert.equal(await readFile(metadataPath, "utf8"), currentMetadata);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex versioned personal-memory metadata must match before immutable reuse", async () => {
  const fixture = await canonicalCodexFixture();
  const memoraxCodeHome = join(fixture.root, "custom memory");
  const options = { homeDir: fixture.home, codexHome: fixture.codexHome, memoraxCodeHome };
  try {
    const installed = await installCodexPlugin(options);
    const metadataPaths = [
      join(installed.pluginSourcePath, ".memorax-code-package.json"),
      join(fixture.cacheRoot, fixture.version, ".memorax-code-package.json"),
    ];
    const originals = await Promise.all(metadataPaths.map((path) => readFile(path, "utf8")));
    for (const text of originals) assert.equal(JSON.parse(text).memoraxCodeHome, memoraxCodeHome);
    await installCodexPlugin(options);
    assert.deepEqual(await Promise.all(metadataPaths.map((path) => readFile(path, "utf8"))), originals);
    const marketplace = await readFile(fixture.marketplacePath, "utf8");
    for (const [index, path] of metadataPaths.entries()) {
      const metadata = JSON.parse(originals[index]);
      if (index === 0) delete metadata.memoraxCodeHome;
      else metadata.memoraxCodeHome = join(fixture.root, "different memory");
      const changed = `${JSON.stringify(metadata)}\n`;
      await writeFile(path, changed);
      await assert.rejects(installCodexPlugin(options), (error) => {
        assert.match(error.message, /memoraxCodeHome is missing or does not match/);
        assert.equal(error.failure.stage, "verify");
        return true;
      });
      assert.equal(await readFile(path, "utf8"), changed);
      assert.equal(await readFile(fixture.marketplacePath, "utf8"), marketplace);
      await writeFile(path, originals[index]);
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("codex-plugin install publishes B, preserves A, and reuses same-version artifacts", async () => {
  const fixture = await canonicalCodexFixture();
  try {
    const result = await runMemoraxCode(["codex-plugin", "install", "--json"], fixture.env);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);

    assert.equal(await readFile(join(fixture.cacheA, "sentinel.txt"), "utf8"), "cache A\n");
    assert.equal(await readFile(join(fixture.sourceA, "sentinel.txt"), "utf8"), "source A\n");
    const cacheB = join(fixture.cacheRoot, fixture.version);
    const sourceB = join(
      fixture.marketplaceRoot,
      "versions",
      fixture.version,
      "plugins",
      "memorax-code-codex-adapter",
    );
    await stat(join(cacheB, "skills", "memorax-code", "SKILL.md"));
    await stat(join(cacheB, "assets", "logo.png"));
    await stat(join(cacheB, "assets", "composer-icon.png"));
    await stat(join(sourceB, "hooks", "runtime-hook.mjs"));
    await stat(join(sourceB, "assets", "logo.png"));
    await stat(join(sourceB, "assets", "composer-icon.png"));
    assert.deepEqual(
      (await readdir(fixture.cacheRoot)).sort(),
      [TEST_PREVIOUS_PLUGIN_VERSION, fixture.version].sort(),
    );

    const marketplace = JSON.parse(await readFile(fixture.marketplacePath, "utf8"));
    assert.equal(
      marketplace.plugins[0].source.path,
      `./versions/${fixture.version}/plugins/memorax-code-codex-adapter`,
    );

    await writeFile(join(cacheB, "same-version-sentinel.txt"), "cache B\n");
    await writeFile(join(sourceB, "same-version-sentinel.txt"), "source B\n");
    const repeated = await runMemoraxCode(["codex-plugin", "install", "--json"], fixture.env);
    assert.equal(repeated.code, 0, `${repeated.stdout}\n${repeated.stderr}`);
    assert.equal(await readFile(join(cacheB, "same-version-sentinel.txt"), "utf8"), "cache B\n");
    assert.equal(await readFile(join(sourceB, "same-version-sentinel.txt"), "utf8"), "source B\n");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("codex-plugin install leaves A and its pointer unchanged when B is invalid", async () => {
  const fixture = await canonicalCodexFixture();
  try {
    await mkdir(join(fixture.cacheRoot, fixture.version), { recursive: true });
    await writeFile(join(fixture.cacheRoot, fixture.version, "partial.txt"), "partial B\n");
    const before = await readFile(fixture.marketplacePath, "utf8");

    const result = await runMemoraxCode(["codex-plugin", "install", "--json"], fixture.env);
    assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
    const failure = JSON.parse(result.stdout).clientFailures[0];
    assert.equal(failure.client, "codex");
    assert.equal(failure.failure.stage, "verify");
    assert.equal(failure.failure.errorCode, "CLIENT_VERIFY_FAILED");
    await assert.rejects(installCodexPlugin({ homeDir: fixture.home, codexHome: fixture.codexHome }), (error) => {
      assert.deepEqual(error.failure, { stage: "verify", errorCode: "CLIENT_VERIFY_FAILED", failureReason: "verification_failed" });
      return true;
    });
    assert.equal(await readFile(fixture.marketplacePath, "utf8"), before);
    assert.equal(await readFile(join(fixture.cacheA, "sentinel.txt"), "utf8"), "cache A\n");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("codex-plugin install defaults Codex home to ~/.codex", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-plugin-default-home-"));
  const home = join(root, "home");
  try {
    await mkdir(home, { recursive: true });
    const result = await runMemoraxCode(["codex-plugin", "install", "--json"], {
      HOME: home,
      CODEX_HOME: "",
    });

    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.codexHome, join(home, ".codex"));
    const marketplace = JSON.parse(await readFile(join(home, ".agents", "plugins", "marketplace.json"), "utf8"));
    assert.equal(marketplace.plugins[0].source.path, "./.codex/.memorax-code/plugins/memorax-code-codex-adapter");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memorax-code uninstall leaves Codex config unchanged and removes the plugin", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-uninstall-cli-"));
  const home = join(root, "home");
  const codexHome = join(home, "codex-home");
  const memoraxCodeHome = join(home, "memorax-code-home");
  const port = await freePort();
  try {
    await mkdir(codexHome, { recursive: true });
    await mkdir(memoraxCodeHome, { recursive: true });
    await writeFile(join(memoraxCodeHome, "config.toml"), [
      "[model]",
      'base_url = "http://127.0.0.1:7777/anthropic"',
      'api_key = "local-secret"',
      'model = "local-config-model"',
      "",
    ].join("\n"));
    const originalCodexConfig = [
      'model_provider = "custom"',
      'model = "gpt-5.5"',
      "",
      "[model_providers.custom]",
      'base_url = "http://127.0.0.1:9999/v1"',
      'wire_api = "responses"',
      "",
    ].join("\n");
    await writeFile(join(codexHome, "config.toml"), originalCodexConfig);

    const install = await runMemoraxCode(["codex-plugin", "install", "--json"], {
      HOME: home,
      CODEX_HOME: codexHome,
    });
    assert.equal(install.code, 0, `${install.stdout}\n${install.stderr}`);

    const start = await runMemoraxCode([
      "start",
      "--home",
      memoraxCodeHome,
      "--codex-home",
      codexHome,
      "--port",
      String(port),
      "--clients",
      "codex",
      "--json",
    ], {
      HOME: home,
      CODEX_HOME: codexHome,
    });
    assert.equal(start.code, 0, `${start.stdout}\n${start.stderr}`);
    assert.equal(await readFile(join(codexHome, "config.toml"), "utf8"), originalCodexConfig);

    const uninstall = await runMemoraxCode([
      "uninstall",
      "--home",
      memoraxCodeHome,
      "--codex-home",
      codexHome,
      "--codex-command",
      join(root, process.platform === "win32" ? "missing-codex.exe" : "missing-codex"),
      "--port",
      String(port),
      "--clients",
      "codex",
      "--json",
    ], {
      HOME: home,
      CODEX_HOME: codexHome,
    });
    assert.equal(uninstall.code, 0, `${uninstall.stdout}\n${uninstall.stderr}`);
    const report = JSON.parse(uninstall.stdout);
    assert.equal(report.action, "uninstall");
    assert.equal(report.ok, true);
    assert.equal(report.removesPlugin, true);
    assert.equal(report.removesUserState, false);

    const config = await readFile(join(codexHome, "config.toml"), "utf8");
    assert.equal(config, originalCodexConfig);
    await assert.rejects(stat(join(codexHome, ".memorax-code", "plugins", "memorax-code-codex-adapter", ".codex-plugin", "plugin.json")), /ENOENT/);
    await assert.rejects(stat(join(codexHome, ".memorax-code", "plugins", "memorax-code-codex-adapter", "assets")), /ENOENT/);
    const marketplace = JSON.parse(await readFile(join(home, ".agents", "plugins", "marketplace.json"), "utf8"));
    assert.deepEqual(marketplace.plugins ?? [], []);
  } finally {
    await runMemoraxCode(["stop", "--home", memoraxCodeHome, "--codex-home", codexHome, "--port", String(port), "--clients", "none"], {
      HOME: home,
      CODEX_HOME: codexHome,
    }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

async function assertMemoraxCodeNpmPackageRemoval(packageName) {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-uninstall-npm-"));
  const home = join(root, "home");
  const packageRoot = join(root, "node_modules", ...packageName.split("/"));
  const fakeBin = join(root, "bin");
  const npmLog = join(root, "npm.log");
  const fakeNpm = join(fakeBin, "npm");
  try {
    await mkdir(home, { recursive: true });
    await mkdir(join(home, "memorax-code-home"), { recursive: true });
    await writeFile(join(home, "memorax-code-home", "config.toml"), "[clients]\ncodex = false\nclaude = false\n");
    await mkdir(join(packageRoot, "bin"), { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: packageName, version: "0.1.2" }));
    await writeFile(join(packageRoot, "bin", "memorax-code.mjs"), "#!/usr/bin/env node\n");
    await writeFile(fakeNpm, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(npmLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
    await chmod(fakeNpm, 0o755);

    const uninstall = await runMemoraxCode([
      "uninstall",
      "--home",
      join(home, "memorax-code-home"),
      "--clients",
      "none",
      "--json",
    ], {
      HOME: home,
      PATH: `${fakeBin}${delimiter}${process.env.PATH}`,
      MEMORAX_CODE_NPM_PACKAGE_ROOT: packageRoot,
      MEMORAX_CODE_NPM_COMMAND: process.execPath,
      MEMORAX_CODE_NPM_EXEC_PATH: fakeNpm,
      npm_execpath: "",
    });

    assert.equal(uninstall.code, 0, `${uninstall.stdout}\n${uninstall.stderr}`);
    const report = JSON.parse(uninstall.stdout);
    assert.equal(report.action, "uninstall");
    assert.equal(report.npmPackageRemoval.ok, true);
    assert.equal(report.npmPackageRemoval.packageName, packageName);
    const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("/", "\\/");
    assert.match(await readFile(npmLog, "utf8"), new RegExp(`^\\["uninstall","-g","${escaped}"\\]$`, "m"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function workspaceRoot() {
  return fileURLToPath(new URL("../../../../..", import.meta.url));
}

async function assertCaptureHookRuns({ pluginRoot, pluginData, home, codexHome, root, sessionId }) {
  const hookResult = await new Promise((resolve) => {
    const hook = spawn(
      process.execPath,
      [join(pluginRoot, "hooks", "runtime-hook.mjs"), "capture-cwd"],
      {
        env: {
          ...process.env,
          HOME: home,
          CODEX_HOME: codexHome,
          MEMORAX_CODE_HOME: join(home, "memorax-code-home"),
          PLUGIN_ROOT: pluginRoot,
          PLUGIN_DATA: pluginData,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    hook.stdout.on("data", (chunk) => { stdout += String(chunk); });
    hook.stderr.on("data", (chunk) => { stderr += String(chunk); });
    hook.on("close", (code) => resolve({ code, stdout, stderr }));
    hook.stdin.end(JSON.stringify({
      hook_event_name: "UserPromptSubmit",
      session_id: sessionId,
      turn_id: `turn-${sessionId}`,
      transcript_path: join(root, `${sessionId}.jsonl`),
      cwd: workspaceRoot(),
      prompt: "diagnostic prompt",
    }));
  });
  assert.equal(hookResult.code, 0, `${hookResult.stdout}\n${hookResult.stderr}`);
  const pluginWorkspaceState = JSON.parse(await readFile(join(pluginData, "workspaces.json"), "utf8"));
  assert.equal(pluginWorkspaceState.latest.event, "UserPromptSubmit");
  assert.equal(pluginWorkspaceState.latest.sessionId, sessionId);
  assert.equal(pluginWorkspaceState.runtime, "codex");
}

test("memorax-code uninstall removes the npm package when running from an npm package root", async () => {
  await assertMemoraxCodeNpmPackageRemoval("@memorax/memorax-code");
});

test("memorax-code uninstall does not remove the npm package when Backend stop fails", { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-uninstall-stop-fails-"));
  const home = join(root, "home");
  const memoraxCodeHome = join(home, "memorax-code-home");
  const packageRoot = join(root, "node_modules", "@memorax-code", "memorax-code");
  const fakeBin = join(root, "bin");
  const npmLog = join(root, "npm.log");
  const fakeNpm = join(fakeBin, "npm");
  let fakeBackend;
  try {
    await mkdir(join(memoraxCodeHome, "runtime", "backend"), { recursive: true });
    await writeFile(join(memoraxCodeHome, "config.toml"), "[clients]\ncodex = false\nclaude = false\n");
    await mkdir(join(packageRoot, "bin"), { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "@memorax/memorax-code", version: "0.1.2" }));
    await writeFile(join(packageRoot, "bin", "memorax-code.mjs"), "#!/usr/bin/env node\n");
    await writeFile(fakeNpm, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(npmLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
    await chmod(fakeNpm, 0o755);

    fakeBackend = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
      stdio: "ignore",
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await writeFile(join(memoraxCodeHome, "runtime", "backend", "backend.pid.json"), `${JSON.stringify({
      pid: fakeBackend.pid,
      host: "127.0.0.1",
      port: 8787,
      url: "http://127.0.0.1:8787",
      logPath: join(memoraxCodeHome, "runtime", "backend", "backend.log"),
      startedAt: new Date().toISOString(),
    }, null, 2)}\n`);

    const uninstall = await runMemoraxCode([
      "uninstall",
      "--home",
      memoraxCodeHome,
      "--clients",
      "none",
      "--json",
    ], {
      HOME: home,
      PATH: `${fakeBin}${delimiter}${process.env.PATH}`,
      MEMORAX_CODE_NPM_PACKAGE_ROOT: packageRoot,
      MEMORAX_CODE_NPM_COMMAND: process.execPath,
      MEMORAX_CODE_NPM_EXEC_PATH: fakeNpm,
      npm_execpath: "",
    });

    assert.equal(uninstall.code, 1, `${uninstall.stdout}\n${uninstall.stderr}`);
    const report = JSON.parse(uninstall.stdout);
    assert.equal(report.action, "uninstall");
    assert.equal(report.ok, false);
    assert.equal(report.backend.ok, false);
    assert.equal(report.npmPackageRemoval.skipped, true);
    assert.equal(report.npmPackageRemoval.reason, "lifecycle_stop_failed");
    await assert.rejects(readFile(npmLog, "utf8"), /ENOENT/);
  } finally {
    fakeBackend?.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
});

test("memorax-code uninstall retains the plugin when the Codex Hook adapter cannot be disabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-uninstall-codex-disable-fails-"));
  const home = join(root, "home");
  const memoraxCodeHome = join(home, "memorax-code-home");
  const codexHome = join(home, "codex-home");
  const pluginRoot = join(codexHome, ".memorax-code", "plugins", "memorax-code-codex-adapter");
  const activeClientsPath = join(memoraxCodeHome, "runtime", "backend", "managed-clients.json");
  try {
    await mkdir(join(memoraxCodeHome, "adapters", "codex", "state.json"), { recursive: true });
    await mkdir(join(pluginRoot, ".codex-plugin"), { recursive: true });
    await mkdir(join(memoraxCodeHome, "runtime", "backend"), { recursive: true });
    await writeFile(join(pluginRoot, ".codex-plugin", "plugin.json"), '{"name":"memorax-code-codex-adapter"}\n');
    await writeFile(activeClientsPath, '{"codex":true,"claude":false}\n');

    const uninstall = await runMemoraxCode([
      "uninstall",
      "--home", memoraxCodeHome,
      "--codex-home", codexHome,
      "--clients", "codex",
      "--no-npm-uninstall",
      "--json",
    ], { HOME: home, CODEX_HOME: codexHome });

    assert.equal(uninstall.code, 1, `${uninstall.stdout}\n${uninstall.stderr}`);
    const report = JSON.parse(uninstall.stdout);
    assert.equal(report.action, "uninstall");
    assert.equal(report.ok, false);
    assert.equal(report.codexAdapter.ok, false);
    assert.equal(report.codexPlugin, undefined);
    assert.equal(report.npmPackageRemoval.reason, "lifecycle_stop_failed");
    await stat(join(pluginRoot, ".codex-plugin", "plugin.json"));
    await stat(activeClientsPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memorax-code uninstall preserves Codex artifacts after native removal fails and completes when registration is absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-uninstall-native-failure-"));
  const home = join(root, "home");
  const codexHome = join(home, "codex-home");
  const memoraxCodeHome = join(home, "memorax-code-home");
  const fakeCodex = nativeCliCommand(root, "codex");
  const fakeNpm = join(root, "fake-npm.mjs");
  const npmLog = join(root, "npm.log");
  const packageRoot = join(root, "node_modules", "@memorax", "memorax-code");
  const cacheRoot = join(codexHome, "plugins", "cache", "memorax-code", "memorax-code-codex-adapter", "test-version");
  try {
    await mkdir(memoraxCodeHome, { recursive: true });
    await writeFile(join(memoraxCodeHome, "config.toml"), "[clients]\ncodex = true\nclaude = false\ndsh = false\nopencode = false\ncodebuddy = false\ntrae = false\n");
    await mkdir(join(packageRoot, "bin"), { recursive: true });
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "@memorax/memorax-code", version: "0.1.2" }));
    await writeFile(join(packageRoot, "bin", "memorax-code.mjs"), "#!/usr/bin/env node\n");
    await writeFile(fakeNpm, `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(npmLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
`);
    await writeNativeCliFixture(fakeCodex, "codex", `#!/usr/bin/env node
const args = process.argv.slice(2);
const expected = process.env.TEST_CODEX_REMOVE_FAILURE === "plugin"
  ? ["plugin", "remove"] : ["plugin", "marketplace", "remove"];
if (process.env.TEST_CODEX_REMOVE_FAILURE && expected.every((part, index) => args[index] === part)) {
  console.error("fixture: native registry permission denied");
  process.exit(1);
}
if (process.env.TEST_CODEX_REGISTRATION_ABSENT && args[0] === "plugin") {
  if (args[1] === "remove") {
    console.error("plugin memorax-code-codex-adapter@memorax-code is not installed");
    process.exit(1);
  }
  if (args[1] === "marketplace" && args[2] === "remove") {
    console.error(${JSON.stringify("marketplace `memorax-code` is not configured or installed")});
    process.exit(1);
  }
}
`);
    await chmod(fakeCodex, 0o755);
    const env = {
      HOME: home,
      CODEX_HOME: codexHome,
      MEMORAX_CODE_NPM_PACKAGE_ROOT: packageRoot,
      MEMORAX_CODE_NPM_COMMAND: process.execPath,
      MEMORAX_CODE_NPM_EXEC_PATH: fakeNpm,
    };
    const install = await runMemoraxCode(["codex-plugin", "install", "--codex-command", fakeCodex, "--json"], env);
    assert.equal(install.code, 0, `${install.stdout}\n${install.stderr}`);
    const { pluginSourcePath, marketplacePath } = JSON.parse(install.stdout);
    await cp(pluginSourcePath, cacheRoot, { recursive: true });
    const marketplaceBefore = await readFile(marketplacePath, "utf8");
    const args = [
      "uninstall", "--home", memoraxCodeHome,
      "--codex-home", codexHome, "--codex-command", fakeCodex,
      "--clients", "codex", "--json",
    ];
    for (const failure of ["plugin", "marketplace"]) {
      const uninstall = await runMemoraxCode(args, { ...env, TEST_CODEX_REMOVE_FAILURE: failure });
      assert.equal(uninstall.code, 1, `${uninstall.stdout}\n${uninstall.stderr}`);
      const report = JSON.parse(uninstall.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.codexPlugin.ok, false);
      assert.equal(report.codexPlugin.pluginRemove.ok, false);
      assert.match(report.codexPlugin.pluginRemove.stderr, /native registry permission denied/);
      assert.deepEqual(report.codexPlugin.removedPaths, []);
      assert.equal(report.codexPlugin.marketplaceChanged, false);
      assert.equal(report.npmPackageRemoval.reason, "plugin_cleanup_failed");
      assert.equal(await readFile(marketplacePath, "utf8"), marketplaceBefore);
      await stat(join(pluginSourcePath, ".codex-plugin", "plugin.json"));
      await stat(join(cacheRoot, ".codex-plugin", "plugin.json"));
      await assert.rejects(readFile(npmLog, "utf8"), /ENOENT/);
    }
    const retry = await runMemoraxCode(args, { ...env, TEST_CODEX_REGISTRATION_ABSENT: "1" });
    assert.equal(retry.code, 0, `${retry.stdout}\n${retry.stderr}`);
    const report = JSON.parse(retry.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.codexPlugin.ok, true);
    assert.equal(report.codexPlugin.pluginRemove.ok, true);
    assert.match(report.codexPlugin.pluginRemove.stderr, /not configured or installed/);
    assert.equal(report.codexPlugin.marketplaceChanged, true);
    assert.equal(report.npmPackageRemoval.ok, true);
    await assert.rejects(stat(join(pluginSourcePath, ".codex-plugin", "plugin.json")), /ENOENT/);
    await assert.rejects(stat(cacheRoot), /ENOENT/);
    assert.deepEqual(JSON.parse(await readFile(npmLog, "utf8")), ["uninstall", "-g", "@memorax/memorax-code"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memorax-code uninstall asks Codex CLI to remove the activated plugin when available", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-uninstall-plugin-remove-"));
  const home = join(root, "home");
  const codexHome = join(home, "codex-home");
  const fakeCodex = nativeCliCommand(root, "codex");
  const codexLog = join(root, "codex.log");
  try {
    await mkdir(home, { recursive: true });
    await writeNativeCliFixture(fakeCodex, "codex", `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
`);
    await chmod(fakeCodex, 0o755);

    const install = await runMemoraxCode(["codex-plugin", "install", "--codex-home", codexHome, "--json"], {
      HOME: home,
      CODEX_HOME: codexHome,
    });
    assert.equal(install.code, 0, `${install.stdout}\n${install.stderr}`);

    const uninstall = await runMemoraxCode([
      "uninstall",
      "--home",
      join(home, "memorax-code-home"),
      "--codex-home",
      codexHome,
      "--codex-command",
      fakeCodex,
      "--json",
    ], {
      HOME: home,
      CODEX_HOME: codexHome,
    });

    assert.equal(uninstall.code, 0, `${uninstall.stdout}\n${uninstall.stderr}`);
    const report = JSON.parse(uninstall.stdout);
    assert.equal(report.codexPlugin.pluginRemove.ok, true);
    assert.match(await readFile(codexLog, "utf8"), /^\["plugin","remove","memorax-code-codex-adapter@memorax-code"\]$/m);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("codex-plugin removal stops after the Codex CLI is unavailable", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-uninstall-plugin-unavailable-"));
  const home = join(root, "home");
  const codexHome = join(home, "codex-home");
  const fakeCodex = nativeCliCommand(root, "codex");
  const codexLog = join(root, "codex.log");
  try {
    await mkdir(home, { recursive: true });
    await writeNativeCliFixture(fakeCodex, "codex", `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
console.error("command not found");
process.exit(127);
`);
    await chmod(fakeCodex, 0o755);

    const report = await removeCodexPlugin({
      homeDir: home,
      codexHome,
      codexCommand: fakeCodex,
      workspace: root,
    });

    assert.equal(report.pluginRemove.ok, true);
    assert.equal(report.pluginRemove.skipped, true);
    assert.equal(report.pluginRemove.reason, "codex_cli_unavailable");
    assert.deepEqual(
      (await readFile(codexLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line)),
      [["plugin", "remove", "memorax-code-codex-adapter@memorax-code"]],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function codexActivationFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-codex-plugin-activate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const codexHome = join(home, "codex-home");
  const workspace = join(root, "workspace");
  const fakeCodex = nativeCliCommand(root, "codex");
  const marketplaceRegistrationPath = join(root, "codex-marketplace-registration");
  const registrationPath = join(root, "codex-plugin-registration");
  const bundledVersion = JSON.parse(await readFile(bundledCodexManifestPath, "utf8")).version;
  await mkdir(workspace, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  await writeFile(join(codexHome, "config.toml"), "[hooks.state]\n");
  await writeNativeCliFixture(fakeCodex, "codex", `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(root, "codex-calls.log"))}, JSON.stringify(args) + "\\n");
if (args[0] === "plugin" && args[1] === "list" && args.includes("--json")) {
  const registered = existsSync(${JSON.stringify(registrationPath)});
  const available = existsSync(${JSON.stringify(marketplaceRegistrationPath)});
  const includeAvailable = args.includes("--available");
  const marketplaceIndex = args.indexOf("--marketplace");
  // Like Codex, a marketplace filter lists only that marketplace, and an
  // unregistered marketplace lists nothing with a successful exit.
  const listed = marketplaceIndex === -1
    || (args[marketplaceIndex + 1] === "memorax-code" && available);
  const entry = {
    pluginId: "memorax-code-codex-adapter@memorax-code",
    name: "memorax-code-codex-adapter",
    marketplaceName: "memorax-code",
    version: ${JSON.stringify(bundledVersion)},
    installed: registered,
    enabled: registered
  };
  console.log(JSON.stringify({
    installed: listed && registered ? [entry] : [],
    available: listed && includeAvailable && !registered && available ? [entry] : []
  }));
  process.exit(0);
}
if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "add") {
  if (existsSync(${JSON.stringify(marketplaceRegistrationPath)})) {
    console.error("marketplace is already added from a different source");
    process.exit(1);
  }
  writeFileSync(${JSON.stringify(marketplaceRegistrationPath)}, "registered\\n");
  console.log("Added marketplace");
  process.exit(0);
}
if (args[0] === "plugin" && args[1] === "add") {
  writeFileSync(${JSON.stringify(registrationPath)}, "registered\\n");
  console.log("Added plugin");
  process.exit(0);
}
if (process.argv[2] !== "app-server" || process.argv[3] !== "--stdio") process.exit(2);
let hookTrusted = false;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const message = JSON.parse(line);
  appendFileSync(${JSON.stringify(join(root, "codex-rpc.log"))}, JSON.stringify(message) + "\\n");
  if (message.method === "initialize") {
    console.log(JSON.stringify({ id: message.id, result: { ok: true } }));
  } else if (message.method === "hooks/list") {
    console.log(JSON.stringify({
      id: message.id,
      result: {
        data: [{
          cwd: process.cwd(),
          hooks: [{
            pluginId: "memorax-code-codex-adapter@memorax-code",
            key: "memorax-code-codex-adapter@memorax-code:hooks/hooks.json:session_start:0:0",
            currentHash: "sha256:testhash",
            handlerType: "command",
            eventName: "sessionStart",
            command: 'node "$PLUGIN_ROOT/hooks/runtime-hook.mjs" ensure-backend',
            statusMessage: "Checking MemoraX Code backend",
            trustStatus: hookTrusted ? "trusted" : "untrusted"
          }],
          errors: [],
          warnings: []
        }]
      }
    }));
  } else if (message.method === "config/read") {
    console.log(JSON.stringify({
      id: message.id,
      result: {
        config: {},
        origins: {},
        layers: [{
          name: { type: "user", file: ${JSON.stringify(join(codexHome, "config.toml"))}, profile: null },
          version: "sha256:before",
          config: { hooks: { state: {} } }
        }]
      }
    }));
  } else if (message.method === "config/batchWrite") {
    hookTrusted = message.params.edits.some((edit) => edit.value === "sha256:testhash");
    console.log(JSON.stringify({
      id: message.id,
      result: {
        status: "ok",
        version: "sha256:after",
        filePath: ${JSON.stringify(join(codexHome, "config.toml"))},
        overriddenMetadata: null
      }
    }));
  }
});
`);
  await chmod(fakeCodex, 0o755);

  return { root, home, codexHome, workspace, fakeCodex, marketplaceRegistrationPath, registrationPath, bundledVersion };
}

async function installCodexActivationFixture({ home, codexHome, fakeCodex }) {
  const previousEntrypoint = process.argv[1];
  let install;
  try {
    process.argv[1] = cliPath;
    install = await installCodexPlugin({ homeDir: home, codexHome, codexCommand: fakeCodex });
  } finally {
    process.argv[1] = previousEntrypoint;
  }
  const metadata = JSON.parse(await readFile(join(install.pluginSourcePath, ".memorax-code-package.json"), "utf8"));
  assert.equal(metadata.memoraxCodeCommand, cliPath);
}

async function prepareCodexActivationCache(fixture) {
  const { home, codexHome, marketplaceRegistrationPath } = fixture;
  // Seed the bootstrap source and installed cache without another activation.
  await mkdir(join(codexHome, ".memorax-code", "marketplaces", "memorax-code"), { recursive: true });
  await installCodexActivationFixture(fixture);
  const canonicalPluginRoot = join(
    codexHome,
    ".memorax-code",
    "marketplaces",
    "memorax-code",
    "plugins",
    "memorax-code-codex-adapter",
  );
  const manifest = JSON.parse(await readFile(join(canonicalPluginRoot, ".codex-plugin", "plugin.json"), "utf8"));
  const cacheRoot = join(
    codexHome,
    "plugins",
    "cache",
    "memorax-code",
    "memorax-code-codex-adapter",
    manifest.version,
  );
  await mkdir(dirname(cacheRoot), { recursive: true });
  await cp(canonicalPluginRoot, cacheRoot, { recursive: true });
  await writeFile(join(cacheRoot, "same-version-sentinel.txt"), "cache B\n");
  const previousCacheRoot = join(dirname(cacheRoot), TEST_PREVIOUS_PLUGIN_VERSION);
  await mkdir(previousCacheRoot, { recursive: true });
  await writeFile(join(previousCacheRoot, "old-version-sentinel.txt"), "cache A\n");
  await writeFile(join(
    codexHome,
    ".memorax-code",
    "marketplaces",
    "memorax-code",
    ".agents",
    "plugins",
    "marketplace.json",
  ), `${JSON.stringify({
    name: "memorax-code",
    interface: { displayName: "MemoraX Code" },
    plugins: [],
  }, null, 2)}\n`);
  await writeFile(join(home, ".agents", "plugins", "marketplace.json"), `${JSON.stringify({
    name: "personal",
    interface: { displayName: "Personal" },
    plugins: [{ name: "unrelated-plugin", custom: "preserved" }],
  }, null, 2)}\n`);

  await writeFile(marketplaceRegistrationPath, "registered\n");
  return { manifest, cacheRoot, previousCacheRoot };
}

test("codex-plugin activate installs through Codex CLI and trusts MemoraX Code hooks", async (t) => {
  const { root, home, codexHome, workspace, fakeCodex, bundledVersion } = await codexActivationFixture(t);
  const result = await runMemoraxCode([
    "codex-plugin",
    "activate",
    "--codex-command",
    fakeCodex,
    "--workspace",
    workspace,
    "--yes",
    "--json",
  ], {
    HOME: home,
    CODEX_HOME: codexHome,
  });

  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.action, "codex-plugin-activate");
  assert.equal(report.install.registrationMode, "bootstrap");
  assert.equal(report.registrationBefore.registered, false);
  assert.equal(report.registrationBefore.enabled, false);
  assert.equal(report.registration.registered, true);
  assert.equal(report.registration.enabled, true);
  assert.equal(report.registration.version, bundledVersion);
  assert.equal(report.trustedHooks, 1);
  assert.equal(report.startsBackend, false);
  const calls = await readFile(join(root, "codex-calls.log"), "utf8");
  assert.match(calls, /"plugin","marketplace","add",.*memorax-code.*,"--json"/);
  assert.match(calls, /"plugin","add","memorax-code-codex-adapter@memorax-code","--json"/);
  const marketplace = JSON.parse(await readFile(join(codexHome, ".memorax-code", "marketplaces", "memorax-code", ".agents", "plugins", "marketplace.json"), "utf8"));
  assert.equal(marketplace.name, "memorax-code");
  assert.equal(marketplace.interface?.displayName, "MemoraX Code");
  const personalMarketplace = JSON.parse(await readFile(join(home, ".agents", "plugins", "marketplace.json"), "utf8"));
  assert.deepEqual(personalMarketplace.plugins, []);
  const rpc = (await readFile(join(root, "codex-rpc.log"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const batch = rpc.find((request) => request.method === "config/batchWrite");
  assert(batch);
  assert.equal(batch.params.expectedVersion, "sha256:before");
  assert.equal(batch.params.reloadUserConfig, true);
  assert.deepEqual(batch.params.edits, [
    {
      keyPath: 'hooks.state."memorax-code-codex-adapter@memorax-code:hooks/hooks.json:session_start:0:0".trusted_hash',
      value: "sha256:testhash",
      mergeStrategy: "upsert",
    },
  ]);

  const activationCalls = calls.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(activationCalls.filter((args) => (
    args[0] === "plugin" && args[1] === "marketplace" && args[2] === "add"
  )).length, 1);
  assert.equal(activationCalls.filter((args) => args[0] === "plugin" && args[1] === "add").length, 1);
  const registrationInspections = activationCalls.filter((args) => args[0] === "plugin" && args[1] === "list");
  assert.deepEqual(registrationInspections, Array.from({ length: 2 }, () => ["plugin", "list", "--marketplace", "memorax-code", "--available", "--json"]));
});

test("codex-plugin activate preserves registered plugins and repairs the versioned marketplace", async (t) => {
  const fixture = await codexActivationFixture(t);
  const { root, home, codexHome, workspace, fakeCodex, registrationPath } = fixture;
  const { manifest, cacheRoot, previousCacheRoot } = await prepareCodexActivationCache(fixture);
  await writeFile(registrationPath, "registered\n");
  const repeated = await runMemoraxCode([
    "codex-plugin",
    "activate",
    "--codex-command",
    fakeCodex,
    "--workspace",
    workspace,
    "--yes",
    "--json",
  ], {
    HOME: home,
    CODEX_HOME: codexHome,
  });
  assert.equal(repeated.code, 0, `${repeated.stdout}\n${repeated.stderr}`);
  const repeatedReport = JSON.parse(repeated.stdout);
  assert.equal(repeatedReport.install.registrationMode, "versioned-update");
  assert.equal(repeatedReport.registrationBefore.registered, true);
  assert.equal(repeatedReport.registration.registered, true);
  assert.deepEqual(repeatedReport.marketplaceAdd, {
    ok: true,
    stdout: "",
    stderr: "",
    skipped: true,
    reason: "versioned_installation_preserved",
  });
  assert.deepEqual(repeatedReport.pluginAdd, repeatedReport.marketplaceAdd);
  assert.equal(await readFile(join(cacheRoot, "same-version-sentinel.txt"), "utf8"), "cache B\n");
  assert.equal(await readFile(join(previousCacheRoot, "old-version-sentinel.txt"), "utf8"), "cache A\n");
  const repeatedCalls = (await readFile(join(root, "codex-calls.log"), "utf8"))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.deepEqual(repeatedCalls.filter((args) => args[0] === "plugin" && args[1] === "list"),
    Array.from({ length: 2 }, () => ["plugin", "list", "--marketplace", "memorax-code", "--available", "--json"]));
  assert.equal(repeatedCalls.filter((args) => (
    args[0] === "plugin" && args[1] === "marketplace" && args[2] === "add"
  )).length, 0);
  assert.equal(repeatedCalls.filter((args) => (
    args[0] === "plugin" && args[1] === "add"
  )).length, 0);
  const repeatedMarketplace = JSON.parse(await readFile(join(
    codexHome,
    ".memorax-code",
    "marketplaces",
    "memorax-code",
    ".agents",
    "plugins",
    "marketplace.json",
  ), "utf8"));
  assert.deepEqual(repeatedMarketplace.plugins, [{
    name: "memorax-code-codex-adapter",
    source: {
      source: "local",
      path: `./versions/${manifest.version}/plugins/memorax-code-codex-adapter`,
    },
    policy: {
      installation: "AVAILABLE",
      authentication: "ON_INSTALL",
    },
    category: "Productivity",
  }]);
  const repeatedPersonalMarketplace = JSON.parse(await readFile(join(
    home,
    ".agents",
    "plugins",
    "marketplace.json",
  ), "utf8"));
  assert.deepEqual(repeatedPersonalMarketplace.plugins, [{
    name: "unrelated-plugin",
    custom: "preserved",
  }]);
});

test("codex-plugin activate repairs missing native registration without readding its marketplace", async (t) => {
  const fixture = await codexActivationFixture(t);
  const { root, home, codexHome, workspace, fakeCodex } = fixture;
  await prepareCodexActivationCache(fixture);
  await installCodexActivationFixture(fixture);
  const repaired = await runMemoraxCode([
    "codex-plugin",
    "activate",
    "--codex-command",
    fakeCodex,
    "--workspace",
    workspace,
    "--yes",
    "--json",
  ], {
    HOME: home,
    CODEX_HOME: codexHome,
  });
  assert.equal(repaired.code, 0, `${repaired.stdout}\n${repaired.stderr}`);
  const repairedReport = JSON.parse(repaired.stdout);
  assert.equal(repairedReport.install.registrationMode, "versioned-update");
  assert.equal(repairedReport.registrationBefore.registered, false);
  assert.equal(repairedReport.registrationBefore.available, true);
  assert.equal(repairedReport.registration.registered, true);
  assert.equal(repairedReport.marketplaceAdd.ok, true);
  assert.equal(repairedReport.marketplaceAdd.skipped, true);
  assert.equal(repairedReport.marketplaceAdd.reason, "marketplace_registration_preserved");
  assert.equal(repairedReport.pluginAdd.ok, true);
  assert.equal(repairedReport.pluginAdd.skipped, undefined);
  const repairedCalls = (await readFile(join(root, "codex-calls.log"), "utf8"))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const registrationInspections = repairedCalls.filter((args) => (
    args[0] === "plugin" && args[1] === "list"
  ));
  assert.equal(registrationInspections.length, 2);
  assert(registrationInspections.every((args) => (
    args.join(" ") === "plugin list --marketplace memorax-code --available --json"
  )));
  assert.equal(repairedCalls.filter((args) => (
    args[0] === "plugin" && args[1] === "marketplace" && args[2] === "add"
  )).length, 0);
  assert.equal(repairedCalls.filter((args) => (
    args[0] === "plugin" && args[1] === "add"
  )).length, 1);
});
