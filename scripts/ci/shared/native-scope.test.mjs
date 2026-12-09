import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CLIENTS, WORKFLOW, nativeSteps, readText, selectClients } from "./native-scope.mjs";
import { MANIFEST } from "./client-acceptance.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPT = fileURLToPath(new URL("./native-scope.mjs", import.meta.url));

// A synthetic repository: each native job runs one client script, the WorkBuddy job also runs its tests by glob, and the
// package job, which every pull request runs, runs a contract test.
const WORKFLOW_TEXT = `on: pull_request
jobs:
  package:
    steps:
      - run: node --test scripts/ci/codex/codex-check.test.mjs
  install:
    steps:
      - run: node scripts/ci/codex/codex-check.mjs
  opencode:
    steps:
      - run: node ./scripts/ci/opencode/opencode-check.mjs
  claude:
    steps:
      - run: bash scripts/ci/claude/claude-check.sh
  codebuddy:
    steps:
      - run: node scripts/ci/codebuddy-workbuddy/codebuddy-check.mjs
  cursor-app:
    steps:
      - run: node scripts/ci/cursor/cursor-app-check.mjs
  workbuddy-native:
    steps:
      - run: node --test scripts/ci/codebuddy-workbuddy/workbuddy-*.test.mjs
      - run: node scripts/ci/codebuddy-workbuddy/workbuddy-check.mjs
`;
const FILES = {
  "README.md": "",
  "docs/guide.md": "Run node scripts/ci/codebuddy-workbuddy/codebuddy-check.mjs.\n",
  ".github/workflows/native.yml": WORKFLOW_TEXT,
  "Makefile": "check:\n\tnode scripts/ci/opencode/opencode-check.mjs\n",
  "package.json": "{}\n",
  "packages/core/index.mjs": "",
  "packages/ts/memorax-code-backend/src/clients/opencode/lifecycle.ts":
    "import(new URL('../../../../memorax-code-opencode-adapter/src/plugin-install.mjs', import.meta.url).href);\n",
  "packages/ts/memorax-code-claude-adapter/src/plugin-install.mjs": "",
  "packages/ts/memorax-code-codebuddy-adapter/src/cli.mjs": "",
  "packages/ts/memorax-code-codex-adapter/hooks/runtime-hook.mjs": "",
  "packages/ts/memorax-code-codex-adapter/skills/memorax-code/SKILL.md": "",
  "packages/ts/memorax-code-opencode-adapter/src/plugin-install.mjs": "",
  "packages/ts/memorax-code-opencode-adapter/src/plugin.mjs": "",
  "packages/ts/memorax-code-trae-adapter/src/config.mjs": "",
  "packages/ts/memorax-code-antigravity-adapter/src/config.mjs": "",
  "packages/ts/memorax-code-pi-adapter/src/config.mjs": "",
  "scripts/lib/shared.mjs": "",
  "scripts/npm-package-check.sh": "node test/package-fixture.mjs\n",
  "test/package-fixture.mjs": "",
  "test/cursor-fixture.mjs": "",
  "scripts/ci/codex/check.mjs": "",
  "scripts/ci/codex/codex-check.mjs": "import './codex-reused.mjs';\n",
  "scripts/ci/codex/codex-check.test.mjs": "",
  "scripts/ci/codex/codex-reused.mjs": "",
  "scripts/ci/opencode/opencode-check.mjs": "// Not my-check.mjs or recheck.mjs.\n",
  "scripts/ci/claude/claude-check.sh": "node scripts/ci/codex/codex-reused.mjs\n",
  "scripts/ci/codebuddy-workbuddy/codebuddy-check.mjs": "",
  "scripts/ci/codebuddy-workbuddy/workbuddy-check.mjs": "",
  "scripts/ci/codebuddy-workbuddy/workbuddy-parser.test.mjs": "",
  "scripts/ci/cursor/cursor-app-check.mjs": "import '../../../test/cursor-fixture.mjs';\n",
  "scripts/ci/dsh/dsh-check.mjs": "",
  "scripts/ci/antigravity/antigravity-check.mjs": "",
  "scripts/ci/pi/pi-check.mjs": "",
};
const synthetic = (changed) => selectClients({ changed, files: Object.keys(FILES), read: (file) => FILES[file] ?? "",
  workflow: WORKFLOW_TEXT });

