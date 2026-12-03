// Loaded by NODE_OPTIONS only in the isolated consumer. Candidate bytes are
// never repacked or patched. Fail/interrupt the real npm postinstall boundary.
import { basename, join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
if (basename(process.argv[1] ?? "") === "memorax-code-plugin-postinstall.mjs" && process.env.PLATFORM_FAULT_MODE) {
  const transition = JSON.parse(readFileSync(join(process.env.MEMORAX_CODE_HOME, "runtime/install/package-transition.json"), "utf8"));
  if (transition.state !== "retired") process.exit(91);
  let exited = false;
  try { process.kill(Number(process.env.PLATFORM_OLD_PID), 0); } catch (error) { exited = error.code === "ESRCH"; }
  if (!exited) process.exit(92);
  writeFileSync(process.env.PLATFORM_FAULT_MARKER, JSON.stringify({ stage: "postinstall", state: "retired", oldProcessExited: true }));
  if (process.env.PLATFORM_FAULT_MODE === "fail") process.exit(23);
  if (process.env.PLATFORM_FAULT_MODE !== "hold") process.exit(93);
  await new Promise(() => { setInterval(() => {}, 1000); });
}
