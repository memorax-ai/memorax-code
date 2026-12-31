import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createBackendServer } from "../../dist/server.js";
import { createBackendState } from "../../dist/app/state.js";
import { postAttributionJson } from "../../dist/provider/attribution/client.js";
import { attributionEndpoint } from "../../dist/config/attribution-env.js";
import { listen } from "../support/helpers.mjs";
import { scenario } from "./review-support.mjs";

test("P2-02 attribution HTTP rejects malformed inputs without echoing secrets or local paths", async (t) => {
  const f = await scenario(t);
  const marker = "synthetic-private-header";
  const token = "test-local-secret";
  const messages = [];
  t.mock.method(console, "error", (...args) => { messages.push(args.join(" ")); });
  process.env.MEMORAX_CODE_BACKEND_DEBUG_REQUESTS = "1";
  await writeFile(join(f.home, "adapters"), "blocked");
  const server = createBackendServer(createBackendState("127.0.0.1", { sessionHome: f.home, authToken: token }));
  try {
    const origin = await listen(server);
    const headers = { "x-memorax-code-backend-token": token };
    const request = (body, extra) => fetch(origin + "/attribution/drain", { method: "POST", headers: { ...headers, ...extra }, body });
    for (const [body, extra, status] of [
      ["{}", { "content-encoding": marker }, 415], ["{", {}, 400], ['{"version":2}', {}, 400],
      [JSON.stringify({ version: 1, query: marker }), {}, 400], [" ".repeat(4097), {}, 413],
    ]) {
      const response = await request(body, extra);
      assert.equal(response.status, status);
      messages.push(await response.text());
    }
    const response = await request('{"version":1}');
    messages.push(await response.text());
    assert.ok(response.status >= 500);
    const cli = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));
    const failure = spawnSync(process.execPath, [cli, "attribution", "status", "--home", join(f.home, "adapters", marker)], { encoding: "utf8" });
    assert.notEqual(failure.status, 0);
    messages.push(failure.stderr, failure.stdout);
    for (const secret of [marker, token, f.home]) {
      assert.equal(messages.some((message) => message.includes(secret)), false, "unexpected diagnostic disclosure");
    }
  } finally { await server.shutdown(); }
});

const install_id = randomUUID();
const valid = {
  "v1/installations": { install_id, utm_source: "workbuddy", plugin_version: "0.1.25-preview.2" },
  "v1/events": { events: [{ install_id, event_name: "plugin_used", event_time: new Date().toISOString(), event_id: randomUUID(), user_id: null }] },
  "v1/installations/revoke": { install_id }, "v1/pairing-sessions": { install_id },
};

test("P2-06 enforce exact schemas on all four endpoints before invoking the transport", async () => {
  const calls = [];
  const request = (path, body) => postAttributionJson(async (_, init) => {
    assert.equal(init.redirect, "error");
    calls.push(JSON.parse(init.body));
    return Response.json({ ok: true });
  }, new URL(path, "https://ingest.invalid/base/"), {
    method: "POST", headers: { authorization: "Bearer at1_" + "a".repeat(43) },
    body: JSON.stringify(body), signal: new AbortController().signal,
  });
  for (const [path, body] of Object.entries(valid)) {
    await request(path, body);
    for (const key of ["query", "trace", "conversation", "credential", "profile_key"]) {
      await assert.rejects(request(path, { ...body, [key]: "private" }));
      if (body.events) await assert.rejects(request(path, { events: [{ ...body.events[0], [key]: "private" }] }));
    }
  }
  await assert.rejects(request("v1/events", { events: [{ ...valid["v1/events"].events[0], user_id: "forged" }] }));
  await assert.rejects(request("v1/other", { install_id }));
  assert.deepEqual(calls, Object.values(valid));
});

test("P2-06 invalid bases and untrusted provider messages are rejected", async () => {
  for (const input of ["http://localhost", "https://user@host.invalid", "https://host.invalid/?q=x", "https://host.invalid/#frag", "not a URL"]) {
    assert.equal(attributionEndpoint({ MEMORAX_CODE_ATTRIBUTION_BASE_URL: input }), undefined);
  }
  for (const input of ["http://ingest.invalid/v1/events", "https://user@host.invalid/v1/events", "https://host.invalid/v1/events?x=1"]) {
    let called = false;
    await assert.rejects(postAttributionJson(async () => { called = true; return Response.json({ ok: true }); }, new URL(input), {
      method: "POST", headers: {}, body: JSON.stringify(valid["v1/events"]), signal: new AbortController().signal,
    }));
    assert.equal(called, false);
  }
});

test("P2-01 P2-06 provider rejects redirects and cancels requests at timeout or shutdown", async (t) => {
  const url = new URL("https://ingest.invalid/v1/installations");
  const controller = new AbortController();
  const request = {
    method: "POST", headers: { authorization: "Bearer at1_" + "a".repeat(43) },
    body: JSON.stringify(valid["v1/installations"]), signal: controller.signal,
  };
  let count = 0;
  await assert.rejects(postAttributionJson(async (_, init) => {
    count++;
    assert.equal(init.redirect, "error");
    return Response.redirect("https://untrusted.invalid");
  }, url, request));
  assert.equal(count, 1);
  const suspended = async (_, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const timed = assert.rejects(postAttributionJson(suspended, url, request), /aborted/);
    t.mock.timers.tick(10000);
    await timed;
    const closed = assert.rejects(postAttributionJson(suspended, url, request), /aborted/);
    controller.abort();
    await closed;
    await assert.rejects(postAttributionJson(async () => { ++count; }, url, request));
    assert.equal(count, 1);
  } finally { t.mock.timers.reset(); }
});