test("each changed file selects the clients whose native steps can run it", () => {
  const expected = [
    ["README.md", [], "documentation"],
    ["docs/guide.md", [], "documentation"],
    // Shared and unclassified files select every client.
    ["package.json", CLIENTS, "shared or unclassified"],
    ["packages/core/index.mjs", CLIENTS, "shared or unclassified"],
    ["scripts/lib/shared.mjs", CLIENTS, "shared or unclassified"],
    [".github/workflows/native.yml", CLIENTS, "shared or unclassified"],
    // A client's own files select that client; the workflow, a Makefile target or a documentation mention adds no other.
    ["scripts/ci/opencode/opencode-check.mjs", ["opencode"], "its own native step or client file"],
    ["scripts/ci/codebuddy-workbuddy/codebuddy-check.mjs", ["codebuddy"], "its own native step or client file"],
    ["scripts/ci/codebuddy-workbuddy/workbuddy-check.mjs", ["workbuddy"], "its own native step or client file"],
    // So do a client's adapter files. The CodeBuddy adapter also serves WorkBuddy and Trae has no native matrix here.
    ["packages/ts/memorax-code-opencode-adapter/src/plugin.mjs", ["opencode"], "its own native step or client file"],
    ["packages/ts/memorax-code-codex-adapter/hooks/runtime-hook.mjs", ["codex"], "its own native step or client file"],
    ["packages/ts/memorax-code-codebuddy-adapter/src/cli.mjs", ["codebuddy", "workbuddy"], "its own native step or client file"],
    ["packages/ts/memorax-code-trae-adapter/src/config.mjs", [], "no native step runs it"],
    ["packages/ts/memorax-code-antigravity-adapter/src/config.mjs", [], "no native step runs it"],
    ["packages/ts/memorax-code-pi-adapter/src/config.mjs", [], "no native step runs it"],
    // The canonical Skill and the Hook runtime in the Codex and Claude adapters are shared, and so is an adapter file that
    // shared code loads.
    ["packages/ts/memorax-code-codex-adapter/skills/memorax-code/SKILL.md", CLIENTS, "shared or unclassified"],
    ["packages/ts/memorax-code-claude-adapter/src/plugin-install.mjs", CLIENTS, "shared or unclassified"],
    ["packages/ts/memorax-code-opencode-adapter/src/plugin-install.mjs", CLIENTS,
      "named by shared or unclassified packages/ts/memorax-code-backend/src/clients/opencode/lifecycle.ts"],
    // A name inside a longer file name is not a reference.
    ["scripts/ci/codex/check.mjs", ["codex"], "its own native step or client file"],
    // Reuse across directories selects every client that runs the file, not only the directory's owner.
    ["scripts/ci/codex/codex-reused.mjs", ["codex", "claude"], "named by scripts/ci/claude/claude-check.sh"],
    // A test selects only the native jobs that run it, directly or through a file they run.
    ["scripts/ci/codex/codex-check.test.mjs", [], "no native step runs it"],
    ["scripts/ci/codebuddy-workbuddy/workbuddy-parser.test.mjs", ["workbuddy"], "its own native step or client file"],
    ["test/cursor-fixture.mjs", ["cursor"], "named by scripts/ci/cursor/cursor-app-check.mjs"],
    ["test/package-fixture.mjs", CLIENTS, "named by shared or unclassified scripts/npm-package-check.sh"],
    // DSH has no native matrix here, and a deleted client file still selects its client.
    ["scripts/ci/dsh/dsh-check.mjs", [], "no native step runs it"],
    ["scripts/ci/antigravity/antigravity-check.mjs", [], "no native step runs it"],
    ["scripts/ci/pi/pi-check.mjs", [], "no native step runs it"],
    ["scripts/ci/cursor/cursor-removed.mjs", ["cursor"], "its own native step or client file"],
  ];
  const { files } = synthetic(expected.map(([file]) => file));
  assert.deepEqual(files.map(({ file, clients, reason }) => ({ file, clients, reason })), expected.map(([file, clients, reason]) => ({ file, clients, reason })));
});

test("same-named files are selected only through their resolved runner paths", () => {
  const codex = "scripts/ci/codex/helper.mjs";
  const cursor = "scripts/ci/cursor/helper.mjs";
  const files = {
    ...FILES,
    [codex]: "",
    [cursor]: "",
    "scripts/ci/codex/codex-check.mjs": "import './helper.mjs';",
    "scripts/ci/claude/claude-check.sh": "node ./scripts/ci/codex/helper.mjs",
    "scripts/ci/opencode/opencode-check.mjs": "await import('../cursor/./helper.mjs');",
    "scripts/ci/cursor/cursor-app-check.mjs": "new URL('helper.mjs', import.meta.url);",
    "scripts/ci/codebuddy-workbuddy/workbuddy-check.mjs": "node other/helper.mjs; node helper.mjs.bak",
    "scripts/ci/codebuddy-workbuddy/codebuddy-check.mjs": "new URL('../cursor/helper.mjs', import.meta.url);",
  };
  const options = { files: Object.keys(files), read: (name) => files[name], workflow: WORKFLOW_TEXT };
  assert.deepEqual(selectClients({ ...options, changed: [codex] }).clients, ["codex", "claude"]);
  assert.deepEqual(selectClients({ ...options, changed: [cursor] }).clients, ["opencode", "codebuddy", "cursor"]);
});

