import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAntigravityTurnId,
  extractAntigravityUserPrompt,
  parseAntigravityTurnId,
} from "../src/clients/antigravity-turn-id.mjs";

test("Antigravity turn IDs round-trip and reject noncanonical steps or mismatched prompts", () => {
  const prompt = "  Keep whitespace\nand tags  ";
  const turnId = buildAntigravityTurnId(0, prompt);
  assert.deepEqual(parseAntigravityTurnId(turnId, prompt)?.stepIndex, 0);
  assert.equal(parseAntigravityTurnId(turnId, "Different"), undefined);
  assert.equal(parseAntigravityTurnId(`00:${turnId.split(":")[1]}`), undefined);
  assert.throws(() => buildAntigravityTurnId(-1, prompt), RangeError);
  assert.throws(() => buildAntigravityTurnId(-0, prompt), RangeError);
});

test("extractAntigravityUserPrompt anchors trailing metadata at the outer </USER_REQUEST> boundary", () => {
  const literalPrompt = [
    "Review these snippets:",
    "<USER_REQUEST>inner open and close</USER_REQUEST>",
    "<ADDITIONAL_METADATA>user literal metadata</ADDITIONAL_METADATA>",
  ].join("\n");

  const wrappedWithNestedMeta = [
    "<CONTEXT_SUMMARY>Prior context.</CONTEXT_SUMMARY>",
    "<USER_REQUEST>",
    literalPrompt,
    "</USER_REQUEST>",
    "<ADDITIONAL_METADATA>",
    "Nested literal <ADDITIONAL_METADATA> inside trailing metadata.",
    "</ADDITIONAL_METADATA>",
  ].join("\n");
  assert.equal(extractAntigravityUserPrompt(wrappedWithNestedMeta), literalPrompt);

  const wrappedWithCrlf = `<USER_REQUEST>\r\n${literalPrompt}\r\n</USER_REQUEST>\r\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>\r\n`;
  assert.equal(extractAntigravityUserPrompt(wrappedWithCrlf), literalPrompt);

  const trailingNewline = "<USER_REQUEST>\nline1\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>";
  assert.equal(extractAntigravityUserPrompt(trailingNewline), "line1\n");

  const unwrappedCli = "Plain CLI prompt without wrapper";
  assert.equal(extractAntigravityUserPrompt(unwrappedCli), unwrappedCli);
  assert.equal(
    extractAntigravityUserPrompt(`${unwrappedCli}\n<ADDITIONAL_METADATA>time=now</ADDITIONAL_METADATA>`),
    unwrappedCli,
  );
});

test("extractAntigravityUserPrompt fails closed on malformed USER_REQUEST envelopes", () => {
  for (const malformed of [
    undefined,
    42,
    "<USER_REQUEST>unclosed prompt",
    "<USER_REQUEST>unclosed\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>",
    "<USER_REQUEST>body</USER_REQUEST> trailing garbage",
    "<USER_REQUEST>body</USER_REQUEST> garbage <ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>",
    "unmatched closing</USER_REQUEST>",
  ]) {
    assert.equal(extractAntigravityUserPrompt(malformed), undefined, String(malformed));
  }
});
