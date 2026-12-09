import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPiTurnId } from "../../../../../memorax-code-adapter-common/src/clients/pi-turn-id.mjs";

export const prompt = "  Explain this workspace.  ";
export const answer = "  Visible reply.\nAnother paragraph.  ";
export const nativeTime = 1_700_000_000_000;
export function sessionEntries() {
  const text = text => ({ type: "text", text });
  return [
    { type: "model_change", id: "model", parentId: null },
    { type: "thinking_level_change", id: "anchor", parentId: "model" },
    { type: "message", id: "system", parentId: "anchor", message: { role: "system", sections: { memorax_code: "Private context." } } },
    { type: "message", id: "user", parentId: "system", message: { role: "user", content: [text(prompt)], timestamp: nativeTime } },
    { type: "message", id: "call", parentId: "user", message: { role: "assistant", stopReason: "toolUse",
      content: [{ type: "toolCall", name: "bash", arguments: {} }] } },
    { type: "message", id: "result", parentId: "call", message: { role: "toolResult", content: [text("Tool output.")] } },
    { type: "message", id: "final", parentId: "result", message: { role: "assistant", stopReason: "stop", timestamp: nativeTime + 1000,
      content: [{ type: "thinking", thinking: "Internal reasoning." }, text("  Visible reply.\n"), text("Another paragraph.  ")] } },
  ];
}

export async function piSessionFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "memorax-pi-session-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace") + (process.platform === "win32" ? "\u00a0" : " ");
  await mkdir(cwd);
  const sessionId = "session-pi";
  const transcriptPath = join(root, "native session.jsonl");
  const header = { type: "session", version: 3, id: sessionId, cwd };
  const identity = { version: 1, client: "pi", sessionId, cwd, transcriptPath, anchorLeafId: "anchor" };
  const start = (text = prompt) => ({ ...identity, writebackEligible: true, prompt: text, turnId: buildPiTurnId(text) });
  const finish = ({ writebackEligible, prompt, ...cmd }) => ({ ...cmd, status: "completed", leafEntryId: "final", assistantEntryId: "final" });
  const write = (entries = sessionEntries(), overrides) =>
    writeFile(transcriptPath, [{ ...header, ...overrides }, ...entries].map(row => JSON.stringify(row)).join("\n") + "\n");
  return { root, cwd, sessionId, transcriptPath, identity, start, finish, write };
}
