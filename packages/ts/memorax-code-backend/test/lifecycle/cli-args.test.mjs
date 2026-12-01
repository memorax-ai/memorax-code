import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { argValue, hasFlag, hasOption } from "../../dist/lifecycle/cli-args.js";
import { resolveManagedClients } from "../../dist/lifecycle/client-selection.js";
import { collectMemoraxCodeStatus } from "../../dist/lifecycle/orchestrator.js";
import { runCli } from "./support/backend-service-fixtures.mjs";

const cli = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));

test("value options prefer the first split argument, then the first inline argument", () => {
  const inline = ["--home=first=inline", "--home=second"];
  assert.equal(argValue(inline, "--home"), "first=inline");
  assert.equal(argValue([...inline, "--home", "first split", "--home", "second split"], "--home"), "first split");
  assert.equal(argValue(["--home", "first split", ...inline], "--home"), "first split");
  assert.equal(argValue([...inline, "--home"], "--home"), undefined);
  assert.equal(argValue(["--home="], "--home"), "");
});

test("option presence includes empty values while boolean flags use exact names", () => {
  for (const argv of [["--home"], ["--home="], ["--home=dir"]]) assert.ok(hasOption(argv, "--home"));
  assert.equal(hasOption(["--home-dir=other"], "--home"), false);
  assert.equal(argValue(["--home-dir=other"], "--home"), undefined);
  assert.equal(hasFlag(["--yes=false", "--yesterday"], "--yes"), false);
  assert.equal(hasFlag(["--yes"], "--yes"), true);
});

for (const form of ["split", "inline"]) {
  test(`CLI and direct status honor ${form} client selection and client homes`, async (t) => {
    const home = await mkdtemp(join(tmpdir(), "memorax-code-cli-args-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const stateDir = join(home, "runtime", "backend");
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "managed-clients.json"), JSON.stringify({
      codex: false, claude: false, dsh: false, opencode: false,
    }));
    const homes = {
      codebuddy: join(home, "CodeBuddy home"),
      workbuddy: join(home, "WorkBuddy=home"),
      cursor: join(home, "Cursor home"),
    };
    const options = [
      ["--clients", Object.keys(homes).join(",")],
      ...Object.entries(homes).map(([client, path]) => [`--${client}-home`, path]),
    ];
    const argv = options.flatMap(([name, value]) => form === "split" ? [name, value] : [`${name}=${value}`]);
    const url = "http://127.0.0.1:1";
    const result = await runCli(cli, ["status", "--json", "--home", home, "--backend-url", url, ...argv]);
    assert.equal(result.code, 1, result.stderr);
    const reports = {
      cli: JSON.parse(result.stdout),
      direct: await collectMemoraxCodeStatus(url, undefined, { home }, argv),
    };
    for (const [source, report] of Object.entries(reports)) {
      assert.deepEqual(Object.keys(report.summary.clients), Object.keys(homes), source);
      assert.equal(report.codebuddyAdapter.codeBuddyHome, homes.codebuddy, source);
      assert.equal(report.workbuddyAdapter.codeBuddyHome, homes.workbuddy, source);
      assert.equal(report.cursorAdapter.cursorHome, homes.cursor, source);
    }
  });
}

test("missing and empty client selections report the invalid explicit value", () => {
  for (const argv of [["--clients"], ["--clients="], ["--clients=cursor", "--clients"]]) {
    assert.throws(() => resolveManagedClients(argv), /invalid --clients value: ;/);
  }
});

test("Backend logs use the first split home or the first inline home", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memorax-cli-home-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "state = active ");
  const other = join(root, "unused");
  const runtime = join(home, "runtime", "backend");
  await mkdir(runtime, { recursive: true });
  await writeFile(join(runtime, "backend.log"), "selected home");
  for (const args of [
    ["--home", home, `--home=${other}`], [`--home=${other}`, "--home", home],
    ["--home", home, "--home", other], [`--home=${home}`, `--home=${other}`],
  ]) {
    const result = await runCli(cli, ["logs", ...args]);
    assert.equal(result.code, 0, result.stderr);
    const logs = JSON.parse(result.stdout);
    assert.equal(logs.text, "selected home");
    assert.equal(logs.logPath, join(runtime, "backend.log"));
  }
  const diagnostic = await runCli(cli, ["logs", "--diagnostics", "--json", `--home=${other}`, "--home", home]);
  assert.equal(diagnostic.code, 0, diagnostic.stderr);
  assert.equal(JSON.parse(diagnostic.stdout).action, "diagnostics");
  const shortHome = await runCli(cli, ["logs", "--home", "-h"], { cwd: root });
  assert.equal(JSON.parse(shortHome.stdout).logPath, join(await realpath(root), "-h", "runtime", "backend", "backend.log"));
});

