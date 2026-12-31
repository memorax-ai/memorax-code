import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import test from "node:test";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { updateAttributionOutbox } from "../../dist/attribution/event-queue.js";
import { scenario } from "./review-support.mjs";

async function registeredPair(t) {
  const f = await scenario(t);
  const ids = [(await f.a.start("a")).install.install_id, (await f.b.start("b")).install.install_id].sort();
  await f.send();
  for (const p of [f.a, f.b]) assert.equal(p.read().activated.delivery_state, "confirmed");
  f.calls.length = 0;
  return { f, ids };
}

function withdrawals(f) {
  assert.ok(f.calls.every((call) => call.path === "/v1/installations/revoke"));
  return f.calls.map(({ body }) => body.install_id).sort();
}

for (const fault of ["truncated", "removed", "bare receipt", "wrong generation"]) {
  test("P0-01 P1-09 only the durable withdrawal record can confirm a stop with " + fault, async (t) => {
    const { f, ids } = await registeredPair(t);
    await f.manage("disable");
    const file = join(f.runtime, "backend-outbox.json");
    if (fault === "truncated") await writeFile(file, "{");
    else if (fault === "removed") await rm(file);
    else await updateAttributionOutbox(f.home, (previous) => ({
      ...previous, confirmed_revocations: [ids[0]],
      receipts: fault === "bare receipt" ? [] : [{ ...f.consent().revocations[0], generation: 0 }],
    }));
    assert.equal((await f.manage("status")).pendingRevocations, 2);
    await f.send();
    assert.deepEqual(withdrawals(f), ids);
    assert.equal(f.vault.size, 0);
    assert.equal((await f.manage("status")).pendingRevocations, 0);
    await f.send();
    assert.deepEqual(withdrawals(f), ids);
  });
}

for (const stage of ["active", "stopped", "damaged"]) {
  test("P0-01 P2-03 lost consent remains closed and accounts for both " + stage + " instances", async (t) => {
    const { f, ids } = await registeredPair(t);
    if (stage === "stopped") await f.manage("disable");
    const file = join(f.runtime, "consent.json");
    if (stage === "damaged") await writeFile(file, "{");
    else await rm(file);
    const status = await f.manage("status");
    assert.equal(status.enabled, false);
    assert.equal(status.cleanupPending, true);
    assert.equal(status.pendingRevocations, 2);
    assert.equal((await f.a.start()).enabled, false);
    await f.send();
    assert.deepEqual(withdrawals(f), ids);
    await f.manage("disable");
    await f.manage("enable", "--yes");
    await f.send();
    assert.deepEqual(withdrawals(f), ids);
    assert.equal(f.vault.size, 0);
    assert.equal((await f.manage("status")).cleanupPending, false);
    assert.equal((await f.manage("status")).unresolvedRecords, 0);
  });
}

test("NEW-05 initialization interrupted before save cannot invent an unknown registration", async (t) => {
  const f = await scenario(t);
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  f.a.backend.load = async () => { started.resolve(); return pending.promise; };
  const start = f.a.start().catch(() => null);
  await started.promise;
  try { await f.manage("disable"); } finally { pending.resolve(null); await start; }
  await f.send();
  await f.send();
  const status = await f.manage("status");
  assert.equal(status.pendingRevocations, 0);
  assert.equal(status.credentialIssues, 0);
  assert.equal(f.vault.size, 0);
  assert.deepEqual(f.calls, []);
});

test("NEW-05 saved but unpublished reservation is recoverable locally without registration", async (t) => {
  const f = await scenario(t);
  const original = f.a.backend.save;
  f.a.backend.save = async (value) => { await original(value); throw new Error("save interrupted"); };
  await assert.rejects(f.a.start());
  assert.equal(f.vault.size, 1);
  await f.manage("disable");
  const sender = f.sender(undefined, () => f.a.backend);
  await sender.drain();
  assert.deepEqual(f.calls, []);
  assert.equal(f.vault.size, 0);
  assert.equal((await f.manage("status")).pendingRevocations, 0);
});

