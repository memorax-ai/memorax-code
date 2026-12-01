import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const packagedCommon = new URL("../memorax-code-adapter-common/src/", import.meta.url);
const commonRoot = existsSync(packagedCommon) ? packagedCommon : new URL("../../memorax-code-adapter-common/src/", import.meta.url);
const { createRuntimeObservation } = await import(new URL("hooks/runtime-observation.mjs", commonRoot).href);

const observation = createRuntimeObservation({ client: "codebuddy", homeField: "codeBuddyHome", plugin: true });
export const { path: codeBuddyRuntimeObservationPath, read: readCodeBuddyRuntimeObservation } = observation;

export async function writeCodeBuddyRuntimeObservation({ memoraxCodeHome, codeBuddyHome, pluginRoot, client = "codebuddy" }) {
  const manifest = JSON.parse(await readFile(join(pluginRoot, ".codebuddy-plugin", "plugin.json"), "utf8"));
  const pluginVersion = typeof manifest?.version === "string" && manifest.version.trim();
  if (!pluginVersion) throw new Error("CodeBuddy plugin manifest has no version");
  return observation.write({ memoraxCodeHome, codeBuddyHome, pluginVersion, client });
}
