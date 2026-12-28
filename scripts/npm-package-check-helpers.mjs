import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, extname, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readText(path) {
  return decoder.decode(readFileSync(path)).replace(/\r\n?/g, "\n");
}

function readJson(path) {
  return JSON.parse(readText(path));
}

function* walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    yield { entry, path };
    if (entry.isDirectory()) yield* walk(path);
  }
}

function directoryNames(root) {
  return readdirSync(root).filter((name) => statSync(join(root, name), { throwIfNoEntry: false })?.isDirectory()).sort();
}

function checkDocs(root, manifestPath) {
  const actual = [];
  for (const { entry, path } of walk(root)) {
    if (entry.name.endsWith(".md") && statSync(path, { throwIfNoEntry: false })?.isFile()) {
      actual.push(relative(root, path).split(sep).join("/"));
    }
  }
  assert.deepEqual(actual.sort(), readJson(manifestPath).sort());
}

function checkStagedPackage(root, docsManifest) {
  for (const { entry, path } of walk(root)) {
    assert.ok(!entry.isSymbolicLink(), `staged symbolic link: ${path}`);
    assert.ok(entry.name !== "__pycache__" && !(entry.isFile() && [".py", ".pyc", ".pyo"].includes(extname(entry.name))),
      `staged Python artifact: ${path}`);
  }

  const readme = readText(join(root, "README.md"));
  assert.ok(readme.includes("npm install -g @memorax/memorax-code"));
  assert.ok(readme.includes("```bash\nmemorax-code setup --existing-account\n```"));
  assert.ok(readme.includes("```bash\nmemorax-code setup\n```"));
  assert.ok(!readme.includes("--foreground-scripts"));
  assert.equal(readText(join(root, "LICENSE")), readText("LICENSE"));
  const pkg = readJson(join(root, "package.json"));
  assert.equal(pkg.name, "@memorax/memorax-code");
  assert.equal(pkg.license, "MIT");
  assert.equal(pkg.engines.node, ">=20");
  assert.ok(pkg.files.includes("LICENSE"));
  const commands = [
    "memorax-code", "memorax-cli", "memorax-code-backend", "memorax-code-claude",
    "memorax-code-codex", "memorax-code-opencode", "memorax-code-codebuddy",
    "memorax-code-trae", "memorax-code-cursor", "memorax-code-qoder", "memorax-code-antigravity", "memorax-code-pi",
  ];
  const bins = Object.fromEntries(commands.map((name) => [name, `bin/${name}`]));
  assert.deepEqual(pkg.bin, bins);
  for (const [name, path] of Object.entries(bins)) {
    assert.equal(readText(join(root, path)).trim(), `#!/usr/bin/env node\nimport "./${name}.mjs";`);
    assert.ok(statSync(join(root, `${path}.mjs`)).isFile(), path);
  }

  const lib = join(root, "lib");
  assert.deepEqual(directoryNames(lib), [
    "memorax-code-adapter-common", "memorax-code-antigravity-adapter", "memorax-code-backend", "memorax-code-claude-adapter",
    "memorax-code-claude-marketplace", "memorax-code-codebuddy-adapter", "memorax-code-codex-adapter",
    "memorax-code-cursor-adapter", "memorax-code-dsh-adapter", "memorax-code-opencode-adapter",
    "memorax-code-pi-adapter", "memorax-code-qoder-adapter", "memorax-code-trae-adapter",
  ]);
  checkDocs(join(root, "docs"), docsManifest);
  const defaults = readText(join(lib, "memorax-code-adapter-common/src/memorax-defaults.mjs"));
  assert.ok(defaults.includes('MEMORAX_DEFAULT_BASE_URL = "https://platform.memoraxai.com"'));
  assert.ok(defaults.includes('MEMORAX_ACCOUNT_URL = "https://platform.memoraxai.com/"'));
  assert.ok(defaults.includes('MEMORAX_DEFAULT_MEMORY_OUTPUT_LANGUAGE = "zh"'));

  const codebuddy = readJson(join(lib, "memorax-code-codebuddy-adapter/.codebuddy-plugin/plugin.json"));
  assert.deepEqual(codebuddy.skills, ["./skills/memorax-code"]);
  for (const client of ["codex", "claude"]) {
    const adapter = join(lib, `memorax-code-${client}-adapter`);
    const manifestPath = `.${client}-plugin/plugin.json`;
    const shell = readJson(join(adapter, "hooks/runtime-shell.json"));
    assert.ok(Object.hasOwn(shell, "shellVersion"));
    assert.equal(readJson(join(adapter, manifestPath)).version, shell.shellVersion);
    if (client === "claude") {
      const marketplace = join(lib, "memorax-code-claude-marketplace/plugins/memorax-code-claude-adapter");
      assert.equal(readJson(join(marketplace, manifestPath)).version, shell.shellVersion);
    }
  }
  const hooks = readText(join(lib, "memorax-code-claude-adapter/hooks/hooks.json"));
  for (const name of ["runtime-hook.mjs", "memory-turn", "memory-cli-session", "ensure-backend"]) {
    assert.ok(hooks.includes(name), name);
  }
  const skill = "skills/memorax-code/SKILL.md";
  const canonical = readFileSync(join(lib, "memorax-code-codex-adapter", skill));
  for (const client of ["dsh", "trae", "cursor", "qoder", "antigravity", "pi"]) {
    assert.ok(readFileSync(join(lib, `memorax-code-${client}-adapter`, skill)).equals(canonical), `${client} SKILL.md differs`);
  }
}

