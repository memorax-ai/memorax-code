import { createHash } from "node:crypto";

export function promptTurnDigest(prompt) {
  return createHash("sha256").update(prompt.trim()).digest("hex");
}

function validPosition(kind, position) {
  if (!Number.isSafeInteger(position) || Object.is(position, -0)) return false;
  return kind === "createdAt" ? position > 0 : kind === "boundary" && position >= 0;
}

export function createSyntheticTurnId(kind, sessionId, position, prompt) {
  if (!validPosition(kind, position)) throw new RangeError(`Invalid synthetic Turn ID ${kind}`);
  return `${sessionId}:${position}:${promptTurnDigest(prompt)}`;
}

export function parseSyntheticTurnId(kind, sessionId, turnId, prompt) {
  const prefix = `${sessionId}:`;
  if (typeof turnId !== "string" || !turnId.startsWith(prefix)) return undefined;
  const match = /^(0|[1-9]\d*):([0-9a-f]{64})$/.exec(turnId.slice(prefix.length));
  if (!match) return undefined;
  const position = Number(match[1]);
  if (!validPosition(kind, position) || (prompt !== undefined && promptTurnDigest(prompt) !== match[2])) return undefined;
  return { position, promptDigest: match[2] };
}
