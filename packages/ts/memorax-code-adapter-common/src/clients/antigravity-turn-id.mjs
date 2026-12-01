import { basename, normalize } from "node:path";
import { promptTurnDigest } from "../hooks/synthetic-turn-id.mjs";

const NATIVE_TRANSCRIPT_FILES = new Set(["transcript.jsonl", "transcript_full.jsonl"]);
const NATIVE_BRAIN_TRANSCRIPT = /[\\/]brain[\\/]([^\\/]+)[\\/]\.system_generated[\\/]logs[\\/]transcript(?:_full)?\.jsonl$/;

export function buildAntigravityTurnId(stepIndex, prompt) {
  if (!Number.isSafeInteger(stepIndex) || stepIndex < 0 || Object.is(stepIndex, -0)) throw new RangeError("Invalid Antigravity step index");
  return `${stepIndex}:${promptTurnDigest(prompt)}`;
}

export function parseAntigravityTurnId(turnId, prompt) {
  const match = typeof turnId === "string" && /^(0|[1-9]\d*):([a-f0-9]{64})$/.exec(turnId);
  if (!match) return undefined;
  const stepIndex = Number(match[1]);
  if (!Number.isSafeInteger(stepIndex) || (prompt !== undefined && promptTurnDigest(prompt) !== match[2])) return undefined;
  return { stepIndex, promptDigest: match[2] };
}

export function isAntigravityTranscriptPath(transcriptPath) {
  if (typeof transcriptPath !== "string" || /[\\/]$/.test(transcriptPath)) return false;
  return NATIVE_TRANSCRIPT_FILES.has(basename(normalize(transcriptPath.replaceAll("\\", "/"))));
}

export function antigravityNativeTranscriptSessionId(transcriptPath) {
  if (typeof transcriptPath !== "string") return undefined;
  return NATIVE_BRAIN_TRANSCRIPT.exec(normalize(transcriptPath.replaceAll("\\", "/")))?.[1];
}

const TRAILING_HOST_METADATA_TAG = /^<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/;
const TRAILING_HOST_METADATA_END = /<\/(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>\s*$/;

// Both Hook registration and native writeback digest the exact same outer
// envelope. Literal tags inside a user's code sample are part of the prompt.
export function extractAntigravityUserPrompt(rawContent) {
  if (typeof rawContent !== "string") return undefined;
  let text = rawContent.replace(/^<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>\s*/, "");
  if (text.startsWith("<USER_REQUEST>")) {
    if (TRAILING_HOST_METADATA_END.test(text)) {
      const closeTag = "</USER_REQUEST>";
      for (let from = text.length; from >= 0;) {
        const closeIndex = text.lastIndexOf(closeTag, from);
        if (closeIndex < 0) break;
        const afterClose = text.slice(closeIndex + closeTag.length);
        if (isTrailingHostMetadata(afterClose)) {
          text = text.slice(0, closeIndex + closeTag.length);
          break;
        }
        from = closeIndex - 1;
      }
    }
    return /^<USER_REQUEST>(?:\r?\n)?([\s\S]*?)(?:\r?\n)?<\/USER_REQUEST>$/.exec(text)?.[1];
  }
  text = stripTrailingHostMetadata(text);
  if (text.endsWith("</USER_REQUEST>")) return undefined;
  return text;
}

function isTrailingHostMetadata(suffix) {
  let rest = suffix.trim();
  if (!rest) return true;
  while (rest) {
    const match = TRAILING_HOST_METADATA_TAG.exec(rest);
    if (!match) return false;
    const closeTag = `</${match[1]}>`;
    let nextRest;
    for (let from = rest.length; from >= 0;) {
      const closeIndex = rest.lastIndexOf(closeTag, from);
      if (closeIndex < match[0].length) break;
      const after = rest.slice(closeIndex + closeTag.length).trim();
      if (!after || TRAILING_HOST_METADATA_TAG.test(after)) {
        nextRest = after;
        break;
      }
      from = closeIndex - 1;
    }
    if (nextRest === undefined) return false;
    rest = nextRest;
  }
  return true;
}

function stripTrailingHostMetadata(text) {
  let current = text;
  while (true) {
    const endMatch = TRAILING_HOST_METADATA_END.exec(current);
    if (!endMatch) return current;
    const start = current.lastIndexOf(`<${endMatch[1]}>`);
    if (start < 0) return current;
    current = current.slice(0, start).replace(/\r?\n$/, "");
  }
}
