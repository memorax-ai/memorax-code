export const MAX_PREFERENCES_BYTES = 64 * 1024;
export const PREFERENCE_TYPES = Object.freeze(["communication", "workflow", "environment", "profile"]);
export const USER_PROFILE_FRONTMATTER = Object.freeze({
  schema: "user_profile_memory.v0.1",
  scope: "user",
  owner: "user-profile-memory",
  trust_state: "user_stated",
});

// Python str.split/strip whitespace includes NEL and information separators, but not U+FEFF.
const SPACE_CHARS = "\\u0009-\\u000d\\u001c-\\u0020\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const fieldWhitespace = new RegExp(`[${SPACE_CHARS}]+`, "g");
const edgeWhitespace = new RegExp(`^[${SPACE_CHARS}]+|[${SPACE_CHARS}]+$`, "g");
const preferenceHeading = new RegExp(`^## Preference (pref_[^${SPACE_CHARS}]+)[${SPACE_CHARS}]*$`);

function strip(value) {
  return value.replace(edgeWhitespace, "");
}

export function normalizePreferenceField(value) {
  return strip(value.replace(fieldWhitespace, " "));
}

function metadataValue(fields, key) {
  const value = strip(fields.get(key) ?? "");
  return value.length >= 2 && value.startsWith("`") && value.endsWith("`") ? value.slice(1, -1) : value;
}

function count(value) {
  const digits = strip(value).replaceAll("_", "");
  const number = Number(digits);
  return /^\d+$/.test(digits) && Number.isSafeInteger(number) ? number : undefined;
}

function preferenceBlocks(lines) {
  const blocks = [];
  let block;
  for (const line of lines) {
    const heading = line.match(preferenceHeading);
    if (heading) {
      block = { id: heading[1], fields: new Map() };
      blocks.push(block);
    } else if (block) {
      // A field ends at a physical newline. U+2028 and U+2029 inside prose
      // are whitespace to normalize, while an empty field stays empty.
      const field = line.match(/^- ([^:]+):(?:[ \t]+([\s\S]*))?$/);
      if (field && !block.fields.has(field[1])) block.fields.set(field[1], field[2] ?? "");
    }
  }
  return blocks;
}

export function parseUserProfilePreferencesBytes(bytes) {
  if (bytes.byteLength > MAX_PREFERENCES_BYTES) return { ok: false, reason: "preferences.md is too large" };
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) return { ok: false, reason: "file is not valid UTF-8" };
    throw error;
  }
  if (text.includes("\0")) return { ok: false, reason: "file contains NUL" };
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const end = lines.indexOf("---", 1);
  if (lines[0] !== "---" || end < 0) return { ok: false, reason: "missing frontmatter" };
  const metadata = new Map();
  for (const raw of lines.slice(1, end)) {
    const line = strip(raw);
    if (!line || line.startsWith("#")) continue;
    const field = line.match(/^([A-Za-z0-9_-]+):([\s\S]*)$/);
    if (!field) return { ok: false, reason: "malformed frontmatter" };
    let value = strip(field[2]);
    if (value.length >= 2 && value[0] === value.at(-1) && ["'", '"'].includes(value[0])) value = value.slice(1, -1);
    metadata.set(field[1], value);
  }
  for (const [key, expected] of Object.entries(USER_PROFILE_FRONTMATTER)) {
    if (metadata.get(key) !== expected) return { ok: false, reason: `${key} mismatch` };
  }
  if (!metadata.has("active_count") || !metadata.has("total_count")) return { ok: false, reason: "missing counts" };
  const active = count(metadata.get("active_count"));
  if (active === undefined) return { ok: false, reason: "active_count must be a non-negative integer" };
  const total = count(metadata.get("total_count"));
  if (total === undefined) return { ok: false, reason: "total_count must be a non-negative integer" };

  const blocks = preferenceBlocks(lines.slice(end + 1));
  if (blocks.length !== total) return { ok: false, reason: "total_count mismatch" };
  const preferences = [];
  for (const { id, fields } of blocks) {
    const status = metadataValue(fields, "Status");
    if (!["active", "superseded", "deleted"].includes(status)) return { ok: false, reason: "unknown status" };
    const type = metadataValue(fields, "Type");
    if (!PREFERENCE_TYPES.includes(type)) return { ok: false, reason: "unknown type" };
    const confidence = metadataValue(fields, "Confidence");
    const created = metadataValue(fields, "Created");
    const updated = metadataValue(fields, "Updated");
    if (!confidence || !created || !updated) return { ok: false, reason: "missing required metadata" };
    if (status !== "active") continue;
    const description = normalizePreferenceField(fields.get("Description") ?? "");
    if (!description) return { ok: false, reason: "active preference missing description" };
    preferences.push({
      id, type, description,
      applies_when: normalizePreferenceField(fields.get("Applies when") ?? ""),
      do_not_apply_when: normalizePreferenceField(fields.get("Do not apply when") ?? ""),
      created, updated, confidence, status,
    });
  }
  if (preferences.length !== active) return { ok: false, reason: "active_count mismatch" };
  return { ok: true, preferences };
}
