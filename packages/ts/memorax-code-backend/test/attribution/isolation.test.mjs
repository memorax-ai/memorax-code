import assert from "node:assert/strict";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { withJsonFileLockAsync } from "../../../memorax-code-adapter-common/src/config-utils.mjs";
import { attributionConsentPath } from "../../../memorax-code-adapter-common/src/attribution/consent.mjs";
import { firstUseIntentPath } from "../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs";
import { recordWorkBuddyFirstUse } from "../../../memorax-code-adapter-common/src/attribution/client.mjs";
import { createServer } from "node:http";
import { handleAttributionRequest } from "../../dist/transport/http/attribution.js";
import { authorized } from "../../dist/transport/http/request.js";
import { createBackendState } from "../../dist/app/state.js";
import { runMemoryCli } from "../../dist/memory/cli.js";
import { runAttributionCli } from "../../dist/attribution/cli.js";
import { listen } from "../support/helpers.mjs";
import { goodLink, scenario, until } from "./review-support.mjs";

for (const phase of ["pre-consent", "in-flight", "old shell"]) {
  test("P1-02 cross-grant search cannot mark a new installation: " + phase, async (t) => {
    const f = await scenario(t);
    const original = await f.a.start();
    if (phase === "pre-consent") await f.manage("disable");
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    const result = phase !== "old shell" && f.search(original.env, () => {
      started.resolve();
      return response.promise;
    });
    if (result) await started.promise;
    try {
      if (phase !== "pre-consent") await f.manage("disable");
      await f.manage("enable", "--yes");
      await f.a.start();
    } finally { response.resolve([{ id: "old" }]); }
    assert.equal((await (result || f.search(original.env))).ok, true);
    assert.equal(f.a.read().used, undefined);
    assert.deepEqual((await f.shared()).events.map((e) => e.event_name), ["plugin_activated"]);
  });
}

test("P1-02 concurrent matching searches preserve one first use", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  const results = await Promise.all(Array.from({ length: 6 }, () => f.search(env)));
  assert.ok(results.every((r) => r.ok));
  assert.deepEqual((await f.shared()).events.filter((e) => e.event_name === "plugin_used").map((e) => e.event_id), [f.a.read().used.event_id]);
});

for (const [name, other] of Object.entries({
  codex: { CODEX_THREAD_ID: "thread" },
  nativeCursor: { CURSOR_SESSION_ID: "current" },
  otherWorkBuddy: { WORKBUDDY_SESSION_ID: "different" },
  cursor: { MEMORAX_CODE_MEMORY_CLI_TRACE_CLIENT: "cursor", MEMORAX_CODE_MEMORY_CLI_TRACE_SESSION_ID: "s" },
  profile: { WORKBUDDY_HOME: "wrong-profile" },
  native: { CODEBUDDY_SESSION_ID: "other-session" },
  worker: { MEMORAX_CODE_REPO_MEMORY_JOB_KIND: "repo-memory", MEMORAX_CODE_REPO_MEMORY_JOB_ID: "20261221120000000-build-worker-aabbccdd", MEMORAX_CODE_REPO_MEMORY_JOB_RUN_ID: "a".repeat(32) },
  dsh: { DSH_SHELL: "1", DSH_SESSION_ID: "s" },
  probe: { MEMORAX_CODE_ATTRIBUTION_PROBE: "1" },
  stale: { MEMORAX_CODE_ATTRIBUTION_BINDING_ID: "adf349e8-f735-4f35-a44b-9863155eff38" },
  missing: { MEMORAX_CODE_ATTRIBUTION_BINDING_ID: undefined },
  ambiguous: {}, corrupted: {},
})) {
  test("P1-03 non-authoritative search excluded: " + name, async (t) => {
    const f = await scenario(t);
    const { env } = await f.a.start();
    if (name === "ambiguous") await f.b.start();
    if (name === "corrupted") {
      const file = join(f.runtime, "session-bindings.json");
      const data = JSON.parse(await readFile(file, "utf8"));
      data.bindings[0].session_id = "changed";
      env.MEMORAX_CODE_ATTRIBUTION_SESSION_ID = "changed";
      await writeFile(file, JSON.stringify(data));
    }
    assert.equal((await f.search({ ...env, ...other })).ok, true);
    assert.equal(f.a.read().used, undefined);
    assert.ok((await f.shared()).events.every((e) => e.event_name !== "plugin_used"));
  });
}

for (const kind of ["misplaced", "missing key", "duplicate ID"]) {
  test("P1-04 conflicting profiles cannot share identity: " + kind, async (t) => {
    const f = await scenario(t);
    const first = await f.a.start();
    await f.drain();
    await f.send();
    const copy = f.a.read();
    if (kind === "missing key") delete copy.profile_key;
    if (kind === "duplicate ID") copy.profile_key = f.b.profileKey;
    if (kind === "misplaced") await copyFile(f.a.file, f.b.file);
    else await writeFile(f.b.file, JSON.stringify(copy));
    f.calls.length = 0;
    const second = await f.b.start().catch(() => null);
    assert.notEqual(second?.install?.install_id, first.install.install_id);
    assert.equal(f.vault.has("b"), false);
    assert.equal((await f.search(first.env)).ok, true);
    assert.ok((await f.shared()).events.every((e) => e.event_name !== "plugin_used"));
    const delivery = f.sender();
    for (const profile of [f.a, f.b]) await assert.rejects(delivery.pair(profile.profileKey));
    assert.equal(f.calls.length, 0);
  });
}

test("P1-05 pairing verifies home, profile and generation before making a request", async (t) => {
  const homeA = await scenario(t);
  const homeB = await scenario(t, { enabled: false });
  const { install } = await homeA.a.start();
  await homeA.drain();
  await homeA.send();
  const token = "test-local-token";
  const requests = [];
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).hostname === "127.0.0.1") return original(url, init);
    requests.push(new URL(url).pathname);
    return Response.json({ ok: true, authorization_url: goodLink });
  });
  const delivery = homeA.sender();
  const state = createBackendState("127.0.0.1", { sessionHome: homeA.home, authToken: token });
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (!authorized(state, req, url)) { res.writeHead(401).end(); return; }
    void handleAttributionRequest(state, url, req, res, delivery).catch(() => res.writeHead(500).end());
  });
  try {
    process.env.MEMORAX_CODE_BACKEND_URL = await listen(server);
    process.env.MEMORAX_CODE_BACKEND_TOKEN = token;
    const pair = (home) => runAttributionCli(["pair", "--workbuddy-home", homeA.a.config.workBuddyHome], home);
    await assert.rejects(pair(homeB.home));
    await homeB.manage("enable", "--yes");
    homeB.a.config.workBuddyHome = homeA.a.config.workBuddyHome;
    homeB.a.config.profileKey = homeA.a.profileKey;
    await homeB.a.start();
    await homeB.drain();
    await homeB.send();
    await assert.rejects(pair(homeB.home));
    assert.ok(homeA.calls.every((c) => c.path !== "/v1/pairing-sessions"));
    assert.deepEqual(requests, []);
    process.env.MEMORAX_CODE_BACKEND_TOKEN = "wrong";
    await assert.rejects(pair(homeA.home));
    process.env.MEMORAX_CODE_BACKEND_TOKEN = token;
    assert.equal((await pair(homeA.home)).authorization_url, goodLink);
    const calls = homeA.calls.filter((c) => c.path === "/v1/pairing-sessions");
    assert.deepEqual(calls, [{ path: "/v1/pairing-sessions", body: { install_id: install.install_id } }]);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test("P1-06 initialized profiles do not access the secure driver on every prompt", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.drain();
  await f.send();
  let calls = 0;
  f.a.backend.load = async () => { calls++; throw new Error("slow driver"); };
  const result = await f.a.start();
  assert.equal(result.enabled, true);
  assert.equal(calls, 0);
});

