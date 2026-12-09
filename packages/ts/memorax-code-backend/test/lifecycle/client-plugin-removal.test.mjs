import { nativeCliCommand, writeNativeCliFixture } from "../../../../../test/support/native-cli-fixture.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CLIENT_DESCRIPTORS } from "../../../memorax-code-adapter-common/src/clients/client-descriptors.mjs";
import { prepareClientPluginRemovalCleanup } from "../../dist/lifecycle/client-plugin-removal.js";
import { enableTraeAdapter } from "../../../memorax-code-trae-adapter/src/config.mjs";
import { enableCursorAdapter } from "../../../memorax-code-cursor-adapter/src/config.mjs";
import { enableAntigravityAdapter } from "../../../memorax-code-antigravity-adapter/src/config.mjs";
import { enablePiAdapter } from "../../../memorax-code-pi-adapter/src/config.mjs";
import { enableQoderAdapter } from "../../../memorax-code-qoder-adapter/src/config.mjs";

// Give every staged module its own ESM identity. Removing this private package
// after preparation exercises the same cached code path as a global uninstall.
async function stageRemovalPackage(root) {
  const lib = join(root, "package", "lib");
  const packages = fileURLToPath(new URL("../../../", import.meta.url));
  const backend = "memorax-code-backend";
  const copies = [
    [backend, "dist"], [backend, "package.json"], [backend, "node_modules/smol-toml"],
    ["memorax-code-adapter-common", "src"],
    ["memorax-code-codebuddy-adapter", ".codebuddy-plugin/plugin.json"],
  ];
  for (const { id } of CLIENT_DESCRIPTORS) {
    if (id !== "workbuddy") {
      const adapter = `memorax-code-${id}-adapter`;
      copies.push([adapter, "src"], [adapter, "package.json"]);
    }
  }
  await Promise.all(copies.map(([name, path]) =>
    cp(join(packages, name, path), join(lib, name, path), { recursive: true })));
  return {
    lib,
    load: () => import(pathToFileURL(join(lib, backend, "dist/lifecycle/client-plugin-removal.js")).href),
  };
}

