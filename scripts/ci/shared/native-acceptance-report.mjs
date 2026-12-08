import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { validateReport } from "./acceptance-result.mjs";

export function nativeReport({ target, profile, expectedVersion, actualVersion = null, checks = [], cleanupConfirmed = false,
  firstFailure = null, durationMs, includeRepoMemory = false }, env = process.env) {
  return validateReport({ schemaVersion: 1, layer: env.ACCEPTANCE_LAYER ?? "L2", target,
    os: env.ACCEPTANCE_OS ?? process.platform, node: process.versions.node,
    channel: env.ACCEPTANCE_CHANNEL ?? "accepted", profile, expectedVersion, actualVersion,
    candidateSha: env.CANDIDATE_SHA ?? env.GITHUB_SHA, packageSha256: env.PACKAGE_SHA256,
    packageArtifactName: env.PACKAGE_ARTIFACT_NAME, runId: env.ACCEPTANCE_RUN_ID ?? env.GITHUB_RUN_ID,
    attempt: Number(env.ACCEPTANCE_ATTEMPT ?? env.GITHUB_RUN_ATTEMPT),
    status: firstFailure || !cleanupConfirmed ? "failed" : "passed", cleanupConfirmed,
    firstFailure: firstFailure ?? (!cleanupConfirmed ? { stage: "cleanup", code: "CLEANUP_UNCONFIRMED", message: "Cleanup could not be confirmed." } : null),
    durationMs, checks, ...(env.PLUGIN_SOURCE ? { pluginSource: env.PLUGIN_SOURCE, repoMemoryIncluded: includeRepoMemory } : {}),
  });
}
export function writeNativeReport(path, input, env) {
  const report = nativeReport(input, env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(report, null, 2) + "\n");
  return report;
}
