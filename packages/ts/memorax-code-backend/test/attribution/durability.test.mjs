import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { scenario } from "./review-support.mjs";
import { ensureAttributionInstall } from "../../../memorax-code-adapter-common/src/attribution/install-identity.mjs";

// Intercept only the directory sync following publication of a specific test record.
async function uncertain(t, path, action, matches = () => true) {
  const rename = fs.renameSync;
  const sync = fs.fsyncSync;
  let published = false;
  let failed = false;
  const renameMock = t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to === path && matches(JSON.parse(fs.readFileSync(to, "utf8")))) published = true;
  });
  const syncMock = t.mock.method(fs, "fsyncSync", (fd) => {
    if (published && !failed && fs.fstatSync(fd).isDirectory()) {
      failed = true;
      throw Object.assign(new Error("simulated directory sync failure"), { code: "EIO" });
    }
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    return await action();
  } finally {
    renameMock.mock.restore();
    syncMock.mock.restore();
    syncBuiltinESMExports();
    assert.equal(failed, true);
  }
}

const options = { skip: process.platform === "win32" ? "directory fsync not used on Windows" : false };
test("P1-10 uncertain consent cannot report success or roll back a published stop", options, async (t) => {
  const f = await scenario(t, { enabled: false });
  const file = join(f.runtime, "consent.json");
  await assert.rejects(uncertain(t, file, () => f.manage("enable", "--yes")), /durab/i);
  await f.manage("enable", "--yes");
  await f.a.start();
  await assert.rejects(uncertain(t, file, () => f.manage("disable")), /durab/i);
  assert.equal(f.consent().enabled, false);
  assert.equal((await f.a.start()).enabled, false);
  await f.manage("disable");
  assert.equal((await f.shared()).events.length, 0);
});

test("P1-10 identity and shared publication must be durable before a wake", options, async (t) => {
  const f = await scenario(t);
  await assert.rejects(uncertain(t, f.a.file, () => f.a.start()), /durab/i);
  const first = f.a.read().activated;
  assert.equal((await f.shared()).events.length, 0);
  await assert.rejects(uncertain(t, join(f.runtime, "outbox.json"), () => f.a.start()), /durab/i);
  await f.a.start();
  const queued = (await f.shared()).events;
  assert.deepEqual(queued.map((e) => [e.event_id, e.event_time]), [[first.event_id, first.event_time]]);
});

test("P1-10 identity rollback after failed sync cannot leave a mismatching queued event", options, async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await f.drain();
  const previous = fs.readFileSync(f.a.file);
  const result = await uncertain(t, f.a.file, () => f.search(env));
  assert.equal(result.ok, true);
  fs.writeFileSync(f.a.file, previous);
  assert.deepEqual((await f.shared()).events, []);
  assert.equal((await f.search(env)).ok, true);
  await f.drain();
  assert.equal((await f.outbox()).events.filter((e) => e.event_name === "plugin_used").length, 1);
});

test("P1-10 uncertain Backend ownership preserves the source and yields no accepted IDs", options, async (t) => {
  const f = await scenario(t);
  await ensureAttributionInstall(f.a.config);
  const { install } = await f.a.start();
  const receipt = await uncertain(t, join(f.runtime, "backend-outbox.json"), () => f.drain()).catch((error) => {
    assert.match(error.message, /durab/i);
    return { eventIds: [] };
  });
  assert.deepEqual(receipt.eventIds, []);
  assert.deepEqual((await f.shared()).events.map((e) => e.event_id), [install.activated.event_id]);
  assert.equal(f.a.read().activated.delivery_state, "pending");
  assert.deepEqual((await f.drain()).eventIds, [install.activated.event_id]);
  assert.equal((await f.outbox()).events.length, 1);
});

test("P1-10 uncertain confirmation preserves Backend data for an idempotent retry", options, async (t) => {
  const f = await scenario(t);
  const { install } = await f.a.start();
  await f.drain();
  await uncertain(t, f.a.file, () => f.send(), (row) => row.activated.delivery_state === "confirmed");
  assert.deepEqual((await f.outbox()).events.map((e) => e.event_id), [install.activated.event_id]);
  await f.send();
  assert.deepEqual((await f.outbox()).events, []);
  assert.equal(f.a.read().activated.event_time, install.activated.event_time);
});

