import { createHash, randomUUID } from "node:crypto";
import {
  cpSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, rmdirSync, statSync, writeFileSync,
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
  antigravityConfigPath, antigravityHooksPath, antigravityLegacyHooksPath, antigravityLegacyRepoMemoryAgentPath,
  antigravityLegacySkillPath, antigravityPluginLogoPath, antigravityPluginManifestPath, antigravityPluginPath,
  antigravityRepoMemoryAgentPath, antigravityRuntimeRoot, antigravitySkillPath, nonBlankPath,
} from "./adapter-paths.mjs";
import { antigravityRuntimeObservationPath, readAntigravityRuntimeObservation } from "./runtime-observation.mjs";

const ADAPTER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = "memorax-code-antigravity-adapter";
const HOOK_MARKER = "--memorax-code-antigravity-hook-v1";
const EVENT_TIMEOUTS = { SessionStart: 120, PreInvocation: 150, Stop: 40 };
const PACKAGE_METADATA = ".memorax-code-package.json";
const MANIFEST_FILE = "plugin.json";
const LOGO_FILE = "assets/logo.png";
const AGENT_FILE = "agents/memorax-repo-memory.md";
const RUNTIME_FILES = ["hooks/runtime-hook.mjs", "hooks/repo-memory-job.mjs", "src/native-repo-memory.mjs",
  "src/adapter-paths.mjs", "src/runtime-observation.mjs", "src/transcript-envelope.mjs", AGENT_FILE];

