import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { transferAttributionQueue } from "../../../memorax-code-adapter-common/src/attribution/event-queue.mjs";
import { scenario } from "./review-support.mjs";

const read = async (file) => JSON.parse(await readFile(file, "utf8"));
const put = (file, value) => writeFile(file, JSON.stringify(value));
const sent = (f) => f.calls.flatMap((r) => r.body.events ?? []);

for (const prior of ["shared", "backend_owned", "confirmed"]) {
  test("P1-08 conflicting event IDs across instances and sweeps, prior " + prior, async (t) => {
    const f = await scenario(t);
    const { install, env } = await f.a.start();
    if (prior === "backend_owned") await f.drain();
    if (prior === "confirmed") await f.send();
    await f.b.start("b");
    const b = f.b.read();
    const sharedFile = join(f.runtime, "outbox.json");
    const shared = await read(sharedFile);
    shared.events.find((row) => row.install_id === b.install_id).event_id = b.activated.event_id = install.activated.event_id;
    await put(f.b.file, b);
    await put(sharedFile, shared);
    if (prior === "confirmed") assert.equal((await f.search(env)).ok, true);
    for (let i = 0; i < 3; i++) await f.send();
    assert.equal(sent(f).filter((r) => r.event_id === install.activated.event_id).length, prior === "confirmed" ? 1 : 0);
    assert.notEqual(f.b.read().activated.delivery_state, "confirmed");
    if (prior === "confirmed") assert.equal(f.a.read().used.delivery_state, "confirmed");
    assert.notEqual((await f.manage("status")).pendingEvents, 0);
  });
}

for (const kind of ["dropped", "substituted", "legacy verified"]) {
  test("P1-08 partial acknowledgement requires exact profile, " + kind, async (t) => {
    const f = await scenario(t);
    const { install } = await f.a.start();
    const path = join(f.runtime, "outbox.json");
    if (kind !== "dropped") {
      const current = await read(path);
      delete current.installations[0].profile_key;
      await put(path, current);
      if (kind === "substituted") await rm(f.a.file);
    }
    const ack = await transferAttributionQueue({ ...f.options, persist(batch) {
      const row = { ...batch.installations[0] };
      if (kind === "dropped") delete row.profile_key;
      if (kind === "substituted") row.profile_key = f.b.profileKey;
      if (kind === "legacy verified") assert.equal(row.profile_key, f.a.profileKey);
      return { accepted: true, queue: { installations: [row], events: batch.events } };
    } });
    assert.deepEqual(ack.eventIds, kind === "legacy verified" ? [install.activated.event_id] : []);
    assert.equal((await f.shared()).events.length, kind === "legacy verified" ? 0 : 1);
  });
}

for (const loss of ["missing", "empty"]) {
  test("NEW-04 restore a " + loss + " owned outbox with original first-event IDs and times only once", async (t) => {
    const f = await scenario(t);
    const { env } = await f.a.start();
    await f.search(env);
    await f.drain();
    const wanted = (await f.outbox()).events;
    assert.equal(wanted.length, 2);
    const file = join(f.runtime, "backend-outbox.json");
    const drop = () => loss === "empty" ? put(file, { version: 1, installations: [], events: [], revocations: [] }) : rm(file, { force: true });
    await drop();
    await f.send();
    assert.deepEqual(sent(f), wanted);
    assert.equal((await f.manage("status")).pendingEvents, 0);
    await drop();
    await f.send();
    await f.manage("disable");
    await drop();
    await f.send();
    assert.deepEqual(sent(f), wanted);
    assert.equal(f.vault.size, 0);
  });
}

test("NEW-04 missing owned outbox without an identity reports unknown until recovery", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.drain();
  await rm(join(f.runtime, "backend-outbox.json"));
  await rm(f.a.file);
  await f.send();
  assert.equal((await f.manage("status")).pendingEvents, null);
  assert.equal(f.calls.length, 0);
});