test("template expressions and single shell directory prefixes retain exact path edges", () => {
  const driver = "scripts/ci/claude/test/driver.mjs";
  const otherDriver = "scripts/ci/cursor/test/driver.mjs";
  const js = "scripts/ci/opencode/opencode-check.mjs";
  const sh = "scripts/ci/claude/claude-check.sh";
  const examples = [
    [js, 'import(`../claude/test/driver.mjs`);', ["opencode"]],
    [js, 'const argument = `--import=${join(base, "../claude/test/driver.mjs")}`;', ["opencode"]],
    [js, "const argument = `--import=${join(base, '../claude/test/driver.mjs')}`;", ["opencode"]],
    [sh, 'node "$repo_root/scripts/ci/claude/test/driver.mjs"', ["claude"]],
    [sh, 'node "${repo_root}/scripts/ci/claude/test/driver.mjs"', ["claude"]],
    [sh, 'node "$script_dir/test/driver.mjs"', ["claude"]],
    [sh, "node ${script_dir}/test/driver.mjs", ["claude"]],
    [sh, "node {test/driver.mjs,missing.mjs}", ["claude"]],
    [sh, 'node "$repo_root/$client/test/driver.mjs"', []],
    [js, 'import(`../${client}/test/driver.mjs`);', []],
    [js, 'const a = `head-${variant}`; await import("../claude/test/driver.mjs"); const b = `plain`;', ["opencode"]],
    [js, 'const commandPath = "$repo_root/scripts/ci/claude/test/driver.mjs";', ["opencode"]],
    [js, 'const argument = `${locate({ enabled: true }, "../claude/test/driver.mjs")}`;', ["opencode"]],
    [js, 'import(`${client}/scripts/ci/claude/test/driver.mjs`);', []],
    [js, 'const text = `mention "../claude/test/driver.mjs" from ${client}`;', []],
  ];
  const results = examples.map(([runner, source]) => {
    const files = { ...FILES, [driver]: "", [otherDriver]: "", [runner]: source };
    const scope = selectClients({ changed: [driver, otherDriver], files: Object.keys(files),
      read: (name) => files[name], workflow: WORKFLOW_TEXT });
    return [source, ...scope.files.map(({ clients }) => clients)];
  });
  assert.deepEqual(results, examples.map(([, source, clients]) => [source, clients, []]));
});

test("a pull request selects the union of its files' clients, and documentation alone selects none", () => {
  assert.deepEqual(synthetic(["README.md", "test/cursor-fixture.mjs", "scripts/ci/codebuddy-workbuddy/workbuddy-check.mjs"]).clients,
    ["cursor", "workbuddy"]);
  assert.deepEqual(synthetic(["README.md", "docs/guide.md"]).clients, []);
  assert.deepEqual(synthetic(["scripts/ci/codex/codex-check.test.mjs"]).clients, []);
  assert.deepEqual(synthetic(["docs/guide.md", "scripts/lib/shared.mjs"]).clients, CLIENTS);
});

test("native steps are read from each client's job and every native job must name a repository file", () => {
  const steps = nativeSteps(WORKFLOW_TEXT, Object.keys(FILES));
  assert.deepEqual(Object.keys(steps), CLIENTS);
  assert.ok(steps.workbuddy.some((step) => step.test("scripts/ci/codebuddy-workbuddy/workbuddy-parser.test.mjs")));
  assert.ok(!steps.workbuddy.some((step) => step.test("scripts/ci/codebuddy-workbuddy/nested/workbuddy-parser.test.mjs")));
  assert.ok(steps.opencode.some((step) => step.test("scripts/ci/opencode/opencode-check.mjs")));
  // The package job is not a native job.
  assert.ok(!Object.values(steps).flat().some((step) => step.test("scripts/ci/codex/codex-check.test.mjs")));
  assert.throws(() => nativeSteps(WORKFLOW_TEXT.replace("node scripts/ci/cursor/cursor-app-check.mjs", "echo none"), Object.keys(FILES)),
    /The cursor-app job of .+ names no repository file/);
  assert.throws(() => nativeSteps(WORKFLOW_TEXT.replace("  claude:\n", "  claude-native:\n"), Object.keys(FILES)),
    /The claude job of .+ names no repository file/);
});

