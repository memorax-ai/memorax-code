import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { updateAttributionOutbox } from "../../dist/attribution/event-queue.js";
import { goodLink, scenario } from "./review-support.mjs";

test("P0-01 a valid prior-generation binding corroborates an outbox when the pre-roster profile disappears", async (t) => {
  const f = await scenario(t);
  const { install } = await f.a.start();
  await f.drain();
  const path = join(f.runtime, "consent.json");
  const consent = JSON.parse(await readFile(path, "utf8"));
  delete consent.instances;
  await writeFile(path, JSON.stringify(consent));
  const binding = { client: "workbuddy", session_id: "s", install_id: install.install_id, profile_key: f.a.profileKey };
  binding.key = createHash("sha256").update(["workbuddy", "s", f.a.profileKey].join("\0")).digest("hex");
  await writeFile(join(f.runtime, "session-bindings.json"), JSON.stringify({ version: 1, bindings: [binding] }));
  await rm(f.a.file);
  const result = await f.manage("disable");
  assert.equal(result.pendingRevocations, 1);
  await f.send();
  assert.deepEqual(f.calls.map((c) => c.path), ["/v1/installations/revoke"]);
  assert.equal(f.vault.size, 0);
});

test("P0-01 an isolated unverified ID is retained for recovery, never used as deletion authority", async (t) => {
  const f = await scenario(t);
  const fake = randomUUID();
  await updateAttributionOutbox(f.home, (current) => ({
    ...current, confirmed_revocations: [fake], revocations: [fake],
  }));
  const status = await f.manage("disable");
  assert.equal(status.cleanupPending, true);
  assert.equal(status.unresolvedRecords, 1);
  assert.equal(status.pendingRevocations, 0);
  let access = 0;
  const sender = f.sender(undefined, () => { access++; throw new Error("unverified credential access"); });
  await sender.drain();
  assert.equal(access, 0);
  assert.deepEqual(f.calls, []);
});

test("P1-09 unavailable storage, unknown registration and 401 never rotate a credential", async (t) => {
  const f = await scenario(t);
  const { install } = await f.a.start();
  await f.drain();
  const initial = f.vault.get("a");
  const load = f.a.backend.load;
  f.a.backend.load = async () => { throw new Error("temporary vault outage"); };
  await f.send();
  assert.deepEqual((await f.manage("status")).credentialIssueTypes, ["unavailable"]);
  assert.equal(f.calls.length, 0);
  f.a.backend.load = load;
  let reused = true;
  let phase = "lost";
  const immutable = (path, body, init) => {
    reused &&= init.headers.authorization === "Bearer " + initial;
    if (phase === "lost") throw new Error("registration response lost");
    if (phase === "rejected") return Response.json({ ok: false }, { status: 401 });
  };
  await f.send(immutable);
  assert.equal((await f.manage("status")).registrationUnconfirmed, 1);
  assert.equal((await f.a.start()).install.install_id, install.install_id);
  assert.ok(f.vault.get("a") === initial);
  phase = "rejected";
  await f.send(immutable);
  assert.deepEqual((await f.manage("status")).credentialIssueTypes, ["rejected"]);
  assert.equal((await f.outbox()).events.length, 1);
  phase = "recovered";
  await f.send(immutable);
  assert.equal((await f.manage("status")).registrationUnconfirmed, 0);
  assert.equal((await f.manage("status")).credentialIssues, 0);
  assert.equal(f.a.read().activated.delivery_state, "confirmed");
  await f.manage("disable");
  phase = "rejected";
  await f.send(immutable);
  assert.equal((await f.manage("status")).pendingRevocations, 1);
  assert.deepEqual((await f.manage("status")).credentialIssueTypes, ["rejected"]);
  assert.ok(f.vault.get("a") === initial);
  phase = "recovered";
  await f.send(immutable);
  assert.equal(f.vault.size, 0);
  assert.ok(reused);
});

