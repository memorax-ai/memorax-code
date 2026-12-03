import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CLI_CLIENTS, npmMatrix, readAcceptance, readNodeVersions } from "./client-acceptance.mjs";
import { planL2, releaseUpgradePlan, expectedL2 } from "./l2-plan.mjs";
import { platformMatrix } from "../platform/platform-plan.mjs";
import { acceptedMatrix as cursorMatrix, acceptedReleases } from "../cursor/cursor-app-release.mjs";
import { acceptedMatrix as workbuddyMatrix } from "../codebuddy-workbuddy/workbuddy-release-matrix.mjs";
const yaml = createRequire(import.meta.url)(process.env.WORKBUDDY_YAML_MODULE ?? "../node_modules/yaml");
const read = (file) => yaml.parse(readFileSync(new URL(`../../../.github/workflows/${file}`, import.meta.url), "utf8"));
const main = read("macos-codex-install.yml"), reusable = read("cli-native-probe.yml");
const source = { CANDIDATE_SHA: "a".repeat(40), PACKAGE_SHA256: "b".repeat(64), PACKAGE_ARTIFACT_NAME: "candidate", ACCEPTANCE_RUN_ID: "123", ACCEPTANCE_ATTEMPT: "2" };
const scripts = (job) => job.steps.map((step) => step.run ?? "").join("\n");

test("a full shared PR has exactly one L1 and one serial L2 macOS runner", () => {
  const cli = CLI_CLIENTS.flatMap((client) => npmMatrix(client, readAcceptance(client), readNodeVersions(), { mode: "pr", osScope: "non-macos" }).include);
  const cursor = cursorMatrix(acceptedReleases(readAcceptance("cursor")), { mode: "pr" }).include;
  const workbuddy = workbuddyMatrix(readAcceptance("workbuddy"), { mode: "pr" }).include;
  assert.equal([...cli, ...cursor, ...workbuddy, ...planL2(CLI_CLIENTS).active.include].filter((row) => row.os === "macos-15").length, 0);
  assert.equal(platformMatrix().include.filter((row) => row.os === "macos-15").length, 1);
  assert.equal(main.jobs["l2-macos"]["runs-on"], "macos-15");
  assert.equal(main.jobs["l2-macos"]["timeout-minutes"], 45);
  assert.equal(planL2(CLI_CLIENTS).macos.length, 4);
  for (const client of CLI_CLIENTS) {
    assert.equal(main.jobs[client].uses, "./.github/workflows/cli-native-probe.yml");
    assert.match(scripts(main.jobs.package), new RegExp(`npm-matrix ${client} --mode "\\$MATRIX_MODE" --os-scope non-macos`));
    assert.ok(main.jobs["pr-acceptance"].needs.includes(client));
  }
  assert.equal(reusable.on.workflow_call.inputs.expected_units.required, true);
  assert.equal(reusable.jobs.probe.strategy["max-parallel"], 2);
  assert.equal(reusable.jobs.probe.strategy["fail-fast"], false);
});
test("serial and reusable result gates verify all attempts and refuse failed matrix dependencies", () => {
  for (const [job, producer, pattern] of [[main.jobs["l2-macos-result"], "l2-macos", "l2-macos-reports-*"],
    [main.jobs["active-transition-result"], "active-transition", "active-transition-*-attempt*"],
    [reusable.jobs.result, "probe", "l2-result-${{ inputs.client }}-*"]]) {
    assert.match(job.if, /always\(\)/); assert.ok(job.needs.includes(producer));
    assert.equal(job.steps.find((step) => step.uses?.startsWith("actions/download-artifact")).with.pattern, pattern);
    assert.match(scripts(job), /acceptance-result\.mjs verify/); assert.match(scripts(job), /"\$MATRIX_RESULT" != success/);
  }
  for (const job of ["pr-acceptance", "release-result"]) assert.ok(main.jobs[job].needs.includes("l2-macos-result"));
  for (const rows of [planL2(CLI_CLIENTS).macos, planL2(CLI_CLIENTS).active.include, releaseUpgradePlan("1.2.3").include]) {
    assert.equal(expectedL2(rows, source).units.length, rows.length);
  }
});
test("reusable probes label execution and verification with the live GitHub attempt", () => {
  for (const id of ["probe", "result"]) {
    const step = reusable.jobs[id].steps.find((item) => item.env?.ACCEPTANCE_ATTEMPT);
    assert.equal(step.env.ACCEPTANCE_ATTEMPT, "${{ github.run_attempt }}");
  }
  for (const step of reusable.jobs.probe.steps.filter((item) => item.uses?.startsWith("actions/upload-artifact"))) {
    assert.match(step.with.name, /-attempt\$\{\{ github.run_attempt \}\}$/);
  }
  assert.doesNotMatch(JSON.stringify(reusable.jobs), /inputs\.run_attempt/);
});
test("active transitions freeze selected accepted clients on Windows and Ubuntu, never macOS", () => {
  for (const mode of ["pr", "release"]) {
    for (const selected of [["codex"], ["opencode", "codebuddy"], CLI_CLIENTS]) {
      const rows = planL2(selected, { mode }).active.include;
      assert.equal(rows.length, selected.length * 2);
      for (const client of selected) {
        const entries = rows.filter((row) => row.client === client), accepted = readAcceptance(client).accepted;
        assert.deepEqual(entries.map((row) => row.os), ["windows-2025", "ubuntu-24.04"]);
        for (const row of entries) {
          assert.equal(row.profile, "active-transition"); assert.equal(row.channel, "accepted");
          assert.equal(row.node, "24"); assert.equal(row.nodeVersion, readNodeVersions()["24"]);
          assert.equal(row.version, accepted.version); assert.equal(row.integrity, accepted.integrity); assert.equal(row.shasum, accepted.shasum);
        }
      }
    }
  }
  const job = main.jobs["active-transition"], result = main.jobs["active-transition-result"];
  assert.match(job.if, /needs\.scope\.outputs\.active-transition == 'true'/);
  assert.match(job.if, /inputs.mode == 'release-acceptance'/);
  assert.match(job.if, /needs\.package\.outputs\.artifact-ready == 'true'/);
  assert.equal(job.strategy["fail-fast"], false); assert.equal(job.strategy["max-parallel"], 2);
  assert.equal(job.strategy.matrix, "${{ fromJSON(needs.package.outputs.active-transition-matrix) }}");
  assert.equal(job.steps.find((step) => step.uses?.startsWith("actions/download-artifact")).with["artifact-ids"], "${{ needs.package.outputs.package-artifact-id }}");
  assert.match(scripts(job), /active-client-transition-check\.mjs --client "\$TRANSITION_CLIENT" --client-version "\$CLIENT_VERSION"/);
  const upload = job.steps.find((step) => step.uses?.startsWith("actions/upload-artifact"));
  assert.equal(upload.if, "always()"); assert.match(upload.with.name, /attempt\$\{\{ github.run_attempt \}\}/);
  assert.match(result.if, /always\(\)/);
  for (const id of ["pr-acceptance", "release-result"]) assert.ok(main.jobs[id].needs.includes("active-transition-result"));
  assert.equal(main.jobs["pr-acceptance"].steps[0].env.ACTIVE_SELECTED, "${{ needs.scope.outputs.active-transition }}");
  assert.equal(main.jobs["pr-acceptance"].steps[0].env.ACTIVE_RESULT, "${{ needs.active-transition-result.result }}");
});
test("dynamic release upgrade covers platform three OSes and each CLI on Ubuntu only", () => {
  const rows = releaseUpgradePlan("1.2.3").include;
  assert.deepEqual(rows.filter((row) => row.scope === "platform").map((row) => row.os), ["ubuntu-24.04", "macos-15", "windows-2025"]);
  assert.deepEqual(rows.filter((row) => row.scope === "client").map((row) => row.client), CLI_CLIENTS);
  assert.ok(rows.filter((row) => row.scope === "client").every((row) => row.os === "ubuntu-24.04" && row.clientVersion === readAcceptance(row.client).accepted.version));
  assert.ok(rows.every((row) => row.profile === "release-upgrade" && row.version === "1.2.3"));
  assert.match(main.jobs["release-upgrade"].if, /inputs.mode == 'release-acceptance'/);
  assert.ok(main.jobs["release-result"].needs.includes("release-upgrade-result"));
  assert.match(scripts(main.jobs["release-upgrade"]), /release-upgrade-check\.mjs/);
  assert.doesNotMatch(scripts(main.jobs["release-upgrade"]), /0\.1\.1[78]/);
});

