import { parseNativeProfile, removeNativeFixture } from "../shared/native-profile.mjs";
import { retryDownload } from "../shared/download-retry.mjs";
import { writeNativeReport } from "../shared/native-acceptance-report.mjs";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readNodeVersions } from "../shared/client-acceptance.mjs";
import { baselineRelease, validateLinuxRelease } from "./cursor-app-release.mjs";
import { classifyCursorAppExecution, collectCursorAppNativeReport, projectCursorAppReport, writeCursorAppFinalReport } from "./cursor-app-report.mjs";

const exec = promisify(execFile);
const scripts = dirname(fileURLToPath(import.meta.url));
const assets = join(scripts, "../../fixtures/cursor-app");
const provenance = JSON.parse(readFileSync(join(assets, "provenance.json"), "utf8"));
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const imagePattern = /^sha256:[a-f0-9]{64}$/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const label = "memorax.cursor-app-ci";
const codePattern = /^CURSOR_(?:APP|MOCK|AGENT|CONTAINER)_[A-Z0-9_]{1,100}$/;
function fail(code) { throw Object.assign(new Error(code), { code }); }
function check(value, code) { if (!value) fail(code); }
function safeCode(error) { return codePattern.test(error?.code) ? error.code : "CURSOR_CONTAINER_FAILED"; }
function resourceNames(runId) {
  check(typeof runId === "string" && uuid.test(runId), "CURSOR_CONTAINER_IDENTITY");
  const name = `memorax-cursor-app-ci-${runId}`;
  return { name, volume: `${name}-artifacts`, image: `memorax-cursor-app-ci:${runId}` };
}

export function cursorAppRelease(architecture, { releaseManifest, channel = "baseline" } = {}) {
  const arch = ["x64", "x86_64", "amd64"].includes(architecture) ? "amd64"
    : ["arm64", "aarch64"].includes(architecture) ? "arm64" : undefined;
  check(arch, "CURSOR_CONTAINER_ARCH");
  check(["baseline", "latest", "accepted"].includes(channel), "CURSOR_CONTAINER_RELEASE");
  const platform = arch === "amd64" ? "linux-x64" : "linux-arm64";
  check(releaseManifest === undefined ? channel === "baseline"
    : releaseManifest?.schemaVersion === 1 && typeof releaseManifest[channel] === "object"
      && releaseManifest[channel] !== null && !Array.isArray(releaseManifest[channel]), "CURSOR_CONTAINER_RELEASE");
  const descriptor = releaseManifest === undefined ? baselineRelease(platform) : releaseManifest[channel][platform];
  check(descriptor?.channel === channel, "CURSOR_CONTAINER_RELEASE");
  try { return { ...validateLinuxRelease(descriptor, platform), arch }; }
  catch { fail("CURSOR_CONTAINER_RELEASE"); }
}

// The manifest's Node pin is the only version authority; provenance records the image digest of that exact release.
export function cursorAppNodeImage(nodeMajor, baseImages = provenance.baseImages) {
  check(["22", "24"].includes(nodeMajor), "CURSOR_CONTAINER_NODE");
  const image = baseImages?.[nodeMajor], tag = `node:${readNodeVersions()[nodeMajor]}-bookworm@sha256:`;
  check(typeof image === "string" && image.startsWith(tag) && /^[a-f0-9]{64}$/.test(image.slice(tag.length)), "CURSOR_CONTAINER_NODE");
  return image;
}

