import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { queueRevocations } from "../../dist/attribution/revocations.js";
import { updateAttributionOutbox } from "../../dist/attribution/event-queue.js";
import { resolveAttributionSession } from "../../../memorax-code-adapter-common/src/attribution/session-binding.mjs";
import { scenario } from "./review-support.mjs";

for (const damage of ["broken profile", "missing profile", "outbox.json", "backend-outbox.json"]) {
  test("P0-01 stop first and recover with " + damage, async (t) => {
    const f = await scenario(t);
    const { install, env } = await f.a.start();
    await f.drain();
    await f.send();
    await f.search(env);
    await f.drain();
    const known = [install.install_id];
    if (damage === "broken profile") await writeFile(f.b.file, "{");
    else if (damage === "missing profile") await rm(f.a.file);
    else {
      known.push((await f.b.start("second")).install.install_id);
      await writeFile(join(f.runtime, damage), "{");
    }
    f.calls.length = 0;
    const stop = await f.manage("disable").catch(() => null);
    assert.equal(f.consent().enabled, false);
    await queueRevocations(f.home);
    const status = await f.manage("status");
    assert.equal(status.enabled, false);
    assert.equal(status.pendingRevocations, known.length);
    if (damage === "broken profile") {
      assert.ok(status.unresolvedRecords > 0);
      assert.equal(stop?.cleanupPending, true);
    }
    assert.equal((await f.a.start()).enabled, false);
    assert.equal((await f.search(env)).ok, true);
    assert.equal((await resolveAttributionSession({ ...f.options, sessionId: "s" })).status, "missing");
    assert.deepEqual((await f.outbox()).events, []);
    assert.deepEqual((await f.shared()).events, []);
    await f.send();
    assert.ok(f.calls.every((call) => call.path === "/v1/installations/revoke"));
    assert.deepEqual(f.calls.map((call) => call.body.install_id).sort(), known.sort());
    assert.equal(f.vault.size, 0);
    assert.equal((await f.manage("status")).pendingRevocations, 0);
  });
}

test("P1-01 offline withdrawal removes analytics before receipt and does not retire a renewed installation", async (t) => {
  const f = await scenario(t);
  const { env, install } = await f.a.start();
  await f.search(env);
  await f.drain();
  const used = f.a.read().used;
  const oldKey = f.vault.get("a");
  await f.manage("disable");
  await f.send(() => { throw new Error("offline"); });
  await queueRevocations(f.home);
  for (const path of [f.a.file, ...["consent.json", "session-bindings.json", "outbox.json", "backend-outbox.json"].map((file) => join(f.runtime, file))]) {
    const content = await readFile(path, "utf8").catch((e) => { if (e.code === "ENOENT") return ""; throw e; });
    for (const field of [used.event_id, install.activated.event_id, install.plugin_version, "event_time", "utm_source", oldKey]) {
      assert.equal(content.includes(field), false, "withdrawal retained an analysis field or credential");
    }
  }
  assert.equal(f.vault.has("a"), true);
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  const sending = f.send(async () => { started.resolve(); return response.promise; });
  await started.promise;
  let fresh;
  try {
    await f.manage("enable", "--yes");
    const next = new Map();
    f.a.config.credentialBackend = {
      async load() { return next.get("fresh") ?? null; },
      async save(v) { next.set("fresh", v); },
      async delete() { return next.delete("fresh"); },
    };
    fresh = (await f.a.start()).install;
    assert.notEqual(fresh.install_id, install.install_id);
  } finally {
    response.resolve({ ok: true });
    await sending;
  }
  assert.equal(f.a.read().install_id, fresh.install_id);
  assert.equal(f.vault.size, 0);
  assert.equal((await f.manage("status")).pendingRevocations, 0);
});

test("P1-09 a forged Backend receipt cannot delete an active credential", async (t) => {
  const f = await scenario(t);
  const { install } = await f.a.start();
  await f.drain();
  await f.send();
  await updateAttributionOutbox(f.home, (q) => ({ ...q, confirmed_revocations: [install.install_id] }));
  f.calls.length = 0;
  await f.send();
  assert.equal(f.vault.has("a"), true);
  assert.deepEqual(f.calls, []);
});

test("P1-09 a lost registered credential cannot be replaced by another Hook", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await f.drain();
  await f.send();
  f.vault.clear();
  await f.a.start();
  assert.equal(f.vault.size, 0);
  await f.search(env);
  await f.drain();
  f.calls.length = 0;
  await f.send();
  assert.equal(f.calls.length, 0);
  assert.equal((await f.manage("status")).credentialIssues, 1);
  await f.manage("disable");
  await f.send();
  assert.equal((await f.manage("status")).pendingRevocations, 1);
});

test("P1-09 interruption after secure save reuses the reserved ID and original credential", async (t) => {
  const f = await scenario(t);
  const saved = f.a.backend.save;
  let count = 0;
  f.a.backend.save = async (value) => {
    await saved(value);
    ++count;
    throw new Error("interrupted after save");
  };
  await assert.rejects(f.a.start());
  const reserved = f.a.read()?.install_id;
  assert.ok(reserved);
  f.a.backend.save = saved;
  const result = await f.a.start();
  assert.equal(result.install.install_id, reserved);
  assert.equal(count, 1);
  assert.equal((await f.shared()).events.length, 1);
});

test("P0-01 missing consent cannot revive a previous generation", async (t) => {
  const f = await scenario(t);
  const first = await f.a.start();
  await f.drain();
  await rm(join(f.runtime, "consent.json"));
  await f.manage("enable", "--yes");
  const second = await f.a.start();
  assert.notEqual(second.install.install_id, first.install.install_id);
  assert.equal((await f.outbox()).events.length, 0);
  assert.equal((await f.manage("status")).pendingRevocations, 1);
  assert.equal((await f.search(first.env)).ok, true);
  assert.equal(f.a.read().used, undefined);
});