test("npm Hook staging and the Backend lifecycle lock target the same explicit home", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memorax-package-home-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root, "package");
  const npmSource = fileURLToPath(new URL("../../../../npm/memorax-code", import.meta.url));
  const modules = (await readdir(join(npmSource, "lib"))).filter(name => name.endsWith(".mjs"));
  for (const path of ["package.json", "bin/memorax-code.mjs", ...modules.map(name => join("lib", name))]) {
    await cp(join(npmSource, path), join(pkg, path));
  }
  for (const subtree of [
    "memorax-code-adapter-common/src", "memorax-code-codex-adapter/src", "memorax-code-codex-adapter/runtime-hooks",
    "memorax-code-claude-adapter/src", "memorax-code-claude-adapter/runtime-hooks",
  ]) {
    await cp(new URL(`../../../${subtree}`, import.meta.url), join(pkg, "lib", subtree), { recursive: true });
  }
  const backend = join(pkg, "lib", "memorax-code-backend");
  await mkdir(backend);
  await symlink(fileURLToPath(new URL("../../dist", import.meta.url)), join(backend, "dist"), "junction");
  const other = join(root, "unused");
  for (const inlineFirst of [false, true]) {
    const home = join(root, `state = ${inlineFirst} `);
    const runtime = join(home, "runtime");
    await mkdir(runtime, { recursive: true });
    // Make the Backend report its lock path before any adapter or service starts.
    await writeFile(join(runtime, "backend"), "fixture");
    const homes = inlineFirst ? [`--home=${other}`, "--home", home] : ["--home", home, `--home=${other}`];
    const result = await runCli(join(pkg, "bin", "memorax-code.mjs"), ["start", "--json", "--clients=codex", ...homes], {
      env: {
        HOME: root,
        USERPROFILE: root,
        MEMORAX_CODE_HOME: other,
        MEMORAX_CODE_CODEX_COMMAND: process.execPath,
        MEMORAX_CODE_DEFER_CLIENT_HOOK_RUNTIME_ACTIVATION: "0",
      },
    });
    assert.equal(result.code, 1);
    assert.ok(result.stdout, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.backend.errorCode, "BACKEND_LIFECYCLE_LOCK_FAILED");
    assert.equal(report.backend.error, `failed to acquire Backend lifecycle authority lock: ${join(runtime, "backend", "backend.lifecycle.lock")}`);
    assert.equal((await readdir(join(runtime, "client-hooks", "generations"))).length, 1);
    await assert.rejects(readdir(other), { code: "ENOENT" });
  }
});

test("Backend commands reject every explicit home without a directory", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "memorax-cli-missing-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const args of [
    ["logs", "--home"], ["logs", "--home="], ["logs", "--home", "--json"], ["logs", "--home", "--help"],
    ["logs", "--home", home, "--home"], ["logs", `--home=${home}`, "--home= "],
    ["logs", "--home", "  ", `--home=${home}`],
    ["codex-plugin", "install", "--home", home, "--home", "--json"],
    ["codex-plugin", "activate", `--home=${home}`, "--home="],
  ]) {
    const result = await runCli(cli, args, {
      cwd: home,
      env: {
        HOME: home, USERPROFILE: home, MEMORAX_CODE_HOME: home, CODEX_HOME: join(home, "codex"),
        MEMORAX_CODE_CODEX_COMMAND: process.execPath, PATH: home,
      },
    });
    assert.equal(result.code, 1, result.stdout);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), "memorax-code: --home requires a directory", args.join(" "));
  }
});

test("diagnostic logs report a missing home in their requested format", async () => {
  for (const selector of [["--diagnostics"], ["--limit", "1"]]) {
    const text = await runCli(cli, ["logs", ...selector, "--home"]);
    assert.equal(text.code, 2);
    assert.equal(text.stdout, "");
    assert.match(text.stderr, /^DIAGNOSTIC_ARGUMENT_INVALID:/);
    const json = await runCli(cli, ["logs", ...selector, "--home", "--json"]);
    assert.equal(json.code, 2);
    assert.equal(json.stderr, "");
    assert.equal(JSON.parse(json.stdout).errorCode, "DIAGNOSTIC_ARGUMENT_INVALID");
  }
  const help = await runCli(cli, ["logs", "--diagnostics", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^Usage: memorax-code /);
  assert.equal(help.stderr, "");
});