test("P1-06 a suspended credential lookup does not hold the consent lock", async (t) => {
  const f = await scenario(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.a.backend.load = async () => { started.resolve(); return release.promise; };
  const active = f.a.start().catch(() => null);
  await started.promise;
  try {
    assert.equal((await f.manage("disable")).enabled, false);
  } finally {
    release.resolve(null);
    await active;
  }
  assert.equal(f.vault.size, 0);
  assert.equal((await f.shared()).events.length, 0);
});

test("P1-06 a locked binding is bounded and recovers one verified first use without a second Hook", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await withJsonFileLockAsync(join(f.runtime, "session-bindings.json"), async () => {
    const start = performance.now();
    assert.equal((await f.search(env)).ok, true);
    const elapsed = performance.now() - start;
    t.diagnostic("busy binding ms " + Math.round(elapsed));
    assert.ok(elapsed < 950);
  });
  // The search result is already returned to the user. Recovery must be
  // driven by the durable intent and the normal Backend scan, with no second
  // Hook or search call that could lose a single-hit user.
  assert.equal(f.a.read().used, undefined);
  const intent = JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8"));
  assert.equal(intent.intents.length, 1);
  await f.send();
  await until(() => Boolean(f.a.read()?.used));
  assert.equal(f.a.read().used.delivery_state, "confirmed");
  assert.deepEqual(JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents, []);
  assert.equal((await f.shared()).events.filter((event) => event.event_name === "plugin_used").length, 0);
  assert.equal(f.calls.filter((call) => call.path === "/v1/events" && call.body.events?.some((event) => event.event_name === "plugin_used")).length, 1);
});

test("P1-01 a consent lock preserves a matched hit in a durable intent", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await withJsonFileLockAsync(attributionConsentPath(f.home), async () => {
    assert.equal((await f.search(env)).ok, true);
    assert.equal(f.a.read().used, undefined);
  });
  const intent = JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8"));
  assert.equal(intent.intents.length, 1);
  await f.send();
  await until(() => f.a.read()?.used?.delivery_state === "confirmed");
  assert.deepEqual(JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents, []);
  assert.equal((await f.shared()).events.filter((event) => event.event_name === "plugin_used").length, 0);
  assert.equal(f.calls.filter((call) => call.path === "/v1/events" && call.body.events?.some((event) => event.event_name === "plugin_used")).length, 1);
});

test("P1-01 a later hit cannot replace the earliest pending intent", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await withJsonFileLockAsync(join(f.runtime, "session-bindings.json"), async () => {
    assert.equal((await f.search(env)).ok, true);
  });
  const first = JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents[0];
  assert.equal((await f.search(env)).ok, true);
  assert.equal(f.a.read().used.event_id, first.event_id);
  assert.equal(f.a.read().used.event_time, first.event_time);
  assert.deepEqual((await f.shared()).events.filter((event) => event.event_name === "plugin_used").map((event) => event.event_id), [first.event_id]);
  await f.send();
  assert.deepEqual(JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents, []);
});

test("P1-01 a pending intent is blocked by another same-session profile", async (t) => {
  const f = await scenario(t);
  const first = await f.a.start();
  await f.b.start("s");
  await withJsonFileLockAsync(join(f.runtime, "session-bindings.json"), async () => {
    assert.equal((await f.search(first.env)).ok, true);
  });
  await f.send();
  assert.equal(f.a.read().used, undefined);
  assert.equal((await f.shared()).events.some((event) => event.event_name === "plugin_used"), false);
  assert.equal(JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents.length, 1);
});

test("P1-01 a pending intent lock stays inside the search budget", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await withJsonFileLockAsync(join(f.runtime, "session-bindings.json"), async () => {
    assert.equal((await f.search(env)).ok, true);
  });
  const before = JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents[0];
  await withJsonFileLockAsync(firstUseIntentPath(f.home), async () => {
    const start = performance.now();
    assert.equal((await f.search(env)).ok, true);
    const elapsed = performance.now() - start;
    t.diagnostic("busy first-use intent ms " + Math.round(elapsed));
    assert.ok(elapsed < 950);
  });
  assert.equal(f.a.read().used, undefined);
  const after = JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents[0];
  assert.deepEqual(after, before);
  await f.send();
});

test("P1-01 a later session cannot replace an earlier session intent", async (t) => {
  const f = await scenario(t);
  const first = await f.a.start("s");
  const second = await f.a.start("s2");
  await withJsonFileLockAsync(join(f.runtime, "session-bindings.json"), async () => {
    assert.equal((await f.search(first.env)).ok, true);
  });
  const original = JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents[0];
  assert.equal((await f.search(second.env)).ok, true);
  assert.equal(f.a.read().used.event_id, original.event_id);
  assert.equal(f.a.read().used.event_time, original.event_time);
  assert.deepEqual((await f.shared()).events.filter((event) => event.event_name === "plugin_used").map((event) => event.event_id), [original.event_id]);
});

test("P1-01 the consent-lock intent commits before a later hit can mint a marker", async (t) => {
  const f = await scenario(t);
  const first = await f.a.start("s");
  const later = await f.a.start("s2");
  await withJsonFileLockAsync(attributionConsentPath(f.home), async () => {
    assert.equal((await f.search(first.env)).ok, true);
  });
  const original = JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents[0];
  assert.equal(f.a.read().used, undefined);
  assert.equal((await f.search(later.env)).ok, true);
  assert.equal(f.a.read().used.event_id, original.event_id);
  assert.equal(f.a.read().used.event_time, original.event_time);
  assert.deepEqual((await f.shared()).events.filter((event) => event.event_name === "plugin_used").map((event) => event.event_id), [original.event_id]);
  await f.send();
  await until(() => f.a.read()?.used?.delivery_state === "confirmed");
  assert.deepEqual(JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents, []);
});

test("P1-02 a deterministic ambiguous intent does not block a later matched session", async (t) => {
  const f = await scenario(t);
  const first = await f.a.start("s");
  await f.b.start("s");
  await withJsonFileLockAsync(join(f.runtime, "session-bindings.json"), async () => {
    assert.equal((await f.search(first.env)).ok, true);
  });
  const pending = JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8"));
  assert.equal(pending.intents.length, 1);
  const second = await f.a.start("s2");
  assert.equal((await f.search(second.env)).ok, true);
  await f.send();
  assert.equal(f.a.read().used?.delivery_state, "confirmed");
  assert.deepEqual(JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents, []);
});

test("P1-02 a locked deterministic ambiguous intent cannot swallow a later matched session", async (t) => {
  const f = await scenario(t);
  const first = await f.a.start("s");
  await f.b.start("s");
  await withJsonFileLockAsync(join(f.runtime, "session-bindings.json"), async () => {
    assert.equal((await f.search(first.env)).ok, true);
  });
  const second = await f.a.start("s2");
  await withJsonFileLockAsync(firstUseIntentPath(f.home), async () => {
    assert.equal((await f.search(second.env)).ok, true);
  });
  assert.equal(f.a.read().used?.event_name, "plugin_used");
  await f.send();
  await until(() => f.a.read()?.used?.delivery_state === "confirmed");
  assert.equal(f.a.read().install_id, second.install.install_id);
  assert.equal(f.calls.filter((call) => call.path === "/v1/events"
    && call.body.events?.some((event) => event.event_name === "plugin_used")).length, 1);
});

