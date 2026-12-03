// Pinned client acceptance inputs for pull requests. client-acceptance.json records each native client's baseline and its
// most recently accepted version: per platform the download source, the SHA-256 or npm integrity, and the runs that
// accepted them. A pull request installs exactly these inputs; the compatibility monitor and release acceptance keep
// resolving official latest releases, and an accepted version changes only through a reviewed update of the manifest.
// A missing entry, an unreadable manifest or an integrity mismatch fails the run: nothing falls back to a latest lookup.
import { execFile } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { NPM_CLIENTS } from "./ci-evidence.mjs";

const exec = promisify(execFile);
export const MANIFEST = fileURLToPath(new URL("./client-acceptance.json", import.meta.url));
export const CHANNELS = ["baseline", "accepted"];
const REGISTRY = "https://registry.npmjs.org/";
// Each npm client also runs its baseline on its oldest supported Node, as the latest-resolving steps do.
const NODE_FLOOR = { codex: "20", opencode: "20", claude: "22", codebuddy: "20" };
// Every Node major a native matrix runs; the manifest pins each to one exact release.
const NODE_MAJORS = ["20", "22", "24"];
const LABELS = { codex: "Codex", opencode: "OpenCode", claude: "Claude Code", codebuddy: "CodeBuddy Code" };
const PLATFORMS = ["ubuntu-24.04", "macos-15", "windows-2025"];
const RUN = /^[1-9]\d{0,15}\/[1-9]\d{0,3}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function fail(code) { throw Object.assign(new Error(code), { code }); }
function check(value, code = "CLIENT_ACCEPTANCE_INVALID") { if (!value) fail(code); }
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value, keys) => isObject(value) && Object.keys(value).every((key) => keys.includes(key));
const text = (value) => typeof value === "string" && value.length > 0 && value.length <= 400 && !/[\0-\x1f]/.test(value);
const npmClient = (client) => typeof client === "string" && Object.hasOwn(NPM_CLIENTS, client);

function validRun(run) {
  return only(run, ["event", "pullRequest", "head", "date", "rerun"]) && ["pull_request", "schedule", "workflow_dispatch"].includes(run.event)
    && (run.event === "pull_request" ? Number.isSafeInteger(run.pullRequest) && run.pullRequest > 0 : run.pullRequest === undefined)
    && /^[a-f0-9]{40}$/.test(run.head ?? "") && DATE.test(run.date ?? "") && [undefined, "single-job", "all-jobs"].includes(run.rerun);
}

// Every pinned version cites at least one run that passed it; failed cells and rechecks stay on record.
function validRecords(records, runs) {
  return Array.isArray(records) && records.every((record) => only(record, ["run", "result", "failed", "note"])
    && typeof record.run === "string" && Object.hasOwn(runs, record.run)
    && (record.result === "passed" ? record.failed === undefined
      : record.result === "failed" && Array.isArray(record.failed) && record.failed.length > 0 && record.failed.every(text))
    && (record.note === undefined || text(record.note))) && records.some((record) => record.result === "passed");
}

function validateNpm(client, section) {
  check(only(section, ["package", "registry", ...CHANNELS, "deferred"]) && section.package === NPM_CLIENTS[client]
    && section.registry === REGISTRY);
  for (const channel of CHANNELS) {
    const entry = section[channel];
    check(only(entry, ["version", "integrity", "shasum", "acceptance"]) && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(entry.version ?? "")
      && /^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity ?? "") && /^[a-f0-9]{40}$/.test(entry.shasum ?? ""));
  }
  if (section.accepted.version === section.baseline.version) {
    check(section.accepted.integrity === section.baseline.integrity && section.accepted.shasum === section.baseline.shasum);
  }
}

function freeze(value) {
  if (value !== null && typeof value === "object") Object.values(value).forEach(freeze);
  return Object.freeze(value);
}

function readManifest(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { fail("CLIENT_ACCEPTANCE_UNREADABLE"); }
}

// Read and validate one client's section. Cursor and WorkBuddy releases are checked further by their own validators.
export function readAcceptance(client, file = MANIFEST) {
  return validateAcceptance(client, readManifest(file));
}

