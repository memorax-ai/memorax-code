export const MAX_PREFERENCES_BYTES: number;
export const PREFERENCE_TYPES: readonly ["communication", "workflow", "environment", "profile"];
export const USER_PROFILE_FRONTMATTER: Readonly<{
  schema: "user_profile_memory.v0.1";
  scope: "user";
  owner: "user-profile-memory";
  trust_state: "user_stated";
}>;

export interface Preference {
  id: string;
  type: typeof PREFERENCE_TYPES[number];
  description: string;
  applies_when: string;
  do_not_apply_when: string;
  created: string;
  updated: string;
  confidence: string;
  status: "active";
}

type ParseFailure = "preferences.md is too large" | "file is not valid UTF-8" | "file contains NUL"
  | "missing frontmatter" | "malformed frontmatter" | `${keyof typeof USER_PROFILE_FRONTMATTER} mismatch`
  | "missing counts" | `${"active_count" | "total_count"} must be a non-negative integer`
  | "total_count mismatch" | "unknown status" | "unknown type" | "missing required metadata"
  | "active preference missing description" | "active_count mismatch";

export function normalizePreferenceField(value: string): string;
export function parseUserProfilePreferencesBytes(bytes: Uint8Array):
  { ok: true; preferences: Preference[] } | { ok: false; reason: ParseFailure };
