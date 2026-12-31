import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os, { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import {
  disableAttributionConsent, readAttributionConsent, setAttributionConsent,
} from "../src/attribution/consent.mjs";
import { enqueueAttribution, readAttributionQueue, transferAttributionQueue } from "../src/attribution/event-queue.mjs";
import { bindWorkBuddySession, recordWorkBuddyFirstUse } from "../src/attribution/client.mjs";
import { resolveAttributionSession } from "../src/attribution/session-binding.mjs";
import { createAttributionEvent, ensureAttributionInstall, markFirstAttributionUse, readAttributionInstall, updateAttributionInstall, workBuddyProfileKey } from "../src/attribution/install-identity.mjs";
import { createAttributionCredentialStore } from "../src/credentials/attribution-credential-store.mjs";

const UUID = "11111111-1111-4111-8111-111111111111";
const CREDENTIAL = `at1_${"a".repeat(43)}`;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "memorax-attribution-"));
  const home = join(root, "home");
  const pluginRoot = join(root, "plugin");
  const workBuddyHome = join(root, "workbuddy");
  await mkdir(join(pluginRoot, ".codebuddy-plugin"), { recursive: true });
  await mkdir(workBuddyHome, { recursive: true });
  await writeFile(join(pluginRoot, ".codebuddy-plugin", "plugin.json"), JSON.stringify({ version: "2.3.4" }));
  t.after(() => rm(root, { recursive: true, force: true }));
  const credentials = new Map();
  const credentialBackend = {
    async load() { return credentials.get(this.key) ?? null; },
    async save(value) { credentials.set(this.key, value); },
    async delete() { return credentials.delete(this.key); },
  };
  return { root, home, pluginRoot, workBuddyHome, credentialBackend, credentials };
}

test("WorkBuddy attribution stays disabled until explicit consent and reuses one install per profile", async (t) => {
  const f = await fixture(t);
  let credential = null;
  const options = { memoraxCodeHome: f.home, pluginRoot: f.pluginRoot, workBuddyHome: f.workBuddyHome, credentialBackend: {
    async load() { return credential; },
    async save(value) { credential = value; },
    async delete() { const existed = credential !== null; credential = null; return existed; },
  } };
  assert.equal((await ensureAttributionInstall(options)).enabled, false);
  assert.equal(readAttributionConsent({ memoraxCodeHome: f.home }).enabled, false);
  await setAttributionConsent(true, { memoraxCodeHome: f.home });
  const [first, second] = await Promise.all([ensureAttributionInstall(options), ensureAttributionInstall(options)]);
  assert.equal(first.install.install_id, second.install.install_id);
  assert.equal(first.install.utm_source, "workbuddy");
  assert.equal(first.install.plugin_version, "2.3.4");
  assert.equal(first.install.profile_key, workBuddyProfileKey(f.workBuddyHome));
  assert.notEqual(first.install.activated.event_id, undefined);
});

test("attribution queue preserves event identity and transfers only after durable persistence", async (t) => {
  const f = await fixture(t);
  await setAttributionConsent(true, { memoraxCodeHome: f.home });
  const installation = { install_id: UUID, utm_source: "workbuddy", plugin_version: "2.3.4" };
  const event = { event_id: UUID, event_name: "plugin_activated", event_time: "2026-12-18T00:00:00.000Z", install_id: UUID, user_id: null };
  await enqueueAttribution({ memoraxCodeHome: f.home, installation, event });
  const rejected = await transferAttributionQueue({ memoraxCodeHome: f.home, persist: async () => false });
  assert.deepEqual(rejected.eventIds, []);
  assert.equal((await readAttributionQueue({ memoraxCodeHome: f.home })).events[0].event_id, UUID);
  const received = [];
  await transferAttributionQueue({ memoraxCodeHome: f.home, persist: async (batch) => { received.push(batch); return true; } });
  assert.equal(received[0].events[0].event_time, event.event_time);
  assert.deepEqual((await readAttributionQueue({ memoraxCodeHome: f.home })).events, []);
});

