import { commandPathAccessible, readPackageMetadata, stringValue } from "../package-command.mjs";

export function resolveHookCodexCommand({ env = process.env, pluginRoot } = {}) {
  const explicit = stringValue(env.MEMORAX_CODE_CODEX_COMMAND);
  if (explicit) return explicit;

  const configured = stringValue(env.CODEX_CLI_PATH);
  if (configured) return configured;

  const metadata = readPackageMetadata(stringValue(pluginRoot) ?? stringValue(env.PLUGIN_ROOT));
  const command = stringValue(metadata?.codexCommand);
  if (command && commandPathAccessible(command)) return command;

  return "codex";
}
