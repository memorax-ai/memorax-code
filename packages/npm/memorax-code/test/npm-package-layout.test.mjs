import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  assertNpmArchiveIntegrity,
  assertRequiredNpmPackageFiles,
  isAllowedNpmPackFilePath,
  isAllowedNpmPackPath,
  isReviewedCredentialRuntimePath,
  requiredNpmPackagePaths,
} from "../../../../scripts/npm-package-layout.mjs";
import { npmShippedDocs } from "../../../../scripts/npm-shipped-docs.mjs";

test("packed archives reject every symlink, including entries absent from npm's JSON listing", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "npm-pack-symlink-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "package")); await mkdir(join(root, "tarballs"));
  await writeFile(join(root, "package/LICENSE"), "synthetic");
  await symlink("LICENSE", join(root, "package/README.md"));
  const packed = spawnSync("tar", ["-czf", join(root, "tarballs/candidate.tgz"), "-C", root, "package"]);
  assert.equal(packed.status, 0);
  const report = join(root, "pack.json");
  await writeFile(report, JSON.stringify([{ filename: "candidate.tgz", files: [{ path: "LICENSE" }] }]));
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../scripts/validate-npm-pack-json.mjs", import.meta.url)), report], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /npm pack tarball contains a symbolic link/);
});

test("npm commands use portable Node launchers and retain their direct module entrypoints", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const required = requiredNpmPackagePaths(manifest);
  for (const [command, path] of Object.entries(manifest.bin)) {
    assert.equal(path, `bin/${command}`);
    assert.ok(required.includes(path), path);
    assert.ok(required.includes(`${path}.mjs`), path);
    const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
    assert.equal(source.replaceAll("\r\n", "\n"), `#!/usr/bin/env node\nimport "./${command}.mjs";\n`);
  }
  assert.equal(isAllowedNpmPackFilePath("bin/memorax-code-unknown"), false);
});

test("single npm package layout accepts declared paths and rejects unknown trees", () => {
  for (const path of npmShippedDocs) {
    assert.equal(isAllowedNpmPackPath(`docs/${path}`), true);
  }
  assert.equal(isAllowedNpmPackPath("LICENSE"), true);
  assert.equal(isAllowedNpmPackPath("bin/memorax-cli.mjs"), true);
  assert.equal(isAllowedNpmPackPath("bin/memorax-code-npm-preinstall.mjs"), true);
  assert.equal(isAllowedNpmPackPath("bin/memorax-code-plugin-postinstall.mjs"), true);
  assert.equal(isAllowedNpmPackPath("bin/memorax-code-setup.mjs"), true);
  assert.equal(isAllowedNpmPackPath("bin/memorax-code-opencode.mjs"), true);
  assert.equal(isAllowedNpmPackPath("bin/memorax-code-trae.mjs"), true);
  assert.equal(isAllowedNpmPackPath("bin/memorax-code-antigravity.mjs"), true);
  assert.equal(isAllowedNpmPackPath("bin/memorax-code-pi.mjs"), true);
  assert.equal(isAllowedNpmPackPath("lib/automatic-update.mjs"), true);
  assert.equal(isAllowedNpmPackPath("lib/client-discovery.mjs"), true);
  assert.equal(isAllowedNpmPackPath("lib/update-diagnostics.mjs"), true);
  assert.equal(isAllowedNpmPackPath("lib/node-version.mjs"), true);
  assert.equal(isAllowedNpmPackPath("lib/dsh-plugin-install.mjs"), true);
  assert.equal(isAllowedNpmPackPath("lib/package-transition.mjs"), true);
  assert.equal(isAllowedNpmPackPath("lib/package-update.mjs"), true);
  assert.equal(isAllowedNpmPackPath("lib/resolve-claude-command.mjs"), true);
  assert.equal(isAllowedNpmPackPath("lib/vscode-extension-command.mjs"), true);
  assert.equal(isAllowedNpmPackPath("lib/setup-memory-preferences.mjs"), true);
  assert.equal(isAllowedNpmPackPath("lib/setup-reconcile.mjs"), true);
  for (const name of [
    "trial-plugin-mark.mjs",
    "trial-provision-client.mjs",
    "trial-provision-flow.mjs",
    "trial-setup.mjs",
  ]) {
    assert.equal(isAllowedNpmPackPath(`lib/${name}`), true);
  }
  assert.equal(isAllowedNpmPackPath("lib/memorax-code-adapter-common/src/memorax-code-config-file.mjs"), true);
  assert.equal(
    isAllowedNpmPackPath("lib/memorax-code-adapter-common/src/credentials/trial-credential-store.mjs"),
    true,
  );
  assert.equal(isAllowedNpmPackPath("lib/memorax-code-backend/dist/server.js"), true);
  assert.equal(
    isAllowedNpmPackPath("lib/memorax-code-codex-adapter/skills/memorax-code/SKILL.md"),
    true,
  );
  assert.equal(isAllowedNpmPackPath("lib/memorax-code-opencode-adapter/src/plugin.mjs"), true);
  assert.equal(isAllowedNpmPackPath("lib/memorax-code-dsh-adapter/src/plugin.mjs"), true);
  assert.equal(
    isAllowedNpmPackPath("lib/memorax-code-opencode-adapter/skills/memorax-code/SKILL.md"),
    true,
  );
  assert.equal(isAllowedNpmPackPath("lib/temporary-build/output.js"), false);
  assert.equal(isAllowedNpmPackPath("lib/unknown-runtime.mjs"), false);
  assert.equal(isAllowedNpmPackPath("bin/unknown-command.mjs"), false);
  assert.equal(isAllowedNpmPackPath("docs/undeclared.md"), false);
});

