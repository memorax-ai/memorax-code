import { commandPathAccessible, readPackageMetadata, stringValue } from "../package-command.mjs";

export function resolveHookClaudeCommand({ env = process.env, pluginRoot } = {}) {
  const explicit = stringValue(env.MEMORAX_CODE_CLAUDE_COMMAND);
  if (explicit) return explicit;

  const metadata = readPackageMetadata(stringValue(pluginRoot) ?? stringValue(env.CLAUDE_PLUGIN_ROOT));
  const command = stringValue(metadata?.claudeCommand);
  if (command && commandPathAccessible(command)) return command;

  return "claude";
}
