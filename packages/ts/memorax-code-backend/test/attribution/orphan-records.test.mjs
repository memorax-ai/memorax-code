import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { withJsonFileLockAsync } from "../../../memorax-code-adapter-common/src/config-utils.mjs";
import { scenario } from "./review-support.mjs";

const interrupted = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { recordWorkBuddyFirstUse } from "../../../memorax-code-adapter-common/src/attribution/client.mjs";
import { persistFirstUseIntent } from "../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs";
import { bindAttributionSession } from "../../../memorax-code-adapter-common/src/attribution/session-binding.mjs";
import { drainAttributionQueue } from "../../dist/attribution/event-queue.js";
import { disableAttribution } from "../../dist/attribution/revocations.js";
const { home, target, op, snapshot } = JSON.parse(fs.readFileSync(0, "utf8"));
const rename = fs.renameSync;
fs.renameSync = (source, dest) => {
  if (dest === target) process.exit(88);
  return rename(source, dest);
};
syncBuiltinESMExports();
if (op === "intent") await persistFirstUseIntent(snapshot);
else if (op === "use" || op === "outbox") await recordWorkBuddyFirstUse(snapshot);
else if (op === "session-bindings") await bindAttributionSession({ ...snapshot, sessionId: "other" });
else if (op === "backend-outbox") await drainAttributionQueue(home);
else await disableAttribution(home);
process.exit(89);
`;

for (const op of ["use", "outbox", "backend-outbox", "session-bindings", "consent", "recovery"]) {
  test("NEW-02 remove only abandoned private writes after fsync before publishing " + op, async (t) => {
    const f = await scenario(t);
    const { install, bindingId } = await f.a.start();
    const target = op === "use" ? f.a.file : join(f.runtime, op + ".json");
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", interrupted], {
      cwd: new URL(".", import.meta.url), timeout: 8000, encoding: "utf8",
      input: JSON.stringify({ home: f.home, op, target,
        snapshot: { ...f.options, sessionId: "s", bindingId, profileKey: f.a.profileKey,
          generation: install.consent_generation, installId: install.install_id, status: "matched" } }),
    });
    assert.equal(child.status, 88, "must reach rename");
    const leftover = async () => (await readdir(dirname(target))).filter((name) => name.startsWith(basename(target) + ".") && name.endsWith(".tmp"));
    assert.equal((await leftover()).length, 1);
    await f.manage("disable");
    await f.send();
    await f.manage("disable");
    assert.deepEqual(await leftover(), []);
    assert.equal((await f.manage("status")).cleanupPending, false);
    assert.equal(f.vault.size, 0);
  });
}

test("NEW-02 live writer, unrelated records and near matches survive cleanup", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  const target = join(f.runtime, "outbox.json");
  const active = target + "." + process.pid + "." + randomUUID() + ".tmp";
  const near = target + ".other.123.tmp";
  const foreign = join(f.runtime, "another.json.123." + randomUUID() + ".tmp");
  const original = await readFile(target);
  for (const file of [active, near, foreign]) await writeFile(file, original, { mode: 0o600 });
  await f.manage("disable");
  for (const file of [active, near, foreign]) assert.ok((await readFile(file)).equals(original));
  assert.equal((await f.manage("status")).cleanupPending, true);
});

test("NEW-02 do not scavenge an unverified generation or a foreign-home temporary record", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  const pid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
  const data = f.a.read();
  const wrong = f.a.file + "." + pid + "." + randomUUID() + ".tmp";
  const foreign = join(f.runtime, "consent.json.") + pid + "." + randomUUID() + ".tmp";
  const rows = [
    [wrong, JSON.stringify({ ...data, consent_generation: data.consent_generation + 1 })],
    [foreign, JSON.stringify({ ...f.consent(), home_key: "1".repeat(64) })],
  ];
  for (const [file, value] of rows) await writeFile(file, value, { mode: 0o600 });
  await f.manage("disable");
  await f.send();
  for (const [file, value] of rows) assert.equal(await readFile(file, "utf8"), value);
  assert.equal((await f.manage("status")).temporaryRecords, 2);
  assert.equal((await f.manage("status")).cleanupPending, true);
});

for (const name of ["first-use-intents", "individual", "first-use-overflow"]) {
  test("R9-03 interrupted intent is counted and retired, " + name, async (t) => {
    const f = await scenario(t);
    const { install, bindingId } = await f.a.start();
    await f.send();
    const id = randomUUID();
    const target = join(f.runtime, (name === "individual" ? "first-use-" + id : name) + ".json");
    const snapshot = { ...f.options, sessionId: "s", bindingId, profileKey: f.a.profileKey, homeKey: install.home_key,
      generation: install.consent_generation, installId: install.install_id, pendingEventId: id, firstUseAt: new Date().toISOString() };
    const child = () => spawnSync(process.execPath, ["--input-type=module", "-e", interrupted], {
      cwd: new URL(".", import.meta.url), timeout: 8000, encoding: "utf8",
      input: JSON.stringify({ home: f.home, op: "intent", target: name === "first-use-overflow"
        ? join(f.runtime, "first-use-intents.json") : target, snapshot }),
    });
    const result = name === "individual" ? await withJsonFileLockAsync(join(f.runtime, "first-use-intents.json"), child) : child();
    assert.equal(result.status, 88);
    const names = (await readdir(f.runtime)).filter((item) => item.endsWith(".tmp"));
    assert.equal(names.length, 1);
    let file = join(f.runtime, names[0]);
    if (name === "first-use-overflow") {
      // The previous format used the same schema and a second shared file.
      const { rename } = await import("node:fs/promises");
      const legacy = file.replace("first-use-intents.json.", "first-use-overflow.json.");
      await rename(file, legacy);
      file = legacy;
    }
    assert.equal(JSON.parse(await readFile(file, "utf8")).intents[0].event_id, id);
    assert.equal((await f.manage("status")).temporaryRecords, 1);
    await f.manage("disable");
    await f.send();
    await f.manage("disable");
    assert.equal((await f.manage("status")).temporaryRecords, 0);
    await assert.rejects(readFile(file), { code: "ENOENT" });
    assert.equal(f.vault.size, 0);
    assert.equal(f.calls.filter((c) => c.path.endsWith("revoke")).length, 1);
  });

  test("R9-03 a damaged intent cannot hold withdrawal hostage, " + name, async (t) => {
    const f = await scenario(t);
    const { env } = await f.a.start();
    await f.send();
    await withJsonFileLockAsync(join(f.runtime, "session-bindings.json"), () => f.search(env));
    const path = join(f.runtime, "first-use-intents.json");
    const bytes = await readFile(path, "utf8");
    const row = JSON.parse(bytes).intents[0];
    const target = join(f.runtime, (name === "individual" ? "first-use-" + row.event_id : name) + ".json");
    const damaged = bytes.slice(0, bytes.lastIndexOf("}"));
    await writeFile(target, damaged, { mode: 0o600 });
    const result = await f.manage("disable");
    assert.equal(result.enabled, false);
    await f.send();
    await f.manage("disable");
    await f.send();
    const status = await f.manage("status");
    assert.equal(status.pendingRevocations, 0);
    assert.equal(f.vault.size, 0);
    assert.equal(f.a.read(), null);
    assert.equal(f.calls.filter((c) => c.path.endsWith("revoke")).length, 1);
    assert.equal(f.calls.flatMap((c) => c.body.events ?? []).some((e) => e.event_name === "plugin_used"), false);
    const quarantined = (await readdir(f.runtime)).filter((entry) => entry.startsWith(basename(target) + ".unresolved-"));
    assert.equal(quarantined.length, 1);
    const preserved = join(f.runtime, quarantined[0]);
    assert.equal(await readFile(preserved, "utf8"), damaged);
    assert.ok(status.cleanupPending && status.unresolvedRecords > 0);
    await f.manage("enable", "--yes");
    const current = await f.a.start();
    await f.send();
    await f.search(env);
    assert.equal(f.a.read().used, undefined);
    await f.search(current.env);
    await f.send();
    assert.equal(f.a.read().used.delivery_state, "confirmed");
    assert.notEqual(f.a.read().used.event_id, row.event_id);
    assert.equal(await readFile(preserved, "utf8"), damaged);
    assert.equal((await f.manage("status")).unresolvedRecords, 1);
  });
}

test("R9-03 retain live, foreign-home, foreign-profile and wrong-generation journal temporaries", async (t) => {
  const f = await scenario(t);
  const { install, bindingId } = await f.a.start();
  await f.send();
  const eventId = randomUUID();
  const base = {
    event_id: eventId, event_time: new Date().toISOString(), binding_id: bindingId, session_id: "s",
    home_key: install.home_key, profile_key: install.profile_key, generation: install.consent_generation, install_id: install.install_id,
  };
  const pid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
  const retain = [];
  for (const [name, owner, change] of [
    ["first-use-intents", process.pid, {}], ["first-use-intents", pid, { home_key: "f".repeat(64) }],
    ["first-use-overflow", pid, { profile_key: f.b.profileKey }],
    ["first-use-" + eventId, pid, { generation: install.consent_generation + 1 }],
  ]) {
    const path = join(f.runtime, name + ".json." + owner + "." + randomUUID() + ".tmp");
    const content = JSON.stringify({ version: 1, intents: [{ ...base, ...change }] });
    await writeFile(path, content, { mode: 0o600 });
    retain.push([path, content]);
  }
  const near = join(f.runtime, "first-use-unrelated.json." + pid + "." + randomUUID() + ".tmp");
  await writeFile(near, "untouched", { mode: 0o600 });
  assert.equal((await f.manage("status")).temporaryRecords, retain.length);
  await f.manage("disable");
  await f.send();
  await f.manage("disable");
  for (const [path, bytes] of retain) assert.equal(await readFile(path, "utf8"), bytes);
  assert.equal(await readFile(near, "utf8"), "untouched");
  const status = await f.manage("status");
  assert.equal(status.temporaryRecords, retain.length);
  assert.equal(status.cleanupPending, true);
  assert.equal(status.pendingRevocations, 0);
  assert.equal(f.vault.size, 0);
});
