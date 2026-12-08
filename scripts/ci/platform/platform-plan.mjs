import { appendFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readNodeVersions } from "../shared/client-acceptance.mjs";
import { validateExpected } from "../shared/acceptance-result.mjs";

export function platformMatrix(versions = readNodeVersions()) {
  return { include: [["ubuntu-24.04", "24"], ["macos-15", "24"], ["windows-2025", "24"], ["ubuntu-24.04", "20"]]
    .map(([os, node]) => ({ os, node, nodeVersion: versions[node] })) };
}
export function platformExpected(source, expectedVersion, matrix = platformMatrix()) {
  return validateExpected({ schemaVersion: 1, ...source, units: matrix.include.map((cell) => ({
    layer: "L1", target: "platform", os: cell.os, node: cell.nodeVersion, channel: "candidate", profile: "platform", expectedVersion,
  })) });
}
export function sourceFromEnv(env = process.env) {
  return { candidateSha: env.CANDIDATE_SHA, packageSha256: env.PACKAGE_SHA256, packageArtifactName: env.PACKAGE_ARTIFACT_NAME,
    runId: env.ACCEPTANCE_RUN_ID, attempt: Number(env.ACCEPTANCE_ATTEMPT) };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, output] = process.argv.slice(2);
  if (command === "matrix" && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify(platformMatrix())}\n`);
  else if (command === "expected" && output) writeFileSync(output, JSON.stringify(platformExpected(sourceFromEnv(), process.env.PACKAGE_VERSION), null, 2) + "\n");
  else throw new Error("PLATFORM_PLAN_ARGUMENTS_INVALID");
}