for (const progress of ["backend_owned", "confirmed"]) {
  test("R3-02 profile rollback after " + progress + " retains one logical first use", async (t) => {
    const f = await scenario(t);
    const { env } = await f.a.start();
    await f.send();
    const previous = await readFile(f.a.file);
    assert.equal((await f.search(env)).ok, true);
    if (progress === "confirmed") await f.send();
    else await f.drain();
    const first = f.a.read().used;
    assert.equal(first.delivery_state, progress);
    assert.deepEqual((await f.shared()).events, []);
    await writeFile(f.a.file, previous);
    assert.equal((await f.search(env)).ok, true);
    for (let i = 0; i < 3; i++) await f.send();
    const uses = sent(f).filter((event) => event.event_name === "plugin_used");
    assert.deepEqual(uses.map(({ event_id, event_time }) => [event_id, event_time]), [[first.event_id, first.event_time]]);
    assert.deepEqual((await read(f.a.file)).used, { ...first, delivery_state: "confirmed" });
    assert.equal((await f.manage("status")).pendingEvents, 0);
    await f.manage("disable");
    for (const file of ["consent", "recovery"]) {
      assert.ok(!JSON.stringify(await read(join(f.runtime, file + ".json"))).includes(first.event_id));
    }
    await f.send();
    assert.equal((await f.search(env)).ok, true);
    assert.equal(sent(f).filter((event) => event.event_name === "plugin_used").length, 1);
    assert.equal(f.a.read(), null);
  });
}

for (const broken of ["missing", "mismatched", "contradictory"]) {
  test("R3-05 " + broken + " Backend installation for an owned use", async (t) => {
    const f = await scenario(t);
    const { env } = await f.a.start();
    await f.send();
    assert.equal((await f.search(env)).ok, true);
    await f.drain();
    const path = join(f.runtime, "backend-outbox.json");
    const batch = await read(path);
    const original = batch.events[0];
    assert.equal(original.event_name, "plugin_used");
    assert.equal(f.a.read().used.delivery_state, "backend_owned");
    const wrong = { ...batch.installations[0], profile_key: f.b.profileKey };
    const installations = broken === "missing" ? [] : broken === "mismatched" ? [wrong] : [batch.installations[0], wrong];
    await put(path, { ...batch, installations });
    await f.b.start("peer");
    for (let i = 0; i < 3; i++) await f.send();
    assert.equal(f.b.read().activated.delivery_state, "confirmed");
    const uses = () => sent(f).filter((row) => row.event_name === "plugin_used");
    if (broken !== "missing") {
      assert.deepEqual(uses(), []);
      const status = await f.manage("status");
      assert.ok(status.unresolvedRecords > 0);
      assert.notEqual(status.pendingEvents, 0);
      await put(path, batch);
      await f.send();
    }
    assert.deepEqual(uses(), [original]);
    assert.equal((await f.manage("status")).pendingEvents, 0);
    assert.equal((await f.manage("status")).unresolvedRecords, 0);
    assert.equal(f.a.read().used.delivery_state, "confirmed");
  });
}

test("R3-02 conflicting checkpoint is visible, blocks competing use and preserves healthy delivery", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await f.send();
  await f.search(env);
  await f.drain();
  const original = await read(f.a.file);
  const changed = { ...original, used: { ...original.used, event_id: original.activated.event_id } };
  await put(f.a.file, changed);
  assert.equal((await f.search(env)).ok, true);
  await f.b.start("second");
  await f.send();
  assert.equal(f.b.read().activated.delivery_state, "confirmed");
  assert.equal(sent(f).filter((row) => row.event_name === "plugin_used").length, 0);
  const blocked = await f.manage("status");
  assert.notEqual(blocked.pendingEvents, 0);
  assert.ok(blocked.unresolvedRecords > 0);
  await put(f.a.file, original);
  await f.send();
  assert.deepEqual(sent(f).filter((row) => row.event_name === "plugin_used").map((row) => row.event_id), [original.used.event_id]);
});

test("R3-02 a confirmed use conflicting with its independent checkpoint cannot appear healthy", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await f.send();
  await f.search(env);
  await f.send();
  const original = await read(f.a.file);
  await put(f.a.file, { ...original, used: { ...original.used, event_time: new Date(Date.now() + 2000).toISOString() } });
  assert.equal((await f.search(env)).ok, true);
  await f.send();
  const status = await f.manage("status");
  assert.equal(status.pendingEvents, null);
  assert.ok(status.unresolvedRecords > 0);
  assert.equal(sent(f).filter((row) => row.event_name === "plugin_used").length, 1);
  await f.manage("disable");
  await f.send();
  assert.equal(f.vault.size, 0);
});

