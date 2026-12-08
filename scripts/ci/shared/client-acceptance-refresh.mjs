// Unified radar evidence can advise on two platforms, but promotion requires a
// frozen main candidate and complete, successful three-platform evidence.
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CLI_CLIENTS, MANIFEST, readAcceptance, readNodeVersions } from "./client-acceptance.mjs";
import { observationJobName, observationResult, readAttempts } from "./acceptance-job-attempts.mjs";
import { readReports, validateReport } from "./acceptance-result.mjs";

const USAGE = "Usage: client-acceptance-refresh.mjs radar --inventory <file> --reports <dir> --api-dir <dir> --output <dir> [--github-summary <file>]";
const MANIFEST_PATH = "scripts/ci/shared/client-acceptance.json";
const CLIENTS = [...CLI_CLIENTS, "cursor", "workbuddy"];
const RUNNERS = ["ubuntu-24.04", "macos-15", "windows-2025"];
const VERSION = /^(0|[1-9]\d*)(?:\.(0|[1-9]\d*)){2}$/;

function compare(left, right) {
  const a = left.split(".").map(BigInt), b = right.split(".").map(BigInt);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const [x, y] = [a[index] ?? 0n, b[index] ?? 0n];
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function compareVersion(version, accepted) {
  if (!VERSION.test(version ?? "")) return { decision: "not-candidate", reasons: ["VERSION_UNSUPPORTED"] };
  const order = compare(version, accepted);
  if (order === 0) return { decision: "unchanged", reasons: [] };
  if (order < 0) return { decision: "not-candidate", reasons: ["LATEST_OLDER_THAN_ACCEPTED"] };
  return { decision: "candidate", reasons: [] };
}

// JSON.stringify orders integer-like keys numerically, so the unchanged node section keeps the text of the checkout.
function serialize(manifest, source) {
  const node = /^ {2}"node": \{\n(?: {4}.*\n)* {2}\}/m;
  return `${JSON.stringify(manifest, null, 2)}\n`.replace(node, (block) => source.match(node)?.[0] ?? block);
}

// A unified diff with three lines of context from a longest common subsequence of lines; both texts end with a newline.
function unifiedDiff(before, after, path = MANIFEST_PATH) {
  if (before === after) return "";
  const a = before.slice(0, -1).split("\n"), b = after.slice(0, -1).split("\n");
  const common = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) common[i][j] = a[i] === b[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
  }
  // Each line with its kind and the number of old and new lines before it.
  const lines = [];
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    const at = { old: i, new: j };
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push({ ...at, kind: " ", text: a[i] });
      i += 1;
      j += 1;
    } else if (i < a.length && (j === b.length || common[i + 1][j] >= common[i][j + 1])) {
      lines.push({ ...at, kind: "-", text: a[i] });
      i += 1;
    } else {
      lines.push({ ...at, kind: "+", text: b[j] });
      j += 1;
    }
  }
  const hunks = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].kind === " ") continue;
    // Changes at most six unchanged lines apart share a hunk.
    let last = index;
    for (let next = index + 1; next < lines.length && next - last <= 7; next += 1) if (lines[next].kind !== " ") last = next;
    const hunk = lines.slice(Math.max(0, index - 3), last + 4);
    const old = hunk.filter((line) => line.kind !== "+").length, fresh = hunk.filter((line) => line.kind !== "-").length;
    hunks.push(`@@ -${hunk[0].old + (old ? 1 : 0)},${old} +${hunk[0].new + (fresh ? 1 : 0)},${fresh} @@\n`
      + hunk.map((line) => `${line.kind}${line.text}\n`).join(""));
    index = last;
  }
  return `--- a/${path}\n+++ b/${path}\n${hunks.join("")}`;
}

export function render(refresh) {
  const all = Object.entries(refresh.clients);
  const count = all.filter(([, item]) => item.decision === "candidate").length;
  return [`### Client acceptance refresh: ${count} candidate${count === 1 ? "" : "s"}`, "",
    `Compatibility monitor run ${refresh.run.id}, attempt ${refresh.run.attempt}. Nothing was committed or opened: review `
      + `client-acceptance.diff in client-acceptance-refresh-attempt${refresh.run.attempt} and apply it in a reviewed pull request.`, "",
    "| Client | Latest | Accepted | Decision | Reasons |", "| --- | --- | --- | --- | --- |",
    ...all.map(([client, item]) => `| ${client} | ${item.version ?? "none"} | ${
      item.accepted ?? "none"} | ${item.decision} | ${item.reasons
      .concat(item.pendingPlatforms?.length ? [`pending: ${item.pendingPlatforms.join(", ")}`, item.dispatch ?? ""] : []).join("; ") || "none"} |`), "", ""].join("\n");
}

function parseOptions(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const name = /^--([a-z][a-z0-9-]{0,40})$/.exec(args[index])?.[1];
    if (!name || index + 1 >= args.length) throw new Error(USAGE);
    options[name] = args[index + 1];
  }
  return options;
}

