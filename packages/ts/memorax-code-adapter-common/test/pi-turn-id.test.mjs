import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { buildPiTurnId, parsePiTurnId } from "../src/clients/pi-turn-id.mjs";

test("Pi turn identity survives a generation reload and binds exact prompt bytes", async (t) => {
  const now = t.mock.method(Date, "now", () => 1_700_000_000_000);
  const prompt = "  Same prompt.  ";
  const first = buildPiTurnId(prompt);
  const second = buildPiTurnId(prompt);
  now.mock.mockImplementation(() => 1_600_000_000_000);
  const reloaded = await import("../src/clients/pi-turn-id.mjs?reload");
  const third = reloaded.buildPiTurnId(prompt);
  const turns = [first, second, third].map(id => parsePiTurnId(id, prompt));
  assert.deepEqual(turns.map(t => t.observedAtMs), [1_700_000_000_000, 1_700_000_000_001, 1_700_000_000_002]);
  assert.equal(new Set(turns.map(t => t.uuid)).size, 3);
  assert.equal(turns[0].promptDigest, createHash("sha256").update(prompt).digest("hex").slice(0, 16));
  assert.equal(parsePiTurnId(first, prompt.trim()), undefined);
  for (const invalid of ["", first + " ", first.replace("v1:", "v2:"), first.replace(/:1\d+:/, ":0:"),
    first.replace(/:1\d+:/, ":9007199254740992:"), first.replace(turns[0].uuid, "not-a-uuid"),
    first.slice(0, -1), first.replace(/:[a-f0-9]{16}$/, ":INVALID")]) {
    assert.equal(parsePiTurnId(invalid), undefined, invalid);
  }
});
