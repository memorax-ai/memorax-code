// Synthetic concurrent writers/holders. The parent owns and reaps this process.
import { open } from "node:fs/promises";
const [mode, path, session] = process.argv.slice(2);
let release;
const released = new Promise((done) => { release = done; });
process.on("message", (message) => { if (message === "release") release(); });
try {
  if (mode === "holder") {
    process.chdir(path);
    const file = await open("platform-held-file", "w+");
    await file.write("synthetic holder\n");
    process.send({ ready: true });
    await released;
    await file.close();
  } else if (mode === "sqlite") {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path);
    const composer = (id) => JSON.stringify({ composerId: session, conversationState: "~", latestChatGenerationUUID: id });
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY, value TEXT)");
    db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(`composerData:${session}`, composer("11111111-1111-4111-8111-111111111111"));
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE cursorDiskKV SET value=? WHERE key=?").run(composer("22222222-2222-4222-8222-222222222222"), `composerData:${session}`);
    process.send({ ready: true });
    await released;
    db.exec("COMMIT");
    db.close();
  } else if (mode === "jsonl") {
    const user = { type: "user", userType: "external", uuid: "user", parentUuid: null, isSidechain: false, isMeta: false,
      sessionId: session, promptId: "prompt", message: { role: "user", content: "Synthetic prompt 空间" } };
    const answer = JSON.stringify({ type: "assistant", uuid: "assistant", parentUuid: "user", isSidechain: false,
      sessionId: session, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Synthetic answer 空间" }] } });
    const file = await open(path, "w");
    const split = Math.floor(answer.length / 2);
    await file.write(`${JSON.stringify(user)}\n${answer.slice(0, split)}`);
    process.send({ ready: true });
    await released;
    await file.write(`${answer.slice(split)}\n`);
    await file.close();
  } else throw new Error("invalid fixture mode");
  process.disconnect();
} catch {
  process.stderr.write("PLATFORM_FIXTURE_FAILED\n");
  process.exit(1);
}
