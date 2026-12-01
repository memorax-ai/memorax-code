import { createHash, randomUUID } from "node:crypto";
import {
  cpSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  readJsonFile, withJsonFileLock, withJsonFileLockAsync,
} from "../../memorax-code-adapter-common/src/config-utils.mjs";
import { managedHookCommand, shellHookCommand } from "../../memorax-code-adapter-common/src/hooks/shell-hook-command.mjs";
import { writePrivateJsonRecord } from "../../memorax-code-adapter-common/src/runtime-record.mjs";
import { attachDeploymentFailure, deploymentFailure } from "../../memorax-code-adapter-common/src/deployment-failure.mjs";
import { withWindowsDirectoryRetry } from "../../memorax-code-adapter-common/src/windows-directory-retry.mjs";
import {
  defaultMemoraxCodeHome, defaultAntigravityHome, antigravityAdapterRoot, antigravityAdapterStatePath,
  antigravityHooksPath, antigravityRepoMemoryAgentPath, antigravityRuntimeRoot, antigravitySkillPath, nonBlankPath,
} from "./adapter-paths.mjs";
import { antigravityRuntimeObservationPath, readAntigravityRuntimeObservation } from "./runtime-observation.mjs";

const ADAPTER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = "memorax-code-antigravity-adapter";
const HOOK_MARKER = "--memorax-code-antigravity-hook-v1";
const EVENT_TIMEOUTS = { SessionStart: 120, PreInvocation: 150, Stop: 40 };
const PACKAGE_METADATA = ".memorax-code-package.json";
const AGENT_FILE = "agents/memorax-repo-memory.md";
const RUNTIME_FILES = ["hooks/runtime-hook.mjs", "hooks/repo-memory-job.mjs", "src/native-repo-memory.mjs",
  "src/adapter-paths.mjs", "src/runtime-observation.mjs", "src/transcript-envelope.mjs", AGENT_FILE];

export async function enableAntigravityAdapter(options = {}) {
  const paths = resolvePaths(options);
  return await withLifecycleLock(paths, async () => {
    const previous = readState(paths);
    const problem = validateState(previous, paths) ?? skillConflict(previous, paths) ?? agentConflict(previous, paths);
    if (problem) return { ...problem, action: "enable" };
    let stage = "hooks-read";
    try {
      const manifest = readManifest(paths.hooksPath);
      stage = "runtime-stage";
      const previousMetadata = previous && readJsonFile(join(dirname(dirname(previous.runtimePath)), PACKAGE_METADATA))?.value;
      const memoraxCodeCommand = nonBlankPath(options.memoraxCodeCommand) ?? defaultMemoraxCodeCommand(paths.adapterRoot);
      const npmExecPath = absoluteRegularFile(options.npmExecPath ?? process.env.MEMORAX_CODE_NPM_EXEC_PATH
        ?? process.env.npm_execpath ?? previousMetadata?.npmExecPath);
      const metadata = {
        version: 1, memoraxCodeHome: paths.memoraxCodeHome, antigravityHome: paths.antigravityHome,
        ...(memoraxCodeCommand ? { memoraxCodeCommand } : {}),
        ...(npmExecPath ? { npmExecPath } : {}),
      };
      const runtimeDigest = runtimeSourceDigest(paths, metadata);
      const generation = join(paths.runtimeRoot, runtimeDigest);
      const runtimePath = join(generation, "hooks", "runtime-hook.mjs");
      const hook = antigravityHookCommand(runtimePath, options.platform, absoluteRegularFile(options.nodePath) ?? process.execPath, options.powershellPath);
      stage = "skill-stage";
      if (!regularFile(join(paths.skillSourcePath, "SKILL.md"))) throw new Error("Antigravity shared Skill source is missing");
      const skillDigest = directoryDigest(paths.skillSourcePath, PACKAGE_METADATA);
      const agentDigest = fileDigest(join(paths.adapterRoot, AGENT_FILE));
      const skillMetadata = {
        ...metadata, owner: OWNER, skillDigest,
      };
      delete skillMetadata.npmExecPath;
      const skillCurrent = sameJson(readRegularJsonFile(join(paths.skillPath, PACKAGE_METADATA)), skillMetadata)
        && directoryDigestIfPresent(paths.skillPath) === skillDigest;
      const agentCurrent = fileDigest(paths.agentPath) === agentDigest;
      const current = previous?.enabled === true && previous.installPending !== true && previous.runtimeDigest === runtimeDigest
        && previous.skillDigest === skillDigest && readCurrentRuntimeMetadata(paths, previous) !== undefined
        && skillCurrent && agentCurrent && hooksConfigured(manifest, hook);
      if (current) return await status(paths, { changed: false });
      const now = new Date().toISOString();
      const state = {
        version: 1, runtime: "antigravity", integration: "hooks", enabled: true,
        antigravityHome: paths.antigravityHome, hooksPath: paths.hooksPath, skillPath: paths.skillPath,
        skillDigest, agentPath: paths.agentPath, agentDigest,
        runtimeRoot: paths.runtimeRoot, runtimePath, runtimeDigest, hook,
        installedAt: previous?.installedAt ?? now, updatedAt: now,
      };
      stage = "state-write";
      // Record both Skill identities until publication completes, so an interrupted
      // upgrade can recover without adopting an unrelated or user-edited Skill.
      writeRecord(paths.statePath, {
        ...state, enabled: false, installPending: true,
        skillDigest: readRegularJsonFile(join(paths.skillPath, PACKAGE_METADATA))?.skillDigest
          ?? previous?.skillDigest ?? skillDigest,
        pendingSkillDigest: skillDigest,
        agentDigest: fileDigest(paths.agentPath) ?? previous?.agentDigest ?? agentDigest,
        pendingAgentDigest: agentDigest,
      });
      stage = "runtime-stage";
      materializeRuntime(paths, generation, runtimeDigest, metadata);
      if (!skillCurrent) {
        stage = "skill-stage";
        materializeSkill(paths, skillMetadata);
      }
      if (!agentCurrent) {
        stage = "plugin-stage";
        materializeAgent(paths, agentDigest);
      }
      stage = "hooks-write";
      updateManagedHooks(paths.hooksPath, hook);
      stage = "state-write";
      writeRecord(paths.statePath, state);
      return await status(paths, { changed: !current });
    } catch (error) {
      return failure(error.reason ?? "install_failed", paths, error, "enable", stage);
    }
  });
}

