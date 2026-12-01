type SyntheticTurnPosition = "createdAt" | "boundary";

export function promptTurnDigest(prompt: string): string;
export function createSyntheticTurnId(kind: SyntheticTurnPosition, sessionId: string, position: number, prompt: string): string;
export function parseSyntheticTurnId(kind: SyntheticTurnPosition, sessionId: string, turnId: unknown, prompt?: string):
  Readonly<{ position: number; promptDigest: string }> | undefined;
