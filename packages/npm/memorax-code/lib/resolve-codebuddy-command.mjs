import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, win32 } from "node:path";
import {
  commandOnPath,
  isExecutableCommand,
} from "./vscode-extension-command.mjs";
const { defaultCodeBuddyHome, defaultWorkBuddyHome, findBundledWorkBuddyCommand, workBuddyWindowsRoots } = await import(
  existsSync(new URL("./memorax-code-adapter-common/", import.meta.url))
    ? "./memorax-code-adapter-common/src/clients/codebuddy-command.mjs"
    : "../../../ts/memorax-code-adapter-common/src/clients/codebuddy-command.mjs"
);
export { defaultCodeBuddyHome, defaultWorkBuddyHome };

export function resolveCodeBuddyCommand({
  env = process.env,
  platform = process.platform,
} = {}) {
  const override = nonEmpty(env.MEMORAX_CODE_CODEBUDDY_COMMAND)
    ?? nonEmpty(env.CODEBUDDY_CLI_PATH);
  if (override) return { command: override, source: "configured" };
  if (commandOnPath("codebuddy", env.PATH, platform, env.PATHEXT)) {
    return { command: findCommandOnPath("codebuddy", env.PATH, platform, env.PATHEXT), source: "path" };
  }
  return { command: "codebuddy", source: "unavailable" };
}

export function resolveWorkBuddyCommand({
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
  applicationRoots,
  windowsRoots = new Set(workBuddyWindowsRoots(
    nonEmpty(env.LOCALAPPDATA) ?? join(homeDir, "AppData", "Local"),
    nonEmpty(env.ProgramFiles),
    nonEmpty(env["ProgramFiles(x86)"]),
  )),
  pathExists = isExecutableCommand,
  listDirectory,
} = {}) {
  const override = nonEmpty(env.MEMORAX_CODE_WORKBUDDY_COMMAND)
    ?? nonEmpty(env.WORKBUDDY_CODEBUDDY_PATH);
  if (override) return { command: override, source: "configured" };

  const command = findBundledWorkBuddyCommand({ env, homeDir, platform, pathExists, listDirectory, applicationRoots, windowsRoots });
  return command ? { command, source: "app-bundled" } : { command: "codebuddy", source: "unavailable" };
}

function findCommandOnPath(command, pathValue, platform, pathExtValue) {
  const extensions = platform === "win32"
    ? String(pathExtValue ?? ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];
  const pathDelimiter = platform === "win32" ? ";" : delimiter;
  const pathJoin = platform === "win32" ? win32.join : join;
  for (const root of String(pathValue ?? "").split(pathDelimiter)) {
    if (!root) continue;
    for (const extension of extensions) {
      const candidate = pathJoin(root, `${command}${extension}`);
      if (isExecutableCommand(candidate, platform)) return candidate;
    }
  }
  return platform === "win32" ? "codebuddy.exe" : "codebuddy";
}

export function ensureCodeBuddyCommandEnv(options = {}) {
  const env = options.env ?? process.env;
  const resolved = resolveCodeBuddyCommand({ ...options, env });
  if (resolved.source !== "unavailable") env.MEMORAX_CODE_CODEBUDDY_COMMAND = resolved.command;
  return resolved;
}

export function ensureWorkBuddyCommandEnv(options = {}) {
  const env = options.env ?? process.env;
  const resolved = resolveWorkBuddyCommand({ ...options, env });
  if (resolved.source !== "unavailable") env.MEMORAX_CODE_WORKBUDDY_COMMAND = resolved.command;
  return resolved;
}

function nonEmpty(value) {
  const normalized = String(value ?? "").trim();
  return normalized || undefined;
}