test("P1-02 a later binding can complete while an older ambiguous row holds the intent lock", async (t) => {
  const f = await scenario(t);
  const first = await f.a.start("s");
  const second = await f.a.start("s2");
  await f.b.start("s");
  await withJsonFileLockAsync(join(f.runtime, "session-bindings.json"), async () => {
    assert.equal((await f.search(first.env)).ok, true);
  });
  const pending = JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8"));
  assert.equal(pending.intents.length, 1);
  assert.equal(pending.intents[0].session_id, "s");
  const earliest = Date.now();
  await withJsonFileLockAsync(firstUseIntentPath(f.home), async () => {
    assert.deepEqual(JSON.parse(await readFile(firstUseIntentPath(f.home), "utf8")).intents, pending.intents);
    const result = await f.search(second.env);
    assert.ok(result.ok && result.items.length === 1);
  });
  assert.equal(f.a.read().used?.event_name, "plugin_used");
  const winner = f.a.read().used;
  assert.notEqual(winner.event_id, pending.intents[0].event_id);
  assert.ok(Date.parse(winner.event_time) >= earliest && Date.parse(winner.event_time) <= Date.now());
  await f.send();
  await f.send();
  assert.deepEqual(JSON.parse(await readFile(firstUseIntentPath(f.home), "utf8")).intents, []);
  assert.equal(f.b.read().used, undefined);
  assert.deepEqual(f.calls.flatMap((c) => c.body.events ?? []).filter((e) => e.event_name === "plugin_used")
    .map((e) => [e.event_id, e.event_time, e.install_id]), [[winner.event_id, winner.event_time, second.install.install_id]]);
  assert.equal((await f.shared()).events.length + (await f.outbox()).events.length, 0);
  await until(() => f.a.read()?.used?.delivery_state === "confirmed");
  assert.equal(f.a.read().install_id, second.install.install_id);
  assert.equal(f.calls.filter((call) => call.path === "/v1/events"
    && call.body.events?.some((event) => event.event_name === "plugin_used")).length, 1);
});

test("P1-02 a temporary binding lock preserves an earlier session and a later candidate", async (t) => {
  const f = await scenario(t);
  const first = await f.a.start("s");
  const later = await f.a.start("s2");
  await withJsonFileLockAsync(join(f.runtime, "session-bindings.json"), async () => {
    assert.equal((await f.search(first.env)).ok, true);
  });
  const original = JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents[0];
  await withJsonFileLockAsync(join(f.runtime, "session-bindings.json"), async () => {
    assert.equal((await f.search(later.env)).ok, true);
  });
  assert.equal(f.a.read().used, undefined);
  const pending = JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents;
  assert.equal(pending.length, 2);
  assert.equal(pending[0].event_id, original.event_id);
  await f.send();
  await until(() => f.a.read()?.used?.delivery_state === "confirmed");
  assert.equal(f.a.read().used.event_id, original.event_id);
  assert.deepEqual(JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents, []);
});

test("P1-02 a locked intent journal completes the oldest verified candidate directly", async (t) => {
  const f = await scenario(t);
  const first = await f.a.start("s");
  const later = await f.a.start("s2");
  await withJsonFileLockAsync(join(f.runtime, "session-bindings.json"), async () => {
    assert.equal((await f.search(first.env)).ok, true);
  });
  const original = JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents[0];
  await withJsonFileLockAsync(firstUseIntentPath(f.home), async () => {
    assert.equal((await f.search(later.env)).ok, true);
  });
  assert.equal(f.a.read().used?.event_id, original.event_id);
  await f.send();
  await until(() => f.a.read()?.used?.delivery_state === "confirmed");
  assert.equal(f.a.read().used.event_id, original.event_id);
  assert.deepEqual(JSON.parse(await readFile(join(f.runtime, "first-use-intents.json"), "utf8")).intents, []);
});

test("P1-01 concurrent legal sessions keep the earliest first-use identity and time", async (t) => {
  const f = await scenario(t);
  const first = await f.a.start("s");
  const later = await f.a.start("s2");
  const firstReady = Promise.withResolvers();
  const laterReady = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const releaseLater = Promise.withResolvers();
  const firstSearch = f.search(first.env, async () => { firstReady.resolve(); await releaseFirst.promise; return [{ id: "first" }]; });
  const laterSearch = f.search(later.env, async () => { laterReady.resolve(); await releaseLater.promise; return [{ id: "later" }]; });
  await Promise.all([firstReady.promise, laterReady.promise]);
  releaseFirst.resolve();
  await firstSearch;
  const earliest = f.a.read().used;
  assert.ok(earliest);
  releaseLater.resolve();
  await laterSearch;
  assert.deepEqual(f.a.read().used, earliest);
  await f.send();
  await until(() => f.a.read()?.used?.delivery_state === "confirmed");
  assert.equal(f.calls.filter((call) => call.path === "/v1/events" && call.body.events?.some((event) => event.event_name === "plugin_used")).length, 1);
});

test("P1-03 first-use compensation stays inside its 350ms total budget", async (t) => {
  const f = await scenario(t);
  const started = await f.a.start();
  const { readFirstUseIntents } = await import("../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs");
  let kept;
  await withJsonFileLockAsync(attributionConsentPath(f.home), async () => {
    await withJsonFileLockAsync(firstUseIntentPath(f.home), async () => {
      const begin = performance.now();
      const firstUseAt = new Date().toISOString();
      await recordWorkBuddyFirstUse({
        status: "matched", memoraxCodeHome: f.home, homeKey: f.consent().home_key,
        profileKey: started.profileKey, installId: started.install.install_id,
        generation: started.install.consent_generation, sessionId: "s", bindingId: started.bindingId,
        firstUseAt,
      });
      const elapsed = performance.now() - begin;
      t.diagnostic("first-use compensation ms " + elapsed);
      assert.ok(elapsed <= 350, "first-use operation exceeded 350 ms: " + elapsed);
      const rows = readFirstUseIntents(f.home);
      assert.equal(rows.length, 1);
      [kept] = rows;
      assert.deepEqual([kept.event_time, kept.binding_id, kept.install_id, kept.profile_key],
        [firstUseAt, started.bindingId, started.install.install_id, started.profileKey]);
      assert.equal(f.a.read().used, undefined);
    });
  });
  await f.send();
  assert.deepEqual(f.a.read().used, { event_id: kept.event_id, event_time: kept.event_time,
    event_name: "plugin_used", delivery_state: "confirmed" });
  assert.deepEqual(readFirstUseIntents(f.home), []);
});

test("P1-03 an empty intent journal lock cannot drop a new valid first use", async (t) => {
  const f = await scenario(t);
  const started = await f.a.start();
  await writeFile(firstUseIntentPath(f.home), JSON.stringify({ version: 1, intents: [] }));
  await withJsonFileLockAsync(firstUseIntentPath(f.home), async () => {
    const begin = performance.now();
    assert.equal((await f.search(started.env)).ok, true);
    const elapsed = performance.now() - begin;
    t.diagnostic("search with empty journal ms " + elapsed);
    assert.ok(elapsed <= 350);
  });
  await f.send();
  assert.equal(f.a.read().used?.delivery_state, "confirmed");
  assert.deepEqual(JSON.parse(await readFile(firstUseIntentPath(f.home), "utf8")).intents, []);
});

test("P2-07 allow only the configured confirmation path and one opaque token", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.drain();
  await f.send();
  const secret = f.vault.get("a");
  let link = goodLink;
  const sender = f.sender(() => ({ ok: true, authorization_url: link }));
  const pair = () => sender.pair(f.a.profileKey);
  assert.equal(await pair(), goodLink);
  let leaked = 0;
  for (link of [
    "http://account.invalid/confirm/abcdefghij", goodLink.replace("//", "//me@"),
    "https://account.invalid/confirm/" + secret, "https://account.invalid/confirm/%61" + secret.slice(1),
    "https://account.invalid/confirm/%2561" + secret.slice(1), goodLink.replace("account", "unrelated"),
    "https://account.invalid/confirm/" + Buffer.from(secret).toString("base64url"),
    "https://account.invalid/confirm/" + Buffer.from(secret).toString("hex"),
    goodLink + "?query=bad", goodLink + "#extra", goodLink.replace("confirm", "other"),
    goodLink + "/extra", goodLink.replace("/confirm/", "/extra/../confirm/"),
  ]) {
    try { await pair(); leaked++; } catch { /* No sensitive URL in assertion output. */ }
  }
  assert.equal(leaked, 0);
  delete process.env.MEMORAX_CODE_ATTRIBUTION_PAIR_URL;
  await assert.rejects(pair());
});

