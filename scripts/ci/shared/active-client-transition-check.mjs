import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_CLIENTS } from "./client-acceptance.mjs";
import { alive, assertPortFree, createContext, OS, readJson, requireCheck, waitForExit } from "./isolated-process-support.mjs";
import { assertPreservedState, cleanupTransition, installTransitionClient, preservedState, readyTransition,
  setupTransition, verifyTransitionClient, verifyTransitionReplacement } from "./installed-transition-support.mjs";
import { candidateRegistry } from "./candidate-registry.mjs";
import { downloadNpm } from "./npm-download.mjs";
import { writeNativeReport } from "./native-acceptance-report.mjs";
import { removeNativeFixture } from "./native-profile.mjs";

export function parseActiveTransitionArgs(args) {
  const values = {};
  for (let i = 0; i < args.length; i += 2) {
    requireCheck(["--client", "--client-version", "--tarball", "--report"].includes(args[i])
      && args[i + 1] && !values[args[i]], "ACTIVE_TRANSITION_ARGUMENTS_INVALID");
    values[args[i]] = args[i + 1];
  }
  requireCheck(CLI_CLIENTS.includes(values["--client"]) && /^\d+\.\d+\.\d+$/.test(values["--client-version"] ?? "")
    && values["--tarball"] && values["--report"], "ACTIVE_TRANSITION_ARGUMENTS_INVALID");
  return { client: values["--client"], clientVersion: values["--client-version"],
    tarball: resolve(values["--tarball"]), reportPath: resolve(values["--report"]) };
}

export async function stopActiveIntegration(context, client, saved) {
  const before = await readyTransition(context, client);
  const stopped = JSON.parse((await context.product(["stop", "--clients", client, "--json"], { timeoutMs: 90000 })).stdout);
  requireCheck(stopped.ok === true && stopped.backend?.ok === true, "ACTIVE_TRANSITION_STOP_FAILED");
  requireCheck(stopped[`${client}Adapter`]?.ok === true && stopped[`${client}Adapter`]?.enabled === false,
    "ACTIVE_TRANSITION_ADAPTER_NOT_DISABLED");
  await waitForExit(before.pid);
  requireCheck(!existsSync(context.statePath()), "ACTIVE_TRANSITION_PID_STATE_RETAINED");
  await assertPortFree(context.port);
  // A stopped Backend makes overall status fail. The independent adapter reader
  // must still confirm disablement, without recovering the Backend.
  const status = JSON.parse((await context.product(["status", "--clients", client, "--json"], { allowFailure: true })).stdout);
  requireCheck(status.backend?.ok === false && status[`${client}Adapter`]?.ok === true
    && status[`${client}Adapter`]?.enabled === false, "ACTIVE_TRANSITION_STOP_NOT_CONFIRMED");
  requireCheck(!existsSync(context.statePath()), "ACTIVE_TRANSITION_PID_STATE_RETAINED");
  await assertPortFree(context.port);
  await assertPreservedState(context, saved);
}

export async function updateActiveIntegration(context, options, saved) {
  const started = JSON.parse((await context.product(["start", "--clients", options.client, "--json"], { timeoutMs: 180000 })).stdout);
  requireCheck(started.ok === true && started.backend?.ok === true, "ACTIVE_TRANSITION_START_FAILED");
  const before = await readyTransition(context, options.client);
  await context.product(["update", "--latest", "--force"], { timeoutMs: 300000 });
  await verifyTransitionReplacement(context, options, before, saved);
}

// This explicitly synthetic foreground sentinel is fixture-owned. It is not a
// native conversation and must survive product stop/update until our cleanup.
export async function startForegroundFixture(context) {
  const pending = context.start(process.execPath, ["-e", "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"], { timeoutMs: 12 * 60_000 });
  void pending.result.catch(() => {});
  await new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error("ACTIVE_FOREGROUND_FIXTURE_NOT_READY")), 10000);
    pending.child.stdout.once("data", () => { clearTimeout(timer); done(); });
    pending.result.then(() => { clearTimeout(timer); reject(new Error("ACTIVE_FOREGROUND_FIXTURE_EXITED")); }, (error) => { clearTimeout(timer); reject(error); });
  });
  return pending.child;
}