test("P1-10 uncertain withdrawal receipt must keep the credential", options, async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.drain();
  await f.manage("disable");
  await uncertain(t, join(f.runtime, "backend-outbox.json"), () => f.send(), (row) => row.confirmed_revocations?.length > 0);
  assert.equal(f.vault.size, 1);
  assert.equal((await f.manage("status")).pendingRevocations, 1);
  await f.send();
  assert.equal(f.vault.size, 0);
});

test("P0-01 a stop that fails before publication reports failure and keeps the previous recoverable state", async (t) => {
  const f = await scenario(t);
  const { install } = await f.a.start();
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === join(f.runtime, "consent.json")) throw Object.assign(new Error("unwritable stop file"), { code: "EIO" });
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.manage("disable"));
    assert.equal(f.consent().enabled, true);
    assert.deepEqual((await f.shared()).events.map((e) => e.event_id), [install.activated.event_id]);
  } finally { fail.mock.restore(); syncBuiltinESMExports(); }
  assert.equal((await f.manage("disable")).enabled, false);
  assert.equal((await f.manage("status")).pendingRevocations, 1);
});

test("P1-10 identity rollback after queue restoration and failed Backend rename reuses the durable event", options, async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await f.send();
  const previous = fs.readFileSync(f.a.file);
  assert.equal((await uncertain(t, f.a.file, () => f.search(env))).ok, true);
  const wanted = f.a.read().used;
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === join(f.runtime, "backend-outbox.json")) throw Object.assign(new Error("before Backend rename"), { code: "EIO" });
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.drain(), /before Backend rename/);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  const original = (await f.shared()).events;
  assert.deepEqual(original.map((e) => [e.event_id, e.event_time]), [[wanted.event_id, wanted.event_time]]);
  fs.writeFileSync(f.a.file, previous);
  assert.equal((await f.search(env)).ok, true);
  for (let i = 0; i < 3; i++) await f.send();
  assert.deepEqual(f.calls.flatMap((call) => call.body.events ?? []).filter((e) => e.event_name === "plugin_used"), original);
  assert.equal((await f.manage("status")).pendingEvents, 0);
});

async function failRename(t, path, action, matches = () => true) {
  const rename = fs.renameSync;
  let failed = false;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (!failed && to === path && matches(JSON.parse(fs.readFileSync(from, "utf8")))) {
      failed = true;
      throw Object.assign(new Error("simulated rename failure"), { code: "EIO" });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { return await action(); }
  finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    assert.equal(failed, true);
  }
}

for (const fault of [failRename, uncertain]) {
  for (const record of ["consent", "recovery"]) {
    for (const renewal of [false, true]) {
      test("R3-04 failed enable leaves no live grant, " + record + ", " + fault.name + ", renewal=" + renewal,
        fault === uncertain ? options : {}, async (t) => {
          const f = await scenario(t, { enabled: renewal });
          if (renewal) {
            await f.a.start();
            await f.send();
            await f.manage("disable");
            f.calls.length = 0;
          }
          const path = join(f.runtime, record + ".json");
          await assert.rejects(fault(t, path, () => f.manage("enable", "--yes")));
          const status = await f.manage("status");
          const after = await f.a.start("failed");
          await f.send();
          assert.equal(status.enabled, false);
          assert.equal(after.enabled, false);
          assert.deepEqual(f.calls.map((call) => call.path), renewal ? ["/v1/installations/revoke"] : []);
          assert.equal(f.vault.size, 0);
          const grant = await f.manage("enable", "--yes");
          assert.equal(grant.enabled, true);
          assert.equal((await f.manage("enable", "--yes")).generation, grant.generation);
          await f.a.start("retry");
          await f.send();
          assert.equal(f.a.read().activated.delivery_state, "confirmed");
        });
    }
  }
  test("R3-04 repair a failed reservation mirror before credentials or delivery, " + fault.name,
    fault === uncertain ? options : {}, async (t) => {
      const f = await scenario(t);
      const path = join(f.runtime, "recovery.json");
      await assert.rejects(fault(t, path, () => f.a.start(), (row) => row.instances?.length === 1));
      assert.equal(f.vault.size, 0);
      assert.deepEqual(f.calls, []);
      const saved = f.a.backend.save;
      const check = () => {
        const mirror = JSON.parse(fs.readFileSync(path, "utf8"));
        assert.equal(mirror.enabled, false);
        assert.equal(mirror.generation, f.consent().generation);
        assert.equal(mirror.instances?.length, 1);
        assert.equal(mirror.instances[0].install_id, f.a.read().install_id);
      };
      f.a.backend.save = async (value) => { check(); await saved(value); };
      await f.a.start();
      check();
      await f.send();
      assert.equal(f.a.read().activated.delivery_state, "confirmed");
    });
}

