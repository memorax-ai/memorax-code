#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertLocalTraceOnly } from "./check-local-trace-only.mjs";
import {
  assertNpmArchiveIntegrity,
  assertRequiredNpmPackageFiles,
  isAllowedNpmPackFilePath,
  isAllowedNpmPackPath,
} from "./npm-package-layout.mjs";
import { loadDeclaredNpmSourceFiles, loadUndeclaredNpmPackPaths } from "./npm-source-files.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [reportPath] = process.argv.slice(2);
if (!reportPath) {
  throw new Error("usage: node scripts/validate-npm-pack-json.mjs PACK_JSON");
}

const raw = (await readFile(reportPath, "utf8")).replace(/^\uFEFF/, "");
const reports = JSON.parse(raw);
const report = Array.isArray(reports) ? reports[0] : undefined;
if (!report || !Array.isArray(report.files)) {
  throw new Error("npm pack JSON did not contain file entries");
}
const tarballFilename = String(report.filename ?? "");
if (
  !tarballFilename
  || basename(tarballFilename) !== tarballFilename
  || !tarballFilename.endsWith(".tgz")
) {
  throw new Error(`npm pack JSON did not contain a safe tarball filename: ${tarballFilename || "<empty>"}`);
}

const forbidden = /(^|\/)(?:target|test|tests|__pycache__|\.git|\.env(?:\.|$)|coverage)(?:\/|$)|\.(?:py[co]?|pem|key)$/i;
const undeclaredWorkspacePaths = loadUndeclaredNpmPackPaths(repoRoot);

const reported = new Map();
for (const entry of report.files) {
  const path = String(entry?.path ?? "").replaceAll("\\", "/");
  if (!path || path.startsWith("/") || /^[A-Za-z]:\//.test(path) || path.includes("../")) {
    throw new Error(`invalid npm pack path: ${path || "<empty>"}`);
  }
  if (reported.has(path)) throw new Error("Duplicate npm manifest path: " + path);
  reported.set(path, entry);
  if (!isAllowedNpmPackPath(path)) {
    throw new Error(`undeclared npm pack entry: ${path}`);
  }
  if (undeclaredWorkspacePaths.has(path)) {
    throw new Error(
      `npm pack contains untracked workspace source ${undeclaredWorkspacePaths.get(path)} as ${path}`,
    );
  }
  if (forbidden.test(path) || !isAllowedNpmPackFilePath(path)) {
    throw new Error(`forbidden npm pack entry: ${path}`);
  }
}

const tarballPath = join(dirname(resolve(reportPath)), "tarballs", tarballFilename);
if (!(await stat(tarballPath).catch(() => undefined))?.isFile()) {
  throw new Error(`npm pack tarball is missing: ${tarballPath}`);
}
const extracted = await mkdtemp(join(tmpdir(), "memorax-code-npm-pack-validation-"));
try {
  const unpacked = spawnSync(
    "tar",
    ["-xzf", tarballPath, "-C", extracted],
    {
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
    },
  );
  if (unpacked.status !== 0 || unpacked.error) {
    throw new Error(
      unpacked.stderr?.trim()
      || unpacked.error?.message
      || `tar exited with status ${unpacked.status ?? "unknown"}`,
    );
  }
  // Walk the extracted tree independently. Never trust the list in pack.json
  // to say what was actually shipped, even for hidden files.
  const actual = new Map();
  async function inspect(directory, prefix = "") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const name = prefix + entry.name;
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error("npm pack tarball contains a symbolic link");
      if (entry.isDirectory()) await inspect(path, name + "/");
      else if (entry.isFile() && name.startsWith("package/")) actual.set(name.slice(8), path);
      else throw new Error("Unexpected npm archive entry: " + name);
    }
  }
  await inspect(extracted);
  for (const name of new Set([...reported.keys(), ...actual.keys()])) {
    const expected = reported.get(name);
    if (!expected || !actual.has(name) || (expected.size !== undefined && (await readFile(actual.get(name))).length !== expected.size)) {
      throw new Error("npm archive manifest mismatch: " + name);
    }
  }
  await assertRequiredNpmPackageFiles(join(extracted, "package"), loadDeclaredNpmSourceFiles(repoRoot));
  // Check the original npm digest after path diagnostics, including changes
  // that kept the file names and lengths identical.
  assertNpmArchiveIntegrity(await readFile(tarballPath), report);
  const sourceLicense = await readFile(join(repoRoot, "LICENSE"), "utf8");
  const packedLicense = await readFile(join(extracted, "package", "LICENSE"), "utf8");
  if (packedLicense !== sourceLicense) {
    throw new Error("npm pack LICENSE does not match the repository license");
  }
  const packedManifest = JSON.parse(
    await readFile(join(extracted, "package", "package.json"), "utf8"),
  );
  if (packedManifest.engines?.node !== ">=20") {
    throw new Error("npm pack must require Node.js 20 or newer");
  }
  const canonicalSkill = await readFile(join(repoRoot, "packages/ts/memorax-code-codex-adapter/skills/memorax-code/SKILL.md"));
  for (const client of ["dsh", "trae", "cursor", "qoder", "antigravity", "pi"]) {
    const packedSkill = await readFile(join(extracted, "package", `lib/memorax-code-${client}-adapter/skills/memorax-code/SKILL.md`));
    if (!packedSkill.equals(canonicalSkill)) {
      throw new Error(`npm pack ${client} skill must remain byte-identical to the canonical skill`);
    }
  }
  await assertLocalTraceOnly({
    repoRoot,
    artifactRoots: [extracted],
    includeSource: false,
  });
} finally {
  await rm(extracted, { recursive: true, force: true });
}

console.log(`npm pack entries passed allowlist validation (${report.files.length} files)`);
