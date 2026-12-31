import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { setAttributionConsent } from "../../../memorax-code-adapter-common/src/attribution/consent.mjs";
import { createAttributionEvent, ensureAttributionInstall } from "../../../memorax-code-adapter-common/src/attribution/install-identity.mjs";
import { validateAttributionBatch } from "../../dist/attribution/event-recorder.js";

test("Backend accepts only first-event markers matching the local installation identity", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memorax-attribution-recorder-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const pluginRoot = join(root, "plugin");
  const workBuddyHome = join(root, "workbuddy");
  await Promise.all([
    mkdir(join(pluginRoot, ".codebuddy-plugin"), { recursive: true }),
    mkdir(workBuddyHome, { recursive: true }),
  ]);
  await writeFile(join(pluginRoot, ".codebuddy-plugin", "plugin.json"), JSON.stringify({ version: "2.3.4" }));
  let credential = null;
  const credentialBackend = {
    async load() { return credential; },
    async save(value) { credential = value; },
    async delete() { const existed = credential !== null; credential = null; return existed; },
  };
  await setAttributionConsent(true, { memoraxCodeHome: home });
  const result = await ensureAttributionInstall({ memoraxCodeHome: home, pluginRoot, workBuddyHome, credentialBackend });
  const installation = {
    install_id: result.install.install_id,
    utm_source: result.install.utm_source,
    plugin_version: result.install.plugin_version,
    profile_key: result.profileKey,
  };
  const event = createAttributionEvent(result.install, "plugin_activated");
  const batch = { installations: [installation], events: [event] };

  assert.deepEqual(await validateAttributionBatch(home, batch), batch);
  const changedTime = new Date(Date.parse(event.event_time) + 1).toISOString();
  await assert.rejects(validateAttributionBatch(home, { ...batch, events: [{ ...event, event_time: changedTime }] }), /local first-event marker/);
  await assert.rejects(validateAttributionBatch(home, { ...batch, events: [{ ...event, private_data: "must not be accepted" }] }), /invalid/);
  await assert.rejects(validateAttributionBatch(home, { ...batch, installations: [{ ...installation, plugin_version: "9.9.9" }] }), /local identity/);
});