function checkSetup(home, codexHome, version) {
  assert.ok(!existsSync(join(codexHome, ".memorax-code/plugins/memorax-code-codex-adapter")));
  assert.ok(!existsSync(join(codexHome, "plugins/memorax-code-codex-adapter")));
  assert.ok(!existsSync(join(home, ".agents/plugins/marketplace.json")));
  const configPath = join(home, ".memorax-code/config.toml");
  const config = readText(configPath);
  const headers = config.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("[") && line.endsWith("]"));
  assert.deepEqual(new Set(headers.map((header) => header.slice(1, -1))), new Set([
    "clients", "jev", "memorax", "memory.add", "memory.repo_update", "memory.skill_reminder", "memory.writeback",
    "trace.claude", "trace.codex", "trace.codebuddy", "trace.workbuddy", "trace.dsh", "trace.opencode",
    "trace.trae", "trace.cursor", "trace.qoder", "trace.antigravity", "trace.pi",
  ]));
  assert.ok(config.includes('user_id = "package-check-user"'));
  assert.ok(config.includes('api_key = "package-check-key"'));
  assert.ok(config.includes('output_language = "'));
  assert.ok(config.includes("dsh = false"));
  // First setup records only the clients it finds; other choices stay undecided.
  const clients = config.split("[clients]\n")[1].split("\n[")[0];
  const keys = clients.split("\n").filter((line) => line.includes(" = ")).map((line) => line.split(" = ", 1)[0]);
  assert.deepEqual(new Set(keys), new Set(["dsh"]));
  assert.equal(statSync(configPath).mode & 0o777, 0o600);

  const runtime = join(home, ".memorax-code/runtime");
  const completion = readJson(join(runtime, "setup/setup-completion.json"));
  assert.equal(completion.version, 1);
  assert.equal(completion.state, "complete");
  assert.equal(completion.completedByVersion, version);
  const currentPath = join(runtime, "client-hooks/current.json");
  const current = readJson(currentPath);
  assert.equal(current.version, 1);
  assert.equal(current.runtimeAbi, 1);
  const generation = join(runtime, "client-hooks/generations", current.generationId);
  const manifest = readJson(join(generation, "generation.json"));
  assert.equal(manifest.generationId, current.generationId);
  assert.ok(Object.hasOwn(current, "contentDigest"));
  assert.equal(manifest.contentDigest, current.contentDigest);
  assert.ok(existsSync(join(generation, "lib/memorax-code-codex-adapter/runtime-hooks/memory-writeback.mjs")));
  assert.ok(existsSync(join(generation, "lib/memorax-code-claude-adapter/runtime-hooks/memory-turn.mjs")));
  assert.equal(statSync(currentPath).mode & 0o777, 0o600);
  assert.ok(existsSync(join(runtime, "backend/backend.pid.json")));
  assert.ok(!existsSync(join(runtime, "install/package-transition.json")));
}

function assertExited(pid, message) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, message);
}

function checkRunningUpdate(statePath, oldPidText) {
  const { pid } = readJson(statePath);
  const oldPid = Number(oldPidText);
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.notEqual(pid, oldPid);
  assertExited(oldPid, `pre-update Backend PID ${oldPid} is still alive`);
}

function checkStoppedReinstall(pid) {
  assertExited(Number(pid), `stopped Backend PID ${pid} is still alive after package reinstall`);
}

async function printFreePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const closed = once(server, "close");
  server.close();
  await closed;
  console.log(port);
}

