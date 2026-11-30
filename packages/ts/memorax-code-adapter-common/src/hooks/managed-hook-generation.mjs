import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readJsonFile } from "../config-utils.mjs";

export function readEnabledHookGeneration({ client, memoraxCodeHome, clientHome, runtimeDigest, runtimePath }) {
  if (!["cursor", "trae"].includes(client) || typeof runtimeDigest !== "string" || !/^[a-f0-9]{64}$/.test(runtimeDigest)
    || ![memoraxCodeHome, clientHome, runtimePath].every(path => typeof path === "string" && isAbsolute(path))) return;
  try {
    const state = readJsonFile(join(memoraxCodeHome, "adapters", client, "state.json"))?.value;
    const script = join("adapters", client, "runtime", "generations", runtimeDigest, "hooks", "runtime-hook.mjs");
    if (state?.version !== 1 || state.runtime !== client || state.integration !== "hooks"
      || state.enabled !== true || state.installPending === true || state.runtimeDigest !== runtimeDigest
      || comparablePath(state[`${client}Home`]) !== comparablePath(clientHome)
      || comparablePath(state.runtimePath) !== comparablePath(join(memoraxCodeHome, script))) return;
    const expected = comparablePath(join(realpathSync(memoraxCodeHome), script));
    if (comparablePath(realpathSync(state.runtimePath)) === expected
      && comparablePath(realpathSync(runtimePath)) === expected) return state;
  } catch {
    return undefined;
  }
}

function comparablePath(path) {
  if (typeof path !== "string") return undefined;
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
