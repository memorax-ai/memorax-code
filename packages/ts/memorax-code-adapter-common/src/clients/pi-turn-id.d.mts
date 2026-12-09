export function buildPiTurnId(prompt: string): string;
export function parsePiTurnId(turnId: unknown, prompt?: string):
  { observedAtMs: number; uuid: string; promptDigest: string } | undefined;