test("P1-10 P2-01 reading a durable outbox preserves its recorded update time", async (t) => {
  const f = await scenario(t);
  const { updateAttributionOutbox } = await import("../../dist/attribution/event-queue.js");
  await f.a.start();
  await f.drain();
  const path = join(f.runtime, "backend-outbox.json");
  const older = { ...await read(path), updated_at: "2020-01-01T00:00:00.000Z" };
  await put(path, older);
  const before = await readFile(path);
  assert.deepEqual(await f.outbox(), older);
  assert.deepEqual(await f.outbox(), older);
  assert.deepEqual(await readFile(path), before);
  const result = await updateAttributionOutbox(f.home, (current) => ({ ...current, updated_at: older.updated_at }));
  assert.deepEqual(result, await read(path));
  assert.notEqual(result.updated_at, older.updated_at);
  assert.deepEqual(result.events, older.events);
});

for (const progress of ["pending", "backend_owned", "confirmed"]) {
  test("R4-01 a matching previous-format early use survives restart, " + progress, async (t) => {
    const f = await scenario(t);
    const { env } = await f.a.start();
    await f.send();
    await f.search(env);
    if (progress === "confirmed") await f.send();
    if (progress === "backend_owned") await f.drain();
    const profile = await read(f.a.file);
    const event_time = new Date(Date.parse(profile.activated.event_time) - 60000).toISOString();
    const { event_id, delivery_state } = profile.used;
    const file = join(f.runtime, "consent.json");
    const control = await read(file);
    control.instances[0].first_use = { event_id, event_time, delivery_state };
    await put(file, control);
    await put(f.a.file, { ...profile, used: { ...profile.used, event_time } });
    if (progress !== "confirmed") {
      const queue = join(f.runtime, progress === "pending" ? "outbox.json" : "backend-outbox.json");
      const snapshot = await read(queue);
      snapshot.events.find((row) => row.event_id === event_id).event_time = event_time;
      await put(queue, snapshot);
    }
    f.calls.length = 0;
    assert.equal((await f.manage("status")).pendingEvents, progress === "confirmed" ? 0 : 1);
    assert.equal((await f.search(env)).ok, true);
    await f.send();
    await f.send();
    assert.deepEqual(sent(f).map((event) => [event.event_id, event.event_time]),
      progress === "confirmed" ? [] : [[event_id, event_time]]);
    assert.deepEqual(f.a.read().used, { ...profile.used, event_time, delivery_state: "confirmed" });
    assert.equal((await f.manage("status")).pendingEvents, 0);
    await f.manage("disable");
    await f.send();
    assert.equal(f.vault.size, 0);
  });
}

test("R4-01 interrupted rollback-clock hit keeps the same use even when the profile write is lost", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await f.send();
  const before = await readFile(f.a.file);
  const RealDate = Date;
  const skewed = RealDate.now() - 60000;
  try {
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [skewed])); }
      static now() { return skewed; }
    };
    assert.equal((await f.search(env)).ok, true);
  } finally { globalThis.Date = RealDate; }
  const first = (await read(f.a.file)).used;
  assert.equal(first.event_time, new Date(skewed).toISOString());
  await writeFile(f.a.file, before);
  await rm(join(f.runtime, "outbox.json"));
  assert.equal((await f.manage("status")).pendingEvents, 1);
  await f.send();
  assert.equal((await f.search(env)).ok, true);
  await f.send();
  assert.deepEqual(sent(f).filter((e) => e.event_name === "plugin_used")
    .map((e) => [e.event_id, e.event_time]), [[first.event_id, first.event_time]]);
  assert.equal((await f.manage("status")).pendingEvents, 0);
  const original = await read(f.a.file);
  const file = join(f.runtime, "consent.json");
  const control = await read(file);
  for (const field of ["event_time", "event_id"]) {
    const activated = { ...original.activated, [field]: field === "event_time"
      ? new Date(Date.parse(original.activated.event_time) + 1).toISOString() : "11111111-1111-4111-8111-111111111111" };
    await put(f.a.file, { ...original, activated });
    assert.equal((await f.manage("status")).pendingEvents, null);
  }
  await put(f.a.file, original);
  control.instances[0].first_use.event_time = new Date(skewed - 1).toISOString();
  await put(file, control);
  await writeFile(f.a.file, before);
  assert.equal((await f.manage("status")).pendingEvents, null);
  await f.send();
  assert.equal(sent(f).filter((e) => e.event_name === "plugin_used").length, 1);
});