test("the workflow planner CLI freezes selected rows and rejects extra expected-file arguments", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "l2-plan-test-")), output = join(root, "output");
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, ...source, GITHUB_OUTPUT: output, MATRIX_MODE: "pr", SCOPE_JSON: JSON.stringify({ codex: "true", claude: "false" }) };
  const run = (...args) => spawnSync(process.execPath, ["scripts/ci/shared/l2-plan.mjs", ...args], { env, encoding: "utf8" });
  assert.equal(run().status, 0);
  const outputs = Object.fromEntries((await readFile(output, "utf8")).trim().split("\n").map((line) => {
    const separator = line.indexOf("="); return [line.slice(0, separator), JSON.parse(line.slice(separator + 1))];
  }));
  assert.deepEqual(outputs.macos.map((row) => row.client), ["codex"]);
  assert.equal(outputs["claude-units"], undefined);
  assert.ok(outputs["codex-units"].every((unit) => unit.os !== "macos-15" && unit.profile === "probe"));
  env.L2_ROWS = JSON.stringify(outputs.macos);
  const expected = join(root, "expected.json");
  assert.equal(run("expected", expected).status, 0);
  assert.deepEqual(JSON.parse(await readFile(expected, "utf8")), expectedL2(outputs.macos, source));
  assert.equal(run("expected", expected, "extra").status, 1);
});
