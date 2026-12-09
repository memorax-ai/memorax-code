import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runMemoryCli } from "../../dist/memory/cli.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "memorax-document-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  const requests = [];
  return {
    root, requests,
    options: {
      cwd,
      env: {
        MEMORAX_CODE_HOME: join(root, "state"),
        MEMORAX_CODE_MEMORAX_ENDPOINT: "http://memorax.test",
        MEMORAX_CODE_MEMORAX_API_KEY: "fixture-secret",
        MEMORAX_CODE_MEMORAX_USER_ID: "user-1",
      },
      fetchImpl: async (url, init) => {
        requests.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true, data: {
          task_id: "test-task", status: String(url).endsWith("/add") ? "accepted" : "completed",
          data: [{ id: "chunk-1", content_type: "document", memory: "# Pricing\n\n| Plan | Price |\n| --- | --- |\n| Pro | 20 |",
            metadata: { document_id: "doc-1", input_id: "input-1", chunk_index: 0, heading_path: ["Pricing"] },
            score_details: { rank_method: "system_one", system_one: 0.9 } }],
        } }), { status: 200, headers: { "content-type": "application/json" } });
      },
    },
  };
}

test("document Search CLI forwards source and document scope and returns evidence to the agent", async (t) => {
  const { options, requests } = await fixture(t);
  const result = await runMemoryCli(["search", "--query", "Pro price", "--sources", "document", "--document-ids", "doc-1,doc-2", "--limit", "4"], options);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(requests[0].sources, ["document"]);
  assert.deepEqual(requests[0].document_ids, ["doc-1", "doc-2"]);
  assert.equal(requests[0].mode, "fast");
  assert.equal(requests[0].output_mode, "facts");
  assert.equal(requests[0].top_k, 4);
  assert.equal(requests[0].user_id, "user-1@workspace");
  assert.match(result.answer, /doc-1/);
  assert.match(result.answer, /\n\| Plan \| Price \|/);
  assert.equal(result.items[0].id, "chunk-1");
  assert.equal(result.items[0].score_details.system_one, 0.9);
});

test("document Search CLI rejects incomplete and ambiguous scope flags without sending a broader query", async (t) => {
  const { options, requests } = await fixture(t);
  for (const flags of [
    ["--sources"], ["--sources", ""], ["--sources", "document", "--sources", "dialogue"],
    ["--document-ids", "doc-1"], ["--sources", "document", "--document-ids"],
    ["--sources", "document,dialogue", "--document-ids", "doc-1"],
  ]) {
    const result = await runMemoryCli(["search", "--query", "price", ...flags], options);
    assert.equal(result.ok, false, JSON.stringify(flags));
  }
  assert.equal(requests.length, 0);
});

test("messages-file Add preserves multimodal parts and submits asynchronous auto routing", async (t) => {
  const { root, options, requests } = await fixture(t);
  const path = join(root, "messages.json");
  const messages = [{ role: "user", content: [
    { type: "text", text: "Remember this report." },
    { type: "input_file", filename: "report.pdf", file_data: "JVBERi0xLjQ=" },
    { type: "input_file", file_id: "12345678-1234-4321-8123-123456789abc" },
  ], timestamp: 1793779200000 }];
  await writeFile(path, JSON.stringify(messages));
  const result = await runMemoryCli(["add", "--messages-file", path, "--type", "semantic", "--reason", "User requested document storage"], options);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(requests[0].messages, messages);
  assert.equal(requests[0].content_type, "auto");
  assert.equal(requests[0].mode, "default");
  assert.equal(requests[0].async_mode, true);
  assert.equal(requests[0].metadata.source, "memorax-code");
  assert.equal(requests[0].user_id, "user-1@workspace");
  assert.ok(requests[0].session_id);
  assert.match(JSON.stringify(result.receipt), /test-task/);
});

test("messages-file Add sends nested file parts from earlier releases as flat input_file", async (t) => {
  const { root, options, requests } = await fixture(t);
  const path = join(root, "messages.json");
  const fileId = "12345678-1234-4321-8123-123456789abc";
  await writeFile(path, JSON.stringify([{ role: "user", content: [
    { type: "text", text: "Remember this report." },
    { type: "file", file: { filename: "report.pdf", file_data: "JVBERi0xLjQ=" } },
    { type: "file", file: { file_id: fileId } },
  ] }]));
  const result = await runMemoryCli(["add", "--messages-file", path, "--type", "semantic", "--reason", "User requested document storage"], options);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(requests[0].messages[0].content, [
    { type: "text", text: "Remember this report." },
    { type: "input_file", filename: "report.pdf", file_data: "JVBERi0xLjQ=" },
    { type: "input_file", file_id: fileId },
  ]);
  assert.doesNotMatch(JSON.stringify(requests), /"type":"file"/);
});

