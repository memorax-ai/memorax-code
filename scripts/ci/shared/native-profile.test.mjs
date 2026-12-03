import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { join, posix, win32 } from "node:path";
import { parseNativeProfile, removeNativeFixture, assertReferenceContent, nativeToolJson } from "./native-profile.mjs";
import { confirmSuiteCleanup, nativeSuites, provisionOpenCode } from "./native-install-runner.mjs";
import { nativeReport } from "./native-acceptance-report.mjs";

test("profiles default to full, strip optional inputs and reject unknown or ambiguous choices before installing", () => {
  assert.equal(parseNativeProfile(["packages", "1.2.3"], {}).profile, "full");
  assert.deepEqual(parseNativeProfile(["packages", "1.2.3", "--profile", "probe", "--include-repo-memory", "--report", "report.json"], {}),
    { positional: ["packages", "1.2.3"], profile: "probe", includeRepoMemory: true, reportPath: "report.json" });
  assert.equal(parseNativeProfile([], { MEMORAX_ACCEPTANCE_REPORT_PATH: "report.json" }).reportPath, "report.json");
  for (const args of [["--profile", "typo"], ["--profile"], ["--include-repo-memory"], ["--profile", "probe", "--profile", "full"], ["--unknown"]]) {
    assert.throws(() => parseNativeProfile(args, {}), /NATIVE_PROFILE/);
  }
  for (const client of ["codex", "claude", "opencode", "codebuddy"]) {
    const folder = client === "codebuddy" ? "codebuddy-workbuddy" : client;
    const script = `scripts/ci/${folder}/${client}-install-check`;
    const result = spawnSync("bash", [`${script}.sh`, "not-a-package", "1.2.3", "--profile", "typo"], { encoding: "utf8" });
    assert.notEqual(result.status, 0, client);
    assert.match(result.stderr, /NATIVE_PROFILE_OR_REPORT_INVALID/, client);
    assert.match(readFileSync(`${script}.ps1`, "utf8"), /ValidateSet\('full', 'probe'\)/);
  }
});
test("probe suites retain real native and permission paths but never lifecycle or PTY", () => {
  for (const client of ["codex", "claude", "opencode", "codebuddy", "workbuddy"]) {
    const suites = nativeSuites(client);
    assert.equal(suites.length, 2);
    assert.ok(suites.some((suite) => suite.path.endsWith(`${client}-native-check.mjs`)));
    assert.ok(suites.some((suite) => suite.path.endsWith("permissions-check.mjs")));
    assert.ok(suites.every((suite) => !/install-smoke|interruption|lifecycle|pty/.test(suite.path)));
  }
  assert.equal(nativeSuites("workbuddy", { includeRepoMemory: true }).at(-1).name, "codebuddy-background-check");
});
test("only ephemeral probe directory contention may warn; all other cleanup errors fail", async () => {
  const warnings = [], remove = async () => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); };
  await removeNativeFixture("owned", { profile: "probe", env: { GITHUB_ACTIONS: "true" }, remove, warn: (line) => warnings.push(line) });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /::warning::/);
  for (const [profile, env] of [["full", { GITHUB_ACTIONS: "true" }], ["probe", {}]]) {
    await assert.rejects(removeNativeFixture("owned", { profile, env, remove }), { code: "EBUSY" });
  }
  await assert.rejects(removeNativeFixture("owned", { profile: "probe", env: { GITHUB_ACTIONS: "true" }, remove: async () => { throw { code: "EPERM" }; } }), { code: "EPERM" });
});
test("native Skill verification requires content and JSON, not third-party line or echo decoration", () => {
  assertReferenceContent("1→ # Skill\n2→ Search and Add", "# Skill\nSearch and Add");
  assertReferenceContent("    1\t# Skill\n    2\t  --memory 'Indented line.' \\\n", "# Skill\n  --memory 'Indented line.' \\");
  assertReferenceContent("    1→# Skill\n    2→  --memory 'Indented line.' \\\n", "# Skill\n  --memory 'Indented line.' \\");
  assertReferenceContent("# Skill\nSearch and Add", "# Skill\nSearch and Add");
  assert.throws(() => assertReferenceContent("# Skill", "# Skill\nSearch and Add"));
  assert.throws(() => assertReferenceContent("    1\t# Skill\n    2\t --memory 'Indented line.' \\", "# Skill\n  --memory 'Indented line.' \\"));
  assert.deepEqual(nativeToolJson('tool wrapper\n{"ok":true,"nested":{"v":"}"}}\n<reminder>{ignored}</reminder>'), { ok: true, nested: { v: "}" } });
  assert.throws(() => nativeToolJson("not JSON"), { nativeCode: "NATIVE_SKILL_RESULT_JSON_MISSING" });
  assert.throws(() => nativeToolJson("{broken json}"), { nativeCode: "NATIVE_SKILL_RESULT_JSON_INVALID" });
});
test("unified native reports preserve frozen provenance and never count unconfirmed cleanup as passed", () => {
  const env = { CANDIDATE_SHA: "a".repeat(40), PACKAGE_SHA256: "b".repeat(64), PACKAGE_ARTIFACT_NAME: "candidate", GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1", PLUGIN_SOURCE: "main", ACCEPTANCE_OS: "ubuntu-24.04", ACCEPTANCE_LAYER: "L3", ACCEPTANCE_CHANNEL: "latest" };
  const input = { target: "codex", profile: "probe", expectedVersion: "1.2.3", actualVersion: "1.2.3", durationMs: 2,
    checks: [{ stage: "native", status: "passed", durationMs: 1, code: "OK" }], cleanupConfirmed: true, includeRepoMemory: true };
  const passed = nativeReport(input, env);
  assert.equal(passed.status, "passed"); assert.equal(passed.repoMemoryIncluded, true); assert.equal(passed.pluginSource, "main");
  assert.equal(nativeReport({ ...input, cleanupConfirmed: false }, env).status, "failed");
});


for (const platform of ["linux", "darwin", "win32"]) test(`OpenCode provisions and executes pinned ripgrep on ${platform}`, async () => {
  const paths = platform === "win32" ? win32 : posix;
  const root = platform === "win32" ? "C:\\isolated" : "/isolated";
  const rg = paths.join(root, "tools/node_modules/@vscode/ripgrep/bin", platform === "win32" ? "rg.exe" : "rg");
  const calls = [], env = { HOME: paths.join(root, "home"), PATH: "original" };
  const context = { root, prefix: paths.join(root, "prefix"), start() {}, async run(file, args, options) {
    calls.push({ file, args, path: options.env.PATH });
    return { stdout: args[0] === "-e" ? rg : "ripgrep 14.1.0", code: 0 };
  } };
  const command = await provisionOpenCode(context, env, { platform, download: async (args, options) => {
    assert.deepEqual(args, ["install", "--prefix", paths.join(root, "tools"), "--no-audit", "--no-fund", "@vscode/ripgrep@1.18.0"]);
    assert.equal(options.env, env); assert.equal(options.cwd, env.HOME); assert.equal(options.start, context.start);
  } });
  assert.equal(calls.length, 2); assert.equal(calls[0].file, process.execPath);
  assert.equal(calls[0].args.at(-1), paths.join(root, "tools/node_modules/@vscode/ripgrep"));
  assert.deepEqual(calls[1], { file: rg, args: ["--version"], path: paths.dirname(rg) + paths.delimiter + "original" });
  assert.equal(command, paths.join(context.prefix, platform === "win32" ? "node_modules/opencode-ai/bin/opencode.exe" : "bin/opencode"));
  context.run = async () => { throw new Error("RG_UNAVAILABLE"); };
  await assert.rejects(provisionOpenCode(context, env, { platform, download: async () => {} }), /RG_UNAVAILABLE/);
});

test("Codex and Claude native summaries retain the same profile-aware memory breakdown", () => {
  for (const client of ["codex", "claude"]) {
    const source = readFileSync(`scripts/ci/${client}/${client}-native-check.mjs`, "utf8");
    assert.match(source, /report.memoryRequests = \{ automaticAdd: expectedTurns.length, explicitAdd: profile === "probe" \? 1 : 2, explicitSearch: profile === "probe" \? 1 : 3 \}/);
  }
});

test("functional failure cleanup considers every started suite, not unexecuted later suites", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-cleanup-receipts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "codex-native-check.json"), JSON.stringify({ status: "FAIL", cleanupConfirmed: true }));
  assert.equal(await confirmSuiteCleanup(root, ["codex-native-check"]), true);
  assert.equal(await confirmSuiteCleanup(root, ["codex-native-check", "codex-permissions-check"]), false);
  await writeFile(join(root, "codex-native-check.json"), JSON.stringify({ status: "FAIL", cleanupConfirmed: false }));
  assert.equal(await confirmSuiteCleanup(root, ["codex-native-check"]), false);
});

test("probe initialization failure still persists a failed unified report", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-initialization-report-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "report.json");
  const result = spawnSync(process.execPath, ["scripts/ci/shared/native-install-runner.mjs", "codex", join(root, "absent"), "1.2.3", "--profile", "probe", "--report", path],
    { env: { ...process.env, CANDIDATE_SHA: "a".repeat(40), PACKAGE_SHA256: "b".repeat(64), PACKAGE_ARTIFACT_NAME: "candidate",
      ACCEPTANCE_RUN_ID: "123", ACCEPTANCE_ATTEMPT: "1", ACCEPTANCE_OS: "macos-15", ACCEPTANCE_CHANNEL: "accepted" }, encoding: "utf8" });
  assert.equal(result.status, 1);
  const report = JSON.parse(await readFile(path, "utf8"));
  assert.equal(report.status, "failed"); assert.equal(report.cleanupConfirmed, false);
  assert.equal(report.firstFailure.stage, "initialization"); assert.equal(report.attempt, 1);
  assert.equal(report.candidateSha, "a".repeat(40));
});
