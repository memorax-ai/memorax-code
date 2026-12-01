import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, win32 } from "node:path";

export function nonBlankPath(value) {
  return typeof value === "string" && value.trim() && !value.includes("\0") ? value : undefined;
}

export function defaultAntigravityHome(env = process.env, home = homedir()) {
  return resolve(nonBlankPath(env.ANTIGRAVITY_CONFIG_DIR) ?? join(nonBlankPath(env.GEMINI_CLI_HOME) ?? home, ".gemini", "config"));
}

export function defaultMemoraxCodeHome(env = process.env, home = homedir()) {
  return resolve(nonBlankPath(env.MEMORAX_CODE_HOME) ?? join(home, ".memorax-code"));
}

export function antigravityPluginPath(home = defaultAntigravityHome()) { return join(home, "plugins", "memorax-code"); }
export function antigravityPluginManifestPath(home = defaultAntigravityHome()) { return join(antigravityPluginPath(home), "plugin.json"); }
export function antigravityPluginLogoPath(home = defaultAntigravityHome()) { return join(antigravityPluginPath(home), "assets", "logo.png"); }
export function antigravityConfigPath(home = defaultAntigravityHome()) { return join(home, "config.json"); }
export function antigravityHooksPath(home = defaultAntigravityHome()) { return join(antigravityPluginPath(home), "hooks.json"); }
export function antigravitySkillPath(home = defaultAntigravityHome()) { return join(antigravityPluginPath(home), "skills", "memorax-code"); }
export function antigravityRepoMemoryAgentPath(home = defaultAntigravityHome()) { return join(antigravityPluginPath(home), "agents", "memorax-repo-memory.md"); }
export function antigravityLegacyHooksPath(home = defaultAntigravityHome()) { return join(home, "hooks.json"); }
export function antigravityLegacySkillPath(home = defaultAntigravityHome()) { return join(home, "skills", "memorax-code"); }
export function antigravityLegacyRepoMemoryAgentPath(home = defaultAntigravityHome()) { return join(home, "agents", "memorax-repo-memory.md"); }
export function antigravityAdapterRoot(home = defaultMemoraxCodeHome()) { return join(home, "adapters", "antigravity"); }
export function antigravityAdapterStatePath(home = defaultMemoraxCodeHome()) { return join(antigravityAdapterRoot(home), "state.json"); }
export function antigravityRuntimeRoot(home = defaultMemoraxCodeHome()) { return join(antigravityAdapterRoot(home), "runtime", "generations"); }

export function antigravityInstallationDetected({ env = process.env, home = homedir(), platform = process.platform, pathExists = existsSync } = {}) {
  if (nonBlankPath(env.ANTIGRAVITY_CONFIG_DIR) || nonBlankPath(env.GEMINI_CLI_HOME) || pathExists(defaultAntigravityHome(env, home))) return true;
  if (["antigravity", "antigravity-cli", "antigravity-ide"].some(name => pathExists(join(home, ".gemini", name)))) return true;
  return antigravityApplicationCandidates({ env, home, platform }).some(pathExists);
}

function antigravityApplicationCandidates({ env, home, platform }) {
  if (platform === "darwin") {
    return ["/Applications/Antigravity.app", join(home, "Applications", "Antigravity.app"),
      join(home, ".local", "bin", "agy"), "/usr/local/bin/agy", "/opt/homebrew/bin/agy"];
  }
  if (platform === "win32") {
    return [
      env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "Programs", "Antigravity", "Antigravity.exe"),
      env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "Programs", "antigravity", "Antigravity.exe"),
      env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "agy", "bin", "agy.exe"),
      env.ProgramFiles && win32.join(env.ProgramFiles, "Antigravity", "Antigravity.exe"),
      win32.join(home, ".local", "bin", "agy.exe"),
    ].filter(Boolean);
  }
  if (platform === "linux") {
    return ["/usr/bin/agy", "/usr/local/bin/agy", "/opt/Antigravity/antigravity", "/opt/antigravity/antigravity",
      join(home, ".local", "bin", "agy"), join(home, ".local", "share", "applications", "antigravity.desktop"),
      "/usr/share/applications/antigravity.desktop"];
  }
  return [];
}