test("this repository's changes select the clients that can be affected", () => {
  const listed = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert.equal(listed.status, 0, listed.stderr);
  const read = (file) => readText(join(ROOT, file));
  const changed = [
    // #234 changed only this contract test, which the package job runs for every pull request.
    ["scripts/ci/codebuddy-workbuddy/codebuddy-native-content-check.test.mjs", []],
    ["docs/troubleshooting.md", []],
    ["scripts/ci/package.json", []],
    ["scripts/ci/package-lock.json", []],
    ["scripts/ci/codex/codex-install-smoke.mjs", ["codex"]],
    ["scripts/ci/opencode/opencode-native-check.mjs", ["opencode"]],
    ["scripts/ci/claude/claude-install-smoke.mjs", ["claude"]],
    ["scripts/ci/codebuddy-workbuddy/codebuddy-native-check.mjs", ["codebuddy"]],
    ["scripts/ci/codebuddy-workbuddy/codebuddy-install-interruption-driver.mjs", ["codebuddy", "workbuddy"]],
    ["scripts/ci/cursor/cursor-app-release.mjs", ["cursor"]],
    ["scripts/ci/codebuddy-workbuddy/workbuddy-release-matrix.mjs", ["workbuddy"]],
    ["scripts/ci/codebuddy-workbuddy/workbuddy-winget-parser.test.mjs", ["workbuddy"]],
    // Codex helpers that every client's checks reuse, the workflow and this selection select every client.
    ["scripts/ci/codex/codex-lifecycle-assertions.mjs", CLIENTS],
    ["scripts/ci/codex/codex-native-content-check.mjs", CLIENTS],
    ["scripts/ci/codex/codex-setup-pty.mjs", CLIENTS.filter((client) => client !== "cursor")],
    [WORKFLOW, CLIENTS],
    ["scripts/ci/shared/native-scope.mjs", CLIENTS],
    ["scripts/ci/shared/l2-plan.mjs", CLIENTS],
    // Without both committed manifest revisions the selection fails closed; its shared reader always selects every client.
    ["scripts/ci/shared/client-acceptance.json", CLIENTS],
    ["scripts/ci/shared/client-acceptance.mjs", CLIENTS],
    // Adapter files that shared code loads whichever client it serves: the Backend loads the OpenCode plugin installer to
    // clean up every client's plugins, and the setup imports the Cursor adapter's paths. The canonical Skill and the client
    // Hook runtime are shared. An adapter's tests run in Tests.
    ["packages/ts/memorax-code-opencode-adapter/src/plugin-install.mjs", CLIENTS],
    ["packages/ts/memorax-code-codex-adapter/hooks/hook-launcher.mjs", ["codex"]],
    ["packages/ts/memorax-code-claude-adapter/hooks/hook-launcher.mjs", ["claude"]],
    ["packages/ts/memorax-code-cursor-adapter/src/adapter-paths.mjs", CLIENTS],
    ["packages/ts/memorax-code-codex-adapter/skills/memorax-code/SKILL.md", CLIENTS],
    ["packages/ts/memorax-code-claude-adapter/runtime-hooks/memory-turn.mjs", CLIENTS],
    ["packages/ts/memorax-code-opencode-adapter/test/plugin-install.test.mjs", []],
  ];
  const { files } = selectClients({ changed: changed.map(([file]) => file), files: listed.stdout.split("\0").filter((file) => file && existsSync(join(ROOT, file))),
    read, workflow: read(WORKFLOW) });
  assert.deepEqual(files.map(({ file, clients }) => [file, clients]), changed);
});

