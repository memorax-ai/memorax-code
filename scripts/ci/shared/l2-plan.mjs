import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_CLIENTS, macosSerialPlan, npmMatrix, readAcceptance, readNodeVersions } from "./client-acceptance.mjs";
import { validateExpected } from "./acceptance-result.mjs";

export function l2Unit(row) {
  return { layer: row.layer ?? "L2", target: row.client, os: row.os, node: row.nodeVersion, channel: row.channel,
    profile: row.profile, expectedVersion: row.version };
}
export function expectedL2(rows, env = process.env) {
  return validateExpected({ schemaVersion: 1, candidateSha: env.CANDIDATE_SHA ?? env.GITHUB_SHA,
    packageSha256: env.PACKAGE_SHA256, packageArtifactName: env.PACKAGE_ARTIFACT_NAME,
    runId: env.ACCEPTANCE_RUN_ID ?? env.GITHUB_RUN_ID, attempt: Number(env.ACCEPTANCE_ATTEMPT ?? env.GITHUB_RUN_ATTEMPT),
    units: rows.map(l2Unit) });
}
export function desktopRows(client, rows) {
  if (!["cursor", "workbuddy"].includes(client) || !Array.isArray(rows) || !rows.length) throw new Error("DESKTOP_PLAN_INVALID");
  return rows.map((row) => ({ ...row, client,
    version: client === "cursor" ? row.cursor : row.release?.desktopVersion,
    channel: client === "cursor" ? row.channel : row.release?.channel }));
}
export function planL2(selectedClients, { mode = "pr", file } = {}) {
  const macos = macosSerialPlan({ selectedClients, mode, file });
  const active = CLI_CLIENTS.filter((client) => selectedClients.includes(client)).flatMap((client) => {
    const section = readAcceptance(client, file);
    return npmMatrix(client, section, readNodeVersions(file), { mode, osScope: "non-macos" }).include
      .filter((row) => row.channel.split("+").includes("accepted") && row.node === "24")
      .map((row) => ({ ...row, channel: "accepted", profile: "active-transition" }))
      .sort((a, b) => Number(b.os === "windows-2025") - Number(a.os === "windows-2025"));
  });
  return { macos, active: { include: active } };
}
export function releaseUpgradePlan(version, file) {
  const nodeVersion = readNodeVersions(file)["24"];
  const base = { version, node: "24", nodeVersion, channel: "candidate", profile: "release-upgrade" };
  return { include: [
    ...["ubuntu-24.04", "macos-15", "windows-2025"].map((os) => ({ ...base, client: "platform", scope: "platform", layer: "L1", os })),
    ...CLI_CLIENTS.map((client) => { const entry = readAcceptance(client, file).accepted;
      return { ...base, client, scope: "client", layer: "L2", os: "ubuntu-24.04", clientVersion: entry.version, integrity: entry.integrity, shasum: entry.shasum }; }),
  ] };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === "expected" && process.argv.length === 4) {
      const rows = JSON.parse(process.env.L2_ROWS);
      writeFileSync(process.argv[3], JSON.stringify(expectedL2(Array.isArray(rows) ? rows : rows.include), null, 2) + "\n");
    } else if (process.argv[2] === "expected-desktop" && process.argv.length === 5) {
      const rows = JSON.parse(process.env.L2_ROWS);
      writeFileSync(process.argv[4], JSON.stringify(expectedL2(desktopRows(process.argv[3], rows.include)), null, 2) + "\n");
    } else if (process.argv.length === 2) {
      const scope = JSON.parse(process.env.SCOPE_JSON ?? "{}");
      const mode = process.env.MATRIX_MODE ?? "pr";
      const selected = CLI_CLIENTS.filter((client) => mode === "release" || scope[client] === "true");
      const plan = planL2(selected, { mode });
      appendFileSync(process.env.GITHUB_OUTPUT, `macos=${JSON.stringify(plan.macos)}\nactive=${JSON.stringify(plan.active)}\n`);
      if (mode === "release") appendFileSync(process.env.GITHUB_OUTPUT, `upgrade=${JSON.stringify(releaseUpgradePlan(JSON.parse(readFileSync(new URL("../../../packages/npm/memorax-code/package.json", import.meta.url))).version))}\n`);
      for (const client of selected) {
        const rows = npmMatrix(client, readAcceptance(client), readNodeVersions(), { mode, osScope: "non-macos" }).include;
        appendFileSync(process.env.GITHUB_OUTPUT, `${client}-units=${JSON.stringify(rows.map(l2Unit))}\n`);
      }
    } else {
      throw new Error("L2_PLAN_ARGUMENTS_INVALID");
    }
  } catch { console.error("L2_PLAN_INVALID"); process.exitCode = 1; }
}
