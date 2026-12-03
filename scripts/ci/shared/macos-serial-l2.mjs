// Each probe is a separate process and owns all writable state. Reports are
// persisted before advancing; an unproven cleanup boundary stops the sequence.
import { spawn, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_CLIENTS } from "./client-acceptance.mjs";
import { validateReport, verifyResults } from "./acceptance-result.mjs";
import { expectedL2 } from "./l2-plan.mjs";
import { alive, freePort, isolatedEnv, removeFixture, requireCheck, terminate } from "./isolated-process-support.mjs";
import { removeNativeFixture } from "./native-profile.mjs";

const installer = fileURLToPath(new URL("./native-install-runner.mjs", import.meta.url));
const skipped = "Skipped because an earlier serial macOS probe could not confirm cleanup.";
function forwardWarnings(stream) {
  stream.setEncoding("utf8");
  let pending = "";
  stream.on("data", (chunk) => {
    const lines = (pending + chunk).split(/\r?\n/);
    pending = lines.pop().slice(-1024);
    for (const line of lines) {
      // These are fixed content-free messages; never forward raw native output.
      if (/^::warning::[a-z][a-z0-9-]{0,60}: (?:read-only download retry [12]\/2\.|HTTP download retry [12]\/2 \(bounded npm backoff\)\.)$/.test(line)
        || /^::warning::Ephemeral native fixture removal returned (?:ENOTEMPTY|EBUSY); process and port cleanup was confirmed\.$/.test(line)) console.warn(line);
    }
  });
}
function processTree(root, leader, tracked) {
  const records = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", timeout: 10000 }).trim().split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)).filter(Boolean)
    .map((match) => ({ pid: Number(match[1]), parent: Number(match[2]), command: match[3] }));
  const owned = new Set([leader]);
  for (const record of records) if (record.command.includes(root) || tracked.get(record.pid) === record.command) owned.add(record.pid);
  let changed = true;
  while (changed) {
    changed = false;
    for (const record of records) if (owned.has(record.parent) && !owned.has(record.pid)) { owned.add(record.pid); changed = true; }
  }
  const children = records.filter((record) => record.pid !== process.pid && owned.has(record.pid));
  for (const record of children) tracked.set(record.pid, record.command);
  return children;
}
export function validatePlan(plan, env) {
  requireCheck(Array.isArray(plan) && plan.length > 0 && plan.length <= CLI_CLIENTS.length
    && new Set(plan.map((row) => row.client)).size === plan.length, "SERIAL_PLAN_INVALID");
  for (const row of plan) requireCheck(CLI_CLIENTS.includes(row.client) && row.os === "macos-15" && row.node === "24"
    && row.profile === "probe" && row.channel === "accepted" && /^sha512-[A-Za-z0-9+/]{86}==$/.test(row.integrity ?? "")
    && /^[a-f0-9]{40}$/.test(row.shasum ?? ""), "SERIAL_PLAN_INVALID");
  return expectedL2(plan, env);
}
export async function runSerial({ plan, tarballDir, reportsDir, evidenceDir, perProbeTimeoutMs = 600000, env = process.env },
  { entrypoint = installer } = {}) {
  const expected = validatePlan(plan, env);
  requireCheck(Number.isSafeInteger(perProbeTimeoutMs) && perProbeTimeoutMs > 0, "SERIAL_TIMEOUT_INVALID");
  await mkdir(reportsDir, { recursive: true }); await mkdir(evidenceDir, { recursive: true });
  const reports = []; let halted = false;
  for (const [index, row] of plan.entries()) {
    const { units, ...source } = expected;
    const path = join(reportsDir, `${row.client}-${row.channel}-node${row.node}.json`);
    const started = Date.now();
    let report = { ...source, ...units[index], actualVersion: null, status: "not_run", cleanupConfirmed: false,
      firstFailure: { stage: "serial_isolation", code: halted ? "PRIOR_PROBE_CLEANUP_UNCONFIRMED" : "PROBE_NOT_COMPLETED",
        message: halted ? skipped : "Check did not run." }, durationMs: 0, checks: [] };
    const save = async () => { validateReport(report); await writeFile(path, JSON.stringify(report, null, 2) + "\n"); };
    await save();
    if (halted) { reports.push(report); continue; }
    let root, processClean = false;
    try {
      root = await mkdtemp(join(tmpdir(), `memorax-l2-${row.client}-`));
      const childEnv = isolatedEnv(root, await freePort());
      for (const name of Object.keys(childEnv)) if (/^MEMORAX_CODE_(?:SKIP_|.*_(?:COMMAND|ENSURE_BACKEND|TRACE_ENABLED)$)/.test(name)) delete childEnv[name];
      const evidence = join(evidenceDir, row.client), summary = join(evidence, "summary.md");
      Object.assign(childEnv, { CLIENT_INTEGRITY: row.integrity, CLIENT_SHASUM: row.shasum, ACCEPTANCE_LAYER: "L2", ACCEPTANCE_OS: row.os,
        ACCEPTANCE_CHANNEL: row.channel, CANDIDATE_SHA: expected.candidateSha, PACKAGE_SHA256: expected.packageSha256,
        PACKAGE_ARTIFACT_NAME: expected.packageArtifactName, ACCEPTANCE_RUN_ID: expected.runId, ACCEPTANCE_ATTEMPT: String(expected.attempt),
        GITHUB_ACTIONS: env.GITHUB_ACTIONS ?? "false", GITHUB_STEP_SUMMARY: summary, MEMORAX_CI_EVIDENCE_DIR: evidence });
      await Promise.all([childEnv.HOME, childEnv.TMPDIR, evidence].map((directory) => mkdir(directory, { recursive: true })));
      const child = spawn(process.execPath, [entrypoint, row.client, resolve(tarballDir), row.version, "--profile", "probe", "--report", resolve(path)],
        { env: childEnv, cwd: childEnv.HOME, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      forwardWarnings(child.stdout);
      forwardWarnings(child.stderr);
      let timedOut = false, reportValid = false;
      processClean = true;
      const tracked = new Map();
      const track = () => { try { processTree(root, child.pid, tracked); } catch { processClean = false; } };
      track();
      const observer = setInterval(track, 200);
      const outcome = await new Promise((done) => {
        const timer = setTimeout(() => { timedOut = true; void terminate(child).catch(() => { processClean = false; }).finally(() => done({ code: null, signal: "timeout" })); }, perProbeTimeoutMs);
        child.once("error", () => { clearTimeout(timer); done({ code: null, signal: "spawn_error" }); });
        child.once("exit", (code, signal) => { clearTimeout(timer); done({ code, signal }); });
      });
      clearInterval(observer);
      // Even an exited leader can leave descendants. A surviving group is a
      // broken isolation boundary, whether or not forced cleanup succeeds.
      if (child.pid && alive(-child.pid)) processClean = false;
      try { await terminate(child); } catch { processClean = false; }
      // Native suites may start detached Backends. Their command paths and the
      // observed ancestry are also owned by this fixture, outside the outer group.
      try {
        const remaining = processTree(root, child.pid, tracked);
        if (remaining.length) processClean = false;
        for (const record of remaining) try { process.kill(record.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
        if (remaining.length) await new Promise((done) => setTimeout(done, 200));
        requireCheck(processTree(root, child.pid, tracked).length === 0, "SERIAL_PROCESS_LEAK");
      } catch { processClean = false; }
      try {
        const value = validateReport(JSON.parse(await readFile(path, "utf8")));
        const matching = ["candidateSha", "packageSha256", "packageArtifactName", "runId", "attempt"].every((key) => value[key] === expected[key])
          && Object.keys(units[index]).every((key) => value[key] === units[index][key]);
        requireCheck(matching && value.status !== "not_run", "SERIAL_REPORT_INVALID");
        report = value; reportValid = true;
      } catch { /* Missing or invalid evidence cannot confirm suite cleanup. */ }
      if (timedOut || outcome.signal || ![0, 1].includes(outcome.code) || !processClean || !reportValid || report.cleanupConfirmed !== true) {
        report = { ...report, status: "failed", cleanupConfirmed: false, firstFailure: { stage: "serial_isolation",
          code: timedOut ? "SERIAL_PROBE_TIMEOUT" : !processClean ? "SERIAL_PROCESS_LEAK_AFTER_PROBE" : "SERIAL_CLEANUP_UNCONFIRMED",
          message: "Cleanup could not be confirmed." } };
        halted = true;
      } else if ((outcome.code === 0) !== (report.status === "passed")) {
        report = { ...report, status: "failed", firstFailure: { stage: "serial_isolation", code: "SERIAL_EXIT_REPORT_MISMATCH", message: "Check failed." } };
      }
    } catch {
      processClean = false;
      report.status = "failed"; report.cleanupConfirmed = false;
      report.firstFailure = { stage: "serial_isolation", code: "SERIAL_START_FAILED", message: "Cleanup could not be confirmed." };
      halted = true;
    }
    try { if (root && processClean) await (report.cleanupConfirmed ? removeNativeFixture(root, { profile: "probe", env }) : removeFixture(root)); } catch {
      report.status = "failed"; report.cleanupConfirmed = false;
      report.firstFailure ??= { stage: "serial_isolation", code: "SERIAL_DIRECTORY_CLEANUP_FAILED", message: "Cleanup could not be confirmed." };
      halted = true;
    }
    report.durationMs = Date.now() - started;
    await save(); reports.push(report);
  }
  return { ...verifyResults(expected, reports), reports };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = {}, args = process.argv.slice(2);
    for (let i = 0; i < args.length; i += 2) {
      requireCheck(["--plan", "--tarball-dir", "--reports-dir", "--evidence-dir", "--per-probe-timeout-ms"].includes(args[i])
        && args[i + 1] && !options[args[i]], "SERIAL_ARGUMENTS_INVALID"); options[args[i]] = args[i + 1];
    }
    requireCheck(process.platform === "darwin" && ["--plan", "--tarball-dir", "--reports-dir", "--evidence-dir"].every((key) => options[key]), "SERIAL_ARGUMENTS_INVALID");
    const result = await runSerial({ plan: JSON.parse(await readFile(options["--plan"], "utf8")), tarballDir: options["--tarball-dir"],
      reportsDir: options["--reports-dir"], evidenceDir: options["--evidence-dir"],
      ...(options["--per-probe-timeout-ms"] ? { perProbeTimeoutMs: Number(options["--per-probe-timeout-ms"]) } : {}) });
    process.exitCode = result.ok ? 0 : 1;
  } catch { console.error("SERIAL_L2_FAILED"); process.exitCode = 1; }
}