test("R3-04 a failed stop mirror cannot reauthorize an in-flight generation", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.send();
  f.calls.length = 0;
  await assert.rejects(failRename(t, join(f.runtime, "recovery.json"), () => f.manage("disable")));
  assert.equal((await f.manage("status")).enabled, false);
  assert.equal((await f.a.start()).enabled, false);
  await f.send();
  await f.send();
  assert.deepEqual(f.calls.map((call) => call.path), ["/v1/installations/revoke"]);
  assert.equal(f.vault.size, 0);
});

test("P1-07 a publication scope reuses only verified parents and still syncs each commit", options, async (t) => {
  const f = await scenario(t);
  const { publish } = await import("../../../memorax-code-adapter-common/src/attribution/state.mjs");
  const scope = new AbortController();
  const directory = join(f.runtime, "owned");
  const path = join(directory, "record.json");
  fs.mkdirSync(directory, { mode: 0o700 });
  const counts = [];
  const sync = fs.fsyncSync;
  const mocked = t.mock.method(fs, "fsyncSync", (fd) => {
    const info = fs.fstatSync(fd);
    counts.push(info.isDirectory() ? info.ino : "file");
    sync(fd);
  });
  syncBuiltinESMExports();
  const put = (n) => publish(f.home, path, { n }, scope.signal);
  try {
    put(1);
    assert.ok(counts.includes(fs.statSync(f.home).ino));
    counts.length = 0;
    put(2);
    assert.deepEqual(counts, ["file", fs.statSync(directory).ino]);
    fs.renameSync(directory, directory + "-old");
    fs.mkdirSync(directory, { mode: 0o700 });
    counts.length = 0;
    put(3);
    assert.ok(counts.includes(fs.statSync(f.home).ino));
    assert.equal(counts.at(-1), fs.statSync(directory).ino);
    fs.chmodSync(directory, 0o755);
    put(4);
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
  await assert.rejects(uncertain(t, path, () => put(5)), /durab/i);
  scope.abort();
  assert.throws(() => put(6), /abort/i);
  assert.equal(JSON.parse(fs.readFileSync(path)).n, 5);
});

test("R3-01 R3-04 a failed registration fence cannot reach the network before recovery", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  const mirror = join(f.runtime, "recovery.json");
  await failRename(t, mirror, () => f.send(), (row) => row.instances[0].phase === "publishable");
  assert.deepEqual(f.calls, []);
  assert.equal((await f.manage("status")).recoveryPending, true);
  await f.send();
  assert.equal((await f.manage("status")).recoveryPending, false);
  assert.equal(f.a.read().activated.delivery_state, "confirmed");
  assert.equal(JSON.parse(fs.readFileSync(mirror)).instances[0].phase, "publishable");
});

