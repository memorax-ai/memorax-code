import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { pinNodeVersions, readAcceptance } from "../shared/client-acceptance.mjs";
import { defers } from "../shared/client-result.mjs";

const desktopVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const productVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const digest = /^[a-fA-F0-9]{64}$/;
const downloadRoot = "https://download.codebuddy.cn/workbuddy/saas";
const platforms = [
  { platform: "linux-x64-deb", os: "ubuntu-24.04", arch: "x64" },
  { platform: "darwin-arm64", os: "macos-15", arch: "arm64" },
  { platform: "win32-x64-user", os: "windows-2025", arch: "x64" },
];
const pins = {
  // Linux records a reference hash; same-version rebuilds are allowed in CI.
  "linux-x64-deb": ["5.5.6.38337834", "2.137.1", "5f969292", "deb",
    "2ef1bca217d29d9c2ba988c82079aa6ea0077e9f1ff882c6ab5dd7998bddf721"],
  "darwin-arm64": ["5.6.2.39298511", "2.147.0", "37a65c0b", "dmg",
    "251d3e56a940a6061752534e5466e7dab332d4ee06148824a569a739892e1c21"],
  "darwin-x64": ["5.6.2.39298511", "2.147.0", "37a65c0b", "dmg",
    "0bee8b10407eebbfff3e1a177bfc790f6c95f6cd66bceb5676fd13a709b5715b"],
  "win32-x64-user": ["5.6.2.39298511", "2.147.0", "37a65c0b", "exe",
    "627e5a565436d0876740af69c2747759648662c52958d2a5df1ba330a82c3025"],
};

export function baselineRelease(platform) {
  assert.ok(Object.hasOwn(pins, platform), "WORKBUDDY_RELEASE_PLATFORM_INVALID");
  const [desktopVersion, runtimeVersion, build, extension, sha256] = pins[platform];
  return { platform, desktopVersion, productVersion: desktopVersion.split(".").slice(0, 3).join("."),
    runtimeVersion, sha256, url: `${downloadRoot}/${platform}/WorkBuddy-${platform}-${desktopVersion}-${build}.${extension}`,
    channel: "baseline" };
}

function validateDownload(platform, version, url) {
  assert.match(version, desktopVersion);
  const prefix = `${downloadRoot}/${platform}/WorkBuddy-${platform}-${version}-`;
  assert.equal(typeof url, "string");
  assert.ok(!/[\r\n]/.test(url) && url.startsWith(prefix));
  const extension = platform.startsWith("darwin-") ? "(?:dmg|zip)" : pins[platform][3];
  assert.match(url.slice(prefix.length), new RegExp(`^[a-f0-9]{8}\\.${extension}$`));
}

