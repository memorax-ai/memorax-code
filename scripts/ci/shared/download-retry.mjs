import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

// Call only for read-only metadata/downloads, never setup, tools or native turns.
export async function retryDownload(operation, action, { wait = delay, warn = console.warn, summary = process.env.GITHUB_STEP_SUMMARY } = {}) {
  if (!/^[a-z][a-z0-9-]{0,60}$/.test(operation)) throw new Error("DOWNLOAD_OPERATION_INVALID");
  for (let attempt = 0; ; attempt++) {
    try { return await action(); }
    catch (error) {
      if (attempt === 2) throw error;
      const message = `${operation}: read-only download retry ${attempt + 1}/2.`;
      warn(`::warning::${message}`);
      if (summary) appendFileSync(summary, `- ${message}\n`);
      await wait(1000 * 2 ** attempt);
    }
  }
}