test("CodeBuddy adapter ships the canonical MemoraX skill", () => {
  assert.equal(isAllowedNpmPackPath("lib/memorax-code-codebuddy-adapter/skills/memorax-code/SKILL.md"), true);
  assert.equal(isAllowedNpmPackPath("lib/memorax-code-codebuddy-adapter/skills/memorax-code/references/memorax-search.md"), true);
});

test("the lifecycle deadline helper is required in every npm package", () => {
  const path = "lib/memorax-code-adapter-common/src/lifecycle-deadline.mjs";
  assert.equal(isAllowedNpmPackFilePath(path), true);
  assert.ok(requiredNpmPackagePaths({ bin: { "memorax-code": "bin/memorax-code.mjs" } }).includes(path));
});

test("Trae adapter ships the canonical MemoraX skill and Hook runtime", () => {
  assert.equal(isAllowedNpmPackPath("lib/memorax-code-trae-adapter/skills/memorax-code/SKILL.md"), true);
  assert.equal(isAllowedNpmPackPath("lib/memorax-code-trae-adapter/hooks/runtime-hook.mjs"), true);
});

test("Qoder adapter ships the canonical MemoraX skill and Hook runtime", () => {
  assert.equal(isAllowedNpmPackPath("lib/memorax-code-qoder-adapter/skills/memorax-code/SKILL.md"), true);
  assert.equal(isAllowedNpmPackPath("lib/memorax-code-qoder-adapter/hooks/runtime-hook.mjs"), true);
});

test("Pi ships the extension, doctor and shared Skill with a single discovery entry", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.pi, { extensions: ["./lib/memorax-code-pi-adapter/src/package-entry.mjs"] });
  assert.equal(manifest.keywords.includes("pi-package"), false, "Pi must load the global directory without advertising npm installation");
  const wrapper = "bin/memorax-code-pi";
  assert.equal(manifest.bin["memorax-code-pi"], wrapper);
  const required = requiredNpmPackagePaths(manifest);
  for (const file of [wrapper, ...["config.mjs", "cli.mjs", "extension.mjs", "package-entry.mjs"].map((name) =>
    `lib/memorax-code-pi-adapter/src/${name}`), "lib/memorax-code-pi-adapter/skills/memorax-code/SKILL.md"]) {
    assert.ok(required.includes(file), file);
  }
});

test("Cursor and Antigravity native Repo Memory agents must be included in the npm package", () => {
  for (const path of [
    "lib/memorax-code-cursor-adapter/agents/memorax-repo-memory.md",
    "lib/memorax-code-cursor-adapter/src/native-repo-memory.mjs",
    "lib/memorax-code-antigravity-adapter/plugin.json",
    "lib/memorax-code-antigravity-adapter/assets/logo.png",
    "lib/memorax-code-antigravity-adapter/hooks/runtime-hook.mjs",
    "lib/memorax-code-antigravity-adapter/hooks/repo-memory-job.mjs",
    "lib/memorax-code-antigravity-adapter/src/native-repo-memory.mjs",
    "lib/memorax-code-antigravity-adapter/agents/memorax-repo-memory.md",
  ]) {
    assert.equal(isAllowedNpmPackFilePath(path), true);
    assert.ok(requiredNpmPackagePaths({ bin: { "memorax-code": "bin/memorax-code.mjs" } }).includes(path));
  }
});

