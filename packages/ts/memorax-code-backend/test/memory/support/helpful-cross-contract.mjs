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
const builder = await mkdtemp(join(home, "builder-"));
const transcriptPath = join(home, "synthetic-session.jsonl");
const requests = [];
const env = {
  MEMORAX_CODE_HOME: home, CODEX_THREAD_ID: "synthetic-session",
  MEMORAX_CODE_BACKEND_TOKEN: "synthetic-local-token",
  MEMORAX_CODE_MEMORAX_API_KEY: "synthetic-remote-token",
  MEMORAX_CODE_MEMORAX_USER_ID: "synthetic-user",
  MEMORAX_CODE_MEMORAX_ENDPOINT: incoming.base_url ?? "http://synthetic.invalid",
  MEMORAX_CODE_MEMORAX_ADD_CONTENT_TYPE: "code",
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
  if (incoming.base_url) {
    const response = await fetch(url, init);
    if (!response.ok) process.stderr.write(`Synthetic Add failed: ${response.status} ${await response.clone().text()}\n`);
    return response;
  }
  return Response.json({
    success: true, data: { status: "accepted", task_id: "synthetic-add-task" },
  }, { status: 202 });
};
const searchTurn = incoming.search_turn ?? 1;
const totalTurns = searchTurn >= 7 ? 16 : 8;
const completed = new Set();
service = createMemoryService({ memoraxCodeHome: home, env, fetchImpl,
  diagnosticLogger(name, fields) {
    if (name === "memory_hook.writeback" && fields.scheduled) completed.add(fields.turnId);
  },
});
try {
  const turns = [];
  let search;
  for (let i = 0; i < totalTurns; i++) {
    turns.push({ turnId: `turn-${i}`, prompt: `Synthetic question ${i}`, reply: `Synthetic answer ${i}` });
    const draft = await writeRollout(builder, "synthetic-session", turns);
    const records = (await readFile(draft, "utf8")).trim().split("\n").map(JSON.parse);
    const current = records.slice(1 + i * 4);
    // Native logs append; rewriting historical bytes races deferred archive reads.
    if (i === 0) await writeFile(transcriptPath, JSON.stringify(records[0]) + "\n");
    await appendFile(transcriptPath, current.slice(0, -1).map(JSON.stringify).join("\n") + "\n");
    const command = { version: 1, client: "codex", sessionId: "synthetic-session",
      turnId: `turn-${i}`, cwd: home, transcriptPath };
    await service.recordTurnStart({ ...command, prompt: turns[i].prompt });
    if (i === searchTurn - 1) {
      search = await runMemoryCli(["search", "--query", "synthetic query"], { cwd: home, env, fetchImpl });
      assert.equal(search.ok, true);
      assert.match(search.search_id, /^[0-9a-f-]{36}$/);
    }
    if (i === searchTurn - 1) {
      const tools = [
        { type: "response_item", payload: { type: "function_call", call_id: "search", name: "exec_command", arguments: JSON.stringify({ cmd: "memorax-cli search synthetic --json" }) } },
        { type: "response_item", payload: { type: "function_call_output", call_id: "search", output: JSON.stringify(search) } },
      ];
      await appendFile(transcriptPath, tools.map(JSON.stringify).join("\n") + "\n");
    }
    if (!incoming.deferred || i !== 0) await appendFile(transcriptPath, JSON.stringify(current.at(-1)) + "\n");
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
  assert.equal(requests.length, totalTurns / 8);
  assert.equal("h" in requests[0], false);
  assert.equal(requests[0].coding_context.turns.length, 8, JSON.stringify(requests.map(r => r.coding_context?.turns.map(t => t.turn_index))));
  process.stdout.write(JSON.stringify(totalTurns === 8 ? requests[0] : { requests, search }));
} finally { service.close(); await rm(home, { recursive: true, force: true }); }
