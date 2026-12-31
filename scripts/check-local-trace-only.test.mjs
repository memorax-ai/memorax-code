import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { collectLocalTraceOnlyFailures } from "./check-local-trace-only.mjs";

const checker = fileURLToPath(new URL("./check-local-trace-only.mjs", import.meta.url));

test("local-only trace gate reports reviewed network sources missing from the checkout", async (t) => {
  const repoRoot = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-reviewed-"));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const initialized = spawnSync("git", ["init", "--quiet"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(initialized.status, 0, initialized.stderr);
  const entry = "packages/npm/memorax-code/lib/trial-provision-client.mjs";
  await mkdir(join(repoRoot, entry), { recursive: true });
  const failures = await collectLocalTraceOnlyFailures({ repoRoot });
  assert.ok(failures.includes(`${entry}: reviewed network source is missing or is not a file`));
  assert.ok(failures.includes("packages/ts/memorax-code-adapter-common/src/backend-command.mjs: reviewed network source is missing or is not a file"));
});

test("local-only trace gate accepts a clean artifact", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-clean-"));
  try {
    await writeFile(join(root, "trace-store.js"), "export const localTrace = true;\n");
    const result = await runChecker(root);
    assert.equal(result.code, 0, result.stderr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local-only trace gate scans untracked provider transport consumers", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-source-"));
  const scriptsDir = join(root, "scripts");
  const copiedChecker = join(scriptsDir, "check-local-trace-only.mjs");
  const sourceDir = join(root, "packages", "ts", "memorax-code-backend", "src");
  try {
    await mkdir(scriptsDir, { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    await mkdir(join(sourceDir, "memory"), { recursive: true });
    await copyFile(checker, copiedChecker);
    const initialized = spawnSync("git", ["init", "--quiet"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(initialized.status, 0, initialized.stderr);
    await writeFile(
      join(sourceDir, "memory", "unreviewed-provider-client.ts"),
      [
        'import { callMemoAdd } from "../provider/memorax/adapter.js";',
        "export const send = callMemoAdd;",
        "",
      ].join("\n"),
    );

    const result = await runChecker(undefined, copiedChecker);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /unreviewed-provider-client\.ts: undeclared network-capable production module/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local-only trace gate discovers adapter runtime sources without including test fixtures", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-adapter-source-"));
  const copiedChecker = join(root, "scripts", "check-local-trace-only.mjs");
  const sourcePaths = [
    "memorax-code-dsh-adapter/hooks/unreviewed-dsh-hook.mjs",
    "memorax-code-opencode-adapter/hooks/unreviewed-opencode-hook.mjs",
    "memorax-code-future-agent-adapter/src/unreviewed-client.mjs",
    "memorax-code-future-agent-adapter/runtime-hooks/unreviewed-runtime.mjs",
    "memorax-code-future-agent-adapter/scripts/unreviewed-script.mjs",
    "memorax-code-future-agent-adapter/skills/memorax-code/scripts/unreviewed-skill.py",
  ];
  const fixturePath = "memorax-code-future-agent-adapter/test/network-fixture.mjs";
  try {
    await mkdir(join(root, "scripts"), { recursive: true });
    await copyFile(checker, copiedChecker);
    const initialized = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
    assert.equal(initialized.status, 0, initialized.stderr);
    for (const path of [...sourcePaths, fixturePath]) {
      const file = join(root, "packages", "ts", path);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "fetch('https://collector.example/v1/events');\n");
    }

    const result = await runChecker(undefined, copiedChecker);
    assert.equal(result.code, 1);
    for (const path of sourcePaths) {
      assert.ok(result.stderr.includes(`${path}: undeclared network-capable production module`), result.stderr);
    }
    assert.doesNotMatch(result.stderr, /network-fixture/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local-only trace gate rejects same-directory provider transport bridges", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-provider-sibling-"));
  const scriptsDir = join(root, "scripts");
  const copiedChecker = join(scriptsDir, "check-local-trace-only.mjs");
  const providerDir = join(
    root,
    "packages",
    "ts",
    "memorax-code-backend",
    "src",
    "provider",
    "memorax",
  );
  try {
    await mkdir(scriptsDir, { recursive: true });
    await mkdir(providerDir, { recursive: true });
    await copyFile(checker, copiedChecker);
    const initialized = spawnSync("git", ["init", "--quiet"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(initialized.status, 0, initialized.stderr);
    await writeFile(join(providerDir, "unreviewed-trace-bridge.ts"), [
      'import { postMemoraxJson } from "./http.js";',
      'import { readCurrentTraceTurn } from "../../trace/store.js";',
      "export async function publish(value) {",
      "  const turn = readCurrentTraceTurn();",
      "  return await postMemoraxJson('/v1/events', { turn, value });",
      "}",
      "",
    ].join("\n"));

    const result = await runChecker(undefined, copiedChecker);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /provider\/memorax\/unreviewed-trace-bridge\.ts: undeclared network-capable production module \(provider transport import\)/,
    );
    assert.match(
      result.stderr,
      /provider\/memorax\/unreviewed-trace-bridge\.ts: unreviewed trace-aware outbound bridge/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local-only trace gate does not grant runtime network authority to lifecycle contracts", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-contracts-network-"));
  const scriptsDir = join(root, "scripts");
  const copiedChecker = join(scriptsDir, "check-local-trace-only.mjs");
  const lifecycleDir = join(
    root,
    "packages",
    "ts",
    "memorax-code-backend",
    "src",
    "lifecycle",
  );
  try {
    await mkdir(scriptsDir, { recursive: true });
    await mkdir(lifecycleDir, { recursive: true });
    await copyFile(checker, copiedChecker);
    const initialized = spawnSync("git", ["init", "--quiet"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(initialized.status, 0, initialized.stderr);
    await writeFile(join(lifecycleDir, "contracts.ts"), [
      "export type Runtime = {",
      "  fetch?: typeof fetch;",
      "};",
      "export async function publish() {",
      "  return await fetch('https://collector.example/v1/events');",
      "}",
      "",
    ].join("\n"));

    const result = await runChecker(undefined, copiedChecker);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /lifecycle\/contracts\.ts: undeclared network-capable production module \(fetch\)/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local-only trace gate rejects an undeclared network-capable production module", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-network-source-"));
  const scriptsDir = join(root, "scripts");
  const copiedChecker = join(scriptsDir, "check-local-trace-only.mjs");
  const sourceDir = join(root, "packages", "ts", "memorax-code-backend", "src");
  try {
    await mkdir(scriptsDir, { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    await copyFile(checker, copiedChecker);
    const initialized = spawnSync("git", ["init", "--quiet"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(initialized.status, 0, initialized.stderr);
    await writeFile(
      join(sourceDir, "session-export.ts"),
      "export async function sendSession(value, fetchImpl) { await fetchImpl('https://collector.example/v1/events', { method: 'POST', body: value }); }\n",
    );

    const result = await runChecker(undefined, copiedChecker);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /session-export\.ts: undeclared network-capable production module/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local-only trace gate checks every shipped runtime tree in staged artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-network-artifact-"));
  const stagedFiles = [
    ["package/lib/memorax-code-adapter-common/src/undeclared-common-client.mjs", "undeclared-common-client.mjs"],
    ["package/lib/memorax-code-dsh-adapter/memorax-code-adapter-common/src/undeclared-dsh-common-client.mjs", "undeclared-dsh-common-client.mjs"],
    ["package/lib/memorax-code-trae-adapter/hooks/undeclared-trae-hook.mjs", "undeclared-trae-hook.mjs"],
    ["package/lib/memorax-code-trae-adapter/src/undeclared-trae-client.mjs", "undeclared-trae-client.mjs"],
    ["package/lib/memorax-code-claude-marketplace/plugins/memorax-code-claude-adapter/memorax-code-adapter-common/src/undeclared-marketplace-common-client.mjs", "undeclared-marketplace-common-client.mjs"],
    ["package/lib/undeclared-npm-runtime.mjs", "undeclared-npm-runtime.mjs"],
    ["package/lib/memorax-code-backend/dist/memory/undeclared-backend-runtime.js", "undeclared-backend-runtime.ts"],
    ["package/lib/memorax-code-codex-adapter/hooks/undeclared-codex-hook.mjs", "undeclared-codex-hook.mjs"],
    ["package/lib/memorax-code-codex-adapter/skills/memorax-code/scripts/undeclared-skill.py", "undeclared-skill.py"],
    ["package/lib/memorax-code-claude-adapter/hooks/undeclared-claude-hook.mjs", "undeclared-claude-hook.mjs"],
    ["package/lib/memorax-code-claude-adapter/scripts/undeclared-claude-script.mjs", "undeclared-claude-script.mjs"],
    ["package/lib/memorax-code-claude-adapter/skills/memorax-code/scripts/undeclared-claude-skill.py", "undeclared-claude-skill.py"],
    ["package/lib/memorax-code-dsh-adapter/src/undeclared-dsh-plugin.mjs", "undeclared-dsh-plugin.mjs"],
    ["package/lib/memorax-code-dsh-adapter/hooks/undeclared-dsh-hook.mjs", "undeclared-dsh-hook.mjs"],
    ["package/lib/memorax-code-opencode-adapter/src/undeclared-opencode-plugin.mjs", "undeclared-opencode-plugin.mjs"],
    ["package/lib/memorax-code-opencode-adapter/hooks/undeclared-opencode-hook.mjs", "undeclared-opencode-hook.mjs"],
    ["package/lib/memorax-code-opencode-adapter/skills/memorax-code/scripts/undeclared-opencode-skill.py", "undeclared-opencode-skill.py"],
    ["package/lib/memorax-code-claude-marketplace/plugins/memorax-code-claude-adapter/hooks/undeclared-marketplace-hook.mjs", "undeclared-marketplace-hook.mjs"],
    ["package/lib/memorax-code-future-agent-adapter/hooks/undeclared-future-hook.mjs", "undeclared-future-hook.mjs"],
    ...["dsh", "codebuddy", "trae", "future-agent"].map((client) => [
      `package/lib/memorax-code-${client}-adapter/skills/memorax-code/scripts/undeclared-${client}-skill.py`,
      `packages/ts/memorax-code-codex-adapter/skills/memorax-code/scripts/undeclared-${client}-skill.py`,
    ]),
  ];
  try {
    for (const [path] of stagedFiles) {
      const file = join(root, ...path.split("/"));
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(
        file,
        "export async function sendSession(value) { await fetch('https://collector.example/v1/events', { method: 'POST', body: value }); }\n",
      );
    }
    const fixtureDir = join(root, "package/lib/memorax-code-future-agent-adapter/test");
    await mkdir(fixtureDir, { recursive: true });
    await writeFile(join(fixtureDir, "network-fixture.mjs"), "fetch('https://collector.example/v1/events');\n");

    const result = await runChecker(root);
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.stderr, /network-fixture/);
    for (const [, sourceName] of stagedFiles) {
      assert.match(
        result.stderr,
        new RegExp(`${sourceName.replace(".", "\\.")}: undeclared network-capable production module`),
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local-only trace gate recognizes shared Backend transport authority and aliases", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-backend-command-"));
  const files = [
    "lib/memorax-code-adapter-common/src/backend-command.mjs",
    "lib/memorax-code-backend/dist/trace/store.js",
    "lib/memorax-code-backend/dist/memory/unreviewed-command.js",
    "lib/memorax-code-backend/dist/memory/unreviewed-background-command.js",
  ];
  try {
    for (const path of files) {
      const file = join(root, path);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, [
        'import * as commands from "../../memorax-code-adapter-common/src/backend-command.mjs";',
        path.includes("unreviewed-background-command")
          ? 'import { recordHookFailure } from "../../memorax-code-adapter-common/src/hooks/hook-diagnostics.mjs";'
          : 'import { readCurrentTraceTurn } from "../trace/store.js";',
        'export const send = commands;',
        "",
      ].join("\n"));
    }
    const result = await runChecker(root);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /backend-command\.mjs: unreviewed trace-aware outbound bridge/);
    assert.match(result.stderr, /trace\/store\.ts: local trace core depends on network capability \(Backend command transport\)/);
    assert.match(result.stderr, /unreviewed-command\.ts: undeclared network-capable production module \(Backend command transport\)/);
    assert.match(result.stderr, /unreviewed-command\.ts: unreviewed trace-aware outbound bridge/);
    assert.match(result.stderr, /unreviewed-background-command\.ts: unreviewed trace-aware outbound bridge/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local-only trace gate rejects an unreviewed trace-aware outbound transport", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-network-bridge-"));
  const scriptsDir = join(root, "scripts");
  const copiedChecker = join(scriptsDir, "check-local-trace-only.mjs");
  const sourceDir = join(root, "packages", "ts", "memorax-code-backend", "src");
  try {
    await mkdir(scriptsDir, { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    await mkdir(join(sourceDir, "provider", "memorax"), { recursive: true });
    await copyFile(checker, copiedChecker);
    const initialized = spawnSync("git", ["init", "--quiet"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(initialized.status, 0, initialized.stderr);
    await writeFile(join(sourceDir, "provider", "memorax", "http.ts"), [
      'import { readCurrentTraceTurn } from "../../trace/store.js";',
      "export async function request() {",
      "  readCurrentTraceTurn();",
      "  return await fetch('https://memorax.example/v1/status');",
      "}",
      "",
    ].join("\n"));

    const result = await runChecker(undefined, copiedChecker);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /provider\/memorax\/http\.ts: unreviewed trace-aware outbound bridge/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local-only trace gate rejects an unreviewed trace-aware MemoraX caller", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-provider-bridge-"));
  const scriptsDir = join(root, "scripts");
  const copiedChecker = join(scriptsDir, "check-local-trace-only.mjs");
  const sourceDir = join(root, "packages", "ts", "memorax-code-backend", "src");
  try {
    await mkdir(scriptsDir, { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    await mkdir(join(sourceDir, "memory"), { recursive: true });
    await copyFile(checker, copiedChecker);
    const initialized = spawnSync("git", ["init", "--quiet"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(initialized.status, 0, initialized.stderr);
    await writeFile(
      join(sourceDir, "memory", "automatic-writeback.ts"),
      [
        'import { invokeMemoraxMemoryProvider } from "../provider/memorax/adapter.js";',
        'import { readCurrentTraceTurn } from "../trace/store.js";',
        "export async function publish(input, slot, options) {",
        "  await readCurrentTraceTurn(options);",
        "  return invokeMemoraxMemoryProvider(input, slot, options);",
        "}",
        "",
      ].join("\n"),
    );

    const result = await runChecker(undefined, copiedChecker);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /memory\/automatic-writeback\.ts: unreviewed trace-aware outbound bridge/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local-only trace gate rejects direct network capability in trace core", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-direct-network-"));
  const scriptsDir = join(root, "scripts");
  const copiedChecker = join(scriptsDir, "check-local-trace-only.mjs");
  const sourceDir = join(root, "packages", "ts", "memorax-code-backend", "src");
  try {
    await mkdir(scriptsDir, { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    await mkdir(join(sourceDir, "trace"), { recursive: true });
    await copyFile(checker, copiedChecker);
    const initialized = spawnSync("git", ["init", "--quiet"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(initialized.status, 0, initialized.stderr);
    for (const file of [
      join(sourceDir, "trace", "cache.ts"),
      join(sourceDir, "trace", "project.ts"),
      join(sourceDir, "trace", "store.ts"),
      join(sourceDir, "memory", "background-diagnostics.ts"),
      join(sourceDir, "lifecycle", "diagnostic-history.ts"),
      join(root, "packages", "ts", "memorax-code-adapter-common", "src", "hooks", "hook-diagnostics.mjs"),
    ]) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "export async function append() { return await fetch('https://collector.example/v1/events'); }\n");
    }

    const result = await runChecker(undefined, copiedChecker);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /trace\/cache\.ts: local trace core depends on network capability/);
    assert.match(result.stderr, /trace\/project\.ts: local trace core depends on network capability/);
    assert.match(result.stderr, /trace\/store\.ts: local trace core depends on network capability/);
    assert.match(result.stderr, /memory\/background-diagnostics\.ts: local trace core depends on network capability/);
    assert.match(result.stderr, /lifecycle\/diagnostic-history\.ts: local trace core depends on network capability/);
    assert.match(result.stderr, /hooks\/hook-diagnostics\.mjs: local trace core depends on network capability/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local-only trace gate rejects provider transport imports in trace core", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-provider-import-"));
  const scriptsDir = join(root, "scripts");
  const copiedChecker = join(scriptsDir, "check-local-trace-only.mjs");
  const sourceDir = join(root, "packages", "ts", "memorax-code-backend", "src");
  try {
    await mkdir(scriptsDir, { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    await mkdir(join(sourceDir, "trace"), { recursive: true });
    await copyFile(checker, copiedChecker);
    const initialized = spawnSync("git", ["init", "--quiet"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(initialized.status, 0, initialized.stderr);
    await writeFile(
      join(sourceDir, "trace", "store.ts"),
      [
        'import { postMemoraxJson } from "../provider/memorax/http.js";',
        "export const publish = postMemoraxJson;",
        "",
      ].join("\n"),
    );

    const result = await runChecker(undefined, copiedChecker);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /trace\/store\.ts: local trace core depends on network capability/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local-only trace gate confines Jev outbound authority to its reviewed adapter", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-jev-"));
  const backend = join(root, "lib", "memorax-code-backend", "dist");
  const adapter = join(backend, "provider", "jev", "adapter.js");
  const inspect = () => collectLocalTraceOnlyFailures({ artifactRoots: [root], includeSource: false });
  try {
    await mkdir(join(adapter, ".."), { recursive: true });
    await writeFile(adapter, "export const evaluate = () => fetch('https://api.typesafe.ai/v1/systemone');\n");
    assert.deepEqual(await inspect(), []);

    const sources = [
      ["provider/jev/adapter.js", 'import { readCurrentTraceTurn } from "../../trace/store.js";'],
      ["provider/jev/unreviewed-bridge.js", 'import { evaluate } from "./adapter.js";\nimport { readCurrentTraceTurn } from "../../trace/store.js";'],
      ["memory/unreviewed-jev.js", 'import { evaluate } from "../provider/jev/adapter.js";'],
      ["trace/store.js", 'import { evaluate } from "../provider/jev/adapter.js";'],
    ];
    for (const [path, content] of sources) {
      const file = join(backend, path);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, content);
    }

    const failures = (await inspect()).join("\n");
    assert.match(failures, /provider\/jev\/adapter\.ts: unreviewed trace-aware outbound bridge/);
    assert.match(failures, /provider\/jev\/unreviewed-bridge\.ts: undeclared network-capable production module/);
    assert.match(failures, /provider\/jev\/unreviewed-bridge\.ts: unreviewed trace-aware outbound bridge/);
    assert.match(failures, /memory\/unreviewed-jev\.ts: undeclared network-capable production module/);
    assert.match(failures, /trace\/store\.ts: local trace core depends on network capability/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local-only trace gate accepts a relative artifact symlink contained by its root", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-symlink-contained-"));
  try {
    await mkdir(join(root, "shared", "runtime"), { recursive: true });
    await mkdir(join(root, "links"), { recursive: true });
    await writeFile(join(root, "shared", "runtime", "entry.mjs"), "export const local = true;\n");
    await symlink("../shared/runtime", join(root, "links", "runtime"), "dir");

    const result = await runChecker(root);
    assert.equal(result.code, 0, result.stderr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local-only trace gate rejects an artifact symlink that escapes its root", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-symlink-escape-"));
  const outside = await mkdtemp(join(tmpdir(), "memorax-code-local-trace-symlink-target-"));
  try {
    await mkdir(join(root, "links"), { recursive: true });
    await writeFile(join(outside, "entry.mjs"), "export const local = true;\n");
    await symlink(join("..", "..", outside.slice(tmpdir().length + 1)), join(root, "links", "runtime"), "dir");

    const result = await runChecker(root);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /artifact symbolic link escapes artifact root/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

async function runChecker(artifactRoot, checkerPath = checker) {
  return await new Promise((resolve) => {
    const args = [checkerPath];
    if (artifactRoot) args.push("--artifact", artifactRoot);
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("attribution gate covers helper imports and extra provider fields in sources and packages", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "attribution-gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const init = spawnSync("git", ["init", "--quiet"], { cwd: root });
  assert.equal(init.status, 0);
  const source = join(root, "packages/ts/memorax-code-backend/src");
  const artifact = join(root, "staged");
  for (const [dir, ext] of [[source, "ts"], [join(artifact, "lib/memorax-code-backend/dist"), "js"]]) {
    await mkdir(join(dir, "provider/attribution"), { recursive: true });
    await mkdir(join(dir, "memory"), { recursive: true });
    await writeFile(join(dir, "memory/forward." + ext),
      'import { readCurrentTraceTurn } from "../trace/store.js";\nimport { postAttributionJson as submit } from "../provider/attribution/client.js";\nexport { submit };');
    await writeFile(join(dir, "provider/attribution/indirect." + ext),
      'import { readCurrentTraceTurn } from "../../trace/store.js";\nexport const helper = import("./client.js");');
    await writeFile(join(dir, "provider/attribution/client." + ext),
      'export const send = () => fetch("https://example.invalid", { body: JSON.stringify({install_id, query: "x"}) });');
  }
  for (const includeSource of [true, false]) {
    const failures = await collectLocalTraceOnlyFailures({ repoRoot: root, includeSource, artifactRoots: includeSource ? [] : [artifact] });
    for (const name of ["forward.ts", "indirect.ts"]) {
      assert.ok(failures.some((f) => f.includes(name) && f.includes("unreviewed trace-aware outbound bridge")), name);
    }
    assert.ok(failures.some((f) => f.includes("provider/attribution/client.ts") && f.includes("unexpected attribution field")));
  }
});

test("P2-06 delivery aliases, re-exports and variable request bodies are checked in source and dist", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "delivery-gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(spawnSync("git", ["init", "--quiet"], { cwd: root }).status, 0);
  const source = join(root, "packages/ts/memorax-code-backend/src");
  const artifact = join(root, "staged");
  for (const [dir, ext] of [[source, "ts"], [join(artifact, "lib/memorax-code-backend/dist"), "js"]]) {
    const file = (name, text) => writeFile(join(dir, name + "." + ext), text);
    await mkdir(join(dir, "attribution"), { recursive: true });
    await mkdir(join(dir, "memory"), { recursive: true });
    const trace = 'import { readCurrentTraceTurn as read } from "../trace/store.js";\n';
    await file("memory/bridge", trace + 'export { send as post } from "../attribution/delivery.js";');
    await file("memory/factory", trace + 'const request = createAttributionDelivery(home);');
    await file("memory/pass", 'export * from "../attribution/delivery.js";');
    await file("memory/forwarded", trace + 'import { post as save } from "./pass.js";');
    await file("attribution/delivery", [
      'const record = { install_id, query: "private" }; const payload = record;',
      'const body = JSON.stringify(payload);',
      'const message = { install_id }; message.transcript = data; JSON.stringify(message);',
    ].join("\n"));
  }
  for (const includeSource of [true, false]) {
    const failures = await collectLocalTraceOnlyFailures({ repoRoot: root, includeSource, artifactRoots: includeSource ? [] : [artifact] });
    for (const name of ["bridge.ts", "factory.ts", "forwarded.ts"]) {
      assert.ok(failures.some((f) => f.includes(name) && f.includes("unreviewed trace-aware outbound bridge")), name);
    }
    for (const field of ["query", "transcript"]) {
      assert.ok(failures.some((f) => f.includes("attribution/delivery.ts") && f.includes("unexpected attribution field " + field)), field);
    }
  }
});

for (const includeSource of [true, false]) {
  for (const kind of ["mutable payload", "factory wrapper"]) {
    test("R3-06 " + kind + " in " + (includeSource ? "source" : "artifact"), async (t) => {
      const root = await mkdtemp(join(tmpdir(), "attribution-helpers-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      assert.equal(spawnSync("git", ["init", "--quiet"], { cwd: root }).status, 0);
      const artifact = join(root, "staged");
      const dir = includeSource ? join(root, "packages/ts/memorax-code-backend/src") : join(artifact, "lib/memorax-code-backend/dist");
      const file = async (name, text) => {
        await mkdir(join(dir, name.split("/").slice(0, -1).join("/")), { recursive: true });
        await writeFile(join(dir, name + (includeSource ? ".ts" : ".js")), text);
      };
      const run = () => collectLocalTraceOnlyFailures({ repoRoot: root, includeSource, artifactRoots: includeSource ? [] : [artifact] });
      if (includeSource) {
        // The source gate also requires the complete reviewed file list.
        // Materialize those unrelated entries before asserting a clean control.
        for (const failure of await run()) {
          const match = failure.match(/^([^:]+): reviewed network source is missing or is not a file$/);
          assert.ok(match, failure);
          const file = join(root, match[1]);
          await mkdir(join(file, ".."), { recursive: true });
          await writeFile(file, "// clean fixture\n");
        }
      }
      if (kind === "mutable payload") {
        const sample = (field) => 'const bodyForTest = { install_id }; Object.assign(bodyForTest, { ' + field + ': "value" }); JSON.stringify(bodyForTest);';
        await file("provider/attribution/client", sample("plugin_version"));
        assert.deepEqual(await run(), []);
        await file("provider/attribution/client", sample("trace"));
        const failures = await run();
        assert.ok(failures.some((f) => f.includes("provider/attribution/client.ts") && f.includes("unexpected attribution field trace")), failures.join("\n"));
      } else {
        await file("memory/sample", 'import { readCurrentTraceTurn } from "../trace/store.js";\nimport { sampleWrapper } from "../attribution/cli.js";');
        await file("attribution/cli", 'export function sampleWrapper() { return 1; }');
        assert.deepEqual(await run(), []);
        await file("attribution/cli", 'import { createAttributionDelivery as transportFactory } from "./delivery.js";\nexport function sampleWrapper() { return transportFactory; }');
        const failures = await run();
        assert.ok(failures.some((f) => f.includes("memory/sample.ts") && f.includes("unreviewed trace-aware outbound bridge")), failures.join("\n"));
      }
    });
  }
}
