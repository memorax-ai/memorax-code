import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { downloadNativeClient } from "./native-client-download.mjs";

const bytes = Buffer.from("Synthetic native-client archive");
const metadata = () => ({ name: "@openai/codex", version: "0.170.0", dist: {
  tarball: "https://registry.npmjs.org/@openai/codex/-/codex-0.170.0.tgz",
  integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
  shasum: createHash("sha1").update(bytes).digest("hex"),
} });
const response = (document, content = bytes) => async (url, options) => {
  assert.equal(options.redirect, "error"); assert.equal(options.credentials, "omit");
  return url.endsWith(".tgz") ? { ok: true, body: [content] } : { ok: true, json: async () => document };
};

test("native installation freezes the actual official archive against the resolved version, SHA-512 and SHA-1", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-client-source-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const item = metadata(), path = join(root, "client.tgz");
  assert.equal(await downloadNativeClient("codex", item.version, path, { ...item.dist, fetchImpl: response(item) }), path);
  assert.deepEqual(await readFile(path), bytes);
});

for (const [name, change, options, content, code] of [
  ["resolved integrity", () => {}, { integrity: `sha512-${"A".repeat(86)}==` }, bytes, "NATIVE_CLIENT_PROVENANCE_MISMATCH"],
  ["metadata version", (item) => { item.version = "0.171.0"; }, {}, bytes, "NATIVE_CLIENT_PROVENANCE_MISMATCH"],
  ["foreign host", (item) => { item.dist.tarball = "https://example.invalid/codex-0.170.0.tgz"; }, {}, bytes, "NATIVE_CLIENT_SOURCE_INVALID"],
  ["credential URL", (item) => { item.dist.tarball = "https://synthetic@registry.npmjs.org/codex-0.170.0.tgz"; }, {}, bytes, "NATIVE_CLIENT_SOURCE_INVALID"],
  ["changed archive", () => {}, {}, Buffer.from("Different archive"), "NATIVE_CLIENT_INTEGRITY_MISMATCH"],
]) test(`native download rejects ${name} before installation`, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-client-source-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const item = metadata(); change(item);
  const path = join(root, "client.tgz");
  await assert.rejects(downloadNativeClient("codex", "0.170.0", path, { ...options, fetchImpl: response(item, content) }), new RegExp(code));
  await assert.rejects(readFile(path), { code: "ENOENT" });
});
