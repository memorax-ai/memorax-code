import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { baselineRelease } from "./workbuddy-release-matrix.mjs";
import { checkMacosStatic, verifyStaticLayout } from "./workbuddy-macos-static-check.mjs";
const release = baselineRelease("darwin-arm64");
async function layout(root, version = release.runtimeVersion) {
  const app = join(root, "WorkBuddy.app"), cli = join(app, "Contents/Resources/app.asar.unpacked/cli");
  await mkdir(join(cli, "bin"), { recursive: true });
  await writeFile(join(cli, "bin/codebuddy"), "synthetic non-executed CLI");
  await writeFile(join(cli, "package.json"), JSON.stringify({ version, publishConfig: { name: "@tencent-ai/codebuddy-code" }, bin: { codebuddy: "./bin/codebuddy" } }));
  return app;
}
test("static structure requires publisher signature, product version and actual bundled metadata without launching the CLI", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workbuddy-static-test-")); t.after(() => rm(root, { recursive: true, force: true }));
  const app = await layout(root), calls = [];
  const run = async (command, args) => { calls.push([command, args]); return { stdout: `${release.productVersion}\n` }; };
  assert.equal(await verifyStaticLayout(app, release, run), release.runtimeVersion);
  assert.deepEqual(calls.map(([command]) => command), ["codesign", "spctl", "/usr/libexec/PlistBuddy"]);
  assert.ok(calls[0][1].includes("--deep") && calls[0][1].includes("--strict"));
  assert.match(calls[0][1].join(" "), /FN2V63AD2J/);
  await assert.rejects(verifyStaticLayout(app, { ...release, productVersion: "0.0.0" }, run), /PRODUCT_VERSION_MISMATCH/);
  await assert.rejects(verifyStaticLayout(app, { ...release, runtimeVersion: "0.0.0" }, run), /RUNTIME_VERSION_MISMATCH/);
});
test("static structure rejects a symlinked bundled executable", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workbuddy-static-link-")); t.after(() => rm(root, { recursive: true, force: true }));
  const app = await layout(root), path = join(app, "Contents/Resources/app.asar.unpacked/cli/bin/codebuddy");
  await rm(path); await writeFile(join(root, "foreign"), "synthetic"); await symlink(join(root, "foreign"), path);
  await assert.rejects(verifyStaticLayout(app, release, async () => ({ stdout: release.productVersion })), /LAYOUT_INVALID/);
});
for (const signatureFails of [false, true]) test(`mounted image always detaches after signature ${signatureFails ? "failure" : "success"}`, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workbuddy-static-mount-")); t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.from("synthetic official archive"), descriptor = { ...release, channel: "latest", runtimeVersion: null,
    url: release.url.replace(/-[a-f0-9]{8}\.dmg$/, "-abcdef12.dmg"), sha256: createHash("sha256").update(bytes).digest("hex") };
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, args]);
    if (command === "hdiutil" && args[0] === "attach") await layout(args[args.indexOf("-mountpoint") + 1]);
    if (command === "codesign" && signatureFails) throw new Error("signature rejected");
    return { stdout: release.productVersion };
  };
  const env = { ACCEPTANCE_LAYER: "L3", ACCEPTANCE_CHANNEL: "latest", ACCEPTANCE_OS: "macos-15", PLUGIN_SOURCE: "main", CANDIDATE_SHA: "a".repeat(40),
    PACKAGE_SHA256: "b".repeat(64), PACKAGE_ARTIFACT_NAME: "candidate", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1" };
  await checkMacosStatic(descriptor, root, { platform: "darwin", run, env,
    fetchImpl: async () => ({ ok: true, url: descriptor.url, redirected: false, body: [bytes] }) });
  assert.equal(calls.filter(([command, args]) => command === "hdiutil" && args[0] === "detach").length, 1);
  assert.ok(calls.every(([command]) => !/codebuddy|open$/.test(command)));
  const report = JSON.parse(await readFile(join(root, "acceptance.json"), "utf8"));
  assert.equal(report.status, signatureFails ? "failed" : "passed"); assert.equal(report.cleanupConfirmed, true);
  assert.equal(report.profile, "static-package");
  assert.equal(JSON.parse(await readFile(join(root, "report.json"), "utf8")).nativeRuntimeExecuted, false);
});