test("R3-04 a stopped home heals an interrupted final withdrawal mirror", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.send();
  await f.manage("disable");
  const mirror = join(f.runtime, "recovery.json");
  f.calls.length = 0;
  await failRename(t, mirror, () => f.send(), (row) => row.revocations?.length === 0);
  assert.equal((await f.manage("status")).recoveryPending, true);
  assert.equal(f.vault.size, 0);
  await f.send();
  assert.deepEqual(f.calls.map((call) => call.path), ["/v1/installations/revoke"]);
  assert.equal((await f.manage("status")).recoveryPending, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(mirror)).revocations, []);
  fs.unlinkSync(join(f.runtime, "consent.json"));
  await f.send();
  assert.equal((await f.manage("status")).pendingRevocations, 0);
  assert.equal((await f.manage("status")).credentialIssues, 0);
  assert.equal(f.calls.length, 1);
});

test("R3-01 a rolled-back profile cannot mint a lost published credential", async (t) => {
  const f = await scenario(t);
  let snapshot;
  const save = f.a.backend.save;
  f.a.backend.save = async (value) => { snapshot = fs.readFileSync(f.a.file); await save(value); };
  const { install } = await f.a.start();
  await f.send();
  const retained = f.vault.get("a");
  f.calls.length = 0;
  fs.writeFileSync(f.a.file, snapshot);
  f.vault.clear();
  await assert.rejects(f.a.start());
  assert.equal(f.vault.size, 0);
  await f.manage("disable");
  await f.send();
  const pending = await f.manage("status");
  assert.equal(pending.pendingRevocations, 1);
  assert.deepEqual(pending.credentialIssueTypes, ["missing"]);
  assert.deepEqual(f.calls, []);
  f.vault.set("a", retained);
  await f.send();
  assert.deepEqual(f.calls.map((call) => [call.path, call.body.install_id]), [["/v1/installations/revoke", install.install_id]]);
  assert.equal(f.vault.size, 0);
});

for (const target of ["recovery", "consent"]) {
  test("R3-04 an uncommitted first grant preserves the preview.2 migration input, " + target, options, async (t) => {
    const f = await scenario(t, { enabled: false });
    const { default: os } = await import("node:os");
    const mock = t.mock.method(os, "homedir", () => f.root);
    syncBuiltinESMExports();
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    const old = {
      version: 1, client: "workbuddy", plugin_version: "0.1.25-preview.2",
      install_id: "11111111-1111-4111-8111-111111111111", event_id: "22222222-2222-4222-8222-222222222222",
      event_name: "plugin_activated", event_time: "2020-01-01T00:00:00.000Z",
    };
    fs.mkdirSync(join(f.a.file, ".."), { recursive: true });
    fs.writeFileSync(f.a.file, JSON.stringify(old), { mode: 0o600 });
    await assert.rejects(uncertain(t, join(f.runtime, target + ".json"), () => f.manage("enable", "--yes")));
    await f.send();
    assert.equal((await f.a.start()).enabled, false);
    assert.equal(f.vault.size, 0);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.a.file)), old);
    const earliest = Date.now();
    await f.manage("enable", "--yes");
    const { install } = await f.a.start();
    assert.equal(install.install_id, old.install_id);
    assert.notEqual(install.activated.event_id, old.event_id);
    assert.ok(Date.parse(install.activated.event_time) >= earliest);
  });
}

async function persistentDirectoryFailure(t, path, action) {
  const rename = fs.renameSync;
  const sync = fs.fsyncSync;
  let published = false;
  let faults = 0;
  const renameMock = t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to === path) published = true;
  });
  const syncMock = t.mock.method(fs, "fsyncSync", (fd) => {
    if (published && fs.fstatSync(fd).isDirectory()) {
      faults++;
      throw Object.assign(new Error("persistent directory sync failure"), { code: "EIO" });
    }
    sync(fd);
  });
  syncBuiltinESMExports();
  try { return await action(); }
  finally {
    renameMock.mock.restore();
    syncMock.mock.restore();
    syncBuiltinESMExports();
    assert.ok(faults > 0);
  }
}

