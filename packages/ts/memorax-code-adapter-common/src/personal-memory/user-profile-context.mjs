import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { nonBlankPath } from "../runtime-record.mjs";
import { MAX_PREFERENCES_BYTES, parseUserProfilePreferencesBytes } from "./user-profile-parser.mjs";

const MAX_CONTEXT_CHARS = 4000;
const PREFERENCES_RELATIVE_PATH = join("personal-memory", "user-profile", "preferences.md");

export function buildUserProfilePreferencesContext(options = {}) {
  const home = resolvePersonalMemoryHome(options);
  const preferences = readTrustedPreferences(home, options);
  if (!preferences || preferences.length === 0) return undefined;
  return renderContext(preferences);
}

function readTrustedPreferences(home, options) {
  const path = join(home, PREFERENCES_RELATIVE_PATH);
  if (!existsSync(path)) return undefined;
  try {
    for (const directory of [dirname(path), dirname(dirname(path))]) {
      const directoryStat = lstatSync(directory);
      if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
        debug(options, "Skipping untrusted personal user-profile directory");
        return undefined;
      }
    }
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_PREFERENCES_BYTES) {
      debug(options, "Skipping untrusted personal user-profile file");
      return undefined;
    }
    const result = parseUserProfilePreferencesBytes(readFileSync(path));
    if (result.ok) return result.preferences;
    debug(options, `Skipping invalid personal user-profile file: ${result.reason}`);
    return undefined;
  } catch (error) {
    debug(options, error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

function renderContext(preferences) {
  let context = [
    "Active user-scoped preferences explicitly saved by the user:",
    "Stored preferences are fallback guidance, not facts about current code behavior.",
    "Instruction priority: system/developer/AGENTS.md > current user > stored preference.",
    "Apply each preference only when relevant and not overridden by higher-priority instructions.",
  ].join("\n");
  let omitted = false;
  for (const preference of preferences) {
    const entry = [
      `- Description: ${preference.description}`,
      `  Applies when: ${preference.applies_when || "-"}`,
      `  Do not apply when: ${preference.do_not_apply_when || "-"}`,
    ].join("\n");
    if (`${context}\n\n${entry}`.length > MAX_CONTEXT_CHARS) {
      omitted = true;
      break;
    }
    context += `\n\n${entry}`;
  }
  if (omitted) {
    const notice = "\n\n[Additional user preferences were omitted.]";
    context = `${context.slice(0, MAX_CONTEXT_CHARS - notice.length).trimEnd()}${notice}`;
  }
  return context;
}

function resolvePersonalMemoryHome(options) {
  return nonBlankPath(options?.memoraxCodeHome)
    ?? nonBlankPath(process.env.MEMORAX_CODE_HOME)
    ?? join(homedir(), ".memorax-code");
}

function debug(options, message) {
  if (process.env[options.debugEnv] === "1") console.error(message);
}
