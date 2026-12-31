import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { disableAttributionConsent, readAttributionConsent, setAttributionConsent } from "../../../memorax-code-adapter-common/src/attribution/consent.mjs";
import { queueRevocations } from "../../dist/attribution/revocations.js";
import { enqueueAttribution, readAttributionQueue, transferAttributionQueue } from "../../../memorax-code-adapter-common/src/attribution/event-queue.mjs";
import { createAttributionEvent, ensureAttributionInstall, markFirstAttributionUse, readAttributionInstall, updateAttributionInstall } from "../../../memorax-code-adapter-common/src/attribution/install-identity.mjs";
import { createAttributionCredentialStore } from "../../../memorax-code-adapter-common/src/credentials/attribution-credential-store.mjs";
import { runAttributionCli } from "../../dist/attribution/cli.js";
import { createAttributionDelivery } from "../../dist/attribution/delivery.js";
import { drainAttributionQueue, readAttributionOutbox, updateAttributionOutbox } from "../../dist/attribution/event-queue.js";

async function pendingFixture(t) {
  const home = await mkdtemp(join(tmpdir(), "memorax-delivery-"));
  const oldEndpoint = process.env.MEMORAX_CODE_ATTRIBUTION_ENDPOINT;
  const oldBase = process.env.MEMORAX_CODE_ATTRIBUTION_BASE_URL;
  delete process.env.MEMORAX_CODE_ATTRIBUTION_BASE_URL;
  delete process.env.MEMORAX_CODE_ATTRIBUTION_ENDPOINT;
  t.after(async () => {
    if (oldBase === undefined) delete process.env.MEMORAX_CODE_ATTRIBUTION_BASE_URL;
    else process.env.MEMORAX_CODE_ATTRIBUTION_BASE_URL = oldBase;
    if (oldEndpoint === undefined) delete process.env.MEMORAX_CODE_ATTRIBUTION_ENDPOINT;
    else process.env.MEMORAX_CODE_ATTRIBUTION_ENDPOINT = oldEndpoint;
    await rm(home, { recursive: true, force: true });
  });
  let value = null;
  const backend = {
    async load() { return value; },
    async save(next) { value = next; },
    async delete() { const existed = value !== null; value = null; return existed; },
  };
  await mkdir(join(home, ".codebuddy-plugin"));
  await writeFile(join(home, ".codebuddy-plugin", "plugin.json"), JSON.stringify({ version: "2.3.4" }));
  const options = { memoraxCodeHome: home };
  await setAttributionConsent(true, options);
  const { profileKey } = await ensureAttributionInstall({ ...options, pluginRoot: home, workBuddyHome: home, credentialBackend: backend });
  const profile = { ...options, profileKey };
  const install = await updateAttributionInstall(profile, markFirstAttributionUse);
  const { install_id, utm_source, plugin_version } = install;
  const installation = { install_id, utm_source, plugin_version, profile_key: profileKey };
  const events = ["plugin_activated", "plugin_used"].map((name) => createAttributionEvent(install, name));
  return { home, options, profile, events, backend, install_id, installation };
}

async function fixture(t) {
  const { home, options, profile, events, backend, install_id, installation } = await pendingFixture(t);
  for (const event of events) await enqueueAttribution({ ...options, installation, event });
  const receipt = await drainAttributionQueue(home);
  assert.deepEqual(receipt.eventIds, events.map((e) => e.event_id));
  assert.deepEqual((await readAttributionQueue(options)).events, []);
  assert.equal(readAttributionInstall(profile).activated.delivery_state, "backend_owned");
  assert.deepEqual((await readAttributionOutbox(home)).events, events);
  const requests = [];
  async function send(respond) {
    process.env.MEMORAX_CODE_ATTRIBUTION_ENDPOINT = "https://attribution.invalid";
    const delivery = createAttributionDelivery(home, async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ path: url.pathname, body, authenticated: init.headers.authorization === "Bearer " + await backend.load() });
      return Response.json(await respond(url.pathname, body));
    }, (config) => createAttributionCredentialStore({ ...config, backend }));
    try { await delivery.drain(); } finally { await delivery.close(); }
  }
  return { home, profile, events, send, requests, backend, install_id, installation };
}

