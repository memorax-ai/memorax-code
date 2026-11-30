import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

test("the CLI rejects a missing or empty explicit home", async () => {
  for (const args of [["--home"], ["--home="]]) {
    const result = await runCli(cli, ["logs", ...args]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--home requires a directory/);
  }
});
