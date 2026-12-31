import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { pairingIdentity } from "../../dist/attribution/delivery.js";
import { scenario } from "./review-support.mjs";

const encode = (value) => Buffer.from(value).toString("base64url");

test("P2-07 recoverable credential content never leaves the pairing boundary", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.send();
  const key = f.vault.get("a");
  const prefix = process.env.MEMORAX_CODE_ATTRIBUTION_PAIR_URL;
  let token;
  const sender = f.sender(() => ({ ok: true, authorization_url: prefix + token }));
  const pair = () => sender.pair(f.a.profileKey);
  for (const length of [16, 32, 128]) {
    token = "a".repeat(length);
    assert.equal(await pair(), prefix + token);
  }
  const cases = [key.slice(4), encode(encode(key)), encode(key.slice(4)), encode(encode(key.slice(4))),
    Buffer.from(key.slice(4)).toString("hex"), "ticket-" + key.slice(4)];
  let exposed = 0;
  for (token of cases) {
    try { await pair(); ++exposed; }
    catch (error) { assert.equal(error.message, "Invalid pairing session"); }
  }
  assert.equal(exposed, 0);
});

test("NEW-08 local proof binds the trusted pairing prefix before any remote work", async (t) => {
  const f = await scenario(t);
  await f.a.start();
  await f.send();
  const correct = process.env.MEMORAX_CODE_ATTRIBUTION_PAIR_URL;
  process.env.MEMORAX_CODE_ATTRIBUTION_PAIR_URL = "https://account.invalid/wrong/";
  const { proof } = pairingIdentity(f.home, f.a.profileKey);
  process.env.MEMORAX_CODE_ATTRIBUTION_PAIR_URL = correct;
  await assert.rejects(f.sender().pair(f.a.profileKey, proof));
  assert.equal(f.calls.filter((r) => r.path === "/v1/pairing-sessions").length, 0);
  delete process.env.MEMORAX_CODE_ATTRIBUTION_PAIR_URL;
  process.env.MEMORAX_CODE_BACKEND_TOKEN = "fixture";
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => { ++requests; return Response.json({ ok: false }); });
  await assert.rejects(f.manage("pair", "--workbuddy-home", f.a.config.workBuddyHome));
  assert.equal(requests, 0);
});

test("P2-01 cancellation releases the timeout even if the transport ignores abort", () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { postAttributionJson } from "../../dist/provider/attribution/client.js";
    const shutdown = new AbortController();
    const task = postAttributionJson(async () => new Promise(() => {}), new URL("https://ingest.invalid/v1/installations/revoke"), {
      method: "POST", headers: { authorization: "Bearer at1_" + "k".repeat(43) },
      body: JSON.stringify({ install_id: "11111111-1111-4111-8111-111111111111" }), signal: shutdown.signal,
    });
    shutdown.abort();
    await task.then(() => process.exit(3), () => {});
  `], { cwd: new URL(".", import.meta.url), timeout: 2200, encoding: "utf8" });
  assert.equal(child.status, 0);
});
