import { readFileSync } from "node:fs";
import { readAcceptance } from "../shared/client-acceptance.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { pinNodeVersions, readNodeVersions } from "../shared/client-acceptance.mjs";
import { acceptedMatrix, acceptedReleases, baselineRelease, validateLinuxRelease } from "./cursor-app-release.mjs";

const source = (await readFile(new URL("../../../.github/workflows/macos-codex-install.yml", import.meta.url), "utf8"))
  .replaceAll("\r\n", "\n");

// Execute these jobs' actual gates and shell blocks; source contracts complement
// actionlint and intentionally do not attempt general YAML parsing.
function job(id) {
  const parts = source.split(`\n  ${id}:\n`);
  assert.equal(parts.length, 2);
  return parts[1].split(/\n  [a-z][a-z0-9-]*:\n/)[0];
}

function script(id, name) {
  const step = job(id).split(`      - name: ${name}\n`);
  assert.equal(step.length, 2);
  const body = step[1].split(/\n      - /)[0].match(/^        run: \|\n([\s\S]*)$/m)?.[1];
  assert.ok(body);
  return body.split("\n").map((line) => line.slice(10)).join("\n");
}

function selected(id, options = {}) {
  const condition = job(id).match(/^    if: (.+)$/m)?.[1];
  assert.ok(condition);
  return evaluateCondition(condition, options);
}

// Only a pull request has a native client scope, which selects Cursor unless `cursor` says otherwise.
function evaluateCondition(condition, options = {}) {
  const { event = "pull_request", mode, cancelled = false, cursor = "true" } = options;
  const ready = Object.hasOwn(options, "ready") ? options.ready : "true";
  return Boolean(runInNewContext(condition.replaceAll("needs.package.outputs.artifact-ready", 'needs.package.outputs["artifact-ready"]'), {
    github: { event_name: event }, inputs: event === "workflow_dispatch" ? { mode } : {},
    needs: { scope: { outputs: event === "pull_request" ? { cursor } : {} }, package: { outputs: { "artifact-ready": ready } } },
    always: () => true, cancelled: () => cancelled,
  }, { timeout: 100 }));
}

// Pull requests whose scope selects Cursor, the compatibility monitor and the manual release acceptance run Cursor; a main
// push runs only the package health check, and the other manual modes are diagnostics.
const SELECTIONS = [["pull_request"], ["pull_request", undefined, "false"], ["pull_request", undefined, ""], ["push"], ["schedule"],
  ...["release-acceptance", "package-only", "provider-only", "opencode-initialization-diagnostic", "workbuddy-download-diagnostic"]
    .map((mode) => ["workflow_dispatch", mode])];
const acceptance = (event, mode, cursor = "true") => (event === "pull_request" ? cursor === "true"
  : mode === "release-acceptance");

test("Cursor App jobs follow the pull request scope, retain normal triggers and exclude dedicated manual diagnostics", () => {
  for (const [event, mode, cursor] of SELECTIONS) {
    for (const id of ["cursor-app", "cursor-app-result"]) {
      assert.equal(selected(id, { event, mode, cursor }), acceptance(event, mode, cursor), `${id}: ${event} ${mode} ${cursor}`);
    }
  }
  for (const ready of [undefined, "", "false"]) assert.equal(selected("cursor-app", { ready }), false);
  assert.equal(selected("cursor-app", { cancelled: true }), false);
  assert.equal(selected("cursor-app-result", { ready: "false", cancelled: true }), true);
  const triggers = source.split("\njobs:\n")[0];
  assert.match(triggers, /^  pull_request:\n    branches: \[main\]$/m);
  assert.match(triggers, /^  push:\n    branches: \[main\]$/m);
  assert.doesNotMatch(triggers, /paths(?:-ignore)?:/);
  assert.doesNotMatch(source, /check_cursor_.*_isolation|cursor-.*-proof|cursor-app.*isolation\.yml/);
});

test("Cursor App matrix uses the validated candidate, frozen release inventory and unique public reports", () => {
  const canary = job("cursor-app"), result = job("cursor-app-result");
  assert.match(job("ci-contracts"), /node --test "scripts\/ci\/\*\*\/\*\.test\.mjs"/);
  assert.match(canary, /^    needs: \[scope, package\]$/m);
  assert.match(canary, /^    runs-on: \$\{\{ matrix\.os \}\}$/m);
  assert.match(canary, /^          node-version: \$\{\{ matrix\.nodeVersion \}\}$/m);
  assert.match(canary, /^    name: Cursor App \$\{\{ matrix\.channel \}\} \$\{\{ matrix\.cursor \}\} \(\$\{\{ matrix\.os \}\}, Node \$\{\{ matrix\.node \}\}, \$\{\{ matrix\.profile \}\}\)$/m);
  assert.match(canary, /^      fail-fast: false$/m);
  assert.match(canary, /^      matrix: \$\{\{ fromJSON\(needs\.package\.outputs\.cursor-matrix\) \}\}$/m);
  assert.match(job("package"), /^      cursor-matrix: \$\{\{ steps\.cursor-accepted\.outputs\.matrix \}\}$/m);
  assert.match(canary, /actions\/download-artifact@v8\n        with:\n          name: \$\{\{ needs\.package\.outputs\.package-artifact-name \}\}\n          path: dist\/npm\/tarballs/);
  assert.match(canary, /actions\/download-artifact@v8\n        with:\n          name: \$\{\{ needs\.package\.outputs\.cursor-releases-artifact-name \}\}\n          path: \$\{\{ runner\.temp \}\}\/cursor-app-releases/);
  const uploads = canary.split("      - uses: actions/upload-artifact@v7\n").slice(1);
  assert.equal(uploads.length, 2);
  for (const upload of uploads) {
    assert.match(upload, /^        if: always\(\)$/m);
    assert.match(upload, /^          if-no-files-found: error$/m);
    assert.match(upload, /attempt\$\{\{ github\.run_attempt \}\}/);
  }
  assert.match(canary, /cursor-app-report\/report\.json/);
  assert.match(canary, /cursor-acceptance\/result\.json/);
  assert.match(canary, /PACKAGE_SHA256: \$\{\{ needs\.package\.outputs\.package-sha256 \}\}/);
  assert.match(result, /^    needs: \[scope, package, cursor-app\]$/m);
  assert.doesNotMatch(canary + result, /continue-on-error:/);
  assert.doesNotMatch(canary, /resolve-linux|api\/download|latest\.json/);
});

