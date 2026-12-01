import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname } from "node:path";

// Pin both the opened file and its parent across the bounded read. A rename
// during the read must not silently give the caller content from a stale file.
export async function readStableRegularUtf8File(filePath, maxBytes) {
  try {
    const parent = dirname(filePath);
    const parentBefore = await lstat(parent);
    const named = await lstat(filePath);
    if (!parentBefore.isDirectory() || !named.isFile()) return { ok: false, reason: "transcript_unavailable" };
    const file = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const before = await file.stat();
      if (!before.isFile() || !sameFile(named, before)) return { ok: false, reason: "transcript_changed" };
      if (before.size > maxBytes) return { ok: false, reason: "transcript_too_large" };
      const chunks = [];
      let size = 0;
      // The inclusive end reads one extra byte when the file grows past the bound.
      for await (const chunk of file.createReadStream({ end: maxBytes, autoClose: false })) {
        size += chunk.length;
        if (size > maxBytes) return { ok: false, reason: "transcript_too_large" };
        chunks.push(chunk);
      }
      const after = await file.stat();
      if (size !== before.size || size !== after.size || before.mtimeMs !== after.mtimeMs
        || !sameFile(after, await lstat(filePath)) || !sameFile(parentBefore, await lstat(parent))) {
        return { ok: false, reason: "transcript_changed" };
      }
      try { return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)) }; }
      catch { return { ok: false, reason: "malformed_transcript" }; }
    } finally { await file.close(); }
  } catch {
    return { ok: false, reason: "transcript_unavailable" };
  }
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}
