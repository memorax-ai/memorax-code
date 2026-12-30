// Package discovery is read-only. Only the managed Pi integration
// owns native hooks, session identity, and the managed extension generation.
import { lstatSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { piAdapterPaths } from "./adapter-paths.mjs";

function occupied(path) {
  try { lstatSync(path); return true; }
  catch (error) { return error.code !== "ENOENT"; }
}

export default function registerPackage(pi) {
  const paths = piAdapterPaths();
  pi.on("resources_discover", () => {
    if (occupied(paths.skillPath)) return {};
    return { skillPaths: [fileURLToPath(new URL("../skills/memorax-code/SKILL.md", import.meta.url))] };
  });
  pi.registerCommand("memorax-work-status", {
    description: "Check MemoraX Work package discovery and show the native integration setup steps",
    handler: async (_args, ctx) => {
      const managed = occupied(paths.extensionPath);
      ctx.ui.notify(managed
        ? "Pi extension path present. Check the active integration with memorax-code-pi doctor --json."
        : "Package loaded. Use /skill:memorax-code. For manual use, check memorax-cli --lightweight status. "
          + "Use memorax-cli status for a regular account alone or by explicit choice. "
          + "For managed Pi, check memorax-code status first. Include every client you want to keep. "
          + "Omitted clients are disabled. For Cursor and Pi, run memorax-code start --clients cursor,pi and /reload.",
      "info");
    },
  });
}