test("R4-01 a lone legacy early checkpoint is not a new first use or delivery authority", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await f.send();
  const primary = join(f.runtime, "consent.json");
  const control = await read(primary);
  control.instances[0].first_use = { event_id: "11111111-1111-4111-8111-111111111111",
    event_time: "2001-01-01T00:00:00.000Z", delivery_state: "pending" };
  await put(primary, control);
  assert.equal((await f.search(env)).ok, true);
  await f.send();
  const status = await f.manage("status");
  assert.equal(status.pendingEvents, null);
  assert.ok(status.unresolvedRecords > 0);
  assert.equal(sent(f).filter((e) => e.event_name === "plugin_used").length, 0);
  assert.equal((await read(f.a.file)).used, undefined);
});

test("R4-03 status counts an uncertain registration once without authorizing delivery", async (t) => {
  const f = await scenario(t);
  const { install } = await f.a.start();
  await f.send(() => new Response("", { status: 503 }));
  assert.equal(f.a.read().installation_status, "registration_pending");
  const mirror = join(f.runtime, "recovery.json");
  await rm(mirror);
  f.calls.length = 0;
  for (let i = 0; i < 2; i++) {
    const status = await f.manage("status");
    assert.deepEqual([status.enabled, status.recoveryPending, status.pendingEvents,
      status.registrationUnconfirmed, status.unresolvedRecords], [true, true, 1, 1, 0]);
    await assert.rejects(readFile(mirror), { code: "ENOENT" });
    assert.deepEqual(f.calls, []);
  }
  const { isActiveInstall } = await import("../../../memorax-code-adapter-common/src/attribution/install-identity.mjs");
  assert.equal(isActiveInstall(f.consent(), f.a.read()), false);
  await f.send();
  assert.deepEqual(sent(f).map((event) => [event.event_id, event.event_time]),
    [[install.activated.event_id, install.activated.event_time]]);
  assert.equal((await f.manage("status")).registrationUnconfirmed, 0);
});

for (const changed of ["install_id", "home_key", "consent_generation", "phase", "absent"]) {
  test("R4-03 an unverified roster cannot report zero pending, " + changed, async (t) => {
    const f = await scenario(t);
    await f.a.start();
    const profile = await read(f.a.file);
    await rm(join(f.runtime, "outbox.json"));
    await rm(join(f.runtime, "recovery.json"));
    if (changed === "absent") await rm(f.a.file);
    else if (changed === "phase") {
      const path = join(f.runtime, "consent.json");
      const state = await read(path);
      state.instances[0].phase = "reserved";
      await put(path, state);
    } else {
      const replacement = changed === "install_id" ? "11111111-1111-4111-8111-111111111111"
        : changed === "home_key" ? "a".repeat(64) : profile.consent_generation + 1;
      await put(f.a.file, { ...profile, [changed]: replacement });
    }
    const status = await f.manage("status");
    assert.equal(status.pendingEvents, null);
    assert.equal(status.registrationUnconfirmed, null);
    assert.ok(status.unresolvedRecords > 0);
    assert.deepEqual(f.calls, []);
  });
}

test("R4-01 reject invalid initial checkpoints before publishing any roster bytes", async (t) => {
  const f = await scenario(t);
  const { install } = await f.a.start();
  const { rememberAttributionUse, withAttributionConsentLock } =
    await import("../../../memorax-code-adapter-common/src/attribution/consent.mjs");
  const path = join(f.runtime, "consent.json");
  const before = await readFile(path);
  const marker = { event_name: "plugin_used", event_id: "11111111-1111-4111-8111-111111111111",
    event_time: install.activated.event_time, delivery_state: "pending" };
  for (const changes of [
    { event_id: install.activated.event_id }, { event_id: install.activated.event_id.toUpperCase() },
    { event_name: "plugin_activated" }, { event_id: "invalid" }, { delivery_state: "not-confirmed" },
    { event_time: "invalid" }, { event_time: "1999-01-01T00:00:00.000Z" },
  ]) {
    await assert.rejects(withAttributionConsentLock(f.options, () =>
      rememberAttributionUse(f.options, { ...install, used: { ...marker, ...changes } })));
    assert.deepEqual(await readFile(path), before);
  }
});

