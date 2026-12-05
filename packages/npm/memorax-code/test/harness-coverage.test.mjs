import assert from "node:assert/strict";
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { npmMainSourceTrees } from "../../../../scripts/npm-source-files.mjs";

const repoRoot = new URL("../../../../", import.meta.url);
const makefile = await readFile(new URL("Makefile", repoRoot), "utf8");
const recipes = new Map([...makefile.matchAll(/^([\w-]+):[^\n]*\n((?:\t[^\n]*(?:\n|$)|\r?\n)*)/gm)]
  .map(([, target, recipe]) => [target, recipe.split(/\r?\n/).map((line) => line.trim())]));
const packageEntries = await readdir(new URL("packages/ts/", repoRoot), { withFileTypes: true });
const adapters = packageEntries
  .filter((entry) => entry.isDirectory() && /^memorax-code-.+-adapter$/.test(entry.name))
  .map(({ name }) => ({ name, id: name.slice("memorax-code-".length, -"-adapter".length) }))
  .sort((left, right) => left.id.localeCompare(right.id));

test("harness adapter packages and Backend client directories match", async () => {
  for (const { id } of adapters) {
    assert.match(id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, "harness IDs must use lowercase kebab-case for runtime scan coverage");
  }
  const entries = await readdir(new URL("packages/ts/memorax-code-backend/src/clients/", repoRoot), { withFileTypes: true });
  assert.deepEqual(
    adapters.map(({ id }) => id).sort(),
    entries.filter((entry) => entry.isDirectory()).map(({ name }) => name).sort(),
  );
});

for (const { name, id } of adapters) {
  test(`${id} runtime trees and canonical skill have npm source mappings`, async () => {
    const sourceRoot = `packages/ts/${name}`;
    const entries = await readdir(new URL(`${sourceRoot}/`, repoRoot), { withFileTypes: true });
    const runtimeDirectories = entries.filter((entry) => entry.isDirectory()
      && ["src", "hooks", "runtime-hooks", "scripts"].includes(entry.name));
    assert.ok(runtimeDirectories.some((entry) => entry.name === "src"), `${id}: missing adapter src`);
    for (const directory of runtimeDirectories) {
      assert.deepEqual(
        npmMainSourceTrees.filter(({ destination }) => destination === `lib/${name}/${directory.name}`)
          .map(({ source }) => source),
        [`${sourceRoot}/${directory.name}`],
        `${id}: declare ${directory.name} in npmMainSourceTrees`,
      );
    }
    const skillPath = `lib/${name}/skills/memorax-code/SKILL.md`;
    assert.deepEqual(
      npmMainSourceTrees.filter(({ destination }) => destination.startsWith(`lib/${name}/`)
        && skillPath.startsWith(`${destination}/`))
        .map(({ source, destination }) => `${source}${skillPath.slice(destination.length)}`),
      ["packages/ts/memorax-code-codex-adapter/skills/memorax-code/SKILL.md"],
      `${id}: stage the canonical shared skill exactly once`,
    );
  });
}

test("make test reaches every discovered adapter test suite", async () => {
  assert.ok(makefile.match(/^test:([^\n]*)/m)?.[1].split(/\s+/).includes("test-ts"), "make test must depend on test-ts");
  for (const { name, id } of adapters) {
    const target = `test-${id}-adapter`;
    assert.ok(recipes.get("test-ts")?.includes(`$(MAKE) ${target}`), `${id}: test-ts must invoke ${target}`);
    assert.ok(
      recipes.get(target)?.includes(`$(NPM) test --prefix packages/ts/${name}`),
      `${id}: ${target} must run the adapter package tests`,
    );
    const manifest = JSON.parse(await readFile(new URL(`packages/ts/${name}/package.json`, repoRoot), "utf8"));
    assert.ok(manifest.scripts?.test, `${id}: missing package test script`);
  }
});

