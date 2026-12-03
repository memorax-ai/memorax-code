import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readAcceptance, readNodeVersions } from "../shared/client-acceptance.mjs";
import { acceptedMatrix, baselineRelease, buildMatrix, coverageSummary, resolveFeed, resolveLatest, validateRelease }
  from "./workbuddy-release-matrix.mjs";

const platforms = ["linux-x64-deb", "darwin-arm64", "win32-x64-user"];
const nodes = readNodeVersions();
const linuxFeedHash = "03d756b259d7086c22098fa077589a032d60948d1de7313473360eefe11e240f";
function feed(platform, newer = false) {
  const baseline = baselineRelease(platform);
  const version = newer ? "5.7.0.40000000" : baseline.desktopVersion;
  let url = baseline.url.replace(baseline.desktopVersion, version);
  if (newer && platform.startsWith("darwin-")) url = url.replace(/\.dmg$/, ".zip");
  return { version, productVersion: version, url, sha256hash: newer ? "a".repeat(64)
    : platform === "linux-x64-deb" ? linuxFeedHash : baseline.sha256 };
}
function releases(updated = []) {
  return Object.fromEntries(platforms.map((platform) => [platform, resolveFeed(platform, feed(platform, updated.includes(platform)))]));
}

test("WorkBuddy latest deduplicates each platform and retains Linux minimum Node baseline", () => {
  for (const updated of [[], ["linux-x64-deb"], ["darwin-arm64", "win32-x64-user"], platforms]) {
    const { include } = buildMatrix(releases(updated));
    assert.equal(include.length, 4 + updated.length);
    for (const row of include) assert.equal(row.nodeVersion, nodes[row.node]);
    const minimum = include.filter((row) => row.node === "20");
    assert.equal(minimum.length, 1);
    assert.equal(minimum[0].os, "ubuntu-24.04");
    assert.deepEqual(minimum[0].release, baselineRelease("linux-x64-deb"));
    for (const platform of platforms) {
      const rows = include.filter((row) => row.node === "24" && row.release.platform === platform);
      assert.deepEqual(rows.map((row) => row.release.channel), updated.includes(platform) ? ["baseline", "latest"] : ["baseline+latest"]);
    }
  }
});

test("WorkBuddy macOS keeps each feed URL paired with its own checksum", () => {
  const platform = "darwin-arm64";
  const value = feed(platform, true);
  const latest = resolveFeed(platform, value);
  assert.ok(value.url.endsWith(".zip"));
  assert.equal(latest.url, value.url);
  assert.equal(latest.sha256, value.sha256hash);
  const baseline = baselineRelease(platform);
  const sameVersionZip = resolveFeed(platform, { version: baseline.desktopVersion, productVersion: baseline.desktopVersion,
    url: baseline.url.replace(/\.dmg$/, ".zip"), sha256hash: "b".repeat(64) });
  const rows = buildMatrix({ ...releases(), [platform]: sameVersionZip }).include.filter((row) => row.release.platform === platform);
  assert.deepEqual(rows.map((row) => row.release.channel), ["baseline", "latest"]);
  assert.equal(rows[0].release.url, baseline.url);
  assert.equal(rows[1].release.url, sameVersionZip.url);
  for (const extension of ["pkg", "zip?token=private", "zip/../other.zip"]) {
    assert.throws(() => resolveFeed(platform, { ...value, url: value.url.replace(/zip$/, extension) }));
  }
});

test("WorkBuddy does not deduplicate different desktop builds or changed artifacts", () => {
  const latest = releases(["linux-x64-deb"]);
  assert.equal(buildMatrix(latest).include.length, 5);
  latest["linux-x64-deb"] = { ...baselineRelease("linux-x64-deb"), channel: "latest", runtimeVersion: null,
    url: baselineRelease("linux-x64-deb").url.replace("5f969292", "abcdef12"), sha256: "a".repeat(64) };
  assert.equal(buildMatrix(latest).include.length, 5);
});

