import { copyFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const commonSource = fileURLToPath(new URL("../../../../ts/memorax-code-adapter-common/src/", import.meta.url));

export async function stageAdapterCommon(destinationRoot) {
  const target = join(destinationRoot, "lib", "memorax-code-adapter-common", "src");
  await copyRuntimeModules(commonSource, target);
  return target;
}

async function copyRuntimeModules(source, target) {
  await mkdir(target, { recursive: true });
  const entries = await readdir(source, { withFileTypes: true });
  await Promise.all(entries.map((entry) => {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) return copyRuntimeModules(from, to);
    if (entry.isFile() && entry.name.endsWith(".mjs")) return copyFile(from, to);
  }));
}