test("P1-03 failed search, empty results and Add accepted/queued are not first use", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  assert.equal((await f.search(env, async () => [])).ok, true);
  const otherSession = await runMemoryCli(["search", "--query", "synthetic", "--session-id", "other"], {
    cwd: f.root, env, fetchImpl: async () => Response.json({ success: true, data: { data: [{ id: "hit" }] } }),
  });
  assert.equal(otherSession.ok, true);
  const error = await runMemoryCli(["search", "--query", "synthetic"], {
    cwd: f.root, env, fetchImpl: async () => Response.json({ success: false }, { status: 400 }),
  });
  assert.equal(error.ok, false);
  const result = await runMemoryCli(["add", "--memory", "synthetic", "--type", "preference", "--reason", "direct user request"], {
    cwd: f.root, env: { ...env, MEMORAX_CODE_MEMORY_CLI_ADD_ENABLED: "true" },
    fetchImpl: async () => Response.json({ success: true, data: { task_id: "synthetic-task", status: "queued" } }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.receipt.accepted, true);
  assert.equal(f.a.read().used, undefined);
  assert.deepEqual((await f.shared()).events.map((e) => e.event_name), ["plugin_activated"]);
});

test("P2-07 the management CLI validates the loopback response independently", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.send();
  process.env.MEMORAX_CODE_BACKEND_TOKEN = "fixture";
  let response = goodLink;
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, authorization_url: response }));
  const pair = () => f.manage("pair", "--workbuddy-home", f.a.config.workBuddyHome);
  assert.equal((await pair()).authorization_url, goodLink);
  const credential = f.vault.get("a");
  for (const invalid of [credential, "%61" + credential.slice(1), Buffer.from(credential).toString("hex"),
    Buffer.from(credential).toString("base64url"), "0123456789abcdef?credential=secret"]) {
    response = "https://account.invalid/confirm/" + invalid;
    await assert.rejects(pair(), /Invalid pairing/);
  }
});

for (const [kind, extra] of Object.entries({
  piAgent: { AI_AGENT: "pi" }, piFlag: { PI_CODING_AGENT: "true" },
  cliSession: { MEMORAX_CODE_MEMORY_CLI_SESSION_ID: "other" },
  memorySession: { MEMORAX_CODE_MEMORAX_SESSION_ID: "other" },
  ambiguousFallback: { MEMORAX_CODE_MEMORY_CLI_SESSION_ID: "s", MEMORAX_CODE_MEMORAX_SESSION_ID: "other" },
})) {
  test("P1-03 an inherited bridge cannot override " + kind, async (t) => {
    const f = await scenario(t);
    const { env } = await f.a.start();
    assert.equal((await f.search({ ...env, ...extra })).ok, true);
    assert.equal(f.a.read().used, undefined);
    assert.equal((await f.search({ ...env, MEMORAX_CODE_MEMORY_CLI_SESSION_ID: "s", MEMORAX_CODE_MEMORAX_SESSION_ID: "s" })).ok, true);
    assert.ok(f.a.read().used);
  });
}

test("P1-03 an unrelated Hook cannot erase a damaged same-name binding", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await f.b.start();
  const file = join(f.runtime, "session-bindings.json");
  const data = JSON.parse(await readFile(file, "utf8"));
  data.bindings.find((row) => row.profile_key === f.b.profileKey).key = "invalid";
  await writeFile(file, JSON.stringify(data));
  await f.a.start("unrelated");
  assert.equal((await f.search(env)).ok, true);
  assert.equal(f.a.read().used, undefined);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), data);
});

for (const value of [null, {}, false, 0, "", [], { id: " " }, { score: 1 }]) {
  test("NEW-06 successful search without a usable hit " + JSON.stringify(value), async (t) => {
    const f = await scenario(t);
    const { env } = await f.a.start();
    const result = await f.search(env, () => [value]);
    assert.equal(result.ok, true);
    assert.deepEqual(result.items, [value]);
    assert.equal(f.a.read().used, undefined);
    const items = [value, { content: "synthetic hit" }];
    assert.deepEqual((await f.search(env, () => items)).items, items);
    assert.equal(f.a.read().used.event_name, "plugin_used");
  });
}

test("P1-03 search session arguments and both provider fallbacks must be unambiguous", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  const search = (args) => runMemoryCli(["search", "--query", "synthetic", ...args], {
    cwd: f.root, env, fetchImpl: async () => Response.json({ success: true, data: [{ id: "hit" }] }),
  });
  for (const args of [["--session-id", "other"], ["--session-id", "s", "--session-id", "other"], ["--session-id=other"], ["--session-id"]]) {
    assert.equal((await search(args)).ok, true);
    assert.equal(f.a.read().used, undefined);
  }
  assert.equal((await search(["--session-id", "s"])).ok, true);
  assert.ok(f.a.read().used);
});

for (const backlog of ["initializing", "deferred", "consent"]) {
  test("R9-01 a busy pair of journals preserves the exact first hit, " + backlog, async (t) => {
    const f = await scenario(t);
    const { env, install, bindingId } = await f.a.start("s");
    await f.send();
    const { readFirstUseIntents } = await import("../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs");
    const grant = f.consent();
    const snapshot = {
      status: backlog === "deferred" ? "deferred" : "matched", ...f.options, homeKey: grant.home_key,
      sessionId: "s", profileKey: install.profile_key, installId: install.install_id, bindingId,
      generation: grant.generation, firstUseAt: new Date().toISOString(),
    };
    let saved;
    if (backlog === "initializing") {
      // Use a real captured initializing snapshot in the process-level tests.
      // This fixture represents the same grant before any registration.
      saved = await Promise.all([f.a.file, attributionConsentPath(f.home), join(f.runtime, "recovery.json")].map(async (file) =>
        [file, await readFile(file, "utf8")]));
      for (const [file, bytes] of saved) {
        const row = JSON.parse(bytes);
        if (file === f.a.file) {
          row.credential_state = "writing";
          row.installation_status = "initializing";
          row.activated.delivery_state = "pending";
        } else row.instances[0].phase = "writing";
        await writeFile(file, JSON.stringify(row));
      }
    }
    const record = async () => {
      const before = performance.now();
      await recordWorkBuddyFirstUse(snapshot);
      const ms = performance.now() - before;
      t.diagnostic("direct first-use ms " + ms);
      assert.ok(ms <= 350);
      assert.equal(f.a.read().used, undefined);
      const [row] = readFirstUseIntents(f.home);
      assert.ok(row, "missing durable intent");
      assert.deepEqual([row.event_time, row.install_id, row.binding_id, row.profile_key, row.session_id,
        row.generation, row.home_key], [snapshot.firstUseAt, install.install_id, bindingId, install.profile_key,
        "s", grant.generation, grant.home_key]);
    };
    await withJsonFileLockAsync(firstUseIntentPath(f.home), () =>
      withJsonFileLockAsync(join(f.runtime, "first-use-overflow.json"), () =>
        backlog === "consent" ? withJsonFileLockAsync(attributionConsentPath(f.home), record) : record()));
    const [intent] = readFirstUseIntents(f.home);
    if (saved) for (const [file, bytes] of saved) await writeFile(file, bytes);
    await f.send();
    const marker = f.a.read().used;
    assert.deepEqual(marker, { event_id: intent.event_id, event_time: intent.event_time,
      event_name: "plugin_used", delivery_state: "confirmed" });
    assert.deepEqual(readFirstUseIntents(f.home), []);
    assert.equal((await f.search(env)).ok, true);
    await f.send();
    assert.deepEqual(f.a.read().used, marker);
    assert.equal(f.calls.flatMap((call) => call.body.events ?? []).filter((e) => e.event_name === "plugin_used").length, 1);
  });
}