export async function disableAntigravityAdapter(options = {}) {
  const paths = resolvePaths(options);
  return await withLifecycleLock(paths, () => disable(paths));
}

function disable(paths) {
  const state = readState(paths);
  const problem = validateState(state, paths);
  if (problem) return { ...problem, action: "disable" };
  if (!state) return absent(paths, "disable");
  let stage = "state-write";
  try {
    // Disable authority before editing the native manifest. A Hook already loaded by
    // Antigravity must not restart the Backend after lifecycle disablement.
    const disabled = { ...state, enabled: false, disabledAt: new Date().toISOString() };
    delete disabled.installPending;
    writeRecord(paths.statePath, disabled);
    stage = "hooks-write";
    updateManagedHooks(paths.hooksPath);
    return {
      ...base(paths, "disable"), ok: true, installed: regularFile(state.runtimePath)
        && regularFile(join(paths.skillPath, "SKILL.md")),
      enabled: false, managed: true, changed: state.enabled === true,
    };
  } catch (error) {
    return failure(error.reason ?? "disable_failed", paths, error, "disable", stage);
  }
}

export async function removeAntigravityAdapter(options = {}) {
  const paths = resolvePaths(options);
  return await withLifecycleLock(paths, () => {
    const state = readState(paths);
    const problem = validateState(state, paths);
    if (problem) return { ...problem, action: "antigravity-adapter-remove" };
    if (!state) return { ...absent(paths, "antigravity-adapter-remove"), removed: false };
    const disabled = disable(paths);
    if (!disabled.ok) return { ...disabled, action: "antigravity-adapter-remove" };
    const conflict = skillConflict(state, paths) ?? agentConflict(state, paths);
    if (conflict) return { ...conflict, action: "antigravity-adapter-remove" };
    let stage = "skill-remove";
    try {
      withWindowsDirectoryRetry(() => rmSync(paths.skillPath, { recursive: true, force: true }));
      withWindowsDirectoryRetry(() => rmSync(paths.agentPath, { force: true }));
      stage = "plugin-remove";
      withWindowsDirectoryRetry(() => rmSync(antigravityAdapterRoot(paths.memoraxCodeHome), { recursive: true, force: true }));
      return { ...base(paths, "antigravity-adapter-remove"), ok: true, installed: false, enabled: false, managed: false, removed: true };
    } catch (error) {
      return failure("remove_failed", paths, error, "antigravity-adapter-remove", stage);
    }
  });
}