function isolatedOsHome(t, root) {
  // Replacing process.env does not change libuv's native home directory.
  const mock = t.mock.method(os, "homedir", () => root);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

async function legacyRecord(p, id = randomUUID()) {
  const old = JSON.stringify({
    version: 1, install_id: id, event_id: randomUUID(), event_name: "plugin_activated",
    event_time: "2020-01-01T00:00:00.000Z", client: "workbuddy", plugin_version: "0.1.25-preview.2",
  });
  await mkdir(dirname(p.file), { recursive: true });
  await writeFile(p.file, old, { mode: 0o600 });
  return JSON.parse(old);
}

test("NEW-01 one legacy ID cannot be claimed, paired or retired by a different home sharing a vault", async (t) => {
  const f = await scenario(t, { enabled: false });
  isolatedOsHome(t, f.root);
  const old = await legacyRecord(f.a);
  await f.manage("enable", "--yes");
  const { install } = await f.a.start();
  assert.equal(install.install_id, old.install_id);
  assert.notEqual(install.activated.event_id, old.event_id);
  assert.notEqual(install.activated.event_time, old.event_time);
  await f.send();
  const other = await scenario(t, { enabled: false });
  const saved = f.vault.get("a");
  other.b.config.credentialBackend = f.a.backend;
  await mkdir(dirname(other.b.file), { recursive: true });
  await writeFile(other.b.file, JSON.stringify(old), { mode: 0o600 });
  await other.manage("enable", "--yes");
  const attempt = await other.b.start().catch(() => null);
  await other.send();
  await assert.rejects(other.sender().pair(other.b.profileKey));
  await other.manage("disable");
  await other.send();
  assert.notEqual(attempt?.install?.install_id, old.install_id);
  assert.deepEqual(other.calls, []);
  assert.ok(f.vault.get("a") === saved);
  assert.ok(await f.sender().pair(f.a.profileKey));
});

test("NEW-01 a retired legacy identity cannot be resurrected by restoring consent-era input", async (t) => {
  const f = await scenario(t, { enabled: false });
  isolatedOsHome(t, f.root);
  const old = await legacyRecord(f.a);
  await f.manage("enable", "--yes");
  await f.a.start();
  await f.send();
  await f.manage("disable");
  await f.send();
  assert.equal(f.vault.size, 0);
  await rm(join(f.runtime, "consent.json"));
  await writeFile(f.a.file, JSON.stringify(old));
  await f.manage("enable", "--yes");
  const attempt = await f.a.start().catch(() => null);
  assert.notEqual(attempt?.install?.install_id, old.install_id);
  assert.ok(!(await readFile(f.a.file, "utf8").catch(() => "")).includes(old.event_id));
});

for (const renew of [false, true]) {
  test("P0-01 pre-upgrade pending revocations receive a fresh attempt ID, renewed=" + renew, async (t) => {
    const { f, ids } = await registeredPair(t);
    await f.manage("disable");
    if (renew) await f.manage("enable", "--yes");
    const old = f.consent();
    for (const row of old.revocations) {
      delete row.withdrawal_id;
      delete row.generation;
    }
    await writeFile(join(f.runtime, "consent.json"), JSON.stringify(old));
    await f.send();
    assert.deepEqual(withdrawals(f), ids);
    assert.equal(f.vault.size, 0);
    assert.equal((await f.manage("status")).enabled, renew);
    assert.equal((await f.manage("status")).pendingRevocations, 0);
  });
}

test("P0-01 contradictory replies cannot manufacture local withdrawal receipts", async (t) => {
  const { f, ids } = await registeredPair(t);
  await f.manage("disable");
  for (const field of ["install_id", "generation", "withdrawal_id"]) {
    await f.send(() => ({ ok: true, [field]: field === "generation" ? -1 : randomUUID() }));
    assert.equal(f.vault.size, 2);
    assert.equal((await f.manage("status")).pendingRevocations, 2);
  }
  f.calls.length = 0;
  await f.send();
  assert.deepEqual(withdrawals(f), ids);
  assert.equal(f.vault.size, 0);
});

test("P0-01 P2-03 missing both control records still reports the corroborated identities before restart", async (t) => {
  const { f, ids } = await registeredPair(t);
  for (const name of ["consent", "recovery"]) await rm(join(f.runtime, name + ".json"));
  const status = await f.manage("status");
  assert.equal(status.pendingRevocations, 2);
  assert.equal(status.cleanupPending, true);
  await f.send();
  assert.deepEqual(withdrawals(f), ids);
  assert.equal(f.vault.size, 0);
  assert.equal((await f.manage("status")).cleanupPending, false);
});

test("NEW-01 a copied home cannot use local corroboration to retire another home's credentials", async (t) => {
  const { f } = await registeredPair(t);
  const other = await scenario(t, { enabled: false });
  const { cp } = await import("node:fs/promises");
  await cp(f.home, other.home, { recursive: true });
  let accesses = 0;
  const sender = other.sender(undefined, (options) => { ++accesses; return f.store(options); });
  await sender.drain();
  await other.manage("disable").catch(() => null);
  await sender.drain();
  assert.equal(accesses, 0);
  assert.equal(f.vault.size, 2);
  assert.equal((await other.manage("status")).enabled, false);
  assert.equal((await other.manage("status")).cleanupPending, true);
  assert.deepEqual(other.calls, []);
});

test("NEW-01 migration refuses a linked claims directory without changing the link target", { skip: process.platform === "win32" }, async (t) => {
  const f = await scenario(t, { enabled: false });
  const { symlink, readdir, stat } = await import("node:fs/promises");
  isolatedOsHome(t, f.root);
  const target = join(f.root, "not-claims");
  await mkdir(target);
  const mode = (await stat(target)).mode;
  await symlink(target, join(f.root, ".memorax-code-attribution-claims"), "dir");
  await legacyRecord(f.a);
  await f.manage("enable", "--yes");
  await assert.rejects(f.a.start());
  assert.deepEqual(await readdir(target), []);
  assert.equal((await stat(target)).mode, mode);
  assert.equal(f.vault.size, 0);
});

test("P0-01 P2-03 an unreadable queue cannot block withdrawals or be reported as fully cleaned", async (t) => {
  const { f, ids } = await registeredPair(t);
  await f.manage("disable");
  await writeFile(join(f.runtime, "backend-outbox.json"), "{");
  await f.send();
  assert.deepEqual(withdrawals(f), ids);
  assert.equal(f.vault.size, 0);
  const status = await f.manage("status");
  assert.equal(status.pendingEvents, null);
  assert.equal(status.cleanupPending, true);
  assert.equal(status.pendingRevocations, 0);
});

test("P1-01 a durable stop clears every old analysis field including recovery and private temporary files", async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await f.search(env);
  await f.drain();
  const { used, activated, plugin_version } = f.a.read();
  const { readdir } = await import("node:fs/promises");
  const verify = async () => {
    const names = await readdir(f.runtime);
    assert.ok(names.includes("consent.json") && names.includes("recovery.json"));
    assert.equal(f.a.read(), null);
    for (const file of names) {
      const record = await readFile(join(f.runtime, file), "utf8");
      for (const term of ["session_id", "event_name", "event_time", "binding_id", "utm_source", "plugin_version",
        plugin_version, activated.event_id, used.event_id, env.MEMORAX_CODE_ATTRIBUTION_BINDING_ID, "at1_"]) {
        assert.equal(record.includes(term), false, "retired analysis or credential in " + file);
      }
    }
  };
  await f.manage("disable");
  await verify();
  await f.send(() => { throw new Error("offline"); });
  await verify();
  await f.send();
  await verify();
  assert.equal(f.vault.size, 0);
});