for (const renewal of [false, true]) {
  for (const target of ["recovery", "consent"]) {
    test("R4-02 persistent directory failure after " + target + ", renewal=" + renewal, options, async (t) => {
      const f = await scenario(t, { enabled: renewal });
      if (renewal) {
        await f.a.start();
        await f.send();
        await f.manage("disable");
        f.calls.length = 0;
      }
      const path = join(f.runtime, target + ".json");
      await assert.rejects(persistentDirectoryFailure(t, path, () => f.manage("enable", "--yes")));
      for (let i = 0; i < 2; i++) {
        assert.equal((await f.manage("status")).enabled, false);
        assert.equal((await f.a.start()).enabled, false);
        await f.send();
      }
      assert.deepEqual(f.calls.map((call) => call.path), renewal ? ["/v1/installations/revoke"] : []);
      assert.equal(f.vault.size, 0);
      const grant = await f.manage("enable", "--yes");
      assert.equal(grant.enabled, true);
      await f.a.start();
      await f.send();
      assert.equal(f.a.read().activated.delivery_state, "confirmed");
      assert.equal((await f.manage("enable", "--yes")).generation, grant.generation);
    });
  }
}

test("R4-02 an interrupted grant cannot be revived by losing its mirror", options, async (t) => {
  const f = await scenario(t, { enabled: false });
  const path = join(f.runtime, "consent.json");
  await assert.rejects(persistentDirectoryFailure(t, path, () => f.manage("enable", "--yes")));
  fs.unlinkSync(join(f.runtime, "recovery.json"));
  assert.equal((await f.manage("status")).enabled, false);
  await f.send();
  assert.equal((await f.a.start()).enabled, false);
  assert.deepEqual(f.calls, []);
  assert.equal(f.vault.size, 0);
  assert.equal((await f.manage("enable", "--yes")).enabled, true);
  await f.a.start();
  await f.send();
  assert.equal(f.a.read().activated.delivery_state, "confirmed");
});

test("R4-02 a persistent failure after publishing a stop never enables a previous generation", options, async (t) => {
  const f = await scenario(t);
  const { env } = await f.a.start();
  await f.send();
  f.calls.length = 0;
  await assert.rejects(persistentDirectoryFailure(t, join(f.runtime, "consent.json"), () => f.manage("disable")));
  assert.equal((await f.manage("status")).enabled, false);
  assert.equal((await f.search(env)).ok, true);
  assert.equal((await f.a.start()).enabled, false);
  await f.send();
  await f.send();
  assert.deepEqual(f.calls.map((call) => call.path), ["/v1/installations/revoke"]);
  assert.equal(f.vault.size, 0);
});

