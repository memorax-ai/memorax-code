import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateReport } from "../shared/acceptance-result.mjs";

export function normalizeWorkbuddyReport(report, bundle, release) {
  validateReport(report);
  const actual = String(bundle.sha256).toLowerCase(), reference = String(release.sha256).toLowerCase();
  const status = actual === reference ? "match" : release.platform === "linux-x64-deb" && release.channel !== "accepted" ? "warning" : "mismatch";
  if (!/^[a-f0-9]{64}$/.test(actual) || !/^[a-f0-9]{64}$/.test(reference) || status === "mismatch"
    || (release.runtimeVersion !== null && release.runtimeVersion !== undefined && bundle.runtimeVersion !== release.runtimeVersion)
    || bundle.desktopVersion !== release.desktopVersion || report.expectedVersion !== bundle.runtimeVersion
    || (report.status === "passed" && report.actualVersion !== bundle.runtimeVersion)) throw new Error("WORKBUDDY_REPORT_PROVENANCE_MISMATCH");
  // The adjacent WorkBuddy version report retains both actual and reference SHA-256.
  return validateReport({ ...report, expectedVersion: release.desktopVersion, actualVersion: report.actualVersion ? release.desktopVersion : null });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [reportPath, bundlePath, releasePath, output] = process.argv.slice(2);
    if (process.argv.length !== 6) throw new Error("WORKBUDDY_REPORT_ARGUMENTS_INVALID");
    const [report, bundle, release] = [reportPath, bundlePath, releasePath].map((file) => JSON.parse(readFileSync(file, "utf8")));
    writeFileSync(output, JSON.stringify(normalizeWorkbuddyReport(report, bundle, release), null, 2) + "\n");
  } catch { console.error("WORKBUDDY_REPORT_PROVENANCE_MISMATCH"); process.exitCode = 1; }
}
