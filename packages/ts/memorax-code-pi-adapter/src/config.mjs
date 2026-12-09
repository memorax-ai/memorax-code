import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { withJsonFileLockAsync } from "../../memorax-code-adapter-common/src/config-utils.mjs";
import { deploymentFailure } from "../../memorax-code-adapter-common/src/deployment-failure.mjs";
import { writePrivateJsonRecord } from "../../memorax-code-adapter-common/src/runtime-record.mjs";
import { withWindowsDirectoryRetry } from "../../memorax-code-adapter-common/src/windows-directory-retry.mjs";
import { nonBlankPath, piAdapterPaths, PI_ADAPTER } from "./adapter-paths.mjs";
import { readPiRuntimeObservation } from "./runtime-observation.mjs";

const SOURCE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MARKER = ".memorax-code-package.json";
const ENTRY = "src/extension.mjs";
const CANONICAL_SKILL_LINK = "../../memorax-code-codex-adapter/skills/memorax-code";
const COMMON_DIR = "memorax-code-adapter-common/src";
const RUNTIME_FILES = [ENTRY, "src/adapter-paths.mjs", "src/runtime-observation.mjs"];
const COMMON_FILES = [
  "backend-command.mjs", "backend-connection.mjs", "clients/client-descriptors.mjs", "clients/pi-turn-id.mjs",
  "config-utils.mjs", "diagnostic-record.mjs", "hooks/ensure-backend-runner.mjs", "hooks/hook-diagnostics.mjs",
  "hooks/memory-search-guidance.mjs", "hooks/memory-skill-reminder-hook.mjs", "hooks/memory-skill-reminder-policy.mjs",
  "package-command.mjs", "personal-memory/procedure-memory-context.mjs", "personal-memory/user-profile-context.mjs",
  "personal-memory/user-profile-parser.mjs", "repo-memory/repo-memory-job-context.mjs", "runtime-record.mjs",
  "windows-directory-retry.mjs",
];
const digestPattern = /^[a-f0-9]{64}$/;
const transactionPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const OWNER = PI_ADAPTER.owner;

function problem(reason, message, stage, failureReason) {
  return Object.assign(new Error(message), { reason, stage, failureReason });
}

