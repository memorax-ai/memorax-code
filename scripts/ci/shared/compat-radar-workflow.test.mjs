import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { observationJobName } from "./acceptance-job-attempts.mjs";
const require = createRequire(import.meta.url);
const yaml = require(process.env.WORKBUDDY_YAML_MODULE ?? "../node_modules/yaml");
const read = (file) => yaml.parse(readFileSync(new URL(`../../../.github/workflows/${file}`, import.meta.url), "utf8"));
const radar = read("compat-radar.yml"), native = read("macos-codex-install.yml");
const body = (job) => job.steps.map((step) => step.run ?? "").join("\n");
const downloads = (job) => job.steps.filter((step) => step.uses?.startsWith("actions/download-artifact@"));
const needs = (job) => typeof job.needs === "string" ? [job.needs] : job.needs ?? [];

test("radar alone owns the daily and weekly schedules and its source is explicit", () => {
  assert.deepEqual(radar.on.schedule.map((entry) => entry.cron), ["17 20 * * *", "17 21 * * 0"]);
  assert.equal(native.on.schedule, undefined); assert.equal(native.jobs["acceptance-refresh"], undefined);
  assert.deepEqual(radar.on.workflow_dispatch.inputs.plugin_source.options, ["main", "published"]);
  assert.equal(radar.on.workflow_dispatch.inputs.plugin_source.default, "main");
  for (const input of ["include_macos", "include_weekly", "dry_run_issues"]) {
    assert.equal(radar.on.workflow_dispatch.inputs[input].type, "boolean"); assert.equal(radar.on.workflow_dispatch.inputs[input].default, false);
  }
  assert.match(body(radar.jobs.resolve), /EXPECTED_SHA/);
  for (const workflow of [native, radar]) for (const trigger of Object.values(workflow.on)) {
    assert.equal(trigger?.paths, undefined); assert.equal(trigger?.["paths-ignore"], undefined);
  }
});
test("only the serialized Issue sync job can mutate Issues, and no radar job can write contents", () => {
  assert.deepEqual(radar.permissions, { contents: "read" });
  for (const [name, job] of Object.entries(radar.jobs)) {
    assert.notEqual(job.permissions?.contents, "write");
    assert.equal(job.permissions?.issues === "write", name === "compat-issues");
  }
  assert.equal(radar.jobs["compat-issues"].concurrency["cancel-in-progress"], false);
  assert.match(body(radar.jobs["compat-issues"]), /"\$DRY_RUN"/);
});
test("weekly desktop checks are isolated from daily CLI probes and macOS runtime is never claimed", () => {
  for (const id of ["cursor", "workbuddy", "workbuddy-static"]) {
    assert.match(radar.jobs[id].if, /inputs.include_weekly == true \|\| github.event.schedule == '17 21 \* \* 0'/);
  }
  assert.equal(radar.jobs.cursor["runs-on"], "ubuntu-24.04"); assert.match(body(radar.jobs.cursor), /latest 24 --profile full/);
  assert.equal(radar.jobs["workbuddy-static"]["runs-on"], "macos-15");
  assert.match(body(radar.jobs["workbuddy-static"]), /workbuddy-macos-static-check\.mjs/);
  assert.doesNotMatch(body(radar.jobs["workbuddy-static"]), /workbuddy-e2e|native-check/);
  assert.match(body(radar.jobs.native), /--profile probe/); assert.match(body(radar.jobs.native), /--include-repo-memory/);
});
test("radar cells consume one frozen artifact and upload their unified reports even on failure", () => {
  for (const id of ["native", "native-macos", "cursor", "workbuddy"]) {
    const job = radar.jobs[id];
    assert.ok(downloads(job).some((step) => step.with.name === "${{ needs.package.outputs.package-artifact-name }}"), id);
    assert.doesNotMatch(body(job), /npm-package-build|npm pack/);
    assert.equal(job.env.PACKAGE_SHA256, "${{ needs.package.outputs.package-sha256 }}");
    assert.equal(job.env.CANDIDATE_SHA, "${{ github.sha }}");
  }
  assert.equal(radar.jobs["native-macos"].strategy["max-parallel"], 1);
  assert.ok(needs(radar.jobs["native-macos"]).includes("platform"));
  assert.ok(needs(radar.jobs["compat-issues"]).includes("native-macos") && needs(radar.jobs["acceptance-refresh"]).includes("native-macos"));
  for (const id of ["native", "native-macos", "cursor", "workbuddy", "workbuddy-static"]) {
    const upload = radar.jobs[id].steps.find((step) => step.with?.name?.startsWith("compat-result-"));
    assert.ok(upload, id); assert.equal(upload.if, "always()"); assert.match(upload.with.name, /attempt\$\{\{ github.run_attempt \}\}/);
    assert.match(upload.with.path, /acceptance.json$/);
  }
  assert.match(body(radar.jobs.package), /PLUGIN_SOURCE.*== main/);
  assert.match(body(radar.jobs.package), /make npm-package-build/);
  assert.match(body(radar.jobs.package), /compat-radar-plan\.mjs published/);
});
test("promotion requires independent contracts and hash-verified L1 while daily proposals may omit L1", () => {
  assert.equal(radar.jobs["ci-contracts"].needs, undefined);
  assert.match(body(radar.jobs["ci-contracts"]), /WORKBUDDY_YAML_MODULE="\$yaml_module"/);
  assert.match(radar.jobs.platform.if, /include_macos == true/);
  assert.match(radar.jobs.platform.if, /plugin_source != 'published'/);
  assert.match(body(radar.jobs["platform-result"]), /MATRIX_RESULT.*!= success/);
  const refresh = radar.jobs["acceptance-refresh"];
  assert.ok(needs(refresh).includes("ci-contracts") && needs(refresh).includes("platform-result"));
  assert.match(refresh.if, /always\(\).*needs.ci-contracts.result == 'success'/);
  assert.match(refresh.if, /inputs.include_macos != true \|\| needs.platform-result.result == 'success'/);
  assert.match(body(refresh), /client-acceptance-refresh\.mjs radar/);
});
test("release latest observations cannot become a blocking required job", () => {
  const result = native.jobs["release-result"];
  for (const id of ["release-latest-observation", "release-latest-observation-macos"]) {
    const observation = native.jobs[id];
    assert.equal(observation["continue-on-error"], true, id);
    assert.ok(needs(result).includes(id), id);
    assert.match(body(observation), /--profile probe/, id);
    assert.ok(downloads(observation).some((step) => step.with.name === "${{ needs.package.outputs.package-artifact-name }}"), id);
    assert.doesNotMatch(body(observation), /npm-package-build|npm pack/, id);
  }
  assert.equal(native.jobs["release-latest-observation-macos"].strategy["max-parallel"], 1);
  assert.ok(needs(native.jobs["release-latest-observation-macos"]).includes("l2-macos"));
  assert.match(result.if, /^always\(\)/);
  assert.equal(downloads(result).find((step) => step.with.pattern === "release-latest-*")["continue-on-error"], true);
});
test("both workflow graphs define all dependencies without cycles", () => {
  for (const workflow of [radar, native]) {
    const remaining = new Set(Object.keys(workflow.jobs)), done = new Set();
    while (remaining.size) {
      const ready = [...remaining].filter((id) => needs(workflow.jobs[id]).every((name) => done.has(name)));
      assert.ok(ready.length, [...remaining].join(", "));
      for (const id of ready) { remaining.delete(id); done.add(id); }
    }
  }
});


