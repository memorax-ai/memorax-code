import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { scenario } from "./review-support.mjs";

// Exit inside the publication operation, without running finally or releasing
// the JSON locks. The parent reopens the same home with the real lock reaper.
const interrupt = String.raw`
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { recordWorkBuddyFirstUse } from "../../../memorax-code-adapter-common/src/attribution/client.mjs";
import { disableAttribution } from "../../dist/attribution/revocations.js";
import { drainAttributionQueue } from "../../dist/attribution/event-queue.js";
import { createAttributionDelivery } from "../../dist/attribution/delivery.js";
const { point, home, target, snapshot, credential } = JSON.parse(fs.readFileSync(0, "utf8"));
const match = {
  use: (row) => !!row.used,
  owned: (row) => row.activated.delivery_state === "backend_owned" && row.used.delivery_state === "pending",
  backend: (row) => row.events.length === 2,
  confirmed: (row) => row.activated.delivery_state === "confirmed",
  stop: (row) => !row.enabled && row.cleanup_pending,
  cleared: (row) => row.events.length === 0,
  receipt: (row) => row.confirmed_revocations.length === 1,
};
const rename = fs.renameSync, sync = fs.fsyncSync;
let published = false;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (to === target && match[point](JSON.parse(fs.readFileSync(to, "utf8")))) {
    published = true;
    if (process.platform === "win32") process.exit(86);
  }
};
fs.fsyncSync = (fd) => {
  sync(fd);
  if (published && fs.fstatSync(fd).isDirectory()) process.exit(86);
};
syncBuiltinESMExports();
if (point === "use") await recordWorkBuddyFirstUse(snapshot);
if (point === "backend" || point === "owned") await drainAttributionQueue(home);
if (point === "stop" || point === "cleared") await disableAttribution(home);
if (point === "confirmed" || point === "receipt") {
  const delivery = createAttributionDelivery(home, async (_, init) => {
    const body = JSON.parse(init.body);
    if (point === "confirmed" && body.events) fs.writeSync(1, JSON.stringify(body.events));
    return Response.json({ ok: true, confirmed_event_ids: body.events?.map((e) => e.event_id) });
  }, () => ({ load: async () => credential, delete: async () => { throw new Error("early delete"); } }));
  await delivery.drain();
  await delivery.close();
}
process.exit(87);
`;

for (const point of ["use", "backend", "owned", "confirmed", "stop", "cleared", "receipt"]) {
  test("crash recovery after durable publication: " + point, async (t) => {
    const f = await scenario(t);
    const { install, env, bindingId } = await f.a.start();
    if (point !== "use") await f.search(env);
    if (["confirmed", "receipt"].includes(point)) await f.drain();
    if (point === "receipt") await f.manage("disable");
    const target = ({
      backend: join(f.runtime, "backend-outbox.json"),
      receipt: join(f.runtime, "backend-outbox.json"),
      stop: join(f.runtime, "consent.json"),
      cleared: join(f.runtime, "outbox.json"),
    })[point] ?? f.a.file;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", interrupt], {
      cwd: new URL(".", import.meta.url), timeout: 8000, encoding: "utf8",
      input: JSON.stringify({
        point, home: f.home, target, credential: f.vault.get("a"),
        snapshot: { ...f.options, sessionId: "s", bindingId, profileKey: f.a.profileKey,
          generation: install.consent_generation, installId: install.install_id, status: "matched" },
      }),
    });
    assert.equal(child.status, 86, "failed to reach crash boundary " + point);
    const stopping = ["stop", "cleared", "receipt"].includes(point);
    if (stopping) {
      assert.equal(f.consent().enabled, false);
      assert.equal((await f.a.start()).enabled, false);
      assert.equal((await f.search(env)).ok, true);
      await f.send();
      assert.deepEqual(f.calls.map((call) => call.path), point === "receipt" ? [] : ["/v1/installations/revoke"]);
      assert.equal(f.a.read(), null);
      assert.equal(f.vault.size, 0);
      assert.equal((await f.manage("status")).pendingRevocations, 0);
    } else {
      const before = f.a.read();
      const markers = (row) => [row.activated, row.used].map((e) => [e.event_id, e.event_time]);
      assert.equal(before.activated.event_id, install.activated.event_id);
      if (point === "use") assert.equal(before.used.delivery_state, "pending");
      if (point === "owned") assert.equal(before.used.delivery_state, "pending");
      if (point === "confirmed") assert.equal(before.activated.delivery_state, "confirmed");
      await f.send();
      const after = f.a.read();
      assert.deepEqual(markers(after), markers(before));
      assert.equal(after.activated.delivery_state, "confirmed");
      assert.equal(after.used.delivery_state, "confirmed");
      const retried = f.calls.filter((call) => call.path === "/v1/events").flatMap((call) => call.body.events);
      const attempted = point === "confirmed" ? JSON.parse(child.stdout) : [];
      if (point === "confirmed") {
        // The child attempted both. Only its first confirmation reached disk.
        assert.deepEqual(attempted.map((e) => [e.event_id, e.event_time]), markers(before));
        assert.deepEqual(retried, [attempted[1]]);
      }
      const sent = [...attempted.slice(0, 1), ...retried];
      assert.deepEqual(sent.map((e) => [e.event_id, e.event_time]), markers(before));
    }
    assert.deepEqual((await f.outbox()).events, []);
    assert.deepEqual((await f.shared()).events, []);
    f.calls.length = 0;
    await f.send();
    assert.deepEqual(f.calls, []);
  });
}
