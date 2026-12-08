import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const parserTest = fileURLToPath(new URL("./workbuddy-winget-parser.test.mjs", import.meta.url));

test("real YAML tests may skip locally without a module, but fail closed in GitHub Actions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workbuddy-winget-environment-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PATH: dirname(process.execPath), HOME: root, USERPROFILE: root,
    TMPDIR: root, TMP: root, TEMP: root, MEMORAX_CODE_HOME: join(root, "state") };
  for (const name of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const run = (extra) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", parserTest], {
    cwd: root, env: { ...env, ...extra }, encoding: "utf8", timeout: 30_000,
  });
  const local = run({});
  assert.equal(local.status, 0, local.stdout + local.stderr);
  assert.match(local.stdout, /# pass 2\b/);
  assert.match(local.stdout, /# skipped 8\b/);

  const missing = run({ GITHUB_ACTIONS: "true" });
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /WORKBUDDY_YAML_MODULE is required in GitHub Actions/);
  assert.match(missing.stdout, /# skipped 0\b/);

  const invalid = join(root, "invalid-yaml.mjs");
  await writeFile(invalid, "export const parseDocument = null;\n");
  for (const module of [join(root, "missing-yaml.mjs"), invalid]) {
    const failed = run({ GITHUB_ACTIONS: "true", WORKBUDDY_YAML_MODULE: module });
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.match(failed.stdout, /# skipped 0\b/);
  }
});
