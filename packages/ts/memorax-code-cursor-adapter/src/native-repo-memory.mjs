import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const adapterRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundled = join(adapterRoot, "memorax-code-adapter-common", "src");
const common = existsSync(bundled) ? bundled : resolve(adapterRoot, "../memorax-code-adapter-common/src");
const { createNativeRepoMemoryRunner } = await import(pathToFileURL(join(common, "repo-memory/native-repo-memory.mjs")).href);

export const { run: runCursorRepoMemoryJob, holdLease: holdCursorRepoMemoryLease } = createNativeRepoMemoryRunner({
  runner: "cursor",
  schema: "cursor_native_repo_memory_job.v1",
  adapterRoot,
  delegation: ({ referencePath, prompt }) => ({ name: "memorax-repo-memory", background: true, referencePath, prompt }),
  delegationInstructions: "Do not invoke maintain, start, a client CLI, or another subagent.",
  claimInstructions: "This is a Cursor native subagent. Do not call the Skill router, repo-read, maintain, start, any client CLI, or delegate again.",
});

export function assertCursorRepoMemoryAgent(state, cursorHome, generationRoot) {
  const expected = agentDigest(generationRoot);
  if (!expected || agentDigest(cursorHome) !== expected
    || (state.repoMemoryAgentDigest !== undefined && state.repoMemoryAgentDigest !== expected)) {
    throw new Error("Cursor Repo Memory agent is unavailable or changed");
  }
}

function agentDigest(root) {
  const directory = join(root, "agents");
  const file = join(directory, "memorax-repo-memory.md");
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()
    || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
