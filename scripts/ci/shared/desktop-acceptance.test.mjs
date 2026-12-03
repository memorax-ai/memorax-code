import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { desktopRows, expectedL2 } from "./l2-plan.mjs";
import { readAcceptance } from "./client-acceptance.mjs";
import { acceptedMatrix as cursorMatrix, acceptedReleases } from "../cursor/cursor-app-release.mjs";
import { acceptedMatrix as workbuddyMatrix } from "../codebuddy-workbuddy/workbuddy-release-matrix.mjs";
import { normalizeWorkbuddyReport } from "../codebuddy-workbuddy/workbuddy-acceptance.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const yaml = createRequire(import.meta.url)(process.env.WORKBUDDY_YAML_MODULE ?? "../node_modules/yaml");
const main = yaml.parse(readFileSync(join(root, ".github/workflows/macos-codex-install.yml"), "utf8"));
const source = { CANDIDATE_SHA: "a".repeat(40), PACKAGE_SHA256: "b".repeat(64), PACKAGE_ARTIFACT_NAME: "candidate-attempt1",
  GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2" };
const passing = (expected, unit, attempt = 1) => ({ ...expected, units: undefined, ...unit, actualVersion: unit.expectedVersion,
  attempt, status: "passed", cleanupConfirmed: true, firstFailure: null, durationMs: 1,
  checks: [{ stage: "native", status: "passed", durationMs: 1, code: "OK" }] });

test("the final four workflows retain stable checks without workflow path filters", () => {
  const files = readdirSync(join(root, ".github/workflows")).filter((name) => /\.ya?ml$/.test(name)).sort();
  assert.deepEqual(files, ["ci.yml", "cli-native-probe.yml", "compat-radar.yml", "macos-codex-install.yml"]);
  for (const file of files) {
    const document = yaml.parseDocument(readFileSync(join(root, ".github/workflows", file), "utf8"), { uniqueKeys: true });
    assert.deepEqual(document.errors, [], file);
    for (const trigger of Object.values(document.toJS().on)) {
      assert.equal(trigger?.paths, undefined); assert.equal(trigger?.["paths-ignore"], undefined);
    }
  }
  const ci = yaml.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"));
  assert.equal(ci.jobs.tests.name, "Tests"); assert.equal(ci.jobs.documentation.name, "Documentation");
  assert.ok(main.jobs["pr-acceptance"].name.includes("'PR acceptance'"));
  for (const file of [".github/workflows/native-auto-recheck.yml", "scripts/ci/shared/native-auto-recheck.mjs",
    "scripts/ci/shared/native-auto-recheck.test.mjs", "scripts/ci/shared/registered-signatures.json",
    "scripts/ci/shared/client-result.mjs", "scripts/ci/shared/client-result.test.mjs", "docs/native-ci-failure-register.md"]) {
    assert.equal(existsSync(join(root, file)), false, file);
  }
  assert.ok(existsSync(join(root, "docs/archive/native-ci-failure-register.md")));
  for (const name of ["cursor-app-mock-server", "cursor-app-protocol", "cursor-app-container-check", "cursor-app-native-check",
    "cursor-app-native-content-check", "cursor-app-memory-check", "cursor-app-repo-memory-check", "cursor-app-apt",
    "cursor-app-release", "cursor-app-report", "cursor-app-diagnostics", "cursor-app-hook-context", "cursor-app-hook-diagnostics"])
    for (const suffix of [".mjs", ".test.mjs"]) {
    assert.ok(existsSync(join(root, "scripts/ci/cursor", name + suffix)));
  }
  for (const file of ["cursor-app-repo-memory-tools.test.mjs", "cursor-app-workflow.test.mjs"]) {
    assert.ok(existsSync(join(root, "scripts/ci/cursor", file)));
  }
  assert.ok(existsSync(join(root, "scripts/ci/cursor/cursor-npm-package-smoke.mjs")));
});

for (const client of ["cursor", "workbuddy"]) test(`${client} gate executes unified verification and rejects every incomplete dependency`,
  { skip: process.platform === "win32" }, (t) => {
    const temp = mkdtempSync(join(tmpdir(), "desktop-gate-"));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const matrix = client === "cursor" ? cursorMatrix(acceptedReleases(readAcceptance(client))) : workbuddyMatrix(readAcceptance(client), { mode: "release" });
    const expected = expectedL2(desktopRows(client, matrix.include), source);
    const job = main.jobs[client === "cursor" ? "cursor-app-result" : "workbuddy-result"];
    const step = job.steps.find((step) => step.run?.includes("acceptance-result.mjs verify"));
    for (const [key, expression] of Object.entries({ CANDIDATE_SHA: "${{ github.sha }}", PACKAGE_SHA256: "${{ needs.package.outputs.package-sha256 }}",
      PACKAGE_ARTIFACT_NAME: "${{ needs.package.outputs.package-artifact-name }}" })) assert.equal(step.env[key], expression);
    const download = job.steps.find((step) => step.uses?.startsWith("actions/download-artifact"));
    assert.equal(download.with.pattern, `${client}-acceptance-*`);
    assert.equal(download.with["merge-multiple"], undefined);
    assert.match(job.if, /^always\(\)/); assert.doesNotMatch(JSON.stringify(job), /continue-on-error|client-result|gh api/);
    const reports = join(temp, `${client}-reports`); mkdirSync(reports);
    const write = (values) => {
      for (const file of readdirSync(reports)) rmSync(join(reports, file));
      values.forEach((value, index) => writeFileSync(join(reports, `${index}.json`), JSON.stringify(value)));
    };
    const good = expected.units.map((unit) => passing(expected, unit));
    const summaryPath = join(temp, "summary.md");
    const run = (env = {}) => {
      rmSync(summaryPath, { force: true });
      const result = spawnSync("/bin/bash", ["-e", "-o", "pipefail", "-c", step.run], { cwd: root,
        encoding: "utf8", timeout: 10_000, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: temp,
          TMPDIR: temp, RUNNER_TEMP: temp, GITHUB_STEP_SUMMARY: summaryPath, ...source,
          PACKAGE_RESULT: "success", MATRIX_RESULT: "success", RELEASES_RESULT: "success", WORKBUDDY_COVERAGE: "Verified fixture coverage.",
          L2_ROWS: JSON.stringify(matrix), ...env } });
      return { ...result, summary: existsSync(summaryPath) ? readFileSync(summaryPath, "utf8") : "" };
    };
    write(good);
    const ok = run();
    assert.equal(ok.status, 0);
    assert.match(ok.summary, /^\*\*PASSED\*\*$/m);
    assert.doesNotMatch(ok.summary, /\*\*FAILED\*\*/);
    for (const variable of ["PACKAGE_RESULT", "MATRIX_RESULT", ...(client === "workbuddy" ? ["RELEASES_RESULT"] : [])]) {
      for (const value of ["failure", "cancelled", "skipped", ""]) {
        const failed = run({ [variable]: value });
        assert.notEqual(failed.status, 0, `${variable}=${value}`);
        assert.doesNotMatch(failed.summary, /^\*\*PASSED\*\*$/m, `${variable}=${value} must not claim PASSED`);
        assert.match(failed.summary, /\*\*FAILED\*\*: upstream dependency did not succeed/, `${variable}=${value}`);
      }
    }
    if (client === "workbuddy") {
      const missingCoverage = run({ WORKBUDDY_COVERAGE: "" });
      assert.notEqual(missingCoverage.status, 0);
      assert.doesNotMatch(missingCoverage.summary, /^\*\*PASSED\*\*$/m);
      assert.match(missingCoverage.summary, /\*\*FAILED\*\*: upstream dependency did not succeed/);
    }
    for (const invalid of [good.slice(1), [...good, good[0]], [null], [{ ...good[0], cleanupConfirmed: false }, ...good.slice(1)]]) {
      write(invalid);
      const bad = run();
      assert.notEqual(bad.status, 0);
      assert.match(bad.summary, /^\*\*FAILED\*\*$/m);
      assert.doesNotMatch(bad.summary, /upstream dependency did not succeed/);
    }
    // Retained producer and rebuilt producer reruns use the same strict shared verifier.
    write([...good, passing(expected, expected.units[0], 2)]); assert.equal(run().status, 0);
    const rebuilt = good.map((report) => ({ ...report, packageArtifactName: "candidate-attempt2", packageSha256: "c".repeat(64), attempt: 2 }));
    write([...good, ...rebuilt]); assert.equal(run({ PACKAGE_ARTIFACT_NAME: "candidate-attempt2", PACKAGE_SHA256: "c".repeat(64) }).status, 0);
    write([...good, ...rebuilt.slice(1)]); assert.notEqual(run({ PACKAGE_ARTIFACT_NAME: "candidate-attempt2", PACKAGE_SHA256: "c".repeat(64) }).status, 0);
  });

