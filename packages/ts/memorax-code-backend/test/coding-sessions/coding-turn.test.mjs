import assert from "node:assert/strict";
import { homedir } from "node:os";
import test from "node:test";
import {
  BINARY_CONTENT_OMITTED,
  CODING_TURN_MAX_BYTES,
  codingToolOutputFromBlocks,
  prepareCodingSessionTurn,
  pythonCanonicalJsonBytes,
} from "../../dist/coding-sessions/coding-turn.js";
import { codingSessionAttachment } from "../../dist/coding-sessions/attachment.js";

const scope = {
  baseUserId: "base-user",
  effectiveUserId: "base-user:repo:example/project",
  repositorySlug: "example/project",
  workspaceRoot: "/workspace/project",
  scopeKind: "git-repository",
};

function baseTurn(overrides = {}) {
  return {
    client: "codex",
    sessionId: "session-1",
    turnId: "turn-1",
    turnIndex: 1,
    outcome: "completed",
    closedAt: "2026-12-03T06:00:00Z",
    repositorySlug: scope.repositorySlug,
    items: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Fix the test" }] },
      { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Fixed" }] },
    ],
    ...overrides,
  };
}

test("prepareCodingSessionTurn preserves MR 516 native order with multiple users, finals, and trailing tools", () => {
  const prepared = prepareCodingSessionTurn(baseTurn({
    items: [
      { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Checking..." }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "First prompt" }] },
      { type: "custom_tool_call", call_id: "exec-1", name: "exec", input: "pytest -q" },
      { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Initial reply" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "Follow-up detail" }] },
      { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Updated reply" }] },
      { type: "custom_tool_call_output", call_id: "exec-1", output: "2 passed" },
    ],
  }));

  assert.ok(prepared);
  assert.equal(prepared.closed_at, "2026-12-03T06:00:00.000Z");
  assert.deepEqual(
    prepared.items.map((item) => (item.type === "message" ? `${item.role}:${item.phase ?? "user"}` : item.type)),
    [
      "assistant:commentary",
      "user:user",
      "custom_tool_call",
      "assistant:final_answer",
      "user:user",
      "assistant:final_answer",
      "custom_tool_call_output",
    ],
  );
  const attachment = codingSessionAttachment([prepared], scope);
  assert.equal(attachment.turns[0].item_count, 7);
  assert.equal(attachment.batch_id.length, 64);
});

test("codingToolOutputFromBlocks flattens Codex text/image output arrays and omits images", () => {
  const flattened = codingToolOutputFromBlocks([
    { type: "input_text", text: "Exit code: 0\nPASS" },
    { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=", detail: "high" },
    { type: "input_text", text: "Done" },
  ]);
  assert.equal(flattened, `Exit code: 0\nPASS\n${BINARY_CONTENT_OMITTED}\nDone`);
});

test("prepareCodingSessionTurn redacts input_file.file_data, input_image.image_url, inline Data URIs, credentials, and HOME paths", () => {
  const home = homedir();
  const pdfPayload = JSON.stringify({
    type: "input_file",
    filename: "spec.pdf",
    file_data: "JVBERi0xLjQK...",
  });
  const imagePayload = JSON.stringify({
    type: "input_image",
    image_url: "data:image/png;base64,AAAA==",
  });
  const prepared = prepareCodingSessionTurn(baseTurn({
    items: [
      {
        type: "message",
        role: "user",
        content: [{
          type: "input_text",
          text: `Inspect ${home}/secret/file.ts and screenshot data:image/png;base64,iVBORw0KGgoAAA== plus data:application/pdf;base64,JVBERi0= inline`,
        }],
      },
      { type: "function_call", call_id: "c1", name: "upload", arguments: pdfPayload },
      { type: "function_call_output", call_id: "c1", output: imagePayload },
      {
        type: "function_call",
        call_id: "c2",
        name: "http",
        arguments: JSON.stringify({ authorization: "Bearer sk-1234567890abcdefghij", api_key: "sk-1234567890abcdefghij" }),
      },
      { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Done" }] },
    ],
  }));

  assert.ok(prepared);
  const serialized = JSON.stringify(prepared);
  assert.doesNotMatch(serialized, /JVBERi0/);
  assert.doesNotMatch(serialized, /iVBORw0KGgo/);
  assert.doesNotMatch(serialized, /AAAA==/);
  assert.doesNotMatch(serialized, /sk-1234567890abcdefghij/);
  assert.ok(!serialized.includes(home));
  assert.match(serialized, /\[BINARY_CONTENT_OMITTED\]/);
  assert.match(serialized, /\[REDACTED:LOCAL_PATH\]/);
});

test("prepareCodingSessionTurn normalizes lone surrogates and keeps emoji boundaries intact at identifier and text limits", () => {
  const loneHigh = "\uD83D";
  const loneLow = "\uDE00";
  const emojiAt255 = `${"a".repeat(254)}😀rest`;
  const prepared = prepareCodingSessionTurn(baseTurn({
    turnId: emojiAt255,
    items: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: `before ${loneHigh} middle ${loneLow} after` }],
      },
      {
        type: "web_search_call",
        action: { [`key_${loneHigh}`]: `val_${loneLow}`, query: "test" },
      },
      {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "ok" }],
      },
    ],
  }));

  assert.ok(prepared);
  assert.equal(prepared.turn_id, "a".repeat(254));
  // Verify no lone surrogate survives anywhere in serialized JSON.
  const serialized = JSON.stringify(prepared);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(serialized), false);
  assert.equal(/\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(serialized), false);
});