test("P0-01 restoring an older valid grant cannot override a newer durable stop", async (t) => {
  const { f, ids } = await registeredPair(t);
  const file = join(f.runtime, "consent.json");
  const active = await readFile(file);
  const profile = await readFile(f.a.file);
  await f.manage("disable");
  await writeFile(file, active);
  await writeFile(f.a.file, profile);
  const status = await f.manage("status");
  assert.equal(status.enabled, false);
  assert.equal(status.pendingRevocations, 2);
  assert.equal((await f.a.start()).enabled, false);
  await f.send();
  assert.deepEqual(withdrawals(f), ids);
  assert.equal(f.vault.size, 0);
});

for (const step of ["before load", "before save", "after save"]) {
  for (const outcome of ["confirmed", "lost response"]) {
    test("R3-01 a stale reservation cannot undo registration evidence, " + step + ", " + outcome, async (t) => {
      const f = await scenario(t);
      const { load, save } = f.a.backend;
      let snapshot;
      f.a.backend.load = async () => {
        if (step === "before load") snapshot ??= await readFile(f.a.file);
        return load();
      };
      f.a.backend.save = async (value) => {
        if (step === "before save") snapshot = await readFile(f.a.file);
        await save(value);
        if (step === "after save") snapshot = await readFile(f.a.file);
      };
      const { install } = await f.a.start();
      const peer = await f.b.start("peer");
      const ids = [install.install_id, peer.install.install_id].sort();
      assert.equal(JSON.parse(snapshot).credential_state, step === "before load" ? "not_started" : "writing");
      await f.send((path, body) => {
        if (outcome === "lost response" && body.install_id === install.install_id && path === "/v1/installations") {
          throw new Error("response lost after request");
        }
      });
      assert.ok(f.calls.some((call) => call.path === "/v1/installations" && call.body.install_id === install.install_id));
      assert.equal(f.a.read().activated.delivery_state === "confirmed", outcome === "confirmed");
      assert.equal(f.b.read().activated.delivery_state, "confirmed");
      f.calls.length = 0;
      await writeFile(f.a.file, snapshot);
      const stopped = await f.manage("disable");
      const retained = f.vault.size;
      await f.send((path, body) => {
        if (body.install_id === install.install_id) throw new Error("unconfirmed withdrawal");
      });
      const awaiting = await f.manage("status");
      const first = withdrawals(f);
      const remains = f.vault.size;
      f.calls.length = 0;
      await f.manage("disable");
      await f.send();
      await f.send();
      assert.deepEqual({ first, retained, pending: stopped.pendingRevocations, remains, retry: awaiting.pendingRevocations },
        { first: ids, retained: 2, pending: 2, remains: 1, retry: 1 });
      assert.deepEqual(withdrawals(f), [install.install_id]);
      assert.equal(f.vault.size, 0);
      assert.equal((await f.manage("status")).pendingRevocations, 0);
    });
  }
}

