import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { nonBlankPath } from "../../../memorax-code-adapter-common/src/runtime-record.mjs";
import { withJsonFileLock } from "../../../memorax-code-adapter-common/src/config-utils.mjs";
import {
  MAX_PREFERENCES_BYTES,
  PREFERENCE_TYPES,
  USER_PROFILE_FRONTMATTER,
  normalizePreferenceField,
  parseUserProfilePreferencesBytes,
  type Preference,
} from "../../../memorax-code-adapter-common/src/personal-memory/user-profile-parser.mjs";

export { PREFERENCE_TYPES, type Preference };

type PreferenceType = Preference["type"];

export type UserProfileCommand = { home: string } & (
  | { command: "list" }
  | { command: "add"; type: PreferenceType; description: string; appliesWhen: string; doNotApplyWhen: string }
  | { command: "update"; id: string; description: string; appliesWhen?: string; doNotApplyWhen?: string }
  | { command: "delete"; id: string }
);

export class StorageError extends Error {
  constructor(message: string) {
    super(`Invalid user profile preferences: ${message}`);
    this.name = "StorageError";
  }
}

function normalizeKey(value: string): string {
  // Full default Unicode folding is context-free. Cherokee folds to uppercase;
  // dotless i and capital sharp s differ from the upper/lower round trip.
  return Array.from(normalizePreferenceField(value), (character) => {
    const code = character.codePointAt(0)!;
    if (code === 0x0131) return character;
    if (code === 0x1e9e) return "ss";
    if ((code >= 0x13a0 && code <= 0x13f5)
      || (code >= 0x13f8 && code <= 0x13fd)
      || (code >= 0xab70 && code <= 0xabbf)) return character.toUpperCase();
    return character.toUpperCase().toLowerCase();
  }).join("");
}

function normalizeScopeKey(value: string): string {
  const key = normalizeKey(value);
  // The Markdown writer represents empty applicability and exceptions as "-".
  return key === "-" ? "" : key;
}

export function defaultUserProfileHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(nonBlankPath(env.MEMORAX_CODE_HOME) ?? join(homedir(), ".memorax-code"));
}

function resolveHome(home: string): string {
  if (!home.trim()) throw new Error("User Profile home must not be empty");
  const absolute = resolve(home);
  return existsSync(absolute) ? realpathSync(absolute) : absolute;
}

export function userProfilePreferencesPath(home: string): string {
  return join(resolveHome(home), "personal-memory", "user-profile", "preferences.md");
}

function checkStoragePath(path: string): void {
  for (const directory of [dirname(dirname(path)), dirname(path)]) {
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
      throw new StorageError("preferences directories must be regular directories");
    }
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new StorageError("preferences.md must not be a symlink");
  if (stat && !stat.isFile()) throw new StorageError("preferences.md must be a regular file");
}

export function readPreferences(path: string): Preference[] {
  checkStoragePath(path);
  if (!existsSync(path)) return [];
  if (statSync(path).size > MAX_PREFERENCES_BYTES) throw new StorageError("preferences.md is too large");
  const result = parseUserProfilePreferencesBytes(readFileSync(path));
  if (!result.ok) throw new StorageError(result.reason);
  return result.preferences;
}

function renderPreferences(entries: Preference[], updatedAt: string): string {
  const sorted = [...entries].sort((left, right) => left.updated < right.updated ? 1 : left.updated > right.updated ? -1 : 0);
  const parts = [
    "---",
    ...Object.entries(USER_PROFILE_FRONTMATTER).map(([key, value]) => `${key}: "${value}"`),
    `updated_at: "${updatedAt}"`,
    `active_count: ${sorted.length}`,
    `total_count: ${sorted.length}`,
    "---", "",
    "# User Profile And Preferences", "",
    "These memories are global to the user. System, developer, and AGENTS.md instructions override current user instructions, and current user instructions override stored preferences. Do not treat these preferences as evidence about current code behavior.",
    "", "## Active Preferences", "",
  ];
  if (sorted.length) parts.push(sorted.map((entry) => [
    `## Preference ${entry.id}`, "",
    `- Type: \`${entry.type}\``,
    "- Status: `active`",
    `- Confidence: \`${entry.confidence}\``,
    `- Created: \`${entry.created}\``,
    `- Updated: \`${entry.updated}\``,
    `- Description: ${entry.description}`,
    `- Applies when: ${entry.applies_when || "-"}`,
    `- Do not apply when: ${entry.do_not_apply_when || "-"}`,
    `- Raw lookup: \`preferenceId=${entry.id}\``,
  ].join("\n")).join("\n\n---\n\n"));
  return `${parts.join("\n").trimEnd()}\n`;
}

