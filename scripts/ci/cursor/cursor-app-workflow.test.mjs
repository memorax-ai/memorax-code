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
import { selectCursorMacosRelease } from "./cursor-app-macos-artifact.mjs";
import { selectCursorWindowsRelease } from "./cursor-app-windows-artifact.mjs";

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
  ...["release-acceptance", "package-only", "provider-only", "opencode-initialization-diagnostic", "workbuddy-download-diagnostic", "cursor-desktop-diagnostic"]
    .map((mode) => ["workflow_dispatch", mode])];
const acceptance = (event, mode, cursor = "true") => (event === "pull_request" ? cursor === "true"
  : ["release-acceptance", "cursor-desktop-diagnostic"].includes(mode));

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
  const uploads = canary.split("      - uses: actions/upload-artifact@v7\n");
  assert.equal(uploads.length, 3);
  for (const [index, kind] of [[1, "lifecycle"], [2, "app"]]) {
    assert.match(uploads[index], index === 1 ? /^        if: always\(\) && matrix.profile == 'full'$/m : /^        if: always\(\)$/m);
    assert.match(uploads[index], new RegExp(`^          path: \\$\\{\\{ runner\\.temp \\}\\}/cursor-${kind}-report/report\\.json$`, "m"));
    assert.match(uploads[index], /^          if-no-files-found: error$/m);
    assert.match(uploads[index], new RegExp(`^          name: cursor-${kind}-\\$\\{\\{ matrix\\.os \\}\\}-\\$\\{\\{ matrix\\.channel \\}\\}-node-\\$\\{\\{ matrix\\.node \\}\\}-report-attempt\\$\\{\\{ github\\.run_attempt \\}\\}$`, "m"));
  }
  assert.match(result, /^    needs: \[scope, package, cursor-app\]$/m);
  assert.doesNotMatch(canary + result, /continue-on-error:/);
  assert.doesNotMatch(canary, /resolve-linux|api\/download|latest\.json/);
});

test("Cursor lifecycle remains in full diagnosis while L1 owns the probe lifecycle", () => {
  const canary = job("cursor-app"), name = "Verify Cursor package lifecycle and saved account";
  const step = canary.split(`      - name: ${name}\n`);
  assert.equal(step.length, 2);
  const lifecycle = step[1].split(/\n      - /)[0];
  assert.match(lifecycle, /^        shell: bash$/m);
  assert.match(lifecycle, /^        if: matrix.profile == 'full'$/m);
  assert.doesNotMatch(lifecycle, /^        continue-on-error:/m);
  assert.ok(canary.indexOf("name: ${{ needs.package.outputs.package-artifact-name }}") < canary.indexOf(`- name: ${name}`));
  assert.ok(canary.indexOf(`- name: ${name}`) < canary.indexOf("- name: Verify isolated native Cursor App writeback"));
  assert.match(script("cursor-app", name), /node scripts\/ci\/cursor\/cursor-lifecycle-check\.mjs "\$1" "\$RUNNER_TEMP\/cursor-lifecycle-report"/);
});

