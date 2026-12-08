import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const read = async (path) => (await readFile(new URL(path, import.meta.url), "utf8")).replaceAll("\r\n", "\n");
const source = await read("../../../.github/workflows/macos-codex-install.yml");

// Source contracts, as in the Cursor workflow tests; they complement actionlint rather than parse YAML.
function job(id) {
  const parts = source.split(`\n  ${id}:\n`);
  assert.equal(parts.length, 2);
  return parts[1].split(/\n  [a-z][a-z0-9-]*:\n/)[0];
}
const steps = (id) => job(id).split("\n      - ").slice(1);
function step(id, predicate) {
  const found = steps(id).filter(predicate);
  assert.equal(found.length, 1);
  return found[0];
}

const reusable = await read("../../../.github/workflows/cli-native-probe.yml");
test("CLI probes share input provenance, strict reports and first-failure evidence", () => {
  for (const client of ["codex", "opencode", "claude", "codebuddy"]) {
    const call = job(client);
    assert.match(call, /uses: \.\/\.github\/workflows\/cli-native-probe\.yml/);
    assert.ok(call.includes(`matrix: \${{ needs.package.outputs.${client}-matrix }}`));
    assert.ok(call.includes(`expected_units: \${{ needs.package.outputs.${client}-units }}`));
  }
  assert.match(reusable, /fail-fast: false\n      max-parallel: 2/);
  assert.match(reusable, /timeout-minutes: 25/);
  assert.match(reusable, /artifact-ids: \$\{\{ inputs\.package_artifact_id \}\}/);
  assert.match(reusable, /--expected-package-sha256 "\$PACKAGE_SHA256"/);
  assert.match(reusable, /--expected-node-version "\$MATRIX_NODE_VERSION"/);
  assert.match(reusable, /MEMORAX_CI_EVIDENCE_DIR: \$\{\{ runner\.temp \}\}\/native-evidence\/suites/);
  assert.match(reusable, /--profile "\$\{\{ matrix\.profile \}\}" --report "\$RUNNER_TEMP\/acceptance-report\/result\.json"/);
  assert.match(reusable, /--inputs-step-outcome "\$INPUTS_OUTCOME"/);
  assert.match(reusable, /--test-step-outcome "\$TEST_OUTCOME"/);
  assert.match(reusable, /if: always\(\)[\s\S]*name: l2-result-/);
  assert.match(reusable, /if: always\(\)\n        continue-on-error: true\n        with:\n          name: native-evidence-/);
  assert.match(reusable, /ci-evidence\.mjs export-status/);
  assert.match(reusable, /codex-install-user-path\.test\.ps1/);
  assert.match(reusable, /native-evidence-wrappers\.test\.mjs/);
  const uploads = reusable.split("uses: actions/upload-artifact@v7\n").slice(1);
  assert.equal(uploads.length, 2);
  for (const upload of uploads) assert.match(upload, /name: .*attempt\$\{\{ github\.run_attempt \}\}/);
  assert.match(reusable, /pattern: l2-result-\$\{\{ inputs\.client \}\}-\*/);
  assert.match(reusable, /if \[\[ "\$MATRIX_RESULT" != success \]\]/);
});