for (const after of [false, true]) {
  test("P1-09 restart " + (after ? "after" : "before") + " secure delete finishes without another remote request", async (t) => {
    const f = await scenario(t);
    await f.a.start();
    await f.manage("disable");
    const remove = f.a.backend.delete;
    f.a.backend.delete = async () => {
      if (after) await remove();
      throw new Error("interrupted secure delete");
    };
    await f.send();
    assert.equal((await f.manage("status")).pendingRevocations, 1);
    assert.equal(f.vault.has("a"), !after);
    f.a.backend.delete = remove;
    await f.send();
    assert.deepEqual(f.calls.map((call) => call.path), ["/v1/installations/revoke"]);
    assert.equal(f.vault.size, 0);
    assert.equal((await f.manage("status")).pendingRevocations, 0);
    assert.deepEqual((await f.outbox()).confirmed_revocations, []);
  });
}

for (const phase of ["installations", "events", "pairing-sessions"]) {
  test("P1-01 P1-05 revoke and renew while " + phase + " is in flight", async (t) => {
    const f = await scenario(t);
    const { install } = await f.a.start();
    await f.drain();
    if (phase === "pairing-sessions") await f.send();
    f.calls.length = 0;
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    const sender = f.sender(async (path) => {
      if (path === "/v1/" + phase) {
        started.resolve();
        return response.promise;
      }
    });
    const pair = phase === "pairing-sessions";
    const pending = pair ? assert.rejects(sender.pair(f.a.profileKey)) : sender.drain();
    await started.promise;
    let next;
    try {
      await f.manage("disable");
      await f.manage("enable", "--yes");
      next = (await f.a.start()).install;
    } finally {
      response.resolve({ ok: true, confirmed_event_ids: [install.activated.event_id], authorization_url: goodLink });
      await pending;
    }
    assert.notEqual(next.install_id, install.install_id);
    assert.equal(f.a.read().install_id, next.install_id);
    assert.equal(f.a.read().activated.delivery_state, "pending");
    assert.deepEqual((await f.shared()).events.map((e) => e.event_id), [next.activated.event_id]);
    assert.equal((await f.manage("status")).pendingRevocations, 1);
    if (phase === "installations") assert.deepEqual(f.calls.map((call) => call.path), ["/v1/installations"]);
    await f.send();
    assert.equal(f.vault.size, 1);
    assert.equal(f.a.read().activated.delivery_state, "confirmed");
    assert.equal((await f.manage("status")).pendingRevocations, 0);
  });
}

test("P0-01 P1-01 startup completes an old durable stop even without cleanup_pending", async (t) => {
  const f = await scenario(t);
  const { install, env } = await f.a.start();
  await f.drain();
  await f.search(env);
  const { version, generation, updatedAt } = f.consent();
  await writeFile(join(f.runtime, "consent.json"), JSON.stringify({
    version, generation, updatedAt, enabled: false,
    revocations: [{ install_id: install.install_id, queued_at: new Date().toISOString() }],
  }));
  await f.send();
  assert.equal(f.a.read(), null);
  assert.equal(f.vault.size, 0);
  assert.deepEqual((await f.shared()).events, []);
  assert.deepEqual((await f.outbox()).events, []);
  assert.deepEqual(f.calls.map((item) => item.path), ["/v1/installations/revoke"]);
});

test("P1-01 stale journal after confirmed deletion is removed without a credential operation", async (t) => {
  const f = await scenario(t);
  const { install } = await f.a.start();
  await f.manage("disable");
  await f.send();
  assert.equal(f.vault.size, 0);
  await updateAttributionOutbox(f.home, (current) => ({
    ...current, revocations: [install.install_id], confirmed_revocations: [install.install_id],
  }));
  let access = 0;
  const delivery = f.sender(undefined, () => { ++access; throw new Error("unexpected store access"); });
  await delivery.drain();
  assert.deepEqual((await f.outbox()).confirmed_revocations, []);
  assert.deepEqual((await f.outbox()).revocations, []);
  assert.equal(access, 0);
});
