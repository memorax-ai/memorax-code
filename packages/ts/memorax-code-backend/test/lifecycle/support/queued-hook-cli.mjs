// This fixture occupies the npm wrapper's Backend entrypoint. It waits after real
// generation staging, then invokes the real Backend CLI with its original argv.
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const { gate, backend } = JSON.parse(process.env.TEST_RECOVERY_BARRIER);
delete process.env.TEST_RECOVERY_BARRIER;
const pending = JSON.parse(process.env.MEMORAX_CODE_PENDING_CLIENT_HOOK_RUNTIME_V1);
writeFileSync(join(gate, "ready.tmp"), JSON.stringify({
  client: process.env.MEMORAX_CODE_HOOK_RECOVERY_CLIENT,
  generation: pending.generation.generationId,
}));
renameSync(join(gate, "ready.tmp"), join(gate, "ready.json"));
const deadline = Date.now() + 30_000;
while (!existsSync(join(gate, "release"))) {
  if (Date.now() >= deadline) throw new Error("user lifecycle operation did not release the recovery fixture");
  await delay(20);
}

const log = console.log;
console.log = (...args) => {
  if (typeof args[0] === "string" && args[0].startsWith("{")) {
    const report = JSON.parse(args[0]);
    if (report.action === "start") writeFileSync(join(gate, "report.json"), JSON.stringify({
      ok: report.ok, skipped: report.skipped, reason: report.reason,
      hasBackend: Object.hasOwn(report, "backend"), consumed: !Object.hasOwn(process.env, "MEMORAX_CODE_HOOK_RECOVERY_CLIENT"),
    }));
  }
  log(...args);
};
await import(backend);
