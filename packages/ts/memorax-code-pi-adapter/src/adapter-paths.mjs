import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const PI_ADAPTER = Object.freeze({
  client: "pi",
  owner: "memorax-code-pi-adapter",
  integration: "plugin",
  homeEnv: "PI_CODING_AGENT_DIR",
  defaultHome: [".pi", "agent"],
  ensureEnv: "MEMORAX_CODE_PI_ENSURE_BACKEND",
  debugEnv: "MEMORAX_CODE_PI_EXTENSION_DEBUG",
  stateDir: "pi",
  stateFile: "state.json",
  observationFile: "runtime-observation.json",
  extensionDir: "extensions",
  skillDir: "skills",
  name: "memorax-code",
});

export function nonBlankPath(value) {
  return typeof value === "string" && value.trim() && !value.includes("\0") ? value : undefined;
}

export function defaultPiHome(env = process.env, home = homedir()) {
  return resolve(nonBlankPath(env[PI_ADAPTER.homeEnv]) ?? join(home, ...PI_ADAPTER.defaultHome));
}

export function defaultMemoraxCodeHome(env = process.env, home = homedir()) {
  return resolve(nonBlankPath(env.MEMORAX_CODE_HOME) ?? join(home, ".memorax-code"));
}

export function piAdapterPaths({ memoraxCodeHome = defaultMemoraxCodeHome(), piHome = defaultPiHome() } = {}) {
  memoraxCodeHome = resolve(memoraxCodeHome);
  piHome = resolve(piHome);
  const root = join(memoraxCodeHome, "adapters", PI_ADAPTER.stateDir);
  return {
    memoraxCodeHome, piHome, root,
    statePath: join(root, PI_ADAPTER.stateFile),
    observationPath: join(root, PI_ADAPTER.observationFile),
    runtimeRoot: join(root, "runtime", "generations"),
    lifecycleLock: root + "-lifecycle",
    extensionPath: join(piHome, PI_ADAPTER.extensionDir, PI_ADAPTER.name),
    skillPath: join(piHome, PI_ADAPTER.skillDir, PI_ADAPTER.name),
  };
}