test("make test reaches independent common and shared Skill contracts", async () => {
  for (const [target, directory] of [
    ["test-adapter-common", "packages/ts/memorax-code-adapter-common/test"],
    ["test-shared-skill", "test/shared-skill"],
  ]) {
    const entries = await readdir(new URL(`${directory}/`, repoRoot), { recursive: true, withFileTypes: true });
    assert.ok(entries.some((entry) => entry.isFile() && entry.name.endsWith(".test.mjs")), `${target}: suite must contain tests`);
    assert.ok(recipes.get("test-ts")?.includes(`$(MAKE) ${target}`), `test-ts must invoke ${target}`);
    assert.ok(
      recipes.get(target)?.includes(`node --test "${directory}/**/*.test.mjs"`),
      `${target}: discover every shared contract recursively`,
    );
  }
});

// Keep quoted tokens whole so documentation examples and comments are not module edges.
function moduleSpecifiers(source) {
  const tokens = source.match(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|[^\s]/g) ?? [];
  const code = tokens.filter((token) => !token.startsWith("//") && !token.startsWith("/*"));
  const imports = [];
  for (let i = 0; i < code.length; i++) {
    let literal;
    if (code[i] === "from" || (code[i] === "import" && code[i + 1] !== "(")) {
      literal = code[i + 1];
    } else if ((code[i] === "import" || code[i] === "require") && code[i + 1] === "(") {
      literal = code[i + 2];
    } else if (
      code[i] === "new" && code[i + 1] === "URL" && code[i + 2] === "("
      && (
        code.slice(i + 4, i + 11).join("") === ",import.meta.url)"
        || code.slice(i + 4, i + 12).join("") === ",import.meta.url,)"
      )
    ) {
      literal = code[i + 3];
    }
    if (literal && /^(?:["']|`(?![\s\S]*\$\{))/.test(literal)) imports.push(literal.slice(1, -1));
  }
  return imports;
}

function forbiddenAdapterImports(adapterName, importerRelPath, source) {
  const importerPosix = posix.join(adapterName, importerRelPath);
  return moduleSpecifiers(source).filter((specifier) => {
    const [path] = specifier.split(/[?#]/);
    const target = path.startsWith(".") ? posix.normalize(posix.join(posix.dirname(importerPosix), path)) : path;
    if (target.startsWith(`${adapterName}/`)) return false;
    if (/(?:^|\/)memorax-code-codex-adapter\/skills\/memorax-code(?:\/|$)/.test(target)) return false;
    if (/(?:^|\/)memorax-code-backend(?:\/|$)/.test(target) || /^@memorax-code\/backend(?:\/|$)/.test(target)) {
      return true;
    }
    if (
      /(?:^|\/)memorax-code-[\w-]+-adapter(?:\/|$)/.test(target)
      || /^@memorax-code\/(?:[\w-]+-adapter|dsh-memorax-code)(?:\/|$)/.test(target)
    ) {
      return true;
    }
    return false;
  });
}

function unreachedNestedTests(testScript, testFiles) {
  const nested = testFiles.filter((file) => file.endsWith(".test.mjs") && file.includes("/"));
  if (nested.length === 0) return [];
  const script = String(testScript ?? "");
  if (/(?:^|[\s"'])test\/\*\*\/\*\.test\.mjs(?:$|[\s"'])/.test(script)) return [];
  return nested.filter((file) => !script.includes(`test/${file}`));
}

test("adapter production runtime modules stay independent from Backend and other adapters", async () => {
  const violations = [];
  for (const { name } of adapters) {
    for (const subdir of ["src", "hooks", "runtime-hooks", "scripts"]) {
      const dirPath = fileURLToPath(new URL(`packages/ts/${name}/${subdir}/`, repoRoot));
      let entries;
      try {
        entries = await readdir(dirPath, { recursive: true, withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".mjs")) continue;
        const parentRel = entry.parentPath ? relative(dirPath, entry.parentPath).split(sep).join("/") : "";
        const rel = posix.join(subdir, parentRel, entry.name);
        const source = await readFile(join(entry.parentPath ?? dirPath, entry.name), "utf8");
        for (const bad of forbiddenAdapterImports(name, rel, source)) {
          violations.push(`${name}/${rel} -> ${bad}`);
        }
      }
    }
  }
  assert.deepEqual(violations, []);

  // Verify the boundary catches relative, package, re-export, dynamic, and URL imports
  // while permitting comments, string examples, self imports, and the canonical Skill path.
  const sample = [
    'import "../../../memorax-code-backend/dist/server.js";',
    'export { x } from "@memorax-code/backend";',
    'void import("../../memorax-code-cursor-adapter/src/config.mjs");',
    'const dsh = require("@memorax-code/dsh-memorax-code");',
    'const u = new URL("../../memorax-code-codex-adapter/src/cli.mjs", import.meta.url);',
    'const trailing = new URL(\n  "../../memorax-code-backend/dist/server.js",\n  import.meta.url,\n);',
    'const skill = new URL("../../memorax-code-codex-adapter/skills/memorax-code", import.meta.url);',
    'import "./helper.mjs";',
    '// import "@memorax-code/backend";',
    'const doc = \'import "@memorax-code/backend"\';',
  ].join("\n");
  assert.deepEqual(forbiddenAdapterImports("memorax-code-trae-adapter", "src/config.mjs", sample), [
    "../../../memorax-code-backend/dist/server.js",
    "@memorax-code/backend",
    "../../memorax-code-cursor-adapter/src/config.mjs",
    "@memorax-code/dsh-memorax-code",
    "../../memorax-code-codex-adapter/src/cli.mjs",
    "../../memorax-code-backend/dist/server.js",
  ]);
});

test("only codex-adapter checks in canonical Skill files; non-codex adapters hold no independent copies", async () => {
  const canonicalTarget = "../../memorax-code-codex-adapter/skills/memorax-code";
  for (const { name, id } of adapters) {
    if (id === "codex") continue;
    const skillsPath = fileURLToPath(new URL(`packages/ts/${name}/skills/`, repoRoot));
    let entries;
    try {
      entries = await readdir(skillsPath);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      const entryPath = join(skillsPath, entry);
      const stat = await lstat(entryPath);
      if (stat.isSymbolicLink()) {
        const linkTarget = (await readlink(entryPath)).replaceAll("\\", "/");
        assert.equal(
          linkTarget,
          canonicalTarget,
          `${name}: skills/${entry} symlink must point to the canonical codex-adapter Skill`,
        );
      } else if (process.platform === "win32" && stat.isFile()) {
        const pointerText = (await readFile(entryPath, "utf8")).trim().replaceAll("\\", "/");
        assert.equal(
          pointerText,
          canonicalTarget,
          `${name}: skills/${entry} must not be a checked-in independent Skill copy`,
        );
      } else {
        assert.fail(`${name}: skills/${entry} must not be a checked-in independent Skill copy`);
      }
    }
  }
});

test("nested adapter tests cannot be silently skipped by flat package test globs", async () => {
  for (const { name, id } of adapters) {
    const manifest = JSON.parse(await readFile(new URL(`packages/ts/${name}/package.json`, repoRoot), "utf8"));
    const testDirPath = fileURLToPath(new URL(`packages/ts/${name}/test/`, repoRoot));
    const entries = await readdir(testDirPath, { recursive: true, withFileTypes: true });
    const testFiles = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs"))
      .map((entry) => {
        const parentRel = entry.parentPath ? relative(testDirPath, entry.parentPath).split(sep).join("/") : "";
        return posix.join(parentRel, entry.name);
      })
      .sort();
    assert.deepEqual(
      unreachedNestedTests(manifest.scripts?.test, testFiles),
      [],
      `${id}: nested test files require recursive discovery in package.json scripts.test`,
    );
  }
  assert.deepEqual(
    unreachedNestedTests("node --test test/*.test.mjs", ["top.test.mjs", "sub/nested.test.mjs"]),
    ["sub/nested.test.mjs"],
  );
  assert.deepEqual(
    unreachedNestedTests('node --test "test/unit/**/*.test.mjs"', ["top.test.mjs", "integration/stop.test.mjs"]),
    ["integration/stop.test.mjs"],
  );
  assert.deepEqual(
    unreachedNestedTests("node --test test/top.test.mjs test/integration/stop.test.mjs", ["top.test.mjs", "integration/stop.test.mjs"]),
    [],
  );
  assert.deepEqual(
    unreachedNestedTests('node --test "test/**/*.test.mjs"', ["top.test.mjs", "sub/nested.test.mjs"]),
    [],
  );
});