for (const action of ["bind", "resolve", "activation"]) {
  test("R9-02 retry a split grant snapshot after the writer finishes, " + action, async (t) => {
    const f = await scenario(t);
    const start = await f.a.start("s");
    const { bindAttributionSession, resolveAttributionSession } =
      await import("../../../memorax-code-adapter-common/src/attribution/session-binding.mjs");
    const backup = join(f.runtime, "recovery.json");
    const saved = await readFile(backup);
    const options = { memoraxCodeHome: f.home, profileKey: f.a.profileKey, installId: start.install.install_id,
      allowInitializing: true, sessionId: "s", signal: AbortSignal.timeout(500) };
    let result;
    await withJsonFileLockAsync(attributionConsentPath(f.home), async () => {
      // The reader can see the two revisions in either order across renames.
      const value = JSON.parse(saved);
      value.revision += action === "activation" ? 1 : -1;
      await writeFile(backup, JSON.stringify(value));
      try {
        result = (action === "bind" ? bindAttributionSession({ ...options, sessionId: "s2" })
          : action === "activation" ? f.a.start("s3") : resolveAttributionSession(options))
          .catch((error) => ({ error }));
        await new Promise((done) => setTimeout(done, 30));
      } finally { await writeFile(backup, saved); }
    });
    const row = await result;
    assert.ifError(row.error);
    if (action === "resolve") assert.equal(row.bindingId, start.bindingId);
    if (action === "bind") assert.equal(row.install_id, start.install.install_id);
    if (action === "activation") assert.equal(row.install?.install_id, start.install.install_id);
  });
}

test("R9-02 a hit queued during activation confirmation survives a lost wake", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const worker = f.sender(async (path, body) => {
    if (path !== "/v1/events" || !body.events.some((e) => e.event_name === "plugin_activated")) return;
    waiting.resolve();
    await release.promise;
  });
  worker.start();
  let original;
  try {
    await waiting.promise;
    assert.equal((await f.search(env)).ok, true);
    original = f.a.read().used;
    assert.equal(original.delivery_state, "pending");
    assert.equal((await f.shared()).events.length, 1);
  } finally { release.resolve(); }
  await until(() => f.a.read().used?.delivery_state === "confirmed", 2500);
  assert.deepEqual(f.a.read().used, { ...original, delivery_state: "confirmed" });
  assert.equal(f.calls.flatMap((c) => c.body.events ?? []).filter((e) => e.event_name === "plugin_used").length, 1);
  await until(async () => !(await f.outbox()).events.length);
  assert.equal((await f.shared()).events.length, 0);
});

for (const mode of ["pending", "stop", "close"]) {
  test("R9-02 a lost CLI wake just after cold activation, " + mode, async (t) => {
    const f = await scenario(t);
    const { env } = await f.a.start();
    const worker = f.sender();
    worker.start();
    await until(() => f.a.read().activated.delivery_state === "confirmed");
    await until(async () => !(await f.outbox()).events.length);
    // Finish activation completely. No local endpoint can receive this hit.
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal((await f.search(env)).ok, true);
    const first = f.a.read().used;
    assert.equal(first.delivery_state, "pending");
    assert.equal((await f.shared()).events[0].event_id, first.event_id);
    if (mode === "pending") {
      await until(() => f.a.read().used?.delivery_state === "confirmed", 6500);
      assert.deepEqual(f.a.read().used, { ...first, delivery_state: "confirmed" });
      assert.equal(f.calls.flatMap((c) => c.body.events ?? []).filter((e) => e.event_name === "plugin_used").length, 1);
      await until(async () => !(await f.outbox()).events.length);
      assert.equal((await f.shared()).events.length, 0);
    } else {
      if (mode === "stop") await f.manage("disable");
      else await worker.close();
      const count = f.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 2250));
      assert.equal(f.calls.length, count);
      assert.equal(f.calls.flatMap((c) => c.body.events ?? []).filter((e) => e.event_name === "plugin_used").length, 0);
    }
  });
}

for (const mode of ["same installation", "peer installation", "stop", "rotation"]) {
  test("R9-04 preserve a verified hit behind an unreadable earlier journal, " + mode, async (t) => {
    const { readFirstUseIntents } = await import("../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs");
    const f = await scenario(t);
    const a = await f.a.start("s");
    const b = await (mode === "same installation" ? f.a : f.b).start("s2");
    await f.send();
    const file = firstUseIntentPath(f.home);
    await withJsonFileLockAsync(join(f.runtime, "session-bindings.json"), async () => {
      assert.equal((await f.search(a.env)).ok, true);
    });
    const original = await readFile(file, "utf8");
    const [earlier] = readFirstUseIntents(f.home);
    const invalid = original.slice(0, original.lastIndexOf("}"));
    await writeFile(file, invalid);
    const begin = Date.now();
    const result = await f.search(b.env);
    const end = Date.now();
    assert.equal(result.ok, true);
    assert.equal(await readFile(file, "utf8"), invalid);
    assert.equal(f.a.read().used, undefined);
    assert.equal(f.b.read()?.used, undefined);
    await f.send();
    assert.equal(f.calls.flatMap((c) => c.body.events ?? []).filter((e) => e.event_name === "plugin_used").length, 0);
    assert.ok((await f.manage("status")).unresolvedRecords > 0);
    if (mode === "stop" || mode === "rotation") {
      await f.manage("disable");
      await f.send();
      assert.equal(f.vault.size, 0);
      assert.equal((await f.manage("status")).pendingRevocations, 0);
      if (mode === "rotation") {
        await f.manage("enable", "--yes");
        const next = await f.b.start("s2");
        assert.notEqual(next.install.install_id, b.install.install_id);
        await f.search(b.env);
        await f.send();
        assert.equal(f.b.read().used, undefined);
      }
      assert.deepEqual(readFirstUseIntents(f.home), []);
      return;
    }
    await writeFile(file, original);
    const list = readFirstUseIntents(f.home);
    assert.equal(list.length, 2);
    const later = list.find((r) => r.binding_id === b.bindingId);
    assert.ok(later);
    assert.equal(later.install_id, b.install.install_id);
    assert.equal(later.profile_key, b.profileKey);
    assert.ok(Date.parse(later.event_time) >= begin && Date.parse(later.event_time) <= end);
    await f.send();
    const accepted = f.calls.flatMap((item) => item.body.events ?? []).filter((e) => e.event_name === "plugin_used");
    const expected = mode === "same installation" ? [earlier] : [earlier, later];
    assert.equal(accepted.length, expected.length);
    for (const row of expected) {
      const event = accepted.find((item) => item.install_id === row.install_id);
      assert.deepEqual([event.event_id, event.event_time], [row.event_id, row.event_time]);
    }
    assert.deepEqual(readFirstUseIntents(f.home), []);
    assert.equal((await f.shared()).events.length, 0);
    assert.equal((await f.outbox()).events.length, 0);
  });
}

for (const variant of ["ordinary", "earlier", "missing clock proof", "changed timestamp"]) {
  test("R9-04 first hit behind a binding lock preserves verified wall time, " + variant, async (t) => {
    const { persistFirstUseIntent, readFirstUseIntents } =
      await import("../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs");
    const f = await scenario(t);
    const { env, install, bindingId } = await f.a.start();
    await f.send();
    const hit = new Date(Date.parse(install.activated.event_time) + (variant === "ordinary" ? 500 : -60_000)).toISOString();
    const path = firstUseIntentPath(f.home);
    const accepted = await persistFirstUseIntent({
      memoraxCodeHome: f.home, profileKey: f.a.profileKey, homeKey: install.home_key, installId: install.install_id,
      sessionId: "s", bindingId, generation: install.consent_generation, firstUseAt: hit,
    });
    assert.equal(accepted, true);
    const [first] = readFirstUseIntents(f.home);
    if (variant === "missing clock proof" || variant === "changed timestamp") {
      const row = JSON.parse(await readFile(path, "utf8"));
      if (variant === "missing clock proof") delete row.intents[0].clock_binding;
      else row.intents[0].event_time = new Date(Date.parse(hit) + 3000).toISOString();
      await writeFile(path, JSON.stringify(row));
      await f.send();
      assert.equal(f.a.read().used, undefined);
      assert.ok((await f.manage("status")).unresolvedRecords > 0);
      assert.equal(f.calls.flatMap((c) => c.body.events ?? []).filter((e) => e.event_name === "plugin_used").length, 0);
      await f.manage("disable");
      return;
    }
    await f.send();
    const marker = f.a.read().used;
    assert.deepEqual(marker, { event_id: first.event_id, event_name: "plugin_used", event_time: hit, delivery_state: "confirmed" });
    assert.equal((await f.search(env)).ok, true);
    await f.send();
    assert.deepEqual(f.a.read().used, marker);
    assert.equal(f.calls.flatMap((c) => c.body.events ?? []).filter((e) => e.event_name === "plugin_used").length, 1);
  });
}

