import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compatibleCli, minCliVersion } from "../../plugins/codex/memorax-work/lib/runtime.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const plugin = join(root, "plugins/codex/memorax-work");
const read = path => readFileSync(path, "utf8");
const skill = kind => join(plugin, "skills", kind + "-project-memory");
const script = kind => join(skill(kind), "scripts", kind + ".mjs");
const posix = { skip: process.platform === "win32" };
const bin = { "memorax-cli": "bin/memorax-cli", "memorax-code": "bin/memorax-code" };
const manifest = (version, lightweightAuth = 1) => ({
  name: "@memorax/memorax-code", version, bin, memoraxCode: { lightweightAuth },
});

test("Codex catalog installs only the local project memory Skills", () => {
  const catalog = JSON.parse(read(join(root, ".agents/plugins/marketplace.json")));
  const entry = catalog.plugins.find(item => item.name === "memorax-work");
  assert.equal(entry.source.source, "local");
  assert.equal(resolve(root, entry.source.path), plugin);
  const pkg = JSON.parse(read(join(plugin, ".codex-plugin/plugin.json")));
  assert.equal(pkg.name, entry.name);
  assert.equal(pkg.requires_local_executor, true);
  assert.equal(pkg.hooks, undefined);
  assert.equal(pkg.mcpServers, undefined);
  assert.deepEqual(readdirSync(join(plugin, pkg.skills)).sort(), ["recall-project-memory", "save-project-memory"]);
  for (const kind of ["recall", "save"]) {
    const instructions = read(join(skill(kind), "SKILL.md"));
    assert.ok(instructions.includes("name: " + kind + "-project-memory"));
    assert.ok(instructions.includes("scripts/" + kind + ".mjs"));
    assert.ok(instructions.includes(">=" + minCliVersion));
    assert.match(read(join(skill(kind), "agents/openai.yaml")), /allow_implicit_invocation: true/);
  }
  for (const language of ["README.md", "README.zh.md"]) {
    const doc = read(join(plugin, language));
    for (const command of ["add", "remove"]) {
      assert.ok(doc.includes("codex plugin " + command + " " + entry.name + "@" + catalog.name));
    }
    assert.ok(doc.includes(">=" + minCliVersion));
    assert.ok(doc.includes("memoraxCode.lightweightAuth"));
    assert.ok(doc.includes("node connect.mjs --check"));
    assert.ok(doc.includes("--ignore-scripts @memorax/memorax-code@" + minCliVersion));
    assert.ok(doc.includes("~/.memorax-code/lightweight/config.toml"));
  }
});

test("Codex requires a stable CLI at or above the minimum and lightweight authentication v1", () => {
  assert.equal(minCliVersion, "0.1.31");
  for (const version of ["0.1.31", "0.1.32", "0.1.100", "0.2.0", "1.0.0", "0.1.31+build.4"]) {
    assert.equal(compatibleCli(manifest(version)), true, version);
  }
  for (const version of ["0.1.29", "0.1.30", "0.0.999", "0.1.31-rc.1", "0.2.0-beta", "0.1.031",
    "0.1.31x", "0.1", "0.1.32+", "0.1.31.0", "9007199254740992.0.0", null, 42]) {
    assert.equal(compatibleCli(manifest(version)), false, String(version));
  }
  for (const auth of [0, 2, "1", true, null]) {
    assert.equal(compatibleCli(manifest("0.2.0", auth)), false, JSON.stringify(auth));
  }
  for (const override of [{ memoraxCode: {} }, { name: "different" }, { bin: {} }]) {
    assert.equal(compatibleCli({ ...manifest("1.0.0"), ...override }), false);
  }
});

function fixture(t) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "codex marketplace "));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home");
  const cwd = join(base, "project");
  const prefix = join(base, "node");
  const node = join(prefix, "bin/node");
  const local = version => join(home, ".memorax-work", "cli-lightweight-" + version);
  for (const dir of [home, cwd, dirname(node)]) mkdirSync(dir, { recursive: true });
  writeFileSync(node, "");
  function run(args, env = {}) {
    const result = spawnSync(process.execPath, args, {
      cwd, env: { HOME: home, PATH: "", ...env }, encoding: "utf8", timeout: 10000,
    });
    assert.ifError(result.error);
    return result;
  }
  // Only the resolver probe sees the simulated Node prefix. No host CLI participates.
  function resolveEntry(env) {
    const runtime = pathToFileURL(join(plugin, "lib/runtime.mjs")).href;
    const result = run(["--input-type=module", "--eval", [
      "process.execPath = process.argv[1];",
      "const { findEntry } = await import(process.argv[2]);",
      "process.stdout.write(findEntry() || '');",
    ].join("\n"), node, runtime], env);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  return { base, cwd, home, prefix, local, run, resolveEntry };
}