test("WorkBuddy Linux retains advisory feed hashes and deduplicates the same release URL", () => {
  const platform = "linux-x64-deb";
  const baseline = baselineRelease(platform);
  for (const sha256hash of [linuxFeedHash, "b".repeat(64)]) {
    const latest = resolveFeed(platform, { ...feed(platform), sha256hash });
    assert.equal(latest.sha256, sha256hash);
    const { include } = buildMatrix({ ...releases(), [platform]: latest });
    assert.equal(include.length, 4);
    const linux = include.filter((row) => row.release.platform === platform);
    assert.deepEqual(linux.map((row) => row.release.channel), ["baseline+latest", "baseline"]);
    for (const { release } of include) assert.deepEqual(validateRelease(release, release.platform), release);
    assert.equal(linux[0].release.sha256, baseline.sha256);
  }
  const newer = feed(platform, true);
  assert.equal(resolveFeed(platform, { ...newer, sha256hash: linuxFeedHash }).sha256, linuxFeedHash);
  assert.throws(() => resolveFeed(platform, { ...feed(platform), version: newer.version }));
});

test("WorkBuddy latest marks a latest or fallback release deferred only for the version and platforms an entry defers", () => {
  const version = "5.7.0.40000000";
  const marked = (deferred, latest = releases(platforms), requested = {}) => buildMatrix(latest, requested, deferred).include
    .filter((row) => row.release.deferred).map((row) => `${row.release.platform} ${row.release.channel}`);
  assert.deepEqual(marked([]), []);
  assert.deepEqual(marked([{ version, platforms: ["darwin-arm64", "win32-x64-user"] }]), ["darwin-arm64 latest", "win32-x64-user latest"]);
  assert.deepEqual(marked([{ version }]), platforms.map((platform) => `${platform} latest`));
  assert.deepEqual(marked([{ version: "5.7.0.40000001" }, { version, platforms: ["linux-x64-deb"] }]), ["linux-x64-deb latest"]);
  // A latest release that is the baseline stays a baseline cell, whose failure is a regression.
  assert.deepEqual(marked([{ version: baselineRelease("darwin-arm64").desktopVersion }], releases()), []);
  const fallback = { ...releases(["win32-x64-user"])["win32-x64-user"], channel: "fallback" };
  assert.deepEqual(marked([{ version, platforms: ["win32-x64-user"] }], { ...releases(), "win32-x64-user": fallback },
    { "win32-x64-user": "5.8.0.40000000" }), ["win32-x64-user fallback"]);
  for (const { release } of buildMatrix(releases(platforms), {}, [{ version }]).include) {
    assert.deepEqual(validateRelease(release, release.platform), release);
  }
});

test("WorkBuddy release validation keeps the deferred mark only as true on a latest or fallback release", () => {
  const latest = { ...releases(["darwin-arm64"])["darwin-arm64"], deferred: true };
  const fallback = { ...releases(["win32-x64-user"])["win32-x64-user"], channel: "fallback", deferred: true };
  assert.deepEqual(validateRelease(latest, "darwin-arm64"), latest);
  assert.deepEqual(validateRelease(fallback, "win32-x64-user"), fallback);
  assert.equal(Object.hasOwn(validateRelease({ ...latest, deferred: undefined }, "darwin-arm64"), "deferred"), false);
  const baseline = { ...baselineRelease("darwin-arm64"), deferred: true };
  for (const release of [...[false, null, "true", 1].map((deferred) => ({ ...latest, deferred })),
    { ...latest, channel: "accepted", runtimeVersion: "2.160.1" }, baseline, { ...baseline, channel: "baseline+latest" },
    { ...baseline, channel: "baseline+accepted" }]) {
    assert.throws(() => validateRelease(release, "darwin-arm64"), /WORKBUDDY_RELEASE_DEFERRED_INVALID/, JSON.stringify(release));
  }
});