function checkClaude(home, claudeHome, serviceHome, portText) {
  const start = readJson(join(home, "claude-start.json"));
  assert.equal(start.ok, true);
  assert.ok(!Object.hasOwn(start, "codexAdapter"));
  const status = readJson(join(home, "claude-status.json"));
  for (const report of [start.claudeAdapter, status]) {
    assert.equal(report.installed, true);
    assert.equal(report.enabled, true);
    assert.equal(report.integration, "hooks");
  }
  assert.ok(!JSON.stringify(status).includes("memorax-code-package-check-key"), "Claude status exposed the fixture API key");
  assert.equal(status.claudeSkills.ok, true);
  assert.equal(status.claudeSkills.status, "plugin-managed");
  assert.equal(status.claudeSkills.counts.total, 1);
  assert.equal(status.claudeSkills.counts.linked, 0);
  const settings = readJson(join(claudeHome, "settings.json"));
  assert.ok(isDeepStrictEqual(settings.env, {
    ANTHROPIC_BASE_URL: "https://api.anthropic.com",
    ANTHROPIC_API_KEY: "memorax-code-package-check-key",
  }), "Claude provider environment changed");

  const adapter = join(serviceHome, "adapters/claude-code");
  const plugins = join(adapter, "plugins");
  const states = readdirSync(plugins).filter((name) => name.endsWith(".json"));
  assert.equal(states.length, 1);
  const plugin = readJson(join(plugins, states[0]));
  assert.equal(plugin.plugin, "memorax-code-claude-adapter@memorax-code-local");
  assert.equal(plugin.marketplace, "memorax-code-local");
  assert.ok(existsSync(plugin.marketplacePath));
  assert.equal(basename(plugin.marketplacePath), "memorax-code-claude-marketplace");
  assert.ok(existsSync(plugin.installPath));
  for (const file of ["hooks/hooks.json", "skills/memorax-code/SKILL.md", "hooks/runtime-hook.mjs",
    "hooks/runtime-shell.json", "runtime-hooks/memory-turn.mjs", "hooks/repo-memory-job.mjs"]) {
    assert.ok(existsSync(join(plugin.installPath, file)), file);
  }
  const state = readJson(join(adapter, "state.json"));
  assert.equal(state.version, 1);
  assert.equal(state.runtime, "claude-code");
  assert.equal(state.integration, "hooks");
  assert.equal(state.enabled, true);
  const port = Number(portText);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  assert.equal(state.backendUrl, `http://127.0.0.1:${port}`);
  assert.equal(state.claudeSkillDelivery, "plugin");
  assert.equal(state.claudePluginSkillsRoot, join(plugin.installPath, "skills"));
}

function checkCodexInstall(home, codexHome) {
  const report = readJson(join(home, "codex-plugin-install.json"));
  assert.equal(report.ok, true);
  assert.equal(report.codexHome, codexHome);
  const plugin = join(codexHome, ".memorax-code/plugins/memorax-code-codex-adapter");
  const manifest = readJson(join(plugin, ".codex-plugin/plugin.json"));
  const shell = readJson(join(plugin, "hooks/runtime-shell.json"));
  assert.equal(manifest.name, "memorax-code-codex-adapter");
  assert.ok(Object.hasOwn(shell, "shellVersion"));
  assert.equal(manifest.version, shell.shellVersion);
  assert.deepEqual(directoryNames(join(plugin, "skills")), ["memorax-code"]);
  assert.ok(existsSync(join(plugin, "skills/memorax-code/SKILL.md")));
  assert.ok(!existsSync(join(codexHome, "plugins/memorax-code-codex-adapter")));
  const marketplace = readJson(join(home, ".agents/plugins/marketplace.json"));
  assert.equal(marketplace.name, "personal");
  assert.equal(marketplace.plugins[0].source.path,
    "./.codex-memorax-code-package-check/.memorax-code/plugins/memorax-code-codex-adapter");
  assert.equal(marketplace.plugins[0].source.source, "local");
}

const codexProviderConfig = [
  'model_provider = "package-smoke"',
  'model = "package-smoke-model"',
  "",
  "[model_providers.package-smoke]",
  'name = "Package smoke"',
  'base_url = "https://provider.example/v1"',
  'wire_api = "responses"',
  "",
].join("\n");

function writeCodexConfigs(codexHome, serviceHome) {
  for (const [home, contents] of [
    [codexHome, codexProviderConfig],
    [serviceHome, ["[clients]", "codex = true", "claude = false", "dsh = false", "opencode = false", ""].join("\n")],
  ]) {
    mkdirSync(home, { recursive: true });
    const path = join(home, "config.toml");
    writeFileSync(path, contents, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
}

function checkCodexConfig(codexHome) {
  assert.ok(readText(join(codexHome, "config.toml")) === codexProviderConfig, "Codex provider configuration changed");
}

function checkCodexActive(home, codexHome, serviceHome) {
  for (const attempt of ["first", "second"]) {
    const report = readJson(join(home, `codex-${attempt}-start.json`));
    assert.equal(report.ok, true);
    assert.equal(report.backend.ok, true);
    assert.equal(report.codexAdapter.ok, true);
    assert.equal(report.codexAdapter.enabled, true);
    assert.equal(report.backend.state.logPath, join(serviceHome, "runtime/backend/backend.log"));
  }
  assert.ok(existsSync(join(serviceHome, "runtime/backend/backend.pid.json")));
  checkCodexConfig(codexHome);
  const state = readJson(join(serviceHome, "adapters/codex/state.json"));
  assert.equal(state.version, 1);
  assert.equal(state.runtime, "codex");
  assert.equal(state.integration, "hooks");
  assert.equal(state.enabled, true);
  assert.ok(state.backendUrl.startsWith("http://127.0.0.1:"));
}

const commands = {
  "staged-package": checkStagedPackage,
  "installed-docs": checkDocs,
  setup: checkSetup,
  "running-update": checkRunningUpdate,
  "stopped-reinstall": checkStoppedReinstall,
  "free-port": printFreePort,
  claude: checkClaude,
  "codex-install": checkCodexInstall,
  "write-codex-configs": writeCodexConfigs,
  "codex-active": checkCodexActive,
  "codex-unchanged": checkCodexConfig,
};
const [command, ...args] = process.argv.slice(2);
assert.ok(Object.hasOwn(commands, command), `unknown package check: ${command}`);
await commands[command](...args);
