import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runAttributionCli } from "../../dist/attribution/cli.js";
import { scenario } from "./review-support.mjs";

const cli = fileURLToPath(new URL("../../dist/memorax-code.js", import.meta.url));

test("attribution rejects unsupported arguments before changing either installation", async (t) => {
  const f = await scenario(t);
  await f.a.start("a");
  await f.b.start("b");
  const snapshot = async () => JSON.stringify([f.consent(), f.a.read(), f.b.read(), await f.shared(), await f.outbox(), f.calls]);
  const before = await snapshot();
  const invoke = (...args) => spawnSync(process.execPath, [cli, "attribution", ...args], {
    encoding: "utf8", timeout: 5000,
    env: { ...process.env, HOME: f.root, MEMORAX_CODE_HOME: f.home },
  });
  for (const args of [["disable", "--dry-run"], ["disable", "--workbuddy-home", f.a.config.workBuddyHome],
    ["status", "--yes"], ["enable", "--yes=false"], ["pair", "--workbuddy-home"], ["disable", "extra"]]) {
    const child = invoke(...args);
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stdout, /Usage: memorax-code attribution/);
    assert.equal(await snapshot(), before);
  }
  for (const args of [["status", "--home", f.home], ["status", "--home=" + f.home]]) {
    const child = invoke(...args);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(JSON.parse(child.stdout).enabled, true);
  }
  assert.equal(invoke("--help").status, 0);
  assert.equal((await runAttributionCli(["enable", "--yes"], f.home)).ok, true);
  const stopped = await f.manage("disable");
  assert.equal(stopped.ok, true);
  assert.equal(stopped.retiredInstallations, 2);
});