test("WorkBuddy release validation rejects malformed, cross-platform and untrusted descriptions", () => {
  const valid = resolveFeed("linux-x64-deb", feed("linux-x64-deb", true));
  for (const change of [{ platform: "win32-x64-user" }, { productVersion: "1.0.0" }, { desktopVersion: "5.7.0.1\ninjected" },
    { url: valid.url.replace("https:", "http:") }, { url: valid.url.replace("download.codebuddy.cn", "example.com") },
    { url: valid.url + "?download=1" }, { url: valid.url.replace("/saas/", "/saas/../saas/") },
    { sha256: "" }, { sha256: "a".repeat(63) }, { runtimeVersion: "3.0.0" }, { channel: "unknown" },
    { channel: "baseline" }, { channel: "baseline+latest" }]) {
    assert.throws(() => validateRelease({ ...valid, ...change }, "linux-x64-deb"));
  }
  for (const key of ["desktopVersion", "productVersion", "url", "sha256"]) {
    assert.throws(() => validateRelease({ ...valid, [key]: valid[key] + "\n" }, "linux-x64-deb"));
  }
  assert.throws(() => buildMatrix({}));
  for (const change of [{ version: "5.7.0.40000000-beta" }, { productVersion: "5.6.2" }, { sha256hash: "" }]) {
    assert.throws(() => resolveFeed("darwin-arm64", { ...feed("darwin-arm64", true), ...change }));
  }
});

// A manifest section that records the baseline pinned in code for every platform and, unless given, the same accepted release.
function pinnedSection(accepted = {}) {
  const entry = (release) => ({ desktop: { version: release.desktopVersion, url: release.url, sha256: release.sha256 },
    runtime: { version: release.runtimeVersion } });
  const channel = (pick) => ({ platforms: Object.fromEntries(platforms.map((platform) => [platform, pick(platform)])) });
  return { baseline: channel((platform) => entry(baselineRelease(platform))),
    accepted: channel((platform) => accepted[platform] ?? entry(baselineRelease(platform))) };
}
function acceptedEntry(platform) {
  const value = feed(platform, true);
  return { desktop: { version: value.version, url: value.url, sha256: value.sha256hash }, runtime: { version: "2.160.1" } };
}

test("WorkBuddy PR uses only pinned Linux and Windows accepted probes; release adds Linux baseline minimum Node", () => {
  for (const section of [readAcceptance("workbuddy"), pinnedSection()]) {
    const rows = acceptedMatrix(section).include;
    assert.deepEqual(rows.map((row) => [row.os, row.node, row.profile, row.release.channel]),
      [["ubuntu-24.04", "24", "probe", "accepted"], ["windows-2025", "24", "probe", "accepted"]]);
    for (const row of rows) {
      assert.equal(row.nodeVersion, nodes[row.node]);
      assert.deepEqual(validateRelease(row.release, row.release.platform), row.release);
      const { desktop, runtime } = section.accepted.platforms[row.release.platform];
      assert.deepEqual([row.release.desktopVersion, row.release.url, row.release.sha256, row.release.runtimeVersion],
        [desktop.version, desktop.url, desktop.sha256, runtime.version]);
    }
    const release = acceptedMatrix(section, { mode: "release" }).include;
    assert.deepEqual(release.slice(0, 2), rows);
    assert.deepEqual(release[2], { os: "ubuntu-24.04", arch: "x64", node: "20", nodeVersion: nodes["20"], profile: "probe", release: baselineRelease("linux-x64-deb") });
    assert.ok(release.every((row) => row.release.channel !== "latest"));
  }
});

