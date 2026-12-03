import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadNpm } from "../shared/npm-download.mjs";
export { downloadNpm, observeDownloadRetries } from "../shared/npm-download.mjs";

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await downloadNpm(process.argv.slice(2), { env: process.env, cwd: process.cwd(),
      operation: "terminal-driver", summaryPath: process.env.GITHUB_STEP_SUMMARY });
  } catch { console.error("PLATFORM_NPM_DOWNLOAD_FAILED"); process.exitCode = 1; }
}