test("pythonCanonicalJsonBytes accounts for Python 2-digit float exponent padding", () => {
  const payload = { values: [1e-7, 1e-8, 1e-9, 1e+21, 0.5, 42] };
  const jsBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  const pyBytes = pythonCanonicalJsonBytes(payload);
  // 1e-7 -> 1e-07 (+1), 1e-8 -> 1e-08 (+1), 1e-9 -> 1e-09 (+1) = +3 bytes.
  assert.equal(pyBytes, jsBytes + 3);
});

test("prepareCodingSessionTurn keeps tool pairs atomic and stays within Python 2 MiB budget", () => {
  const large = "x".repeat(120_000);
  const items = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Run many commands" }] },
  ];
  for (let i = 0; i < 20; i += 1) {
    items.push({ type: "custom_tool_call", call_id: `call-${i}`, name: "exec", input: `cmd-${i}` });
    items.push({ type: "custom_tool_call_output", call_id: `call-${i}`, output: `${large}-${i}` });
  }
  items.push({ type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "All done" }] });

  const prepared = prepareCodingSessionTurn(baseTurn({ items }));
  assert.ok(prepared);
  const attachment = codingSessionAttachment([prepared], scope);
  assert.ok(pythonCanonicalJsonBytes(attachment) <= CODING_TURN_MAX_BYTES);
  assert.ok(prepared.truncation);
  assert.equal(prepared.truncation.original_item_count, items.length);
  // Verify every kept custom_tool_call has its matching custom_tool_call_output (atomic pair).
  const calls = new Set(prepared.items.filter((i) => i.type === "custom_tool_call").map((i) => i.call_id));
  const outputs = new Set(prepared.items.filter((i) => i.type === "custom_tool_call_output").map((i) => i.call_id));
  assert.deepEqual([...calls].sort(), [...outputs].sort());
});