export async function readAntigravityAdapterStatus(options = {}) {
  return await status(resolvePaths(options));
}

async function status(paths, extra = {}) {
  const state = readState(paths);
  const problem = validateState(state, paths);
  if (problem) return { ...problem, action: "status" };
  let manifest;
  try { manifest = readManifest(paths.hooksPath); }
  catch (error) {
    return { ...failure(error.reason ?? "hooks_invalid", paths, error, "status", "hooks-read"),
      ...(state ? { state: { enabled: state.enabled, installPending: state.installPending === true } } : {}) };
  }
  if (!state) return {
    ...absent(paths, "status"), state: { enabled: false, installPending: false },
    antigravityHooks: { ok: false, configured: false, runtimeObserved: false, status: "missing", observationPath: antigravityRuntimeObservationPath(paths.memoraxCodeHome) },
    antigravityRepoMemoryAgent: { ok: false, status: "missing", path: paths.agentPath },
    antigravitySkills: { ok: false, managed: false, status: "missing", path: paths.skillPath },
  };
  const configured = hooksConfigured(manifest, state.hook);
  const runtimeMetadata = readCurrentRuntimeMetadata(paths, state);
  const runtimeCurrent = runtimeMetadata !== undefined;
  const skillMetadata = readRegularJsonFile(join(paths.skillPath, PACKAGE_METADATA));
  const skillCurrent = !skillConflict(state, paths)
    && directoryDigestIfPresent(paths.skillPath) === state.skillDigest
    && nonBlankPath(runtimeMetadata?.memoraxCodeCommand) !== undefined
    && skillMetadata?.memoraxCodeCommand === runtimeMetadata.memoraxCodeCommand;
  const observation = await readAntigravityRuntimeObservation(paths.memoraxCodeHome);
  const runtimeObserved = observation?.runtimeDigest === state.runtimeDigest && observation?.antigravityHome === paths.antigravityHome;
  const agentCurrent = digestValue(state.agentDigest) && fileDigest(paths.agentPath) === state.agentDigest
    && fileDigest(join(dirname(dirname(state.runtimePath)), AGENT_FILE)) === state.agentDigest;
  const installed = runtimeCurrent && skillCurrent && agentCurrent;
  const enabled = state.enabled === true && !state.installPending && installed && configured;
  return {
    ...base(paths, "status"), ok: true, installed, enabled, managed: true,
    state: { enabled: state.enabled === true, installPending: state.installPending === true },
    current: installed && configured, ...extra,
    runtimePath: state.runtimePath, runtimeDigest: state.runtimeDigest,
    antigravityHooks: { ok: configured, configured, runtimeObserved, status: configured ? (runtimeObserved ? "observed" : "unverified") : "invalid", observationPath: antigravityRuntimeObservationPath(paths.memoraxCodeHome) },
    antigravitySkills: { ok: skillCurrent, managed: skillCurrent, status: skillCurrent ? "installed" : "invalid", path: join(paths.skillPath, "SKILL.md") },
    antigravityRepoMemoryAgent: { ok: agentCurrent, status: agentCurrent ? "installed" : "invalid", path: paths.agentPath },
    ...(!enabled ? { reason: state.installPending ? "install_incomplete" : !state.enabled ? "disabled" : !installed ? "artifacts_missing" : "hooks_not_configured" } : {}),
  };
}

export function antigravityHookCommand(runtimePath, platform = process.platform, nodePath = process.execPath, powershellPath) {
  return shellHookCommand(HOOK_MARKER, runtimePath, platform, nodePath, powershellPath);
}

export function defaultAntigravitySkillSourcePath(adapterRoot = ADAPTER_ROOT) {
  const packaged = join(adapterRoot, "skills", "memorax-code");
  return regularFile(join(packaged, "SKILL.md")) ? packaged
    : resolve(adapterRoot, "..", "memorax-code-codex-adapter", "skills", "memorax-code");
}

export function defaultMemoraxCodeCommand(adapterRoot = ADAPTER_ROOT) {
  const packageRoot = resolve(adapterRoot, "..", "..");
  return [join(packageRoot, "bin", "memorax-code.mjs"), join(packageRoot, "npm", "memorax-code", "bin", "memorax-code.mjs")].find(regularFile);
}