test("messages-file malformed input_file parts fail locally without exposing file names or data", async (t) => {
  const { root, options, requests } = await fixture(t);
  const path = join(root, "messages.json");
  const base = ["add", "--messages-file", path, "--type", "semantic", "--reason", "test"];
  for (const part of [
    { type: "input_file", file_data: "JVBERi0xLjQ=" },
    { type: "input_file", filename: "private-report.pdf", file_data: "" },
    { type: "input_file", file_id: "12345678-1234-4321-8123-123456789abc", file_data: "JVBERi0xLjQ=" },
    { type: "input_file", file_id: "file-abc123" },
    { type: "input_file", file: { filename: "private-report.pdf", file_data: "JVBERi0xLjQ=" } },
  ]) {
    await writeFile(path, JSON.stringify([{ role: "user", content: [part] }]));
    const result = await runMemoryCli(base, options);
    assert.equal(result.ok, false, JSON.stringify(part));
    assert.match(result.error, /Invalid message content part/);
    assert.doesNotMatch(JSON.stringify(result), /private-report|JVBERi0xLjQ=|file-abc123/);
  }
  assert.equal(requests.length, 0);
});

test("messages-file input failures remain local and do not expose JSON contents", async (t) => {
  const { root, options, requests } = await fixture(t);
  const path = join(root, "bad.json");
  const base = ["add", "--messages-file", path, "--type", "semantic", "--reason", "test"];
  await writeFile(path, '{"private_payload":');
  const malformed = await runMemoryCli(base, options);
  assert.equal(malformed.ok, false);
  assert.doesNotMatch(JSON.stringify(malformed), /private_payload/);
  for (const payload of [{ messages: [] }, [], [{ role: "user", content: "a".repeat(2001) }]]) {
    await writeFile(path, JSON.stringify(payload));
    assert.equal((await runMemoryCli(base, options)).ok, false);
  }
  await writeFile(path, JSON.stringify([{ role: "user", content: "small" }]));
  assert.equal((await runMemoryCli([...base, "--memory", "ambiguous"], options)).ok, false);
  const file = await open(path, "w");
  await file.truncate(32 * 1024 * 1024 + 1);
  await file.close();
  assert.equal((await runMemoryCli(base, options)).ok, false);
  assert.equal(requests.length, 0);
});

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
);
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
  0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);
const WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x12, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c,
  0x06, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00,
  0x00, 0x00,
]);
const GIF_BYTES = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);

test("direct --file Add encodes documents as input_file and images as input_image with auto/default routing", async (t) => {
  const { options, requests } = await fixture(t);
  const docsDir = join(options.cwd, "nested");
  await mkdir(docsDir);
  const pdfBytes = Buffer.from("%PDF-1.4\nsample\n", "utf8");
  const mdBytes = Buffer.from("# Spec\n\nDetails.\n", "utf8");
  await writeFile(join(docsDir, "report.pdf"), pdfBytes);
  await writeFile(join(docsDir, "notes.md"), mdBytes);
  await writeFile(join(docsDir, "diagram.png"), PNG_BYTES);
  await writeFile(join(docsDir, "photo.jpg"), JPEG_BYTES);
  await writeFile(join(docsDir, "banner.webp"), WEBP_BYTES);
  await writeFile(join(docsDir, "demo.gif"), GIF_BYTES);
  await writeFile(join(docsDir, "misnamed.jpg"), PNG_BYTES);
  await writeFile(join(docsDir, "gif-header.txt"), GIF_BYTES);

  const result = await runMemoryCli([
    "add",
    "--file", "nested/report.pdf",
    "--file", join(docsDir, "notes.md"),
    "--file", "nested/diagram.png",
    "--file", "nested/photo.jpg",
    "--file", "nested/banner.webp",
    "--file", "nested/demo.gif",
    "--file", "nested/misnamed.jpg",
    "--file", "nested/gif-header.txt",
    "--memory", "Q4 review packet",
    "--type", "semantic",
    "--reason", "Save user-supplied attachments",
  ], options);

  assert.equal(result.ok, true, result.error);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].content_type, "auto");
  assert.equal(requests[0].mode, "default");
  assert.equal(requests[0].async_mode, true);
  assert.equal(requests[0].user_id, "user-1@workspace");
  assert.equal(requests[0].messages.length, 1);
  assert.equal(requests[0].messages[0].role, "user");
  assert.deepEqual(requests[0].messages[0].content, [
    { type: "text", text: "Q4 review packet" },
    { type: "input_file", filename: "report.pdf", file_data: pdfBytes.toString("base64") },
    { type: "input_file", filename: "notes.md", file_data: mdBytes.toString("base64") },
    { type: "input_image", image_url: `data:image/png;base64,${PNG_BYTES.toString("base64")}` },
    { type: "input_image", image_url: `data:image/jpeg;base64,${JPEG_BYTES.toString("base64")}` },
    { type: "input_image", image_url: `data:image/webp;base64,${WEBP_BYTES.toString("base64")}` },
    { type: "input_image", image_url: `data:image/gif;base64,${GIF_BYTES.toString("base64")}` },
    { type: "input_image", image_url: `data:image/png;base64,${PNG_BYTES.toString("base64")}` },
    { type: "input_file", filename: "gif-header.txt", file_data: GIF_BYTES.toString("base64") },
  ]);
  assert.doesNotMatch(JSON.stringify(requests[0]), /nested\/report\.pdf/);

  // Bare --file without --memory also succeeds and yields a deterministic idempotency key.
  const bare1 = await runMemoryCli(["add", "--file", "nested/report.pdf", "--type", "semantic", "--reason", "Save bare attachment"], options);
  const bare2 = await runMemoryCli(["add", "--file", "nested/report.pdf", "--type", "semantic", "--reason", "Save bare attachment"], options);
  assert.equal(bare1.ok, true, bare1.error);
  assert.equal(bare2.ok, true, bare2.error);
  assert.deepEqual(requests[1].messages[0].content, [
    { type: "input_file", filename: "report.pdf", file_data: pdfBytes.toString("base64") },
  ]);
  assert.equal(requests[1].metadata.idempotency_key, requests[2].metadata.idempotency_key);
});

