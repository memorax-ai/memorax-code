import assert from "node:assert/strict";
import fs, { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { withJsonFileLockAsync } from "../../../memorax-code-adapter-common/src/config-utils.mjs";
import { recordWorkBuddyFirstUse } from "../../../memorax-code-adapter-common/src/attribution/client.mjs";
import { persistFirstUseIntent } from "../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs";
import { attributionSessionBindingsPath, bindAttributionSession, resolveAttributionSession } from "../../../memorax-code-adapter-common/src/attribution/session-binding.mjs";
import { scenario, until } from "./review-support.mjs";

for (const collide of [false, true]) {
  test("first use orders binding publication while profile is busy: " + collide, async (t) => {
    const f = await scenario(t);
    const a = await f.a.start("live");
    const b = await f.b.start("earlier");
    await f.send();
    const hit = (item, sessionId) => ({ ...f.options, status: "matched", homeKey: f.consent().home_key,
      sessionId, profileKey: item.install.profile_key, installId: item.install.install_id,
      bindingId: item.bindingId, generation: item.install.consent_generation,
      firstUseAt: new Date().toISOString(), pendingEventId: randomUUID() });
    assert.equal(await persistFirstUseIntent(hit(b, "earlier")), true);
    let writing, binding, profileBlocked = false, bindingBlocked = false, bindingStarted = false;
    await withJsonFileLockAsync(f.a.file, async () => {
      const open = fs.openSync;
      const bindingLock = attributionSessionBindingsPath(f.home) + ".lock";
      // Observe actual failed lock acquisitions, rather than guessing when
      // the first-use writer has reached its profile lock.
      fs.openSync = function (path, ...args) {
        try { return open.call(this, path, ...args); }
        catch (error) {
          if (error.code === "EEXIST" && path === f.a.file + ".lock") profileBlocked = true;
          if (error.code === "EEXIST" && path === bindingLock && bindingStarted) bindingBlocked = true;
          throw error;
        }
      };
      syncBuiltinESMExports();
      try {
        const current = hit(a, "live");
        delete current.pendingEventId;
        const start = performance.now();
        writing = recordWorkBuddyFirstUse(current).then((result) => {
          assert.ok(performance.now() - start <= 350);
          return result;
        });
        await until(() => profileBlocked, 250);
        assert.ok(existsSync(bindingLock), "first-use writer must hold the binding lock");
        bindingStarted = true;
        binding = bindAttributionSession({ ...f.options, profileKey: b.install.profile_key,
          installId: b.install.install_id, sessionId: collide ? "live" : "different",
          allowInitializing: true, signal: AbortSignal.timeout(800) });
        await until(() => bindingBlocked, 200);
      } finally {
        fs.openSync = open;
        syncBuiltinESMExports();
      }
    });
    await Promise.all([writing, binding]);
    const resolution = await resolveAttributionSession({ ...f.options, sessionId: "live" });
    assert.equal(resolution.status, collide ? "ambiguous" : "matched");
    await f.send();
    await f.send();
    const events = f.calls.flatMap((c) => c.body.events ?? []).filter((e) => e.event_name === "plugin_used");
    assert.equal(events.filter((e) => e.install_id === b.install.install_id).length, 1);
    assert.equal(events.filter((e) => e.install_id === a.install.install_id).length, 1);
  });
}