test("Cursor lifecycle and desktop GUI drivers are retired; L1 retains the package smoke", () => {
  assert.doesNotMatch(job("cursor-app"), /cursor-lifecycle|cursor-app-macos|cursor-app-windows/);
  const lifecycle = readFileSync(new URL("../platform/platform-lifecycle.mjs", import.meta.url), "utf8");
  assert.match(lifecycle, /for \(const client of \["cursor", "qoder", "antigravity", "pi"\]/);
  assert.ok(lifecycle.includes("ci/${client}/${client}-npm-package-smoke.mjs"));
});

test("Cursor PR and release read pinned inventory once; latest resolution belongs to the radar", () => {
  const steps = job("package").split("\n      - ");
  const pinned = steps.find((step) => step.includes("id: cursor-accepted"));
  const upload = steps.find((step) => step.startsWith("uses: actions/upload-artifact@v7") && step.includes("name: cursor-app-releases-attempt"));
  assert.ok(pinned && upload);
  assert.doesNotMatch(job("package"), /cursor-app-release\.mjs resolve-/);
  assert.match(pinned, /MATRIX_MODE: \$\{\{ inputs\.mode == 'release-acceptance'/);
  for (const [event, mode, cursor] of SELECTIONS) {
    assert.equal(evaluateCondition(pinned.match(/^        if: (.+)$/m)[1], { event, mode, cursor }), acceptance(event, mode, cursor));
  }
  assert.match(upload, /if-no-files-found: error/);
});

test("Cursor blocking matrices are one accepted Linux probe and retired desktop diagnostics are rejected", () => {
  const section = readAcceptance("cursor"), releases = acceptedReleases(section);
  for (const mode of ["pr", "release"]) {
    assert.deepEqual(acceptedMatrix(releases, { mode }).include.map((row) => [row.os, row.node, row.profile, row.channel]),
      [["ubuntu-24.04", "24", "probe", "accepted"]]);
  }
  assert.throws(() => acceptedMatrix(releases, { mode: "diagnostic" }));
  const radar = readFileSync(new URL("../../../.github/workflows/compat-radar.yml", import.meta.url), "utf8");
  assert.match(radar, /latest 24 --profile full/);
});

test("the Linux entrypoint preserves quoted candidate inputs and every failure", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cursor-app-workflow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = "memorax-memorax-code-fixture with spaces.tgz";
  for (const kind of ["missing", "single", "multiple", "directory", "symlink", "failed"]) {
    const cwd = join(root, kind), tarballs = join(cwd, "dist/npm/tarballs"), candidate = join(tarballs, name);
    const calls = join(cwd, "calls"), runnerTemp = join(cwd, "runner temp");
    await mkdir(tarballs, { recursive: true });
    if (["single", "multiple", "failed"].includes(kind)) await writeFile(candidate, "synthetic tarball");
    if (kind === "multiple") await writeFile(join(tarballs, "memorax-memorax-code-other.tgz"), "second");
    if (kind === "directory") await mkdir(candidate);
    if (kind === "symlink") { await writeFile(join(cwd, "target"), "fixture"); await symlink(join(cwd, "target"), candidate); }
    const actual = spawnSync("/bin/bash", ["-e", "-o", "pipefail", "-c",
      `node() { printf '%s\\n' "$@" > "$CALLS"; return "$RESULT"; }\n${script("cursor-app", "Verify isolated native Cursor App writeback")}`], {
      cwd, encoding: "utf8", timeout: 5000,
      env: { PATH: "/usr/bin:/bin", HOME: cwd, RUNNER_TEMP: runnerTemp, CALLS: calls,
        RESULT: kind === "failed" ? "7" : "0", CURSOR_RELEASE: "accepted", CURSOR_NODE: "24", CURSOR_PROFILE: "probe" },
    });
    assert.ifError(actual.error);
    const invoked = ["single", "failed"].includes(kind);
    assert.equal(actual.status, invoked ? kind === "failed" ? 7 : 0 : 1, kind);
    if (invoked) assert.deepEqual((await readFile(calls, "utf8")).trimEnd().split("\n"),
      ["scripts/ci/cursor/cursor-app-container-check.mjs", `dist/npm/tarballs/${name}`, join(runnerTemp, "cursor-app-report"),
        join(runnerTemp, "cursor-app-releases/cursor-app-releases.json"), "accepted", "24", "--profile", "probe", "--report", join(runnerTemp, "cursor-acceptance/result.json")]);
    else await assert.rejects(readFile(calls), { code: "ENOENT" });
  }
});
