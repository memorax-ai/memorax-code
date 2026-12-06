import { normalizeWorkbuddyReport } from "../codebuddy-workbuddy/workbuddy-acceptance.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { resolveRadar, radarExpected, splitObservationMatrix } from "./compat-radar-plan.mjs";
import { NPM_CLIENTS } from "./ci-evidence.mjs";
import { readNodeVersions } from "./client-acceptance.mjs";
import { retryDownload } from "./download-retry.mjs";
const metadata = async (url) => ({ name: Object.values(NPM_CLIENTS).find((name) => url.includes(name.replace("/", "%2F"))),
  version: "99.0.0", dist: { integrity: `sha512-${"A".repeat(86)}==`, shasum: "b".repeat(40) } });
test("daily radar freezes four latest sources once and probes Ubuntu and Windows, with Ubuntu Repo Memory", async () => {
  const calls = [];
  const inventory = await resolveRadar({ fetchJson: async (url) => { calls.push(url); return metadata(url); } });
  assert.equal(calls.length, 4); assert.equal(new Set(calls).size, 4); assert.equal(inventory.cli.include.length, 8);
  for (const row of inventory.cli.include) {
    assert.equal(row.channel, "latest"); assert.equal(row.profile, "probe"); assert.equal(row.nodeVersion, readNodeVersions()["24"]);
    assert.equal(row.repoMemoryIncluded, row.os === "ubuntu-24.04"); assert.equal(row.version, inventory.clients[row.client].version);
  }
  assert.deepEqual(inventory.workbuddy.include, []); assert.equal(inventory.cursor, undefined);
  assert.equal(radarExpected(inventory, {}).units.length, 8);
  assert.ok(radarExpected(inventory, {}).units.every((unit) => unit.repoMemoryIncluded === (unit.os === "ubuntu-24.04")));
});
test("promotion and release observation freeze three OSes without introducing a blocking latest floor", async () => {
  const inventory = await resolveRadar({ includeMacos: true, releaseDay: true, fetchJson: metadata });
  assert.equal(inventory.cli.include.length, 12);
  assert.ok(inventory.cli.include.every((row) => row.repoMemoryIncluded === false && row.node === "24"));
  for (const client of Object.keys(NPM_CLIENTS)) assert.deepEqual(inventory.cli.include.filter((row) => row.client === client).map((row) => row.os),
    ["ubuntu-24.04", "windows-2025", "macos-15"]);
  const split = splitObservationMatrix(inventory.cli);
  assert.equal(split.nonMacos.include.length, 8); assert.ok(split.nonMacos.include.every((row) => row.os !== "macos-15"));
  assert.equal(split.macos.include.length, 4); assert.ok(split.macos.include.every((row) => row.os === "macos-15"));
});
test("unreadable source identity fails rather than inventing a latest version", async () => {
  for (const patch of [{ name: "another-package" }, { version: "latest" }, { dist: {} }]) {
    await assert.rejects(resolveRadar({ fetchJson: async (url) => ({ ...await metadata(url), ...patch }) }), /SOURCE_INVALID/);
  }
});
test("read-only download retries stop after two, warn on each and never hide the final failure", async () => {
  const warnings = [], waits = []; let attempts = 0;
  await assert.rejects(retryDownload("fixture", async () => { attempts++; throw new Error("unavailable"); },
    { wait: async (ms) => waits.push(ms), warn: (line) => warnings.push(line), summary: undefined }), /unavailable/);
  assert.equal(attempts, 3); assert.deepEqual(waits, [1000, 2000]); assert.equal(warnings.length, 2);
  assert.ok(warnings.every((line) => line.startsWith("::warning::")));
});


test("weekly planning adds Windows workers, representative WorkBuddy runtimes, static macOS and one full Cursor cell", async () => {
  const calls = [];
  const workbuddy = { include: [["ubuntu-24.04", "probe"], ["windows-2025", "probe"], ["macos-15", "static-package"]]
    .map(([os, profile]) => ({ os, profile, nodeVersion: readNodeVersions()["24"], release: { desktopVersion: "5.7.0.40000000" } })) };
  const cursor = { latest: { "linux-x64": { version: "3.99.0" } } };
  const inventory = await resolveRadar({ weekly: true, fetchJson: metadata,
    resolveCursor: async () => { calls.push("cursor"); return cursor; },
    resolveWorkbuddy: async () => { calls.push("workbuddy"); return workbuddy; } });
  assert.deepEqual(calls, ["cursor", "workbuddy"]);
  assert.equal(inventory.cli.include.length, 8);
  assert.ok(inventory.cli.include.every((row) => row.repoMemoryIncluded === true));
  const units = radarExpected(inventory, {}).units;
  assert.equal(units.length, 12);
  assert.ok(units.filter((unit) => unit.target !== "cursor").every((unit) => unit.repoMemoryIncluded === (unit.profile === "probe")));
  assert.deepEqual(units.filter((unit) => unit.target === "workbuddy").map((unit) => [unit.os, unit.profile]),
    [["ubuntu-24.04", "probe"], ["windows-2025", "probe"], ["macos-15", "static-package"]]);
  assert.deepEqual(units.filter((unit) => unit.target === "cursor").map((unit) => [unit.os, unit.profile]), [["ubuntu-24.04", "full"]]);
});


test("WorkBuddy latest normalization permits only Linux same-version rebuilds and preserves the recorded actual hash", () => {
  const report = { schemaVersion: 1, layer: "L3", target: "workbuddy", os: "ubuntu-24.04", node: "24.22.1", channel: "latest", profile: "probe",
    expectedVersion: "2.1.0", actualVersion: "2.1.0", candidateSha: "a".repeat(40), packageSha256: "b".repeat(64),
    packageArtifactName: "candidate", runId: "123", attempt: 1, status: "passed", cleanupConfirmed: true, firstFailure: null, durationMs: 1,
    checks: [{ stage: "native", status: "passed", durationMs: 1, code: "OK" }], pluginSource: "main", repoMemoryIncluded: true };
  const bundle = { desktopVersion: "5.7.0.40000000", runtimeVersion: "2.1.0", sha256: "c".repeat(64) };
  for (const platform of ["linux-x64-deb", "win32-x64-user", "darwin-arm64"]) {
    const release = { desktopVersion: bundle.desktopVersion, platform, sha256: bundle.sha256 };
    assert.equal(normalizeWorkbuddyReport(report, bundle, release).actualVersion, bundle.desktopVersion);
    release.sha256 = "d".repeat(64);
    if (platform === "linux-x64-deb") {
      assert.equal(normalizeWorkbuddyReport(report, bundle, release).repoMemoryIncluded, true);
      assert.equal(bundle.sha256, "c".repeat(64)); assert.equal(release.sha256, "d".repeat(64));
    } else assert.throws(() => normalizeWorkbuddyReport(report, bundle, release), /PROVENANCE_MISMATCH/);
  }
  assert.throws(() => normalizeWorkbuddyReport(report, { ...bundle, desktopVersion: "5.7.0.40000001" },
    { desktopVersion: bundle.desktopVersion, platform: "linux-x64-deb", sha256: bundle.sha256 }), /PROVENANCE_MISMATCH/);
});
