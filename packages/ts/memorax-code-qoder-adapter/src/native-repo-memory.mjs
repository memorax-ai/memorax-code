import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const adapterRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundled = join(adapterRoot, "memorax-code-adapter-common", "src");
const common = existsSync(bundled) ? bundled : resolve(adapterRoot, "../memorax-code-adapter-common/src");
const { createNativeRepoMemoryRunner } = await import(pathToFileURL(join(common, "repo-memory/native-repo-memory.mjs")).href);

export const { run: runQoderRepoMemoryJob, holdLease: holdQoderRepoMemoryLease } = createNativeRepoMemoryRunner({
  runner: "qoder",
  schema: "qoder_native_repo_memory_job.v1",
  adapterRoot,
  installedPaths,
  delegation: ({ mode, prompt }) => ({
    description: mode === "build" ? "Build repository memory" : "Update repository memory",
    subagent_type: "memorax-repo-memory", run_in_background: true, prompt,
  }),
  delegationInstructions: "Do not invoke the Skill router, repo-read, maintain, start, any client CLI, memorax-cli Search/Add, or another subagent. Keep this ticket and all claim capabilities out of memory requests, traces, authored files, and your final summary.",
  claimInstructions: "This is a Qoder native subagent. Do not call the Skill router, repo-read, maintain, start, any client CLI, memorax-cli Search/Add, or delegate again. Keep all job capabilities out of memory requests, traces, authored files, and your final summary. Author only in the absolute source snapshot path given above; change to that path before directory-dependent commands and never rely on an inherited working directory.",
});

function installedPaths() {
  let metadata;
  try { metadata = JSON.parse(readFileSync(join(adapterRoot, ".memorax-code-package.json"), "utf8")); }
  catch { return {}; }
  if (metadata?.version !== 1) return {};
  const qoderHome = absolutePath(metadata.qoderHome);
  return {
    memoraxCodeHome: absolutePath(metadata.memoraxCodeHome),
    validatorPath: qoderHome && join(qoderHome, "skills/memorax-code/scripts/repo-memory.mjs"),
  };
}

function absolutePath(value) { return typeof value === "string" && isAbsolute(value) && !value.includes("\0") ? value : undefined; }