test("every uploaded artifact is attempt-qualified and every package reader uses the package job outputs", () => {
  const uploads = source.split("uses: actions/upload-artifact@v7\n").slice(1).map((item) => item.split("\n      - ")[0]);
  // Package, Cursor releases and input manifest; four clients' evidence; two Cursor reports; WorkBuddy download
  // evidence and version report; six client result records; the release record; L1 and non-blocking latest reports;
  // first-failure evidence for release latest probes; WorkBuddy unified acceptance and first-failure evidence.
  // Refresh now belongs to the separate radar workflow.
  assert.equal(uploads.length, 19);
  for (const upload of uploads) assert.match(upload, /^          name: .*\$\{\{ github\.run_attempt \}\}$/m);
  assert.doesNotMatch(source, /overwrite:/);
  const downloads = source.split("uses: actions/download-artifact@v8\n").slice(1).map((item) => item.split("\n      - ")[0]);
  const packageReaders = downloads.filter((item) => item.includes("path: dist/npm/tarballs"));
  assert.equal(packageReaders.length, 8);
  for (const item of packageReaders) assert.match(item, /^          (?:name: \$\{\{ needs\.package\.outputs\.package-artifact-name|artifact-ids: \$\{\{ needs\.package\.outputs\.package-artifact-id) \}\}$/m);
  // The release result reads the same candidate by its exact artifact ID instead of by name.
  const releaseReaders = downloads.filter((item) => item.includes("artifact-ids:"));
  assert.equal(releaseReaders.length, 5);
  for (const reader of releaseReaders) assert.match(reader, /^          artifact-ids: \$\{\{ needs\.package\.outputs\.package-artifact-id \}\}$/m);
  assert.match(job("cursor-app"), /^          name: \$\{\{ needs\.package\.outputs\.cursor-releases-artifact-name \}\}$/m);
  assert.doesNotMatch(source, /^\s+name: (?:memorax-code-package|cursor-app-releases)$/m);
});

test("the package job publishes the candidate package and frozen client versions with their checksums", () => {
  const packageJob = job("package");
  for (const [name, value] of [
    ["package-artifact-name", "memorax-code-package-attempt${{ github.run_attempt }}"],
    ["package-artifact-id", "${{ steps.upload-package.outputs.artifact-id }}"],
    ["package-artifact-digest", "${{ steps.upload-package.outputs.artifact-digest }}"],
    ["package-sha256", "${{ steps.package-provenance.outputs.sha256 }}"],
    ["cursor-releases-artifact-name", "cursor-app-releases-attempt${{ github.run_attempt }}"],
  ]) assert.ok(packageJob.includes(`\n      ${name}: ${value}\n`), name);
  const checksum = step("package", (item) => /^        id: package-provenance$/m.test(item));
  assert.match(checksum, /printf 'sha256=%s\\n'/);
  const upload = step("package", (item) => /^        id: upload-package$/m.test(item));
  assert.match(upload, /^          name: memorax-code-package-attempt\$\{\{ github\.run_attempt \}\}$/m);
  assert.match(upload, /^          retention-days: 30$/m);
  const manifest = step("package", (item) => item.startsWith("name: Record the candidate package and frozen client versions\n"));
  assert.match(manifest, /^        continue-on-error: true$/m);
  for (const client of ["codex", "opencode", "claude", "codebuddy"]) assert.ok(manifest.includes(`--matrix "${client}=$`), client);
  const manifestUpload = step("package", (item) => item.includes("name: native-client-inputs-attempt"));
  assert.match(manifestUpload, /^        continue-on-error: true$/m);
  assert.match(manifestUpload, /^          retention-days: 30$/m);
  assert.match(step("package", (item) => item.includes("name: cursor-app-releases-attempt")), /^          retention-days: 30$/m);
  const tests = step("ci-contracts", (item) => item.startsWith("name: Verify all CI script contracts\n"));
  assert.match(tests, /node --test "scripts\/ci\/\*\*\/\*\.test\.mjs"/);
});

test("main push and package-only records mark the native client checks not applicable", { skip: process.platform === "win32" }, async (t) => {
  const manifest = step("package", (item) => item.startsWith("name: Record the candidate package and frozen client versions\n"));
  const script = manifest.split("\n        run: |\n")[1].split("\n").map((line) => line.slice(10)).join("\n");
  const root = await mkdtemp(join(tmpdir(), "native-client-inputs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // A stand-in for node keeps the arguments the step passes to the evidence helper.
  const capture = "node() { printf '%s\\0' \"$@\" > \"$RUNNER_TEMP/arguments\"; }";
  const digest = `sha256:${"8".repeat(64)}`;
  const record = async (event, matrix, packageOnly = "false") => {
    const run = spawnSync("/bin/bash", ["-e", "-o", "pipefail", "-c", `${capture}\n${script}`], { cwd: root, encoding: "utf8", timeout: 5_000,
      env: { PATH: "/usr/bin:/bin", RUNNER_TEMP: root, GITHUB_EVENT_NAME: event, GITHUB_RUN_ATTEMPT: "2", PACKAGE_ARTIFACT_ID: "12028286155",
        PACKAGE_ONLY: packageOnly, PACKAGE_ARTIFACT_DIGEST: digest, CODEX_MATRIX: matrix, OPENCODE_MATRIX: matrix, CLAUDE_MATRIX: matrix, CODEBUDDY_MATRIX: matrix } });
    assert.equal(run.status, 0, run.stderr);
    return (await readFile(join(root, "arguments"), "utf8")).split("\0").slice(0, -1);
  };
  const common = (matrix) => ["scripts/ci/shared/ci-evidence.mjs", "manifest", join(root, "native-client-inputs.json"),
    "--package-dir", "dist/npm/tarballs", "--package-artifact-name", "memorax-code-package-attempt2",
    "--package-artifact-id", "12028286155", "--package-artifact-digest", digest,
    ...["codex", "opencode", "claude", "codebuddy"].flatMap((client) => ["--matrix", `${client}=${matrix}`])];
  // A main push resolves no client versions; its record keeps the package identity and marks the client checks.
  assert.deepEqual(await record("push", ""), [...common(""), "--client-checks", "NOT_APPLICABLE"]);
  assert.deepEqual(await record("workflow_dispatch", "", "true"), [...common(""), "--client-checks", "NOT_APPLICABLE"]);
  // Manual diagnostics that build the package keep their established record.
  assert.deepEqual(await record("workflow_dispatch", ""), common(""));
  // Pull requests and release acceptance record the frozen client versions and Cursor releases without the marker.
  await writeFile(join(root, "cursor-app-releases.json"), "{}\n");
  const matrix = JSON.stringify({ include: [{ os: "ubuntu-24.04", node: "24", codex: "0.147.0", channel: "baseline" }] });
  for (const event of ["pull_request", "workflow_dispatch"]) {
    assert.deepEqual(await record(event, matrix), [...common(matrix), "--cursor-releases", join(root, "cursor-app-releases.json"),
      "--cursor-releases-artifact-name", "cursor-app-releases-attempt2"], event);
  }
});

test("wrappers capture the evidence location before isolation and pass it only to test runners", async () => {
  for (const [path, planned] of [
    ["../claude/claude-install-check.sh", "claude-install-smoke,claude-install-interruption-check,claude-native-check,claude-permissions-check"],
    ["../codex/codex-install-check.sh", "codex-install-smoke,codex-native-check,codex-permissions-check,codex-install-interruption-check"],
    ["../opencode/opencode-install-check.sh", "opencode-install-smoke,opencode-native-check,opencode-permissions-check,opencode-server-check,opencode-install-interruption-check"],
  ]) {
    const script = await read(path);
    assert.ok(script.indexOf('evidence_dir="${MEMORAX_CI_EVIDENCE_DIR:-}"') < script.indexOf("env -i"), path);
    assert.ok(script.includes(`\nplanned_suites=${planned}\n`), path);
    assert.match(script, /^  ledger finalize "\$planned_suites"$/m);
    assert.match(script, /^trap finish EXIT\nledger plan "\$planned_suites"\nledger phase setup$/m);
    const runners = script.split("\n").filter((line) => /node "\$repo_root\/scripts\/ci\/[a-z-]+\/[a-z-]+\.mjs"/.test(line));
    assert.ok(runners.length >= 4);
    for (const line of runners) assert.match(line, /^run_suite [a-z-]+ isolated_suite node /, line);
    assert.doesNotMatch(script, /isolated_suite npm|MEMORAX_CI_EVIDENCE_DIR="\$evidence_dir" npm/);
    // Phases let the summary tell a wrapper setup failure from a wrapper cleanup failure.
    const suitesPhase = script.indexOf("\nledger phase suites\n");
    assert.ok(suitesPhase > script.lastIndexOf("isolated npm") && suitesPhase < script.indexOf("\nrun_suite "), path);
    assert.match(script, /^ledger phase cleanup\nrm -rf "\$test_root"$/m);
  }
  for (const [path, planned] of [
    ["../claude/claude-install-check.ps1", "claude-install-smoke,claude-install-interruption-check,claude-native-check,claude-permissions-check"],
    ["../codex/codex-install-check.ps1", "codex-install-smoke,codex-native-check,codex-permissions-check,codex-install-interruption-check"],
    ["../opencode/opencode-install-check.ps1", "opencode-install-smoke,opencode-native-check,opencode-permissions-check,opencode-server-check,opencode-install-interruption-check"],
  ]) {
    const script = await read(path);
    const helpers = script.indexOf(". (Join-Path $PSScriptRoot '../shared/ci-evidence.ps1')");
    const capture = script.indexOf("Initialize-CiEvidence -Tool (Join-Path $repoRoot 'scripts/ci/shared/ci-evidence.mjs') -RuntimeRoot $testRoot");
    const scrub = script.indexOf("[Environment]::SetEnvironmentVariable($item.Name, $null, 'Process')");
    const lastInstall = script.lastIndexOf("& npm.cmd install");
    const handoff = script.indexOf("if ($CiEvidenceDir) { $env:MEMORAX_CI_EVIDENCE_DIR = $CiEvidenceDir }");
    const firstRunner = script.search(/& node \(Join-Path \$repoRoot ['"]scripts\/ci\//);
    assert.ok(helpers > 0 && helpers < capture && capture < scrub && lastInstall < handoff && handoff < firstRunner, path);
    assert.ok(script.includes(`\n$plannedSuites = '${planned}'\nWrite-CiLedger plan $plannedSuites\nWrite-CiLedger phase setup\n`), path);
    assert.match(script.slice(handoff, firstRunner), /\n\s*Write-CiLedger phase suites\n/);
    assert.match(script, /^\s*Write-CiLedger phase cleanup\n\s*Remove-Item -LiteralPath \$testRoot -Recurse -Force$/m);
    assert.ok(script.includes("} finally {\n  Write-CiLedger finalize $plannedSuites\n}"), path);
    // Only the shared helpers run the evidence tool; they restore $LASTEXITCODE after every call.
    assert.doesNotMatch(script, /function Write-CiLedger|\$evidenceTool|ci-evidence\.mjs['"]?\) (?:prepare|ledger)/);
    // Every suite result is captured before the ledger records it and decides the wrapper result.
    assert.doesNotMatch(script.slice(firstRunner), /if \(\$LASTEXITCODE -ne 0\)/);
    assert.equal((script.match(/\$suiteExit = \$LASTEXITCODE/g) ?? []).length, (script.match(/Write-CiLedger end /g) ?? []).length);
    assert.doesNotMatch(script, /isolated state retained/);
  }
  // The CodeBuddy wrappers, which WorkBuddy shares, keep their own setup checks, cleanup and failure messages.
  const planned = "codebuddy-lifecycle-check,codebuddy-install-interruption-check,$client-native-check,codebuddy-background-check,codebuddy-permissions-check";
  const shell = await read("../codebuddy-workbuddy/codebuddy-install-check.sh");
  assert.ok(shell.indexOf('evidence_dir="${MEMORAX_CI_EVIDENCE_DIR:-}"') < shell.indexOf("env -i"));
  assert.ok(shell.includes(`\nplanned_suites="${planned}"\n`));
  // The ledger closes before the wrapper cleanup, which a cancelled job may not finish.
  assert.match(shell, /^cleanup_failed_install\(\) \{\n  local status=\$\?\n  trap - EXIT\n  # .*\n  ledger finalize "\$planned_suites"\n/m);
  assert.match(shell, /^trap cleanup_failed_install EXIT\nledger plan "\$planned_suites"\nledger phase setup$/m);
  const runners = shell.split("\n").filter((line) => line.startsWith("run_suite "));
  assert.deepEqual(runners.map((line) => /^run_suite ("?)(\$?[a-z-]+)\1 isolated_suite node "\$repo_root\/scripts\/ci\/codebuddy-workbuddy\/\2\.mjs" \\$/.exec(line)?.[2]),
    planned.split(","));
  // Only isolated_suite adds the location, and only when evidence is enabled; npm, the shims and the cleanup never get it.
  assert.equal(shell.split('MEMORAX_CI_EVIDENCE_DIR="$evidence_dir"').length, 2);
  assert.match(shell, /^isolated_suite\(\) \{\n  if \[\[ -n "\$evidence_dir" \]\]; then isolated env MEMORAX_NATIVE_SUITE_RESULT_DIR="\$receipt_dir" GITHUB_ACTIONS="\$github_actions" MEMORAX_CI_EVIDENCE_DIR="\$evidence_dir" "\$@"; else isolated env MEMORAX_NATIVE_SUITE_RESULT_DIR="\$receipt_dir" GITHUB_ACTIONS="\$github_actions" "\$@"; fi\n\}$/m);
  assert.equal((shell.match(/isolated_suite/g) ?? []).length, runners.length + 1);
  assert.match(shell, /^    isolated node "\$repo_root\/scripts\/ci\/codebuddy-workbuddy\/codebuddy-install-cleanup\.mjs" \\$/m);
  const suitesPhase = shell.indexOf("\nledger phase suites\n");
  assert.ok(suitesPhase > shell.lastIndexOf("isolated npm") && suitesPhase > shell.indexOf("printf '%s runtime requested")
    && suitesPhase < shell.indexOf("\nrun_suite "));
  assert.match(shell, /^ledger phase cleanup\nrm -rf "\$test_root"$/m);
  const powershell = await read("../codebuddy-workbuddy/codebuddy-install-check.ps1");
  const dotSource = powershell.indexOf(". (Join-Path $PSScriptRoot '../shared/ci-evidence.ps1')");
  const capture = powershell.indexOf("Initialize-CiEvidence -Tool (Join-Path $repoRoot 'scripts/ci/shared/ci-evidence.mjs') -RuntimeRoot $testRoot");
  const scrub = powershell.indexOf("[Environment]::SetEnvironmentVariable($item.Name, $null, 'Process')");
  const versionCheck = powershell.indexOf('Write-Output "CodeBuddy Code requested');
  const handoff = powershell.indexOf("if ($CiEvidenceDir) { $env:MEMORAX_CI_EVIDENCE_DIR = $CiEvidenceDir }");
  const firstRunner = powershell.search(/& node \(Join-Path \$repoRoot ['"]scripts\/ci\//);
  assert.ok(dotSource > 0 && dotSource < capture && capture < scrub && powershell.lastIndexOf("& npm.cmd install") < handoff
    && versionCheck > 0 && versionCheck < handoff && handoff < firstRunner);
  assert.ok(powershell.includes(`\n$plannedSuites = "${planned.replace("$client", "$Client")}"\nWrite-CiLedger plan $plannedSuites\nWrite-CiLedger phase setup\ntry {\n`));
  assert.match(powershell.slice(handoff, firstRunner), /\n\s*Write-CiLedger phase suites\n\s*Write-CiLedger start codebuddy-lifecycle-check\n\s*$/);
  assert.match(powershell, /^\s*Write-CiLedger phase cleanup\n\s*Remove-Item -LiteralPath \$testRoot -Recurse -Force$/m);
  assert.ok(powershell.includes("} finally {\n  Write-CiLedger finalize $plannedSuites\n}"));
  assert.doesNotMatch(powershell, /function Write-CiLedger|\$evidenceTool|ci-evidence\.mjs['"]?\) (?:prepare|ledger)/);
  // Each suite's exit status is recorded first and then decides the unchanged failure message.
  const block = powershell.slice(handoff, powershell.indexOf("  } catch {\n    $originalFailure = $_\n"));
  const names = (pattern) => [...block.matchAll(pattern)].map((match) => match[2]);
  const suiteNames = planned.replace("$client", "$Client").split(",");
  assert.deepEqual(names(/Write-CiLedger start ("?)(\$?[A-Za-z-]+)\1\n/g), suiteNames);
  assert.deepEqual(names(/\$suiteExit = \$LASTEXITCODE\n\s*Write-CiLedger end ("?)(\$?[A-Za-z-]+)\1 \$suiteExit\n\s*if \(\$suiteExit -ne 0\) \{ throw '[^']+; isolated state retained\.' \}\n/g), suiteNames);
  assert.equal((block.match(/& node \(Join-Path \$repoRoot /g) ?? []).length, suiteNames.length);
  assert.doesNotMatch(block, /if \(\$LASTEXITCODE -ne 0\)/);
  // The failure cleanup drives product commands, so the catch clears the location before it runs.
  const failure = powershell.slice(powershell.indexOf("  } catch {\n    $originalFailure = $_\n"));
  const cleared = failure.indexOf("[Environment]::SetEnvironmentVariable('MEMORAX_CI_EVIDENCE_DIR', $null, 'Process')");
  assert.ok(cleared > 0 && cleared < failure.indexOf("codebuddy-install-cleanup.mjs"));
  // The executable PowerShell tests in native-evidence-wrappers.test.mjs check the behavior; this keeps
  // any later helper from calling node outside the save/restore pair.
  const helpers = await read("./ci-evidence.ps1");
  const nodeCalls = (helpers.match(/& node /g) ?? []).length;
  assert.equal(nodeCalls, 2);
  assert.equal((helpers.match(/\$saved = Save-CiExitCode\n/g) ?? []).length, nodeCalls);
  assert.equal((helpers.match(/\} finally \{\n    Restore-CiExitCode \$saved\n  \}/g) ?? []).length, nodeCalls);
});
