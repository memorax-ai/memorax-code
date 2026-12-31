import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBackendServer } from "../../../dist/server.js";
import { createBackendState } from "../../../dist/app/state.js";
import { readAttributionOutbox } from "../../../dist/attribution/event-queue.js";
import { setAttributionConsent } from "../../../../memorax-code-adapter-common/src/attribution/consent.mjs";
import { recordWorkBuddyActivation } from "../../../../memorax-code-adapter-common/src/attribution/client.mjs";
import { listen } from "../../support/helpers.mjs";

async function backend(t, token) {
  const home = await mkdtemp(join(tmpdir(), "memorax-attribution-http-"));
  const server = createBackendServer(createBackendState("127.0.0.1", { sessionHome: home, authToken: token }));
  const origin = await listen(server);
  t.after(async () => {
    await server.shutdown();
    await rm(home, { recursive: true, force: true });
  });
  function post(route, body, auth = token) {
    return fetch(origin + "/attribution/" + route, {
      method: "POST", headers: { "content-type": "application/json", "x-memorax-code-backend-token": auth },
      body: JSON.stringify(body),
    });
  }
  return { home, post };
}

test("attribution routes require a configured local token and reject arbitrary fields", async (t) => {
  const unauthenticated = await backend(t, "");
  assert.equal((await unauthenticated.post("drain", { version: 1 })).status, 401);
  const { post } = await backend(t, "test-backend-token");
  assert.equal((await post("drain", { version: 1 }, "wrong")).status, 401);
  assert.equal((await post("drain?token=test-backend-token", { version: 1 }, "")).status, 401);
  assert.equal((await post("drain", { version: 1, query: "private" })).status, 400);
  assert.equal((await post("pair", { version: 1, install_id: "untrusted" })).status, 400);
  assert.equal((await post("pair", { version: 1, profile_key: "a".repeat(64) })).status, 400);
  assert.equal((await post("pair", { version: 1, profile_key: "a".repeat(64), expected: "b".repeat(64) })).status, 409);
});

test("drain confirms only newly transferred IDs after durable Backend handoff", async (t) => {
  const env = { ...process.env };
  process.env = { ...env, MEMORAX_CODE_ATTRIBUTION_BASE_URL: "", MEMORAX_CODE_ATTRIBUTION_ENDPOINT: "", MEMORAX_CODE_BACKEND_URL: "https://remote.invalid" };
  t.after(() => { process.env = env; });
  const { home, post } = await backend(t, "test-backend-token");
  const options = { memoraxCodeHome: home };
  await mkdir(join(home, ".codebuddy-plugin"));
  await writeFile(join(home, ".codebuddy-plugin/plugin.json"), JSON.stringify({ version: "2.3.4" }));
  await setAttributionConsent(true, options);
  let value = null;
  const credentialBackend = { async load() { return value; }, async save(next) { value = next; }, async delete() { return false; } };
  const { install } = await recordWorkBuddyActivation({ ...options, pluginRoot: home, workBuddyHome: home, credentialBackend });
  const result = await post("drain", { version: 1 });
  assert.deepEqual(await result.json(), { ok: true, accepted_event_ids: [install.activated.event_id] });
  assert.equal((await readAttributionOutbox(home)).events[0].event_id, install.activated.event_id);
  assert.deepEqual(await (await post("drain", { version: 1 })).json(), { ok: true, accepted_event_ids: [] });
});