test("the command selects from the pull request merge commit and writes the job outputs and summary", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => {
    const result = spawnSync("git", ["-c", "user.name=Native Scope", "-c", "user.email=native-scope@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd: root, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = async (file, text) => {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text);
  };
  await write(WORKFLOW, await readFile(join(ROOT, WORKFLOW), "utf8"));
  await write(".github/workflows/cli-native-probe.yml", await readFile(join(ROOT, ".github/workflows/cli-native-probe.yml"), "utf8"));
  await write("docs/guide.md", "Guide.\n");
  await write(ACCEPTANCE, JSON.stringify(manifest()));
  await write("scripts/ci/cursor/cursor-helper.mjs", "export {};\n");
  // A link to a directory has no text to search.
  await symlink("../../../docs", join(root, "scripts/ci/cursor/docs-link"));
  git("init", "--quiet");
  git("add", "--all");
  git("commit", "--quiet", "--message", "Base");
  git("switch", "--quiet", "--create", "change");
  await write("docs/guide.md", "Changed guide.\n");
  const updatedManifest = manifest();
  updatedManifest.clients.codex.accepted.version = "1.2.0";
  await write(ACCEPTANCE, JSON.stringify(updatedManifest));
  await write("scripts/ci/cursor/cursor-helper.mjs", "export const changed = true;\n");
  git("commit", "--quiet", "--all", "--message", "Change");
  const head = git("rev-parse", "HEAD");
  git("switch", "--quiet", "main");
  await write("README.md", "Base moved on.\n");
  git("add", "README.md");
  git("commit", "--quiet", "--message", "Base moved on");
  git("merge", "--quiet", "--no-ff", "--no-edit", "change");
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, env, encoding: "utf8", timeout: 30_000 });

  const output = join(root, "output"), summary = join(root, "summary.md");
  const selected = run("select", "--expected-head", head, "--github-output", output, "--github-summary", summary);
  assert.equal(selected.status, 0, selected.stderr);
  // The base's own change is not part of the pull request.
  assert.deepEqual(JSON.parse(selected.stdout).files.map(({ file }) => file), ["docs/guide.md", "scripts/ci/cursor/cursor-helper.mjs", ACCEPTANCE]);
  assert.equal(await readFile(output, "utf8"), CLIENTS.map((client) => `${client}=${["codex", "cursor"].includes(client)}\n`).join("") + "platform=false\nactive-transition=false\n");
  const text = await readFile(summary, "utf8");
  assert.match(text, /^\| Cursor App \| selected \|$/m);
  assert.match(text, /^\| Codex \| selected \|$/m);
  assert.match(text, /^\| `docs\/guide\.md` \| none \| documentation \|$/m);
  assert.match(text, /^\| `scripts\/ci\/cursor\/cursor-helper\.mjs` \| Cursor App \| its own native step or client file \|$/m);

  // Another head, a malformed head or an unknown command fails without writing outputs.
  for (const args of [["select", "--expected-head", "f".repeat(40)], ["select", "--expected-head", "HEAD"], ["select"],
    ["list", "--expected-head", head], ["select", "--expected-head"]]) {
    const failed = run(...args, "--github-output", join(root, "unused"));
    assert.equal(failed.status, 1, args.join(" "));
    assert.match(failed.stderr, /^::error title=Native client scope::/, args.join(" "));
    await assert.rejects(readFile(join(root, "unused")), { code: "ENOENT" });
  }

  // Any other file that cannot be read, here a dangling link the base already has, fails the selection: reading it as empty
  // would drop the clients that its references select.
  await mkdir(join(root, "scripts/ci/claude"));
  await symlink("missing.mjs", join(root, "scripts/ci/claude/claude-check.mjs"));
  git("add", "scripts/ci/claude/claude-check.mjs");
  git("commit", "--quiet", "--message", "Dangling link");
  git("switch", "--quiet", "--create", "again");
  await write("scripts/ci/cursor/cursor-helper.mjs", "export const again = true;\n");
  git("commit", "--quiet", "--all", "--message", "Change again");
  const again = git("rev-parse", "HEAD");
  git("switch", "--quiet", "main");
  git("merge", "--quiet", "--no-ff", "--no-edit", "again");
  const unreadable = run("select", "--expected-head", again, "--github-output", join(root, "unused"));
  assert.equal(unreadable.status, 1, unreadable.stdout);
  assert.match(unreadable.stderr, /^::error title=Native client scope::ENOENT.+scripts\/ci\/claude\/claude-check\.mjs/);
  await assert.rejects(readFile(join(root, "unused")), { code: "ENOENT" });
});

const ACCEPTANCE = "scripts/ci/shared/client-acceptance.json";
const acceptanceManifest = JSON.parse(await readFile(MANIFEST, "utf8"));
const manifest = () => structuredClone(acceptanceManifest);
const manifestScope = (before, after, changed = [ACCEPTANCE]) => selectClients({ changed,
  files: [...Object.keys(FILES), ACCEPTANCE], read: (file) => FILES[file] ?? "", workflow: WORKFLOW_TEXT,
  readBase: () => typeof before === "string" ? before : JSON.stringify(before),
  readHead: () => typeof after === "string" ? after : JSON.stringify(after) });