function install(prefix, meta, missing) {
  const pkg = join(prefix, "lib/node_modules", meta.name);
  for (const dir of ["bin", "lib"]) mkdirSync(join(pkg, dir), { recursive: true, mode: 0o700 });
  writeFileSync(join(pkg, "package.json"), JSON.stringify(meta));
  for (const name of [...Object.values(bin), "bin/memorax-code.mjs", "lib/lightweight-account.mjs"]) {
    if (name !== missing) writeFileSync(join(pkg, name), "");
  }
  const entry = join(pkg, "bin/memorax-cli.mjs");
  writeFileSync(entry, "console.log('memorax-cli " + meta.version + "');");
  return entry;
}

test("Codex prefers the highest compatible dedicated install over a compatible global CLI", posix, t => {
  const { base, prefix, local, resolveEntry, run } = fixture(t);
  assert.equal(resolveEntry(), "");
  install(prefix, manifest("0.1.30"));
  assert.equal(resolveEntry(), "");
  const globalEntry = install(prefix, manifest("0.2.0"));
  assert.equal(resolveEntry(), globalEntry);
  install(local("0.3.0"), manifest("0.3.0", 2));
  assert.equal(resolveEntry(), globalEntry);
  const minimum = install(local("0.1.31"), manifest("0.1.31"));
  assert.equal(resolveEntry(), minimum);
  install(local("0.1.99"), manifest("0.1.99"));
  const newest = install(local("0.1.100"), manifest("0.1.100"));
  assert.equal(resolveEntry(), newest);
  install(local("0.1.101"), manifest("0.1.101"), "lib/lightweight-account.mjs");
  install(local("0.1.102"), manifest("0.1.102"), "bin/memorax-code");
  install(local("0.1.103"), manifest("0.1.104"));
  install(local("0.1.105"), manifest("0.1.105"));
  chmodSync(local("0.1.105"), 0o777);
  install(join(base, "elsewhere"), manifest("0.1.106"));
  symlinkSync(join(base, "elsewhere"), local("0.1.106"));
  assert.equal(resolveEntry(), newest);
  for (const kind of ["recall", "save"]) {
    const result = run([script(kind), "--version"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "memorax-cli 0.1.100");
  }
});

test("Codex recognizes a linked nvm command and ignores a project bin directory", posix, t => {
  const { home, cwd, resolveEntry } = fixture(t);
  const nvm = join(home, ".nvm/versions/node/v22.0.0");
  const env = { NVM_BIN: join(nvm, "bin"), PATH: join(cwd, "bin") };
  for (const folder of Object.values(env)) mkdirSync(folder, { recursive: true });
  install(cwd, manifest("1.0.0"));
  const entry = install(nvm, manifest("0.2.0"));
  assert.equal(resolveEntry(env), "");
  symlinkSync(join(dirname(entry), "memorax-cli"), join(env.NVM_BIN, "memorax-cli"));
  assert.equal(resolveEntry(env), entry);
});

test("Codex connects only from a terminal and rejects invalid inputs before invoking the CLI", posix, t => {
  const { run } = fixture(t);
  const connect = run([join(plugin, "connect.mjs")]);
  assert.equal(connect.status, 1);
  assert.match(connect.stderr, /交互式终端/);
  for (const [kind, flag] of [["recall", "--query"], ["save", "--memory"]]) {
    for (const value of ["", "--help", "one\ntwo", "password=example"]) {
      const result = run([script(kind), flag, value]);
      assert.equal(result.status, 2);
      assert.equal(result.stdout, "");
    }
  }
});

test("Codex recall and save reject conflicting account settings before starting the CLI", posix, t => {
  const { home, cwd, local, run } = fixture(t);
  const entry = install(local("0.1.31"), manifest("0.1.31"));
  const calls = join(cwd, "calls");
  writeFileSync(calls, "");
  writeFileSync(entry, [
    'import { appendFileSync } from "node:fs";',
    'appendFileSync("calls", process.argv[3] + "\\n");',
    'console.log(JSON.stringify({ ok: true, action: "memory." + process.argv[3], receipt: { accepted: true } }));',
  ].join("\n"));
  for (const [kind, flag] of [["recall", "--query"], ["save", "--memory"]]) {
    for (const override of [
      { MEMORAX_CODE_HOME: join(home, "other-account") },
      { MEMORAX_CODE_HOME: "../other-account" },
      { MEMORAX_CODE_MEMORAX_USER_ID: "other-account" },
      { MEMORAX_CODE_MEMORAX_API_KEY: "fixture-only" },
      { MEMORAX_CODE_MEMORAX_ENDPOINT: "https://example.invalid" },
      { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    ]) {
      const result = run([script(kind), flag, "project decision"], override);
      assert.equal(read(calls), "", kind + " started the CLI with " + Object.keys(override)[0]);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, override.MEMORAX_CODE_HOME ? /MEMORAX_CODE_HOME/ : /外部账号/);
      assert.doesNotMatch(result.stderr, /other-account|fixture-only|example\.invalid|project decision|\n +at /);
    }
  }
});

test("Codex pins the default home for setup checks and Skills even when the CLI changes directory", posix, t => {
  const { home, cwd, local, run } = fixture(t);
  const root = join(home, ".memorax-code");
  mkdirSync(join(root, "lightweight"), { recursive: true });
  writeFileSync(join(root, "lightweight/config.toml"), "");
  const entry = install(local("0.1.31"), manifest("0.1.31"));
  writeFileSync(entry, [
    'import { appendFileSync } from "node:fs";',
    'const command = process.argv[3];',
    'appendFileSync(process.env.CALLS, JSON.stringify([command, process.env.MEMORAX_CODE_HOME]) + "\\n");',
    'console.log(JSON.stringify({ ok: true, action: "memory." + command, receipt: { accepted: true },',
    '  searchEnabled: true, config: { baseUrl: "https://platform.memoraxai.com", writeback: { writebackEnabled: false } } }));',
  ].join("\n"));
  const env = { CALLS: join(cwd, "calls"), MEMORAX_CODE_HOME: "../home/.memorax-code" };
  const account = pathToFileURL(join(plugin, "lib/account.mjs")).href;
  const check = run(["--input-type=module", "--eval",
    'const { checkConnection } = await import(process.argv[1]); checkConnection({ remote: true });', account], env);
  assert.equal(check.status, 0, check.stderr);
  for (const [kind, flag] of [["recall", "--query"], ["save", "--memory"]]) {
    const result = run([script(kind), flag, "project decision"], env);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual(read(env.CALLS).trim().split("\n").map(line => JSON.parse(line)),
    ["status", "search", "search", "add"].map(command => [command, root]));
});

test("Codex sends scoped lightweight commands once and only exposes confirmed results", posix, t => {
  const { cwd, local, run } = fixture(t);
  const entry = install(local("0.1.31"), manifest("0.1.31"));
  writeFileSync(entry, [
    'import { appendFileSync } from "node:fs";',
    'appendFileSync("calls", JSON.stringify(process.argv.slice(2)) + "\\n");',
    'console.error("private diagnostic");',
    'console.log(process.env.REPLY);',
  ].join("\n"));
  const calls = [];
  function invoke(kind, reply, status, thread = "project_1") {
    const save = kind === "save";
    const args = [save ? "--memory" : "--query", "review 'rule' & scope"];
    const result = run([script(kind), ...args], { CODEX_THREAD_ID: thread, REPLY: JSON.stringify(reply) });
    assert.equal(result.status, status, result.stderr);
    assert.doesNotMatch(result.stderr + result.stdout, /private diagnostic|raw result/);
    calls.push(["--lightweight", save ? "add" : "search", ...(thread === "project_1" ? ["--session-id", thread] : []),
      ...args, ...(save ? ["--content-type", "work", "--type", "semantic", "--reason", "用户明确要求保存这条项目约定。"]
        : ["--sources", "dialogue"]), "--json"]);
    assert.deepEqual(read(join(cwd, "calls")).trim().split("\n").map(line => JSON.parse(line)), calls);
    return result;
  }
  const search = invoke("recall", { ok: true, action: "memory.search", answer: "review", items: ["raw result"] }, 0);
  assert.deepEqual(JSON.parse(search.stdout), { ok: true, answer: "review", count: 1 });
  const accepted = { ok: true, action: "memory.add", receipt: { accepted: true }, quotaNotice: "low" };
  const saved = invoke("save", accepted, 0);
  assert.deepEqual(JSON.parse(saved.stdout), { ok: true, receipt: { accepted: true }, quotaNotice: "low" });
  assert.match(invoke("save", { ...accepted, receipt: {} }, 1).stderr, /unconfirmed/);
  for (const kind of ["recall", "save"]) {
    const error = { ok: false, errorCode: "LIGHTWEIGHT_ACCOUNT_UNAVAILABLE", error: "raw result" };
    assert.match(invoke(kind, error, 1, "invalid thread").stderr, /connect\.mjs/);
  }
});
