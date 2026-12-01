#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertCursorRepoMemoryAgent, holdCursorRepoMemoryLease, runCursorRepoMemoryJob } from "../src/native-repo-memory.mjs";

const helperPath = fileURLToPath(import.meta.url);

try {
  if (process.argv[2] === "lease-guard") {
    await holdCursorRepoMemoryLease(process.argv.slice(3));
  } else {
    const payload = runCursorRepoMemoryJob(process.argv.slice(2), await installedOptions());
    process.stdout.write(JSON.stringify(payload) + "\n");
    if (payload.ok === false) process.exitCode = 1;
  }
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
}

async function installedOptions() {
  const runtimeRoot = dirname(dirname(helperPath));
  const invokedRoot = dirname(dirname(resolve(process.argv[1])));
  // A generation invoking an external symlink still requires its installation record.
  if (relative(runtimeRoot, invokedRoot) && hasInstallation(invokedRoot)
    && relative(runtimeRoot, realpathSync(invokedRoot))) throw new Error("Cursor Repo Memory helper is disabled or superseded");
  if (!hasInstallation(runtimeRoot)) return {};
  const metadata = JSON.parse(readFileSync(join(runtimeRoot, ".memorax-code-package.json"), "utf8"));
  const home = metadata?.memoraxCodeHome, cursorHome = metadata?.cursorHome, runtimeDigest = metadata?.runtimeDigest;
  if (metadata?.version !== 1 || ![home, cursorHome].every(path => typeof path === "string" && isAbsolute(path) && !path.includes("\0"))
    || typeof runtimeDigest !== "string" || !/^[a-f0-9]{64}$/.test(runtimeDigest)) throw new Error("Cursor Repo Memory installation is invalid");
  const common = join(runtimeRoot, "memorax-code-adapter-common", "src", "hooks", "managed-hook-generation.mjs");
  const { readEnabledHookGeneration } = await import(pathToFileURL(common).href);
  return {
    memoraxCodeHome: home,
    assertEnabled() {
      const runtimePath = join(runtimeRoot, "hooks", "runtime-hook.mjs");
      const state = readEnabledHookGeneration({ client: "cursor", memoraxCodeHome: home, clientHome: cursorHome, runtimeDigest, runtimePath });
      const expected = join(realpathSync(home), "adapters", "cursor", "runtime", "generations", runtimeDigest, "hooks", "repo-memory-job.mjs");
      if (!state || relative(expected, realpathSync(helperPath)) !== "") throw new Error("Cursor Repo Memory helper is disabled or superseded");
      assertCursorRepoMemoryAgent(state, cursorHome, runtimeRoot);
    },
  };
}

function hasInstallation(root) {
  return existsSync(join(root, ".memorax-code-package.json")) || existsSync(join(root, "memorax-code-adapter-common"));
}