test("Cursor PR and release read pinned inventory once; latest resolution belongs to the radar", () => {
  const steps = job("package").split("\n      - ");
  const pinned = steps.find((step) => step.includes("id: cursor-accepted"));
  const upload = steps.find((step) => step.startsWith("uses: actions/upload-artifact@v7") && step.includes("name: cursor-app-releases-attempt"));
  assert.ok(pinned && upload);
  assert.doesNotMatch(job("package"), /cursor-app-release\.mjs resolve-/);
  assert.match(pinned, /MATRIX_MODE: \$\{\{ inputs\.mode == 'cursor-desktop-diagnostic'/);
  for (const [event, mode, cursor] of SELECTIONS) {
    assert.equal(evaluateCondition(pinned.match(/^        if: (.+)$/m)[1], { event, mode, cursor }), acceptance(event, mode, cursor));
  }
  assert.match(upload, /if-no-files-found: error/);
});

test("Cursor blocking matrices are one accepted Linux probe and desktop diagnosis stays explicit", () => {
  const section = readAcceptance("cursor"), releases = acceptedReleases(section);
  for (const mode of ["pr", "release"]) {
    assert.deepEqual(acceptedMatrix(releases, { mode }).include.map((row) => [row.os, row.node, row.profile, row.channel]),
      [["ubuntu-24.04", "24", "probe", "accepted"]]);
  }
  assert.equal(acceptedMatrix(releases, { mode: "diagnostic" }).include.length, 3);
  const radar = readFileSync(new URL("../../../.github/workflows/compat-radar.yml", import.meta.url), "utf8");
  assert.match(radar, /latest 24 --profile full/);
});

test("workflow entrypoints preserve platform selection, quoted inputs and every failure", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cursor-app-workflow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = "memorax-memorax-code-fixture with spaces.tgz";
  for (const [runnerOs, entrypoint] of [["Linux", "container"], ["macOS", "macos"], ["Windows", "windows"], ["FreeBSD", null]]) {
    for (const kind of ["missing", "single", "multiple", "directory", "symlink", "failed"]) {
      const cwd = join(root, runnerOs, kind), tarballs = join(cwd, "dist/npm/tarballs"), candidate = join(tarballs, name);
      const calls = join(cwd, "calls"), runnerTemp = join(cwd, "runner temp");
      await mkdir(tarballs, { recursive: true });
      if (["single", "multiple", "failed"].includes(kind)) await writeFile(candidate, "synthetic tarball");
      if (kind === "multiple") await writeFile(join(tarballs, "memorax-memorax-code-other.tgz"), "second");
      if (kind === "directory") await mkdir(candidate);
      if (kind === "symlink") { await writeFile(join(cwd, "target"), "fixture"); await symlink(join(cwd, "target"), candidate); }
      for (const lifecycle of [false, true]) {
        await rm(calls, { force: true });
        const step = lifecycle ? "Verify Cursor package lifecycle and saved account" : "Verify isolated native Cursor App writeback";
        const actual = spawnSync("/bin/bash", ["-e", "-o", "pipefail", "-c",
          `node() { printf '%s\\n' "$@" > "$CALLS"; return "$RESULT"; }\n${script("cursor-app", step)}`], {
          cwd, encoding: "utf8", timeout: 5000,
          env: { PATH: "/usr/bin:/bin", HOME: cwd, RUNNER_TEMP: runnerTemp, RUNNER_OS: runnerOs, CALLS: calls,
            RESULT: kind === "failed" ? "7" : "0", CURSOR_RELEASE: "latest", CURSOR_NODE: "24", CURSOR_PROFILE: "probe" },
        });
        assert.ifError(actual.error);
        const invoked = ["single", "failed"].includes(kind) && (lifecycle || entrypoint);
        assert.equal(actual.status, invoked ? kind === "failed" ? 7 : 0 : 1, `${runnerOs}/${kind}/${step}`);
        if (invoked) assert.deepEqual((await readFile(calls, "utf8")).trimEnd().split("\n"), lifecycle
          ? ["scripts/ci/cursor/cursor-lifecycle-check.mjs", `dist/npm/tarballs/${name}`, join(runnerTemp, "cursor-lifecycle-report")]
          : [`scripts/ci/cursor/cursor-app-${entrypoint}-check.mjs`, `dist/npm/tarballs/${name}`, join(runnerTemp, "cursor-app-report"),
            join(runnerTemp, "cursor-app-releases/cursor-app-releases.json"), "latest", "24", ...(runnerOs === "Linux" ? ["--profile", "probe"] : [])]);
        else await assert.rejects(readFile(calls), { code: "ENOENT" });
      }
    }
  }
});

test("Cursor App summary fails every non-success dependency", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cursor-app-summary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = script("cursor-app-result", "Require the package and every Cursor App canary cell to pass");
  for (const packageResult of ["success", "failure", "cancelled", "skipped"]) {
    for (const cursorResult of ["success", "failure", "cancelled", "skipped"]) {
      const summary = join(root, `${packageResult}-${cursorResult}.md`);
      // Outside the compatibility monitor the cell classification keeps the canary's result.
      const actual = spawnSync("/bin/bash", ["-e", "-o", "pipefail", "-c", run], {
        cwd: fileURLToPath(new URL("../../../", import.meta.url)), encoding: "utf8", timeout: 5_000,
        env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, RUNNER_TEMP: root, GITHUB_STEP_SUMMARY: summary,
          GITHUB_EVENT_NAME: "pull_request", GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1",
          NEEDS_JSON: JSON.stringify({ package: { result: packageResult }, "cursor-app": { result: cursorResult } }),
          PACKAGE_RESULT: packageResult, CURSOR_RESULT: cursorResult },
      });
      assert.ifError(actual.error);
      assert.equal(actual.status, packageResult === "success" && cursorResult === "success" ? 0 : 1,
        `package=${packageResult}, cursor=${cursorResult}`);
      const text = await readFile(summary, "utf8");
      assert.ok(text.includes(`Package: **${packageResult}**`) && text.includes(`Cursor App: **${cursorResult}**`));
    }
  }
});
