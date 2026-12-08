// A profile-aware installer; real client behavior stays in the existing suites.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, assertNoOwnedProcesses, assertPortFree, terminate, requireCheck } from "./isolated-process-support.mjs";
import { downloadNpm } from "./npm-download.mjs";
import { parseNativeProfile, removeNativeFixture } from "./native-profile.mjs";
import { writeNativeReport } from "./native-acceptance-report.mjs";
import { downloadNativeClient } from "./native-client-download.mjs";
import { appendLedger, createEvidenceRecorder, finalizeLedger, NPM_CLIENTS, phaseLedger, planLedger } from "./ci-evidence.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
// Probe executes these native/permission suites without lifecycle or PTY work.
// Full delegates to the legacy wrappers and verifies the same native receipts.
export function nativeSuites(client, { includeRepoMemory = false } = {}) {
  const folder = ["codebuddy", "workbuddy"].includes(client) ? "codebuddy-workbuddy" : client;
  const permissionClient = client === "workbuddy" ? "codebuddy" : client;
  return [
    { path: `scripts/ci/${folder}/${client}-native-check.mjs`, name: `${client}-native-check`, version: !["codex", "opencode"].includes(client) },
    { path: `scripts/ci/${folder}/${permissionClient}-permissions-check.mjs`, name: `${permissionClient}-permissions-check`, version: !["codex", "opencode"].includes(client), client: permissionClient === "codebuddy" },
    ...(includeRepoMemory && ["codebuddy", "workbuddy"].includes(client) ? [{ path: "scripts/ci/codebuddy-workbuddy/codebuddy-background-check.mjs", name: "codebuddy-background-check", version: true, client: true, background: true }] : []),
  ];
}
export async function provisionOpenCode(context, env, { platform = process.platform, download = downloadNpm,
  summaryPath = process.env.GITHUB_STEP_SUMMARY } = {}) {
  const paths = platform === "win32" ? win32 : posix;
  await download(["install", "--prefix", paths.join(context.root, "tools"), "--no-audit", "--no-fund", "@vscode/ripgrep@1.18.0"],
    { env, cwd: env.HOME, operation: "native-ripgrep", summaryPath, start: context.start });
  const { stdout } = await context.run(process.execPath, ["-e", "process.stdout.write(require(process.argv[1]).rgPath)",
    paths.join(context.root, "tools/node_modules/@vscode/ripgrep")], { env });
  env.PATH = paths.dirname(stdout) + paths.delimiter + env.PATH;
  await context.run(stdout, ["--version"], { env });
  return paths.join(context.prefix, platform === "win32" ? "node_modules/opencode-ai/bin/opencode.exe" : "bin/opencode");
}

export async function confirmSuiteCleanup(receipts, startedSuites) {
  for (const name of startedSuites) {
    try {
      if (JSON.parse(await readFile(join(receipts, `${name}.json`), "utf8")).cleanupConfirmed !== true) return false;
    } catch { return false; }
  }
  return true;
}