export function validateAcceptance(client, manifest) {
  check(isObject(manifest) && manifest.schemaVersion === 1 && isObject(manifest.runs) && isObject(manifest.clients)
    && Object.entries(manifest.runs).every(([key, run]) => RUN.test(key) && validRun(run))
    && (manifest.gaps === undefined || (Array.isArray(manifest.gaps) && manifest.gaps.every(text))));
  check(typeof client === "string" && Object.hasOwn(manifest.clients, client) && isObject(manifest.clients[client]),
    "CLIENT_ACCEPTANCE_CLIENT_MISSING");
  const section = manifest.clients[client];
  for (const channel of CHANNELS) check(Object.hasOwn(section, channel) && isObject(section[channel]), "CLIENT_ACCEPTANCE_CHANNEL_MISSING");
  // WorkBuddy versions differ per platform, so each platform carries its own acceptance records.
  const entries = client === "workbuddy" ? CHANNELS.flatMap((channel) => {
    check(isObject(section[channel].platforms) && Object.keys(section[channel].platforms).length > 0, "CLIENT_ACCEPTANCE_CHANNEL_MISSING");
    return Object.values(section[channel].platforms);
  }) : CHANNELS.map((channel) => section[channel]);
  for (const entry of entries) check(validRecords(entry?.acceptance, manifest.runs));
  check(section.deferred === undefined || (Array.isArray(section.deferred) && section.deferred.every((item) =>
    only(item, ["version", "platforms", "date", "runs", "reason"]) && text(item.version) && text(item.reason) && DATE.test(item.date ?? "")
    && (item.platforms === undefined || (Array.isArray(item.platforms) && item.platforms.every(text)))
    && Array.isArray(item.runs) && item.runs.every((run) => typeof run === "string" && Object.hasOwn(manifest.runs, run)))));
  if (npmClient(client)) validateNpm(client, section);
  else check(only(section, [...CHANNELS, "deferred"]));
  return freeze(section);
}

// The exact Node release of each major, for every run that builds a native matrix, not only pull requests. Jobs outside the
// matrices read the root .node-version, which equals the pinned 24 release.
export function readNodeVersions(file = MANIFEST) {
  return validateNodeVersions(readManifest(file));
}

export function validateNodeVersions(manifest) {
  const versions = manifest?.node;
  check(only(versions, NODE_MAJORS) && NODE_MAJORS.every((major) => typeof versions[major] === "string"
    && new RegExp(`^${major}\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$`).test(versions[major])), "CLIENT_ACCEPTANCE_NODE_INVALID");
  return Object.freeze({ ...versions });
}

// A cell keeps its Node major, which job and artifact names and report matching use, and gains the exact release that
// setup-node installs. A major without a pinned release fails.
export function pinNodeVersions(include, versions = readNodeVersions()) {
  return include.map((cell) => {
    check(typeof cell.node === "string" && Object.hasOwn(versions, cell.node), "CLIENT_ACCEPTANCE_NODE_INVALID");
    return { ...cell, nodeVersion: versions[cell.node] };
  });
}

// Channel is descriptive, not part of execution identity. The profile and Node
// release remain distinct even when baseline and accepted name the same source.
export function deduplicateMatrix(rows, sourceOf) {
  const unique = new Map();
  for (const row of rows) {
    const key = JSON.stringify([sourceOf(row), row.os, row.node, row.profile]);
    const previous = unique.get(key);
    if (previous) previous.channel = [...new Set([...previous.channel.split("+"), ...row.channel.split("+")])].sort((a, b) => ["baseline", "accepted", "latest"].indexOf(a) - ["baseline", "accepted", "latest"].indexOf(b)).join("+");
    else unique.set(key, { ...row });
  }
  return [...unique.values()];
}

export function npmMatrix(client, section, nodeVersions = readNodeVersions(), { mode = "pr", osScope = "all" } = {}) {
  check(npmClient(client) && ["pr", "release", "radar"].includes(mode) && ["all", "macos", "non-macos"].includes(osScope), "CLIENT_ACCEPTANCE_ARGUMENTS_INVALID");
  const rows = mode === "radar"
    ? ["ubuntu-24.04", "windows-2025"].map((os) => ({ os, node: "24", [client]: section.latest.version, channel: "latest", profile: "probe" }))
    : [
      ...PLATFORMS.map((os) => ({ os, node: "24", [client]: section.accepted.version, channel: "accepted", profile: "probe" })),
      { os: "ubuntu-24.04", node: "24", [client]: section.baseline.version, channel: "baseline", profile: "probe" },
      ...(mode === "release" ? [{ os: "ubuntu-24.04", node: NODE_FLOOR[client], [client]: section.baseline.version, channel: "baseline", profile: "probe" }] : []),
    ];
  const sourced = rows.map((row) => ({ ...row, client, version: row[client], package: section.package, registry: section.registry,
    integrity: section[row.channel].integrity, shasum: section[row.channel].shasum }));
  const include = deduplicateMatrix(sourced, (row) => [row.version, row.package, row.registry, row.integrity, row.shasum])
    .filter((row) => osScope === "all" || (row.os === "macos-15") === (osScope === "macos"));
  return { include: pinNodeVersions(include, nodeVersions) };
}