test("WorkBuddy reports bind the verified runtime to the frozen desktop release without hiding failures", () => {
  const row = workbuddyMatrix(readAcceptance("workbuddy")).include[0];
  const expected = expectedL2(desktopRows("workbuddy", [row]), source);
  const report = JSON.parse(JSON.stringify(passing(expected, { ...expected.units[0], expectedVersion: row.release.runtimeVersion })));
  const bundle = { sha256: row.release.sha256, desktopVersion: row.release.desktopVersion, runtimeVersion: row.release.runtimeVersion };
  assert.equal(normalizeWorkbuddyReport(report, bundle, row.release).expectedVersion, row.release.desktopVersion);
  const failure = { ...report, status: "failed", actualVersion: null, cleanupConfirmed: false,
    firstFailure: { stage: "native", code: "NATIVE_FAILED", message: "Check failed." } };
  assert.equal(normalizeWorkbuddyReport(failure, bundle, row.release).firstFailure.code, "NATIVE_FAILED");
  for (const patch of [{ sha256: "d".repeat(64) }, { runtimeVersion: "99.0.0" }, { desktopVersion: "99.0.0.1" }]) {
    assert.throws(() => normalizeWorkbuddyReport(report, { ...bundle, ...patch }, row.release), /PROVENANCE_MISMATCH/);
  }
});