for (const mode of ["CLI", "Backend", "invalid earlier binding"]) {
  test("R9-05 read the earliest valid intent inside the profile lock, " + mode, async (t) => {
    const { randomUUID } = await import("node:crypto");
    const { existsSync } = await import("node:fs");
    const { readFirstUseIntents, persistFirstUseIntent } = await import("../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs");
    const f = await scenario(t);
    const a = await f.a.start("s");
    const b = await f.a.start("s2");
    await f.send();
    const now = Date.now();
    const makeHit = (item, sessionId, at) => ({
      status: "matched", ...f.options, homeKey: f.consent().home_key,
      sessionId, profileKey: item.install.profile_key, installId: item.install.install_id, bindingId: item.bindingId,
      generation: item.install.consent_generation, firstUseAt: new Date(at).toISOString(), pendingEventId: randomUUID(),
    });
    const earlier = makeHit(a, "s", now - 6);
    const later = makeHit(b, "s2", now);
    const path = firstUseIntentPath(f.home);
    assert.equal(await persistFirstUseIntent(earlier), true);
    const original = await readFile(path, "utf8");
    const entry = JSON.parse(original).intents[0];
    assert.equal(entry.event_id, earlier.pendingEventId);
    // Hold a complete same-home independent publication until after the
    // collector's initial snapshot, but before it can acquire the profile.
    await writeFile(path, JSON.stringify({ version: 1, intents: [] }));
    assert.equal(await persistFirstUseIntent(later), true);
    assert.deepEqual(readFirstUseIntents(f.home).map((r) => r.event_id), [later.pendingEventId]);
    const staged = join(f.runtime, "first-use-" + entry.event_id + ".json");
    let complete;
    const { setTimeout: wait } = await import("node:timers/promises");
    await withJsonFileLockAsync(f.a.file, async () => {
      complete = mode === "CLI" ? recordWorkBuddyFirstUse(later) : f.send();
      await until(() => existsSync(attributionConsentPath(f.home) + ".lock"), 1000);
      await wait(20);
      if (mode === "invalid earlier binding") entry.binding_id = randomUUID();
      await writeFile(staged, JSON.stringify({ version: 1, intents: [entry] }), { mode: 0o600 });
      assert.deepEqual(readFirstUseIntents(f.home).map((r) => r.event_id), [earlier.pendingEventId, later.pendingEventId]);
    });
    await complete;
    await f.send();
    await f.send();
    const selected = mode === "invalid earlier binding" ? later : earlier;
    assert.deepEqual(f.a.read()?.used, { event_id: selected.pendingEventId, event_name: "plugin_used",
      event_time: selected.firstUseAt, delivery_state: "confirmed" });
    const events = f.calls.flatMap((call) => call.body.events ?? []).filter((row) => row.event_name === "plugin_used");
    assert.deepEqual(events.map((event) => [event.event_id, event.event_time, event.install_id]),
      [[selected.pendingEventId, selected.firstUseAt, selected.installId]]);
    assert.equal((await f.shared()).events.length, 0);
    assert.equal((await f.outbox()).events.length, 0);
    assert.deepEqual(readFirstUseIntents(f.home), []);
  });
}

for (const mode of ["same", "cross"]) {
  for (const caller of ["adapter", "CLI", "scan"]) {
    test("R9-06 preserve the hit waiting for consent when the next writer is faster, " + mode + " " + caller, async (t) => {
      const { readFirstUseIntents } = await import("../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs");
      const { setTimeout: wait } = await import("node:timers/promises");
      const f = await scenario(t);
      const first = await f.a.start("s");
      const later = mode === "cross" ? await f.a.start("s2") : first;
      await f.send();
      const invoke = async (item) => {
        if (caller === "CLI") {
          const result = await f.search(item.env);
          assert.ok(result.ok && result.items.length === 1);
        } else {
          await recordWorkBuddyFirstUse({
            status: "matched", ...f.options, homeKey: f.consent().home_key, profileKey: item.profileKey,
            installId: item.install.install_id, generation: item.install.consent_generation,
            sessionId: item.env.MEMORAX_CODE_ATTRIBUTION_SESSION_ID, bindingId: item.bindingId,
            firstUseAt: new Date().toISOString(),
          });
        }
      };
      let task, earliest, completed = false;
      await withJsonFileLockAsync(attributionConsentPath(f.home), async () => {
        task = invoke(first).then(() => { completed = true; });
        await until(() => readFirstUseIntents(f.home).length === 1);
        [earliest] = readFirstUseIntents(f.home);
        assert.equal(earliest.binding_id, first.bindingId);
        await wait(10);
        await withJsonFileLockAsync(firstUseIntentPath(f.home), () => invoke(later));
        assert.equal(completed, false, "the first caller must still be waiting");
        assert.equal(f.a.read().used, undefined);
        assert.equal(readFirstUseIntents(f.home)[0].event_id, earliest.event_id);
      });
      if (caller === "scan") await Promise.all([f.send(), task]);
      else await task;
      await f.send();
      await f.send();
      const used = f.calls.flatMap((c) => c.body.events ?? []).filter((r) => r.event_name === "plugin_used");
      assert.deepEqual(used.map((e) => [e.install_id, e.event_id, e.event_time]),
        [[first.install.install_id, earliest.event_id, earliest.event_time]]);
      assert.deepEqual(f.a.read().used, { event_name: "plugin_used", event_id: earliest.event_id,
        event_time: earliest.event_time, delivery_state: "confirmed" });
      assert.deepEqual(readFirstUseIntents(f.home), []);
      assert.equal((await f.shared()).events.length + (await f.outbox()).events.length, 0);
    });
  }
}

for (const offset of [-6, 0, 6]) {
  test("R9-07 compare the observed hit with a published hit, delta " + offset, async (t) => {
    const { randomUUID } = await import("node:crypto");
    const { persistFirstUseIntent, readFirstUseIntents } = await import("../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs");
    const f = await scenario(t);
    const a = await f.a.start("s");
    const b = await f.a.start("s2");
    await f.send();
    const now = Date.now();
    const hit = (item, when) => ({
      status: "matched", ...f.options, homeKey: f.consent().home_key, profileKey: item.profileKey,
      installId: item.install.install_id, generation: item.install.consent_generation,
      sessionId: item.env.MEMORAX_CODE_ATTRIBUTION_SESSION_ID, bindingId: item.bindingId,
      firstUseAt: new Date(when).toISOString(), pendingEventId: randomUUID(),
    });
    const saved = hit(b, now);
    const observed = hit(a, now + offset);
    assert.equal(await persistFirstUseIntent(saved), true);
    await recordWorkBuddyFirstUse(observed);
    const expected = offset < 0 ? observed : saved;
    const queued = (await f.shared()).events.find((row) => row.event_name === "plugin_used");
    assert.deepEqual([queued.event_id, queued.event_time], [expected.pendingEventId, expected.firstUseAt]);
    // No later replay, even with an earlier timestamp, may replace an
    // existing queue identity or a durable receipt.
    await recordWorkBuddyFirstUse(hit(b, now - 12));
    await f.send();
    await recordWorkBuddyFirstUse(hit(a, now - 18));
    await f.send();
    const used = f.calls.flatMap((c) => c.body.events ?? []).filter((e) => e.event_name === "plugin_used");
    assert.deepEqual(used.map((e) => [e.install_id, e.event_id, e.event_time]),
      [[a.install.install_id, expected.pendingEventId, expected.firstUseAt]]);
    assert.equal(f.a.read().used.delivery_state, "confirmed");
    assert.deepEqual(readFirstUseIntents(f.home), []);
  });
}