// Every candidate is frozen to one run AND attempt; advisory two-OS greens never
// create a manifest or diff. Source metadata comes from the resolver inventory.
export function decideRadarPromotion({ client, section, reports, source, inventory, platformResult, ciContracts, attempts = [] }) {
  const result = { decision: "not-candidate", version: inventory?.version ?? null, accepted: section.accepted.version ?? null, reasons: [], pendingPlatforms: [] };
  const reject = (reason) => ({ ...result, reasons: [reason] });
  if (source.pluginSource !== "main" || reports.some((report) => report?.pluginSource !== "main")) return reject("PLUGIN_SOURCE_NOT_MAIN");
  if (ciContracts !== "success") return reject("CI_CONTRACTS_NOT_SUCCESSFUL");
  if (!["codex", "claude", "opencode", "codebuddy"].includes(client)) return reject("DESKTOP_PROMOTION_REQUIRES_RUNTIME_PROVENANCE");
  if (!inventory || !VERSION.test(inventory.version ?? "") || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(inventory.integrity ?? "")
    || !/^[a-f0-9]{40}$/.test(inventory.shasum ?? "")) return reject("RESOLVED_SOURCE_INVALID");
  const compared = compareVersion(inventory.version, section.accepted.version);
  if (compared.decision !== "candidate" || compared.reasons.length) return { ...result, ...compared };
  const required = RUNNERS, byOs = new Map();
  for (const report of reports) {
    try { validateReport(report); } catch { return reject("REPORT_INVALID"); }
    if (["candidateSha", "packageSha256", "packageArtifactName", "runId"].some((field) => report[field] !== source[field])
      || report.attempt > source.attempt
      || report.expectedVersion !== inventory.version) return reject("PROVENANCE_MISMATCH");
    if (report.layer !== "L3" || report.target !== client || report.channel !== "latest" || report.profile !== "probe"
      || report.node !== readNodeVersions()["24"] || !required.includes(report.os)) return reject("UNIT_MISMATCH");
  }
  for (const os of required) {
    const unit = { target: client, os, node: readNodeVersions()["24"], profile: "probe", expectedVersion: inventory.version };
    const planned = reports.some((report) => report.os === os)
      || attempts.some((entry) => entry.jobs?.some((job) => job.name === observationJobName(unit)));
    if (!planned) continue;
    const observed = observationResult(unit, reports, attempts, source);
    if (observed.status !== "passed") return reject(observed.reason);
    byOs.set(os, observed.report);
  }
  result.pendingPlatforms = required.filter((os) => !byOs.has(os));
  if (result.pendingPlatforms.length) {
    if (!["ubuntu-24.04", "windows-2025"].every((os) => byOs.has(os))) return reject("DAILY_PLATFORMS_INCOMPLETE");
    return { ...result, decision: "radar-proposal", dispatch: `gh workflow run compat-radar.yml --ref main -f plugin_source=main -f include_macos=true -f expected_sha=${source.candidateSha}` };
  }
  if ([...byOs.values()].some((report) => report.attempt !== source.attempt)) return reject("PROVENANCE_MISMATCH");
  if (platformResult !== "success") return reject("PLATFORM_RESULT_NOT_SUCCESSFUL");
  return { ...result, decision: "candidate" };
}
export function proposeRadar({ reports, inventory, source, output, platformResult, ciContracts, attempts = [], manifest = MANIFEST }) {
  const original = readFileSync(manifest, "utf8"), proposed = JSON.parse(original), clients = {};
  const key = `${source.runId}/${source.attempt}`;
  let changed = false;
  for (const client of ["codex", "claude", "opencode", "codebuddy"]) {
    const section = readAcceptance(client, manifest);
    const decision = decideRadarPromotion({ client, section, reports: reports.filter((item) => item?.target === client),
      source, inventory: inventory[client], platformResult, ciContracts, attempts });
    clients[client] = decision;
    if (decision.decision !== "candidate") continue;
    const { version, integrity, shasum } = inventory[client];
    proposed.clients[client].accepted = { version, integrity, shasum,
      provenance: { candidateSha: source.candidateSha, platforms: [...RUNNERS], reportSource: `run:${key}` } };
    changed = true;
  }
  for (const client of ["cursor", "workbuddy"]) {
    const observed = reports.filter((report) => report?.target === client);
    if (observed.length) clients[client] = { decision: "not-candidate", version: null, accepted: null,
      reasons: ["DESKTOP_PROMOTION_REQUIRES_RUNTIME_PROVENANCE"], pendingPlatforms: [] };
  }
  mkdirSync(output, { recursive: true });
  for (const file of ["client-acceptance.proposed.json", "client-acceptance.diff"]) rmSync(join(output, file), { force: true });
  if (changed) {
    const proposal = serialize(proposed, original);
    const file = join(output, "client-acceptance.proposed.json");
    writeFileSync(file, proposal);
    try { for (const client of CLIENTS) readAcceptance(client, file); }
    catch (error) { rmSync(file, { force: true }); throw error; }
    writeFileSync(join(output, "client-acceptance.diff"), unifiedDiff(original, proposal));
  }
  const refresh = { schemaVersion: 1, run: { id: source.runId, attempt: source.attempt }, changed, clients };
  writeFileSync(join(output, "refresh.json"), JSON.stringify(refresh, null, 2) + "\n");
  return refresh;
}

export function runCli(args, { env = process.env, manifest = MANIFEST } = {}) {
  const [command, ...rest] = args;
  const options = parseOptions(rest);
  if (command === "radar" && options.inventory && options.reports && options["api-dir"] && options.output) {
    const input = JSON.parse(readFileSync(options.inventory, "utf8"));
    if (env.GITHUB_RUN_ID === input.runId && env.GITHUB_SHA === input.candidateSha) input.attempt = Number(env.GITHUB_RUN_ATTEMPT);
    const loaded = readReports(options.reports);
    if (loaded.issues.length) throw new Error("REFRESH_REPORTS_INVALID");
    const refresh = proposeRadar({ reports: loaded.reports, inventory: input.clients, source: input,
      output: options.output, platformResult: env.PLATFORM_RESULT, ciContracts: env.CI_CONTRACTS_RESULT,
      attempts: readAttempts(options["api-dir"], input.attempt, input.runId), manifest });
    if (options["github-summary"]) appendFileSync(options["github-summary"], render(refresh));
    return 0;
  }
  throw new Error(USAGE);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (error) {
    console.error(`::error title=Client acceptance refresh::${error.message}`);
    process.exitCode = 1;
  }
}
