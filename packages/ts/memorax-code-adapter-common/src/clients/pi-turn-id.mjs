import { createHash, randomUUID } from "node:crypto";

// Pi can reload the extension (including a new runtime generation) in the
// same process. Keep its logical clock across those module instances.
const observedClock = Symbol.for("memorax-code.pi-turn-v1.observedAtMs");
const turnIdPattern = /^pi-turn-v1:([1-9]\d*):([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}):([a-f0-9]{16})$/;

function promptDigest(prompt) {
  return createHash("sha256").update(prompt).digest("hex").slice(0, 16);
}

export function buildPiTurnId(prompt) {
  const observedAtMs = Math.max(Date.now(), (globalThis[observedClock] ?? 0) + 1);
  globalThis[observedClock] = observedAtMs;
  return `pi-turn-v1:${observedAtMs}:${randomUUID()}:${promptDigest(prompt)}`;
}

export function parsePiTurnId(turnId, prompt) {
  const match = typeof turnId === "string" && turnIdPattern.exec(turnId);
  if (!match) return undefined;
  const observedAtMs = Number(match[1]);
  if (!Number.isSafeInteger(observedAtMs) || (prompt !== undefined && promptDigest(prompt) !== match[3])) return undefined;
  return { observedAtMs, uuid: match[2], promptDigest: match[3] };
}
