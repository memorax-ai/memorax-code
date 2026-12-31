import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { transferAttributionQueue } from "../../../memorax-code-adapter-common/src/attribution/event-queue.mjs";
import { scenario } from "./review-support.mjs";

for (const status of ["backend_owned", "confirmed"]) for (const used of [false, true]) {
  test("legacy parent converges after delivery: " + status + " used=" + used, async (t) => {
    const f = await scenario(t);
    const a = await f.a.start("live");
    if (used) assert.equal((await f.search(a.env)).ok, true);
    const path = join(f.runtime, "outbox.json");
    const original = JSON.parse(await readFile(path, "utf8"));
    delete original.installations[0].profile_key;
    const expected = original.events.map((e) => [e.event_id, e.event_time]).sort();
    assert.equal(expected.length, used ? 2 : 1);
    if (status === "confirmed") await f.send();
    else await f.drain();
    await writeFile(path, JSON.stringify(original));
    await f.drain();
    assert.equal((await f.shared()).events.length, 0);
    await f.send();
    await f.send();
    const delivered = f.calls.flatMap((call) => call.body.events ?? []).map((e) => [e.event_id, e.event_time]).sort();
    assert.deepEqual(delivered, expected);
    assert.equal((await f.outbox()).events.length, 0);
    assert.equal((await f.manage("status")).pendingEvents, 0);
  });
}

test("a different profile receipt cannot clear a legacy parent", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  const path = join(f.runtime, "outbox.json");
  const row = JSON.parse(await readFile(path, "utf8"));
  delete row.installations[0].profile_key;
  await f.send();
  await writeFile(path, JSON.stringify(row));
  const result = await transferAttributionQueue({ ...f.options, persist: (batch) => ({
    accepted: true, queue: { ...batch, installations: [{ ...batch.installations[0], profile_key: f.b.profileKey }] },
  }) });
  assert.deepEqual(result.eventIds, []);
  assert.deepEqual((await f.shared()).events, row.events);
});

for (const kind of ["empty profile", "unknown field", "duplicate parent", "different version"]) {
  test("do not repair a malformed legacy parent: " + kind, async (t) => {
    const f = await scenario(t);
    await f.a.start();
    const path = join(f.runtime, "outbox.json");
    const queue = JSON.parse(await readFile(path, "utf8"));
    await f.send();
    const parent = queue.installations[0];
    delete parent.profile_key;
    if (kind === "empty profile") parent.profile_key = "";
    if (kind === "unknown field") parent.unrecognized = true;
    if (kind === "duplicate parent") queue.installations.push({ ...parent });
    if (kind === "different version") parent.plugin_version = "different";
    await writeFile(path, JSON.stringify(queue));
    await transferAttributionQueue({ ...f.options, persist: () => false });
    const after = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(after.installations, queue.installations);
    assert.deepEqual(after.events, queue.events);
  });
}

test("a pending marker still restores a missing event with duplicate current parents", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  const path = join(f.runtime, "outbox.json");
  const queue = JSON.parse(await readFile(path, "utf8"));
  const expected = queue.events[0];
  queue.installations.push({ ...queue.installations[0] });
  queue.events = [];
  await writeFile(path, JSON.stringify(queue));
  await transferAttributionQueue({ ...f.options, persist: () => false });
  const restored = await f.shared();
  assert.deepEqual(restored.installations, queue.installations);
  assert.deepEqual(restored.events, [expected]);
});
