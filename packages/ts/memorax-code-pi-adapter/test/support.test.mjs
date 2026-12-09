import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultPiHome } from "../src/adapter-paths.mjs";
import { enablePiAdapter } from "../src/config.mjs";
import { fixture } from "./support.mjs";

test("Pi native directory overrides and the installed status command preserve literal paths", async t => {
  const { root, options } = fixture(t);
  assert.equal(defaultPiHome({}, root), join(root, ".pi", "agent"));
  const custom = join(root, "custom agent ");
  assert.equal(defaultPiHome({ PI_CODING_AGENT_DIR: custom }, root), custom);
  assert.ok((await enablePiAdapter(options)).enabled);
  const args = [fileURLToPath(new URL("../src/cli.mjs", import.meta.url)), "status", "--json",
    "--pi-home", options.piHome, "--memorax-code-home", options.memoraxCodeHome];
  const status = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).piHome, options.piHome);
});