test("WorkBuddy pinned releases fail on a missing or invalid entry, a missing runtime or a moved baseline", () => {
  for (const section of [undefined, { ...pinnedSection(), accepted: { platforms: {} } }, { accepted: pinnedSection().accepted }]) {
    assert.throws(() => acceptedMatrix(section), /WORKBUDDY_ACCEPTED_RELEASE_MISSING/);
  }
  const entry = acceptedEntry("darwin-arm64");
  for (const change of [{ runtime: undefined }, { runtime: { version: "latest" } }, { desktop: undefined },
    { desktop: { ...entry.desktop, url: entry.desktop.url.replace("download.codebuddy.cn", "example.com") } },
    { desktop: { ...entry.desktop, sha256: "" } }, { desktop: { ...entry.desktop, version: "5.7.0" } }]) {
    assert.throws(() => acceptedMatrix(pinnedSection({ "darwin-arm64": { ...entry, ...change } })), JSON.stringify(change));
  }
  // A routine refresh changes only the accepted releases; the baselines move with the code.
  const moved = pinnedSection();
  moved.baseline.platforms["darwin-arm64"] = entry;
  assert.throws(() => acceptedMatrix(moved));
  // An accepted release pins its bundled runtime; a release that equals the baseline still validates as the baseline.
  const accepted = { ...resolveFeed("darwin-arm64", feed("darwin-arm64", true)), channel: "accepted", runtimeVersion: "2.160.1" };
  assert.deepEqual(validateRelease(accepted, "darwin-arm64"), accepted);
  for (const runtimeVersion of [null, "", "2.160", "2.160.1\n"]) {
    assert.throws(() => validateRelease({ ...accepted, runtimeVersion }, "darwin-arm64"));
  }
  for (const channel of ["latest", "baseline+accepted"]) assert.throws(() => validateRelease({ ...accepted, channel }, "darwin-arm64"));
  const same = { ...baselineRelease("darwin-arm64"), channel: "baseline+accepted" };
  assert.deepEqual(validateRelease(same, "darwin-arm64"), same);
});

test("the accepted command writes the pinned WorkBuddy matrix and its coverage without asking the official feeds", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workbuddy-accepted-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("./workbuddy-release-matrix.mjs", import.meta.url));
  const env = { ...process.env, GITHUB_OUTPUT: join(root, "output"), GITHUB_STEP_SUMMARY: join(root, "summary") };
  const result = spawnSync(process.execPath, [script, "accepted"], { encoding: "utf8", env, timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr);
  const matrix = acceptedMatrix(readAcceptance("workbuddy"));
  const coverage = "Pinned acceptance inputs from the client acceptance manifest; no official latest lookup.";
  assert.deepEqual(JSON.parse(result.stdout), matrix);
  assert.equal(await readFile(env.GITHUB_OUTPUT, "utf8"), `matrix=${JSON.stringify(matrix)}\ncoverage=${coverage}\n`);
  const summary = await readFile(env.GITHUB_STEP_SUMMARY, "utf8");
  assert.ok(summary.includes(coverage));
  // Only the Linux baseline keeps an advisory reference hash; an accepted Linux release must match the hash it recorded.
  const rows = summary.split("\n").filter((line) => line.startsWith("- "));
  assert.deepEqual(rows.map((line) => line.includes("(advisory reference)")),
    matrix.include.map((row) => row.release.platform === "linux-x64-deb" && row.release.channel !== "accepted"));
  const extra = spawnSync(process.execPath, [script, "accepted", "extra"], { encoding: "utf8", env, timeout: 10_000 });
  assert.equal(extra.status, 1);
  assert.match(extra.stderr, /^WORKBUDDY_RELEASE_RESOLUTION_FAILED: /);
  assert.equal(await readFile(env.GITHUB_OUTPUT, "utf8"), `matrix=${JSON.stringify(matrix)}\ncoverage=${coverage}\n`);
});

test("WorkBuddy known artifact checksums remain strict outside Linux", () => {
  for (const platform of [...platforms, "darwin-x64"]) {
    const latest = { ...baselineRelease(platform), channel: "latest", runtimeVersion: null };
    assert.deepEqual(validateRelease(latest, platform), latest);
    const changed = { ...latest, sha256: "a".repeat(64) };
    if (platform === "linux-x64-deb") assert.deepEqual(validateRelease(changed, platform), changed);
    else assert.throws(() => validateRelease(changed, platform), /WORKBUDDY_RELEASE_PIN_CONFLICT/);
  }
});

