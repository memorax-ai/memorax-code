#!/usr/bin/env node
// Consume one immutable candidate. Raw subprocess output and synthetic state
// stay in the disposable fixture, never in the uploaded acceptance report.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateExpected, validateReport } from "../shared/acceptance-result.mjs";
import { assertNoOwnedProcesses, assertPortFree, createContext, OS, removeFixture, requireCheck, terminate } from "./platform-support.mjs";
import { sourceFromEnv } from "./platform-plan.mjs";
import { prepareCandidateDependencies, checkInstall, checkShims, checkInstalledPackage, checkCliContracts, checkDeletedCwd, checkLegacyConfig, checkSetup, checkLifecycle, checkInstalledE2E,
  checkFaultRecovery, checkInterruptedInstall, checkContention, checkWindows, checkUninstall, registry, stop } from "./platform-lifecycle.mjs";
import { checkSqlite, checkJsonl } from "./platform-storage.mjs";
import { checkHooks } from "./platform-hooks.mjs";

export async function cleanupPlatform(context, report, { closeRegistry, stopBackend = stop } = {}) {
  const errors = [];
  const attempt = async (stage, operation) => {
    try { await operation(); } catch (error) { errors.push({ stage, error }); }
  };
  if (closeRegistry) await attempt("registry", closeRegistry);
  if (existsSync(context.entrypoint) && existsSync(context.statePath())) await attempt("stop", () => stopBackend(context));
  for (const child of context.children) await attempt("process_group", () => terminate(child));
  for (const port of context.ports) await attempt("port", () => assertPortFree(port));
  await attempt("process_inventory", () => assertNoOwnedProcesses(context));
  await attempt("directory", () => removeFixture(context.root));
  report.cleanupConfirmed = errors.length === 0;
  if (!report.cleanupConfirmed) {
    report.status = "failed";
    report.firstFailure ??= { stage: "cleanup", code: "PLATFORM_CLEANUP_UNCONFIRMED", message: "Cleanup could not be confirmed." };
  }
  return errors;
}