test("a restart restores missing pending events durably before a failed handoff and concurrent retry", async (t) => {
  const f = await pendingFixture(t);
  assert.deepEqual((await readAttributionQueue(f.profile)).events, []);
  await assert.rejects(transferAttributionQueue({ ...f.profile, persist: async () => {
    throw new Error("handoff interrupted");
  } }), /handoff interrupted/);
  assert.deepEqual((await readAttributionQueue(f.profile)).events, f.events);
  const receipts = await Promise.all([drainAttributionQueue(f.home), drainAttributionQueue(f.home)]);
  assert.deepEqual(receipts.flatMap((receipt) => receipt.eventIds), f.events.map((event) => event.event_id));
  assert.deepEqual((await readAttributionOutbox(f.home)).events, f.events);
  assert.equal(readAttributionInstall(f.profile).used.delivery_state, "backend_owned");
  assert.deepEqual((await readAttributionQueue(f.profile)).events, []);
});

test("recovery never reconstructs events after withdrawal or consent renewal", async (t) => {
  const f = await pendingFixture(t);
  await runAttributionCli(["disable"], f.home);
  assert.deepEqual((await drainAttributionQueue(f.home)).eventIds, []);
  await runAttributionCli(["enable", "--yes"], f.home);
  assert.deepEqual((await drainAttributionQueue(f.home)).eventIds, []);
  assert.deepEqual((await readAttributionOutbox(f.home)).events, []);
  assert.deepEqual((await readAttributionQueue(f.profile)).events, []);
});

test("durable handoff, lost receipt and partial acknowledgement preserve original event IDs and times", async (t) => {
  const f = await fixture(t);
  await f.send((path) => {
    if (path === "/v1/events") throw new Error("offline");
    return { ok: true };
  });
  assert.deepEqual((await readAttributionOutbox(f.home)).events, f.events);
  await f.send(() => ({ ok: true, confirmed_event_ids: [f.events[0].event_id, "unknown"] }));
  assert.deepEqual((await readAttributionOutbox(f.home)).events, [f.events[1]]);
  assert.equal(readAttributionInstall(f.profile).activated.delivery_state, "confirmed");
  await f.send(() => ({ ok: true, confirmed_event_ids: [f.events[1].event_id] }));
  assert.deepEqual((await readAttributionOutbox(f.home)).events, []);
  assert.equal(readAttributionInstall(f.profile).used.delivery_state, "confirmed");
  assert.deepEqual((await drainAttributionQueue(f.home)).eventIds, []);
  assert.deepEqual(f.requests[0].body, { install_id: f.install_id, utm_source: "workbuddy", plugin_version: "2.3.4" });
  assert.ok(f.requests.every((r) => r.authenticated));
  assert.deepEqual(f.requests.filter((r) => r.path === "/v1/events").map((r) => r.body.events), [f.events, f.events, [f.events[1]]]);
});

test("disable clears both queues, retries offline revocation and cleans up on confirmation", async (t) => {
  const f = await fixture(t);
  await runAttributionCli(["disable"], f.home);
  assert.deepEqual((await readAttributionQueue(f.profile)).events, []);
  assert.deepEqual((await readAttributionOutbox(f.home)).events, []);
  await f.send(() => { throw new Error("offline"); });
  assert.deepEqual((await readAttributionOutbox(f.home)).revocations, [f.install_id]);
  assert.ok(await f.backend.load());
  await f.send(() => ({ ok: true }));
  assert.deepEqual(f.requests.map((r) => r.path), ["/v1/installations/revoke", "/v1/installations/revoke"]);
  assert.equal(await f.backend.load(), null);
  assert.deepEqual(readAttributionConsent(f.profile).revocations, []);
  const outbox = await readAttributionOutbox(f.home);
  assert.deepEqual(outbox.revocations, []);
  assert.deepEqual(outbox.confirmed_revocations, []);
  delete process.env.MEMORAX_CODE_ATTRIBUTION_ENDPOINT;
  assert.equal((await runAttributionCli(["disable"], f.home)).pendingRevocations, 0);
});

test("restart after a durable revoke receipt finishes credential cleanup locally", async (t) => {
  const f = await fixture(t);
  await runAttributionCli(["disable"], f.home);
  // Create a genuine durable receipt, then interrupt deletion. A bare ID
  // inserted into an outbox is not a valid fixture for remote confirmation.
  const remove = f.backend.delete;
  f.backend.delete = async () => { throw new Error("interrupted after receipt"); };
  await f.send(() => ({ ok: true }));
  assert.deepEqual(f.requests.map((r) => r.path), ["/v1/installations/revoke"]);
  assert.deepEqual((await readAttributionOutbox(f.home)).confirmed_revocations, [f.install_id]);
  assert.ok(await f.backend.load());
  f.requests.length = 0;
  f.backend.delete = remove;
  await f.send(() => { throw new Error("unexpected request"); });
  assert.deepEqual(f.requests, []);
  assert.equal(await f.backend.load(), null);
  assert.deepEqual((await readAttributionOutbox(f.home)).revocations, []);
});