test("package-removal cleanup is prepared before shutdown and removes all client integrations", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-client-plugin-removal-"));
  const home = join(root, "home");
  const memoraxCodeHome = join(home, "memorax-code-home");
  const codexHome = join(home, "codex-home");
  const codexConfigPath = join(codexHome, "config.toml");
  const codexStatePath = join(memoraxCodeHome, "adapters", "codex", "state.json");
  const codexConfig = "codex config sentinel\n";
  const codexState = `${JSON.stringify({
    version: 1,
    runtime: "codex",
    integration: "hooks",
    enabled: true,
    codexHome,
  }, null, 2)}\n`;
  const claudeHome = join(home, "claude-home");
  const openCodeConfigDir = join(home, "opencode-config");
  const codexPluginManifest = join(
    codexHome,
    ".memorax-code",
    "plugins",
    "memorax-code-codex-adapter",
    ".codex-plugin",
    "plugin.json",
  );
  const claudeCommand = nativeCliCommand(root, "claude");
  const claudeCalls = join(root, "claude-calls.jsonl");
  const dshHome = join(home, "dsh-home");
  const dshAdapterRoot = join(root, "removed-dsh-adapter");
  const dshProfilePath = join(dshHome, "profiles", "headless", "package.json");
  const dshCommand = join(root, "fake-dsh.mjs");
  const openCodePlugin = join(openCodeConfigDir, "plugins", "memorax-code.js");
  const openCodeSkill = join(openCodeConfigDir, "skills", "memorax-code");
  const openCodeState = join(memoraxCodeHome, "adapters", "opencode", "state.json");
  const buddyPlugin = "memorax-code-codebuddy-adapter@memorax-code-local";
  const traeHome = join(home, "trae-home");
  const cursorHome = join(home, "cursor-home");
  const qoderHome = join(home, "qoder-home");
  const antigravityHome = join(home, "antigravity-home");
  const piHome = join(root, "custom-pi-home");
  const qoderSettings = join(qoderHome, "settings.json");
  const qoderSkill = join(qoderHome, "skills", "memorax-code");
  const cursorHooks = join(cursorHome, "hooks.json");
  const cursorSkill = join(cursorHome, "skills", "memorax-code");
  const traeHooks = join(traeHome, "hooks.json");
  const traeSkill = join(traeHome, "skills", "memorax-code");

  try {
    const staged = await stageRemovalPackage(root);
    const { prepareClientPluginRemovalCleanup: prepare } = await staged.load();
    for (const client of ["codebuddy", "workbuddy"]) {
      const clientHome = join(home, client);
      const record = join(memoraxCodeHome, "adapters", client, "installation.json");
      await mkdir(dirname(record), { recursive: true });
      await mkdir(clientHome, { recursive: true });
      await writeFile(record, JSON.stringify({ version: 1, client, codeBuddyHome: clientHome, codeBuddyCommand: join(root, client) }));
      await writeFile(join(clientHome, "settings.json"), JSON.stringify({ enabledPlugins: { [buddyPlugin]: true, keep: true } }));
    }
    await mkdir(dirname(codexPluginManifest), { recursive: true });
    await mkdir(join(memoraxCodeHome, "adapters", "codex"), { recursive: true });
    await mkdir(join(memoraxCodeHome, "adapters", "claude-code"), { recursive: true });
    await mkdir(join(memoraxCodeHome, "adapters", "dsh"), { recursive: true });
    await mkdir(dirname(openCodeState), { recursive: true });
    await mkdir(dirname(openCodePlugin), { recursive: true });
    await mkdir(openCodeSkill, { recursive: true });
    await mkdir(traeHome, { recursive: true });
    await mkdir(claudeHome, { recursive: true });
    await mkdir(dirname(dshProfilePath), { recursive: true });
    await mkdir(dshAdapterRoot, { recursive: true });
    await writeFile(codexPluginManifest, '{"name":"memorax-code-codex-adapter"}\n');
    await writeFile(codexConfigPath, codexConfig);
    await writeFile(codexStatePath, codexState);
    await writeFile(join(memoraxCodeHome, "adapters", "claude-code", "state.json"), `${JSON.stringify({
      version: 1,
      claudeHome,
    })}\n`);
    await writeFile(join(memoraxCodeHome, "adapters", "dsh", "state.json"), `${JSON.stringify({
      version: 1,
      runtime: "dsh",
      integration: "plugin",
      enabled: true,
      dshHome,
      memoraxCodeHome,
      adapterRoot: dshAdapterRoot,
      runtimeBundleRoot: join(
        memoraxCodeHome,
        "adapters",
        "dsh",
        "runtime",
        "generations",
        "fixture-generation",
      ),
      memoraxCodeCommand: join(root, "memorax-code"),
      dshCommand,
      dshVersion: "0.1.0-rc.6",
      profiles: ["headless"],
      updatedAt: new Date().toISOString(),
    }, null, 2)}\n`);
    await writeFile(dshProfilePath, `${JSON.stringify({
      dependencies: { "@memorax-code/dsh-memorax-code": `file:${dshAdapterRoot}` },
      dsh: { profile: { bundles: ["@memorax-code/dsh-memorax-code"] } },
    }, null, 2)}\n`);
    await writeFile(join(claudeHome, "settings.json"), `${JSON.stringify({
      extraKnownMarketplaces: {
        "memorax-code-local": { source: { source: "directory", path: join(root, "marketplace") } },
      },
      enabledPlugins: {
        "memorax-code-claude-adapter@memorax-code-local": true,
      },
    })}\n`);
    await writeFile(openCodePlugin, "// Managed by MemoraX Code. Do not edit.\n");
    await writeFile(join(openCodeSkill, "SKILL.md"), "# MemoraX Code\n");
    await writeFile(openCodeState, `${JSON.stringify({
      version: 1,
      runtime: "opencode",
      integration: "plugin",
      enabled: true,
      openCodeConfigDir,
      pluginPath: openCodePlugin,
      skillPath: openCodeSkill,
    })}\n`);
    await writeFile(traeHooks, `${JSON.stringify({
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "user-owned-trae-hook" }] }],
      },
    }, null, 2)}\n`);
    await mkdir(cursorHome, { recursive: true });
    await writeFile(cursorHooks, JSON.stringify({ version: 1, hooks: { beforeSubmitPrompt: [{ command: "user-owned-cursor-hook" }] } }));
    const cursorInstall = await enableCursorAdapter({ memoraxCodeHome, cursorHome });
    assert.equal(cursorInstall.ok, true);
    const traeInstall = await enableTraeAdapter({ memoraxCodeHome, traeHome });
    assert.equal(traeInstall.ok, true);
    await writeNativeCliFixture(claudeCommand, "claude", `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(claudeCalls)}, JSON.stringify(process.argv.slice(2)) + "\\n");
`);
    await chmod(claudeCommand, 0o755);
    await writeFile(dshCommand, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const profile = args[args.indexOf("--profile") + 1];
const path = join(process.env.DSH_HOME, "profiles", profile, "package.json");
const manifest = JSON.parse(readFileSync(path, "utf8"));
delete manifest.dependencies["@memorax-code/dsh-memorax-code"];
manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((name) => name !== "@memorax-code/dsh-memorax-code");
writeFileSync(path, JSON.stringify(manifest, null, 2) + "\\n");
`);
    await chmod(dshCommand, 0o755);

    await mkdir(qoderHome, { recursive: true });
    const userQoderSettings = { model: "user-owned-model", hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "user-owned-qoder-hook" }] }] } };
    await writeFile(qoderSettings, JSON.stringify(userQoderSettings));
    assert.equal((await enableQoderAdapter({ memoraxCodeHome, qoderHome })).enabled, true);
    const userBundle = { "user-owned": { enabled: true, Stop: [{ type: "command", command: "user-hook" }] } };
    await mkdir(antigravityHome);
    await writeFile(join(antigravityHome, "hooks.json"), JSON.stringify(userBundle));
    assert.equal((await enableAntigravityAdapter({ memoraxCodeHome, antigravityHome })).enabled, true);
    await mkdir(piHome);
    await writeFile(join(piHome, "settings.json"), "{}");
    assert.equal((await enablePiAdapter({ memoraxCodeHome, piHome })).enabled, true);

    const cleanup = await prepare({
      memoraxCodeHome,
      homeDir: home,
      codexCommand: join(root, process.platform === "win32" ? "missing-codex.exe" : "missing-codex"),
      claudeCommand,
      dshHome,
      dshAdapterRoot,
      dshCommand,
      openCodeConfigDir,
    });
    await rm(dshAdapterRoot, { recursive: true, force: true });
    await rm(staged.lib, { recursive: true });
    await rm(join(memoraxCodeHome, "adapters", "claude-code", "state.json"));
    for (const client of ["codebuddy", "workbuddy"]) {
      await rm(join(memoraxCodeHome, "adapters", client, "installation.json"));
    }
    // Codex leaves this record intact. A later edit must not retarget cleanup.
    const updatedCodexState = codexState.replace(JSON.stringify(codexHome), JSON.stringify(join(home, "later-codex")));
    await writeFile(codexStatePath, updatedCodexState);
    const report = await cleanup();

    assert.equal(report.ok, true, JSON.stringify(report));
    assert.equal(report.codexPlugin?.ok, true);
    assert.equal(report.codexPlugin.codexPlugin.ok, true);
    assert.equal(await readFile(codexConfigPath, "utf8"), codexConfig);
    assert.equal(await readFile(codexStatePath, "utf8"), updatedCodexState);
    assert.equal(report.claudePlugin?.ok, true);
    for (const client of ["codebuddy", "workbuddy"]) {
      assert.equal(report[`${client}Plugin`].removed, true);
      const settings = JSON.parse(await readFile(join(home, client, "settings.json"), "utf8"));
      assert.deepEqual(settings.enabledPlugins, { keep: true });
    }
    assert.equal(report.dshPlugin?.ok, true);
    assert.equal(report.opencodePlugin?.ok, true);
    assert.equal(report.traePlugin?.ok, true);
    assert.equal(report.cursorPlugin?.ok, true);
    assert.equal(report.qoderPlugin?.ok, true);
    assert.equal(report.antigravityPlugin?.ok, true);
    assert.equal(report.piPlugin?.ok, true);
    await assert.rejects(stat(join(piHome, "extensions", "memorax-code")), { code: "ENOENT" });
    await assert.rejects(stat(join(piHome, "skills", "memorax-code")), { code: "ENOENT" });
    await assert.rejects(stat(join(memoraxCodeHome, "adapters", "pi", "state.json")), { code: "ENOENT" });
    assert.equal(await readFile(join(piHome, "settings.json"), "utf8"), "{}");
    await assert.rejects(stat(join(antigravityHome, "plugins", "memorax-code")), /ENOENT/);
    assert.deepEqual(JSON.parse(await readFile(join(antigravityHome, "hooks.json"), "utf8")), userBundle);
    await assert.rejects(stat(qoderSkill), /ENOENT/);
    assert.deepEqual(JSON.parse(await readFile(qoderSettings, "utf8")), userQoderSettings);
    await assert.rejects(stat(codexPluginManifest), /ENOENT/);
    await assert.rejects(stat(openCodePlugin), /ENOENT/);
    await assert.rejects(stat(openCodeSkill), /ENOENT/);
    await assert.rejects(stat(openCodeState), /ENOENT/);
    await assert.rejects(stat(traeSkill), /ENOENT/);
    await assert.rejects(stat(cursorSkill), /ENOENT/);
    await assert.rejects(stat(join(memoraxCodeHome, "adapters", "trae", "state.json")), /ENOENT/);
    await assert.rejects(stat(join(memoraxCodeHome, "adapters", "cursor", "state.json")), /ENOENT/);
    assert.deepEqual(JSON.parse(await readFile(cursorHooks, "utf8")), { version: 1, hooks: { beforeSubmitPrompt: [{ command: "user-owned-cursor-hook" }] } });
    const remainingTraeHooks = JSON.parse(await readFile(traeHooks, "utf8"));
    assert.equal(JSON.stringify(remainingTraeHooks).includes("user-owned-trae-hook"), true);
    assert.equal(JSON.stringify(remainingTraeHooks).includes("--memorax-code-trae-hook-v1"), false);
    const calls = (await readFile(claudeCalls, "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(calls, [
      [
        "plugin",
        "uninstall",
        "memorax-code-claude-adapter@memorax-code-local",
        "--scope",
        "user",
        "--yes",
        "--keep-data",
      ],
      ["plugin", "marketplace", "remove", "memorax-code-local"],
    ]);
    assert.equal(
      Object.hasOwn(JSON.parse(await readFile(dshProfilePath, "utf8")).dependencies, "@memorax-code/dsh-memorax-code"),
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const [id, modulePath, action] of [
  ["codex", "memorax-code-backend/dist/clients/codex/plugin-install.js", "backend-removal-cleanup"],
  ["cursor", "memorax-code-cursor-adapter/src/config.mjs", "cursor-adapter-remove"],
]) {
  test(`a ${id} preload failure only fails that client's deferred package cleanup`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "memorax-code-preload-failure-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const staged = await stageRemovalPackage(root);
    const message = `synthetic ${id} module could not load`;
    await writeFile(join(staged.lib, modulePath), `throw new Error(${JSON.stringify(message)});\n`);
    const { prepareClientPluginRemovalCleanup: prepare } = await staged.load();
    const home = join(root, "home");
    if (id === "cursor") {
      const { cursorAdapterLifecycle } = await import(pathToFileURL(join(staged.lib, "memorax-code-backend/dist/clients/cursor/lifecycle.js")).href);
      const direct = await cursorAdapterLifecycle.remove({ argv: [], serviceOptions: { home: join(root, "state") } });
      assert.equal(direct.action, action);
      assert.equal(direct.reason, "adapter_remove_failed");
      assert.equal(direct.failure.stage, "adapter-load");
    }
    const cleanup = await prepare({
      homeDir: home, memoraxCodeHome: join(root, "state"),
      codexHome: join(home, "codex"), codexCommand: join(home, "missing-codex"),
      claudeHome: join(home, "claude"), claudeCommand: join(home, "missing-claude"),
      dshHome: join(home, "dsh"), dshCommand: join(home, "missing-dsh"),
      openCodeConfigDir: join(home, "opencode"), codeBuddyHome: join(home, "codebuddy"),
      workBuddyHome: join(home, "workbuddy"), traeHome: join(home, "trae"),
      cursorHome: join(home, "cursor"), qoderHome: join(home, "qoder"), antigravityHome: join(home, "antigravity"),
    });
    await rm(staged.lib, { recursive: true });
    const report = await cleanup();
    assert.equal(report.ok, false);
    assert.deepEqual(report[`${id}Plugin`], { ok: false, action, reason: "plugin_remove_failed", message });
    for (const other of CLIENT_DESCRIPTORS.filter((client) => client.id !== id)) {
      assert.equal(report[`${other.id}Plugin`].ok, true, JSON.stringify(report));
    }
  });
}

