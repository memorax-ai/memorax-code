export function buildAntigravityTurnId(stepIndex: number, prompt: string): string;
export function parseAntigravityTurnId(turnId: unknown, prompt?: string):
  { stepIndex: number; promptDigest: string } | undefined;
export function isAntigravityTranscriptPath(transcriptPath: unknown): boolean;
export function antigravityNativeTranscriptSessionId(transcriptPath: unknown): string | undefined;
export function extractAntigravityUserPrompt(rawContent: unknown): string | undefined;