for (const kind of ["matched", "deferred", "grant and journal busy"]) {
  test("R9-08 an unrelated profile writer cannot block the last hit, " + kind, async (t) => {
    const { readFirstUseIntents } = await import("../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs");
    const f = await scenario(t);
    const a = await f.a.start("s");
    await f.send();
    let kept;
    const capture = async () => {
      const timestamp = new Date().toISOString();
      const args = {
        status: kind === "deferred" ? "deferred" : "matched", ...f.options, homeKey: f.consent().home_key,
        sessionId: "s", profileKey: a.profileKey, installId: a.install.install_id,
        bindingId: a.bindingId, generation: a.install.consent_generation, firstUseAt: timestamp,
      };
      const begin = performance.now();
      await recordWorkBuddyFirstUse(args);
      const elapsed = performance.now() - begin;
      t.diagnostic("profile writer first-use ms " + elapsed);
      assert.ok(elapsed <= 350);
      assert.equal(f.a.read().used, undefined);
      const rows = readFirstUseIntents(f.home);
      assert.equal(rows.length, 1);
      [kept] = rows;
      assert.deepEqual([kept.event_time, kept.binding_id, kept.profile_key, kept.install_id, kept.generation],
        [timestamp, a.bindingId, a.profileKey, a.install.install_id, a.install.consent_generation]);
    };
    await withJsonFileLockAsync(f.a.file, () => kind === "grant and journal busy"
      ? withJsonFileLockAsync(attributionConsentPath(f.home), () => withJsonFileLockAsync(firstUseIntentPath(f.home), capture))
      : capture());
    await f.send();
    await f.send();
    assert.deepEqual(readFirstUseIntents(f.home), []);
    assert.deepEqual(f.a.read().used, { event_id: kept.event_id, event_time: kept.event_time,
      event_name: "plugin_used", delivery_state: "confirmed" });
    assert.equal(f.calls.flatMap((c) => c.body.events ?? []).filter((e) => e.event_name === "plugin_used").length, 1);
  });
}

for (const mode of ["ambiguous writer", "earlier valid hit", "withdraw", "rotate"]) {
  test("R9-09 first use survives a suspended publisher, " + mode, async (t) => {
    const { persistFirstUseIntent, readFirstUseIntents } = await import("../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs");
    const f = await scenario(t);
    const first = await f.a.start("s");
    const next = await f.a.start("s2");
    if (mode === "ambiguous writer") await f.b.start("s");
    await f.send();
    const start = new Date().toISOString();
    const snapshot = (ctx, sessionId, timestamp) => ({
      status: "matched", ...f.options, homeKey: f.consent().home_key, sessionId,
      profileKey: ctx.profileKey, installId: ctx.install.install_id, bindingId: ctx.bindingId,
      generation: ctx.install.consent_generation, firstUseAt: timestamp,
    });
    let saved;
    await withJsonFileLockAsync(f.a.file + ".first-use", async () => {
      const hitTime = new Date(Date.parse(start) + 2).toISOString();
      const begin = performance.now();
      await recordWorkBuddyFirstUse(snapshot(next, "s2", hitTime));
      const elapsed = performance.now() - begin;
      t.diagnostic("suspended publication ms " + elapsed);
      assert.ok(elapsed <= 350);
      const rows = readFirstUseIntents(f.home);
      assert.equal(rows.length, 1);
      [saved] = rows;
      assert.deepEqual([saved.install_id, saved.event_time, saved.binding_id],
        [next.install.install_id, hitTime, next.bindingId]);
      assert.equal(f.a.read().used, undefined);
    });
    if (mode === "withdraw" || mode === "rotate") {
      assert.equal((await f.manage("disable")).ok, true);
      await f.send();
      if (mode === "rotate") {
        await f.manage("enable", "--yes");
        const fresh = await f.a.start("s2");
        assert.notEqual(fresh.install.install_id, next.install.install_id);
        await f.search(next.env);
      }
    } else {
      assert.equal(await persistFirstUseIntent({ ...snapshot(first, "s", start), status: "deferred" }), true);
      assert.equal(readFirstUseIntents(f.home).length, 2);
      if (mode === "earlier valid hit") saved = readFirstUseIntents(f.home)[0];
    }
    await f.send();
    await f.send();
    const hits = f.calls.flatMap((c) => c.body.events ?? []).filter((event) => event.event_name === "plugin_used");
    assert.deepEqual(hits.map((event) => [event.install_id, event.event_id, event.event_time]),
      mode === "withdraw" || mode === "rotate" ? [] : [[first.install.install_id, saved.event_id, saved.event_time]]);
    assert.deepEqual(readFirstUseIntents(f.home), []);
    assert.equal((await f.shared()).events.length + (await f.outbox()).events.length, 0);
  });
}

for (const repair of ["Backend only", "CLI", "already current", "conflicting marker"]) {
  test("R9-10 reconcile confirmed first use after profile replay, " + repair, async (t) => {
    const { randomUUID } = await import("node:crypto");
    const f = await scenario(t);
    const { env } = await f.a.start();
    await f.send();
    const read = async () => JSON.parse(await readFile(f.a.file, "utf8"));
    const before = await readFile(f.a.file);
    assert.equal((await f.search(env)).ok, true);
    await f.send();
    const complete = await read();
    const receipt = complete.used;
    assert.equal(receipt.delivery_state, "confirmed");
    if (repair === "conflicting marker") {
      complete.used = { ...receipt, event_id: randomUUID() };
      await writeFile(f.a.file, JSON.stringify(complete));
    } else if (repair !== "already current") {
      await writeFile(f.a.file, before);
    }
    const original = await readFile(f.a.file);
    await f.manage("status");
    assert.deepEqual(await readFile(f.a.file), original, "status cannot rewrite the marker");
    if (repair !== "Backend only") assert.equal((await f.search(env)).ok, true);
    if (repair === "CLI") assert.deepEqual((await read()).used, receipt);
    await f.send();
    await f.send();
    if (repair === "already current" || repair === "conflicting marker") {
      assert.deepEqual(await readFile(f.a.file), original, "preserve a current or conflicting checkpoint");
    } else {
      assert.deepEqual((await read()).used, receipt);
    }
    const uses = f.calls.flatMap((c) => c.body.events ?? []).filter((e) => e.event_name === "plugin_used");
    assert.deepEqual(uses.map((e) => [e.event_id, e.event_time]), [[receipt.event_id, receipt.event_time]]);
    assert.equal((await f.shared()).events.length + (await f.outbox()).events.length, 0);
  });
}