export const CLI_CLIENTS = ["codex", "opencode", "claude", "codebuddy"];
export function macosSerialPlan({ selectedClients, mode = "pr", file } = {}) {
  check(Array.isArray(selectedClients) && new Set(selectedClients).size === selectedClients.length
    && selectedClients.every((client) => CLI_CLIENTS.includes(client)) && ["pr", "release"].includes(mode), "CLIENT_ACCEPTANCE_ARGUMENTS_INVALID");
  return CLI_CLIENTS.filter((client) => selectedClients.includes(client)).flatMap((client) =>
    npmMatrix(client, readAcceptance(client, file), readNodeVersions(file), { mode, osScope: "macos" }).include);
}

// The registry must still serve each pinned version with its recorded integrity, so the install gets exactly that tarball.
export async function verifyNpm(section, { npm = ["npm"] } = {}) {
  const [file, ...args] = npm;
  for (const channel of CHANNELS) {
    const { version, integrity, shasum } = section[channel];
    let dist;
    try {
      const { stdout } = await exec(file, [...args, "view", `${section.package}@${version}`, "dist.integrity", "dist.shasum", "--json",
        `--registry=${section.registry}`], { timeout: 30_000, maxBuffer: 64 * 1024, encoding: "utf8" });
      dist = JSON.parse(stdout);
    } catch { fail("CLIENT_ACCEPTANCE_LOOKUP_FAILED"); }
    check(dist?.["dist.integrity"] === integrity && dist["dist.shasum"] === shasum, "CLIENT_ACCEPTANCE_INTEGRITY_MISMATCH");
  }
}

export async function runCli(args, { env = process.env, npm, file } = {}) {
  const [command, client, ...rest] = args, options = {};
  check(rest.length % 2 === 0, "CLIENT_ACCEPTANCE_ARGUMENTS_INVALID");
  for (let index = 0; index < rest.length; index += 2) {
    check(["--mode", "--os-scope"].includes(rest[index]) && !Object.hasOwn(options, rest[index]), "CLIENT_ACCEPTANCE_ARGUMENTS_INVALID");
    options[rest[index]] = rest[index + 1];
  }
  const mode = options["--mode"] ?? "pr", osScope = options["--os-scope"] ?? "all";
  check(command === "npm-matrix" && ["pr", "release", "radar"].includes(mode) && ["all", "macos", "non-macos"].includes(osScope) && npmClient(client), "CLIENT_ACCEPTANCE_ARGUMENTS_INVALID");
  let section = readAcceptance(client, file);
  const nodeVersions = readNodeVersions(file);
  if (mode === "radar") {
    const [file, ...prefix] = npm ?? ["npm"];
    const { stdout } = await exec(file, [...prefix, "view", `${section.package}@latest`, "version", "dist", "--json", `--registry=${section.registry}`], { timeout: 30_000, maxBuffer: 64 * 1024 });
    const latest = JSON.parse(stdout);
    check(/^\d+\.\d+\.\d+$/.test(latest.version) && /^sha512-/.test(latest.dist?.integrity) && /^[a-f0-9]{40}$/.test(latest.dist?.shasum), "CLIENT_ACCEPTANCE_LOOKUP_FAILED");
    section = { ...section, latest: { version: latest.version, integrity: latest.dist.integrity, shasum: latest.dist.shasum } };
  } else await verifyNpm(section, { npm });
  const matrix = npmMatrix(client, section, nodeVersions, { mode, osScope });
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `matrix=${JSON.stringify(matrix)}\n`);
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, mode === "radar"
      ? `${LABELS[client]} latest **${section.latest.version}**: ${matrix.include.length} non-blocking Ubuntu/Windows probes.\n`
      : `${LABELS[client]} pinned acceptance inputs: baseline **${section.baseline.version}**, `
        + `accepted **${section.accepted.version}**; registry integrity verified for both.\n\n`
        + `${matrix.include.length} required native jobs; no latest lookup and no version fallback.\n`);
  }
  return matrix;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await runCli(process.argv.slice(2)))); }
  catch (error) {
    const code = /^CLIENT_ACCEPTANCE_[A-Z_]+$/.test(error?.code ?? "") ? error.code : "CLIENT_ACCEPTANCE_FAILED";
    console.error(`${code}: the pinned client inputs were not verified; no latest lookup or fallback.`);
    process.exitCode = 1;
  }
}