test("direct participant preparation uses homeDir for both the recorded home and removal state", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-prepare-removal-home-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homeDir = join(root, "chosen-user");
  const cursorHome = join(root, "custom-cursor");
  const memoraxCodeHome = join(homeDir, ".memorax-code");
  const processHome = join(root, "process-user");
  await mkdir(cursorHome, { recursive: true });
  await mkdir(processHome);
  assert.equal((await enableCursorAdapter({ cursorHome, memoraxCodeHome })).ok, true);
  const env = { ...process.env, HOME: processHome, USERPROFILE: processHome };
  delete env.MEMORAX_CODE_HOME;
  const lifecycle = new URL("../../dist/clients/cursor/lifecycle.js", import.meta.url);
  const result = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { cursorAdapterLifecycle } from ${JSON.stringify(lifecycle.href)};
    const remove = await cursorAdapterLifecycle.prepareRemove({ homeDir: process.argv[1] });
    console.log(JSON.stringify(await remove()));
  `, homeDir], { env, encoding: "utf8" });
  assert.equal(JSON.parse(result).removed, true, result);
  await assert.rejects(stat(join(cursorHome, "skills", "memorax-code")), { code: "ENOENT" });
});


test("package removal cleans up Cursor without requiring another client installation", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-cursor-package-removal-"));
  const home = join(root, "user");
  const memoraxCodeHome = join(root, "backend");
  const cursorHome = join(root, "custom-cursor");
  try {
    await mkdir(cursorHome, { recursive: true });
    await writeFile(join(cursorHome, "hooks.json"), JSON.stringify({ version: 1, hooks: { stop: [{ command: "keep-user-hook" }] } }));
    assert.equal((await enableCursorAdapter({ memoraxCodeHome, cursorHome })).ok, true);
    const cleanup = await prepareClientPluginRemovalCleanup({
      memoraxCodeHome, homeDir: home, antigravityHome: join(home, "antigravity"),
      codexHome: join(home, "codex"), claudeHome: join(home, "claude"),
      dshHome: join(home, "dsh"), openCodeConfigDir: join(home, "opencode"),
      codeBuddyHome: join(home, "codebuddy"), workBuddyHome: join(home, "workbuddy"), traeHome: join(home, "trae"),
      codexCommand: join(home, process.platform === "win32" ? "missing-codex.exe" : "missing-codex"), claudeCommand: join(home, "missing-claude"), dshCommand: join(home, "missing-dsh"),
    });
    const report = await cleanup();
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.equal(report.cursorPlugin.ok, true);
    await assert.rejects(stat(join(cursorHome, "skills", "memorax-code")), /ENOENT/);
    await assert.rejects(stat(join(memoraxCodeHome, "adapters", "cursor")), /ENOENT/);
    assert.deepEqual(JSON.parse(await readFile(join(cursorHome, "hooks.json"), "utf8")), { version: 1, hooks: { stop: [{ command: "keep-user-hook" }] } });
  } finally { await rm(root, { recursive: true, force: true }); }
});


test("package removal cleans up Qoder without requiring another client installation", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-qoder-package-removal-"));
  const home = join(root, "user");
  const memoraxCodeHome = join(root, "backend");
  const qoderHome = join(root, "custom-qoder");
  try {
    await mkdir(qoderHome, { recursive: true });
    await writeFile(join(qoderHome, "settings.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "keep-user-hook" }] }] } }));
    assert.equal((await enableQoderAdapter({ memoraxCodeHome, qoderHome })).ok, true);
    const cleanup = await prepareClientPluginRemovalCleanup({
      memoraxCodeHome, homeDir: home, antigravityHome: join(home, "antigravity"),
      codexHome: join(home, "codex"), claudeHome: join(home, "claude"),
      dshHome: join(home, "dsh"), openCodeConfigDir: join(home, "opencode"),
      codeBuddyHome: join(home, "codebuddy"), workBuddyHome: join(home, "workbuddy"), traeHome: join(home, "trae"), cursorHome: join(home, "cursor"),
      codexCommand: join(home, process.platform === "win32" ? "missing-codex.exe" : "missing-codex"), claudeCommand: join(home, "missing-claude"), dshCommand: join(home, "missing-dsh"),
    });
    const report = await cleanup();
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.equal(report.qoderPlugin.ok, true);
    await assert.rejects(stat(join(qoderHome, "skills", "memorax-code")), /ENOENT/);
    await assert.rejects(stat(join(memoraxCodeHome, "adapters", "qoder")), /ENOENT/);
    assert.deepEqual(JSON.parse(await readFile(join(qoderHome, "settings.json"), "utf8")), { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "keep-user-hook" }] }] } });
  } finally { await rm(root, { recursive: true, force: true }); }
});