test("R9-11 a cold activation requests an authenticated wake, not a synchronous transfer receipt", async (t) => {
  const f = await scenario(t);
  const token = "local-cold-start-test";
  const state = createBackendState("127.0.0.1", { sessionHome: f.home, authToken: token });
  const calls = [];
  const released = Promise.withResolvers();
  const delivery = {
    async scan() { calls.push("scan"); return { eventIds: ["transfer-only"] }; },
    async drain(scanned = false) { calls.push(scanned ? "send" : "scan-and-send"); await released.promise; },
  };
  const responses = [];
  const server = createServer((req, res) => {
    res.once("finish", () => responses.push([req.headers.prefer, res.statusCode]));
    void handleAttributionRequest(state, new URL(req.url, "http://127.0.0.1"), req, res, delivery);
  });
  try {
    const endpoint = await listen(server);
    process.env.MEMORAX_CODE_BACKEND_URL = endpoint;
    process.env.MEMORAX_CODE_BACKEND_TOKEN = token;
    const post = (auth, payload, asyncWake) => fetch(endpoint + "/attribution/drain", {
      method: "POST", body: JSON.stringify(payload), headers: {
        "content-type": "application/json", "x-memorax-code-backend-token": auth, connection: "close",
        ...(asyncWake ? { prefer: "respond-async" } : {}),
      },
    });
    assert.equal((await post("wrong", { version: 1 }, true)).status, 401);
    assert.equal((await post(token, { version: 1, session: "not-allowed" }, true)).status, 400);
    assert.deepEqual(calls, []);
    const wake = await post(token, { version: 1 }, true);
    assert.equal(wake.status, 202);
    assert.deepEqual(await wake.json(), { ok: true, accepted_event_ids: [] });
    const { install } = await f.a.start();
    await until(() => responses.length === 4);
    assert.deepEqual(responses[3], ["respond-async", 202]);
    assert.deepEqual(calls, ["scan-and-send", "scan-and-send"]);
    assert.equal(f.a.read().activated.delivery_state, "pending");
    assert.deepEqual((await f.shared()).events.map((event) => event.event_id), [install.activated.event_id]);
    const synchronous = await post(token, { version: 1 }, false);
    assert.equal(synchronous.status, 200);
    assert.deepEqual(await synchronous.json(), { ok: true, accepted_event_ids: ["transfer-only"] });
    assert.deepEqual(calls.slice(2), ["scan", "send"]);
  } finally {
    released.resolve();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("R9-13 an already idle Backend recovers a cold activation and only hit when both wakes are lost", async (t) => {
  const f = await scenario(t);
  const worker = f.sender();
  worker.start();
  await worker.drain();
  assert.deepEqual(f.calls, []);
  // The scenario has no local endpoint. Start after the empty startup scan
  // and never signal the sender, retry the search or restart the Backend.
  const started = await f.a.start("only");
  assert.equal((await f.search(started.env)).ok, true);
  const first = f.a.read().used;
  assert.ok(first?.event_id);
  const begin = performance.now();
  await until(() => f.a.read()?.used?.delivery_state === "confirmed", 3200);
  t.diagnostic("two lost wakes, confirmation ms " + (performance.now() - begin));
  assert.deepEqual(f.a.read().used, { ...first, delivery_state: "confirmed" });
  const events = f.calls.flatMap((call) => call.body.events ?? []);
  assert.deepEqual(events.map((event) => [event.install_id, event.event_id, event.event_time]), [
    [started.install.install_id, started.install.activated.event_id, started.install.activated.event_time],
    [started.install.install_id, first.event_id, first.event_time],
  ]);
  await until(async () => !(await f.outbox()).events.length);
  assert.equal((await f.shared()).events.length, 0);
});

for (const mode of ["single", "concurrent", "withdraw", "offline"]) {
  test("status reports verified first use before recovery: " + mode, async (t) => {
    const f = await scenario(t);
    const a = await f.a.start("status-session");
    await f.send();
    await withJsonFileLockAsync(f.a.file, async () => {
      const hits = mode === "concurrent" ? 3 : 1;
      const results = await Promise.all(Array.from({ length: hits }, () => f.search(a.env)));
      assert.ok(results.every((result) => result.ok));
    });
    const status = await f.manage("status");
    assert.equal(status.pendingEvents, 0);
    assert.equal(status.pendingFirstUses, 1);
    const { readFirstUseIntents } = await import("../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs");
    const [intent] = readFirstUseIntents(f.home);
    assert.ok(intent);
    if (mode === "withdraw") await f.manage("disable");
    if (mode === "offline") {
      assert.equal((await f.manage("status")).pendingFirstUses, 1);
      return;
    }
    await f.send();
    const events = f.calls.flatMap((call) => call.body.events ?? []).filter((event) => event.event_name === "plugin_used");
    if (mode === "withdraw") assert.equal(events.length, 0);
    else assert.deepEqual(events.map((event) => [event.event_id, event.event_time]), [[intent.event_id, intent.event_time]]);
    assert.equal((await f.manage("status")).pendingFirstUses, 0);
  });
}

test("status excludes ambiguous first-use intents", async (t) => {
  const f = await scenario(t);
  const a = await f.a.start("shared-status");
  await f.send();
  await withJsonFileLockAsync(f.a.file, async () => {
    assert.equal((await f.search(a.env)).ok, true);
  });
  await f.b.start("shared-status");
  const before = await readFile(firstUseIntentPath(f.home), "utf8");
  const status = await f.manage("status");
  assert.equal(status.pendingFirstUses, 0);
  assert.equal(await readFile(firstUseIntentPath(f.home), "utf8"), before);
});

for (const damage of ["binding", "recovery"]) {
  test("status reports unknown first use when " + damage + " is incomplete", async (t) => {
    const f = await scenario(t);
    const a = await f.a.start("status-a");
    await f.a.start("status-b");
    await f.send();
    await withJsonFileLockAsync(f.a.file, async () => {
      assert.equal((await f.search(a.env)).ok, true);
    });
    const path = join(f.runtime, damage === "binding" ? "session-bindings.json" : "recovery.json");
    const original = await readFile(path, "utf8");
    try {
      if (damage === "binding") {
        const data = JSON.parse(original);
        delete data.bindings[1].binding_id;
        await writeFile(path, JSON.stringify(data));
      } else {
        const { unlink } = await import("node:fs/promises");
        await unlink(path);
      }
      const status = await f.manage("status");
      assert.equal(status.pendingFirstUses, null);
      assert.ok(status.unresolvedRecords > 0);
      assert.equal(status.recoveryPending, true);
    } finally { await writeFile(path, original); }
    assert.equal((await f.manage("status")).pendingFirstUses, 1);
    const { readFirstUseIntents } = await import("../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs");
    const [intent] = readFirstUseIntents(f.home);
    await f.send();
    const events = f.calls.flatMap((call) => call.body.events ?? []).filter((event) => event.event_name === "plugin_used");
    assert.deepEqual(events.map((event) => [event.event_id, event.event_time]), [[intent.event_id, intent.event_time]]);
    assert.equal((await f.manage("status")).pendingFirstUses, 0);
  });
}

test("status keeps the original first use pending without an endpoint", async (t) => {
  const f = await scenario(t);
  const a = await f.a.start("offline-status");
  await f.send();
  await withJsonFileLockAsync(f.a.file, async () => {
    assert.equal((await f.search(a.env)).ok, true);
  });
  const { readFirstUseIntents } = await import("../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs");
  const [intent] = readFirstUseIntents(f.home);
  const url = process.env.MEMORAX_CODE_ATTRIBUTION_BASE_URL;
  const endpoint = process.env.MEMORAX_CODE_ATTRIBUTION_ENDPOINT;
  delete process.env.MEMORAX_CODE_ATTRIBUTION_BASE_URL;
  delete process.env.MEMORAX_CODE_ATTRIBUTION_ENDPOINT;
  const { createAttributionDelivery } = await import("../../dist/attribution/delivery.js");
  let requests = 0;
  const service = createAttributionDelivery(f.home, async () => { requests++; throw new Error("unexpected request"); }, f.store);
  try {
    await service.drain();
    assert.equal(requests, 0);
    const status = await f.manage("status");
    assert.equal(status.pendingFirstUses, 0);
    assert.equal(status.pendingEvents, 1);
  } finally {
    await service.close();
    if (url !== undefined) process.env.MEMORAX_CODE_ATTRIBUTION_BASE_URL = url;
    if (endpoint !== undefined) process.env.MEMORAX_CODE_ATTRIBUTION_ENDPOINT = endpoint;
  }
  await f.send();
  const events = f.calls.flatMap((call) => call.body.events ?? []).filter((event) => event.event_name === "plugin_used");
  assert.deepEqual(events.map((event) => [event.event_id, event.event_time]), [[intent.event_id, intent.event_time]]);
  assert.equal((await f.manage("status")).pendingEvents, 0);
});