test("direct --file Add rejects invalid files, oversized payloads, incompatible modes, and conflicting flags locally", async (t) => {
  const { root, options, requests } = await fixture(t);
  const validPdf = join(root, "valid.pdf");
  const emptyPdf = join(root, "empty.pdf");
  const fakePng = join(root, "secret-fake.png");
  const truncatedPng = join(root, "cut.png");
  const truncatedJpeg = join(root, "cut.jpg");
  const truncatedWebp = join(root, "cut.webp");
  const truncatedGif = join(root, "cut.gif");
  const edgeOversizedTxt = join(root, "edge.txt");
  const bigPdf = join(root, "oversized.pdf");
  const msgJson = join(root, "messages.json");
  await writeFile(validPdf, Buffer.from("%PDF-1.4\nok\n"));
  await writeFile(emptyPdf, Buffer.alloc(0));
  await writeFile(fakePng, Buffer.from("not actually a png"));
  await writeFile(truncatedPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await writeFile(truncatedJpeg, Buffer.from([0xff, 0xd8, 0xff]));
  await writeFile(truncatedWebp, Buffer.from([0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]));
  await writeFile(truncatedGif, Buffer.from("GIF89a", "latin1"));
  await writeFile(edgeOversizedTxt, Buffer.alloc(25_165_568, 0x78));
  await writeFile(msgJson, JSON.stringify([{ role: "user", content: "hi" }]));
  const bigHandle = await open(bigPdf, "w");
  await bigHandle.truncate(24 * 1024 * 1024 + 1);
  await bigHandle.close();

  const cases = [
    ["add", "--file", "--type", "semantic", "--reason", "test"],
    ["add", "--file", emptyPdf, "--type", "semantic", "--reason", "test"],
    ["add", "--file", root, "--type", "semantic", "--reason", "test"],
    ["add", "--file", join(root, "missing.pdf"), "--type", "semantic", "--reason", "test"],
    ["add", "--file", fakePng, "--type", "semantic", "--reason", "test"],
    ["add", "--file", truncatedPng, "--type", "semantic", "--reason", "test"],
    ["add", "--file", truncatedJpeg, "--type", "semantic", "--reason", "test"],
    ["add", "--file", truncatedWebp, "--type", "semantic", "--reason", "test"],
    ["add", "--file", truncatedGif, "--type", "semantic", "--reason", "test"],
    ["add", "--file", edgeOversizedTxt, "--type", "semantic", "--reason", "test"],
    ["add", "--file", bigPdf, "--type", "semantic", "--reason", "test"],
    ["add", "--file", validPdf, "--messages-file", msgJson, "--type", "semantic", "--reason", "test"],
    ["add", "--file", validPdf, "--content-type", "code", "--type", "semantic", "--reason", "test"],
    ["add", "--file", validPdf, "--mode", "raw", "--type", "semantic", "--reason", "test"],
    ["add", "--file", validPdf, "--memory", "a".repeat(2001), "--type", "semantic", "--reason", "test"],
    ["add", ...Array.from({ length: 11 }, () => ["--file", validPdf]).flat(), "--type", "semantic", "--reason", "test"],
  ];

  for (const args of cases) {
    const result = await runMemoryCli(args, options);
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.doesNotMatch(JSON.stringify(result), /secret-fake|not actually a png/);
  }
  assert.equal(requests.length, 0);

  // Flag-like literal text inside --memory or --query must not be misparsed as flags.
  for (const literal of ["--file", "--messages-file", "--type"]) {
    const textWithFlag = await runMemoryCli(["add", "--memory", literal, "--type", "semantic", "--reason", "test"], options);
    assert.equal(textWithFlag.ok, true, `${literal}: ${textWithFlag.error}`);
    assert.equal(requests.at(-1).messages[0].content, literal);
  }
  const searchWithFlag = await runMemoryCli(["search", "--query", "--sources", "--sources", "document"], options);
  assert.equal(searchWithFlag.ok, true, searchWithFlag.error);
  assert.equal(requests.at(-1).query, "--sources");
  assert.deepEqual(requests.at(-1).sources, ["document"]);
});
