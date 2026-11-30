import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, posix, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("../src/", import.meta.url));
const commonSrc = "memorax-code-adapter-common/src";
const clientAware = new Set(["default-workspace.mjs", "windows-cli-invocation.mjs"]);
const descriptorConsumers = new Set(["hooks/ensure-backend-runner.mjs", "hooks/hook-diagnostics.mjs", "memorax-code-config-defaults.mjs"]);

// Keep quoted tokens whole so documentation examples and comments are not module edges.
function moduleSpecifiers(source) {
  const tokens = source.match(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|[^\s]/g) ?? [];
  const code = tokens.filter((token) => !token.startsWith("//") && !token.startsWith("/*"));
  const imports = [];
  for (let i = 0; i < code.length; i++) {
    let literal;
    if (code[i] === "from" || code[i] === "import" && code[i + 1] !== "(") {
      literal = code[i + 1];
    } else if ((code[i] === "import" || code[i] === "require") && code[i + 1] === "(") {
      literal = code[i + 2];
    } else if (code[i] === "new" && code[i + 1] === "URL" && code[i + 2] === "("
      && code.slice(i + 4, i + 11).join("") === ",import.meta.url)") {
      literal = code[i + 3];
    }
    if (literal && /^(?:["']|`(?![\s\S]*\$\{))/.test(literal)) imports.push(literal.slice(1, -1));
  }
  return imports;
}

function forbiddenImports(importer, source) {
  return moduleSpecifiers(source).filter((specifier) => {
    const [path] = specifier.split(/[?#]/);
    const target = path.startsWith(".") ? posix.join(commonSrc, posix.dirname(importer), path) : path;
    if (/(?:^|\/)memorax-code-(?:backend|[\w-]+-adapter)(?:\/|$)/.test(target)
      || /^@memorax-code\/(?:backend|[\w-]+-adapter|dsh-memorax-code)(?:\/|$)/.test(target)) return true;
    if (!target.startsWith(commonSrc + "/clients/") || importer.startsWith("clients/") || clientAware.has(importer)) return false;
    return !descriptorConsumers.has(importer) || target !== commonSrc + "/clients/client-descriptors.mjs";
  });
}

test("adapter-common modules depend on neutral primitives or their declared client boundary", () => {
  const failures = readdirSync(src, { recursive: true }).filter((file) => file.endsWith(".mjs")).sort().flatMap((file) => {
    const importer = file.split(sep).join("/");
    return forbiddenImports(importer, readFileSync(join(src, file), "utf8")).map((target) => `${importer} -> ${target}`);
  });
  assert.deepEqual(failures, []);
});

test("the boundary covers re-exports, lazy imports and exact descriptor exceptions", () => {
  const source = [
    'import "../clients/./codebuddy-command.mjs";',
    'export { helper } from "../../../memorax-code-cursor-adapter/src/config.mjs";',
    'void import("@memorax-code/backend");',
    'const module = new URL("../../../memorax-code-backend/dist/server.js", import.meta.url);',
    '// import "../clients/not-a-module.mjs";',
    'const help = \'import "../clients/not-a-module.mjs";\';',
  ].join("\n");
  assert.deepEqual(forbiddenImports("hooks/neutral.mjs", source), [
    "../clients/./codebuddy-command.mjs", "../../../memorax-code-cursor-adapter/src/config.mjs",
    "@memorax-code/backend", "../../../memorax-code-backend/dist/server.js",
  ]);
  const descriptor = 'import { CLIENT_DESCRIPTORS } from "../clients/client-descriptors.mjs";';
  for (const importer of ["hooks/ensure-backend-runner.mjs", "hooks/hook-diagnostics.mjs"]) {
    assert.deepEqual(forbiddenImports(importer, descriptor), []);
    assert.deepEqual(forbiddenImports(importer, 'import "../clients/other.mjs";'), ["../clients/other.mjs"]);
  }
  assert.deepEqual(forbiddenImports("hooks/other.mjs", descriptor), ["../clients/client-descriptors.mjs"]);
  assert.deepEqual(forbiddenImports("clients/registry.mjs", 'import "./other.mjs"; import "@memorax-code/dsh-memorax-code";'), ["@memorax-code/dsh-memorax-code"]);
  assert.deepEqual(forbiddenImports("default-workspace.mjs", 'import "./clients/other.mjs";'), []);
});
