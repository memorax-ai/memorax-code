// A unit reports only bounded metadata. Expected units come from the producer,
// never from the uploaded reports; missing, duplicate or foreign evidence fails.
import { appendFileSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const FAILURE_MESSAGES = ["Check failed.", "Check did not run.", "Cleanup could not be confirmed.",
  "Skipped because an earlier serial macOS probe could not confirm cleanup."];
const UNIT = ["layer", "target", "os", "node", "channel", "profile", "expectedVersion"];
const SOURCE = ["candidateSha", "packageSha256", "packageArtifactName", "runId", "attempt"];
const OPTIONAL = ["pluginSource", "repoMemoryIncluded"];
const REPORT = ["schemaVersion", ...UNIT, ...SOURCE, "actualVersion", "status", "cleanupConfirmed", "firstFailure", "durationMs", "checks"];
const OS = ["ubuntu-24.04", "macos-15", "windows-2025", "linux", "darwin", "win32"];
const STATUS = ["passed", "failed", "not_run"];
const identifier = (value) => typeof value === "string" && /^[a-z][a-z0-9_-]{0,79}$/.test(value);
const version = (value) => typeof value === "string" && /^\d+\.\d+\.\d+(?:\.\d+)?(?:-[a-zA-Z0-9.-]+)?$/.test(value);
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const duration = (value) => Number.isSafeInteger(value) && value >= 0;
const code = (value) => typeof value === "string" && /^[A-Z][A-Z0-9_]{0,95}$/.test(value);
function check(condition, reason) { if (!condition) throw Object.assign(new Error(reason), { code: reason }); }

export function unitKey(unit) {
  return [unit.layer, unit.target, unit.os, unit.node, unit.channel, unit.profile].join(" / ");
}
function validateUnit(value) {
  check(["L1", "L2", "L3"].includes(value.layer) && identifier(value.target) && OS.includes(value.os)
    && typeof value.node === "string" && /^\d+\.\d+\.\d+$/.test(value.node) && /^[a-z][a-z0-9_+-]{0,79}$/.test(value.channel) && identifier(value.profile) && version(value.expectedVersion), "ACCEPTANCE_UNIT_INVALID");
}
function validateSource(value) {
  check(typeof value.candidateSha === "string" && /^[a-f0-9]{40}$/.test(value.candidateSha)
    && typeof value.packageSha256 === "string" && /^[a-f0-9]{64}$/.test(value.packageSha256)
    && typeof value.packageArtifactName === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value.packageArtifactName)
    && typeof value.runId === "string" && /^[1-9]\d{0,19}$/.test(value.runId)
    && Number.isSafeInteger(value.attempt) && value.attempt > 0 && value.attempt < 10000, "ACCEPTANCE_SOURCE_INVALID");
}
export function validateExpected(value) {
  check(exact(value, ["schemaVersion", ...SOURCE, "units"]) && value.schemaVersion === 1, "ACCEPTANCE_EXPECTED_INVALID");
  validateSource(value);
  check(Array.isArray(value.units) && value.units.length > 0 && value.units.length <= 256, "ACCEPTANCE_EXPECTED_INVALID");
  for (const unit of value.units) { check(exact(unit, UNIT), "ACCEPTANCE_UNIT_INVALID"); validateUnit(unit); }
  check(new Set(value.units.map(unitKey)).size === value.units.length, "ACCEPTANCE_EXPECTED_DUPLICATE");
  return value;
}
export function validateReport(value) {
  check(object(value) && exact(Object.fromEntries(Object.entries(value).filter(([key]) => !OPTIONAL.includes(key))), REPORT)
    && value.schemaVersion === 1, "ACCEPTANCE_REPORT_INVALID");
  check((value.pluginSource === undefined || ["main", "published"].includes(value.pluginSource))
    && (value.repoMemoryIncluded === undefined || typeof value.repoMemoryIncluded === "boolean"), "ACCEPTANCE_METADATA_INVALID");
  validateUnit(value); validateSource(value);
  check(STATUS.includes(value.status) && typeof value.cleanupConfirmed === "boolean" && duration(value.durationMs)
    && (value.actualVersion === null || version(value.actualVersion)), "ACCEPTANCE_REPORT_INVALID");
  check(Array.isArray(value.checks) && value.checks.length <= 256 && value.checks.every((item) => exact(item, ["stage", "status", "durationMs", "code"])
    && identifier(item.stage) && STATUS.includes(item.status) && duration(item.durationMs) && code(item.code)), "ACCEPTANCE_CHECKS_INVALID");
  check(new Set(value.checks.map((item) => item.stage)).size === value.checks.length, "ACCEPTANCE_CHECKS_DUPLICATE");
  const failure = value.firstFailure;
  check(failure === null || (exact(failure, ["stage", "code", "message"]) && identifier(failure.stage)
    && code(failure.code) && FAILURE_MESSAGES.includes(failure.message)), "ACCEPTANCE_FAILURE_INVALID");
  if (value.status === "passed") {
    check(failure === null && value.actualVersion === value.expectedVersion && value.checks.length > 0
      && value.checks.every((item) => item.status === "passed"), "ACCEPTANCE_PASS_INCONSISTENT");
  } else check(failure !== null, "ACCEPTANCE_FAILURE_MISSING");
  return value;
}
export function verifyResults(expected, reports, issues = []) {
  validateExpected(expected);
  const problems = [...issues], grouped = new Map();
  for (const report of reports) {
    try { validateReport(report); }
    catch (error) { problems.push(error.code); continue; }
    const key = unitKey(report);
    if (!expected.units.some((unit) => unitKey(unit) === key)) { problems.push("UNEXPECTED_UNIT"); continue; }
    const group = grouped.get(key) ?? [];
    group.push(report); grouped.set(key, group);
  }
  const rows = expected.units.map((unit) => {
    const allAttempts = grouped.get(unitKey(unit)) ?? [];
    // A rebuilt producer supersedes its earlier artifact, not this run's
    // identity. Retained-producer partial reruns still reuse matching evidence.
    const matches = allAttempts.filter((report) => report.attempt === expected.attempt
      || report.packageArtifactName === expected.packageArtifactName);
    let reason;
    let selected;
    if (new Set(allAttempts.map((report) => report.attempt)).size !== allAttempts.length) reason = "DUPLICATE_REPORT";
    else if (allAttempts.some((report) => report.attempt > expected.attempt)) reason = "ATTEMPT_OUT_OF_RANGE";
    else if (allAttempts.some((report) => report.runId !== expected.runId || report.candidateSha !== expected.candidateSha)) reason = "IDENTITY_MISMATCH";
    else if (!matches.length) reason = "MISSING_REPORT";
    else if (matches.some((report) => SOURCE.filter((field) => field !== "attempt").some((field) => report[field] !== expected[field])
      || report.expectedVersion !== unit.expectedVersion)) reason = "IDENTITY_MISMATCH";
    else {
      // A partial rerun retains successful units from older attempts. Never
      // replace a newer failure with an older passing report.
      selected = matches.reduce((latest, report) => report.attempt > latest.attempt ? report : latest);
      if (selected.status !== "passed") reason = selected.status === "not_run" ? "NOT_RUN" : "FAILED";
      else if (!selected.cleanupConfirmed) reason = "CLEANUP_UNCONFIRMED";
      else reason = "PASSED";
    }
    return { unit: unitKey(unit), attempt: selected?.attempt ?? null, reason };
  });
  return { ok: problems.length === 0 && rows.every((row) => row.reason === "PASSED"), rows, issues: [...new Set(problems)] };
}
export function renderResults(result) {
  return `### Acceptance results\n\n| Expected unit | Selected attempt | Result |\n|---|---|---|\n${result.rows.map((row) => `| ${row.unit} | ${row.attempt ?? "—"} | ${row.reason} |\n`).join("")}`
    + (result.issues.length ? `\nReport errors: ${result.issues.map((item) => `\`${item}\``).join(", ")}.\n` : "")
    + `\n**${result.ok ? "PASSED" : "FAILED"}**\n`;
}
export function readReports(directory) {
  const reports = [], issues = [];
  function visit(path) {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) throw new Error("report symlink");
    if (info.isDirectory()) { for (const entry of readdirSync(path)) visit(join(path, entry)); return; }
    if (!info.isFile() || !path.endsWith(".json")) throw new Error("unexpected report file");
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (exact(value, ["schemaVersion", "results"]) && value.schemaVersion === 1 && Array.isArray(value.results) && value.results.length > 0) {
      reports.push(...value.results);
    } else reports.push(value);
  }
  try { visit(directory); } catch { issues.push("REPORT_DIRECTORY_INVALID_OR_UNREADABLE"); }
  return { reports, issues };
}
export function runCli(args) {
  const [command, ...rest] = args, options = {};
  check(command === "verify" && rest.length % 2 === 0, "ACCEPTANCE_ARGUMENTS_INVALID");
  for (let i = 0; i < rest.length; i += 2) {
    check(["--expected", "--reports", "--summary"].includes(rest[i]) && !Object.hasOwn(options, rest[i]) && rest[i + 1], "ACCEPTANCE_ARGUMENTS_INVALID");
    options[rest[i]] = rest[i + 1];
  }
  check(options["--expected"] && options["--reports"], "ACCEPTANCE_ARGUMENTS_INVALID");
  let result;
  try {
    const expected = JSON.parse(readFileSync(options["--expected"], "utf8"));
    const { reports, issues } = readReports(options["--reports"]);
    result = verifyResults(expected, reports, issues);
  } catch { result = { ok: false, rows: [], issues: ["EXPECTED_MANIFEST_INVALID_OR_UNREADABLE"] }; }
  const summary = renderResults(result);
  if (options["--summary"]) writeFileSync(options["--summary"], summary);
  if (process.env.GITHUB_STEP_SUMMARY && process.env.GITHUB_STEP_SUMMARY !== options["--summary"]) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
  return result.ok ? 0 : 1;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = runCli(process.argv.slice(2)); }
  catch { console.error("ACCEPTANCE_ARGUMENTS_OR_OUTPUT_INVALID"); process.exitCode = 1; }
}