function resolvePaths(options) {
  const memoraxCodeHome = resolve(nonBlankPath(options.memoraxCodeHome) ?? defaultMemoraxCodeHome());
  const antigravityHome = resolve(nonBlankPath(options.antigravityHome) ?? defaultAntigravityHome());
  const adapterRoot = resolve(options.adapterRoot ?? ADAPTER_ROOT);
  return {
    adapterRoot, memoraxCodeHome, antigravityHome,
    statePath: antigravityAdapterStatePath(memoraxCodeHome), hooksPath: antigravityHooksPath(antigravityHome),
    skillPath: antigravitySkillPath(antigravityHome), runtimeRoot: antigravityRuntimeRoot(memoraxCodeHome),
    agentPath: antigravityRepoMemoryAgentPath(antigravityHome),
    lifecycleLock: join(memoraxCodeHome, "adapters", "antigravity-lifecycle"),
    commonSourcePath: resolve(options.commonSourcePath ?? join(adapterRoot, "..", "memorax-code-adapter-common", "src")),
    skillSourcePath: resolve(options.skillSourcePath ?? defaultAntigravitySkillSourcePath(adapterRoot)),
  };
}

async function withLifecycleLock(paths, operation) {
  try { return await withJsonFileLockAsync(paths.lifecycleLock, operation); }
  catch (error) { throw attachDeploymentFailure(error, "lock"); }
}

function readState(paths) {
  const record = readJsonFile(paths.statePath);
  return record?.unreadable ? { unreadable: true } : record ? record.value : undefined;
}

function validateState(state, paths) {
  if (state === undefined) return undefined;
  if (!isRecord(state) || state.version !== 1 || state.runtime !== "antigravity" || state.integration !== "hooks"
    || typeof state.enabled !== "boolean" || state.antigravityHome !== paths.antigravityHome
    || state.hooksPath !== paths.hooksPath || state.skillPath !== paths.skillPath
    || state.runtimeRoot !== paths.runtimeRoot || !digestValue(state.runtimeDigest) || !digestValue(state.skillDigest)
    || (state.pendingSkillDigest !== undefined && !digestValue(state.pendingSkillDigest))
    || state.agentPath !== paths.agentPath
    || !digestValue(state.agentDigest)
    || (state.pendingAgentDigest !== undefined && !digestValue(state.pendingAgentDigest))
    || state.runtimePath !== join(paths.runtimeRoot, state.runtimeDigest, "hooks", "runtime-hook.mjs")
    || (state.installPending !== undefined && typeof state.installPending !== "boolean")
    || typeof state.hook !== "string" || !managedHookCommand(state.hook, HOOK_MARKER)) {
    return failure("state_invalid", paths, new Error("Antigravity adapter state does not match its installation scope"), "status", "state-read");
  }
  return undefined;
}

function skillConflict(state, paths) {
  if (!entryExists(paths.skillPath)) return undefined;
  const metadata = readRegularJsonFile(join(paths.skillPath, PACKAGE_METADATA));
  const owned = state && regularDirectory(paths.skillPath) && metadata?.version === 1
    && metadata.owner === OWNER && metadata.antigravityHome === paths.antigravityHome
    && metadata.memoraxCodeHome === paths.memoraxCodeHome
    && [state.skillDigest, state.pendingSkillDigest].includes(metadata.skillDigest)
    && directoryDigestIfPresent(paths.skillPath) === metadata.skillDigest;
  return owned ? undefined : failure("skill_conflict", paths,
    new Error("Antigravity memorax-code Skill is unmanaged or has user changes"), "enable", "skill-stage");
}

function agentConflict(state, paths) {
  if (!entryExists(paths.agentPath)) return undefined;
  const digest = fileDigest(paths.agentPath);
  return digest && state && [state.agentDigest, state.pendingAgentDigest].includes(digest) ? undefined
    : failure("agent_conflict", paths, new Error("Antigravity Repo Memory agent is unmanaged or has user changes"), "enable", "plugin-stage");
}

function readManifest(path) {
  if (!entryExists(path)) return {};
  if (!regularFile(path)) throw new Error("Antigravity hooks.json must be a regular file");
  const text = readFileSync(path, "utf8");
  let manifest;
  try { manifest = JSON.parse(text); } catch { /* Report JSON and top-level shape errors at the same boundary. */ }
  if (!isRecord(manifest)) {
    throw attachDeploymentFailure(new Error("Invalid Antigravity hooks.json"), "config-parse", { failureReason: "invalid_configuration" });
  }
  if (Object.hasOwn(manifest, "memorax-code") && !managedBundle(manifest["memorax-code"])) {
    const error = attachDeploymentFailure(new Error("Antigravity hooks.json contains an unmanaged memorax-code bundle"), "hooks-read", { failureReason: "conflict" });
    error.reason = "hooks_conflict";
    throw error;
  }
  return manifest;
}

