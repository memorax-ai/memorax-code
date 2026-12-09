import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { withJsonFileLock } from "../../memorax-code-adapter-common/src/config-utils.mjs";
import { writePrivateJsonRecord } from "../../memorax-code-adapter-common/src/runtime-record.mjs";
import { piAdapterPaths, PI_ADAPTER } from "./adapter-paths.mjs";

export function isManagedRuntimeEnabled(options) {
  try {
    const paths = piAdapterPaths(options);
    if (paths.statePath !== options.statePath || !/^[a-f0-9]{64}$/.test(options.runtimeDigest)) return false;
    if (!lstatSync(paths.statePath).isFile()) return false;
    const state = JSON.parse(readFileSync(paths.statePath, "utf8"));
    const runtimePath = join(paths.runtimeRoot, options.runtimeDigest, "src", "extension.mjs");
    return state?.version === 1 && state.runtime === PI_ADAPTER.client && state.integration === PI_ADAPTER.integration
      && state.enabled === true && state.installPending === false && state.runtimeDigest === options.runtimeDigest
      && state.piHome === paths.piHome && state.runtimePath === runtimePath
      && realpathSync(runtimePath) === join(realpathSync(paths.memoraxCodeHome), "adapters", PI_ADAPTER.stateDir,
        "runtime", "generations", options.runtimeDigest, "src", "extension.mjs");
  } catch { return false; }
}

export function recordPiRuntimeObservation(options) {
  const paths = piAdapterPaths(options);
  // Serialize with removal so observation cannot recreate retired adapter state.
  withJsonFileLock(paths.lifecycleLock, () => {
    if (isManagedRuntimeEnabled(options)) writePrivateJsonRecord(paths.observationPath, {
      version: 1, piHome: paths.piHome, runtimeDigest: options.runtimeDigest, observedAt: new Date().toISOString(),
    }, { durableBoundary: paths.memoraxCodeHome });
  });
}

export function readPiRuntimeObservation(paths, state) {
  if (!state) return undefined;
  try {
    const observation = JSON.parse(readFileSync(paths.observationPath, "utf8"));
    return observation?.version === 1 && observation.piHome === paths.piHome
      && observation.runtimeDigest === state.runtimeDigest && typeof observation.observedAt === "string"
      && Number.isFinite(Date.parse(observation.observedAt)) ? observation : undefined;
  } catch { return undefined; }
}