test("WorkBuddy Windows SHA must match one exact x64 winget installer", () => {
  const value = { ...feed("win32-x64-user", true), sha256hash: "" };
  const manifest = { PackageIdentifier: "Tencent.WorkBuddy", PackageVersion: "5.7.0", ManifestType: "installer",
    Installers: [{ Architecture: "x64", Scope: "user", InstallerUrl: value.url, InstallerSha256: "A".repeat(64) }] };
  assert.equal(resolveFeed("win32-x64-user", value, manifest).sha256, "a".repeat(64));
  assert.equal(resolveFeed("win32-x64-user", value, { ...manifest,
    Installers: [...manifest.Installers, { ...manifest.Installers[0], Scope: "machine" }] }).sha256, "a".repeat(64));
  for (const altered of [{ ...manifest, PackageIdentifier: "Other" }, { ...manifest, PackageVersion: "5.6.2" },
    { ...manifest, Installers: [] }, { ...manifest, Installers: [...manifest.Installers, ...manifest.Installers] },
    { ...manifest, Installers: [{ ...manifest.Installers[0], Architecture: "arm64" }] },
    { ...manifest, Installers: [{ ...manifest.Installers[0], InstallerUrl: value.url + "?x" }] },
    { ...manifest, Installers: [{ ...manifest.Installers[0], InstallerSha256: "bad" }] }]) {
    assert.throws(() => resolveFeed("win32-x64-user", value, altered));
  }
  assert.throws(() => resolveFeed("win32-x64-user", value));
});

test("WorkBuddy discovery freezes the winget commit and resolves each required feed only once", async () => {
  const calls = [], sha = "1".repeat(40);
  const windows = { ...feed("win32-x64-user"), sha256hash: "" };
  const matrix = await resolveLatest({
    fetchText: async (url) => {
      calls.push(url);
      if (url.startsWith("https://www.workbuddy.cn/v2/update?platform=workbuddy-")) {
        const platform = new URL(url).searchParams.get("platform").slice("workbuddy-".length);
        return JSON.stringify(platform === "win32-x64-user" ? windows : feed(platform));
      }
      if (url === "https://api.github.com/repos/microsoft/winget-pkgs/commits/master") return JSON.stringify({ sha });
      assert.equal(url, `https://raw.githubusercontent.com/microsoft/winget-pkgs/${sha}/manifests/t/Tencent/WorkBuddy/5.6.2/Tencent.WorkBuddy.installer.yaml`);
      return "fixture manifest";
    },
    parseYaml: (source) => {
      assert.equal(source, "fixture manifest");
      return { PackageIdentifier: "Tencent.WorkBuddy", PackageVersion: "5.6.2", ManifestType: "installer",
        Installers: [{ Architecture: "x64", Scope: "user", InstallerUrl: windows.url, InstallerSha256: baselineRelease("win32-x64-user").sha256 }] };
    },
  });
  assert.equal(matrix.include.length, 4);
  assert.equal(calls.length, 5);
  assert.equal(new Set(calls).size, calls.length);
});

test("WorkBuddy discovery fails without fallback on network, JSON, or winget failures", async () => {
  for (const fetchText of [async () => { throw new Error("HTTP failure"); }, async () => "bad JSON"]) {
    await assert.rejects(resolveLatest({ fetchText }), { code: "WORKBUDDY_LATEST_LINUX_X64_DEB_FEED_FAILED" });
  }
  await assert.rejects(resolveLatest({ fetchText: async (url) => {
    if (url.startsWith("https://api.github.com/")) return JSON.stringify({ sha: "master" });
    const platform = new URL(url).searchParams.get("platform").slice("workbuddy-".length);
    return JSON.stringify({ ...feed(platform), ...(platform === "win32-x64-user" ? { sha256hash: "" } : {}) });
  }, parseYaml: () => assert.fail("Must reject mutable ref before parsing") }), { code: "WORKBUDDY_LATEST_WIN32_X64_USER_WINGET_COMMIT_FAILED" });
});

