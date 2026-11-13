// Invoked by the server's optional cross-repository contract test.
import assert from "node:assert/strict";
import { mkdtemp, rm, appendFile, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryService } from "../../../dist/memory/service.js";
import { runMemoryCli } from "../../../dist/memory/cli.js";
import { writeRollout } from "../../clients/codex/support/memory-hook-fixtures.mjs";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const incoming = JSON.parse(input);
const searchResponse = incoming.search_response ?? incoming;
const home = await mkdtemp(join(tmpdir(), "helpful-cross-"));
const requests = [];
const env = {
  MEMORAX_CODE_HOME: home, CODEX_THREAD_ID: "synthetic-session",
  MEMORAX_CODE_BACKEND_TOKEN: "synthetic-local-token",
  MEMORAX_CODE_MEMORAX_API_KEY: "synthetic-remote-token",
  MEMORAX_CODE_MEMORAX_USER_ID: "synthetic-user",
  MEMORAX_CODE_MEMORAX_ENDPOINT: incoming.base_url ?? "http://synthetic.invalid",
  MEMORAX_CODE_CODEX_TRACE_ENABLED: "false",
  MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED: "true",
  MEMORAX_CODE_CODING_SESSIONS_ENABLED: "true",
  MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_MAX_TURNS: "8",
  MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_MAX_AGE_MS: "60000",
};
let service;
const fetchImpl = async (url, init) => {
  const path = new URL(url).pathname, body = JSON.parse(init.body);
  if (path === "/v1/memories/search") return incoming.base_url ? fetch(url, init) : Response.json(searchResponse);
  assert.equal(path, "/v1/memories/add");
  assert.equal(init.headers.Authorization, "Token synthetic-remote-token");
  requests.push(body);
  return incoming.base_url ? fetch(url, init) : Response.json({
    success: true, data: { status: "accepted", task_id: "synthetic-add-task" },
  }, { status: 202 });
};
const completed = new Set();
service = createMemoryService({ memoraxCodeHome: home, env, fetchImpl,
  diagnosticLogger(name, fields) {
    if (name === "memory_hook.writeback" && fields.scheduled) completed.add(fields.turnId);
  },
});
try {
  const turns = [];
  let search;
  for (let i = 0; i < 8; i++) {
    turns.push({ turnId: `turn-${i}`, prompt: `Synthetic question ${i}`, reply: `Synthetic answer ${i}` });
    const transcriptPath = await writeRollout(home, "synthetic-session",
      incoming.deferred && i === 0 ? [{ ...turns[0], reply: "" }] : turns);
    const command = { version: 1, client: "codex", sessionId: "synthetic-session",
      turnId: `turn-${i}`, cwd: home, transcriptPath };
    await service.recordTurnStart({ ...command, prompt: turns[i].prompt });
    if (i === 0) {
      search = await runMemoryCli(["search", "--query", "synthetic query"], { cwd: home, env, fetchImpl });
      assert.equal(search.ok, true);
      assert.match(search.search_id, /^[0-9a-f-]{36}$/);
    }
    if (search) {
      const records = (await readFile(transcriptPath, "utf8")).trim().split("\n").map(JSON.parse);
      const afterUser = records.findIndex(record => record.type === "event_msg" && record.payload.type === "user_message") + 1;
      records.splice(afterUser, 0,
        { type: "response_item", payload: { type: "function_call", call_id: "search", name: "exec_command", arguments: JSON.stringify({ cmd: "memorax-cli search synthetic --json" }) } },
        { type: "response_item", payload: { type: "function_call_output", call_id: "search", output: JSON.stringify(search) } },
      );
      await writeFile(transcriptPath, records.map(record => JSON.stringify(record)).join("\n") + "\n");
    }
    const result = await service.writebackTurn({ ...command, lastAssistantMessage: turns[i].reply });
    if (incoming.deferred && i === 0) {
      assert.equal(result.deferred, true);
      await appendFile(transcriptPath, JSON.stringify({
        type: "event_msg", payload: { type: "task_complete", turn_id: "turn-0", last_agent_message: turns[0].reply },
      }) + "\n");
      const deadline = Date.now() + 2000;
      while (!completed.has("turn-0") && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
      assert.ok(completed.has("turn-0"), "deferred native QA must reach the Add buffer");
    }
    if (i < 7) assert.equal(requests.length, 0);
  }
  await service.drain();
  assert.equal(requests.length, 1);
  assert.equal("h" in requests[0], false);
  assert.equal(requests[0].coding_context.turns.length, 8);
  process.stdout.write(JSON.stringify(requests[0]));
} finally { service.close(); await rm(home, { recursive: true, force: true }); }
