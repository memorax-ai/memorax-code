#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { antigravityRepoMemoryAgentPath, antigravitySkillPath } from "../src/adapter-paths.mjs";
import { holdAntigravityRepoMemoryLease, runAntigravityRepoMemoryJob } from "../src/native-repo-memory.mjs";

const helperPath = fileURLToPath(import.meta.url);
const runtimeRoot = dirname(dirname(helperPath));

try {
  if (process.argv[2] === "lease-guard") {
    await holdAntigravityRepoMemoryLease(process.argv.slice(3));
  } else {
    const payload = runAntigravityRepoMemoryJob(process.argv.slice(2), installedOptions());
    process.stdout.write(JSON.stringify(payload) + "\n");
    if (payload.ok === false) process.exitCode = 1;
  }
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
}

function installedOptions() {
  const metadataPath = join(runtimeRoot, ".memorax-code-package.json");
  // The source-tree helper remains directly testable; deployed generations
  // always carry both the common runtime and their private installation record.
  if (!existsSync(metadataPath) && !existsSync(join(runtimeRoot, "memorax-code-adapter-common"))) return {};
  const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
  const home = metadata.memoraxCodeHome, antigravityHome = metadata.antigravityHome;
  if (metadata.version !== 1 || !absolutePath(home) || !absolutePath(antigravityHome) || !/^[a-f0-9]{64}$/.test(metadata.runtimeDigest)) throw new Error("Antigravity Repo Memory installation is invalid");
  return {
    memoraxCodeHome: home,
    validatorPath: join(antigravitySkillPath(antigravityHome), "scripts", "repo-memory.mjs"),
    assertEnabled() {
      const state = JSON.parse(readFileSync(join(home, "adapters", "antigravity", "state.json"), "utf8"));
      const generation = join(home, "adapters", "antigravity", "runtime", "generations", metadata.runtimeDigest);
      if (state.version !== 1 || state.runtime !== "antigravity" || state.integration !== "hooks"
        || state.enabled !== true || (state.installPending !== undefined && state.installPending !== false)
        || state.antigravityHome !== antigravityHome
        || state.runtimeDigest !== metadata.runtimeDigest || state.runtimePath !== join(generation, "hooks", "runtime-hook.mjs")
        || realpathSync(join(generation, "hooks", "repo-memory-job.mjs")) !== helperPath) throw new Error("Antigravity Repo Memory helper is disabled or superseded");
      if (!/^[a-f0-9]{64}$/.test(state.agentDigest)
        || digest(antigravityRepoMemoryAgentPath(antigravityHome)) !== state.agentDigest
        || digest(join(generation, "agents", "memorax-repo-memory.md")) !== state.agentDigest) throw new Error("Antigravity Repo Memory agent is unavailable or changed");
    },
  };
}

function absolutePath(value) { return typeof value === "string" && isAbsolute(value) && !value.includes("\0"); }
function digest(path) { return lstatSync(path).isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : undefined; }
