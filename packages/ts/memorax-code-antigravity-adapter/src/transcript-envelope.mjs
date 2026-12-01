import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, join, normalize } from "node:path";

const packagedCommon = new URL("../memorax-code-adapter-common/src/", import.meta.url);
const common = existsSync(packagedCommon) ? packagedCommon : new URL("../../memorax-code-adapter-common/src/", import.meta.url);
const { readStableRegularUtf8File } = await import(new URL("stable-regular-file.mjs", common).href);
const {
  antigravityNativeTranscriptSessionId,
  buildAntigravityTurnId,
  extractAntigravityUserPrompt,
  isAntigravityTranscriptPath,
  parseAntigravityTurnId,
} = await import(new URL("clients/antigravity-turn-id.mjs", common).href);
export {
  antigravityNativeTranscriptSessionId,
  buildAntigravityTurnId,
  extractAntigravityUserPrompt,
  isAntigravityTranscriptPath,
  parseAntigravityTurnId,
};

const MAX_BYTES = 32 * 1024 * 1024;

// PreInvocation needs only the latest explicit human step and checkpoint. It
// never selects an assistant response; the Backend owns writeback authority.
export async function readAntigravityInvocation(transcriptPath) {
  if (!isAntigravityTranscriptPath(transcriptPath)) return undefined;
  const normalizedPath = normalize(transcriptPath);
  const nativeLayout = antigravityNativeTranscriptSessionId(normalizedPath) !== undefined;
  if (nativeLayout && !await regularNativeSessionDirs(normalizedPath)) return undefined;

  let compactPath = normalizedPath;
  let fullPath = join(dirname(normalizedPath), "transcript_full.jsonl");
  if (basename(normalizedPath) === "transcript_full.jsonl") {
    try {
      if (!(await lstat(normalizedPath)).isFile()) return undefined;
    } catch { return undefined; }
    const siblingCompact = join(dirname(normalizedPath), "transcript.jsonl");
    try {
      await lstat(siblingCompact);
      compactPath = siblingCompact;
    } catch (error) {
      if (error?.code === "ENOENT") {
        compactPath = normalizedPath;
        fullPath = undefined;
      } else {
        return undefined;
      }
    }
  }

  const records = await readRecords(compactPath);
  if (!records) return undefined;
  if (nativeLayout && !await regularNativeSessionDirs(normalizedPath)) return undefined;
  const user = records.findLast(step => step.type === "USER_INPUT" && step.source === "USER_EXPLICIT" && step.status === "DONE");
  if (!user) return undefined;
  const latestCheckpointStep = records.findLast(step => step.type === "CHECKPOINT")?.step_index ?? -1;
  return {
    stepIndex: user.step_index,
    latestCheckpointStep,
    async readPrompt() {
      let content = user.content;
      if (Array.isArray(user.truncated_fields) && user.truncated_fields.includes("content")) {
        if (!fullPath) return undefined;
        if (nativeLayout && !await regularNativeSessionDirs(normalizedPath)) return undefined;
        const full = await readRecords(fullPath);
        if (nativeLayout && !await regularNativeSessionDirs(normalizedPath)) return undefined;
        const exact = full?.find(step => step.step_index === user.step_index);
        if (!exact || exact.type !== user.type || exact.source !== user.source || exact.status !== user.status
          || exact.created_at !== user.created_at || exact.truncated_fields?.includes("content")) return undefined;
        content = exact.content;
      }
      return extractAntigravityUserPrompt(content);
    },
  };
}

async function regularNativeSessionDirs(transcriptPath) {
  const systemGenerated = dirname(dirname(transcriptPath));
  const sessionDir = dirname(systemGenerated);
  try {
    return (await lstat(systemGenerated)).isDirectory() && (await lstat(sessionDir)).isDirectory();
  } catch {
    return false;
  }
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