function managedBundle(bundle) {
  if (!isRecord(bundle)) return false;
  let handlers = 0;
  for (const [event, entries] of Object.entries(bundle)) {
    if (event === "enabled" && typeof entries === "boolean") continue;
    if (!Array.isArray(entries) || !entries.every(entry => isRecord(entry) && entry.type === "command"
      && typeof entry.command === "string" && managedHookCommand(entry.command, HOOK_MARKER))) return false;
    handlers += entries.length;
  }
  return handlers > 0;
}

function hookBundle(command) {
  const bundle = { enabled: true };
  for (const [event, timeout] of Object.entries(EVENT_TIMEOUTS)) bundle[event] = [{ type: "command", command, timeout }];
  return bundle;
}

function hooksConfigured(manifest, command) {
  return sameJson(manifest["memorax-code"], hookBundle(command));
}

function updateManagedHooks(path, command) {
  if (!command && !entryExists(path)) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  withJsonFileLock(path, () => {
    const manifest = readManifest(path);
    if (command) {
      if (hooksConfigured(manifest, command)) return;
      manifest["memorax-code"] = hookBundle(command);
    } else {
      if (!Object.hasOwn(manifest, "memorax-code")) return;
      delete manifest["memorax-code"];
    }
    // hooks.json belongs to the host; replace this file without chmod'ing its parent.
    const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
    try {
      writeFileSync(temporary, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      withWindowsDirectoryRetry(() => renameSync(temporary, path));
    } finally { rmSync(temporary, { force: true }); }
  }, { ensurePrivateDirectory: false });
}

function readCurrentRuntimeMetadata(paths, state) {
  try {
    const generation = dirname(dirname(state.runtimePath));
    const metadata = readJsonFile(join(generation, PACKAGE_METADATA))?.value;
    if (!isRecord(metadata) || metadata.version !== 1 || metadata.runtimeDigest !== state.runtimeDigest
      || metadata.memoraxCodeHome !== paths.memoraxCodeHome || metadata.antigravityHome !== paths.antigravityHome
      || readJsonFile(join(generation, "generation.json"))?.value?.runtimeDigest !== state.runtimeDigest) return undefined;
    const sourceMetadata = { ...metadata };
    delete sourceMetadata.runtimeDigest;
    return runtimeSourceDigest({ ...paths, adapterRoot: generation,
      commonSourcePath: join(generation, "memorax-code-adapter-common", "src") }, sourceMetadata) === state.runtimeDigest
      ? metadata : undefined;
  } catch { return undefined; }
}

function materializeRuntime(paths, generation, runtimeDigest, metadata) {
  if (entryExists(generation)) {
    const installedPaths = { ...paths, adapterRoot: generation, commonSourcePath: join(generation, "memorax-code-adapter-common", "src") };
    if (!regularDirectory(generation)
      || readJsonFile(join(generation, "generation.json"))?.value?.runtimeDigest !== runtimeDigest
      || runtimeSourceDigest(installedPaths, metadata) !== runtimeDigest
      || !sameJson(readJsonFile(join(generation, PACKAGE_METADATA))?.value, { ...metadata, runtimeDigest })) {
      throw new Error("Antigravity runtime generation is invalid");
    }
    return;
  }
  const temporary = join(paths.runtimeRoot, `.staging-${process.pid}-${randomUUID()}`);
  try {
    mkdirSync(temporary, { recursive: true, mode: 0o700 });
    for (const file of RUNTIME_FILES) {
      mkdirSync(dirname(join(temporary, file)), { recursive: true, mode: 0o700 });
      cpSync(join(paths.adapterRoot, file), join(temporary, file));
    }
    cpSync(paths.commonSourcePath, join(temporary, "memorax-code-adapter-common", "src"), { recursive: true });
    const stagedPaths = { ...paths, adapterRoot: temporary, commonSourcePath: join(temporary, "memorax-code-adapter-common", "src") };
    if (runtimeSourceDigest(stagedPaths, metadata) !== runtimeDigest) throw new Error("Antigravity runtime sources changed during staging");
    writeRecord(join(temporary, "generation.json"), { version: 1, runtimeDigest });
    writeRecord(join(temporary, PACKAGE_METADATA), { ...metadata, runtimeDigest });
    withWindowsDirectoryRetry(() => renameSync(temporary, generation));
  } finally {
    withWindowsDirectoryRetry(() => rmSync(temporary, { recursive: true, force: true }));
  }
}

function materializeSkill(paths, metadata) {
  const temporary = `${paths.skillPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    mkdirSync(dirname(paths.skillPath), { recursive: true, mode: 0o700 });
    cpSync(paths.skillSourcePath, temporary, { recursive: true });
    writeRecord(join(temporary, PACKAGE_METADATA), metadata);
    if (directoryDigestIfPresent(temporary) !== metadata.skillDigest) throw new Error("Antigravity Skill sources changed during staging");
    if (skillConflict(readState(paths), paths)) throw new Error("Antigravity Skill changed before publication");
    withWindowsDirectoryRetry(() => rmSync(paths.skillPath, { recursive: true, force: true }));
    withWindowsDirectoryRetry(() => renameSync(temporary, paths.skillPath));
  } finally {
    withWindowsDirectoryRetry(() => rmSync(temporary, { recursive: true, force: true }));
  }
}

function materializeAgent(paths, digest) {
  const temporary = `${paths.agentPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    mkdirSync(dirname(paths.agentPath), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, readFileSync(join(paths.adapterRoot, AGENT_FILE)), { mode: 0o600, flag: "wx" });
    if (fileDigest(temporary) !== digest || agentConflict(readState(paths), paths)) throw new Error("Antigravity Repo Memory agent changed before publication");
    withWindowsDirectoryRetry(() => renameSync(temporary, paths.agentPath));
  } finally {
    rmSync(temporary, { force: true });
  }
}

function fileDigest(path) {
  return regularFile(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : undefined;
}

function runtimeSourceDigest(paths, metadata) {
  const hash = createHash("sha256");
  for (const file of RUNTIME_FILES) hashFile(hash, join(paths.adapterRoot, file), file);
  hashDirectory(hash, paths.commonSourcePath, "memorax-code-adapter-common/src");
  hash.update(`${PACKAGE_METADATA}\0${JSON.stringify(metadata)}\0`);
  return hash.digest("hex");
}

function directoryDigest(path, ignoredPath) {
  const hash = createHash("sha256");
  hashDirectory(hash, path, "", ignoredPath);
  return hash.digest("hex");
}

function directoryDigestIfPresent(path) {
  try { return directoryDigest(path, PACKAGE_METADATA); } catch { return undefined; }
}

function hashDirectory(hash, root, prefix, ignoredPath) {
  if (!regularDirectory(root)) throw new Error("Managed source must be a regular directory");
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      const label = join(prefix, relative(root, path)).replaceAll("\\", "/");
      if (label === ignoredPath) continue;
      if (entry.isDirectory()) visit(path);
      else hashFile(hash, path, label);
    }
  };
  visit(root);
}