export function makeContainerArgs({ runId, imageId, seccompPath, expectedVersion = provenance.cursor.version, nodeMajor = "24", profile = "full" }) {
  const { name, volume } = resourceNames(runId);
  check(imagePattern.test(imageId), "CURSOR_CONTAINER_IDENTITY");
  check(isAbsolute(seccompPath) && !/[\0\r\n]/.test(seccompPath), "CURSOR_CONTAINER_SECCOMP");
  check(typeof expectedVersion === "string" && versionPattern.test(expectedVersion), "CURSOR_CONTAINER_RELEASE");
  cursorAppNodeImage(nodeMajor);
  check(["full", "probe"].includes(profile), "CURSOR_CONTAINER_PROFILE");
  return ["create", "--name", name, "--label", `${label}=${runId}`, "--init", "--user", "1000:1000",
    "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges=true",
    "--security-opt", `seccomp=${seccompPath}`, "--ipc", "private",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g", "--shm-size", "512m", "--memory", "3g", "--pids-limit", "1024",
    "--mount", `type=volume,source=${volume},destination=/artifacts`, imageId,
    "xvfb-run", "--auto-servernum", "--server-args=-screen 0 1280x800x24", "node", "/opt/check/cursor/cursor-app-native-check.mjs",
    "/opt/candidate/node_modules/@memorax/memorax-code", "/opt/cursor-app/usr/share/cursor/cursor", expectedVersion,
    "/opt/probe/node_modules/playwright-core", "/artifacts", nodeMajor, "--profile", profile];
}

export function projectNativeReport(input, { expectedVersion = provenance.cursor.version, nodeMajor = "24", platform = "linux", profile = "full" } = {}) {
  cursorAppNodeImage(nodeMajor);
  return projectCursorAppReport(input, { expectedVersion, nodeMajor, platform, profile });
}

async function command(file, args, { timeout = 60_000, signal, env = process.env } = {}) {
  try { return { code: 0, ...await exec(file, args, { timeout, signal, env, maxBuffer: 4 * 1024 * 1024, killSignal: "SIGKILL" }) }; }
  catch (error) {
    if (typeof error.code === "number" && !error.killed) return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
    const execution = classifyCursorAppExecution(error);
    const code = execution.status === "aborted" ? "CURSOR_CONTAINER_COMMAND_ABORTED"
      : execution.status === "timeout" ? "CURSOR_CONTAINER_COMMAND_TIMEOUT" : "CURSOR_CONTAINER_COMMAND_FAILED";
    throw Object.assign(new Error(code), { code, execution });
  }
}
const docker = (args, options) => command("docker", args, options);
async function checkedDocker(args, options, run = docker) {
  const result = await run(args, options);
  check(result.code === 0, "CURSOR_CONTAINER_DOCKER_FAILED");
  return result.stdout.trim();
}

export async function resolveLocalDockerEndpoint(env = process.env, run = docker) {
  let endpoint = env.DOCKER_HOST;
  if (env.DOCKER_CONTEXT || !endpoint) {
    const args = ["context", "inspect", ...(env.DOCKER_CONTEXT ? [env.DOCKER_CONTEXT] : []), "--format", "{{json .Endpoints.docker.Host}}"];
    endpoint = JSON.parse(await checkedDocker(args, undefined, run));
  }
  check(typeof endpoint === "string" && /^unix:\/\/\/[^\0\r\n]+$/.test(endpoint), "CURSOR_CONTAINER_REMOTE_DOCKER");
  return endpoint;
}

export async function cleanupDockerResources(runId, run = docker) {
  const { name, volume } = resourceNames(runId);
  let failed = false;
  for (const kind of ["container", "volume", "image"]) {
    try {
      const args = [kind, "ls", ...(kind === "container" ? ["--all", "--no-trunc"] : kind === "image" ? ["--no-trunc"] : []),
        "--filter", `label=${label}=${runId}`, "--format", "{{json .}}"];
      const listed = await run(args);
      check(listed.code === 0, "CURSOR_CONTAINER_CLEANUP");
      const rows = listed.stdout.trim() ? listed.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line)) : [];
      const targets = new Set();
      for (const row of rows) {
        if (kind === "container") {
          check(row.Names === name && /^[a-f0-9]{64}$/.test(row.ID), "CURSOR_CONTAINER_CLEANUP");
          targets.add(row.ID);
        } else if (kind === "volume") {
          check(row.Name === volume, "CURSOR_CONTAINER_CLEANUP");
          targets.add(row.Name);
        } else {
          check(row.Repository === "memorax-cursor-app-ci" && row.Tag === runId && imagePattern.test(row.ID), "CURSOR_CONTAINER_CLEANUP");
          targets.add(row.ID);
        }
      }
      for (const target of targets) {
        const removed = await run([kind, "rm", ...(kind === "container" ? ["--force"] : []), target]);
        check(removed.code === 0, "CURSOR_CONTAINER_CLEANUP");
      }
    } catch { failed = true; }
  }
  check(!failed, "CURSOR_CONTAINER_CLEANUP");
}

