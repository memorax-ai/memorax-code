import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function stringValue(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function readPackageMetadata(pluginRoot) {
  if (!pluginRoot) return undefined;
  try {
    const value = JSON.parse(readFileSync(join(pluginRoot, ".memorax-code-package.json"), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function isCommandPath(command) {
  return command.includes("/") || command.includes("\\");
}

export function commandPathAccessible(command, mode = constants.X_OK) {
  if (!isCommandPath(command)) return true;
  if (mode === constants.F_OK) return existsSync(command);
  try {
    accessSync(command, mode);
    return true;
  } catch {
    return false;
  }
}
