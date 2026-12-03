import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { validateRelease } from "./workbuddy-release-matrix.mjs";
import { workBuddyRuntimeVersion } from "./workbuddy-runtime-metadata.mjs";
import { retryDownload } from "../shared/download-retry.mjs";
import { writeNativeReport } from "../shared/native-acceptance-report.mjs";

const exec = promisify(execFile);
export async function verifyStaticLayout(app, release, run) {
  const root = await realpath(app);
  if ((await lstat(app)).isSymbolicLink()) throw new Error("WORKBUDDY_APP_SYMLINK");
  await run("codesign", ["--verify", "--deep", "--strict", "--all-architectures", "--test-requirement",
    '=identifier "com.tencent.workbuddy.mac" and anchor apple generic and certificate leaf[subject.OU] = "FN2V63AD2J"', root]);
  await run("spctl", ["--assess", "--type", "execute", root]);
  const { stdout } = await run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", join(root, "Contents/Info.plist")]);
  if (stdout.trim() !== release.productVersion) throw new Error("WORKBUDDY_PRODUCT_VERSION_MISMATCH");
  const cli = join(root, "Contents/Resources/app.asar.unpacked/cli");
  for (const name of ["package.json", "bin/codebuddy"]) {
    const path = join(cli, name);
    if (await realpath(path) !== path || !(await lstat(path)).isFile()) throw new Error("WORKBUDDY_BUNDLE_LAYOUT_INVALID");
  }
  return workBuddyRuntimeVersion(JSON.parse(await readFile(join(cli, "package.json"), "utf8")), release.runtimeVersion);
}
export async function checkMacosStatic(releaseInput, output, { platform = process.platform, run = (file, args) => exec(file, args,
  { timeout: 180_000, maxBuffer: 64 * 1024 }), fetchImpl = fetch, env = process.env } = {}) {
  const release = validateRelease(releaseInput, "darwin-arm64");
  if (platform !== "darwin") throw new Error("WORKBUDDY_STATIC_MACOS_REQUIRED");
  const root = await mkdtemp(join(tmpdir(), "workbuddy-static-")), mount = join(root, "mounted"), started = Date.now();
  const checks = []; let mounted = false, cleanupConfirmed = false, firstFailure = null, runtimeVersion = null, stage = "download";
  try {
    const archive = join(root, release.url.endsWith(".zip") ? "WorkBuddy.zip" : "WorkBuddy.dmg");
    await retryDownload("workbuddy-macos", async () => {
      const response = await fetchImpl(release.url, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(300_000) });
      if (!response.ok || response.redirected || response.url !== release.url) throw new Error("WORKBUDDY_DOWNLOAD_FAILED");
      const chunks = []; let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length; if (bytes > 800_000_000) throw new Error("WORKBUDDY_DOWNLOAD_SIZE"); chunks.push(chunk);
      }
      const content = Buffer.concat(chunks);
      if (!bytes || createHash("sha256").update(content).digest("hex") !== release.sha256) throw new Error("WORKBUDDY_HASH_MISMATCH");
      await writeFile(archive, content, { mode: 0o600 });
    });
    checks.push({ stage: "download", status: "passed", durationMs: Date.now() - started, code: "OK" });
    stage = "signature_and_structure"; const time = Date.now();
    if (archive.endsWith(".dmg")) {
      await run("spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", archive]);
      // Detach is attempted even when attach returns an error after mounting.
      mounted = true;
      await run("hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, archive]);
    } else { await mkdir(mount); await run("ditto", ["-x", "-k", archive, mount]); }
    runtimeVersion = await verifyStaticLayout(join(mount, "WorkBuddy.app"), release, run);
    checks.push({ stage, status: "passed", durationMs: Date.now() - time, code: "OK" });
  } catch { firstFailure = { stage, code: "WORKBUDDY_STATIC_FAILED", message: "Check failed." }; }
  finally {
    const errors = [];
    if (mounted) try { await run("hdiutil", ["detach", mount]); } catch { errors.push("unmount"); }
    if (!errors.length) try { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }); } catch { errors.push("directory"); }
    cleanupConfirmed = errors.length === 0;
    await mkdir(output, { recursive: true });
    await writeFile(join(output, "report.json"), JSON.stringify({ schemaVersion: 1, status: firstFailure || !cleanupConfirmed ? "FAIL" : "PASS",
      profile: "static-package", desktopVersion: release.desktopVersion, runtimeVersion, sha256: release.sha256,
      cleanupConfirmed, desktopUIValidated: false, nativeRuntimeExecuted: false }) + "\n");
    writeNativeReport(join(output, "acceptance.json"), { target: "workbuddy", profile: "static-package", expectedVersion: release.desktopVersion,
      actualVersion: runtimeVersion ? release.desktopVersion : null, checks, cleanupConfirmed, firstFailure, durationMs: Date.now() - started }, env);
  }
  return firstFailure || !cleanupConfirmed ? 1 : 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await checkMacosStatic(JSON.parse(await readFile(process.argv[2], "utf8")), process.argv[3]); }
  catch { console.error("WORKBUDDY_STATIC_CHECK_INVALID"); process.exitCode = 1; }
}