export async function runInstall(client, args) {
  const options = parseNativeProfile(args);
  const reportPath = options.reportPath ?? (options.profile === "probe"
    ? join(process.env.RUNNER_TEMP ?? tmpdir(), "native-acceptance", `${client}.json`) : undefined);
  const target = options.positional[2] === "workbuddy" ? "workbuddy" : client;
  const started = Date.now();
  if (reportPath) writeNativeReport(reportPath, { target, profile: options.profile, expectedVersion: options.positional[1],
    firstFailure: { stage: "initialization", code: "NATIVE_NOT_COMPLETED", message: "Check did not run." }, durationMs: 0 }, process.env);
  try { return await install(client, { ...options, reportPath }); }
  catch (error) {
    if (reportPath) writeNativeReport(reportPath, { target, profile: options.profile, expectedVersion: options.positional[1],
      firstFailure: { stage: "initialization", code: /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code ?? "") ? error.code : "NATIVE_INITIALIZATION_FAILED",
        message: "Check failed." }, durationMs: Date.now() - started }, process.env);
    throw error;
  }
}
async function install(client, options) {
  requireCheck(Object.hasOwn(NPM_CLIENTS, client), "NATIVE_CLIENT_INVALID");
  const { profile, includeRepoMemory, reportPath } = options;
  const [directory, version, bundled, bundledCommand] = options.positional;
  requireCheck([2, 4].includes(options.positional.length) && /^\d+\.\d+\.\d+$/.test(version ?? "")
    && (options.positional.length !== 4 || (client === "codebuddy" && bundled === "workbuddy")), "NATIVE_ARGUMENTS_INVALID");
  const target = bundled === "workbuddy" ? "workbuddy" : client;
  const files = (await readdir(directory)).filter((file) => /^memorax-memorax-code-.+\.tgz$/.test(file));
  requireCheck(files.length === 1, "NATIVE_TARBALL_NOT_UNIQUE");
  const tarball = resolve(directory, files[0]);
  const digest = createHash("sha256").update(await readFile(tarball)).digest("hex");
  if (process.env.PACKAGE_SHA256) requireCheck(digest === process.env.PACKAGE_SHA256, "NATIVE_PACKAGE_IDENTITY_MISMATCH");
  const reportEnv = { ...process.env, PACKAGE_SHA256: digest };
  const root = await realpath(await mkdtemp(join(tmpdir(), "memorax-native-profile-")));
  const context = await createContext(root, { asciiPaths: true }), receipts = join(root, "receipts"), started = Date.now();
  try { if (process.env.MEMORAX_CI_EVIDENCE_DIR) await mkdir(process.env.MEMORAX_CI_EVIDENCE_DIR, { recursive: true, mode: 0o700 }); }
  catch { /* Evidence persistence never replaces the native result. */ }
  const evidence = createEvidenceRecorder({ suite: "native-profile-install", client: target });
  const planned = nativeSuites(target, options).map((suite) => suite.name);
  const ledger = (action) => {
    if (profile !== "probe" || !process.env.MEMORAX_CI_EVIDENCE_DIR) return;
    try { action(process.env.MEMORAX_CI_EVIDENCE_DIR); } catch { evidence.issue("LEDGER_WRITE_FAILED"); }
  };
  ledger((directory) => { planLedger(directory, planned); phaseLedger(directory, "setup"); });
  const checks = [], startedSuites = new Set();
  let stage = "install", firstFailure = null, actualVersion = null, cleanupConfirmed = false;
  const env = context.env;
  env.GITHUB_ACTIONS = process.env.GITHUB_ACTIONS ?? "false";
  env.MEMORAX_NATIVE_PROFILE = profile;
  env.MEMORAX_NATIVE_SUITE_RESULT_DIR = receipts;
  env.MEMORAX_CI_EVIDENCE_DIR = process.env.MEMORAX_CI_EVIDENCE_DIR ?? "";
  if (process.env.GITHUB_STEP_SUMMARY) env.GITHUB_STEP_SUMMARY = process.env.GITHUB_STEP_SUMMARY;
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1"; env.DISABLE_AUTOUPDATER = "1";
  // Suites construct their own complete isolated client environment. Never pass
  // the platform fixture's disabled-client switches into a legacy full wrapper.
  const suiteEnv = { ...env, MEMORAX_CODE_TEST_NPM_CACHE: env.npm_config_cache };
  for (const key of Object.keys(suiteEnv)) if (/^MEMORAX_CODE_(?:SKIP_|.*_(?:COMMAND|ENSURE_BACKEND|TRACE_ENABLED)$)/.test(key)) delete suiteEnv[key];
  async function checked(name, action) {
    stage = name; const time = Date.now();
    evidence.observe("stage", { name, status: "STARTED" });
    try { await action(); evidence.observe(name, { status: "PASS" }); checks.push({ stage: name, status: "passed", durationMs: Date.now() - time, code: "OK" }); }
    catch (error) { evidence.observe(name, { status: "FAIL" }); checks.push({ stage: name, status: "failed", durationMs: Date.now() - time, code: "NATIVE_STAGE_FAILED" }); throw error; }
  }
  try {
    if (profile === "full") {
      for (const name of planned) startedSuites.add(name);
      const folder = client === "codebuddy" ? "codebuddy-workbuddy" : client;
      const wrapper = join(repository, `scripts/ci/${folder}/${client}-install-check.${process.platform === "win32" ? "ps1" : "sh"}`);
      const parameters = process.platform === "win32" ? ["-NoProfile", "-File", wrapper, "-TarballDirectory", resolve(directory),
        `-${{ codex: "Codex", claude: "Claude", opencode: "OpenCode", codebuddy: "CodeBuddy" }[client]}Version`, version,
        ...(target === "workbuddy" ? ["-Client", "workbuddy", "-WorkBuddyCommand", resolve(bundledCommand)] : [])]
        : [wrapper, ...options.positional.map((value, index) => index === 0 ? resolve(value) : value)];
      await checked("full_suites", () => context.run(process.platform === "win32" ? join(process.env.ProgramFiles ?? "C:\\Program Files", "PowerShell/7/pwsh.exe") : "/bin/bash", parameters,
        { env: suiteEnv, timeoutMs: 40 * 60_000 }));
    } else {
      await checked("install", async () => {
        await writeFile(join(context.prefix, ".memorax-code-ci-owned"), "native-profile\n").catch(async (error) => {
          if (error.code !== "ENOENT") throw error; await mkdir(context.prefix, { recursive: true });
          await writeFile(join(context.prefix, ".memorax-code-ci-owned"), "native-profile\n");
        });
        const clientTarball = target === "workbuddy" ? null : await downloadNativeClient(client, version, join(root, "client.tgz"),
          { integrity: process.env.CLIENT_INTEGRITY, shasum: process.env.CLIENT_SHASUM });
        await downloadNpm(["install", "--global", "--prefix", context.prefix, "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/",
          ...(clientTarball ? [clientTarball] : []), tarball],
        { env: suiteEnv, cwd: env.HOME, operation: "native-install", summaryPath: process.env.GITHUB_STEP_SUMMARY, start: context.start });
        requireCheck(!existsSync(join(env.MEMORAX_CODE_HOME, "config.toml")) && !existsSync(context.statePath()), "NATIVE_INSTALL_SIDE_EFFECT");
      });
      let command = target === "workbuddy" ? resolve(bundledCommand)
        : join(context.prefix, process.platform === "win32" ? `${client}.cmd` : `bin/${client}`);
      if (client === "opencode") {
        command = await provisionOpenCode(context, suiteEnv);
      }
      for (const suite of nativeSuites(target, options)) await checked(suite.name.replaceAll("-", "_"), async () => {
        const params = [join(repository, suite.path), context.packageRoot, command, ...(suite.version ? [version] : []), ...(suite.client ? [target] : []),
          ...(suite.background ? [] : ["--profile", "probe", ...(includeRepoMemory && suite.name === `${target}-native-check` ? ["--include-repo-memory"] : [])])];
        ledger((directory) => { phaseLedger(directory, "suites"); appendLedger(directory, "start", suite.name); });
        startedSuites.add(suite.name);
        const result = await context.run(process.execPath, params, { env: suiteEnv, timeoutMs: 12 * 60_000, allowFailure: true });
        // Forward only the fixed, content-free cleanup warning, never raw native output.
        for (const line of result.stderr.split(/\r?\n/)) {
          if (/^::warning::Ephemeral native fixture removal returned (ENOTEMPTY|EBUSY); process and port cleanup was confirmed\.$/.test(line)) console.warn(line);
        }
        ledger((directory) => appendLedger(directory, "end", suite.name, result.code ?? 1));
        if (result.code !== 0 || result.signal || result.timedOut) {
          const receipt = await readFile(join(receipts, `${suite.name}.json`), "utf8").then(JSON.parse).catch(() => null);
          if (receipt) console.error(JSON.stringify({ suite: suite.name, code: receipt.code, stage: receipt.stage ?? null,
            observedModelRequests: receipt.observedModelRequests ?? null, observedMemoryRequests: receipt.observedMemoryRequests ?? null,
            receiverErrors: receipt.receiverErrors ?? [] }));
          requireCheck(false, /^[A-Z][A-Z0-9_]{0,95}$/.test(receipt?.code ?? "") ? receipt.code : "NATIVE_SUITE_FAILED");
        }
      });
    }
    for (const suite of nativeSuites(target, options)) {
      const receipt = JSON.parse(await readFile(join(receipts, `${suite.name}.json`), "utf8"));
      requireCheck(receipt.status === "PASS" && receipt.cleanupConfirmed === true, "NATIVE_SUITE_NOT_CONFIRMED");
      if (suite.name === `${target}-native-check`) actualVersion = receipt.actualVersion;
    }
    requireCheck(actualVersion === version, "NATIVE_VERSION_MISMATCH");
  } catch (error) {
    firstFailure = { stage, code: /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code ?? "") ? error.code : "NATIVE_CHECK_FAILED", message: "Check failed." };
  } finally {
    const errors = [];
    ledger((directory) => phaseLedger(directory, "cleanup"));
    // A crashed or interrupted native suite has no proof of its own listener
    // cleanup, even if the outer process group subsequently disappears.
    // A later suite that was never spawned owns no processes. A functional
    // failure in an earlier suite may continue the serial plan only when every
    // suite actually started has independently confirmed its cleanup.
    if (!await confirmSuiteCleanup(receipts, startedSuites)) errors.push("suite_cleanup_unconfirmed");
    for (const child of context.children) try { await terminate(child); } catch { errors.push("process"); }
    try { await assertNoOwnedProcesses(context); } catch { errors.push("process_scan"); }
    for (const port of context.ports) try { await assertPortFree(port); } catch { errors.push("port"); }
    // Each completed suite must independently confirm its Backend/listeners.
    try { await removeNativeFixture(root, { profile: errors.length ? "full" : profile }); } catch { errors.push("directory"); }
    cleanupConfirmed = errors.length === 0;
    if (!cleanupConfirmed) firstFailure ??= { stage: "cleanup", code: "CLEANUP_UNCONFIRMED", message: "Cleanup could not be confirmed." };
    ledger((directory) => finalizeLedger(directory, planned));
    evidence.finish({ testOutcome: firstFailure ? "FAIL" : "PASS", ...(firstFailure ? { failure: firstFailure } : {}) });
    if (reportPath) writeNativeReport(reportPath, { target, profile, expectedVersion: version, actualVersion,
      checks, cleanupConfirmed, firstFailure, durationMs: Date.now() - started, includeRepoMemory }, reportEnv);
  }
  return firstFailure ? 1 : 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await runInstall(process.argv[2], process.argv.slice(3)); }
  catch { console.error("NATIVE_PROFILE_OR_REPORT_INVALID"); process.exitCode = 1; }
}