test("acceptance manifest changes select exactly their client sections, including multiple clients and formatting-only edits", () => {
  for (const selected of [[], ...CLIENTS.map((client) => [client]), ["codex", "claude", "workbuddy"], CLIENTS]) {
    const before = manifest(), after = manifest();
    for (const client of selected) {
      const entry = client === "workbuddy" ? Object.values(after.clients[client].accepted.platforms)[0] : after.clients[client].accepted;
      entry.provenance.reportSource = "run:123/1";
    }
    const scope = manifestScope(before, after);
    assert.deepEqual(scope.clients, CLIENTS.filter((client) => selected.includes(client)));
    assert.equal(scope.files[0].reason, selected.length ? "client fields changed" : "formatting only");
  }
  const before = manifest();
  const reordered = Object.fromEntries(Object.entries(before).reverse());
  reordered.clients = Object.fromEntries(Object.entries(before.clients).reverse());
  assert.deepEqual(manifestScope(JSON.stringify(before), JSON.stringify(reordered, null, 4)).files,
    [{ file: ACCEPTANCE, clients: [], platform: false, reason: "formatting only" }]);
  const after = manifest();
  after.clients.codex.accepted.provenance.candidateSha = "a".repeat(40);
  after.clients.codex.accepted.version = "99.0.0";
  assert.equal(manifestScope(before, after).platform, false);
  assert.deepEqual(manifestScope(before, after, [ACCEPTANCE, "scripts/ci/cursor/cursor-app-check.mjs"]).clients, ["codex", "cursor"]);
});

test("shared manifest fields select every client with a shared-change reason", () => {
  for (const change of [
    (value) => { value.node[24] = "24.23.0"; },
  ]) {
    const before = manifest(), after = manifest();
    change(after);
    for (const [base, head] of [[before, after], [after, before]]) {
      assert.deepEqual(manifestScope(base, head).files, [{ file: ACCEPTANCE, clients: CLIENTS, platform: true, reason: "shared fields changed" }]);
    }
  }
});

test("incompatible or invalid manifests and unreadable revisions fail closed with an invalid reason", () => {
  const invalidDecision = [{ file: ACCEPTANCE, clients: CLIENTS, platform: true, reason: "manifest invalid/unreadable (fail-closed)" }];
  const changes = [
    (value) => { value.unknown = {}; },
    (value) => { value.schemaVersion = 1; },
    (value) => { value.runs = {}; },
    (value) => { delete value.node; },
    (value) => { delete value.clients.codex; },
    (value) => { value.clients.unknown = {}; },
    (value) => { value.clients.codex = null; },
    (value) => { value.clients.claude = []; },
    (value) => { value.clients = []; },
    (value) => { value.node = []; },
    ...CLIENTS.flatMap((client) => [
      (value) => { value.clients[client] = {}; },
      (value) => { delete value.clients[client].accepted; },
      (value) => { value.clients[client].unknown = {}; },
    ]),
    (value) => { value.clients.codex.accepted.version = "latest"; },
    (value) => { value.clients.codex.accepted.acceptance = []; },
  ];
  for (const change of changes) {
    const before = manifest(), after = manifest();
    change(after);
    assert.deepEqual(manifestScope(before, after).files, invalidDecision);
    assert.deepEqual(manifestScope(after, before).files, invalidDecision);
  }
  for (const invalid of ["{", "", "null", "[]", "1", '"text"', "{}", "{\"schemaVersion\":1}"]) {
    assert.deepEqual(manifestScope(invalid, manifest()).files, invalidDecision);
    assert.deepEqual(manifestScope(manifest(), invalid).files, invalidDecision);
  }
  for (const missing of ["readBase", "readHead"]) {
    const options = { changed: [ACCEPTANCE], files: Object.keys(FILES), read: () => "", workflow: WORKFLOW_TEXT,
      readBase: () => JSON.stringify(manifest()), readHead: () => JSON.stringify(manifest()) };
    options[missing] = () => { throw new Error("unreadable revision"); };
    assert.deepEqual(selectClients(options).files, invalidDecision);
    delete options[missing];
    assert.deepEqual(selectClients(options).files, invalidDecision);
  }
});

