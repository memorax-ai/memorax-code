import assert from "node:assert/strict";
import { writeFile, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { scenario, until } from "./review-support.mjs";
import { createBackendServer } from "../../dist/server.js";
import { createBackendState } from "../../dist/app/state.js";
import { listen } from "../support/helpers.mjs";
import { withJsonFileLockAsync } from "../../../memorax-code-adapter-common/src/config-utils.mjs";
import { attributionConsentPath } from "../../../memorax-code-adapter-common/src/attribution/consent.mjs";
import { transferAttributionQueue } from "../../../memorax-code-adapter-common/src/attribution/event-queue.mjs";
import { updateAttributionOutbox } from "../../dist/attribution/event-queue.js";

test("P1-07 a running Backend picks up failed wakes and idle withdrawals without manual drain", async (t) => {
  const f = await scenario(t);
  const first = await f.a.start("one");
  const failed = Promise.withResolvers();
  const retry = Promise.withResolvers();
  const release = Promise.withResolvers();
  let attempts = 0;
  const sender = f.sender(async (path) => {
    if (path !== "/v1/events") return;
    if (++attempts === 1) {
      failed.resolve();
      throw new Error("offline");
    }
    // Keep the real retry in flight until the second cold Hook has made
    // its rejected wake. The server and both Hooks share this test thread.
    retry.resolve();
    await release.promise;
  }, f.store, { idleMs: 180, initialRetryMs: 180 });
  const server = createBackendServer(createBackendState("127.0.0.1", { sessionHome: f.home, authToken: "local-test" }), {
    attributionDelivery: sender,
  });
  try {
    process.env.MEMORAX_CODE_BACKEND_URL = await listen(server);
    process.env.MEMORAX_CODE_BACKEND_TOKEN = "wrong-token";
    await Promise.race([failed.promise, delay(3800, null, { ref: false })]);
    assert.ok(f.calls.some((entry) => entry.path === "/v1/events"), "first request must fail before the lost wake");
    await Promise.race([retry.promise, delay(3800, null, { ref: false })]);
    assert.equal(attempts, 2, "an autonomous retry must start before the next Hook");
    const rejected = Promise.withResolvers();
    server.on("request", (req, res) => {
      if (req.url === "/attribution/drain") res.once("finish", () => rejected.resolve(res.statusCode));
    });
    const start = performance.now();
    const second = await f.b.start("two");
    t.diagnostic("cold activation with failed wake ms " + Math.round(performance.now() - start));
    assert.equal(await Promise.race([rejected.promise, delay(3800, null, { ref: false })]), 401);
    release.resolve();
    await until(() => f.a.read().activated.delivery_state === "confirmed" && f.b.read().activated.delivery_state === "confirmed", 3800);
    assert.deepEqual(f.a.read().activated, { ...first.install.activated, delivery_state: "confirmed" });
    assert.deepEqual(f.b.read().activated, { ...second.install.activated, delivery_state: "confirmed" });
    f.calls.length = 0;
    await f.manage("disable");
    await until(() => f.vault.size === 0);
    assert.deepEqual(f.calls.map((c) => c.path), ["/v1/installations/revoke", "/v1/installations/revoke"]);
    assert.equal((await f.manage("status")).pendingRevocations, 0);
  } finally { release.resolve(); await server.shutdown(); }
});

for (const damage of ["missing", "corrupt", "duplicate"]) {
  test("P1-08 isolate a " + damage + " record from a healthy installation", async (t) => {
    const f = await scenario(t);
    const one = await f.a.start();
    const two = await f.b.start("two");
    const prior = await readFile(f.a.file);
    if (damage === "missing") await rm(f.a.file);
    else if (damage === "corrupt") await writeFile(f.a.file, "{");
    else {
      const queue = await f.shared();
      await writeFile(join(f.runtime, "outbox.json"), JSON.stringify({ ...queue, events: [...queue.events, queue.events[0]] }));
    }
    const { eventIds } = await f.drain();
    assert.ok(eventIds.includes(two.install.activated.event_id));
    await f.send();
    assert.equal(f.b.read().activated.delivery_state, "confirmed");
    if (damage !== "duplicate") {
      assert.deepEqual((await f.shared()).events.map((e) => e.event_id), [one.install.activated.event_id]);
      assert.ok(f.calls.every((c) => c.body.install_id !== one.install.install_id));
      await writeFile(f.a.file, prior);
      await f.drain();
      await f.send();
    }
    assert.equal(f.a.read().activated.delivery_state, "confirmed");
    assert.deepEqual((await f.shared()).events, []);
  });
}

test("P1-08 invalid Backend entry and broken shared file do not block healthy sends", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.drain();
  await updateAttributionOutbox(f.home, (state) => ({ ...state, installations: [null, ...state.installations] }));
  await writeFile(join(f.runtime, "outbox.json"), "{");
  await f.send();
  assert.equal(f.a.read().activated.delivery_state, "confirmed");
  assert.equal(await readFile(join(f.runtime, "outbox.json"), "utf8"), "{");
  const result = await f.manage("status");
  assert.equal(result.pendingEvents, null);
});