export async function enableAntigravityAdapter(options = {}) {
  const paths = resolvePaths(options);
  return await withLifecycleLock(paths, async () => {
    const previous = readState(paths);
    const stateProblem = validateState(previous, paths);
    if (stateProblem) return { ...stateProblem, action: "enable" };
    const legacyState = isLegacyState(previous, paths);
    const legacyMigration = legacyState ? legacyMigrationRecord(previous) : previous?.legacyMigration;
    const pluginState = legacyState ? undefined : previous;
    const problem = pluginContainerConflict(paths)
      ?? manifestConflict(pluginState, paths)
      ?? logoConflict(pluginState, paths)
      ?? skillConflict(pluginState, paths)
      ?? agentConflict(pluginState, paths)
      ?? (legacyMigration ? legacyConflict(legacyMigration, paths) : undefined);
    if (problem) return { ...problem, action: "enable" };
    let stage = "hooks-read";
    try {
      const manifest = readManifest(paths.hooksPath);
      if (legacyMigration && entryExists(paths.legacyHooksPath)) readManifest(paths.legacyHooksPath);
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
      stage = "plugin-stage";
      const manifestSource = join(paths.adapterRoot, MANIFEST_FILE);
      const logoSource = join(paths.adapterRoot, LOGO_FILE);
      const agentSource = join(paths.adapterRoot, AGENT_FILE);
      if (!regularFile(manifestSource)) throw new Error("Antigravity plugin.json source is missing");
      if (!regularFile(logoSource)) throw new Error("Antigravity plugin logo source is missing");
      if (!regularFile(agentSource)) throw new Error("Antigravity Repo Memory agent source is missing");
      const manifestDigest = fileDigest(manifestSource);
      const logoDigest = fileDigest(logoSource);
      const agentDigest = fileDigest(agentSource);
      stage = "skill-stage";
      if (!regularFile(join(paths.skillSourcePath, "SKILL.md"))) throw new Error("Antigravity shared Skill source is missing");
      const skillDigest = directoryDigest(paths.skillSourcePath, PACKAGE_METADATA);
      const skillMetadata = {
        ...metadata, owner: OWNER, skillDigest,
      };
      delete skillMetadata.npmExecPath;
      const manifestCurrent = fileDigest(paths.manifestPath) === manifestDigest;
      const logoCurrent = fileDigest(paths.logoPath) === logoDigest;
      const skillCurrent = sameJson(readRegularJsonFile(join(paths.skillPath, PACKAGE_METADATA)), skillMetadata)
        && directoryDigestIfPresent(paths.skillPath) === skillDigest;
      const agentCurrent = fileDigest(paths.agentPath) === agentDigest;
      const current = !legacyState && !legacyMigration
        && previous?.enabled === true && previous.installPending !== true
        && previous.runtimeDigest === runtimeDigest
        && previous.manifestDigest === manifestDigest && previous.logoDigest === logoDigest
        && previous.skillDigest === skillDigest && previous.agentDigest === agentDigest
        && readCurrentRuntimeMetadata(paths, previous) !== undefined
        && manifestCurrent && logoCurrent && skillCurrent && agentCurrent
        && hooksConfigured(manifest, hook);
      if (current) return await status(paths, { changed: false });
      const now = new Date().toISOString();
      const state = {
        version: 1, runtime: "antigravity", integration: "hooks", enabled: true,
        antigravityHome: paths.antigravityHome,
        pluginPath: paths.pluginPath,
        manifestPath: paths.manifestPath, manifestDigest,
        logoPath: paths.logoPath, logoDigest,
        hooksPath: paths.hooksPath,
        skillPath: paths.skillPath, skillDigest,
        agentPath: paths.agentPath, agentDigest,
        runtimeRoot: paths.runtimeRoot, runtimePath, runtimeDigest, hook,
        installedAt: previous?.installedAt ?? now, updatedAt: now,
      };
      stage = "state-write";
      // Record both identities until publication completes, so an interrupted
      // upgrade can recover without adopting unrelated or user-edited files.
      writeRecord(paths.statePath, {
        ...state, enabled: false, installPending: true,
        manifestDigest: fileDigest(paths.manifestPath) ?? pluginState?.manifestDigest ?? manifestDigest,
        pendingManifestDigest: manifestDigest,
        logoDigest: fileDigest(paths.logoPath) ?? pluginState?.logoDigest ?? logoDigest,
        pendingLogoDigest: logoDigest,
        skillDigest: readRegularJsonFile(join(paths.skillPath, PACKAGE_METADATA))?.skillDigest
          ?? pluginState?.skillDigest ?? skillDigest,
        pendingSkillDigest: skillDigest,
        agentDigest: fileDigest(paths.agentPath) ?? pluginState?.agentDigest ?? agentDigest,
        pendingAgentDigest: agentDigest,
        ...(legacyMigration ? { legacyMigration } : {}),
      });
      stage = "runtime-stage";
      materializeRuntime(paths, generation, runtimeDigest, metadata);
      if (!manifestCurrent) {
        stage = "plugin-stage";
        materializeManagedFile(manifestSource, paths.manifestPath, manifestDigest,
          () => manifestConflict(readState(paths), paths), "Antigravity plugin.json changed before publication");
      }
      if (!logoCurrent) {
        stage = "plugin-stage";
        materializeManagedFile(logoSource, paths.logoPath, logoDigest,
          () => logoConflict(readState(paths), paths), "Antigravity plugin logo changed before publication");
      }
      if (!skillCurrent) {
        stage = "skill-stage";
        materializeSkill(paths, skillMetadata);
      }
      if (!agentCurrent) {
        stage = "plugin-stage";
        materializeManagedFile(agentSource, paths.agentPath, agentDigest,
          () => agentConflict(readState(paths), paths), "Antigravity Repo Memory agent changed before publication");
      }
      stage = "hooks-write";
      updateManagedHooks(paths.hooksPath, hook);
      if (legacyMigration) {
        stage = "hooks-write";
        updateManagedHooks(paths.legacyHooksPath);
        stage = "skill-remove";
        removeLegacyStandaloneFiles(legacyMigration, paths);
      }
      stage = "state-write";
      writeRecord(paths.statePath, state);
      return await status(paths, { changed: true });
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
  const legacyState = isLegacyState(state, paths);
  if (!legacyState) {
    const containerProblem = pluginContainerConflict(paths);
    if (containerProblem) return { ...containerProblem, action: "disable" };
  }
  let stage = "state-write";
  try {
    // Disable authority before editing the native manifest. A Hook already loaded by
    // Antigravity must not restart the Backend after lifecycle disablement.
    const disabled = { ...state, enabled: false, disabledAt: new Date().toISOString() };
    delete disabled.installPending;
    writeRecord(paths.statePath, disabled);
    stage = "hooks-write";
    if (legacyState) {
      updateManagedHooks(paths.legacyHooksPath);
    } else {
      updateManagedHooks(paths.hooksPath);
      if (state.legacyMigration) updateManagedHooks(paths.legacyHooksPath);
    }
    return {
      ...base(paths, "disable"), ok: true,
      installed: legacyState
        ? regularFile(state.runtimePath) && regularFile(join(paths.legacySkillPath, "SKILL.md"))
        : regularFile(state.runtimePath) && regularFile(paths.manifestPath) && regularFile(paths.logoPath)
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
    const legacyState = isLegacyState(state, paths);
    const conflict = legacyState
      ? legacyConflict(state, paths)
      : pluginContainerConflict(paths)
        ?? manifestConflict(state, paths)
        ?? logoConflict(state, paths)
        ?? skillConflict(state, paths)
        ?? agentConflict(state, paths)
        ?? (state.legacyMigration ? legacyConflict(state.legacyMigration, paths) : undefined);
    if (conflict) return { ...conflict, action: "antigravity-adapter-remove" };
    let stage = "skill-remove";
    try {
      if (legacyState) {
        withWindowsDirectoryRetry(() => rmSync(paths.legacySkillPath, { recursive: true, force: true }));
        withWindowsDirectoryRetry(() => rmSync(paths.legacyAgentPath, { force: true }));
      } else {
        withWindowsDirectoryRetry(() => rmSync(paths.skillPath, { recursive: true, force: true }));
        withWindowsDirectoryRetry(() => rmSync(paths.agentPath, { force: true }));
        stage = "plugin-remove";
        withWindowsDirectoryRetry(() => rmSync(paths.manifestPath, { force: true }));
        withWindowsDirectoryRetry(() => rmSync(paths.logoPath, { force: true }));
        removeEmptyHooksManifest(paths.hooksPath);
        removeEmptyDirectory(dirname(paths.skillPath));
        removeEmptyDirectory(dirname(paths.agentPath));
        removeEmptyDirectory(dirname(paths.logoPath));
        removeEmptyDirectory(paths.pluginPath);
        if (state.legacyMigration) {
          removeLegacyStandaloneFiles(state.legacyMigration, paths);
        }
      }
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
  const legacyState = isLegacyState(state, paths);
  const disabledInClientConfig = isPluginDisabledInAntigravityConfig(paths.configPath);
  if (!legacyState) {
    const containerProblem = pluginContainerConflict(paths);
    if (containerProblem) {
      return {
        ...containerProblem, action: "status",
        ...(state ? { state: { enabled: state.enabled === true, installPending: state.installPending === true } } : {}),
      };
    }
  }
  const activeHooksPath = legacyState ? paths.legacyHooksPath : paths.hooksPath;
  let manifest;
  try { manifest = readManifest(activeHooksPath); }
  catch (error) {
    return { ...failure(error.reason ?? "hooks_invalid", paths, error, "status", "hooks-read"),
      ...(state ? { state: { enabled: state.enabled, installPending: state.installPending === true } } : {}) };
  }
  if (!state) return {
    ...absent(paths, "status"), state: { enabled: false, installPending: false },
    antigravityPlugin: { ok: false, status: "missing", path: paths.pluginPath, manifestPath: paths.manifestPath, disabledInClientConfig },
    antigravityHooks: { ok: false, configured: false, runtimeObserved: false, status: "missing", observationPath: antigravityRuntimeObservationPath(paths.memoraxCodeHome) },
    antigravityRepoMemoryAgent: { ok: false, status: "missing", path: paths.agentPath },
    antigravitySkills: { ok: false, managed: false, status: "missing", path: paths.skillPath },
  };
  const configured = hooksConfigured(manifest, state.hook);
  const runtimeMetadata = readCurrentRuntimeMetadata(paths, state);
  const runtimeCurrent = runtimeMetadata !== undefined;
  const observation = await readAntigravityRuntimeObservation(paths.memoraxCodeHome);
  const runtimeObserved = observation?.runtimeDigest === state.runtimeDigest && observation?.antigravityHome === paths.antigravityHome;
  if (legacyState) {
    const legacySkillMetadata = readRegularJsonFile(join(paths.legacySkillPath, PACKAGE_METADATA));
    const legacySkillCurrent = !legacySkillConflict(state, paths)
      && directoryDigestIfPresent(paths.legacySkillPath) === state.skillDigest
      && nonBlankPath(runtimeMetadata?.memoraxCodeCommand) !== undefined
      && legacySkillMetadata?.memoraxCodeCommand === runtimeMetadata.memoraxCodeCommand;
    const legacyAgentCurrent = digestValue(state.agentDigest) && fileDigest(paths.legacyAgentPath) === state.agentDigest
      && fileDigest(join(dirname(dirname(state.runtimePath)), AGENT_FILE)) === state.agentDigest;
    return {
      ...base(paths, "status"), ok: true, installed: false, enabled: false, managed: true,
      state: { enabled: state.enabled === true, installPending: state.installPending === true },
      current: false, ...extra,
      runtimePath: state.runtimePath, runtimeDigest: state.runtimeDigest,
      antigravityPlugin: { ok: false, status: "legacy", path: paths.pluginPath, manifestPath: paths.manifestPath, disabledInClientConfig },
      antigravityHooks: { ok: configured, configured, runtimeObserved, status: configured ? (runtimeObserved ? "observed" : "unverified") : "invalid", observationPath: antigravityRuntimeObservationPath(paths.memoraxCodeHome) },
      antigravitySkills: { ok: legacySkillCurrent, managed: legacySkillCurrent, status: legacySkillCurrent ? "installed" : "invalid", path: join(paths.legacySkillPath, "SKILL.md") },
      antigravityRepoMemoryAgent: { ok: legacyAgentCurrent, status: legacyAgentCurrent ? "installed" : "invalid", path: paths.legacyAgentPath },
      reason: state.installPending ? "install_incomplete" : !state.enabled ? "disabled" : "plugin_migration_required",
    };
  }
  const manifestCurrent = digestValue(state.manifestDigest) && fileDigest(paths.manifestPath) === state.manifestDigest;
  const logoCurrent = digestValue(state.logoDigest) && fileDigest(paths.logoPath) === state.logoDigest;
  const pluginFilesCurrent = manifestCurrent && logoCurrent;
  const skillMetadata = readRegularJsonFile(join(paths.skillPath, PACKAGE_METADATA));
  const skillCurrent = !skillConflict(state, paths)
    && directoryDigestIfPresent(paths.skillPath) === state.skillDigest
    && nonBlankPath(runtimeMetadata?.memoraxCodeCommand) !== undefined
    && skillMetadata?.memoraxCodeCommand === runtimeMetadata.memoraxCodeCommand;
  const agentCurrent = digestValue(state.agentDigest) && fileDigest(paths.agentPath) === state.agentDigest
    && fileDigest(join(dirname(dirname(state.runtimePath)), AGENT_FILE)) === state.agentDigest;
  const installed = runtimeCurrent && pluginFilesCurrent && skillCurrent && agentCurrent;
  const enabled = state.enabled === true && !state.installPending && installed && configured && !disabledInClientConfig;
  const pluginStatus = !pluginFilesCurrent ? "invalid" : disabledInClientConfig ? "disabled_in_client" : "installed";
  return {
    ...base(paths, "status"), ok: true, installed, enabled, managed: true,
    state: { enabled: state.enabled === true, installPending: state.installPending === true },
    current: installed && configured && !disabledInClientConfig, ...extra,
    runtimePath: state.runtimePath, runtimeDigest: state.runtimeDigest,
    antigravityPlugin: {
      ok: pluginFilesCurrent && !disabledInClientConfig,
      status: pluginStatus,
      path: paths.pluginPath,
      manifestPath: paths.manifestPath,
      disabledInClientConfig,
    },
    antigravityHooks: { ok: configured, configured, runtimeObserved, status: configured ? (runtimeObserved ? "observed" : "unverified") : "invalid", observationPath: antigravityRuntimeObservationPath(paths.memoraxCodeHome) },
    antigravitySkills: { ok: skillCurrent, managed: skillCurrent, status: skillCurrent ? "installed" : "invalid", path: join(paths.skillPath, "SKILL.md") },
    antigravityRepoMemoryAgent: { ok: agentCurrent, status: agentCurrent ? "installed" : "invalid", path: paths.agentPath },
    ...(!enabled ? {
      reason: state.installPending ? "install_incomplete"
        : !state.enabled ? "disabled"
        : !installed ? "artifacts_missing"
        : !configured ? "hooks_not_configured"
        : "plugin_disabled_in_antigravity",
    } : {}),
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
    statePath: antigravityAdapterStatePath(memoraxCodeHome),
    configPath: antigravityConfigPath(antigravityHome),
    pluginPath: antigravityPluginPath(antigravityHome),
    manifestPath: antigravityPluginManifestPath(antigravityHome),
    logoPath: antigravityPluginLogoPath(antigravityHome),
    hooksPath: antigravityHooksPath(antigravityHome),
    skillPath: antigravitySkillPath(antigravityHome),
    agentPath: antigravityRepoMemoryAgentPath(antigravityHome),
    legacyHooksPath: antigravityLegacyHooksPath(antigravityHome),
    legacySkillPath: antigravityLegacySkillPath(antigravityHome),
    legacyAgentPath: antigravityLegacyRepoMemoryAgentPath(antigravityHome),
    runtimeRoot: antigravityRuntimeRoot(memoraxCodeHome),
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

function isLegacyState(state, paths) {
  return isRecord(state)
    && state.pluginPath === undefined && state.manifestPath === undefined && state.logoPath === undefined
    && state.hooksPath === paths.legacyHooksPath
    && state.skillPath === paths.legacySkillPath
    && state.agentPath === paths.legacyAgentPath;
}

function legacyMigrationRecord(state) {
  return {
    skillDigest: state.skillDigest,
    ...(state.pendingSkillDigest ? { pendingSkillDigest: state.pendingSkillDigest } : {}),
    agentDigest: state.agentDigest,
    ...(state.pendingAgentDigest ? { pendingAgentDigest: state.pendingAgentDigest } : {}),
  };
}

function validLegacyMigration(value) {
  if (value === undefined) return true;
  return isRecord(value)
    && digestValue(value.skillDigest)
    && (value.pendingSkillDigest === undefined || digestValue(value.pendingSkillDigest))
    && digestValue(value.agentDigest)
    && (value.pendingAgentDigest === undefined || digestValue(value.pendingAgentDigest));
}

function validateState(state, paths) {
  if (state === undefined) return undefined;
  const commonValid = isRecord(state) && state.version === 1 && state.runtime === "antigravity" && state.integration === "hooks"
    && typeof state.enabled === "boolean" && state.antigravityHome === paths.antigravityHome
    && state.runtimeRoot === paths.runtimeRoot && digestValue(state.runtimeDigest) && digestValue(state.skillDigest)
    && (state.pendingSkillDigest === undefined || digestValue(state.pendingSkillDigest))
    && digestValue(state.agentDigest)
    && (state.pendingAgentDigest === undefined || digestValue(state.pendingAgentDigest))
    && state.runtimePath === join(paths.runtimeRoot, state.runtimeDigest, "hooks", "runtime-hook.mjs")
    && (state.installPending === undefined || typeof state.installPending === "boolean")
    && typeof state.hook === "string" && managedHookCommand(state.hook, HOOK_MARKER);
  if (!commonValid) {
    return failure("state_invalid", paths, new Error("Antigravity adapter state does not match its installation scope"), "status", "state-read");
  }
  if (isLegacyState(state, paths)) return undefined;
  const pluginValid = state.pluginPath === paths.pluginPath
    && state.manifestPath === paths.manifestPath && digestValue(state.manifestDigest)
    && (state.pendingManifestDigest === undefined || digestValue(state.pendingManifestDigest))
    && state.logoPath === paths.logoPath && digestValue(state.logoDigest)
    && (state.pendingLogoDigest === undefined || digestValue(state.pendingLogoDigest))
    && state.hooksPath === paths.hooksPath && state.skillPath === paths.skillPath && state.agentPath === paths.agentPath
    && validLegacyMigration(state.legacyMigration);
  if (!pluginValid) {
    return failure("state_invalid", paths, new Error("Antigravity adapter state does not match its installation scope"), "status", "state-read");
  }
  return undefined;
}

function pluginContainerConflict(paths) {
  const directories = [
    dirname(paths.pluginPath),
    paths.pluginPath,
    dirname(paths.logoPath),
    dirname(paths.skillPath),
    dirname(paths.agentPath),
  ];
  for (const directory of directories) {
    if (entryExists(directory) && !regularDirectory(directory)) {
      return failure("plugin_conflict", paths,
        new Error("Antigravity plugin directory contains a non-directory or symbolic link"), "enable", "plugin-stage");
    }
  }
  return undefined;
}

function manifestConflict(state, paths) {
  if (!entryExists(paths.manifestPath)) return undefined;
  const digest = fileDigest(paths.manifestPath);
  return digest && state && !isLegacyState(state, paths)
    && [state.manifestDigest, state.pendingManifestDigest].includes(digest) ? undefined
    : failure("plugin_conflict", paths, new Error("Antigravity plugin.json is unmanaged or has user changes"), "enable", "plugin-stage");
}

function logoConflict(state, paths) {
  if (!entryExists(paths.logoPath)) return undefined;
  const digest = fileDigest(paths.logoPath);
  return digest && state && !isLegacyState(state, paths)
    && [state.logoDigest, state.pendingLogoDigest].includes(digest) ? undefined
    : failure("plugin_conflict", paths, new Error("Antigravity plugin logo is unmanaged or has user changes"), "enable", "plugin-stage");
}

function skillConflictAt(state, paths, skillPath) {
  if (!entryExists(skillPath)) return undefined;
  const metadata = readRegularJsonFile(join(skillPath, PACKAGE_METADATA));
  const owned = state && regularDirectory(skillPath) && metadata?.version === 1
    && metadata.owner === OWNER && metadata.antigravityHome === paths.antigravityHome
    && metadata.memoraxCodeHome === paths.memoraxCodeHome
    && [state.skillDigest, state.pendingSkillDigest].includes(metadata.skillDigest)
    && directoryDigestIfPresent(skillPath) === metadata.skillDigest;
  return owned ? undefined : failure("skill_conflict", paths,
    new Error("Antigravity memorax-code Skill is unmanaged or has user changes"), "enable", "skill-stage");
}

function skillConflict(state, paths) {
  return skillConflictAt(state && !isLegacyState(state, paths) ? state : undefined, paths, paths.skillPath);
}

function agentConflictAt(state, paths, agentPath) {
  if (!entryExists(agentPath)) return undefined;
  const digest = fileDigest(agentPath);
  return digest && state && [state.agentDigest, state.pendingAgentDigest].includes(digest) ? undefined
    : failure("agent_conflict", paths, new Error("Antigravity Repo Memory agent is unmanaged or has user changes"), "enable", "plugin-stage");
}

function agentConflict(state, paths) {
  return agentConflictAt(state && !isLegacyState(state, paths) ? state : undefined, paths, paths.agentPath);
}

function legacySkillConflict(legacyRecord, paths) {
  return skillConflictAt(legacyRecord, paths, paths.legacySkillPath);
}

function legacyAgentConflict(legacyRecord, paths) {
  return agentConflictAt(legacyRecord, paths, paths.legacyAgentPath);
}

function legacyConflict(legacyRecord, paths) {
  return legacySkillConflict(legacyRecord, paths) ?? legacyAgentConflict(legacyRecord, paths);
}

function removeLegacyStandaloneFiles(legacyRecord, paths) {
  const conflict = legacyConflict(legacyRecord, paths);
  if (conflict) {
    const error = new Error(conflict.error);
    error.reason = conflict.reason;
    throw error;
  }
  withWindowsDirectoryRetry(() => rmSync(paths.legacySkillPath, { recursive: true, force: true }));
  withWindowsDirectoryRetry(() => rmSync(paths.legacyAgentPath, { force: true }));
}

function isPluginDisabledInAntigravityConfig(configPath) {
  const config = readRegularJsonFile(configPath);
  return isRecord(config) && isRecord(config.plugins)
    && isRecord(config.plugins["memorax-code"])
    && config.plugins["memorax-code"].enabled === false;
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
    // Replace hooks.json atomically without chmod'ing its parent directory.
    const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
    try {
      writeFileSync(temporary, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      withWindowsDirectoryRetry(() => renameSync(temporary, path));
    } finally { rmSync(temporary, { force: true }); }
  }, { ensurePrivateDirectory: false });
}

function removeEmptyHooksManifest(path) {
  if (!entryExists(path)) return;
  withJsonFileLock(path, () => {
    const manifest = readManifest(path);
    if (Object.keys(manifest).length === 0) {
      withWindowsDirectoryRetry(() => rmSync(path, { force: true }));
    }
  }, { ensurePrivateDirectory: false });
}

function removeEmptyDirectory(path) {
  if (!regularDirectory(path)) return;
  try {
    withWindowsDirectoryRetry(() => rmdirSync(path));
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error?.code)) throw error;
  }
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

function materializeManagedFile(sourcePath, targetPath, digest, checkConflict, message) {
  const temporary = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, readFileSync(sourcePath), { mode: 0o600, flag: "wx" });
    if (fileDigest(temporary) !== digest || checkConflict()) throw new Error(message);
    withWindowsDirectoryRetry(() => renameSync(temporary, targetPath));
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
  return {
    action, runtime: "antigravity", integration: "hooks", antigravityHome: paths.antigravityHome,
    statePath: paths.statePath, pluginPath: paths.pluginPath, hooksPath: paths.hooksPath, skillPath: paths.skillPath,
  };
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