function compareVersions(left, right) {
  const a = left.split(".").map(BigInt), b = right.split(".").map(BigInt);
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

export function validateRelease(value, platform) {
  const baseline = baselineRelease(platform);
  assert.equal(value?.platform, platform, "WORKBUDDY_RELEASE_PLATFORM_MISMATCH");
  for (const key of ["desktopVersion", "productVersion", "url", "sha256"]) {
    assert.equal(typeof value[key], "string");
    assert.ok(!/[\r\n]/.test(value[key]));
  }
  assert.match(value.desktopVersion, desktopVersion);
  assert.equal(value.productVersion, value.desktopVersion.split(".").slice(0, 3).join("."));
  validateDownload(platform, value.desktopVersion, value.url);
  assert.match(value.sha256, digest);
  assert.ok(["baseline", "baseline+latest", "latest", "fallback", "accepted", "baseline+accepted"].includes(value.channel));
  if (value.channel === "fallback") assert.equal(platform, "win32-x64-user");
  const release = Object.fromEntries(Object.keys(baseline).map((key) => [key, value[key]]));
  release.sha256 = release.sha256.toLowerCase();
  // Linux hashes are advisory because the official URL can serve same-version rebuilds.
  if (platform !== "linux-x64-deb" && release.url === baseline.url) {
    assert.equal(release.sha256, baseline.sha256, "WORKBUDDY_RELEASE_PIN_CONFLICT");
  }
  if (["latest", "fallback"].includes(release.channel)) assert.equal(release.runtimeVersion, null);
  // An accepted release pins the bundled runtime its acceptance verified.
  else if (release.channel === "accepted") assert.match(release.runtimeVersion ?? "", productVersion);
  else assert.deepEqual({ ...release, channel: "baseline" }, baseline);
  // Only a latest or fallback release can be marked deferred.
  if (value.deferred !== undefined) {
    assert.ok(value.deferred === true && ["latest", "fallback"].includes(release.channel), "WORKBUDDY_RELEASE_DEFERRED_INVALID");
    release.deferred = true;
  }
  return release;
}

export function resolveFeed(platform, feed, wingetManifest) {
  assert.match(feed?.version, desktopVersion);
  assert.equal(feed.productVersion, feed.version);
  // Keep the feed URL and checksum paired; a ZIP digest cannot verify a DMG.
  const url = feed.url;
  let sha256 = feed.sha256hash;
  if (platform === "win32-x64-user" && sha256 === "") {
    assert.equal(wingetManifest?.PackageIdentifier, "Tencent.WorkBuddy");
    assert.equal(wingetManifest.PackageVersion, feed.version.split(".").slice(0, 3).join("."));
    assert.equal(wingetManifest.ManifestType, "installer");
    assert.ok(Array.isArray(wingetManifest.Installers));
    const matches = wingetManifest.Installers.filter((installer) => installer.Architecture === "x64"
      && (installer.Scope ?? wingetManifest.Scope) === "user" && installer.InstallerUrl === url);
    assert.equal(matches.length, 1, "WORKBUDDY_WINGET_INSTALLER_NOT_UNIQUE");
    sha256 = matches[0].InstallerSha256;
  }
  const release = validateRelease({ platform, desktopVersion: feed.version,
    productVersion: feed.version.split(".").slice(0, 3).join("."), runtimeVersion: null,
    url, sha256, channel: "latest" }, platform);
  return release;
}

// A latest or fallback release whose version the client acceptance manifest defers for its platform is marked deferred;
// the compatibility monitor lets such a cell fail without failing the run.
export function buildMatrix(latestByPlatform, requestedByPlatform = {}, deferred = []) {
  const include = [];
  for (const { platform, os, arch } of platforms) {
    const baseline = baselineRelease(platform);
    const latest = validateRelease(latestByPlatform[platform], platform);
    assert.ok(["latest", "fallback"].includes(latest.channel));
    const fallback = latest.channel === "fallback";
    const requestedDesktopVersion = requestedByPlatform[platform];
    if (fallback) {
      assert.match(requestedDesktopVersion, desktopVersion);
      assert.ok(compareVersions(latest.desktopVersion, requestedDesktopVersion) < 0);
    }
    const same = latest.desktopVersion === baseline.desktopVersion && latest.url === baseline.url
      && (platform === "linux-x64-deb" || latest.sha256 === baseline.sha256);
    include.push({ os, arch, node: "24", release: { ...baseline, channel: same && !fallback ? "baseline+latest" : "baseline" } });
    if (!same) {
      const marked = deferred.some((entry) => defers(entry, latest.desktopVersion, platform));
      include.push({ os, arch, node: "24", release: marked ? { ...latest, deferred: true } : latest });
    }
    if (fallback) include.at(-1).requestedDesktopVersion = requestedDesktopVersion;
  }
  include.push({ os: "ubuntu-24.04", arch: "x64", node: "20", release: baselineRelease("linux-x64-deb") });
  return { include: pinNodeVersions(include.map((row) => ({ ...row, profile: "full" }))) };
}

// A pull request runs the baseline and the accepted release of each platform from the client acceptance manifest instead
// of resolving official latest releases. A missing or invalid entry fails; nothing falls back to a latest lookup.
export function acceptedMatrix(section, { mode = "pr" } = {}) {
  assert.ok(["pr", "release"].includes(mode), "WORKBUDDY_MODE_INVALID");
  const release = (channel, platform) => {
    const entries = section?.[channel]?.platforms;
    assert.ok(entries && Object.hasOwn(entries, platform), "WORKBUDDY_ACCEPTED_RELEASE_MISSING");
    const { desktop, runtime } = entries[platform];
    const version = String(desktop?.version ?? "");
    return validateRelease({ platform, desktopVersion: desktop?.version, productVersion: version.split(".").slice(0, 3).join("."),
      runtimeVersion: runtime?.version, sha256: desktop?.sha256, url: desktop?.url, channel }, platform);
  };
  for (const { platform } of platforms) for (const channel of ["baseline", "accepted"]) release(channel, platform);
  const include = platforms.filter(({ platform }) => platform !== "darwin-arm64").map(({ platform, os, arch }) =>
    ({ os, arch, node: "24", profile: "probe", release: release("accepted", platform) }));
  if (mode === "release") include.push({ os: "ubuntu-24.04", arch: "x64", node: "20", profile: "probe", release: release("baseline", "linux-x64-deb") });
  return { include: pinNodeVersions(include) };
}

function releaseSummary(matrix, coverage) {
  return `### WorkBuddy Release Matrix\n\n${coverage}\n\n` + matrix.include.map((row) =>
    `- ${row.os} (${row.arch}), Node ${row.node}: ${row.release.channel}, desktop ${row.release.desktopVersion}, SHA-256${
      row.release.platform === "linux-x64-deb" && row.release.channel !== "accepted" ? " (advisory reference)" : ""} ${row.release.sha256}`)
    .join("\n") + "\n";
}

export function coverageSummary(matrix) {
  const fallback = matrix.include.find((row) => row.requestedDesktopVersion);
  return fallback
    ? `Coverage degraded: Windows latest ${fallback.requestedDesktopVersion} not tested (winget manifest missing); selected ${fallback.release.desktopVersion}.`
    : "All official latest releases resolved.";
}

async function fetchPublicText(url) {
  const headers = { "User-Agent": "memorax-workbuddy-ci" };
  if (new URL(url).hostname === "api.github.com" && process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw Object.assign(new Error("WORKBUDDY_RELEASE_METADATA_HTTP_FAILED"), { status: response.status });
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    assert.ok(size <= 1024 * 1024, "WORKBUDDY_RELEASE_METADATA_TOO_LARGE");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function resolveLatest({ fetchText = fetchPublicText, parseYaml, deferred = [], mode } = {}) {
  const latest = {}, requested = {};
  for (const { platform } of platforms) {
    let stage = "FEED";
    try {
      const feed = JSON.parse(await fetchText(`https://www.workbuddy.cn/v2/update?platform=workbuddy-${platform}`));
      let manifest;
      if (platform === "win32-x64-user" && feed.sha256hash === "") {
        validateDownload(platform, feed.version, feed.url);
        assert.equal(feed.productVersion, feed.version);
        stage = "WINGET_COMMIT";
        const { sha } = JSON.parse(await fetchText("https://api.github.com/repos/microsoft/winget-pkgs/commits/master"));
        assert.match(sha, /^[a-f0-9]{40}$/);
        const version = feed.version.split(".").slice(0, 3).join(".");
        stage = "WINGET_MANIFEST";
        const manifestUrl = (selected) => `https://raw.githubusercontent.com/microsoft/winget-pkgs/${sha}/manifests/t/Tencent/WorkBuddy/${selected}/Tencent.WorkBuddy.installer.yaml`;
        let source;
        try { source = await fetchText(manifestUrl(version)); }
        catch (error) {
          if (error.status !== 404 || mode === "radar") throw error;
          stage = "WINGET_FALLBACK";
          const entries = JSON.parse(await fetchText(`https://api.github.com/repos/microsoft/winget-pkgs/contents/manifests/t/Tencent/WorkBuddy?ref=${sha}`));
          assert.ok(Array.isArray(entries));
          const previous = entries.filter((entry) => entry.type === "dir" && productVersion.test(entry.name) && !/[\r\n]/.test(entry.name)
            && compareVersions(entry.name, version) < 0).map((entry) => entry.name)
            .sort((a, b) => compareVersions(b, a))[0];
          assert.ok(previous, "WORKBUDDY_WINGET_PREVIOUS_VERSION_MISSING");
          const older = parseYaml(await fetchText(manifestUrl(previous)));
          assert.equal(older.PackageVersion, previous);
          assert.ok(Array.isArray(older.Installers));
          const installers = older.Installers.filter((entry) => entry.Architecture === "x64"
            && (entry.Scope ?? older.Scope) === "user");
          assert.equal(installers.length, 1, "WORKBUDDY_WINGET_INSTALLER_NOT_UNIQUE");
          assert.equal(typeof installers[0].InstallerUrl, "string");
          const fullVersion = installers[0].InstallerUrl.match(/WorkBuddy-win32-x64-user-(\d+\.\d+\.\d+\.\d+)-[a-f0-9]{8}\.exe$/)?.[1];
          const selected = resolveFeed(platform, { version: fullVersion, productVersion: fullVersion,
            url: installers[0].InstallerUrl, sha256hash: "" }, older);
          latest[platform] = { ...selected, channel: "fallback" };
          requested[platform] = feed.version;
          continue;
        }
        assert.equal(typeof parseYaml, "function", "WORKBUDDY_WINGET_PARSER_REQUIRED");
        manifest = parseYaml(source);
      }
      stage = "VALIDATION";
      latest[platform] = resolveFeed(platform, feed, manifest);
    } catch {
      const error = new Error("WorkBuddy latest metadata could not be verified");
      error.code = `WORKBUDDY_LATEST_${platform.replaceAll("-", "_").toUpperCase()}_${stage}_FAILED`;
      throw error;
    }
  }
  if (mode === "radar") {
    assert.ok(Object.keys(requested).length === 0, "WORKBUDDY_RADAR_LATEST_UNAVAILABLE");
    return { include: pinNodeVersions(platforms.map(({ platform, os, arch }) => ({ os, arch, node: "24",
      profile: platform === "darwin-arm64" ? "static-package" : "probe", release: latest[platform] }))) };
  }
  return buildMatrix(latest, requested, deferred);
}

export function parseWingetManifest(source, parseDocument) {
  const document = parseDocument(source, { uniqueKeys: true, stringKeys: true, strict: true, prettyErrors: false });
  assert.equal(document.errors.length, 0);
  assert.equal(document.warnings.length, 0);
  return document.toJS({ maxAliasCount: 0 });
}

async function main(args) {
  const [command, platform, file] = args;
  if (["select", "select-json"].includes(command)) {
    assert.ok(args.length === 2 || args.length === 3);
    if (args.length === 3) assert.ok(file);
    const release = args.length === 3 ? validateRelease(JSON.parse(await readFile(file, "utf8")), platform) : baselineRelease(platform);
    console.log(command === "select-json" ? JSON.stringify(release)
      : [release.desktopVersion, release.productVersion, release.runtimeVersion ?? "discover", release.sha256, release.url].join("\t"));
    return;
  }
  let matrix, coverage;
  if (command === "accepted") {
    assert.ok(args.length === 1 || (args.length === 3 && args[1] === "--mode"));
    try { matrix = acceptedMatrix(readAcceptance("workbuddy"), { mode: args[2] ?? "pr" }); }
    catch (error) {
      if (/^CLIENT_ACCEPTANCE_[A-Z_]+$/.test(error.code ?? "")) throw error;
      throw Object.assign(new Error("WORKBUDDY_ACCEPTED_RELEASES_INVALID"), { code: "WORKBUDDY_ACCEPTED_RELEASES_INVALID" });
    }
    coverage = "Pinned acceptance inputs from the client acceptance manifest; no official latest lookup.";
  } else {
    assert.equal(command, "resolve");
    assert.ok(args.length === 1 || (args.length === 3 && args[1] === "--mode" && args[2] === "radar"));
    const { deferred = [] } = readAcceptance("workbuddy");
    // Only online resolution needs YAML. Native jobs and offline helper tests use built-ins.
    const { parseDocument } = await import(pathToFileURL(process.env.WORKBUDDY_YAML_MODULE).href);
    matrix = await resolveLatest({ parseYaml: (source) => parseWingetManifest(source, parseDocument), deferred, mode: args[2] });
    coverage = coverageSummary(matrix);
  }
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify(matrix)}\ncoverage=${coverage}\n`);
  if (matrix.include.some((row) => row.requestedDesktopVersion)) console.error(`::warning::${coverage}`);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, releaseSummary(matrix, coverage));
  console.log(JSON.stringify(matrix));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    const code = /^(?:WORKBUDDY_LATEST_[A-Z0-9_]+_FAILED|WORKBUDDY_ACCEPTED_RELEASES_INVALID|CLIENT_ACCEPTANCE_[A-Z_]+)$/.test(error.code ?? "")
      ? error.code : "WORKBUDDY_RELEASE_RESOLUTION_FAILED";
    console.error(`${code}: release metadata, checksum or parser validation failed; no unverified version fallback.`);
    process.exitCode = 1;
  });
}
