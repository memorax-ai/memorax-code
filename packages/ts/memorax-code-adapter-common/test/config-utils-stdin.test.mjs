import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { injectClientHookInput, readStdinJson } from "../src/config-utils.mjs";

for (const split of [1, 2]) {
  test(`Hook stdin preserves a three-byte character split after byte ${split}`, async (t) => {
    const record = { prompt: "中文" };
    const bytes = Buffer.from(JSON.stringify(record));
    const cut = bytes.indexOf("中") + split;
    const stream = Readable.from([bytes.subarray(0, cut), bytes.subarray(cut)]);
    t.mock.getter(process, "stdin", () => stream);
    assert.deepEqual(await readStdinJson(), record);
    assert.equal(stream.readableEncoding, null);
  });
}

test("Hook stdin accepts a leading UTF-8 BOM and predecoded string chunks", async (t) => {
  t.mock.getter(process, "stdin", () => Readable.from(["\ufeff{", '"prompt":"中文"}']));
  assert.deepEqual(await readStdinJson(), { prompt: "中文" });
});

for (const [name, chunks] of [
  ["null", ["null"]],
  ["an array", ["[1,2]"]],
  ["a number", ["123"]],
  ["malformed JSON", ["{"]],
  ["an empty stream", []],
]) {
  test(`Hook stdin returns an empty record for ${name}`, async (t) => {
    t.mock.getter(process, "stdin", () => Readable.from(chunks));
    assert.deepEqual(await readStdinJson(), {});
  });
}

test("injected Hook input bypasses stdin", async (t) => {
  const input = { prompt: "injected" };
  t.mock.getter(process, "stdin", () => assert.fail("unexpected stdin read"));
  injectClientHookInput(input);
  t.after(() => { delete globalThis[Symbol.for("memorax-code.client-hook.input.v1")]; });
  assert.equal(await readStdinJson(), input);
});