test("P1-08 partial durable handoff preserves every unaccepted ID", async (t) => {
  const f = await scenario(t);
  const one = await f.a.start();
  const two = await f.b.start("two");
  const result = await transferAttributionQueue({ ...f.options, persist: (batch) => ({
    accepted: true,
    queue: {
      installations: batch.installations.filter((i) => i.install_id === one.install.install_id),
      events: batch.events.filter((e) => e.install_id === one.install.install_id),
    },
  }) });
  assert.deepEqual(result.eventIds, [one.install.activated.event_id]);
  assert.deepEqual(result.installationIds, [one.install.install_id]);
  assert.deepEqual((await f.shared()).events.map((e) => e.event_id), [two.install.activated.event_id]);
});

test("P2-01 shutdown during startup cancels a blocked scan and preserves shared ownership", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await withJsonFileLockAsync(attributionConsentPath(f.home), async () => {
    const server = createBackendServer(createBackendState("127.0.0.1", { sessionHome: f.home }), { shutdownTimeoutMs: 120 });
    await listen(server);
    const shutdown = server.shutdown();
    assert.equal(server.shutdown(), shutdown);
    await shutdown;
  });
  await delay(260);
  assert.equal((await f.shared()).events.length, 1);
  assert.equal((await f.outbox()).events.length, 0);
  await f.drain();
  assert.equal((await f.outbox()).events.length, 1);
});

test("P2-01 closing a sender does not wait for suspended credential I/O or send after release", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.drain();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const sender = f.sender(undefined, () => ({ async load() { started.resolve(); await release.promise; return f.vault.get("a"); } }));
  const task = sender.drain();
  await started.promise;
  const start = performance.now();
  const timer = setTimeout(release.resolve, 650);
  try { await sender.close(); } finally { clearTimeout(timer); release.resolve(); }
  const elapsed = performance.now() - start;
  await task;
  t.diagnostic("close ms " + Math.round(elapsed));
  assert.ok(elapsed < 250);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.outbox()).events.length, 1);
});

test("P2-03 noninteractive refusal reports the actual consent and does not change its generation", async (t) => {
  const f = await scenario(t, { enabled: false });
  assert.equal((await f.manage("status")).enabled, false);
  assert.equal((await f.manage("enable")).enabled, false);
  const first = await f.manage("enable", "--yes");
  assert.equal((await f.manage("enable", "--yes")).generation, first.generation);
  const refused = await f.manage("enable");
  assert.equal(refused.ok, false);
  assert.equal(refused.enabled, true);
  assert.equal(refused.generation, first.generation);
  assert.equal((await f.manage("status")).generation, first.generation);
});

test("P2-03 count pending identity markers and deduplicate overlapping queues", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  const current = await f.shared();
  await rm(join(f.runtime, "outbox.json"));
  assert.equal((await f.manage("status")).pendingEvents, 1);
  await writeFile(join(f.runtime, "outbox.json"), JSON.stringify(current));
  await updateAttributionOutbox(f.home, (state) => ({ ...state, ...current }));
  assert.equal((await f.manage("status")).pendingEvents, 1);
});

test("response contract: contradictory or missing ok fields cannot confirm events", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.drain();
  for (const ok of ["false", false, undefined, 1]) {
    await f.send((path, body) => path === "/v1/events" ? { ok, confirmed_event_ids: body.events.map((event) => event.event_id) } : { ok: true });
    assert.equal((await f.outbox()).events.length, 1);
  }
  await f.send();
  assert.deepEqual((await f.outbox()).events, []);
});

test("minimum API: attribution requests work without AbortSignal.any", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.drain();
  const original = AbortSignal.any;
  try {
    AbortSignal.any = undefined;
    await f.send();
  } finally { AbortSignal.any = original; }
  assert.equal(f.a.read().activated.delivery_state, "confirmed");
});

test("P1-07 controlled clock coalesces scans and caps backoff, then idle recovery stops at shutdown", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  let offline = true;
  const sender = f.sender(() => {
    if (offline) throw new Error("offline");
  }, f.store, { initialRetryMs: 200000, idleMs: 30000 });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const first = sender.scan();
  assert.equal(sender.scan(), first);
  await first;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    sender.start();
    await flush();
    assert.equal(f.calls.length, 1);
    t.mock.timers.tick(199999);
    await flush();
    assert.equal(f.calls.length, 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(f.calls.length, 2);
    t.mock.timers.tick(299999);
    await flush();
    assert.equal(f.calls.length, 2);
    offline = false;
    t.mock.timers.tick(1);
    await flush();
    assert.equal(f.a.read().activated.delivery_state, "confirmed");
    await f.manage("disable");
    t.mock.timers.tick(29999);
    await flush();
    assert.equal(f.vault.size, 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(f.vault.size, 0);
    await sender.close();
    await sender.close();
    const count = f.calls.length;
    t.mock.timers.tick(600000);
    await flush();
    assert.equal(f.calls.length, count);
  } finally {
    t.mock.timers.reset();
  }
});