for (const kind of ["bindings and shared", "bindings and Backend", "keyless consent", "keyless directory"]) {
  test("R3-03 portable evidence never authorizes another home, " + kind, async (t) => {
    const f = await scenario(t);
    const { env } = await f.a.start();
    await f.send();
    const source = f.sender();
    assert.ok(await source.pair(f.a.profileKey));
    assert.equal((await f.search(env)).ok, true);
    if (kind.endsWith("Backend")) await f.drain();
    const other = await scenario(t, { enabled: false });
    const { cp } = await import("node:fs/promises");
    await mkdir(other.runtime, { recursive: true });
    if (kind.startsWith("keyless")) {
      const old = { ...f.consent() };
      for (const key of ["home_key", "revision"]) delete old[key];
      old.instances = old.instances.map(({ install_id, profile_key, generation }) => ({ install_id, profile_key, generation }));
      if (kind.endsWith("directory")) {
        await cp(f.home, other.home, { recursive: true });
        await rm(join(other.runtime, "recovery.json"));
        const file = f.a.file.replace(f.home, other.home);
        const record = JSON.parse(await readFile(file));
        delete record.home_key;
        await writeFile(file, JSON.stringify(record));
      }
      await writeFile(join(other.runtime, "consent.json"), JSON.stringify(old));
    } else {
      for (const file of ["session-bindings.json", kind.endsWith("Backend") ? "backend-outbox.json" : "outbox.json"]) {
        await cp(join(f.runtime, file), join(other.runtime, file));
      }
    }
    let accesses = 0;
    const service = other.sender(undefined, (options) => { accesses++; return f.store(options); });
    const before = await other.manage("status");
    await service.drain();
    if (kind.startsWith("keyless")) {
      await service.pair(f.a.profileKey).catch(() => null);
      await other.manage("disable").catch(() => null);
      await service.drain();
    }
    const after = await other.manage("status");
    assert.deepEqual({ enabled: before.enabled, accesses, requests: other.calls.length, credentials: f.vault.size },
      { enabled: false, accesses: 0, requests: 0, credentials: 1 });
    assert.equal(after.cleanupPending, true);
    assert.ok(after.unresolvedRecords > 0);
    assert.ok(await source.pair(f.a.profileKey));
  });
}

test("R3-03 a home-bound pre-phase grant can repair its absent mirror without rotating credentials", async (t) => {
  const f = await scenario(t);
  const { install, env } = await f.a.start();
  await f.send();
  const credential = f.vault.get("a");
  const old = f.consent();
  for (const row of old.instances) delete row.phase;
  await writeFile(join(f.runtime, "consent.json"), JSON.stringify(old));
  await rm(join(f.runtime, "recovery.json"));
  assert.equal((await f.manage("status")).recoveryPending, true);
  await f.send();
  assert.equal((await f.manage("status")).recoveryPending, false);
  assert.equal(f.a.read().install_id, install.install_id);
  assert.ok(await f.sender().pair(f.a.profileKey));
  assert.equal((await f.search(env)).ok, true);
  await f.send();
  assert.equal(f.a.read().used.delivery_state, "confirmed");
  assert.ok(credential === f.vault.get("a"));
  await f.manage("disable");
  f.calls.length = 0;
  await f.send();
  assert.deepEqual(withdrawals(f), [install.install_id]);
  assert.equal(f.vault.size, 0);
});