test("revocation serializes with event creation and a new consent generation retires the old install", async (t) => {
  const f = await fixture(t);
  const backend = {
    async load() { return f.credentials.get("active") ?? null; },
    async save(value) { f.credentials.set("active", value); },
    async delete() { return f.credentials.delete("active"); },
  };
  const options = { memoraxCodeHome: f.home, pluginRoot: f.pluginRoot, workBuddyHome: f.workBuddyHome, credentialBackend: backend };
  await setAttributionConsent(true, { memoraxCodeHome: f.home });
  const first = await ensureAttributionInstall(options);
  const disabled = await disableAttributionConsent({ memoraxCodeHome: f.home }, () => [first.install.install_id]);
  assert.equal(disabled.consent.enabled, false);
  await assert.rejects(enqueueAttribution({
    memoraxCodeHome: f.home,
    installation: { install_id: first.install.install_id, utm_source: "workbuddy", plugin_version: "2.3.4" },
    event: { event_id: UUID, event_name: "plugin_activated", event_time: new Date().toISOString(), install_id: first.install.install_id, user_id: null },
  }), /disabled/);
  await updateAttributionInstall({ memoraxCodeHome: f.home, profileKey: first.profileKey }, (install) => ({ ...install, installation_status: "retired" }));
  await setAttributionConsent(true, { memoraxCodeHome: f.home });
  // A renewed install gets its own vault namespace, while the old credential
  // must remain untouched until its withdrawal has been acknowledged.
  const previousSecrets = [...f.credentials.values()];
  const next = await ensureAttributionInstall({ ...options, credentialBackend: { ...f.credentialBackend, key: "renewed" } });
  assert.equal(f.credentials.size, 2);
  assert.ok(!previousSecrets.includes(f.credentials.get("renewed")));
  assert.notEqual(next.install.install_id, first.install.install_id);
  assert.equal(readAttributionInstall({ memoraxCodeHome: f.home, profileKey: next.profileKey }).installation_status, "pending");
});

test("WorkBuddy binds sessions idempotently and records the first use once", async (t) => {
  const f = await fixture(t);
  let credential = null;
  const options = {
    memoraxCodeHome: f.home, pluginRoot: f.pluginRoot, workBuddyHome: f.workBuddyHome, sessionId: "session-1",
    credentialBackend: {
      async load() { return credential; },
      async save(value) { credential = value; },
      async delete() { const existed = credential !== null; credential = null; return existed; },
    },
  };
  await setAttributionConsent(true, { memoraxCodeHome: f.home });
  const [first, second] = await Promise.all([bindWorkBuddySession(options), bindWorkBuddySession(options)]);
  assert.equal(first.install.install_id, second.install.install_id);
  assert.deepEqual(await resolveAttributionSession({ memoraxCodeHome: f.home, sessionId: "session-1" }), {
    status: "matched", profileKey: first.profileKey, installId: first.install.install_id,
    generation: first.install.consent_generation, bindingId: first.bindingId,
  });
  const bound = { memoraxCodeHome: f.home, sessionId: "session-1", profileKey: first.profileKey,
    installId: first.install.install_id, generation: first.install.consent_generation, bindingId: first.bindingId };
  const firstUse = await recordWorkBuddyFirstUse(bound);
  const laterUse = await recordWorkBuddyFirstUse(bound);
  assert.ok(firstUse);
  assert.equal(laterUse.event_id, firstUse.event_id);
  const queue = await readAttributionQueue({ memoraxCodeHome: f.home });
  assert.equal(queue.events.filter((event) => event.event_name === "plugin_activated").length, 1);
  assert.equal(queue.events.filter((event) => event.event_name === "plugin_used").length, 1);
});

