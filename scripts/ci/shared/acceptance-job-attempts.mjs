// GitHub executions, not the newest uploaded artifact, decide which attempt owns a unit.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { validateReport } from "./acceptance-result.mjs";
const parseJson = (text) => { try { return JSON.parse(text); } catch { return null; } };

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

// A job's execution in one listing: its start time and runner. A job carried into a later attempt keeps both, and every
// job that runs gets its own runner. Undefined when the listing does not hold the job; null when it holds the job but
// does not identify one execution of it.
function executionIn(jobs, name) {
  const matches = jobs.filter((job) => job.name === name);
  if (!matches.length) return undefined;
  const [job] = matches;
  if (matches.length !== 1 || !Number.isSafeInteger(job.runner_id) || job.runner_id < 1 || !TIMESTAMP.test(job.started_at ?? "")
    || jobs.filter((other) => other.runner_id === job.runner_id).length !== 1) return null;
  return `${job.started_at} ${job.runner_id}`;
}

// The attempt in which a cell last ran: the earliest attempt from which the latest listing's execution was carried.
// Without every attempt's complete listing, or when a listing holds the cell without identifying its execution, the
// attempt is unknown.
export function lastRunAttempt(name, attempts, maxAttempt = attempts.length) {
  if (!Number.isSafeInteger(maxAttempt) || maxAttempt < 1 || attempts.length !== maxAttempt
    || attempts.some((entry, index) => entry.attempt !== index + 1 || entry.status !== "COMPLETE" || !Array.isArray(entry.jobs))) return null;
  const executions = attempts.map((entry) => executionIn(entry.jobs ?? [], name));
  let index = executions.length - 1;
  while (index >= 0 && executions[index] === undefined) index -= 1;
  if (index < 0 || executions[index] === null) return null;
  while (index > 0 && executions[index - 1] !== undefined) {
    if (executions[index - 1] === null) return null;
    if (executions[index - 1] !== executions[index]) break;
    index -= 1;
  }
  return attempts[index].attempt;
}

// Read one attempt's job listing as a result job wrote it. A failed query, a missing, empty, unreadable or partial
// listing, or a listing of another run or attempt is reported as such and never read as an attempt without failures.
export function readListing(apiDir, attempt, runId) {
  const path = join(apiDir ?? "", `attempt-${attempt}.json`);
  if (apiDir && existsSync(join(apiDir, `attempt-${attempt}.failed`))) return { status: "QUERY_FAILED", jobs: null };
  if (!apiDir || !existsSync(path)) return { status: "MISSING", jobs: null };
  let text;
  try { text = readFileSync(path, "utf8"); } catch { return { status: "UNREADABLE", jobs: null }; }
  if (!text.trim()) return { status: "EMPTY", jobs: null };
  const pages = parseJson(text);
  if (!Array.isArray(pages) || !pages.length || !pages.every((page) => Array.isArray(page?.jobs) && Number.isSafeInteger(page.total_count))) {
    return { status: "INVALID", jobs: null };
  }
  const jobs = pages.flatMap((page) => page.jobs);
  const total = pages[0].total_count;
  if (total < 1 || pages.some((page) => page.total_count !== total)) return { status: "INCOMPLETE", jobs: null };
  // Every page was read: the listing holds exactly total_count distinct jobs.
  if (jobs.length !== total || new Set(jobs.map((job) => job?.id)).size !== total) return { status: "INCOMPLETE", jobs: null };
  if (jobs.some((job) => typeof job?.name !== "string" || job.run_attempt !== attempt || String(job.run_id) !== String(runId))) {
    return { status: "MISMATCH", jobs: null };
  }
  return { status: "COMPLETE", jobs };
}

export function readAttempts(apiDir, runAttempt, runId) {
  const attempts = [];
  for (let attempt = 1; attempt <= runAttempt; attempt += 1) attempts.push({ attempt, ...readListing(apiDir, attempt, runId) });
  return attempts;
}

export function observationJobName(unit, purpose = "radar") {
  return `${purpose === "release" ? "Latest observation" : "Compatibility radar"} ${unit.target} ${unit.expectedVersion} (${unit.os}, Node ${unit.node}, ${unit.profile})`;
}

export function observationResult(unit, reports, attempts, source, purpose = "radar") {
  const name = observationJobName(unit, purpose);
  const attempt = lastRunAttempt(name, attempts, source.attempt);
  const incomplete = (reason) => ({ status: "incomplete", reason, attempt, report: null });
  if (attempt === null) return incomplete("JOB_EXECUTION_UNCONFIRMED");
  const job = attempts.findLast((entry) => entry.jobs.some((item) => item.name === name)).jobs.find((item) => item.name === name);
  const matches = reports.filter((report) => report && typeof report === "object" && !Array.isArray(report)
    && report.target === unit.target && report.os === unit.os && report.node === unit.node && report.profile === unit.profile);
  if (matches.some((report) => report.attempt > source.attempt)) return incomplete("PROVENANCE_MISMATCH");
  const selected = matches.filter((report) => report.attempt === attempt);
  if (selected.length !== 1) return incomplete(selected.length ? "DUPLICATE_REPORT" : "REPORT_MISSING");
  let report;
  try { report = validateReport(selected[0]); } catch { return incomplete("REPORT_INVALID"); }
  if (report.layer !== "L3" || report.channel !== "latest" || report.expectedVersion !== unit.expectedVersion
    || report.pluginSource !== (source.pluginSource ?? "main")
    || ["candidateSha", "packageSha256", "packageArtifactName", "runId"].some((field) => report[field] !== source[field])) {
    return incomplete("PROVENANCE_MISMATCH");
  }
  if (job.conclusion !== "success") return { status: ["failure", "timed_out"].includes(job.conclusion) ? "failed" : "incomplete",
    reason: "JOB_NOT_SUCCESSFUL", attempt, report };
  const status = report.status === "passed" && report.cleanupConfirmed === true ? "passed"
    : report.status === "not_run" ? "incomplete" : "failed";
  return { status, reason: status === "passed" ? "PASSED" : "REPORT_NOT_PASSED", attempt, report };
}