test("R4-03 status deduplicates three verified copies without granting transport rights", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  const { updateAttributionOutbox, inspectAttributionOutbox } = await import("../../dist/attribution/event-queue.js");
  const { validateAttributionBatch } = await import("../../dist/attribution/event-recorder.js");
  const current = await f.shared();
  await updateAttributionOutbox(f.home, (old) => ({ ...old, ...current }));
  await rm(join(f.runtime, "recovery.json"));
  const owned = await f.outbox();
  const status = await f.manage("status");
  assert.deepEqual([status.recoveryPending, status.pendingEvents, status.unresolvedRecords], [true, 1, 0]);
  await assert.rejects(validateAttributionBatch(f.home, owned));
  assert.deepEqual((await inspectAttributionOutbox(f.home, owned)).batches, []);
  assert.deepEqual((await f.drain()).eventIds, []);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.manage("status")).pendingEvents, 1);
  await f.send();
  assert.equal(sent(f).length, 1);
  assert.equal((await f.manage("status")).pendingEvents, 0);
});

for (const origin of ["outbox", "backend-outbox"]) {
  test("R4-03 unmatched " + origin + " rows are unknown, not a second first event", async (t) => {
    const f = await scenario(t);
    await f.a.start();
    if (origin === "backend-outbox") await f.drain();
    const path = join(f.runtime, origin + ".json");
    const queue = await read(path);
    await put(path, { ...queue, events: [{ ...queue.events[0], event_id: "11111111-1111-4111-8111-111111111111" }] });
    await rm(join(f.runtime, "recovery.json"));
    const status = await f.manage("status");
    assert.equal(status.pendingEvents, null);
    assert.ok(status.unresolvedRecords > 0);
    assert.deepEqual(f.calls, []);
    await put(path, queue);
    assert.equal((await f.manage("status")).pendingEvents, 1);
    await f.send();
    assert.equal(sent(f).length, 1);
  });
}

for (const broken of ["version", "profile", "contradiction", "missing"]) {
  test("R5-04 shared parent " + broken + " is reconciled without hiding a conflict", async (t) => {
    const f = await scenario(t);
    const { install } = await f.a.start();
    const file = join(f.runtime, "outbox.json");
    const batch = await read(file);
    const parent = batch.installations[0];
    const wrong = broken === "profile" ? { ...parent, profile_key: f.b.profileKey }
      : { ...parent, plugin_version: "9.9.9" };
    const parents = broken === "missing" ? [] : broken === "contradiction" ? [parent, wrong] : [wrong];
    await put(file, { ...batch, installations: parents });
    await f.b.start("other");
    const before = await readFile(file);
    await f.manage("status");
    assert.deepEqual(await readFile(file), before);
    assert.equal(f.calls.length, 0);
    for (let i = 0; i < 3; i++) await f.send();
    assert.equal(f.b.read().activated.delivery_state, "confirmed");
    if (broken !== "missing") {
      const status = await f.manage("status");
      assert.equal(status.pendingEvents, 1);
      assert.ok(status.unresolvedRecords >= 1);
      assert.deepEqual((await f.shared()).installations, parents);
      assert.equal(sent(f).some((e) => e.install_id === install.install_id), false);
      await put(file, batch);
      await f.send();
    }
    assert.deepEqual(sent(f).filter((e) => e.install_id === install.install_id), batch.events);
    assert.deepEqual((await f.shared()).events, []);
    const status = await f.manage("status");
    assert.deepEqual([status.pendingEvents, status.unresolvedRecords], [0, 0]);
  });
}

for (const place of ["outbox", "backend-outbox", "both"]) {
  test("R5-05 confirmed " + place + " replay does not submit or read a credential again", async (t) => {
    const f = await scenario(t);
    const { env } = await f.a.start();
    await f.search(env);
    const shared = await read(join(f.runtime, "outbox.json"));
    await f.drain();
    const owned = await read(join(f.runtime, "backend-outbox.json"));
    await f.send();
    assert.equal(f.a.read().used.delivery_state, "confirmed");
    assert.deepEqual(sent(f), shared.events);
    const count = f.calls.length;
    if (place !== "backend-outbox") await put(join(f.runtime, "outbox.json"), shared);
    if (place !== "outbox") await put(join(f.runtime, "backend-outbox.json"), owned);
    let reads = 0;
    const service = f.sender(undefined, (options) => { reads++; return f.store(options); });
    await service.drain();
    await service.close();
    await f.send();
    assert.deepEqual([reads, f.calls.length], [0, count]);
    assert.deepEqual((await f.shared()).events, []);
    assert.deepEqual((await f.outbox()).events, []);
    assert.equal((await f.manage("status")).pendingEvents, 0);
  });
}

