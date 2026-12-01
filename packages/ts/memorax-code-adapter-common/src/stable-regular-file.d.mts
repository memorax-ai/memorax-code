export function readStableRegularUtf8File(filePath: string, maxBytes: number): Promise<
  { ok: true; text: string } | {
    ok: false;
    reason: "transcript_unavailable" | "transcript_too_large" | "transcript_changed" | "malformed_transcript";
  }
>;