test("all six native jobs propagate their planned profile with strict native CLI and desktop assertions", () => {
  const reusable = read("cli-native-probe.yml");
  for (const id of ["codex", "opencode", "claude", "codebuddy"]) {
    assert.equal(native.jobs[id].uses, "./.github/workflows/cli-native-probe.yml");
    assert.equal(native.jobs[id].with.client, id);
  }
  assert.ok(body(reusable.jobs.probe).includes('--profile "${{ matrix.profile }}"'));
  assert.ok(body(native.jobs["workbuddy-native"]).includes('--profile "${{ matrix.profile }}"'));
  const cursor = native.jobs["cursor-app"].steps.find((step) => step.env?.CURSOR_PROFILE);
  assert.equal(cursor.env.CURSOR_PROFILE, "${{ matrix.profile }}");
  assert.match(cursor.run, /--profile "\$CURSOR_PROFILE"/);
});


test("each observation cell has the shared deterministic execution name", () => {
  const render = (template, values) => template.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, key) => {
    assert.ok(Object.hasOwn(values, key), key); return values[key];
  });
  for (const [id, target, os, profile] of [["native", "codex", "windows-2025", "probe"], ["workbuddy", "workbuddy", "ubuntu-24.04", "probe"],
    ["cursor", "cursor", "ubuntu-24.04", "full"], ["workbuddy-static", "workbuddy", "macos-15", "static-package"]]) {
    const unit = { target, os, profile, expectedVersion: "99.0.0", node: "24.22.1" };
    const values = { "matrix.client": target, "matrix.version": unit.expectedVersion, "matrix.release.desktopVersion": unit.expectedVersion,
      "matrix.os": os, "matrix.nodeVersion": unit.node, "matrix.profile": profile,
      "needs.resolve.outputs.cursor-version": unit.expectedVersion, "needs.resolve.outputs.node-version": unit.node };
    assert.equal(render(radar.jobs[id].name, values), observationJobName(unit));
    if (id === "native") {
      assert.equal(render(radar.jobs["native-macos"].name, values), observationJobName(unit));
      assert.equal(render(native.jobs["release-latest-observation"].name, values), observationJobName(unit, "release"));
      assert.equal(render(native.jobs["release-latest-observation-macos"].name, values), observationJobName(unit, "release"));
    }
  }
});