test("tool outputs retain only search_id UUIDs through nested and truncated wrappers", () => {
  const id = "422e3c56-1f18-428d-96c6-e25118c1e195";
  const other = "522e3c56-1f18-428d-96c6-e25118c1e195";
  const result = { ok: true, action: "memory.search", search_id: id, session_id: other, password: other };
  for (const output of [
    JSON.stringify(result),
    JSON.stringify([{ type: "text", text: JSON.stringify({ output: JSON.stringify(result) }) }]),
    `Chunk ID: example\nOutput:\nsearch_id: ${id}\nemail: private@example.com\nsession_id: ${other}`,
    JSON.stringify({ output: `Warning: truncated output\n${JSON.stringify(result).slice(0, -1)}` }),
  ]) {
    const turn = prepareCodingSessionTurn({
      client: "codex", sessionId: "s", turnId: "t", turnIndex: 1,
      outcome: "completed", closedAt: "2026-11-05T08:00:00Z",
      items: [
        { type: "message", role: "user", content: [{ type: "input_text", text: `search_id: ${id}` }] },
        { type: "function_call", call_id: "call", name: "exec_command", arguments: JSON.stringify({ cmd: `echo search_id: ${id}` }) },
        { type: "function_call_output", call_id: "call", output },
        { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Done." }] },
      ],
    });
    assert.ok(turn.items[2].output.includes(id));
    assert.ok(!turn.items[2].output.includes(other));
    assert.ok(!turn.items[2].output.includes("private@example.com"));
    assert.ok(!JSON.stringify(turn.items[0]).includes(id));
    assert.ok(!turn.items[1].arguments.includes(id));
  }
});

test("tool output preserves only complete search_id labels and UUID values", () => {
  const id = "422e3c56-1f18-428d-96c6-e25118c1e195";
  for (const client of ["codex", "claude-code"]) {
    for (const [key, value, keep] of [
      ["search_id", id, true],
      ["x-search_id", id, false],
      ["search_id", `${id}_suffix`, false],
    ]) {
      const line = `${key}: ${value}`;
      for (const output of [line, `log: ${JSON.stringify({ [key]: value })}`, JSON.stringify({ output: line })]) {
        const turn = baseTurn({ client });
        turn.items.splice(1, 0,
          { type: "function_call", call_id: "call", name: client === "codex" ? "exec_command" : "Bash", arguments: "{}" },
          { type: "function_call_output", call_id: "call", output },
        );
        const prepared = prepareCodingSessionTurn(turn);
        assert.equal(prepared.items[2].output, keep ? output : output.replace(id, "[REDACTED:OPAQUE_ID]"), client);
      }
    }
  }
});

test("Codex escaped receipts preserve only the search ID in completed executor output", () => {
  const id = "422e3c56-1f18-428d-96c6-e25118c1e195";
  const other = "522e3c56-1f18-428d-96c6-e25118c1e195";
  const receipt = `search_id: ${id}\n<memories>\nitem: ${other}\n</memories>`;
  const notice = "Warning: truncated output (original token count: 1309)\nTotal output lines: 10\n\n";
  for (const [frame, keep] of [
    [{ exit_code: 0, output: notice + receipt }, true],
    [{ exit_code: 0, output: `ordinary log\r\n${receipt}\nend` }, true],
    [{ exit_code: 1, output: notice + receipt }, false],
    [{ exit_code: 0, session_id: 17, output: notice + receipt }, false],
    [{ exit_code: 0, output: `log\nsearch_id: ${id}\nno receipt` }, false],
  ]) {
    const output = `Script completed\nWall time 0.5 seconds\nOutput:\n\n${JSON.stringify(frame)}`;
    const turn = baseTurn();
    turn.items.splice(1, 0,
      { type: "custom_tool_call", call_id: "exec-1", name: "exec", input: output },
      { type: "custom_tool_call_output", call_id: "exec-1", output },
    );
    const { items } = prepareCodingSessionTurn(turn);
    assert.equal(items[2].output.includes(id), keep);
    assert.ok(!items[2].output.includes(other));
    assert.ok(!items[1].input.includes(id));
  }
});

function preparedScriptOutput(...lines) {
  const output = ["Script completed", "Output:", ...lines].join("\n");
  const input = [
    'const r = await tools.exec_command({ cmd: "memorax-cli search --query example" });',
    "text(r.output);",
    "text(JSON.stringify(r));",
  ].join("\n");
  const turn = baseTurn();
  turn.items.splice(1, 0,
    { type: "custom_tool_call", call_id: "exec-1", name: "exec", input },
    { type: "custom_tool_call_output", call_id: "exec-1", output },
  );
  const { items } = prepareCodingSessionTurn(turn);
  return items[2].output;
}

test("Codex keeps matching failed and running receipts for veto in either print order", () => {
  const id = "422e3c56-1f18-428d-96c6-e25118c1e195";
  const other = "522e3c56-1f18-428d-96c6-e25118c1e195";
  const output = `Warning: truncated output (original token count: 1309)\n\nsearch_id: ${id}\n<memories>\nx\n</memories>`;
  for (const status of [
    { exit_code: 1 }, { exit_code: null, session_id: 17 }, { exit_code: 0, ok: false }, { exit_code: 0, is_error: true },
  ]) {
    const frame = { chunk_id: "713ee9", ...status, wall_time_seconds: 0.1, original_token_count: 1309, output };
    const json = JSON.stringify(frame);
    for (const lines of [[output, json], [json, output]]) {
      assert.equal(preparedScriptOutput(...lines).split(id).length - 1, 2);
    }
    assert.ok(!preparedScriptOutput(output.replace(id, other), json).includes(id));
    const mixed = JSON.stringify([frame, { exit_code: 0, output }]);
    assert.equal(preparedScriptOutput(mixed).split(id).length - 1, 2);
  }
});

test("Codex preserves prefixed receipts in frame and allSettled arrays only at known output paths", () => {
  const id = "422e3c56-1f18-428d-96c6-e25118c1e195";
  const other = "522e3c56-1f18-428d-96c6-e25118c1e195";
  const output = `log\r\nsearch_id: ${id}\r\n<memories>\r\n${other}\r\n</memories>`;
  const frame = { chunk_id: "713ee9", exit_code: 0, wall_time_seconds: 0.1, output, session_tag: other };
  for (const frames of [[frame], [{ status: "fulfilled", value: frame }]]) {
    for (const indent of [0, 2]) {
      const redacted = preparedScriptOutput(JSON.stringify(frames, null, indent));
      const [entry] = JSON.parse(redacted.slice("Script completed\nOutput:\n".length));
      assert.ok((entry.value ?? entry).output.includes(id));
      assert.ok(!redacted.includes(other));
    }
  }
  const mixed = [frame, { status: "rejected", reason: frame }, { status: "fulfilled", value: { ...frame, password: output } }];
  const redacted = preparedScriptOutput(JSON.stringify(mixed));
  const entries = JSON.parse(redacted.slice("Script completed\nOutput:\n".length));
  assert.equal(entries[2].value.password, "[REDACTED:CREDENTIAL]");
  assert.equal(redacted.split(id).length - 1, 2);
  assert.ok(!entries[1].reason.output.includes(id));
  for (const unrelated of [[{ status: "rejected", reason: frame }], [{ nested: frame }], { value: frame }]) {
    assert.ok(!preparedScriptOutput(JSON.stringify(unrelated)).includes(id));
  }
});

test("search_id exceptions cannot override credential spans", () => {
  const id = "422e3c56-1f18-428d-96c6-e25118c1e195";
  for (const output of [
    `Authorization: Bearer search_id: ${id}`,
    JSON.stringify({ password: `search_id: ${id}` }),
    JSON.stringify({ authorization: `search_id: ${id}` }),
    `Cookie: search_id: ${id}`,
  ]) {
    const turn = prepareCodingSessionTurn({
      client: "codex", sessionId: "s", turnId: "t", turnIndex: 1,
      outcome: "completed", closedAt: "2026-11-05T08:00:00Z",
      items: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "Inspect." }] },
        { type: "function_call_output", call_id: "call", output },
        { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Done." }] },
      ],
    });
    assert.ok(turn);
    assert.ok(!JSON.stringify(turn).includes(id));
  }
});