test("extra outbox fields cannot reach the attribution endpoint", async (t) => {
  const f = await fixture(t);
  await updateAttributionOutbox(f.home, (current) => ({ ...current, events: [{ ...f.events[0], query: "private" }] }));
  await f.send(() => ({ ok: true }));
  assert.deepEqual(f.requests, []);
});

test("recovery completes interrupted disable before re-enabling collection", async (t) => {
  const f = await fixture(t);
  await assert.rejects(disableAttributionConsent(f.profile, () => [f.install_id], async () => {
    throw new Error("interrupted cleanup");
  }), /interrupted cleanup/);
  const status = await runAttributionCli(["status"], f.home);
  assert.equal(status.enabled, false);
  assert.equal(status.pendingRevocations, 1);
  await queueRevocations(f.home);
  assert.equal(readAttributionInstall(f.profile), null);
  assert.deepEqual((await readAttributionOutbox(f.home)).events, []);
  await runAttributionCli(["enable", "--yes"], f.home);
  await assert.rejects(enqueueAttribution({ ...f.profile, installation: f.installation, event: f.events[0] }), /revoked|Stale/);
  assert.equal((await runAttributionCli(["status"], f.home)).pendingRevocations, 1);
});

test("disable can complete during registration and blocks a late event submission", async (t) => {
  const f = await fixture(t);
  const started = Promise.withResolvers();
  const registration = Promise.withResolvers();
  const pending = f.send(async () => {
    started.resolve();
    return registration.promise;
  });
  await started.promise;
  try {
    assert.equal((await runAttributionCli(["disable"], f.home)).enabled, false);
  } finally {
    registration.resolve({ ok: true });
    await pending;
  }
  assert.deepEqual(f.requests.map((r) => r.path), ["/v1/installations"]);
  assert.equal(readAttributionInstall(f.profile), null);
  assert.deepEqual((await readAttributionOutbox(f.home)).events, []);
});

test("pairing uses only the registered profile and discards invalid and revoked links", async (t) => {
  const f = await fixture(t);
  await f.send(() => ({ ok: true, confirmed_event_ids: f.events.map((e) => e.event_id) }));
  process.env.MEMORAX_CODE_ATTRIBUTION_BASE_URL = "https://attribution.invalid/api";
  const previous = process.env.MEMORAX_CODE_ATTRIBUTION_PAIR_URL;
  process.env.MEMORAX_CODE_ATTRIBUTION_PAIR_URL = "https://account.invalid/confirm/";
  t.after(() => {
    if (previous === undefined) delete process.env.MEMORAX_CODE_ATTRIBUTION_PAIR_URL;
    else process.env.MEMORAX_CODE_ATTRIBUTION_PAIR_URL = previous;
  });
  const link = "https://account.invalid/confirm/0123456789abcdef0123456789abcdef";
  let authorizationUrl = link;
  let withdraw = false;
  const delivery = createAttributionDelivery(f.home, async (url, init) => {
    assert.equal(url.pathname, "/api/v1/pairing-sessions");
    assert.deepEqual(JSON.parse(init.body), { install_id: f.install_id });
    assert.equal(init.headers.authorization, "Bearer " + await f.backend.load());
    if (withdraw) await runAttributionCli(["disable"], f.home);
    return Response.json({ ok: true, authorization_url: authorizationUrl });
  }, (options) => createAttributionCredentialStore({ ...options, backend: f.backend }));
  t.after(() => delivery.close());
  await assert.rejects(delivery.pair("a".repeat(64)), /Activate WorkBuddy/);
  assert.equal(await delivery.pair(f.profile.profileKey), link);
  authorizationUrl = "http://account.invalid/confirm";
  await assert.rejects(delivery.pair(f.profile.profileKey), /Invalid pairing/);
  authorizationUrl = link;
  withdraw = true;
  await assert.rejects(delivery.pair(f.profile.profileKey), /Activate WorkBuddy/);
});
