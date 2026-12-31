import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import registerPackage from "../src/package-entry.mjs";

test("Pi package exposes only one Skill alongside a managed installation", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-package-"));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  try {
    const handlers = new Map();
    registerPackage({
      on(name, callback) { handlers.set(name, callback); },
      registerCommand(name, command) { handlers.set(name, command); },
    });
    assert.equal(handlers.size, 2);
    let notice;
    await handlers.get("memorax-work-status").handler("", { ui: { notify(text) { notice = text; } } });
    assert.match(notice, /skill:memorax-code/);
    assert.match(notice, /memorax-cli --lightweight status/);
    assert.match(notice, /memorax-cli status/);
    assert.match(notice, /Omitted clients are disabled/);
    assert.match(notice, /memorax-code start --clients cursor,pi/);
    assert.doesNotMatch(notice, /memorax-code setup/);
    const discover = handlers.get("resources_discover");
    const first = discover();
    assert.equal(first.skillPaths.length, 1);
    assert.ok(existsSync(first.skillPaths[0]));
    assert.equal(existsSync(join(root, "extensions")), false);
    mkdirSync(join(root, "skills", "memorax-code"), { recursive: true });
    assert.deepEqual(discover(), {});
  } finally {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
    rmSync(root, { recursive: true, force: true });
  }
});