function hashFile(hash, path, label) {
  if (!regularFile(path)) throw new Error("Managed source must contain only regular files and directories");
  hash.update(`${label}\0`); hash.update(readFileSync(path)); hash.update("\0");
}

function writeRecord(path, value) {
  writePrivateJsonRecord(path, value, { durableBoundary: dirname(path) });
}

function base(paths, action) {
  return { action, runtime: "antigravity", integration: "hooks", antigravityHome: paths.antigravityHome,
    statePath: paths.statePath, hooksPath: paths.hooksPath, skillPath: paths.skillPath };
}

function absent(paths, action) {
  return { ...base(paths, action), ok: true, installed: false, enabled: false, managed: false, skipped: true, reason: "not_managed" };
}

function failure(reason, paths, error, action, stage) {
  return { ...base(paths, action), ok: false, installed: false, enabled: false,
    managed: entryExists(paths.statePath), reason, error: error.message,
    failure: deploymentFailure(error, stage) };
}

function entryExists(path) {
  try { lstatSync(path); return true; } catch (error) { if (error?.code === "ENOENT") return false; throw error; }
}

function regularFile(path) {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

function regularDirectory(path) {
  try { return lstatSync(path).isDirectory(); } catch { return false; }
}

function absoluteRegularFile(value) {
  const path = nonBlankPath(value);
  // Node executables are commonly symlinks; using an explicit absolute executable
  // does not grant ownership of its target to this adapter.
  try { return path && isAbsolute(path) && statSync(path).isFile() ? path : undefined; } catch { return undefined; }
}

function digestValue(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readRegularJsonFile(path) {
  return regularFile(path) ? readJsonFile(path)?.value : undefined;
}

function sameJson(left, right) {
  return isDeepStrictEqual(left, right);
}
