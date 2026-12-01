import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createRuntimeObservation } from "../src/hooks/runtime-observation.mjs";

async function temporaryHome(t) {
  const home = await mkdtemp(join(tmpdir(), "runtime-observation-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

for (const client of ["cursor", "trae", "qoder", "codebuddy", "workbuddy"]) {
  test(`${client} reads only its exact runtime observation schema`, async t => {
    const home = await temporaryHome(t);
    const plugin = client === "codebuddy" || client === "workbuddy";
    const homeField = plugin ? "codeBuddyHome" : `${client}Home`;
    const observation = createRuntimeObservation({ client: plugin ? "codebuddy" : client, homeField, plugin });
    const path = observation.path(home, client);
    assert.equal(path, join(home, "adapters", client, "runtime-observed.json"));
    assert.equal(await observation.read(home, client), undefined);
    const identity = plugin ? { client, pluginVersion: "1.0" } : { runtimeDigest: "a".repeat(64) };
    const record = await observation.write({ memoraxCodeHome: home, ...identity, [homeField]: "fixture", unrelated: true });
    assert.deepEqual(record, { version: 1, ...identity, [homeField]: "fixture", observedAt: record.observedAt });
    assert.deepEqual(await observation.read(home, client), record);
    assert.equal(await readFile(path, "utf8"), `${JSON.stringify(record, null, 2)}\n`);
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
    for (const invalid of [
      { version: 2 }, { [homeField]: " " }, { observedAt: "invalid" }, { observedAt: 1 }, { unexpected: true },
      ...(plugin ? [{ client: "other" }, { pluginVersion: "" }] : [{ runtimeDigest: "A".repeat(64) }, { runtimeDigest: [identity.runtimeDigest] }]),
    ]) {
      await writeFile(path, JSON.stringify({ ...record, ...invalid }));
      assert.equal(await observation.read(home, client), undefined);
    }
  });
}

test("concurrent observation writes publish one complete record and clean temporary files after failure", async t => {
  const home = await temporaryHome(t);
  const observation = createRuntimeObservation({ client: "cursor", homeField: "cursorHome" });
  const path = observation.path(home);
  const records = await Promise.all(Array.from({ length: 16 }, (_, index) => observation.write({
    memoraxCodeHome: home, cursorHome: `fixture-${index}`, runtimeDigest: "b".repeat(64),
  })));
  const stored = await observation.read(home);
  assert.ok(stored);
  assert.deepEqual(stored, records.find(record => record.cursorHome === stored.cursorHome));
  await rm(path);
  await mkdir(path);
  await assert.rejects(observation.write({ memoraxCodeHome: home, cursorHome: "fixture", runtimeDigest: "c".repeat(64) }));
  assert.deepEqual(await readdir(dirname(path)), ["runtime-observed.json"]);
});