for (const scenarioName of ["release-sync", "release-rename", "stale-release"]) {
  test("R5-01 only the matching completed grant can release a proposal: " + scenarioName, options, async (t) => {
    const f = await scenario(t, { enabled: false });
    const path = join(f.runtime, "recovery.json");
    const primary = join(f.runtime, "consent.json");
    const get = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
    let stale;
    if (scenarioName === "stale-release") {
      await f.manage("enable", "--yes");
      stale = get(path);
      await f.manage("disable");
    }
    const rename = fs.renameSync;
    const sync = fs.fsyncSync;
    let published = false;
    let synced = false;
    let hit = 0;
    const replace = t.mock.method(fs, "renameSync", (from, to) => {
      if (to === path && get(from).grant_release) {
        assert.equal(synced, true);
        assert.equal(f.consent().enabled, false);
        hit++;
        throw Object.assign(new Error("blocked release"), { code: "EIO" });
      }
      rename(from, to);
      if (to === primary && get(to).grant_request) {
        assert.equal(get(to).enabled, false);
        published = true;
      }
    });
    const flush = t.mock.method(fs, "fsyncSync", (fd) => {
      if (synced && scenarioName === "release-sync") {
        hit++;
        throw Object.assign(new Error("release write failure"), { code: "EIO" });
      }
      sync(fd);
      if (published && fs.fstatSync(fd).isDirectory()) synced = true;
    });
    syncBuiltinESMExports();
    try {
      if (scenarioName === "release-sync") await assert.rejects(f.manage("enable", "--yes"), /release/);
      else {
        const report = await f.manage("enable", "--yes");
        assert.deepEqual([report.ok, report.enabled, report.grantCommitted, report.grantUncertain],
          [false, false, false, undefined]);
        assert.match(report.error, /not released/i);
      }
    } finally { flush.mock.restore(); replace.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(hit, 1);
    assert.equal(f.consent().enabled, false);
    if (stale) {
      const prepared = get(path);
      assert.notEqual(stale.grant_release, get(primary).grant_request);
      fs.writeFileSync(path, JSON.stringify({ ...prepared, grant_release: stale.grant_release }));
    } else fs.unlinkSync(path);
    for (let i = 0; i < 2; i++) {
      await f.send();
      assert.equal((await f.manage("status")).enabled, false);
      assert.equal((await f.a.start()).enabled, false);
      assert.equal(f.vault.size, 0);
      assert.deepEqual(f.calls, []);
    }
    await f.manage("enable", "--yes");
    await f.a.start();
    await f.send();
    assert.equal(f.a.read().activated.delivery_state, "confirmed");
    await f.manage("disable");
    await f.send();
    assert.equal(f.vault.size, 0);
  });
}

test("R5-05 repeated uncertainty during local confirmation cleanup retains the source", options, async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.drain();
  const original = (await f.outbox()).events;
  const confirmed = (row) => row.activated.delivery_state === "confirmed";
  for (let i = 0; i < 2; i++) {
    await uncertain(t, f.a.file, () => f.send(), confirmed);
    assert.deepEqual((await f.outbox()).events, original);
  }
  await f.send();
  assert.deepEqual((await f.outbox()).events, []);
  assert.deepEqual(f.calls.flatMap((row) => row.body.events ?? []), original);
});

for (const stage of ["release", "unlock"]) {
  test("R5-01 a fault after a verified " + stage + " reports the committed generation and still fails", options, async (t) => {
    const f = await scenario(t, { enabled: false });
    const path = join(f.runtime, "recovery.json");
    const lock = join(f.runtime, "consent.json.lock");
    const rename = fs.renameSync;
    const unlink = fs.unlinkSync;
    let published = false;
    let hits = 0;
    const fail = () => { hits++; throw Object.assign(new Error("synthetic post-release failure"), { code: "EIO" }); };
    const replace = t.mock.method(fs, "renameSync", (from, to) => {
      rename(from, to);
      if (to !== path || !JSON.parse(fs.readFileSync(to, "utf8")).grant_release) return;
      published = true;
      if (stage === "release") fail();
    });
    const unlock = t.mock.method(fs, "unlinkSync", (file) => {
      unlink(file);
      if (file === lock && published && stage === "unlock") fail();
    });
    syncBuiltinESMExports();
    let result;
    try { result = await f.manage("enable", "--yes"); }
    finally { unlock.mock.restore(); replace.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(hits, 1);
    assert.deepEqual([result.ok, result.enabled, result.grantCommitted], [false, true, true]);
    assert.match(result.error, /consent is active/i);
    assert.equal(result.generation, (await f.manage("status")).generation);
    assert.equal((await f.manage("enable", "--yes")).generation, result.generation);
    assert.equal(f.vault.size, 0);
    assert.equal(f.calls.length, 0);
    await f.manage("disable");
    assert.equal((await f.manage("status")).enabled, false);
  });
}

test("R6-01 no pre-release primary exposes an enabled flag to a reader unaware of grant_pending", async (t) => {
  const f = await scenario(t, { enabled: false });
  const primary = join(f.runtime, "consent.json");
  const mirror = join(f.runtime, "recovery.json");
  const get = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
  const rename = fs.renameSync;
  const visible = [];
  const observe = t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to === primary) {
      const raw = get(primary);
      visible.push([raw.enabled, Boolean(raw.grant_request), f.consent().enabled]);
    }
  });
  syncBuiltinESMExports();
  let result;
  try { result = await f.manage("enable", "--yes"); }
  finally { observe.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(visible, [[false, false, false], [false, true, false]]);
  assert.equal(get(primary).enabled, false);
  assert.ok(get(primary).grant_request);
  assert.equal(get(primary).grant_request, get(mirror).grant_release);
  assert.equal((await f.manage("status")).enabled, true);
  assert.equal((await f.manage("enable", "--yes")).generation, result.generation);
  await f.a.start();
  const registered = get(primary);
  assert.deepEqual([registered.enabled, registered.generation, registered.grant_pending, registered.grant_request],
    [true, result.generation, undefined, undefined]);
  assert.equal(get(mirror).grant_release, undefined);
  await f.send();
  assert.equal(f.a.read().activated.delivery_state, "confirmed");
  await f.manage("disable");
  await f.send();
  assert.equal(f.vault.size, 0);
});