async function hashFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
async function regularFile(path) {
  const info = await lstat(path);
  check(info.isFile() && !info.isSymbolicLink(), "CURSOR_CONTAINER_INPUT");
  return info;
}

export async function verifyCursorAppArtifact(path, release) {
  const info = await regularFile(path);
  check(typeof release?.sha256 === "string" && /^[a-f0-9]{64}$/.test(release.sha256)
    && (release.size === undefined || Number.isSafeInteger(release.size) && release.size > 0 && info.size === release.size),
  "CURSOR_CONTAINER_ARTIFACT_INTEGRITY");
  check(await hashFile(path) === release.sha256, "CURSOR_CONTAINER_ARTIFACT_INTEGRITY");
}

export async function readReleaseManifest(path) {
  try {
    check(typeof path === "string" && path.length > 0 && !/[\0\r\n]/.test(path), "CURSOR_CONTAINER_RELEASE_MANIFEST");
    check((await regularFile(path)).size <= 64 * 1024, "CURSOR_CONTAINER_RELEASE_MANIFEST");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    check(manifest && typeof manifest === "object" && !Array.isArray(manifest) && manifest.schemaVersion === 1,
      "CURSOR_CONTAINER_RELEASE_MANIFEST");
    return manifest;
  } catch { fail("CURSOR_CONTAINER_RELEASE_MANIFEST"); }
}

export async function stageCursorAppChecks(directory) {
  for (const [client, names] of [
    ["cursor", ["cursor-app-native-check.mjs", "cursor-app-protocol.mjs", "cursor-app-mock-server.mjs", "cursor-app-native-content-check.mjs",
      "cursor-app-memory-check.mjs", "cursor-app-report.mjs", "cursor-app-windows-runtime.mjs", "cursor-app-repo-memory-check.mjs", "cursor-app-diagnostics.mjs", "cursor-app-hook-diagnostics.mjs", "cursor-app-hook-context.mjs"]],
    ["codex", ["codex-native-content-check.mjs"]],
    ["shared", ["native-profile.mjs"]],
  ]) {
    await mkdir(join(directory, client), { recursive: true });
    for (const name of names) {
      const source = join(scripts, "..", client, name);
      await regularFile(source);
      await copyFile(source, join(directory, client, name));
    }
  }
}

export async function runCursorAppContainerNative(containerId, root, expected, {
  signal, run = docker, statReport = regularFile, readReportFile = readFile,
} = {}) {
  const checked = (args, options) => checkedDocker(args, options, run);
  let report = { status: "FAIL", client: "cursor", kind: "app-native-session-flows", stage: "container-native", evidence: {} };
  let started, executionError, state, stateError;
  try { started = await run(["start", "--attach", containerId], { timeout: 10 * 60_000, signal }); }
  catch (error) { executionError = error; }
  if (!executionError) {
    try {
      state = JSON.parse(await checked(["container", "inspect", "--format", "{{json .State}}", containerId], { signal }));
      check(state.Running === false && Number.isInteger(state.ExitCode), "CURSOR_CONTAINER_STATE");
    } catch (error) { stateError = error; }
  }
  // Export atomically written evidence even while a timed-out container is still running.
  // An aborted launch signal must not suppress this bounded copy before resource cleanup.
  report = await collectCursorAppNativeReport({
    readReport: async (name) => {
      const path = join(root, name);
      await checked(["cp", `${containerId}:/artifacts/${name}`, path]);
      const info = await statReport(path);
      check(info.size <= 64 * 1024, "CURSOR_CONTAINER_REPORT");
      return readReportFile(path, "utf8");
    },
    expected, fallback: report,
    execution: executionError?.execution ?? classifyCursorAppExecution(executionError, state?.ExitCode ?? started?.code),
    exitErrorCode: "CURSOR_CONTAINER_NATIVE_EXIT",
  });
  if (stateError) { report.status = "FAIL"; report.errorCode ??= safeCode(stateError); }
  if (executionError || stateError || started.code !== 0 || state.ExitCode !== 0 || report.status !== "PASS") {
    report.status = "FAIL";
    report.errorCode ??= "CURSOR_CONTAINER_NATIVE_EXIT";
  }
  return report;
}