test("a new WorkBuddy session recovers an interrupted first use without replaying the confirmed activation", async (t) => {
  const f = await fixture(t);
  const options = { ...f, memoraxCodeHome: f.home };
  await setAttributionConsent(true, options);
  const { profileKey } = await ensureAttributionInstall(options);
  const install = await updateAttributionInstall({ ...options, profileKey }, (current) =>
    markFirstAttributionUse({ ...current, activated: { ...current.activated, delivery_state: "confirmed" } }));
  assert.deepEqual((await readAttributionQueue(options)).events, []);
  await bindWorkBuddySession({ ...options, sessionId: "second" });
  await bindWorkBuddySession({ ...options, sessionId: "third" });
  assert.deepEqual((await readAttributionQueue(options)).events, [createAttributionEvent(install, "plugin_used")]);
});

test("a verified legacy WorkBuddy profile keeps its ID but starts activation at consent", async (t) => {
  const f = await fixture(t);
  const mock = t.mock.method(os, "homedir", () => f.root);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const options = { ...f, memoraxCodeHome: f.home };
  const dir = join(f.home, "adapters", "workbuddy", "install-attribution");
  await mkdir(dir, { recursive: true });
  const old = {
    version: 1, client: "workbuddy", install_id: UUID, plugin_version: "0.1.25-preview.2",
    event_id: "22222222-2222-4222-8222-222222222222", event_name: "plugin_activated",
    event_time: "2020-01-01T00:00:00.000Z",
  };
  await writeFile(join(dir, workBuddyProfileKey(f.workBuddyHome) + ".json"), JSON.stringify(old));
  assert.equal((await ensureAttributionInstall(options)).enabled, false);
  const consent = await setAttributionConsent(true, options);
  const { install } = await ensureAttributionInstall(options);
  assert.equal(install.install_id, old.install_id);
  assert.equal(install.plugin_version, old.plugin_version);
  assert.notEqual(install.activated.event_id, old.event_id);
  assert.ok(install.activated.event_time >= consent.updatedAt);
  assert.deepEqual((await ensureAttributionInstall(options)).install.activated, install.activated);
});

test("a stale session cannot mark the replacement installation used", async (t) => {
  const f = await fixture(t);
  const options = { ...f, memoraxCodeHome: f.home };
  await setAttributionConsent(true, options);
  const first = await ensureAttributionInstall(options);
  await disableAttributionConsent(options, () => [first.install.install_id]);
  const stale = { memoraxCodeHome: f.home, profileKey: first.profileKey, installId: first.install.install_id };
  assert.equal(await recordWorkBuddyFirstUse(stale), null);
  await setAttributionConsent(true, options);
  // A renewed install gets its own vault namespace, while the old credential
  // must remain untouched until its withdrawal has been acknowledged.
  const previousSecrets = [...f.credentials.values()];
  const next = await ensureAttributionInstall({ ...options, credentialBackend: { ...f.credentialBackend, key: "renewed" } });
  assert.equal(f.credentials.size, 2);
  assert.ok(!previousSecrets.includes(f.credentials.get("renewed")));
  assert.notEqual(next.install.install_id, stale.installId);
  assert.equal(await recordWorkBuddyFirstUse(stale), null);
  assert.equal(readAttributionInstall(stale).used, undefined);
  assert.deepEqual((await readAttributionQueue(options)).events, []);
});

test("attribution credential store keeps credentials in its injected secure backend", async (t) => {
  const f = await fixture(t);
  let value = null;
  const backend = { async load() { return value; }, async save(next) { value = next; }, async delete() { const existed = value !== null; value = null; return existed; } };
  const store = createAttributionCredentialStore({ memoraxCodeHome: f.home, installId: UUID, backend });
  assert.deepEqual(await store.createIfAbsent(CREDENTIAL), { credential: CREDENTIAL, created: true });
  assert.equal(await store.load(), CREDENTIAL);
  assert.deepEqual(await store.delete(), { deleted: true });
  assert.equal(await store.load(), null);
});