function fallbackDiscovery({ versions = ["5.6.2"], selectedVersion = "5.6.2", changes = {},
  manifestError = 404, manifestSource, feedChanges = {}, directoryError, candidateError, deferred } = {}) {
  const sha = "1".repeat(40), calls = [];
  const baseline = baselineRelease("win32-x64-user");
  const windows = { ...feed("win32-x64-user", true), sha256hash: "", ...feedChanges };
  const fullVersion = selectedVersion === baseline.productVersion ? baseline.desktopVersion : `${selectedVersion}.39000000`;
  const url = baseline.url.replace(baseline.desktopVersion, fullVersion);
  const manifest = { PackageIdentifier: "Tencent.WorkBuddy", PackageVersion: selectedVersion, ManifestType: "installer",
    Installers: [{ Architecture: "x64", Scope: "user", InstallerUrl: url,
      InstallerSha256: selectedVersion === baseline.productVersion ? baseline.sha256 : "b".repeat(64) }], ...changes };
  return { calls, run: () => resolveLatest({ parseYaml: JSON.parse, deferred, fetchText: async (url) => {
    calls.push(url);
    if (url.startsWith("https://www.workbuddy.cn/v2/update?")) {
      const platform = new URL(url).searchParams.get("platform").slice("workbuddy-".length);
      return JSON.stringify(platform === "win32-x64-user" ? windows : feed(platform));
    }
    if (url.endsWith("/commits/master")) return JSON.stringify({ sha });
    if (url.includes("/5.7.0/Tencent.WorkBuddy.installer.yaml")) {
      if (manifestSource !== undefined) return manifestSource;
      throw Object.assign(new Error("manifest request failed"), { status: manifestError });
    }
    if (url.includes("/contents/")) {
      assert.equal(url, `https://api.github.com/repos/microsoft/winget-pkgs/contents/manifests/t/Tencent/WorkBuddy?ref=${sha}`);
      if (directoryError) throw directoryError;
      return JSON.stringify(versions.map((name) => ({ name, type: "dir" })));
    }
    assert.equal(url, `https://raw.githubusercontent.com/microsoft/winget-pkgs/${sha}/manifests/t/Tencent/WorkBuddy/${selectedVersion}/Tencent.WorkBuddy.installer.yaml`);
    if (candidateError) throw candidateError;
    return JSON.stringify(manifest);
  } }) };
}

test("Windows missing latest manifest falls back without claiming latest or duplicating baseline", async () => {
  const { run, calls } = fallbackDiscovery();
  const matrix = await run();
  const windows = matrix.include.filter((row) => row.release.platform === "win32-x64-user");
  assert.equal(matrix.include.length, 4);
  assert.equal(windows.length, 1);
  assert.deepEqual(windows[0].release, baselineRelease("win32-x64-user"));
  assert.equal(windows[0].requestedDesktopVersion, "5.7.0.40000000");
  assert.equal(coverageSummary(matrix), "Coverage degraded: Windows latest 5.7.0.40000000 not tested (winget manifest missing); selected 5.6.2.39298511.");
  assert.equal(calls.filter((url) => url.endsWith("/commits/master")).length, 1);
  assert.equal(coverageSummary(buildMatrix(releases())), "All official latest releases resolved.");
});

test("Windows fallback selects the highest stable lower version numerically, not fixed baseline", async () => {
  const matrix = await fallbackDiscovery({ versions: ["5.6.2", "5.6.9", "5.6.10", "5.7.0", "5.8.0", "5.6.11-beta", "05.6.12", "5.6.12\n"],
    selectedVersion: "5.6.10" }).run();
  const windows = matrix.include.filter((row) => row.release.platform === "win32-x64-user");
  assert.equal(windows.length, 2);
  assert.deepEqual(windows.map((row) => row.release.channel), ["baseline", "fallback"]);
  assert.equal(windows[1].release.desktopVersion, "5.6.10.39000000");
  assert.equal(windows[1].requestedDesktopVersion, "5.7.0.40000000");
  assert.equal(windows[1].release.runtimeVersion, null);
  assert.deepEqual(validateRelease(windows[1].release, "win32-x64-user"), windows[1].release);
  assert.throws(() => validateRelease({ ...releases()["darwin-arm64"], channel: "fallback" }, "darwin-arm64"));
  // Discovery passes the manifest's deferrals on, so the selected fallback version can be marked.
  assert.equal(windows[1].release.deferred, undefined);
  const deferred = await fallbackDiscovery({ versions: ["5.6.2", "5.6.10"], selectedVersion: "5.6.10",
    deferred: [{ version: "5.6.10.39000000", platforms: ["win32-x64-user"] }] }).run();
  assert.equal(deferred.include.find((row) => row.release.channel === "fallback").release.deferred, true);
});