test("packaged Skill Markdown and scope, permission and gate scripts never select an empty matrix", () => {
  const paths = [
    "packages/ts/memorax-code-codex-adapter/skills/memorax-code/references/memorax-search.md",
    "packages/ts/memorax-code-claude-adapter/skills/memorax-code/SKILL.md",
    "scripts/ci/shared/native-scope.mjs",
    "scripts/ci/shared/release-acceptance.mjs",
    "scripts/ci/shared/acceptance-job-attempts.mjs",
    "scripts/ci/codebuddy-workbuddy/codebuddy-permissions-check.mjs",
    "scripts/ci/claude/claude-permissions-check.mjs",
  ];
  for (const file of paths) assert.ok(synthetic([file]).clients.length > 0, file);
  assert.deepEqual(synthetic(["docs/configuration.md", "CONTRIBUTING.md", "README.zh.md"]).clients, []);
});


test("only the two locked CI dependency manifests bypass native matrices", () => {
  for (const file of ["scripts/ci/package.json", "scripts/ci/package-lock.json"]) {
    assert.deepEqual(synthetic([file]).files, [{ file, clients: [], reason: "CI test dependencies" }]);
  }
  for (const file of ["scripts/ci/package.json.backup", "scripts/ci/other.json", "scripts/ci/shared/package.json",
    "scripts/ci/shared/package-lock.json", "package.json", "package-lock.json"]) {
    assert.deepEqual(synthetic([file]).clients, CLIENTS, file);
  }
  assert.deepEqual(synthetic(["scripts/ci/package.json", "scripts/ci/claude/claude-check.sh"]).clients, ["claude"]);
});

test("L1 scope includes deployment, Hook templates, packaging, shared state and unknown files", () => {
  for (const file of ["packages/ts/memorax-code-cursor-adapter/src/config.mjs", "packages/ts/memorax-code-claude-adapter/hooks/hooks.json",
    "packages/ts/memorax-code-codebuddy-adapter/src/hook-manifest.mjs", "packages/ts/memorax-code-qoder-adapter/src/config.mjs",
    "packages/ts/memorax-code-backend/src/lifecycle/backend/start.ts", "scripts/npm-package-layout.mjs", "scripts/windows-npm-package-e2e.mjs",
    "scripts/ci/platform/platform-storage.mjs", "scripts/ci/platform/package-lock.json", "scripts/ci/shared/acceptance-result.mjs",
    "scripts/ci/codex/codex-setup-pty.mjs", "unknown-new-file.json", "scripts/ci/unknown-harness/check.mjs", "packages/ts/memorax-code-codex-adapter/skills/memorax-code/SKILL.md"]) {
    assert.equal(selectClients({ changed: [file], files: [...Object.keys(FILES), file], read: (path) => FILES[path] ?? "", workflow: WORKFLOW_TEXT }).platform, true, file);
  }
  for (const file of ["CONTRIBUTING.md", "docs/cli.md", "scripts/ci/package.json", "scripts/ci/package-lock.json", "scripts/ci/cursor/cursor-app-check.mjs"]) {
    assert.equal(selectClients({ changed: [file], files: [...Object.keys(FILES), file], read: (path) => FILES[path] ?? "", workflow: WORKFLOW_TEXT }).platform, false, file);
  }
});
test("L1 skips client-only acceptance edits, but shared or unreadable manifest changes fail closed", () => {
  const before = manifest(), after = manifest();
  after.clients.codex.accepted.provenance.reportSource = "run:123/1";
  assert.equal(manifestScope(before, after).platform, false);
  assert.equal(manifestScope(before, before).platform, false);
  after.node["20"] = "20.99.0";
  assert.equal(manifestScope(before, after).platform, true);
  assert.equal(manifestScope(before, "invalid").platform, true);
});

test("L1-only files do not select native clients; reused helpers and pure tests retain their own routes", () => {
  for (const [file, clients, platform] of [
    ["scripts/ci/platform/platform-lifecycle-check.mjs", [], true],
    ["scripts/ci/platform/new-check.mjs", [], true],
    ["scripts/ci/platform/package.json", [], true],
    ["scripts/ci/platform/package-lock.json", [], true],
    ["scripts/ci/shared/acceptance-result.mjs", [], true],
    ["scripts/ci/codex/codex-setup-pty.mjs", ["codex"], true],
    ["scripts/ci/codex/codex-lifecycle-assertions.mjs", ["codex"], true],
    ["scripts/ci/shared/backend-replacement-assertions.mjs", CLIENTS, true],
    ["scripts/ci/cursor/cursor-npm-package-smoke.mjs", ["cursor"], true],
    ["scripts/ci/qoder/qoder-npm-package-smoke.mjs", [], true],
    ["scripts/ci/antigravity/antigravity-npm-package-smoke.mjs", [], true],
    ["scripts/ci/pi/pi-npm-package-smoke.mjs", [], true],
    ["scripts/ci/platform/platform.test.mjs", [], false],
    ["scripts/ci/shared/acceptance-result.test.mjs", [], false],
    ["packages/ts/memorax-code-cursor-adapter/test/config.test.mjs", [], false],
    ["packages/npm/memorax-code/test/fixture.mjs", [], false],
  ]) {
    const scope = selectClients({ changed: [file], files: [...Object.keys(FILES), file], read: (path) => FILES[path] ?? "", workflow: WORKFLOW_TEXT });
    assert.deepEqual(scope.clients, clients, file);
    assert.equal(scope.platform, platform, file);
  }
});