function stat(path) {
  try { return lstatSync(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
}

function readRegular(path) {
  if (!stat(path)?.isFile()) throw new Error("Expected a regular managed file: " + path);
  return readFileSync(path);
}

function jsonBytes(value) {
  return Buffer.from(JSON.stringify(value, null, 2) + "\n");
}

// Include directory entries so an empty user-added directory is never silently removed.
function readTree(root, skipMarker = false) {
  const tree = new Map();
  function visit(prefix) {
    const directory = join(root, prefix);
    if (!stat(directory)?.isDirectory()) throw new Error("Expected a regular managed directory");
    for (const name of readdirSync(directory)) {
      const label = prefix ? prefix + "/" + name : name;
      if (skipMarker && label === MARKER) continue;
      const path = join(root, label);
      if (stat(path)?.isDirectory()) { tree.set(label, null); visit(label); }
      else tree.set(label, readRegular(path));
    }
  }
  visit("");
  return tree;
}

function treeDigest(tree) {
  const hash = createHash("sha256");
  for (const key of [...tree.keys()].sort()) {
    const bytes = tree.get(key);
    hash.update(JSON.stringify([key, bytes?.length ?? null]) + "\n");
    if (bytes) hash.update(bytes);
  }
  return hash.digest("hex");
}

function digestAt(path, skipMarker) {
  try { return treeDigest(readTree(path, skipMarker)); } catch { return undefined; }
}

function putFile(tree, name, bytes) {
  for (let index = name.indexOf("/"); index >= 0; index = name.indexOf("/", index + 1)) tree.set(name.slice(0, index), null);
  tree.set(name, bytes);
}

function writeTree(root, tree) {
  mkdirSync(root, { mode: 0o700 });
  for (const [key, bytes] of tree) {
    const path = join(root, key);
    if (bytes === null) mkdirSync(path, { recursive: true, mode: 0o700 });
    else {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
    }
  }
}

function rename(from, to) {
  withWindowsDirectoryRetry(() => renameSync(from, to));
}

function remove(path) {
  withWindowsDirectoryRetry(() => rmSync(path, { recursive: true, force: true }));
}

function writeState(paths, state) {
  writePrivateJsonRecord(paths.statePath, state, { durableBoundary: paths.memoraxCodeHome });
}

function validIdentity(value) {
  return value && typeof value.memoraxCodeCommand === "string" && isAbsolute(value.memoraxCodeCommand)
    && [value.skillDigest, value.extensionDigest].every(digest => typeof digest === "string" && digestPattern.test(digest));
}

function readState(paths) {
  if (!stat(paths.statePath)) return undefined;
  let value;
  try { value = JSON.parse(readRegular(paths.statePath)); } catch { /* Invalid authority is not absence. */ }
  if (!validIdentity(value) || value.version !== 1 || value.runtime !== PI_ADAPTER.client || value.integration !== PI_ADAPTER.integration
    || typeof value.enabled !== "boolean" || typeof value.installPending !== "boolean"
    || value.piHome !== paths.piHome || value.extensionPath !== paths.extensionPath || value.skillPath !== paths.skillPath
    || value.runtimeRoot !== paths.runtimeRoot || !digestPattern.test(value.runtimeDigest)
    || value.runtimePath !== join(paths.runtimeRoot, value.runtimeDigest, ENTRY)
    || (value.transactionId !== undefined && !transactionPattern.test(value.transactionId))
    || (value.previousArtifacts !== undefined && !validIdentity(value.previousArtifacts))) {
    throw problem("state_invalid", "The Pi adapter state does not match this installation.", "state-read", "invalid_record");
  }
  return value;
}

function skillMarker(paths, identity) {
  return { version: 1, owner: OWNER, skillDigest: identity.skillDigest,
    memoraxCodeHome: paths.memoraxCodeHome, memoraxCodeCommand: identity.memoraxCodeCommand };
}

function inspectNative(paths, state, kind) {
  const path = paths[kind + "Path"];
  const parent = stat(dirname(path));
  const conflict = () => problem(kind + "_conflict", "Pi " + kind + " is unmanaged or has user changes: " + path,
    kind === "extension" ? "plugin-stage" : "skill-stage", "conflict");
  if (parent && !parent.isDirectory()) throw conflict();
  if (!stat(path)) return undefined;
  if (state) {
    const identities = [state, state.previousArtifacts].filter(Boolean);
    const digest = digestAt(path, kind === "skill");
    if (kind === "extension") {
      const owner = identities.find(id => id.extensionDigest === digest);
      if (owner) return owner;
    }
    if (kind === "skill" && digest) {
      let marker;
      try { marker = JSON.parse(readRegular(join(path, MARKER))); } catch { /* Treat foreign metadata as a conflict. */ }
      const owner = identities.find(id => id.skillDigest === digest && isDeepStrictEqual(marker, skillMarker(paths, id)));
      if (owner) return owner;
    }
  }
  throw conflict();
}

function extensionTree(paths) {
  const manifest = { type: "module", pi: { extensions: ["./index.mjs"] }, memoraxCode: { owner: OWNER, version: 1 } };
  const options = JSON.stringify({ memoraxCodeHome: paths.memoraxCodeHome, piHome: paths.piHome, statePath: paths.statePath });
  // Derive the entry from the pinned installation, never import a free-form path from state.
  const loader = [
    "// Managed by MemoraX Code. Do not edit.",
    'import { lstatSync, readFileSync, realpathSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { pathToFileURL } from "node:url";',
    "const options = " + options + ";",
    "export default async function (pi) {",
    "  let state;",
    '  try { if (!lstatSync(options.statePath).isFile()) return; state = JSON.parse(readFileSync(options.statePath, "utf8")); } catch { return; }',
    '  if (state?.version !== 1 || state.runtime !== "pi" || state.integration !== "plugin"',
    "    || state.enabled !== true || state.installPending !== false || state.piHome !== options.piHome",
    "    || !/^[a-f0-9]{64}$/.test(state.runtimeDigest)) return;",
    "  const entry = join(" + JSON.stringify(paths.runtimeRoot) + ', state.runtimeDigest, "src", "extension.mjs");',
    "  if (entry !== state.runtimePath) return;",
    "  try {",
    "    const expected = join(realpathSync(options.memoraxCodeHome), " + JSON.stringify(relative(paths.memoraxCodeHome, paths.runtimeRoot)) + ', state.runtimeDigest, "src", "extension.mjs");',
    "    if (realpathSync(entry) !== expected) return;",
    "  } catch { return; }",
    "  const runtime = await import(pathToFileURL(entry).href);",
    "  return runtime.default(pi, { ...options, runtimeDigest: state.runtimeDigest, memoraxCodeCommand: state.memoraxCodeCommand });",
    "}", "",
  ].join("\n");
  return new Map([["package.json", jsonBytes(manifest)], ["index.mjs", Buffer.from(loader)]]);
}

function sources(paths, options) {
  const root = resolve(options.adapterRoot ?? SOURCE_ROOT);
  const packageRoot = resolve(root, "..", "..");
  const command = options.memoraxCodeCommand ?? [join(packageRoot, "bin", "memorax-code.mjs"),
    join(packageRoot, "npm", "memorax-code", "bin", "memorax-code.mjs")].find(path => stat(path)?.isFile());
  if (typeof command !== "string" || !isAbsolute(command)) throw new Error("Cannot locate the packaged memorax-code command");
  const runtime = new Map();
  for (const file of RUNTIME_FILES) {
    // The source packages are siblings; an installed generation vendors its own copy.
    const bytes = readRegular(join(root, file));
    putFile(runtime, file, Buffer.from(bytes.toString().replaceAll('from "../../' + COMMON_DIR + '/', 'from "../' + COMMON_DIR + '/')));
  }
  for (const file of COMMON_FILES) putFile(runtime, COMMON_DIR + "/" + file, readRegular(resolve(root, "..", COMMON_DIR, file)));
  putFile(runtime, MARKER, jsonBytes({ version: 1, owner: OWNER, memoraxCodeCommand: command,
    memoraxCodeHome: paths.memoraxCodeHome, piHome: paths.piHome }));
  let skillSource = options.skillSourcePath ?? join(root, "skills", PI_ADAPTER.name);
  // With core.symlinks=false, Git checks out this canonical link as a text
  // pointer on Windows. Installed npm packages always contain a materialized tree.
  if (!options.skillSourcePath && process.platform === "win32" && stat(skillSource)?.isFile()
    && readRegular(skillSource).toString().trim().replaceAll("\\", "/") === CANONICAL_SKILL_LINK) {
    skillSource = resolve(dirname(skillSource), CANONICAL_SKILL_LINK);
  }
  const skill = readTree(realpathSync(skillSource));
  if (!Buffer.isBuffer(skill.get("SKILL.md"))) throw new Error("Pi shared Skill source is missing");
  const extension = extensionTree(paths);
  const runtimeDigest = treeDigest(runtime);
  const state = {
    version: 1, runtime: PI_ADAPTER.client, integration: PI_ADAPTER.integration, enabled: true, installPending: false,
    piHome: paths.piHome, extensionPath: paths.extensionPath, skillPath: paths.skillPath, runtimeRoot: paths.runtimeRoot,
    runtimePath: join(paths.runtimeRoot, runtimeDigest, ENTRY), runtimeDigest, memoraxCodeCommand: command,
    extensionDigest: treeDigest(extension), skillDigest: treeDigest(skill),
  };
  skill.set(MARKER, jsonBytes(skillMarker(paths, state)));
  return { runtime, extension, skill, state };
}

function base(paths, action) {
  return { action, runtime: PI_ADAPTER.client, integration: PI_ADAPTER.integration, piHome: paths.piHome,
    statePath: paths.statePath, extensionPath: paths.extensionPath, skillPath: paths.skillPath };
}

function absent(paths, action) {
  return { ...base(paths, action), ok: true, managed: false, installed: false, enabled: false, runtimeObserved: false,
    state: { enabled: false, installPending: false }, skipped: true, reason: "not_managed",
    piExtension: { ok: false, status: "missing", configured: false, runtimeObserved: false },
    piSkills: { ok: false, status: "missing", managed: false } };
}

function status(paths, action = "status", extra) {
  const state = readState(paths);
  const extension = inspectNative(paths, state, "extension");
  const skill = inspectNative(paths, state, "skill");
  if (!state) return absent(paths, action);
  const runtimeCurrent = digestAt(dirname(dirname(state.runtimePath))) === state.runtimeDigest;
  const configured = runtimeCurrent && extension?.extensionDigest === state.extensionDigest;
  const skillCurrent = skill?.skillDigest === state.skillDigest && skill.memoraxCodeCommand === state.memoraxCodeCommand;
  const installed = configured && skillCurrent;
  const enabled = installed && state.enabled && !state.installPending;
  const observed = readPiRuntimeObservation(paths, state);
  return { ...base(paths, action), ok: true, managed: true, installed, enabled,
    state: { enabled: state.enabled, installPending: state.installPending },
    runtimePath: state.runtimePath, runtimeDigest: state.runtimeDigest, runtimeObserved: Boolean(observed),
    piExtension: { ok: configured, configured, status: configured ? (observed ? "observed" : "unverified") : "missing",
      runtimeObserved: Boolean(observed), observationPath: paths.observationPath },
    piSkills: { ok: skillCurrent, managed: skillCurrent, status: skillCurrent ? "installed" : "missing" },
    ...(enabled ? {} : { reason: state.installPending ? "install_incomplete" : !state.enabled ? "disabled" : "installation_incomplete" }),
    ...extra };
}

function failure(paths, action, error) {
  return { ...base(paths, action), ok: false, installed: false, enabled: false,
    reason: error.reason ?? "deployment_failed", error: error.message,
    failure: deploymentFailure(error, error.stage ?? "deploy", { failureReason: error.failureReason }) };
}

function recordedPiHome(options) {
  if (options.piHome !== undefined || nonBlankPath(process.env[PI_ADAPTER.homeEnv])) return undefined;
  const { statePath } = piAdapterPaths({ memoraxCodeHome: options.memoraxCodeHome });
  try {
    const value = JSON.parse(readRegular(statePath));
    return nonBlankPath(value?.piHome) && isAbsolute(value.piHome) ? value.piHome : undefined;
  } catch { return undefined; }
}

export function readPiAdapterStatus(options = {}) {
  const recorded = recordedPiHome(options);
  const paths = piAdapterPaths(recorded ? { ...options, piHome: recorded } : options);
  try { return status(paths); } catch (error) { return failure(paths, "status", error); }
}

async function lifecycle(options, action, operation) {
  let paths = piAdapterPaths(options);
  try {
    checkPrivateDirectory(dirname(paths.root));
    return await withJsonFileLockAsync(paths.lifecycleLock, () => {
      for (const path of [paths.root, dirname(paths.runtimeRoot), paths.runtimeRoot]) checkPrivateDirectory(path);
      if (action !== "enable") {
        const recorded = recordedPiHome(options);
        if (recorded) paths = piAdapterPaths({ ...options, piHome: recorded });
      }
      return operation(paths, readState(paths));
    });
  } catch (error) { return failure(paths, action, error); }
}

function checkPrivateDirectory(path) {
  const entry = stat(path);
  if (entry && !entry.isDirectory()) throw problem("state_invalid", "Pi private storage must be a regular directory.",
    "state-read", "invalid_record");
}

function transactionPath(paths, id) {
  // Outside Pi's auto-discovery directories: neither staged nor backup loaders can run.
  return join(paths.piHome, ".memorax-code-pi-" + id);
}

function cleanInterruptedStaging(paths, state) {
  if (!state?.transactionId) return;
  remove(join(paths.runtimeRoot, ".staging-" + state.transactionId));
  const path = transactionPath(paths, state.transactionId);
  const directory = stat(path);
  if (!directory) return;
  if (directory.isDirectory() && !readdirSync(path).length) {
    rmdirSync(path);
    return;
  }
  const marker = join(path, MARKER);
  if (!directory.isDirectory() || !stat(marker)?.isFile() || readRegular(marker).toString() !== paths.statePath) {
    throw problem("extension_conflict", "Pi staging directory is not owned by this installation.", "cleanup", "conflict");
  }
  remove(path);
}

export function enablePiAdapter(options = {}) {
  return lifecycle(options, "enable", (paths, previous) => {
    const current = {};
    for (const kind of ["skill", "extension"]) current[kind] = inspectNative(paths, previous, kind);
    const candidate = sources(paths, options);
    const state = candidate.state;
    const generation = dirname(dirname(state.runtimePath));
    const alreadyStaged = Boolean(stat(generation));
    if (alreadyStaged && digestAt(generation) !== state.runtimeDigest) {
      throw problem("runtime_invalid", "The existing Pi runtime generation has changed.", "runtime-stage", "verification_failed");
    }
    cleanInterruptedStaging(paths, previous);
    if (previous?.enabled && !previous.installPending && previous.runtimeDigest === state.runtimeDigest
      && alreadyStaged && current.skill?.skillDigest === state.skillDigest && current.skill.memoraxCodeCommand === state.memoraxCodeCommand
      && current.extension?.extensionDigest === state.extensionDigest) {
      return status(paths, "enable", { changed: false });
    }
    const transactionId = randomUUID();
    const staging = transactionPath(paths, transactionId);
    const privateStaging = join(paths.runtimeRoot, ".staging-" + transactionId);
    const pending = { ...state, enabled: false, installPending: true, transactionId };
    // Capture each verified artifact independently: a previous process may
    // have published the new Skill but not its extension, or vice versa.
    if (previous) pending.previousArtifacts = {
      extensionDigest: current.extension?.extensionDigest ?? previous.extensionDigest,
      skillDigest: current.skill?.skillDigest ?? previous.skillDigest,
      memoraxCodeCommand: current.skill?.memoraxCodeCommand ?? previous.memoraxCodeCommand,
    };
    writeState(paths, pending);
    const published = new Set();
    const moved = new Set();
    let installedGeneration = false;
    let ownStaging = false;
    try {
      mkdirSync(paths.piHome, { recursive: true, mode: 0o700 });
      mkdirSync(staging, { mode: 0o700 });
      ownStaging = true;
      writeFileSync(join(staging, MARKER), paths.statePath, { flag: "wx", mode: 0o600 });
      if (!alreadyStaged) {
        mkdirSync(paths.runtimeRoot, { recursive: true, mode: 0o700 });
        writeTree(privateStaging, candidate.runtime);
        if (digestAt(privateStaging) !== state.runtimeDigest) throw problem("runtime_invalid",
          "The staged Pi runtime failed verification.", "runtime-stage", "verification_failed");
        rename(privateStaging, generation);
        installedGeneration = true;
      }
      for (const kind of ["skill", "extension"]) {
        const path = paths[kind + "Path"];
        if (kind === "extension" && current.extension?.extensionDigest === state.extensionDigest) continue;
        if (kind === "skill" && current.skill?.skillDigest === state.skillDigest
          && current.skill.memoraxCodeCommand === state.memoraxCodeCommand) continue;
        const staged = join(staging, kind);
        writeTree(staged, candidate[kind]);
        if (digestAt(staged, kind === "skill") !== state[kind + "Digest"]) throw problem(kind + "_invalid",
          "The staged Pi " + kind + " failed verification.", kind === "skill" ? "skill-stage" : "plugin-stage", "verification_failed");
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        if (inspectNative(paths, previous, kind)) { rename(path, join(staging, "old-" + kind)); moved.add(kind); }
        rename(staged, path);
        published.add(kind);
      }
      // Retain the scratch identity even after commit: a process can exit
      // between publishing enabled authority and cleaning the old files.
      writeState(paths, { ...state, transactionId });
    } catch (error) {
      // Keep pending authority and the backups if rollback encounters a conflict.
      for (const kind of ["extension", "skill"]) {
        const path = paths[kind + "Path"];
        if (published.has(kind) && inspectNative(paths, state, kind)) remove(path);
        if (moved.has(kind)) rename(join(staging, "old-" + kind), path);
      }
      if (installedGeneration) remove(generation);
      if (ownStaging) remove(staging);
      if (previous) writeState(paths, previous); else rmSync(paths.statePath, { force: true });
      throw error;
    } finally { remove(privateStaging); }
    remove(staging);
    return status(paths, "enable", { changed: true });
  });
}

function deactivate(paths, state, action) {
  if (!state) return { ...absent(paths, action), removed: false };
  // Revoke cached factories before inspecting any native artifact or doing cleanup.
  const disabled = { ...state, enabled: false };
  writeState(paths, disabled);
  const kinds = ["extension", "skill"];
  for (const kind of kinds) inspectNative(paths, disabled, kind);
  for (const kind of kinds) if (inspectNative(paths, disabled, kind)) remove(paths[kind + "Path"]);
  cleanInterruptedStaging(paths, disabled);
  if (action === "pi-adapter-remove") {
    remove(paths.root);
    return { ...base(paths, action), ok: true, installed: false, enabled: false, managed: false, removed: true };
  }
  delete disabled.previousArtifacts;
  delete disabled.transactionId;
  disabled.installPending = false;
  writeState(paths, disabled);
  return status(paths, action, { changed: state.enabled || state.installPending });
}

export function disablePiAdapter(options = {}) {
  return lifecycle(options, "disable", (paths, state) => deactivate(paths, state, "disable"));
}

export function removePiAdapter(options = {}) {
  return lifecycle(options, "pi-adapter-remove", (paths, state) => deactivate(paths, state, "pi-adapter-remove"));
}