test("Windows fallback is limited to a missing exact manifest, never transport or invalid metadata", async () => {
  for (const manifestSource of ["invalid YAML", "null", "{}"]) {
    const fixture = fallbackDiscovery({ manifestSource });
    await assert.rejects(fixture.run());
    assert.equal(fixture.calls.some((url) => url.includes("/contents/")), false);
  }
  for (const status of [401, 403, 429, 500, "404", null]) {
    const fixture = fallbackDiscovery({ manifestError: status });
    await assert.rejects(fixture.run());
    assert.equal(fixture.calls.some((url) => url.includes("/contents/")), false);
  }
  for (const change of [{ version: "bad" }, { productVersion: "5.6.2" }, { sha256hash: null }, { sha256hash: "bad" },
    { url: "https://example.com/WorkBuddy.exe" }]) {
    const fixture = fallbackDiscovery({ feedChanges: change });
    await assert.rejects(fixture.run());
    assert.equal(fixture.calls.some((url) => url.includes("/contents/")), false);
  }
  for (const options of [{ versions: [] }, { versions: ["5.7.0", "5.8.0"] },
    { directoryError: Object.assign(new Error("directory missing"), { status: 404 }) },
    { candidateError: Object.assign(new Error("candidate missing"), { status: 404 }) },
    { changes: { PackageIdentifier: "Other" } }, { changes: { PackageVersion: "5.6.1" } },
    { changes: { Installers: [] } }, { changes: { Installers: [{ Architecture: "x64", Scope: "user",
      InstallerUrl: baselineRelease("win32-x64-user").url, InstallerSha256: "a".repeat(64) }] } }]) {
    await assert.rejects(fallbackDiscovery(options).run());
  }
});


test("weekly WorkBuddy radar resolves exactly two latest runtimes and a static macOS package", async () => {
  const calls = [];
  const matrix = await resolveLatest({ mode: "radar", fetchText: async (url) => {
    calls.push(url);
    const platform = new URL(url).searchParams.get("platform").slice("workbuddy-".length);
    return JSON.stringify(feed(platform, true));
  } });
  assert.equal(calls.length, 3);
  assert.deepEqual(matrix.include.map((row) => [row.os, row.node, row.profile, row.release.channel]), [
    ["ubuntu-24.04", "24", "probe", "latest"], ["macos-15", "24", "static-package", "latest"], ["windows-2025", "24", "probe", "latest"],
  ]);
});

test("radar refuses a missing latest winget manifest without looking for an older fallback", async () => {
  const calls = [];
  await assert.rejects(resolveLatest({ mode: "radar", parseYaml: () => assert.fail("No manifest exists"), fetchText: async (url) => {
    calls.push(url);
    if (url.endsWith("/commits/master")) return JSON.stringify({ sha: "a".repeat(40) });
    if (url.endsWith(".yaml")) throw Object.assign(new Error("Missing manifest"), { status: 404 });
    const platform = new URL(url).searchParams.get("platform").slice("workbuddy-".length);
    return JSON.stringify({ ...feed(platform, true), ...(platform === "win32-x64-user" ? { sha256hash: "" } : {}) });
  } }), { code: "WORKBUDDY_LATEST_WIN32_X64_USER_WINGET_MANIFEST_FAILED" });
  assert.equal(calls.filter((url) => url.endsWith(".yaml")).length, 1);
  assert.ok(calls.every((url) => !url.includes("/contents/")));
});