for (const [platform, name] of [["darwin", "Keychain"], ["linux", "Secret Service"], ["win32", "DPAPI"]]) {
  test("simulated " + name + " isolates two attribution credentials across restart and deletion", async (t) => {
    const f = await fixture(t);
    const vault = new Map();
    const secrets = [CREDENTIAL, "at1_" + "b".repeat(43)];
    const result = (status, bytes = "") => ({ status, signal: null, stdout: Buffer.from(bytes), stderr: Buffer.alloc(0) });
    const runner = async ({ operation, args, input, env }) => {
      assert.ok(secrets.every((value) => !JSON.stringify({ args, env }).includes(value)));
      const key = platform === "win32" ? args.at(-1).match(/GetBytes\('([^']+)'\)/)?.[1] : args.at(-1);
      assert.ok(key);
      if (operation === "save") {
        vault.set(key, Buffer.from(input));
        return result(0, platform === "win32" ? "protected-" + vault.size : "");
      }
      if (!vault.has(key)) return result(platform === "darwin" ? 44 : 1);
      if (operation === "load") return result(0, vault.get(key));
      assert.equal(operation, "delete");
      vault.delete(key);
      return result(0);
    };
    const ids = [randomUUID(), randomUUID()];
    const open = (index) => createAttributionCredentialStore({
      memoraxCodeHome: f.home, installId: ids[index], platform, env: {},
      runtime: { runner, systemRoot: "C:\\Windows", localAppData: f.root },
    });
    for (const i of [0, 1]) {
      assert.equal(await open(i).load(), null);
      assert.equal((await open(i).createIfAbsent(secrets[i])).created, true);
    }
    assert.equal(vault.size, 2);
    for (const i of [0, 1]) {
      assert.ok(await open(i).load() === secrets[i]);
      assert.equal((await open(i).createIfAbsent(secrets[1 - i])).created, false);
      assert.equal((await open(i).delete()).deleted, true);
      assert.equal(await open(i).load(), null);
    }
  });
}

test("H3 preserve path-based identity pending a decision on physical aliases", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t);
  const alias = join(f.root, "profile-link");
  const mixedCase = join(f.root, "WORKBUDDY");
  await symlink(f.workBuddyHome, alias, "dir");
  const paths = [f.workBuddyHome, alias];
  if ((await stat(mixedCase).catch(() => null))?.ino === (await stat(f.workBuddyHome)).ino) paths.push(mixedCase);
  const options = { ...f, memoraxCodeHome: f.home };
  await setAttributionConsent(true, options);
  const ids = new Set();
  for (const workBuddyHome of paths) {
    const { install, path } = await ensureAttributionInstall({
      ...options, workBuddyHome, credentialBackend: { ...f.credentialBackend, key: workBuddyHome },
    });
    ids.add(install.install_id);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.ok(!(await readFile(path, "utf8")).includes("at1_"));
    assert.equal((await stat(workBuddyHome)).ino, (await stat(f.workBuddyHome)).ino);
  }
  t.diagnostic("same directory, distinct path identities " + ids.size);
  assert.equal(ids.size, paths.length);
});

test("unverified legacy releases and unknown sources cannot claim WorkBuddy", async (t) => {
  const f = await fixture(t);
  const options = { ...f, memoraxCodeHome: f.home };
  await setAttributionConsent(true, options);
  const dir = join(f.home, "adapters/workbuddy/install-attribution");
  await mkdir(dir, { recursive: true });
  const file = join(dir, workBuddyProfileKey(f.workBuddyHome) + ".json");
  for (const data of [{ plugin_version: "unknown" }, { plugin_version: "0.1.25-preview.2", utm_source: "unknown" }]) {
    await writeFile(file, JSON.stringify({
      version: 1, client: "workbuddy", install_id: UUID, event_id: randomUUID(),
      event_name: "plugin_activated", event_time: new Date().toISOString(), ...data,
    }));
    await assert.rejects(ensureAttributionInstall(options));
    assert.equal(f.credentials.size, 0);
    assert.deepEqual((await readAttributionQueue(options)).events, []);
  }
});