test("radar-only code and workflow changes do not select PR native or platform matrices", () => {
  for (const file of [".github/workflows/compat-radar.yml", "scripts/ci/shared/compat-radar-plan.mjs", "scripts/ci/shared/compat-radar-issues.test.mjs",
    "scripts/ci/codebuddy-workbuddy/workbuddy-macos-static-check.mjs", "scripts/ci/codebuddy-workbuddy/workbuddy-macos-static-check.test.mjs"]) {
    const scope = selectClients({ changed: [file], files: [...Object.keys(FILES), file], read: (path) => FILES[path] ?? "", workflow: WORKFLOW_TEXT });
    assert.deepEqual(scope.clients, [], file); assert.equal(scope.platform, false, file);
  }
  for (const file of ["scripts/ci/shared/native-profile.mjs", "scripts/ci/shared/native-install-runner.mjs", "scripts/ci/shared/isolated-process-support.mjs"]) {
    const scope = selectClients({ changed: [file], files: [...Object.keys(FILES), file], read: (path) => FILES[path] ?? "", workflow: WORKFLOW_TEXT });
    assert.deepEqual(scope.clients, CLIENTS, file); assert.equal(scope.platform, true, file);
  }
});

test("active transitions select only lifecycle/ownership and worker bridge changes, not ordinary probe work", () => {
  for (const file of [
    ...["package-transition", "package-update", "automatic-update", "update-diagnostics"].map((name) => `packages/npm/memorax-code/lib/${name}.mjs`),
    "packages/ts/memorax-code-backend/src/lifecycle/orchestrator.ts",
    ...["codex", "claude", "codebuddy"].map((client) => `packages/ts/memorax-code-${client}-adapter/src/config.mjs`),
    "packages/ts/memorax-code-opencode-adapter/src/plugin-install.mjs",
    ...["codex", "claude", "opencode", "codebuddy"].map((client) => `packages/ts/memorax-code-backend/src/clients/${client}/lifecycle.ts`),
    "packages/ts/memorax-code-codex-adapter/hooks/repo-memory-job.mjs",
    "packages/ts/memorax-code-adapter-common/src/repo-memory/repo-memory-job-worker.mjs",
    "packages/ts/memorax-code-opencode-adapter/src/repo-memory-server-runner.mjs",
    "scripts/ci/shared/active-client-transition-check.mjs", "scripts/ci/shared/installed-transition-support.mjs",
    "scripts/ci/shared/candidate-registry.mjs", "packages/unknown/shared.mjs",
  ]) assert.equal(synthetic([file]).activeTransition, true, file);
  for (const file of ["README.md", "docs/guide.md", "scripts/ci/shared/native-scope.test.mjs", "scripts/ci/package.json",
    "scripts/ci/platform/platform-lifecycle.mjs", "scripts/ci/shared/acceptance-result.mjs", "scripts/ci/shared/macos-serial-l2.mjs",
    "scripts/ci/shared/l2-plan.mjs",
    "scripts/ci/shared/compat-radar-plan.mjs", "packages/ts/memorax-code-opencode-adapter/src/plugin.mjs",
    "packages/ts/memorax-code-backend/src/clients/codex/native-reader.ts",
    "packages/ts/memorax-code-dsh-adapter/src/index.mjs",
  ]) assert.equal(synthetic([file]).activeTransition, false, file);
});

test("transition checker and shared installation helpers select CLI owners without desktop matrices", () => {
  for (const file of ["scripts/ci/shared/active-client-transition-check.mjs", "scripts/ci/shared/installed-transition-support.mjs", "scripts/ci/shared/candidate-registry.mjs"]) {
    const scope = synthetic([file]);
    assert.deepEqual(scope.clients, ["codex", "opencode", "claude", "codebuddy"], file);
    assert.equal(scope.activeTransition, true, file);
    assert.equal(scope.platform, true, file);
  }
});