test("R5-05 a mixed replay cleans only the exact confirmation and preserves a conflicting timestamp", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await f.search(env);
  await f.drain();
  const file = join(f.runtime, "backend-outbox.json");
  const original = await read(file);
  const [activation, usage] = original.events;
  await f.send(() => ({ ok: true, confirmed_event_ids: [activation.event_id] }));
  const conflict = { ...activation, event_time: new Date(Date.parse(activation.event_time) + 1).toISOString() };
  await put(file, { ...original, events: [conflict, usage] });
  await f.send();
  assert.deepEqual((await f.outbox()).events, [conflict, usage]);
  assert.ok((await f.manage("status")).unresolvedRecords > 0);
  await put(file, original);
  await f.send();
  assert.deepEqual(sent(f), [activation, usage, usage]);
  assert.equal(f.a.read().used.delivery_state, "confirmed");
  assert.deepEqual((await f.outbox()).events, []);
});

for (const early of [false, true]) {
  test("R5-07 verify old paired " + (early ? "early" : "ordinary") + " ISO offsets before canonical wire encoding", async (t) => {
    const f = await scenario(t);
    const { env } = await f.a.start();
    await f.send();
    await f.search(env);
    const file = join(f.runtime, "consent.json");
    const profile = await read(f.a.file);
    const ms = Date.parse(profile.activated.event_time) + (early ? -60000 : 3000);
    const utc = new Date(ms).toISOString();
    const offset = utc.replace("Z", "+00:00");
    const consent = await read(file);
    const checkpoint = consent.instances[0].first_use;
    profile.used.event_time = checkpoint.event_time = offset;
    delete checkpoint.clock_binding;
    await put(file, consent);
    await put(f.a.file, profile);
    await rm(join(f.runtime, "outbox.json"));
    await f.b.start("healthy");
    for (let i = 0; i < 3; i++) await f.send();
    assert.equal(f.b.read().activated.delivery_state, "confirmed");
    const hits = sent(f).filter((e) => e.event_name === "plugin_used");
    assert.deepEqual(hits.map((e) => [e.event_id, e.event_time]), [[checkpoint.event_id, utc]]);
    assert.equal(f.a.read().used.delivery_state, "confirmed");
    assert.equal((await f.manage("status")).pendingEvents, 0);
    await f.manage("disable");
    await f.send();
    assert.equal(f.vault.size, 0);
  });
}

for (const bad of ["2026-02-30T03:00:00.000Z", "2026-12-01", "2026-12-01T00:00:00", "2026-12-01T00:00:00.123456+00:00"]) {
  test("R5-07 unsupported marker time is visible and isolated " + bad, async (t) => {
    const f = await scenario(t);
    await f.a.start();
    const original = await read(f.a.file);
    const file = join(f.runtime, "outbox.json");
    const batch = await read(file);
    const edited = { ...original, activated: { ...original.activated, event_time: bad } };
    await put(f.a.file, edited);
    await put(file, { ...batch, events: [{ ...batch.events[0], event_time: bad }] });
    await f.b.start("healthy");
    await f.send();
    assert.ok((await f.manage("status")).unresolvedRecords > 0);
    assert.equal(f.b.read().activated.delivery_state, "confirmed");
    assert.equal(sent(f).some((event) => event.install_id === original.install_id), false);
    await put(f.a.file, original);
    await put(file, batch);
    await f.send();
    assert.equal((await f.manage("status")).pendingEvents, 0);
  });
}

test("R5-05 confirmation cannot erase an installation replaced during the request", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.drain();
  const file = join(f.runtime, "backend-outbox.json");
  const good = await read(file);
  const changed = structuredClone(good);
  changed.installations[0].plugin_version = "different";
  await f.send(async (_path, body) => {
    if (body.events) await put(file, changed);
  });
  assert.equal(f.a.read().activated.delivery_state, "confirmed");
  assert.deepEqual((await f.outbox()).events, good.events);
  assert.deepEqual((await f.outbox()).installations, changed.installations);
  assert.ok((await f.manage("status")).unresolvedRecords > 0);
  await put(file, good);
  await f.send();
  assert.deepEqual(sent(f), good.events);
  assert.deepEqual((await f.outbox()).events, []);
});

