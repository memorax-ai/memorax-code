import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { launch, npmCli, requireCheck, terminate } from "./isolated-process-support.mjs";

// npm retries only its HTTP fetches, never setup or package lifecycle scripts.
// Observe the fetch logger without publishing URLs, npm output or credentials.
export function observeDownloadRetries(child, operation, summaryPath) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const consume = (text) => {
    pending += text;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop();
    for (const line of lines) {
      const attempt = Number(/npm http fetch .* attempt (\d+) failed with /.exec(line)?.[1]);
      if (attempt >= 1 && attempt <= 2) {
        const message = `${operation}: HTTP download retry ${attempt}/2 (bounded npm backoff).`;
        console.log(`::warning::${message}`);
        if (summaryPath) appendFileSync(summaryPath, `- ${message}\n`);
      }
    }
  };
  child.stderr.on("data", (chunk) => consume(decoder.write(chunk)));
  child.stderr.once("end", () => consume(decoder.end() + "\n"));
}

export async function downloadNpm(args, { env, cwd, operation, summaryPath, start = launch, timeoutMs = process.platform === "win32" ? 600000 : 180000 }) {
  requireCheck(/^[a-z][a-z-]+$/.test(operation), "DOWNLOAD_OPERATION_INVALID");
  const pending = start(process.execPath, [npmCli(), ...args], {
    env: { ...env, npm_config_update_notifier: "false", npm_config_fetch_retries: "2", npm_config_fetch_retry_mintimeout: "1000",
      npm_config_fetch_retry_maxtimeout: "4000", npm_config_fetch_timeout: "30000", npm_config_loglevel: "http" },
    cwd, timeoutMs,
  });
  observeDownloadRetries(pending.child, operation, summaryPath);
  try {
    const result = await pending.result;
    requireCheck(result.code === 0 && !result.timedOut && !result.signal, "PLATFORM_NPM_DOWNLOAD_FAILED");
    return result;
  } finally { await terminate(pending.child); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await downloadNpm(process.argv.slice(2), { env: process.env, cwd: process.cwd(),
      operation: "terminal-driver", summaryPath: process.env.GITHUB_STEP_SUMMARY });
  } catch { console.error("PLATFORM_NPM_DOWNLOAD_FAILED"); process.exitCode = 1; }
}
