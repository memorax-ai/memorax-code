import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const [command, repo, format] = process.argv.slice(2);
if (command !== "validate" || !repo || (format && format !== "--pretty")) {
  throw new Error("fixture validator expects validate REPO [--pretty]");
}

// Only model the validator protocol; canonical bundle rules have Skill integration tests.
const profile = join(repo, ".repo_memory", "PROFILE.md");
const ok = existsSync(profile) && /^fixture_valid: true$/m.test(readFileSync(profile, "utf8"));
const barrier = process.env.REPO_MEMORY_TEST_VALIDATION_BARRIER;
if (barrier && basename(repo) === "source") {
  writeFileSync(`${barrier}.ready`, "");
  const deadline = Date.now() + 15_000;
  while (!existsSync(`${barrier}.release`)) {
    if (Date.now() >= deadline) throw new Error("fixture validation barrier timed out");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
const publicationLock = process.env.REPO_MEMORY_TEST_PUBLICATION_LOCK;
if (publicationLock && basename(repo).endsWith(".tmp")) {
  const lock = JSON.parse(readFileSync(publicationLock, "utf8"));
  if (lock.pid !== process.ppid) throw new Error("publishing worker does not own the repository lock");
}
process.stdout.write(`${JSON.stringify({ ok })}\n`);
process.exitCode = ok ? 0 : 1;
