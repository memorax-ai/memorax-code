import { CLIENT_DESCRIPTORS } from "./clients/client-descriptors.mjs";
import { DEFAULT_JEV_CONFIG_TEXT } from "./jev-config-defaults.mjs";
import { MEMORAX_DEFAULT_MEMORY_OUTPUT_LANGUAGE } from "./memorax-defaults.mjs";

export function renderDefaultConfigSections() {
  return [
    DEFAULT_JEV_CONFIG_TEXT.trimEnd(),
    "",
    "# Automatic writeback sends selected prompts and final answers to MemoraX.",
    "[memory.writeback]",
    "enabled = true # Allow supported client sessions to write memories after replies.",
    "",
    "# Preferred language for newly generated MemoraX memories.",
    "[memory.add]",
    `output_language = "${MEMORAX_DEFAULT_MEMORY_OUTPUT_LANGUAGE}" # Language for newly generated MemoraX memories.`,
    "",
    "# Controls how often supported native client sessions see the MemoraX Code skill reminder.",
    "[memory.skill_reminder]",
    "interval_turns = 5 # Show the MemoraX Code skill reminder every N native client turns, starting on the first turn.",
    "",
    "# Relevant repo reads batch generated repo-memory updates by commit count or elapsed time.",
    "[memory.repo_update]",
    'policy = "daily" # every-commit / commit-count / daily / pull-request / pull-request-or-daily / adaptive.',
    "commit_threshold = 5 # Pending local commits needed by commit-count and adaptive.",
    "cooldown_hours = 72 # Hours since the last successful update; used by daily, pull-request-or-daily, and adaptive.",
    "",
    "# Local traces may contain prompts, responses, recalled memories, and local paths.",
    ...CLIENT_DESCRIPTORS.flatMap(({ traceClientId, displayName }) => [
      `[trace.${traceClientId}]`,
      `enabled = true # Enable local ${displayName} session memory trace collection.`,
      `capture_content = true # Store content in local ${displayName} trace events.`,
      "",
    ]),
  ].join("\n");
}