test("P2-01 real server shutdown respects one 120 ms deadline with a blocked credential read", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const sender = f.sender(undefined, () => ({
    async load() { started.resolve(); return release.promise; },
  }));
  const state = createBackendState("127.0.0.1", { sessionHome: f.home, authToken: "synthetic" });
  const server = createBackendServer(state, { attributionDelivery: sender, shutdownTimeoutMs: 120 });
  await listen(server);
  await started.promise;
  const before = await readFile(join(f.runtime, "backend-outbox.json"), "utf8");
  const timeout = setTimeout(() => release.resolve(f.vault.get("a")), 850);
  const start = performance.now();
  try { await server.shutdown(); } finally { clearTimeout(timeout); release.resolve(f.vault.get("a")); }
  const elapsed = performance.now() - start;
  t.diagnostic("server shutdown ms " + Math.round(elapsed));
  assert.ok(elapsed < 245);
  await delay(80);
  assert.deepEqual(f.calls, []);
  assert.equal(await readFile(join(f.runtime, "backend-outbox.json"), "utf8"), before);
  await f.send();
  assert.equal(f.a.read().activated.delivery_state, "confirmed");
});

test("P2-01 a late pairing reply cannot escape after server shutdown", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.send();
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  const sender = f.sender((path, _body, init) => {
    if (path === "/v1/pairing-sessions") {
      pending.resolve(init.signal);
      return release.promise;
    }
  });
  const pairing = assert.rejects(sender.pair(f.a.profileKey));
  const active = await pending.promise;
  await sender.close();
  assert.equal(active.aborted, true);
  release.resolve({ ok: true, authorization_url: "https://account.invalid/confirm/0123456789abcdef" });
  await pairing;
  const count = f.calls.length;
  await assert.rejects(sender.pair(f.a.profileKey));
  await sender.drain();
  assert.equal(f.calls.length, count);
});

test("only the exact cloud confirmation IDs acknowledge events", async (t) => {
  const f = await scenario(t);
  const { install } = await f.a.start();
  const id = install.activated.event_id;
  for (const response of [
    {}, { ok: true }, { ok: true, accepted_event_ids: [id] },
    { ok: true, confirmed_event_ids: ["unknown"] }, { ok: true, confirmed_event_ids: [id, null] },
  ]) {
    await f.send((path) => path === "/v1/events" ? response : { ok: true });
    assert.deepEqual((await f.outbox()).events.map((item) => item.event_id), [id]);
  }
  await f.send(() => ({ ok: true, confirmed_event_ids: [id, id] }));
  assert.deepEqual((await f.outbox()).events, []);
});

test("NEW-07 authenticated empty wakes respect backoff without blocking another installation or withdrawal", async (t) => {
  const f = await scenario(t);
  const first = (await f.a.start("one")).install.install_id;
  const sender = f.sender((path, body) => {
    if (path === "/v1/installations" && body.install_id === first) throw new Error("offline");
  }, f.store, { initialRetryMs: 10000 });
  const server = createBackendServer(createBackendState("127.0.0.1", { sessionHome: f.home, authToken: "loopback-only" }), {
    attributionDelivery: sender,
  });
  try {
    const origin = await listen(server);
    const wakes = () => fetch(origin + "/attribution/drain", {
      method: "POST", body: JSON.stringify({ version: 1 }), headers: { "x-memorax-code-backend-token": "loopback-only" },
    });
    const attempts = () => f.calls.filter((c) => c.path === "/v1/installations" && c.body.install_id === first).length;
    await until(() => attempts() === 1);
    for (let i = 0; i < 7; i++) assert.deepEqual(await (await wakes()).json(), { ok: true, accepted_event_ids: [] });
    await delay(50);
    assert.equal(attempts(), 1);
    await f.b.start("two");
    assert.equal((await (await wakes()).json()).accepted_event_ids.length, 1);
    await until(() => f.b.read().activated.delivery_state === "confirmed");
    assert.equal(attempts(), 1);
    await f.manage("disable");
    assert.equal((await (await wakes()).json()).ok, true);
    await until(() => f.vault.size === 0);
    assert.equal(f.calls.filter((r) => r.path === "/v1/installations/revoke").length, 2);
    assert.equal(attempts(), 1);
  } finally { await server.shutdown(); }
});

test("NEW-07 repeated scans cannot shorten 1s to 300s exponential backoff or postpone idle repair", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  let offline = true;
  const sender = f.sender(() => { if (offline) throw new Error("offline"); });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    sender.start();
    await flush();
    let count = 1;
    for (const seconds of [1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300]) {
      await sender.drain();
      t.mock.timers.tick(seconds * 1000 - 1);
      await flush();
      assert.equal(f.calls.length, count, "premature retry before " + seconds + "s");
      t.mock.timers.tick(1);
      await flush();
      assert.equal(f.calls.length, ++count);
    }
    await f.b.start("idle");
    offline = false;
    t.mock.timers.tick(30000);
    await flush();
    assert.equal(f.b.read().activated.delivery_state, "confirmed");
    assert.equal(f.a.read().activated.delivery_state, "backend_owned");
    await sender.close();
  } finally { t.mock.timers.reset(); }
});
