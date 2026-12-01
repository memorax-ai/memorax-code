import { promptTurnDigest } from "../hooks/synthetic-turn-id.mjs";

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

// Both Hook registration and native writeback digest the exact same outer
// envelope. Literal tags inside a user's code sample are part of the prompt.
export function extractAntigravityUserPrompt(rawContent) {
  if (typeof rawContent !== "string") return undefined;
  let text = rawContent.replace(/^<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>\s*/, "");
  if (text.startsWith("<USER_REQUEST>")) {
    if (/<\/ADDITIONAL_METADATA>\s*$/.test(text)) {
      const closeTag = "</USER_REQUEST>";
      const closeIndex = text.lastIndexOf(closeTag);
      if (closeIndex >= 0) {
        const afterClose = text.slice(closeIndex + closeTag.length);
        if (/^\s*<ADDITIONAL_METADATA>[\s\S]*<\/ADDITIONAL_METADATA>\s*$/.test(afterClose)) {
          text = text.slice(0, closeIndex + closeTag.length);
        }
      }
    }
    return /^<USER_REQUEST>(?:\r?\n)?([\s\S]*?)(?:\r?\n)?<\/USER_REQUEST>$/.exec(text)?.[1];
  }
  if (/<\/ADDITIONAL_METADATA>\s*$/.test(text)) {
    const start = text.lastIndexOf("<ADDITIONAL_METADATA>");
    if (start >= 0) text = text.slice(0, start).replace(/\r?\n$/, "");
  }
  if (text.endsWith("</USER_REQUEST>")) return undefined;
  return text;
}