test("runtime package accepts the User Profile launcher and rejects Python artifacts", () => {
  for (const adapter of ["codex", "claude", "dsh", "opencode", "codebuddy", "trae", "cursor", "qoder", "antigravity", "pi"]) {
    const scripts = `lib/memorax-code-${adapter}-adapter/skills/memorax-code/scripts`;
    assert.equal(isAllowedNpmPackFilePath(`${scripts}/user-profile-memory.mjs`), true);
    for (const suffix of ["py", "pyc", "pyo"]) {
      assert.equal(isAllowedNpmPackFilePath(`${scripts}/user_profile_memory.${suffix}`), false);
    }
  }
  assert.equal(isAllowedNpmPackFilePath("lib/memorax-code-backend/dist/user-profile.js"), true);
  assert.equal(isAllowedNpmPackFilePath("lib/memorax-code-backend/dist/personal-memory/cli.js"), true);
  assert.equal(isAllowedNpmPackFilePath(
    "lib/memorax-code-claude-marketplace/plugins/memorax-code-claude-adapter/skills/memorax-code/scripts/user_profile_memory.py",
  ), false);
});

test("credential runtime allowlist accepts only reviewed main and marketplace files", () => {
  assert.equal(isReviewedCredentialRuntimePath("lib/setup-api-key-input.mjs"), true);
  assert.equal(isAllowedNpmPackFilePath("lib/setup-api-key-input.mjs"), true);
  const names = [
    "linux-secret-service.mjs",
    "macos-keychain.mjs",
    "secure-command.mjs",
    "trial-credential-record.d.mts",
    "trial-credential-record.mjs",
    "trial-credential-store.d.mts",
    "trial-credential-store.mjs",
    "windows-dpapi.mjs",
  ];
  const prefixes = [
    "lib/memorax-code-adapter-common/src/credentials/",
    "lib/memorax-code-claude-marketplace/plugins/memorax-code-claude-adapter/memorax-code-adapter-common/src/credentials/",
  ];
  for (const prefix of prefixes) {
    assert.equal(isAllowedNpmPackPath(prefix.slice(0, -1)), true);
    for (const name of names) {
      assert.equal(isReviewedCredentialRuntimePath(`${prefix}${name}`), true);
      assert.equal(isAllowedNpmPackFilePath(`${prefix}${name}`), true);
    }
  }
  for (const path of [
    "lib/setup-api-key-input.mjs.bak",
    "lib/memorax-code-adapter-common/src/credentials/evil-secret.mjs",
    "lib/memorax-code-claude-marketplace/plugins/memorax-code-claude-adapter/memorax-code-adapter-common/src/credentials/evil-secret.mjs",
    "lib/memorax-code-adapter-common/src/credentials/macos-keychain.mjs.bak",
    "lib/memorax-code-adapter-common/src/credentials/nested/windows-dpapi.mjs",
    "lib/memorax-code-codex-adapter/src/credentials/trial-credential-store.mjs",
  ]) {
    assert.equal(isReviewedCredentialRuntimePath(path), false);
    assert.equal(isAllowedNpmPackFilePath(path), false);
  }
  assert.equal(
    isAllowedNpmPackFilePath("lib/memorax-code-adapter-common/src/runtime-record.mjs"),
    true,
  );
  assert.equal(isAllowedNpmPackFilePath("lib/memorax-code-adapter-common/src/credential-leak.mjs"), false);
  assert.equal(isAllowedNpmPackFilePath("lib/unknown-runtime.mjs"), false);
});

