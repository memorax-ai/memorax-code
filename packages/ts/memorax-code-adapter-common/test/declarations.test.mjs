import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const src = fileURLToPath(new URL("../src", import.meta.url));
for (const file of globSync("**/*.d.mts", { cwd: src }).sort()) {
  test(`${file} declares every runtime export of its JavaScript module`, async () => {
    const declaration = readFileSync(join(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const runtime = await import(pathToFileURL(join(src, file.replace(/\.d\.mts$/, ".mjs"))));
    const declared = new Set(Array.from(
      declaration.matchAll(/^export\s+(?:declare\s+)?(?:function|class|const|let|var|enum)\s+([\w$]+)/gm),
      (match) => match[1],
    ));
    assert.deepEqual(Object.keys(runtime).filter((name) => !declared.has(name)), []);
  });
}