export async function runActiveTransition(options, env = process.env) {
  const started = Date.now(), checks = [];
  const reportEnv = { ...env, ACCEPTANCE_LAYER: "L2", ACCEPTANCE_CHANNEL: "accepted", ACCEPTANCE_OS: env.ACCEPTANCE_OS ?? OS[process.platform] };
  let root, context, closeRegistry, actualVersion = null, cleanupConfirmed = false, stage = "candidate";
  let firstFailure = { stage, code: "ACTIVE_TRANSITION_NOT_COMPLETED", message: "Check did not run." };
  const save = () => {
    stage = "report_write";
    return writeNativeReport(options.reportPath, { target: options.client, profile: "active-transition",
      expectedVersion: options.clientVersion, actualVersion, checks, cleanupConfirmed, firstFailure, durationMs: Date.now() - started }, reportEnv);
  };
  const checked = async (name, action) => {
    stage = name; const time = Date.now();
    try { await action(); checks.push({ stage: name, status: "passed", durationMs: Date.now() - time, code: "OK" }); }
    catch (error) { checks.push({ stage: name, status: "failed", durationMs: Date.now() - time, code: "ACTIVE_TRANSITION_CHECK_FAILED" }); throw error; }
    save();
  };
  save(); firstFailure = null;
  try {
    await checked("candidate", async () => {
      requireCheck(/^\d+\.\d+\.\d+$/.test(env.PACKAGE_VERSION ?? ""), "ACTIVE_TRANSITION_PACKAGE_VERSION_MISSING");
      requireCheck(createHash("sha256").update(await readFile(options.tarball)).digest("hex") === env.PACKAGE_SHA256,
        "ACTIVE_TRANSITION_PACKAGE_MISMATCH");
    });
    await checked("fixture_initialization", async () => {
      root = await mkdtemp(join(tmpdir(), "memorax-active-transition-"));
      context = await createContext(root);
      context.env.GITHUB_ACTIONS = env.GITHUB_ACTIONS ?? "false";
      if (env.GITHUB_STEP_SUMMARY) context.env.GITHUB_STEP_SUMMARY = env.GITHUB_STEP_SUMMARY;
    });
    await checked("candidate_and_client_install", async () => {
      await installTransitionClient(context, options, env);
      await downloadNpm(["install", "--global", "--prefix", context.prefix, "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/", options.tarball],
        { env: context.env, cwd: context.workspace, start: context.start, operation: "transition-candidate", summaryPath: context.summaryPath });
      const installed = await readJson(join(context.packageRoot, "package.json"));
      requireCheck(installed.name === "@memorax/memorax-code" && installed.version === env.PACKAGE_VERSION, "ACTIVE_TRANSITION_PACKAGE_MISMATCH");
      requireCheck(!existsSync(context.statePath()) && !existsSync(join(context.env.MEMORAX_CODE_HOME, "config.toml")), "ACTIVE_TRANSITION_INSTALL_SIDE_EFFECT");
      actualVersion = await verifyTransitionClient(context, options);
    });
    let saved, foreground;
    await checked("configured_client_and_backend_ready", async () => {
      await setupTransition(context, options);
      saved = await preservedState(context);
      foreground = await startForegroundFixture(context);
    });
    await checked("product_owned_stop", async () => {
      await stopActiveIntegration(context, options.client, saved);
      requireCheck(foreground.exitCode === null && foreground.signalCode === null && alive(foreground.pid), "ACTIVE_TRANSITION_FOREGROUND_TERMINATED_BY_PRODUCT");
    });
    await checked("live_candidate_update", async () => {
      closeRegistry = await candidateRegistry(context, { tarball: options.tarball, expectedVersion: env.PACKAGE_VERSION });
      await updateActiveIntegration(context, { ...options, expectedVersion: env.PACKAGE_VERSION }, saved);
      requireCheck(foreground.exitCode === null && foreground.signalCode === null && alive(foreground.pid), "ACTIVE_TRANSITION_FOREGROUND_TERMINATED_BY_PRODUCT");
    });
  } catch (error) {
    firstFailure = { stage, code: /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code ?? "") ? error.code : "ACTIVE_TRANSITION_FAILED", message: "Check failed." };
  } finally {
    const time = Date.now(); let registryClosed = true;
    if (closeRegistry) try { await closeRegistry(); } catch { registryClosed = false; }
    if (context) cleanupConfirmed = await cleanupTransition(context, { client: options.client, ephemeral: true, env }) && registryClosed;
    else if (root) {
      // A partially initialized fixture has no complete resource inventory.
      // Remove its directory, but do not claim confirmed process/port cleanup.
      try { await removeNativeFixture(root, { profile: "full", env }); } catch { /* The failed report retains unconfirmed cleanup. */ }
    } else cleanupConfirmed = true;
    checks.push({ stage: "product_and_fixture_cleanup", status: cleanupConfirmed ? "passed" : "failed",
      code: cleanupConfirmed ? "OK" : "CLEANUP_UNCONFIRMED", durationMs: Date.now() - time });
    if (!cleanupConfirmed) firstFailure ??= { stage: "cleanup", code: "CLEANUP_UNCONFIRMED", message: "Cleanup could not be confirmed." };
    save();
  }
  return firstFailure ? 1 : 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await runActiveTransition(parseActiveTransitionArgs(process.argv.slice(2))); }
  catch { console.error("ACTIVE_TRANSITION_INPUT_INVALID"); process.exitCode = 1; }
}
