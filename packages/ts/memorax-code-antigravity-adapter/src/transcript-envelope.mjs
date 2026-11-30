import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const packagedCommon = new URL("../memorax-code-adapter-common/src/", import.meta.url);
const common = existsSync(packagedCommon) ? packagedCommon : new URL("../../memorax-code-adapter-common/src/", import.meta.url);
const { readStableRegularUtf8File } = await import(new URL("stable-regular-file.mjs", common).href);
const { buildAntigravityTurnId, extractAntigravityUserPrompt, parseAntigravityTurnId } = await import(new URL("clients/antigravity-turn-id.mjs", common).href);
export { buildAntigravityTurnId, extractAntigravityUserPrompt, parseAntigravityTurnId };

const MAX_BYTES = 32 * 1024 * 1024;

// PreInvocation needs only the latest explicit human step and checkpoint. It
// never selects an assistant response; the Backend owns writeback authority.
export async function readAntigravityInvocation(transcriptPath) {
  if (basename(transcriptPath) !== "transcript.jsonl") return undefined;
  const records = await readRecords(transcriptPath);
  if (!records) return undefined;
  const user = records.findLast(step => step.type === "USER_INPUT" && step.source === "USER_EXPLICIT" && step.status === "DONE");
  if (!user) return undefined;
  const latestCheckpointStep = records.findLast(step => step.type === "CHECKPOINT")?.step_index ?? -1;
  return {
    stepIndex: user.step_index,
    latestCheckpointStep,
    async readPrompt() {
      let record = user;
      if (Array.isArray(user.truncated_fields) && user.truncated_fields.length > 0) {
        const full = await readRecords(join(dirname(transcriptPath), "transcript_full.jsonl"));
        record = full?.find(step => step.step_index === user.step_index);
        if (!record || record.type !== user.type || record.source !== user.source || record.status !== user.status
          || record.created_at !== user.created_at || record.truncated_fields?.includes("content")) return undefined;
      }
      return extractAntigravityUserPrompt(record.content);
    },
  };
}

async function readRecords(path) {
  const result = await readStableRegularUtf8File(path, MAX_BYTES);
  if (!result.ok) return undefined;
  const records = [];
  let previous = -1;
  for (const line of result.text.split("\n")) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { return undefined; }
    if (!Number.isSafeInteger(record?.step_index) || Object.is(record.step_index, -0) || record.step_index <= previous
      || ![record.type, record.source, record.status].every(value => typeof value === "string" && value.trim() && !value.includes("\0"))
      || (typeof record.created_at === "string" && record.created_at.includes("\0"))
      || (record.truncated_fields !== undefined && (!Array.isArray(record.truncated_fields)
        || !record.truncated_fields.every(field => typeof field === "string" && field.trim() && !field.includes("\0"))))) return undefined;
    records.push(record);
    previous = record.step_index;
  }
  return records;
}
