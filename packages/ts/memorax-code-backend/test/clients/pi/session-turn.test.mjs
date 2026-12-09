import assert from "node:assert/strict";
import { appendFile, mkdir, open, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { readPiSessionTurn } from "../../../dist/clients/pi/session-turn.js";
import { answer, nativeTime, piSessionFixture, prompt, sessionEntries } from "./support/session-fixture.mjs";

test("Pi selects the anchored branch, not a sibling, tool payload, system context or trailing compaction", async t => {
  const f = await piSessionFixture(t);
  const [model, anchor, system, user, call, tool, final] = sessionEntries();
  const sibling = { ...final, id: "sibling", parentId: "user", message: { ...final.message, content: [{ type: "text", text: "Wrong branch." }] } };
  const edit = { type: "context_edit", id: "elsewhere", parentId: "sibling", targetId: "user", replacement: null };
  const compact = { type: "compaction", id: "compact", parentId: "final", summary: "Not an answer." };
  const command = { ...f.identity, leafEntryId: "compact", assistantEntryId: "final", prompt };
  for (const [version, anchorLeafId, content] of [[2, null, prompt], [3, "anchor", user.message.content]]) {
    await f.write([model, anchor, system, { ...user, message: { ...user.message, content } }, call, tool, sibling, edit, final, compact], { version });
    assert.deepEqual(await readPiSessionTurn({ ...command, anchorLeafId }), {
      ok: true, turn: { userPrompt: prompt, assistantReply: answer, userTimestamp: nativeTime, assistantTimestamp: nativeTime + 1000 },
    });
    assert.equal((await readPiSessionTurn({ ...command, assistantEntryId: "sibling" })).reason, "assistant_entry_mismatch");
    for (const anchorLeafId of ["sibling", "not-in-file"]) {
      assert.equal((await readPiSessionTurn({ ...command, anchorLeafId })).reason, "turn_branch_mismatch");
    }
  }
});

test("ambiguous follow-ups and edits to either selected entry are terminal", async t => {
  const f = await piSessionFixture(t);
  const rows = sessionEntries();
  const command = { ...f.identity, prompt, leafEntryId: "extra", assistantEntryId: "final" };
  for (const targetId of ["user", "final"]) {
    for (const replacement of [null, { content: "Changed text." }]) {
      await f.write([...rows, { type: "context_edit", id: "extra", parentId: "final", targetId, replacement }]);
      assert.equal((await readPiSessionTurn(command)).reason, "turn_edited");
    }
  }
  await f.write([...rows, { ...rows[3], id: "extra", parentId: "final" }]);
  assert.equal((await readPiSessionTurn(command)).reason, "turn_ambiguous");
  for (const stopReason of ["error", "aborted", "length", "toolUse", "pending", "deferred", "unknown"]) {
    const final = rows.at(-1);
    await f.write([...rows, { ...final, id: "extra", parentId: "final", message: { ...final.message, stopReason } }]);
    const failure = await readPiSessionTurn({ ...command, assistantEntryId: "extra" });
    assert.equal(failure.reason, ["toolUse", "pending", "deferred"].includes(stopReason) ? "turn_incomplete" : "assistant_message_missing");
  }
  await f.write([...rows, { ...rows[5], id: "extra", parentId: "final" }]);
  assert.equal((await readPiSessionTurn(command)).reason, "turn_incomplete");
  const final = rows.at(-1);
  await f.write([...rows.slice(0, -1), { ...final, message: { ...final.message, content: [{ type: "text", text: " " }, { type: "toolCall" }] } }]);
  assert.equal((await readPiSessionTurn({ ...command, leafEntryId: "final" })).reason, "assistant_message_missing");
});

test("header session and canonical workspace, exact user bytes, and acyclic unique entry identities are required", async t => {
  const f = await piSessionFixture(t);
  const command = { ...f.identity, prompt, leafEntryId: "final", assistantEntryId: "final" };
  for (const [header, reason] of [
    [{ id: "another" }, "transcript_session_mismatch"], [{ version: 1 }, "malformed_transcript"],
    [{ type: "message" }, "malformed_transcript"], [{ cwd: f.root }, "transcript_workspace_mismatch"],
    [{ cwd: join(f.root, "gone") }, "transcript_workspace_mismatch"],
  ]) {
    await f.write(sessionEntries(), header);
    assert.equal((await readPiSessionTurn(command)).reason, reason);
  }
  const rows = sessionEntries();
  await f.write(rows);
  assert.equal((await readPiSessionTurn({ ...command, prompt: prompt.trim() })).reason, "turn_prompt_mismatch");
  for (const [extra, reason] of [
    [{ ...rows[0] }, "malformed_transcript"],
    [{ type: "usage", id: "broken", parentId: "missing" }, "turn_chain_invalid"],
    [{ type: "usage", id: "broken", parentId: "broken" }, "turn_chain_invalid"],
    [{ type: "usage", id: "broken", parentId: null }, "turn_branch_mismatch"],
  ]) {
    await f.write([...rows, extra]);
    assert.equal((await readPiSessionTurn({ ...command, leafEntryId: "broken" })).reason, reason);
  }
});

test("Pi reads only stable regular UTF-8 files within the byte limit", async t => {
  const f = await piSessionFixture(t);
  const command = { ...f.identity, prompt, leafEntryId: "final", assistantEntryId: "final" };
  await f.write();
  const handle = await open(f.transcriptPath);
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const stat = prototype.stat;
  let first = true;
  t.mock.method(prototype, "stat", async function (...args) {
    const result = await stat.apply(this, args);
    if (first) { first = false; await appendFile(f.transcriptPath, "\n"); }
    return result;
  });
  assert.equal((await readPiSessionTurn(command)).reason, "transcript_changed");
  await truncate(f.transcriptPath, 32 * 1024 * 1024 + 1);
  assert.equal((await readPiSessionTurn(command)).reason, "transcript_too_large");
  await writeFile(f.transcriptPath, Buffer.from([0xff]));
  assert.equal((await readPiSessionTurn(command)).reason, "malformed_transcript");
  await f.write();
  const real = join(f.root, "other.jsonl");
  await rename(f.transcriptPath, real);
  try { await symlink(real, f.transcriptPath, "file"); }
  catch (error) { if (process.platform === "win32" && error.code === "EPERM") return t.skip("file symlinks unavailable"); throw error; }
  assert.equal((await readPiSessionTurn(command)).reason, "transcript_unavailable");
  await rm(f.transcriptPath);
  const subdir = join(f.root, "storage");
  await mkdir(subdir);
  await rename(real, join(subdir, "session.jsonl"));
  await symlink(subdir, join(f.root, "alias"), process.platform === "win32" ? "junction" : "dir");
  assert.equal((await readPiSessionTurn({ ...command, transcriptPath: join(f.root, "alias", "session.jsonl") })).reason, "transcript_unavailable");
});