function syncDirectory(path: string): void {
  if (process.platform === "win32") return;
  let descriptor: number;
  try {
    descriptor = openSync(path, "r");
  } catch {
    return;
  }
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function writePreferences(path: string, entries: Preference[], updatedAt: string): void {
  const text = renderPreferences(entries, updatedAt);
  if (Buffer.byteLength(text, "utf8") > MAX_PREFERENCES_BYTES) {
    throw new StorageError(`rendered preferences.md exceeds ${MAX_PREFERENCES_BYTES} bytes`);
  }
  checkStoragePath(path);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.preferences.md.${randomUUID()}.tmp`);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    writeFileSync(descriptor, text, "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, path);
    syncDirectory(dirname(path));
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temporary, { force: true });
    throw error;
  }
}

function makeId(entries: Preference[], type: PreferenceType, description: string, timestamp: string): string {
  const ascii = description.replace(/[^\x00-\x7f]/g, "").toLowerCase();
  const slug = (ascii.match(/[a-z0-9]+/g) ?? []).slice(0, 5).join("-") || `${type}-preference`;
  const base = `pref_${timestamp.slice(0, 10).replaceAll("-", "")}_${slug}`;
  const existing = new Set(entries.map((entry) => entry.id));
  if (!existing.has(base)) return base;
  let counter = 2;
  while (existing.has(`${base}-${counter}`)) counter += 1;
  return `${base}-${counter}`;
}

export function assertNoNulPreferenceArguments(values: readonly (string | undefined)[]): void {
  if (values.some((value) => value?.includes("\0"))) throw new Error("Preference arguments must not contain NUL");
}

export function executeUserProfile(args: UserProfileCommand): Record<string, unknown> {
  if (args.command === "add" || args.command === "update") {
    // Reject unreadable inputs before creating storage or acquiring its lock.
    assertNoNulPreferenceArguments(Object.values(args));
    if (!normalizePreferenceField(args.description)) throw new Error("Preference description must not be empty");
  }
  const home = resolveHome(args.home);
  const path = userProfilePreferencesPath(home);
  if (args.command === "list") {
    const entries = readPreferences(path);
    return { ok: true, op: "list", active_count: entries.length, total_count: entries.length,
      preferences_path: path, preferences: entries };
  }
  checkStoragePath(path);
  mkdirSync(dirname(path), { recursive: true });
  // The former .preferences.lock is an OS advisory lock, not this JSON protocol.
  // Keep it untouched so an upgrade never removes another process's lock.
  return withJsonFileLock(path, () => {
    checkStoragePath(path);
    if (!existsSync(path)) writePreferences(path, [], new Date().toISOString());
    const entries = readPreferences(path);
    const result = (status: string, id: string, count: number) => ({
      ok: true, op: args.command, status, id, active_count: count, total_count: count,
      preferences_path: path,
    });
    const timestamp = new Date().toISOString();
    if (args.command === "add") {
      const description = normalizePreferenceField(args.description);
      const descriptionKey = normalizeKey(description);
      const scopeKey = normalizeScopeKey(args.appliesWhen);
      const exceptionKey = normalizeScopeKey(args.doNotApplyWhen);
      // Only exact content and scope are duplicates; semantic merging belongs to the Skill.
      const duplicate = entries.find((entry) => normalizeKey(entry.description) === descriptionKey
        && normalizeScopeKey(entry.applies_when) === scopeKey
        && normalizeScopeKey(entry.do_not_apply_when) === exceptionKey);
      if (duplicate) return result("duplicate", duplicate.id, entries.length);
      const entry: Preference = {
        id: makeId(entries, args.type, description, timestamp), type: args.type,
        description, applies_when: normalizePreferenceField(args.appliesWhen),
        do_not_apply_when: normalizePreferenceField(args.doNotApplyWhen),
        created: timestamp, updated: timestamp, confidence: "user_stated", status: "active",
      };
      entries.push(entry);
      writePreferences(path, entries, timestamp);
      return result("added", entry.id, entries.length);
    }
    if (!entries.some((entry) => entry.id === args.id)) throw new Error(`Preference id not found: ${args.id}`);
    if (args.command === "delete") {
      const remaining = entries.filter((entry) => entry.id !== args.id);
      writePreferences(path, remaining, timestamp);
      return result("deleted", args.id, remaining.length);
    }
    const updated = entries.map((entry) => entry.id !== args.id ? entry : {
      ...entry,
      description: normalizePreferenceField(args.description),
      applies_when: args.appliesWhen === undefined ? entry.applies_when : normalizePreferenceField(args.appliesWhen),
      do_not_apply_when: args.doNotApplyWhen === undefined ? entry.do_not_apply_when : normalizePreferenceField(args.doNotApplyWhen),
      updated: timestamp,
    });
    writePreferences(path, updated, timestamp);
    return result("updated", args.id, updated.length);
  }, { ensurePrivateDirectory: false });
}
