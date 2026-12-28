import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import openclaw from "../../plugins/openclaw/memorax-work/index.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = path => readFile(path, "utf8");
const marketplaceHosts = ["cursor", "grok-build", "hermes", "openclaw", ""];

test("marketplace onboarding ships both languages and Copilot paths resolve to the manifest", async () => {
  for (const plugin of marketplaceHosts) {
    const folder = join(root, "plugins", plugin, "memorax-work");
    const en = await read(join(folder, "README.md"));
    const zh = await read(join(folder, "README.zh.md"));
    assert.match(en, /\[简体中文\]\(\.\/README.zh.md\)/);
    assert.match(zh, /\[English\]\(\.\/README.md\)/);
    assert.match(en, /^## Install/m);
    assert.match(en, /^## Verify/m);
    for (const doc of [en, zh]) {
      assert.match(doc, /memorax-code setup/);
      assert.match(doc, /memorax-cli status/);
      if (!plugin) {
        const paths = Array.from(doc.matchAll(/copilot plugin install (\.\/[^\x60]+)/g), m => m[1]);
        assert.deepEqual(paths, ["./plugins/memorax-work", "./memorax-work"]);
        for (const [index, path] of paths.entries()) {
          const manifest = resolve(root, index ? "plugins" : ".", path, "plugin.json");
          assert.equal(JSON.parse(await read(manifest)).name, "memorax-work");
        }
      }
    }
  }
  const pkg = JSON.parse(await read(join(root, "plugins/openclaw/memorax-work/package.json")));
  assert.ok(pkg.files.includes("README.zh.md"));
});

test("marketplace instructions reuse the shared CLI without pinning an old global release", async () => {
  const files = ["skills/memorax-work/SKILL.md"];
  for (const host of marketplaceHosts) {
    const folder = join("plugins", host, "memorax-work");
    files.push(join(folder, "README.md"), join(folder, "README.zh.md"));
    if (host === "cursor" || host === "grok-build") files.push(join(folder, "skills/memorax-work/SKILL.md"));
  }
  for (const file of files) {
    const doc = await read(join(root, file));
    assert.doesNotMatch(doc, /@memorax\/memorax-code@/, file);
    assert.match(doc, /memorax-cli --help/, file);
    assert.match(doc, /npm install -g @memorax\/memorax-code/, file);
  }
});

test("Pi onboarding documents npm discovery separately from managed integration", async () => {
  const docs = [
    "README.md",
    "README.zh.md",
    "packages/npm/memorax-code/README.md",
  ];
  for (const file of docs) {
    const doc = await read(join(root, file));
    assert.ok(doc.includes("pi install npm:@memorax/memorax-code"), file);
    assert.ok(doc.includes("memorax-work-status"), file);
    assert.ok(doc.includes("skill:memorax-code"), file);
    assert.ok(doc.includes("memorax-code start --clients pi"), file);
  }
});

test("OpenClaw and Hermes document manual operations and expose only reminder settings", async () => {
  for (const host of ["openclaw", "hermes"]) {
    for (const name of ["README.md", "README.zh.md"]) {
      const file = join(root, "plugins", host, "memorax-work", name);
      const doc = await read(file);
      assert.match(doc, /memorax-cli search --query /, file);
      assert.match(doc, /memorax-cli add --memory .* --type procedural --reason /, file);
      const block = doc.match(/```json\r?\n([\s\S]+?)\r?\n```/);
      assert.ok(block, file);
      const example = JSON.parse(block[1]);
      const config = host === "openclaw" ? example["memorax-work"].config : example;
      assert.equal(config.recall, true);
      assert.equal(Object.hasOwn(config, "writeback"), false);
      if (host === "openclaw") {
        assert.match(doc, /openclaw config validate/);
        assert.match(doc, /writeback/);
      }
    }
  }
  const manifest = JSON.parse(await read(join(root, "plugins/openclaw/memorax-work/openclaw.plugin.json")));
  assert.equal(manifest.configSchema.properties.recall.default, false);
  assert.equal(Object.hasOwn(manifest.configSchema.properties, "writeback"), false);
  const hermes = await read(join(root, "plugins/hermes/memorax-work/plugin.yaml"));
  assert.match(hermes, /^  - pre_llm_call$/m);
  assert.doesNotMatch(hermes, /post_llm_call/);
});

async function projectFixture(t) {
  const project = await mkdtemp(join(tmpdir(), "memorax-marketplace-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, ".git"));
  return project;
}

function registerOpenClaw(pluginConfig) {
  const hooks = {};
  openclaw.register({ pluginConfig, on(name, handler) { hooks[name] = handler; } });
  assert.deepEqual(Object.keys(hooks), ["before_prompt_build"]);
  return hooks.before_prompt_build;
}

test("OpenClaw returns a fixed local query hint and never handles saves, even with legacy settings", async t => {
  const projectRoot = await projectFixture(t);
  const config = { projectRoot, agentId: "main", recall: true, writeback: true };
  const start = registerOpenClaw(config);
  const ctx = { agentId: "main", sessionId: "session", runId: "turn", workspaceDir: projectRoot,
    inputProvenance: { kind: "external_user" } };
  const query = "MemoraX recall: private-query";
  const hint = await start({ currentUserMessage: query }, ctx);
  assert.match(hint.prependContext, /No MemoraX lookup ran/);
  assert.doesNotMatch(hint.prependContext, /private-query/);
  assert.deepEqual(await start({ currentUserMessage: "记忆查询：其他问题" }, ctx), hint);
  for (const text of ["MemoraX save: use UTF-8", "记忆保存：使用 UTF-8", "", "unmarked",
    "MemoraX recall: ", "MemoraX recall: password=example", "记忆查询：one\ntwo", "记忆查询：" + "a".repeat(513)]) {
    assert.equal(await start({ currentUserMessage: text, prompt: query }, ctx), undefined);
  }
  assert.equal(await start({ prompt: query }, ctx), undefined);
  const disabled = registerOpenClaw({ projectRoot, agentId: "main", writeback: true });
  assert.equal(await disabled({ currentUserMessage: query }, ctx), undefined);
  assert.equal(await disabled({ currentUserMessage: "MemoraX save: test" }, ctx), undefined);
});

test("OpenClaw ignores other origins, inactive callbacks and untrusted workspaces", async t => {
  const projectRoot = await projectFixture(t);
  const start = registerOpenClaw({ agentId: "main", projectRoot, recall: true });
  const ctx = { agentId: "main", sessionId: "session", runId: "turn", workspaceDir: projectRoot,
    inputProvenance: { kind: "external_user" } };
  const event = { currentUserMessage: "MemoraX recall: private-query" };
  assert.match((await start(event, ctx)).prependContext, /No MemoraX lookup ran/);
  const expired = () => { throw new Error("expired"); };
  for (const change of [
    { inputProvenance: { kind: "internal_system" } }, { inputProvenance: { kind: "inter_session" } },
    { inputProvenance: undefined }, { agentId: "other" }, { sessionId: "" }, { runId: "" },
    { sessionKey: "agent:main:subagent:child" }, { sandboxed: true }, { turnTainted: true },
    { workspaceDir: tmpdir() }, { assertMemoryAudienceCurrent: expired }, { hookInvocation: { assertActive: expired } },
  ]) {
    assert.equal(await start(event, { ...ctx, ...change }), undefined);
  }
  await rm(join(projectRoot, ".git"), { recursive: true });
  assert.equal(await start(event, ctx), undefined);
});

test("Hermes only reminds in the configured local project and ignores legacy save settings",
  { skip: process.platform === "win32" && "Uses python3 on macOS and Linux" }, async t => {
    const home = await mkdtemp(join(tmpdir(), "memorax-hermes-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    await promisify(execFile)("python3", ["-I", "-B", join(root, "test/marketplace/hermes.py"), home],
      { env: { HOME: home, PATH: process.env.PATH } });
  });
