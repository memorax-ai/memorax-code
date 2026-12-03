import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validateReport } from "./acceptance-result.mjs";
import { NPM_CLIENTS } from "./ci-evidence.mjs";
import { readNodeVersions } from "./client-acceptance.mjs";
import { retryDownload } from "./download-retry.mjs";
import { resolveLatest as cursorLatest } from "../cursor/cursor-app-release.mjs";
import { resolveLatest as workbuddyLatest, parseWingetManifest } from "../codebuddy-workbuddy/workbuddy-release-matrix.mjs";

export async function publicJson(url) {
  return retryDownload("registry-metadata", async () => {
    const response = await fetch(url, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error("RADAR_METADATA_HTTP_FAILED");
    const text = await response.text();
    if (Buffer.byteLength(text) > 4 * 1024 * 1024) throw new Error("RADAR_METADATA_TOO_LARGE");
    return JSON.parse(text);
  });
}
async function resolveWorkbuddyRadar() {
  const { parseDocument } = await import(pathToFileURL(process.env.WORKBUDDY_YAML_MODULE).href);
  return workbuddyLatest({ mode: "radar", parseYaml: (source) => parseWingetManifest(source, parseDocument) });
}
export async function resolveRadar({ includeMacos = false, weekly = false, releaseDay = false, fetchJson = publicJson,
  resolveCursor = () => cursorLatest({ verifyLinux: true }), resolveWorkbuddy = resolveWorkbuddyRadar } = {}) {
  const clients = {}, include = [], nodeVersion = readNodeVersions()["24"];
  for (const [client, name] of Object.entries(NPM_CLIENTS)) {
    const item = await fetchJson(`https://registry.npmjs.org/${name.replace("/", "%2F")}/latest`);
    if (item.name !== name || !/^\d+\.\d+\.\d+$/.test(item.version ?? "") || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(item.dist?.integrity ?? "")
      || !/^[a-f0-9]{40}$/.test(item.dist?.shasum ?? "")) throw new Error("RADAR_CLIENT_SOURCE_INVALID");
    clients[client] = { version: item.version, integrity: item.dist.integrity, shasum: item.dist.shasum };
    for (const os of ["ubuntu-24.04", "windows-2025", ...(includeMacos ? ["macos-15"] : [])]) include.push({ client, os, node: "24", nodeVersion,
      version: item.version, integrity: item.dist.integrity, shasum: item.dist.shasum, channel: "latest", profile: "probe",
      repoMemoryIncluded: !releaseDay && (os === "ubuntu-24.04" || (weekly && os === "windows-2025")) });
  }
  let cursor, workbuddy = { include: [] };
  if (weekly) {
    cursor = await retryDownload("cursor-metadata", resolveCursor);
    workbuddy = await retryDownload("workbuddy-metadata", resolveWorkbuddy);
    workbuddy = { ...workbuddy, include: workbuddy.include.map((row) => ({ ...row, repoMemoryIncluded: row.profile === "probe" })) };
  }
  return { clients, cli: { include }, workbuddy, cursor };
}
export function radarExpected(inventory, source) {
  const units = inventory.cli.include.map((row) => ({ layer: "L3", target: row.client, os: row.os, node: row.nodeVersion,
    channel: "latest", profile: row.profile, expectedVersion: row.version, repoMemoryIncluded: Boolean(row.repoMemoryIncluded) }));
  for (const row of inventory.workbuddy.include) units.push({ layer: "L3", target: "workbuddy", os: row.os, node: row.nodeVersion,
    channel: "latest", profile: row.profile, expectedVersion: row.release.desktopVersion, repoMemoryIncluded: Boolean(row.repoMemoryIncluded) });
  if (inventory.cursor) units.push({ layer: "L3", target: "cursor", os: "ubuntu-24.04", node: readNodeVersions()["24"],
    channel: "latest", profile: "full", expectedVersion: inventory.cursor.latest["linux-x64"].version });
  return { schemaVersion: 1, ...source, clients: inventory.clients, units };
}
export function normalizeWorkbuddyReport(report, bundle, release) {
  validateReport(report);
  const actual = String(bundle.sha256).toLowerCase(), reference = String(release.sha256).toLowerCase();
  const status = actual === reference ? "match" : release.platform === "linux-x64-deb" ? "warning" : "mismatch";
  if (!/^[a-f0-9]{64}$/.test(actual) || !/^[a-f0-9]{64}$/.test(reference) || status === "mismatch"
    || bundle.desktopVersion !== release.desktopVersion || report.expectedVersion !== bundle.runtimeVersion
    || (report.status === "passed" && report.actualVersion !== bundle.runtimeVersion)) throw new Error("WORKBUDDY_REPORT_PROVENANCE_MISMATCH");
  // The adjacent WorkBuddy version report retains both actual and reference SHA-256.
  return validateReport({ ...report, expectedVersion: release.desktopVersion, actualVersion: report.actualVersion ? release.desktopVersion : null });
}

export async function downloadPublished(directory) {
  const metadata = await publicJson("https://registry.npmjs.org/@memorax%2Fmemorax-code/latest");
  if (metadata.name !== "@memorax/memorax-code" || !/^\d+\.\d+\.\d+$/.test(metadata.version)
    || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(metadata.dist?.integrity ?? "")
    || metadata.dist.tarball !== `https://registry.npmjs.org/@memorax/memorax-code/-/memorax-code-${metadata.version}.tgz`) throw new Error("PUBLISHED_SOURCE_INVALID");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `memorax-memorax-code-${metadata.version}.tgz`);
  await retryDownload("published-package", async () => {
    const response = await fetch(metadata.dist.tarball, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(90_000) });
    if (!response.ok) throw new Error("PUBLISHED_DOWNLOAD_FAILED");
    const content = Buffer.from(await response.arrayBuffer());
    if (content.length > 100_000_000 || `sha512-${createHash("sha512").update(content).digest("base64")}` !== metadata.dist.integrity
      || createHash("sha1").update(content).digest("hex") !== metadata.dist.shasum) throw new Error("PUBLISHED_INTEGRITY_MISMATCH");
    writeFileSync(path, content, { mode: 0o600 });
  });
  return metadata.version;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command, path] = process.argv.slice(2);
    if (command === "resolve") {
      const inventory = await resolveRadar({ includeMacos: process.env.INCLUDE_MACOS === "true", weekly: process.env.INCLUDE_WEEKLY === "true", releaseDay: process.env.RELEASE_DAY === "true" });
      mkdirSync(path, { recursive: true }); writeFileSync(join(path, "inventory.json"), JSON.stringify(inventory));
      if (inventory.cursor) writeFileSync(join(path, "cursor-app-releases.json"), JSON.stringify(inventory.cursor));
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `cursor-version=${inventory.cursor?.latest["linux-x64"].version ?? ""}\nnode-version=${readNodeVersions()["24"]}\nmatrix=${JSON.stringify(inventory.cli)}\nworkbuddy=${JSON.stringify({ include: inventory.workbuddy.include.filter((row) => row.profile !== "static-package") })}\nworkbuddy-static=${JSON.stringify({ include: inventory.workbuddy.include.filter((row) => row.profile === "static-package") })}\n`);
    } else if (command === "normalize-workbuddy") {
      const report = validateReport(JSON.parse(readFileSync(join(path, "native.json"), "utf8")));
      const bundle = JSON.parse(readFileSync(join(path, "workbuddy-bundle.json"), "utf8"));
      const release = JSON.parse(readFileSync(join(path, "workbuddy-release.json"), "utf8"));
      const normalized = normalizeWorkbuddyReport(report, bundle, release);
      writeFileSync(join(path, "acceptance.json"), JSON.stringify(normalized) + "\n");
    } else if (command === "published") console.log(await downloadPublished(path));
    else if (command === "expected") {
      const inventory = JSON.parse(readFileSync(join(path, "inventory.json"), "utf8"));
      const expected = radarExpected(inventory, { candidateSha: process.env.GITHUB_SHA, packageSha256: process.env.PACKAGE_SHA256,
        packageArtifactName: process.env.PACKAGE_ARTIFACT_NAME, runId: process.env.GITHUB_RUN_ID, attempt: Number(process.env.GITHUB_RUN_ATTEMPT), pluginSource: process.env.PLUGIN_SOURCE });
      writeFileSync(join(path, "expected.json"), JSON.stringify(expected, null, 2) + "\n");
    } else throw new Error("RADAR_PLAN_ARGUMENTS_INVALID");
  } catch { console.error("RADAR_PLAN_FAILED"); process.exitCode = 1; }
}
