import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, OS, readJson, requireCheck } from "./isolated-process-support.mjs";
import { CLI_CLIENTS } from "./client-acceptance.mjs";
import { compareStable } from "./release-acceptance.mjs";
import { downloadNpm } from "./npm-download.mjs";
import { writeNativeReport } from "./native-acceptance-report.mjs";
import { installTransitionClient, verifyTransitionClient, setupTransition, preservedState, verifyTransitionReplacement, cleanupTransition } from "./installed-transition-support.mjs";
import { candidateRegistry } from "./candidate-registry.mjs";

export function previousRelease(candidate, expectedVersion, candidateSha) {
  requireCheck(candidate?.schemaVersion === 1 && candidate.package?.name === "@memorax/memorax-code"
    && candidate.package.version === expectedVersion && candidate.candidateSha === candidateSha, "UPGRADE_CANDIDATE_INVALID");
  if (candidate.previousRelease === null) {
    requireCheck(Array.isArray(candidate.notes) && candidate.notes.includes("PREVIOUS_RELEASE_NOT_FOUND")
      && Array.isArray(candidate.npm?.stableVersions) && candidate.npm.stableVersions.length === 0
      && Array.isArray(candidate.eligibility?.unconfirmed) && candidate.eligibility.unconfirmed.length === 0,
    "UPGRADE_PREVIOUS_RELEASE_UNCONFIRMED");
    return null;
  }
  const previous = candidate.previousRelease;
  requireCheck(previous && /^\d+\.\d+\.\d+$/.test(previous.version) && previous.tag === `v${previous.version}`
    && /^[a-f0-9]{40}$/.test(previous.sha) && compareStable(previous.version, expectedVersion) < 0, "UPGRADE_PREVIOUS_RELEASE_INVALID");
  return previous.version;
}
export function parseUpgradeArgs(args) {
  const values = {};
  for (let i = 0; i < args.length; i += 2) {
    requireCheck(["--candidate", "--tarball", "--report", "--scope", "--client", "--client-version"].includes(args[i])
      && args[i + 1] && !values[args[i]], "UPGRADE_ARGUMENTS_INVALID"); values[args[i]] = args[i + 1];
  }
  requireCheck(["platform", "client"].includes(values["--scope"]) && values["--candidate"] && values["--tarball"] && values["--report"]
    && (values["--scope"] === "platform" ? !values["--client"] && !values["--client-version"]
      : CLI_CLIENTS.includes(values["--client"]) && /^\d+\.\d+\.\d+$/.test(values["--client-version"] ?? "")), "UPGRADE_ARGUMENTS_INVALID");
  return { candidatePath: resolve(values["--candidate"]), tarball: resolve(values["--tarball"]), reportPath: resolve(values["--report"]),
    scope: values["--scope"], client: values["--client"], clientVersion: values["--client-version"] };
}
export async function prepareUpgrade(context, options, env = process.env) {
  if (options.client) await installTransitionClient(context, options, env);
  await downloadNpm(["install", "--global", "--prefix", context.prefix, "--no-audit", "--no-fund", `@memorax/memorax-code@${options.previousVersion}`],
    { env: context.env, cwd: context.workspace, start: context.start, operation: "previous-release", summaryPath: context.summaryPath });
  requireCheck((await readJson(join(context.packageRoot, "package.json"))).version === options.previousVersion, "UPGRADE_BASELINE_VERSION_MISMATCH");
  if (options.client) await verifyTransitionClient(context, options);
  return setupTransition(context, options);
}
export async function runReleaseUpgrade(options, env = process.env) {
  const started = Date.now(), checks = [], target = options.client ?? "platform", profile = "release-upgrade";
  const reportEnv = { ...env, ACCEPTANCE_LAYER: options.scope === "platform" ? "L1" : "L2",
    ACCEPTANCE_OS: env.ACCEPTANCE_OS ?? OS[process.platform], ACCEPTANCE_CHANNEL: "candidate" };
  const expectedVersion = env.PACKAGE_VERSION;
  let context, closeRegistry, actualVersion = null, firstFailure = null, cleanupConfirmed = false, stage = "candidate";
  const save = () => writeNativeReport(options.reportPath, { target, profile, expectedVersion, actualVersion, checks,
    firstFailure, cleanupConfirmed, durationMs: Date.now() - started }, reportEnv);
  async function check(name, action) {
    stage = name; const time = Date.now();
    try { await action(); checks.push({ stage: name, status: "passed", durationMs: Date.now() - time, code: "OK" }); }
    catch (error) { checks.push({ stage: name, status: "failed", durationMs: Date.now() - time, code: "UPGRADE_CHECK_FAILED" }); throw error; }
  }
  firstFailure = { stage, code: "UPGRADE_NOT_COMPLETED", message: "Check did not run." }; save(); firstFailure = null;
  try {
    const candidate = await readJson(options.candidatePath);
    const previousVersion = previousRelease(candidate, expectedVersion, env.CANDIDATE_SHA);
    requireCheck(createHash("sha256").update(await readFile(options.tarball)).digest("hex") === env.PACKAGE_SHA256, "UPGRADE_PACKAGE_MISMATCH");
    if (previousVersion === null) {
      await check("initial_release_no_predecessor", async () => {}); actualVersion = expectedVersion; cleanupConfirmed = true;
    } else {
      context = await createContext(await mkdtemp(join(tmpdir(), "memorax-release-upgrade-")));
      let before, saved;
      await check("previous_release_setup", async () => { before = await prepareUpgrade(context, { ...options, previousVersion }, env); saved = await preservedState(context); });
      closeRegistry = await candidateRegistry(context, { ...options, expectedVersion });
      await check("live_candidate_update", () => context.product(["update", "--latest"], { timeoutMs: 300000 }));
      await check("replacement_and_preservation", () => verifyTransitionReplacement(context, { ...options, expectedVersion }, before, saved));
      actualVersion = expectedVersion;
    }
  } catch (error) { firstFailure = { stage, code: /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code ?? "") ? error.code : "RELEASE_UPGRADE_FAILED", message: "Check failed." }; }
  finally {
    let registryClosed = true;
    if (closeRegistry) try { await closeRegistry(); } catch { registryClosed = false; }
    if (context) cleanupConfirmed = await cleanupTransition(context, { client: options.client }) && registryClosed;
    if (!cleanupConfirmed) firstFailure ??= { stage: "cleanup", code: "CLEANUP_UNCONFIRMED", message: "Cleanup could not be confirmed." };
    save();
  }
  return firstFailure ? 1 : 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await runReleaseUpgrade(parseUpgradeArgs(process.argv.slice(2))); }
  catch { console.error("RELEASE_UPGRADE_INPUT_INVALID"); process.exitCode = 1; }
}