export async function runContainerCheck(candidatePath, reportPath, { releaseManifest, channel = "baseline", nodeMajor = "24", profile = "full", signal } = {}) {
  const runId = randomUUID(), names = resourceNames(runId);
  let report = { status: "FAIL", client: "cursor", kind: "app-native-session-flows", stage: "container-preflight", evidence: {} };
  let root, output, dockerStarted = false, cleaned = false, metadata, runDocker = docker;
  const checked = (args, options) => checkedDocker(args, options, runDocker);
  try {
    check(["linux", "darwin"].includes(process.platform), "CURSOR_CONTAINER_HOST");
    check(typeof candidatePath === "string" && typeof reportPath === "string"
      && !/[\0\r\n]/.test(candidatePath + reportPath), "CURSOR_CONTAINER_INPUT");
    const candidate = resolve(candidatePath), destination = resolve(reportPath);
    await regularFile(candidate);
    if (process.env.PACKAGE_SHA256) check(await hashFile(candidate) === process.env.PACKAGE_SHA256, "CURSOR_CONTAINER_PACKAGE_IDENTITY");
    try { await mkdir(destination, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
    const directory = await lstat(destination);
    check(directory.isDirectory() && !directory.isSymbolicLink() && (await readdir(destination)).length === 0, "CURSOR_CONTAINER_OUTPUT");
    output = await realpath(destination);
    const nodeImage = cursorAppNodeImage(nodeMajor), nodeRelease = readNodeVersions()[nodeMajor];
    check(["baseline", "latest", "accepted"].includes(channel), "CURSOR_CONTAINER_RELEASE");
    root = await mkdtemp(join(tmpdir(), "memorax-cursor-app-ci-"));
    const endpoint = await resolveLocalDockerEndpoint();
    const dockerEnvironment = { ...process.env, DOCKER_CONTEXT: "", DOCKER_HOST: endpoint };
    runDocker = (args, options) => command("docker", ["--host", endpoint, ...args], { ...options, env: dockerEnvironment });
    const info = JSON.parse(await checked(["info", "--format", "{{json .}}"], { signal }));
    check(info.OSType === "linux", "CURSOR_CONTAINER_DAEMON");
    const release = cursorAppRelease(info.Architecture, { releaseManifest, channel });
    metadata = { architecture: release.arch, platform: release.platform, channel, nodeMajor, version: release.version,
      commitSha: release.commitSha, sha256: release.sha256, hashSource: release.hashSource, cleanup: false };
    report.stage = "container-acquisition";
    const deb = join(root, "cursor.deb");
    await retryDownload("cursor-package", async () => {
      const downloaded = await command("curl", ["--fail", "--location", "--proto", "=https", "--proto-redir", "=https",
        "--connect-timeout", "20", "--max-time", "600", "--max-filesize", "300000000", "--silent", "--show-error",
        "--output", deb, release.url], { timeout: 610_000, signal });
      check(downloaded.code === 0, "CURSOR_CONTAINER_DOWNLOAD_FAILED");
    });
    await verifyCursorAppArtifact(deb, release);
    await copyFile(candidate, join(root, "candidate.tgz"));
    await copyFile(join(assets, "Dockerfile"), join(root, "Dockerfile"));
    await copyFile(join(assets, "seccomp-profile.json"), join(root, "seccomp-profile.json"));
    check(await hashFile(join(root, "seccomp-profile.json")) === provenance.seccomp.sha256, "CURSOR_CONTAINER_SECCOMP");
    await stageCursorAppChecks(join(root, "check"));
    report.stage = "container-build";
    dockerStarted = true;
    await checked(["build", "--label", `${label}=${runId}`, "--tag", names.image,
      "--build-arg", `NODE_IMAGE=${nodeImage}`, "--build-arg", `NODE_MAJOR=${nodeMajor}`, "--build-arg", `NODE_RELEASE=${nodeRelease}`,
      "--build-arg", `CURSOR_APP_VERSION=${release.version}`, "--build-arg", `CURSOR_DEB_VERSION=${release.debVersion}`,
      "--file", join(root, "Dockerfile"), root], { timeout: 20 * 60_000, signal });
    report.stage = "container-create";
    const imageId = await checked(["image", "inspect", "--format", "{{.Id}}", names.image], { signal });
    check(imagePattern.test(imageId), "CURSOR_CONTAINER_IDENTITY");
    await checked(["volume", "create", "--label", `${label}=${runId}`, names.volume], { signal });
    const expected = { expectedVersion: release.version, nodeMajor, profile };
    const containerId = await checked(makeContainerArgs({ runId, imageId, seccompPath: join(root, "seccomp-profile.json"), ...expected }), { signal });
    check(/^[a-f0-9]{64}$/.test(containerId), "CURSOR_CONTAINER_IDENTITY");
    report.stage = "container-native";
    report = await runCursorAppContainerNative(containerId, root, expected, { signal, run: runDocker });
  } catch (error) {
    report.status = "FAIL";
    report.errorCode ??= safeCode(error);
  } finally {
    try {
      if (dockerStarted) await cleanupDockerResources(runId, runDocker);
      cleaned = true;
      if (metadata) metadata.cleanup = true;
    } catch {
      report.status = "FAIL";
      report.containerCleanupError = "CURSOR_CONTAINER_CLEANUP";
    }
    if (metadata) report.container = metadata;
    if (root && cleaned) {
      try { await removeNativeFixture(root, { profile }); }
      catch { report.status = "FAIL"; report.containerCleanupError = "CURSOR_CONTAINER_LOCAL_CLEANUP"; }
    }
    if (output) await writeCursorAppFinalReport(join(output, "report.json"), report, "CURSOR_CONTAINER_REPORT_WRITE", writeFile);
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const abort = new AbortController();
  process.once("SIGINT", () => abort.abort());
  process.once("SIGTERM", () => abort.abort());
  try {
    const { positional, profile, reportPath } = parseNativeProfile(process.argv.slice(2));
    process.argv.splice(2, Infinity, ...positional);
    const started = Date.now();
    check([4, 7].includes(process.argv.length), "CURSOR_CONTAINER_ARGUMENTS");
    const selection = process.argv.length === 7 ? {
      releaseManifest: await readReleaseManifest(process.argv[4]), channel: process.argv[5], nodeMajor: process.argv[6],
    } : {};
    const report = await runContainerCheck(process.argv[2], process.argv[3], { ...selection, profile, signal: abort.signal });
    if (reportPath) writeNativeReport(reportPath, { target: "cursor", profile, expectedVersion: report.version ?? selection.releaseManifest?.[selection.channel]?.["linux-x64"]?.version,
      actualVersion: report.version ?? null, checks: [{ stage: "cursor_native", status: report.status === "PASS" ? "passed" : "failed", durationMs: Date.now() - started, code: report.status === "PASS" ? "OK" : "CURSOR_NATIVE_FAILED" }],
      cleanupConfirmed: report.evidence?.cleanup === true && report.container?.cleanup === true && !report.containerCleanupError,
      firstFailure: report.status === "PASS" ? null : { stage: "cursor_native", code: "CURSOR_NATIVE_FAILED", message: "Check failed." }, durationMs: Date.now() - started });
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== "PASS") process.exitCode = 1;
  } catch (error) {
    console.error(safeCode(error));
    process.exitCode = 1;
  }
}