export function parseOptions(args, env = process.env) {
  const flags = {};
  for (let index = 0; index < args.length; index += 2) {
    requireCheck(["--tarball", "--output"].includes(args[index]) && args[index + 1] && !flags[args[index]], "PLATFORM_ARGUMENTS_INVALID");
    flags[args[index]] = args[index + 1];
  }
  requireCheck(flags["--tarball"] && flags["--output"], "PLATFORM_ARGUMENTS_INVALID");
  const os = env.ACCEPTANCE_OS ?? process.platform;
  requireCheck(os === process.platform || os === OS[process.platform], "PLATFORM_OS_MISMATCH");
  const unit = { layer: "L1", target: "platform", os, node: process.versions.node,
    channel: "candidate", profile: "platform", expectedVersion: env.PACKAGE_VERSION };
  const source = sourceFromEnv(env);
  validateExpected({ schemaVersion: 1, ...source, units: [unit] });
  return { tarball: resolve(flags["--tarball"]), output: resolve(flags["--output"]), expectedVersion: unit.expectedVersion, unit, source };
}
export async function runPlatform(options) {
  const started = Date.now();
  const report = { schemaVersion: 1, ...options.unit, ...options.source, actualVersion: null, status: "not_run", cleanupConfirmed: false,
    firstFailure: { stage: "initialization", code: "PLATFORM_NOT_RUN", message: "Check did not run." }, durationMs: 0, checks: [] };
  await mkdir(dirname(options.output), { recursive: true });
  const save = async () => { report.durationMs = Date.now() - started; validateReport(report); await writeFile(options.output, `${JSON.stringify(report, null, 2)}\n`); };
  await save();
  const root = await mkdtemp(resolve(tmpdir(), "memorax-platform-"));
  const context = await createContext(root);
  // Imports of installed adapters and their default-home resolution use the
  // same isolated environment as subprocesses. This entrypoint is its own process.
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, context.env);
  context.completed = new Set();
  context.check = async (stage, operation) => {
    const start = Date.now();
    try {
      const result = await operation();
      context.completed.add(stage);
      report.checks.push({ stage, status: "passed", durationMs: Date.now() - start, code: typeof result === "string" && /^[A-Z_]+$/.test(result) ? result : "CHECK_PASSED" });
    } catch (error) {
      const messageCode = error.message?.split("\n")[0];
      const diagnostic = /^[A-Z][A-Z0-9_]{0,95}$/.test(messageCode ?? "") ? messageCode : error.code;
      const code = typeof diagnostic === "string" && /^[A-Z][A-Z0-9_]{0,95}$/.test(diagnostic) ? diagnostic : "PLATFORM_CHECK_FAILED";
      report.checks.push({ stage, status: "failed", durationMs: Date.now() - start, code });
      report.firstFailure = { stage, code, message: "Check failed." }; report.status = "failed";
      throw error;
    } finally {
      await save();
      const item = report.checks.at(-1);
      console.log(`${item.stage}: ${item.status} (${item.durationMs} ms; ${item.code})`);
    }
  };
  let closeRegistry;
  try {
    await context.check("candidate_identity", async () => {
      const actual = createHash("sha256").update(await readFile(options.tarball)).digest("hex");
      requireCheck(actual === options.source.packageSha256, "PACKAGE_SHA256_MISMATCH");
      // npm consumes only the hash-verified artifact; installed identity is
      // checked before any product command is run.
    });
    await context.check("candidate_dependencies", () => prepareCandidateDependencies(context, options));
    await context.check("fresh_install_no_side_effects", async () => { report.actualVersion = await checkInstall(context, options); });
    await context.check("bin_shims", () => checkShims(context));
    await context.check("installed_cli_contracts", () => checkCliContracts(context, options));
    if (process.platform !== "win32") await context.check("update_deleted_cwd", () => checkDeletedCwd(context, options));
    await checkInstalledPackage(context);
    await context.check("stopped_legacy_config", () => checkLegacyConfig(context, options));
    await context.check("interactive_setup_and_cancellation", () => checkSetup(context));
    await context.check("backend_lifecycle_and_reinstall", () => checkLifecycle(context, options));
    await checkInstalledE2E(context);
    await context.check("sqlite_wal_and_native_paths", () => checkSqlite(context));
    await context.check("jsonl_partial_write", () => checkJsonl(context));
    closeRegistry = await registry(context, options);
    await context.check("postinstall_failure_recovery", () => checkFaultRecovery(context));
    await context.check("interrupted_install_recovery", () => checkInterruptedInstall(context, options));
    await context.check("file_and_cwd_handle_contention", () => checkContention(context));
    await closeRegistry(); closeRegistry = undefined;
    await checkHooks(context);
    await checkWindows(context, options);
    if (process.platform !== "win32") await context.check("state_handle_uninstall", () => checkUninstall(context));
    report.status = "passed"; report.firstFailure = null;
  } catch {
    if (report.status !== "failed") { report.status = "failed"; report.firstFailure = { stage: "orchestration", code: "PLATFORM_ORCHESTRATION_FAILED", message: "Check failed." }; }
  } finally {
    const cleanupStarted = Date.now();
    await cleanupPlatform(context, report, { closeRegistry });
    const cleanup = { stage: "cleanup", status: report.cleanupConfirmed ? "passed" : "failed", durationMs: Date.now() - cleanupStarted,
      code: report.cleanupConfirmed ? "CLEANUP_CONFIRMED" : "PLATFORM_CLEANUP_UNCONFIRMED" };
    report.checks.push(cleanup);
    await save();
    console.log(`${cleanup.stage}: ${cleanup.status} (${cleanup.durationMs} ms; ${cleanup.code})`);
  }
  return report;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { const report = await runPlatform(parseOptions(process.argv.slice(2))); process.exitCode = report.status === "passed" && report.cleanupConfirmed ? 0 : 1; }
  catch { console.error("PLATFORM_INITIALIZATION_OR_REPORT_FAILED"); process.exitCode = 1; }
}