for (const place of ["shared without parent", "backend"]) {
  test("R5-05 local cleanup of " + place + " confirmation needs no remote endpoint", async (t) => {
    const f = await scenario(t);
    await f.a.start();
    const shared = await f.shared();
    await f.drain();
    const backend = await f.outbox();
    await f.send();
    const attempts = f.calls.length;
    delete process.env.MEMORAX_CODE_ATTRIBUTION_BASE_URL;
    if (place === "backend") await put(join(f.runtime, "backend-outbox.json"), backend);
    else await put(join(f.runtime, "outbox.json"), { ...shared, installations: [] });
    await f.send();
    assert.equal(f.calls.length, attempts);
    assert.equal(f.a.read().activated.delivery_state, "confirmed");
    assert.deepEqual((await f.outbox()).events, []);
    assert.deepEqual((await f.shared()).events, []);
    assert.equal((await f.manage("status")).pendingEvents, 0);
  });
}

test("R5-03 status returns unknown on contention and never mutates a business record", { timeout: 10000 }, async (t) => {
  const { withAttributionConsentLock } = await import("../../../memorax-code-adapter-common/src/attribution/consent.mjs");
  const f = await scenario(t);
  const { env } = await f.a.start();
  const snapshot = async () => JSON.stringify([
    f.consent(), f.a.read(), await f.shared(), await f.outbox(), f.calls, Array.from(f.vault.keys()),
  ]);
  const before = await snapshot();
  const busy = await withAttributionConsentLock(f.options, () => f.manage("status"));
  assert.deepEqual([busy.ok, busy.changing, busy.enabled, busy.generation, busy.pendingEvents, busy.pendingRevocations, busy.pendingFirstUses],
    [false, true, null, null, null, null, null]);
  assert.equal(await snapshot(), before);
  async function stable(enabled, count) {
    const observed = await snapshot();
    const first = await f.manage("status");
    assert.deepEqual([first.enabled, first.pendingEvents], [enabled, count]);
    assert.deepEqual(await f.manage("status"), first);
    assert.equal(await snapshot(), observed);
    return first;
  }
  const active = await stable(true, 1);
  await f.drain();
  await stable(true, 1);
  await f.search(env);
  await stable(true, 2);
  await f.send();
  await stable(true, 0);
  await f.manage("disable");
  assert.equal((await stable(false, 0)).pendingRevocations, 1);
  await f.manage("enable", "--yes");
  assert.notEqual((await stable(true, 0)).generation, active.generation);
  await f.send();
  assert.equal((await stable(true, 0)).pendingRevocations, 0);
});

test("R5-07 signed UTC offsets preserve the instant without overriding a contradictory clock binding", async (t) => {
  const { canonicalAttributionTime } = await import("../../../memorax-code-adapter-common/src/attribution/state.mjs");
  for (const [input, expected] of [
    ["2026-01-01T00:01:00.5+08:00", "2025-12-31T16:01:00.500Z"],
    ["2024-02-29T23:59:00-03:30", "2024-03-01T03:29:00.000Z"],
    ["2026-02-29T00:00:00+08:00", null], ["2026-01-01T00:01:00+24:00", null],
    ["2026-01-01T24:00:00Z", null], ["2026-01-01T12:34:56.1234Z", null],
  ]) assert.equal(canonicalAttributionTime(input), expected);
  const f = await scenario(t);
  const { env } = await f.a.start();
  await f.send();
  await f.search(env);
  const file = join(f.runtime, "consent.json");
  const control = await read(file);
  const profile = await read(f.a.file);
  const first = control.instances[0].first_use;
  const instant = new Date(Date.parse(profile.activated.event_time) - 1000);
  const shifted = new Date(instant.getTime() + 8 * 3600000).toISOString().replace("Z", "+08:00");
  first.event_time = profile.used.event_time = shifted;
  first.clock_binding = "0".repeat(64);
  await put(f.a.file, profile);
  await put(file, control);
  await rm(join(f.runtime, "outbox.json"));
  await f.send();
  assert.ok((await f.manage("status")).unresolvedRecords > 0);
  assert.equal(sent(f).length, 1);
  delete first.clock_binding;
  await put(file, control);
  await f.send();
  assert.deepEqual(sent(f).slice(1).map((row) => [row.event_id, row.event_time]), [[first.event_id, instant.toISOString()]]);
  assert.equal(f.a.read().used.event_time, shifted);
  assert.equal((await read(file)).instances[0].first_use.event_time, shifted);
  assert.equal((await f.manage("status")).pendingEvents, 0);
});
