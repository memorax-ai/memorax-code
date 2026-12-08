import assert from "node:assert/strict";
import { realpath, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { installedModule } from "./platform-storage.mjs";
import { readJson, requireCheck } from "./platform-support.mjs";

export const posixQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
export const powershellQuote = (value) => `'${value.replaceAll("'", "''")}'`;
export function shellInvocation(hook, env, platform = process.platform, shell = "native") {
  if (platform === "win32" && shell === "git-bash") {
    const file = join(env.ProgramFiles ?? "C:\\Program Files", "Git/bin/bash.exe");
    return { file, args: ["--noprofile", "--norc", "-c", hook.command] };
  }
  if (Array.isArray(hook.args)) {
    const argv = [hook.command, ...hook.args];
    return platform === "win32"
      ? { file: join(env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"), args: ["-NoProfile", "-NonInteractive", "-Command", `& ${argv.map(powershellQuote).join(" ")}; exit $LASTEXITCODE`] }
      : { file: "/bin/sh", args: ["-c", argv.map(posixQuote).join(" ")] };
  }
  let command = platform === "win32" ? hook.commandWindows ?? hook.command : hook.command;
  // Native plugin hosts expand these placeholders before handing the command to
  // their shell. This fake host performs only that documented substitution.
  for (const name of ["PLUGIN_ROOT", "CLAUDE_PLUGIN_ROOT", "CODEBUDDY_PLUGIN_ROOT"]) {
    if (platform === "win32" && env[name]) command = command.replaceAll(`\${${name}}`, env[name].replaceAll("\\", "/"));
  }
  return platform === "win32" ? { file: env.COMSPEC ?? env.ComSpec ?? join(env.SystemRoot, "System32/cmd.exe"), args: ["/d", "/s", "/c", `"${command}"`], windowsVerbatimArguments: true }
    : { file: "/bin/sh", args: ["-c", command] };
}
export async function invokeHook(context, hook, input, env = context.env, allowFailure = false, shell = "native") {
  const { file, args, ...options } = shellInvocation(hook, env, process.platform, shell);
  return context.run(file, args, { ...options, env, input: JSON.stringify(input), timeoutMs: 45000, allowFailure });
}
function commands(manifest, event) {
  return (manifest.hooks?.[event] ?? []).flatMap((item) => item.hooks ?? [item]);
}
export async function checkHooks(context) {
  const session = "44444444-4444-4444-8444-444444444444";
  const input = { hook_event_name: "SessionStart", hookEventName: "SessionStart", session_id: session, sessionId: session,
    conversation_id: session, conversationId: session, cwd: context.workspace, workspace_roots: [context.workspace],
    transcript_path: join(context.workspace, "synthetic.jsonl") };
  const common = { memoraxCodeHome: context.env.MEMORAX_CODE_HOME, nodePath: process.execPath, memoraxCodeCommand: context.entrypoint, npmExecPath: context.npm };
  const bare = [];
  const clientShell = (client) => process.platform === "win32" && ["claude", "codebuddy"].includes(client) ? "git-bash" : "native";
  if (process.platform === "win32") requireCheck(existsSync(join(context.env.ProgramFiles ?? "C:\\Program Files", "Git/bin/bash.exe")), "PLATFORM_GIT_BASH_MISSING");
  for (const client of ["codex", "claude"]) {
    const root = join(context.packageRoot, "lib", `memorax-code-${client}-adapter`);
    const manifest = await readJson(join(root, "hooks/hooks.json"));
    const hook = commands(manifest, "SessionStart").find((item) => item.command.endsWith(" capture-cwd"));
    requireCheck(hook, "HOOK_CAPTURE_COMMAND_MISSING");
    const env = { ...context.env, PLUGIN_ROOT: root, CLAUDE_PLUGIN_ROOT: root };
    bare.push({ client, hook, env, input });
    await context.check(`platform_deployment_hook_check_${client}`, async () => {
      const launcher = await installedModule(context, "memorax-code-adapter-common/src/hooks/client-hook-launcher.mjs");
      const selected = launcher.selectHookRuntime({ client: client === "claude" ? "claude-code" : client, component: "capture-cwd",
        memoraxCodeHome: context.env.MEMORAX_CODE_HOME, input, pluginRoot: root, shellVersion: launcher.readClientHookShellVersion(root),
        fallbackModuleUrl: pathToFileURL(join(root, "runtime-hooks/capture-cwd.mjs")) });
      assert.equal(selected?.generationSource, "durable", "DEPLOYED_HOOK_GENERATION_MISSING");
      await invokeHook(context, hook, input, env, false, clientShell(client));
      const registry = await readJson(join(context.env.MEMORAX_CODE_HOME, "adapters", client === "claude" ? "claude-code" : client, "session-registry.json"));
      requireCheck(typeof registry.sessions[session]?.workspace === "string", "HOOK_SESSION_WORKSPACE_MISSING");
      assert.equal(await realpath(registry.sessions[session].workspace), await realpath(context.workspace));
    });
  }
  const codebuddy = await installedModule(context, "memorax-code-codebuddy-adapter/src/config.mjs");
  for (const client of ["codebuddy", "workbuddy"]) {
    await context.check(`platform_deployment_hook_check_${client}`, async () => {
      const home = context.env[`${client.toUpperCase()}_HOME`];
      const enabled = await codebuddy.enableCodeBuddyAdapter({ ...common, client, codeBuddyHome: home, codeBuddyCommand: join(context.root, "absent-client") });
      assert.equal(enabled.ok, true);
      const root = enabled.installPath;
      const hook = commands(await readJson(join(root, "hooks/hooks.json")), "SessionStart")[0];
      const env = { ...context.env, CODEBUDDY_PLUGIN_ROOT: root };
      bare.push({ client, hook, env, input });
      await invokeHook(context, hook, input, env, false, clientShell(client));
      const record = await readJson(join(context.env.MEMORAX_CODE_HOME, "adapters", client, "runtime-observed.json"));
      assert.equal(record.client, client); assert.equal(record.codeBuddyHome, home);
    });
  }
  for (const [client, title, homeKey] of [["cursor", "Cursor", "CURSOR_HOME"], ["trae", "Trae", "TRAE_HOME"],
    ["qoder", "Qoder", "QODER_CONFIG_DIR"], ["antigravity", "Antigravity", "ANTIGRAVITY_CONFIG_DIR"]]) {
    await context.check(`platform_deployment_hook_check_${client}`, async () => {
      const config = await installedModule(context, `memorax-code-${client}-adapter/src/config.mjs`);
      const enabled = await config[`enable${title}Adapter`]({ ...common, [`${client}Home`]: context.env[homeKey] });
      assert.equal(enabled.ok, true); assert.equal(enabled.enabled, true);
      const state = await readJson(enabled.statePath);
      const manifest = await readJson(state.hooksPath);
      const hook = commands(client === "antigravity" ? { hooks: manifest["memorax-code"] } : manifest, client === "cursor" ? "sessionStart" : "SessionStart")[0];
      requireCheck(hook, "HOOK_COMMAND_MISSING");
      const recordPath = join(context.env.MEMORAX_CODE_HOME, "adapters", client, "runtime-observed.json");
      const eventInput = client === "cursor" ? { ...input, hook_event_name: "sessionStart" }
        : client === "antigravity" ? { conversationId: session, hookEventName: "SessionStart", cwd: context.workspace } : input;
      await rm(recordPath, { force: true });
      // Each generated absolute-node command is exercised in the real outer
      // shell with no inherited login environment or Node PATH entry.
      const env = process.platform === "win32" ? context.env : { ...context.env, PATH: "/usr/bin:/bin" };
      await invokeHook(context, hook, eventInput, env);
      const observation = await readJson(recordPath);
      assert.equal(observation.runtimeDigest, state.runtimeDigest);
      assert.equal(observation[`${client}Home`], context.env[homeKey]);
    });
  }
  if (process.platform !== "win32") {
    await context.check("minimal_path_bare_node", async () => {
      const env = { ...context.env, PATH: "/usr/bin:/bin" };
      const located = await context.run("/bin/sh", ["-c", "command -v node"], { env, allowFailure: true });
      // A host with a system Node cannot exercise the absent-node premise.
      // Fail explicitly instead of claiming this negative case was tested.
      requireCheck(located.code !== 0, "MINIMAL_PATH_CONTAINS_NODE");
      for (const item of bare) {
        const missing = await invokeHook(context, item.hook, item.input, { ...item.env, PATH: env.PATH }, true);
        requireCheck(missing.code === 127 && !missing.timedOut, "BARE_NODE_MISSING_NOT_OBSERVED");
        await invokeHook(context, item.hook, item.input, { ...item.env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` });
      }
    });
  }
}