test("P0-02 missing attribution entrypoints, mirrors and secure drivers fail staging and extraction checks", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "npm-attribution-layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = { bin: { "memorax-code": "bin/memorax-code.mjs" } };
  const required = requiredNpmPackagePaths(manifest);
  for (const file of required) {
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file === "package.json" ? JSON.stringify(manifest) : "");
  }
  await assertRequiredNpmPackageFiles(root);
  for (const prefix of ["lib/", "lib/memorax-code-claude-marketplace/plugins/memorax-code-claude-adapter/"]) {
    for (const name of [
      "attribution/consent", "attribution/client", "attribution/event-queue", "attribution/install-identity",
      "attribution/session-binding", "attribution/state", "attribution/constants", "credentials/attribution-credential-store",
      "credentials/macos-keychain", "credentials/linux-secret-service", "credentials/windows-dpapi", "credentials/secure-command",
    ]) assert.ok(required.includes(prefix + "memorax-code-adapter-common/src/" + name + ".mjs"));
  }
  for (const name of ["attribution/cli", "attribution/delivery", "attribution/event-queue", "attribution/event-recorder",
    "attribution/revocations", "provider/attribution/client", "config/attribution-env", "transport/http/attribution"]) {
    assert.ok(required.includes("lib/memorax-code-backend/dist/" + name + ".js"));
  }
  for (const file of required.filter((name) => /attribution|adapter-common\/src\//.test(name))) {
    const path = join(root, file);
    await rename(path, path + ".absent");
    await assert.rejects(assertRequiredNpmPackageFiles(root), (error) => error.message.endsWith(file));
    await rename(path + ".absent", path);
  }
});

test("NEW-09 runtime closure includes ordinary status dependencies even when the pack report omits them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "npm-complete-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = { bin: { "memorax-code": "bin/memorax-code.mjs" } };
  for (const file of requiredNpmPackagePaths(manifest)) {
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file === "package.json" ? JSON.stringify(manifest) : "");
  }
  const deps = [
    "lib/node-version.mjs", "lib/memorax-code-adapter-common/src/clients/pi-turn-id.mjs",
    ...["app/state", "config/backend-env", "lifecycle/cli-args", "transport/http/json", "transport/http/request"]
      .map((name) => "lib/memorax-code-backend/dist/" + name + ".js"),
  ];
  for (const file of deps) {
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "");
  }
  await assertRequiredNpmPackageFiles(root);
  for (const file of deps) {
    const path = join(root, file);
    await rename(path, path + ".absent");
    await assert.rejects(assertRequiredNpmPackageFiles(root), (error) => error.message.endsWith(file));
    await rename(path + ".absent", path);
  }
  for (const code of ['export { check } from "./later.js";', 'await import("./later.js");']) {
    await writeFile(join(root, "lib/memorax-code-backend/dist/app/state.js"), code);
    await assert.rejects(assertRequiredNpmPackageFiles(root), /app\/later\.js/);
  }
});

test("marketplace test preloads and review tools cannot enter a shipped runtime", () => {
  for (const name of ["sync-workbuddy-marketplace", "test-workbuddy-attribution", "test-workbuddy-candidate", "workbuddy-test-runtime"]) {
    assert.equal(isAllowedNpmPackFilePath("lib/memorax-code-adapter-common/src/" + name + ".mjs"), false);
  }
});

test("NEW-09 same-size byte changes and missing npm integrity are rejected", () => {
  const original = Buffer.from("abc");
  const report = { integrity: "sha512-3a81oZNherrMQXNJriBBMRLm+k6JqX6iCp7u5ktV05ohkpkqJ0/BqDa6PCOj/uu9RU1EI2Q86A4qmslPpUyknw==" };
  assertNpmArchiveIntegrity(original, report);
  assert.throws(() => assertNpmArchiveIntegrity(Buffer.from("abd"), report), /integrity/);
  assert.throws(() => assertNpmArchiveIntegrity(original, {}), /integrity/);
});

test("NEW-09 package validation compares physical files with the JSON manifest in both directions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "npm-content-mismatch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "tarballs"));
  await mkdir(join(root, "package"));
  await writeFile(join(root, "package/LICENSE"), "synthetic");
  const filename = "test.tgz";
  assert.equal(spawnSync("tar", ["-czf", join(root, "tarballs", filename), "-C", root, "package"]).status, 0);
  const report = join(root, "pack.json");
  for (const [files, missing] of [[[], "LICENSE"], [[{ path: "LICENSE" }, { path: "README.md" }], "README.md"]]) {
    await writeFile(report, JSON.stringify([{ filename, files }]));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../scripts/validate-npm-pack-json.mjs", import.meta.url)), report], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes("manifest mismatch") && result.stderr.includes(missing));
  }
});
