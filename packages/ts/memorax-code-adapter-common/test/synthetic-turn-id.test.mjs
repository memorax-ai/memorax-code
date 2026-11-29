import assert from "node:assert/strict";
import test from "node:test";
import { createSyntheticTurnId, parseSyntheticTurnId, promptTurnDigest } from "../src/hooks/synthetic-turn-id.mjs";

const sessionId = "editor:thread:1";
const digest = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

test("existing synthetic IDs round-trip with colon-delimited sessions and trimmed prompt digests", () => {
  const prompt = " \thello\r\n";
  assert.equal(promptTurnDigest(prompt), digest);
  for (const [kind, position] of [
    ["createdAt", 1], ["createdAt", Number.MAX_SAFE_INTEGER],
    ["boundary", 0], ["boundary", Number.MAX_SAFE_INTEGER],
  ]) {
    const turnId = `${sessionId}:${position}:${digest}`;
    assert.equal(createSyntheticTurnId(kind, sessionId, position, prompt), turnId);
    assert.deepEqual(parseSyntheticTurnId(kind, sessionId, turnId), { position, promptDigest: digest });
    assert.deepEqual(parseSyntheticTurnId(kind, sessionId, turnId, "hello"), { position, promptDigest: digest });
    assert.equal(parseSyntheticTurnId(kind, sessionId, turnId, "Hello"), undefined);
    assert.equal(parseSyntheticTurnId(kind, "editor:thread", turnId), undefined);
  }
});

test("Trae rejects zero timestamps and CodeBuddy accepts only canonical zero byte boundaries", () => {
  assert.throws(() => createSyntheticTurnId("createdAt", sessionId, 0, "hello"), RangeError);
  assert.equal(parseSyntheticTurnId("createdAt", sessionId, `${sessionId}:0:${digest}`), undefined);
  for (const kind of ["createdAt", "boundary"]) {
    for (const position of [-0, -1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1, "01"]) {
      assert.throws(() => createSyntheticTurnId(kind, sessionId, position, "hello"), RangeError);
    }
    for (const segment of ["", "-0", "00", "01", "-1", "+1", "1.0", "9007199254740992"]) {
      assert.equal(parseSyntheticTurnId(kind, sessionId, `${sessionId}:${segment}:${digest}`), undefined, segment);
    }
  }
});

test("synthetic IDs require the complete session and a lowercase SHA-256 digest", () => {
  for (const turnId of [
    undefined, 1, `other:1:${digest}`, `${sessionId}:nested:1:${digest}`,
    `${sessionId}:1:${digest.toUpperCase()}`, `${sessionId}:1:${digest.slice(1)}`, `${sessionId}:1:${digest}:extra`,
  ]) {
    assert.equal(parseSyntheticTurnId("boundary", sessionId, turnId), undefined);
  }
});
