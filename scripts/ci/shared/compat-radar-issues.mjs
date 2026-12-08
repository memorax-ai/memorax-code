import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readAttempts, observationResult } from "./acceptance-job-attempts.mjs";
import { readReports, validateReport } from "./acceptance-result.mjs";

const exec = promisify(execFile);
const markerPattern = /<!-- memorax-compat-radar:(\{[^\n]+\}) -->/;
const clientPattern = /^(codex|claude|opencode|codebuddy|cursor|workbuddy)$/;
const versionPattern = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const sourceLabel = (source) => source === "main" ? "main development build (not the published npm release)" : "published npm release";
export const radarUnit = (unit) => `${unit.os}:${unit.profile}`;
export function readIssueMarker(issue) {
  try {
    const marker = JSON.parse(markerPattern.exec(issue.body ?? "")?.[1]);
    if (marker.schemaVersion !== 1 || !clientPattern.test(marker.client) || !versionPattern.test(marker.version)
      || !Array.isArray(marker.failingUnits) || !marker.failingUnits.every((unit) => /^(ubuntu-24\.04|windows-2025|macos-15):(probe|full|repo-memory|static-package)$/.test(unit))) return null;
    if (marker.pluginSource !== undefined && !["main", "published"].includes(marker.pluginSource)) return null;
    if (marker.unitSources !== undefined && (marker.unitSources === null || Array.isArray(marker.unitSources)
      || typeof marker.unitSources !== "object" || !Object.entries(marker.unitSources).every(([unit, sources]) => marker.failingUnits.includes(unit)
        && Array.isArray(sources) && sources.length > 0 && sources.every((source) => ["main", "published"].includes(source))))) return null;
    return marker;
  } catch { return null; }
}
export function planIssueActions({ reports, expectedUnits, openIssues, pluginSource, runContext, attempts = [] }) {
  if (!["main", "published"].includes(pluginSource) || !Array.isArray(expectedUnits) || !Array.isArray(reports)) throw new Error("RADAR_INPUT_INVALID");
  // The GitHub Issues listing also contains pull requests; never edit them.
  openIssues = openIssues.filter((issue) => !issue.pull_request);
  if (openIssues.some((issue) => issue.body?.includes("<!-- memorax-compat-radar:") && !readIssueMarker(issue))) throw new Error("RADAR_ISSUE_MARKER_INVALID");
  const validEvidence = reports.every((report) => { try { validateReport(report); return true; } catch { return false; } });
  const groups = new Map();
  for (const unit of expectedUnits) {
    if (!clientPattern.test(unit.target) || !versionPattern.test(unit.expectedVersion)) throw new Error("RADAR_UNIT_INVALID");
    const key = `${unit.target}@${unit.expectedVersion}`;
    if (!groups.has(key)) groups.set(key, { client: unit.target, version: unit.expectedVersion, units: [] });
    groups.get(key).units.push(unit);
  }
  const actions = [];
  for (const [key, group] of groups) {
    const existing = openIssues.filter((issue) => {
      const marker = readIssueMarker(issue);
      return marker && `${marker.client}@${marker.version}` === key;
    });
    if (existing.length > 1) throw new Error("RADAR_DUPLICATE_OPEN_ISSUES");
    const issue = existing[0], marker = issue ? readIssueMarker(issue) : null;
    const failures = new Set(marker?.failingUnits ?? []), sources = { ...(marker?.unitSources ?? {}) }, observed = [];
    for (const unit of group.units) {
      const id = radarUnit(unit);
      const observedResult = observationResult(unit, reports, attempts, { ...runContext, pluginSource });
      const passed = validEvidence && observedResult.status === "passed";
      const sourceSet = new Set(sources[id] ?? (failures.has(id) ? [marker?.pluginSource ?? pluginSource] : []));
      if (passed) sourceSet.delete(pluginSource); else sourceSet.add(pluginSource);
      if (sourceSet.size) { failures.add(id); sources[id] = [...sourceSet].sort(); }
      else { failures.delete(id); delete sources[id]; }
      observed.push(`${id}: ${passed ? "passed with confirmed cleanup" : "failed or incomplete"}`);
      // Planned worker coverage survives missing reports. Only explicit worker
      // success can clear it; daily probe-only runs preserve weekly failures.
      const repoId = `${unit.os}:repo-memory`;
      const repo = observedResult.report;
      if (unit.repoMemoryIncluded === true || repo?.repoMemoryIncluded === true) {
        const prior = new Set(sources[repoId] ?? (failures.has(repoId) ? [marker?.pluginSource ?? pluginSource] : []));
        if (passed && repo?.repoMemoryIncluded === true) prior.delete(pluginSource); else prior.add(pluginSource);
        if (prior.size) { failures.add(repoId); sources[repoId] = [...prior]; } else { failures.delete(repoId); delete sources[repoId]; }
      }
    }
    const next = { schemaVersion: 1, client: group.client, version: group.version, pluginSource,
      failingUnits: [...failures].sort(), unitSources: sources };
    const outstandingSources = [...new Set(Object.values(sources).flat())].sort();
    const title = `[compat] ${group.client} ${group.version} — ${outstandingSources.join(" + ") || pluginSource}`;
    const body = `<!-- memorax-compat-radar:${JSON.stringify(next)} -->\n\nCompatibility signal for **${sourceLabel(pluginSource)}**.\n\n`
      + `Run ${runContext.runId}, attempt ${runContext.attempt}; candidate ${runContext.candidateSha}.\n\n`
      + observed.map((line) => `- ${line}`).join("\n") + `\n\nOutstanding units: ${next.failingUnits.map((unit) => `${unit} (${(sources[unit] ?? [pluginSource]).join(" + ")})`).join(", ") || "none; every prior failure explicitly recovered"}.\n`
      + "\nReview before publishing if a supported version is broken, or any version exhibits incorrect writeback, credential leakage or configuration damage.\n";
    if (failures.size) actions.push({ type: issue ? "update" : "create", ...(issue ? { number: issue.number } : {}), title, body, labels: ["compat"] });
    else if (issue) actions.push({ type: "close", number: issue.number, title, body, labels: ["compat"] });
  }
  return actions;
}
export async function syncIssues(input, { dryRun = false, api } = {}) {
  const actions = planIssueActions(input);
  if (!dryRun) for (const action of actions) await api(action);
  return actions;
}
export async function runCli(args, env = process.env) {
  const [expectedPath, reportsDirectory, planPath, dryRun, flag, apiDir] = args;
  if (args.length !== 6 || flag !== "--api-dir" || !apiDir || !["true", "false"].includes(dryRun)
    || !/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? "")) throw new Error("RADAR_ARGUMENTS_INVALID");
  const expected = JSON.parse(readFileSync(expectedPath, "utf8"));
  if (env.GITHUB_RUN_ID === expected.runId && env.GITHUB_SHA === expected.candidateSha) expected.attempt = Number(env.GITHUB_RUN_ATTEMPT);
  const loaded = readReports(reportsDirectory);
  // A partly unreadable artifact directory cannot establish recovery.
  const reports = loaded.issues.length ? [] : loaded.reports;
  const endpoint = `repos/${env.GITHUB_REPOSITORY}/issues`;
  const { stdout } = await exec("gh", ["api", `${endpoint}?state=open&labels=compat&per_page=100`, "--paginate", "--slurp"], { maxBuffer: 8 * 1024 * 1024 });
  const actions = await syncIssues({ reports, expectedUnits: expected.units, openIssues: JSON.parse(stdout).flat(),
    pluginSource: expected.pluginSource, runContext: expected,
    attempts: readAttempts(apiDir, expected.attempt, expected.runId) }, { dryRun: dryRun === "true", api: async (action) => {
    const body = { title: action.title, body: action.body, labels: action.labels, ...(action.type === "close" ? { state: "closed" } : {}) };
    const path = action.type === "create" ? endpoint : `${endpoint}/${action.number}`;
    // A private temporary input file is supplied by the caller; only sanitized metadata is written.
    writeFileSync(planPath, JSON.stringify(body));
    await exec("gh", ["api", "--method", action.type === "create" ? "POST" : "PATCH", path, "--input", planPath]);
  } });
  writeFileSync(planPath, JSON.stringify(actions, null, 2) + "\n");
  return actions;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runCli(process.argv.slice(2)); } catch { console.error("COMPAT_ISSUE_SYNC_FAILED"); process.exitCode = 1; }
}