test("Issue sync and promotion read every attempt completely and pass the API directory", () => {
  for (const id of ["compat-issues", "acceptance-refresh"]) {
    const job = radar.jobs[id], script = body(job);
    assert.equal(job.permissions.actions, "read");
    assert.match(script, /attempt = 1; attempt <= GITHUB_RUN_ATTEMPT; attempt\+\+/);
    assert.match(script, /gh api --paginate --slurp.*attempts\/\$attempt\/jobs\?per_page=100/);
    assert.ok(script.includes('mv "$api/attempt-$attempt.partial" "$api/attempt-$attempt.json"'));
    assert.ok(script.includes(': > "$api/attempt-$attempt.failed"'));
    assert.ok(script.includes('--api-dir "$RUNNER_TEMP/radar-api"'));
  }
});

test("WorkBuddy weekly runtime probes include the bundled worker and only Linux latest hash differences may warn", () => {
  const steps = radar.jobs.workbuddy.steps;
  for (const step of steps.filter((step) => ["native-posix", "native-windows"].includes(step.id))) {
    assert.match(step.run, /--profile probe --include-repo-memory --report/);
  }
  assert.ok(body(radar.jobs.workbuddy).includes("actual === release.sha256 ? 'match' : release.platform === 'linux-x64-deb' ? 'warning' : 'mismatch'"));
  assert.match(body(radar.jobs.workbuddy), /sha256: \{ reference: release.sha256, actual, status \}/);
  assert.match(body(radar.jobs.workbuddy), /if \(status === 'mismatch'\) throw/);
});

test("blocking WorkBuddy preserves report provenance, first-failure evidence and CI cleanup warnings on both shells", () => {
  const job = native.jobs["workbuddy-native"], posix = job.steps.find((step) => step.id === "native-posix"), windows = job.steps.find((step) => step.id === "native-windows");
  assert.equal(job.env.MEMORAX_CI_EVIDENCE_DIR, undefined);
  assert.equal(windows.env.MEMORAX_CI_EVIDENCE_DIR, "${{ runner.temp }}/native-evidence/suites");
  for (const [name, workflow] of [["macos-codex-install.yml", native], ["compat-radar.yml", radar]]) {
    for (const [jobId, def] of Object.entries(workflow.jobs ?? {})) {
      for (const [key, value] of Object.entries(def.env ?? {})) {
        assert.doesNotMatch(String(value), /\$\{\{[^}]*\brunner\./, `${name}:${jobId}.env.${key} must not reference runner context at job level`);
      }
    }
  }
  for (const key of ["ACCEPTANCE_LAYER", "ACCEPTANCE_OS", "ACCEPTANCE_CHANNEL", "CANDIDATE_SHA", "PACKAGE_SHA256", "PACKAGE_ARTIFACT_NAME", "ACCEPTANCE_RUN_ID", "ACCEPTANCE_ATTEMPT", "GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"]) {
    assert.ok(posix.run.includes(`${key}="$${key}"`), key);
  }
  assert.ok(posix.run.includes('MEMORAX_CI_EVIDENCE_DIR="$RUNNER_TEMP/native-evidence/suites"'));
  assert.ok(posix.run.includes('--report "$RUNNER_TEMP/workbuddy-native-acceptance/result.json"'));
  assert.ok(windows.run.includes('--report "$env:RUNNER_TEMP/workbuddy-native-acceptance/result.json"'));
  for (const prefix of ["workbuddy-acceptance-", "native-evidence-workbuddy-"]) {
    const step = job.steps.find((step) => step.with?.name?.startsWith(prefix));
    assert.equal(step.if, "always()"); assert.match(step.with.name, /attempt\$\{\{ github.run_attempt \}\}/);
  }
});