for (const failedRead of ["consent", "recovery"]) {
  test("R6-03 a published grant with a failed " + failedRead + " reread must report unknown", options, async (t) => {
    const f = await scenario(t, { enabled: false });
    const path = join(f.runtime, "recovery.json");
    const affected = join(f.runtime, failedRead + ".json");
    const rename = fs.renameSync;
    const read = fs.readFileSync;
    let released = false;
    let faults = 0;
    const io = () => Object.assign(new Error("synthetic I/O fault"), { code: "EIO" });
    const replace = t.mock.method(fs, "renameSync", (from, to) => {
      rename(from, to);
      if (to !== path || !JSON.parse(read(to, "utf8")).grant_release) return;
      released = true;
      throw io();
    });
    const check = t.mock.method(fs, "readFileSync", (file, ...args) => {
      if (released && file === affected) { faults++; throw io(); }
      return read(file, ...args);
    });
    syncBuiltinESMExports();
    let report;
    try { report = await f.manage("enable", "--yes"); }
    finally { check.mock.restore(); replace.mock.restore(); syncBuiltinESMExports(); }
    assert.ok(faults > 0);
    assert.deepEqual([report.ok, report.enabled, report.grantUncertain, report.grantCommitted],
      [false, null, true, undefined]);
    assert.match(report.error, /may be active/i);
    assert.match(report.error, /check status/i);
    assert.match(report.error, /disable/i);
    assert.doesNotMatch(report.error, /no grant|not released|not published/i);
    const status = await f.manage("status");
    assert.equal(status.enabled, true);
    await f.a.start();
    await f.send();
    assert.equal(f.vault.size, 1);
    assert.equal(f.calls.filter(({ path }) => path === "/v1/installations").length, 1);
    assert.equal(f.calls.filter(({ path }) => path === "/v1/events").length, 1);
    assert.equal((await f.manage("enable", "--yes")).generation, status.generation);
    await f.manage("disable");
    await f.send();
    assert.equal(f.vault.size, 0);
  });
}

for (const elapsed of [975, 1001]) {
  test("R9-12 activation wake uses the remaining budget after publication at " + elapsed + " ms", options, async (t) => {
    const f = await scenario(t);
    process.env.MEMORAX_CODE_BACKEND_TOKEN = "local-only-synthetic";
    const path = join(f.runtime, "outbox.json");
    const attempts = [];
    const clock = t.mock.method(performance, "now", () => fs.existsSync(path) ? elapsed : 0);
    const request = t.mock.method(globalThis, "fetch", async (url, init) => {
      attempts.push({ route: url.pathname, body: JSON.parse(init.body), prefer: init.headers.prefer });
      return new Response(null, { status: 401 });
    });
    try {
      if (elapsed < 1000) await f.a.start();
      else await assert.rejects(f.a.start(), /deadline exceeded/);
    } finally {
      request.mock.restore();
      clock.mock.restore();
    }
    assert.deepEqual(attempts, elapsed < 1000
      ? [{ route: "/attribution/drain", body: { version: 1 }, prefer: "respond-async" }] : []);
    assert.equal(f.a.read().activated.delivery_state, "pending");
    assert.deepEqual((await f.shared()).events.map((row) => row.event_id), [f.a.read().activated.event_id]);
    // A rejected activation does not register the driver in the test
    // harness. Use the same mock store a fresh Backend would open.
    const { createAttributionCredentialStore } = await import("../../../memorax-code-adapter-common/src/credentials/attribution-credential-store.mjs");
    const backend = f.sender(undefined, ({ installId, signal }) =>
      createAttributionCredentialStore({ ...f.options, installId, signal, backend: f.a.backend }));
    await backend.drain();
    assert.equal(f.a.read().activated.delivery_state, "confirmed");
    assert.equal(f.calls.filter((c) => c.path === "/v1/events").length, 1);
  });
}

test("R9-14 the creator publishes the activation in the grant that promoted its durable reservation", async (t) => {
  const f = await scenario(t);
  const path = join(f.runtime, "outbox.json");
  const lock = join(f.runtime, "consent.json.lock");
  const rename = fs.renameSync;
  const observations = [];
  const bindings = [];
  f.a.config.onBinding = (id) => bindings.push(id);
  const spy = t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to !== f.a.file && to !== path) return;
    if (to === f.a.file && f.a.read().installation_status !== "pending") return;
    observations.push([to === path ? "queue" : "pending", fs.readFileSync(lock, "utf8")]);
  });
  syncBuiltinESMExports();
  try {
    const { install, env } = await f.a.start();
    assert.deepEqual(bindings, [env.MEMORAX_CODE_ATTRIBUTION_BINDING_ID]);
    assert.deepEqual(observations.map(([step]) => step), ["pending", "queue"]);
    assert.ok(observations[0][1]);
    assert.equal(observations[0][1], observations[1][1]);
    const batch = await f.shared();
    assert.deepEqual(batch.events.map(({ event_id, event_time }) => [event_id, event_time]),
      [[install.activated.event_id, install.activated.event_time]]);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  await f.drain();
  await f.send();
  assert.equal(f.a.read().activated.delivery_state, "confirmed");
});

test("R9-14 disable from a binding callback prevents secure save, publication and wake", async (t) => {
  const f = await scenario(t);
  let calls = 0;
  const save = t.mock.method(f.a.backend, "save", () => assert.fail("Unexpected secure save"));
  f.a.config.onBinding = async () => { calls++; await f.manage("disable"); };
  await assert.rejects(f.a.start(), /cancelled|inactive/i);
  assert.equal(calls, 1);
  assert.equal(save.mock.callCount(), 0);
  assert.equal(f.consent().enabled, false);
  assert.equal((await f.shared()).events.length, 0);
  assert.equal(f.calls.length, 0);
});

test("R9-15 after a secure miss the creator offers a provisional binding before the writing fence", async (t) => {
  const f = await scenario(t);
  let loaded = false;
  let notified = 0;
  const load = f.a.backend.load;
  f.a.backend.load = async () => { loaded = true; return load(); };
  const save = f.a.backend.save;
  f.a.backend.save = async (value) => {
    assert.equal(notified, 1);
    const row = f.a.read();
    assert.equal(row.credential_state, "writing");
    for (const path of ["consent.json", "recovery.json"]) {
      const roster = JSON.parse(fs.readFileSync(join(f.runtime, path)));
      assert.equal(roster.instances.find((item) => item.install_id === row.install_id)?.phase, "writing");
    }
    await save(value);
  };
  f.a.config.onBinding = (id) => {
    notified++;
    assert.equal(loaded, true);
    assert.equal(fs.existsSync(join(f.runtime, "consent.json.lock")), false);
    const binding = JSON.parse(fs.readFileSync(join(f.runtime, "session-bindings.json")))
      .bindings.find((entry) => entry.binding_id === id);
    const row = f.a.read();
    assert.equal(binding.provisional, true);
    assert.equal(binding.install_id, row.install_id);
    assert.equal(binding.profile_key, row.profile_key);
    assert.equal(binding.generation, row.consent_generation);
    assert.equal(row.credential_state, "not_started");
    assert.equal(f.calls.length, 0);
  };
  await f.a.start();
  assert.equal(notified, 1);
});
