import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

export function resolveWindowsCliInvocation(command, args, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return { command, args };
  const pathApi = path.win32;
  const fileExists = options.existsSync ?? existsSync;
  const env = options.env ?? process.env;
  let resolvedCommand = options.resolvedCommand;
  if (!resolvedCommand && !/[\\/]/.test(command)) {
    const located = options.whereOutput === undefined
      ? (options.spawnSync ?? spawnSync)("where.exe", [command], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
      : { status: 0, stdout: options.whereOutput };
    if (located.status === 0) {
      resolvedCommand = selectWindowsCommandCandidate(command, located.stdout);
    }
  }
  resolvedCommand ??= command;
  if (/\.(?:exe|com)$/i.test(resolvedCommand)) return { command: resolvedCommand, args };
  if (isBareCodeBuddyEntrypoint(resolvedCommand, pathApi) && fileExists(resolvedCommand)) {
    return { command: options.nodePath ?? process.execPath, args: [resolvedCommand, ...args] };
  }
  if (!/\.(?:cmd|bat)$/i.test(resolvedCommand)) {
    throw new Error(`refusing to execute unsupported Windows command shim: ${resolvedCommand}`);
  }

  const name = pathApi.basename(resolvedCommand).replace(/\.(?:cmd|bat)$/i, "").toLowerCase();
  const nativeCli = nativeCliEntrypointCandidates(name, resolvedCommand, env, pathApi)
    .filter(isNativeEntrypoint)
    .find((candidate) => fileExists(candidate));
  if (nativeCli) return { command: nativeCli, args };
  const cli = cliEntrypointCandidates(name, resolvedCommand, env, pathApi)
    .filter((candidate) => isNodeEntrypoint(candidate, name))
    .find((candidate) => fileExists(candidate));
  if (!cli) {
    const override = {
      claude: "MEMORAX_CODE_CLAUDE_CLI_JS",
      codex: "MEMORAX_CODE_CODEX_CLI_JS",
      dsh: "MEMORAX_CODE_DSH_CLI_JS",
      codebuddy: "MEMORAX_CODE_CODEBUDDY_COMMAND",
    }[name];
    throw new Error(
      `refusing to execute ${pathApi.basename(resolvedCommand)} through a command shell; `
      + (override ? `set ${override} to its Node entrypoint` : "use a supported native executable directly"),
    );
  }
  return { command: options.nodePath ?? process.execPath, args: [cli, ...args] };
}

function nativeCliEntrypointCandidates(name, command, env, pathApi) {
  if (name !== "claude") return [];
  const root = pathApi.dirname(command);
  return [
    env.MEMORAX_CODE_CLAUDE_CLI_EXE,
    env.CLAUDE_CLI_EXE,
    pathApi.join(root, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
    pathApi.join(root, "..", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
  ];
}

function cliEntrypointCandidates(name, command, env, pathApi) {
  const root = pathApi.dirname(command);
  if (name === "codex") {
    return [
      env.MEMORAX_CODE_CODEX_CLI_JS,
      env.CODEX_CLI_JS,
      pathApi.join(root, "node_modules", "@openai", "codex", "bin", "codex.js"),
      pathApi.join(root, "..", "@openai", "codex", "bin", "codex.js"),
    ];
  }
  if (name === "claude") {
    return [
      env.MEMORAX_CODE_CLAUDE_CLI_JS,
      env.CLAUDE_CLI_JS,
      pathApi.join(root, "node_modules", "@anthropic-ai", "claude-code", "cli.js"),
      pathApi.join(root, "..", "@anthropic-ai", "claude-code", "cli.js"),
    ];
  }
  if (name === "pi") {
    return [
      pathApi.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
      pathApi.join(root, "..", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
    ];
  }
  if (name === "dsh") {
    return [
      env.MEMORAX_CODE_DSH_CLI_JS,
      env.DSH_CLI_JS,
      pathApi.join(root, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
      pathApi.join(root, "..", "@deepseek-ai", "dsh", "lib", "bin.js"),
    ];
  }
  if (name === "codebuddy") {
    return [
      pathApi.join(root, "node_modules", "@tencent-ai", "codebuddy-code", "bin", "codebuddy"),
      pathApi.join(root, "..", "@tencent-ai", "codebuddy-code", "bin", "codebuddy"),
    ];
  }
  return [];
}

function isNativeEntrypoint(value) {
  return typeof value === "string" && /\.(?:exe|com)$/i.test(value);
}

function isNodeEntrypoint(value, name) {
  // The official CodeBuddy npm package ships an extensionless Node entrypoint.
  return typeof value === "string" && (/\.(?:cjs|js|mjs)$/i.test(value)
    || (name === "codebuddy" && isBareCodeBuddyEntrypoint(value, path.win32)));
}

export function selectWindowsCommandCandidate(command, output) {
  const candidates = String(output ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean);
  const selected = candidates.find((value) => /\.(?:cmd|bat)$/i.test(value))
    ?? candidates.find((value) => /\.(?:exe|com)$/i.test(value))
    ?? (path.win32.basename(command).toLowerCase() === "codebuddy"
      ? candidates.find((value) => isBareCodeBuddyEntrypoint(value, path.win32))
      : undefined);
  if (!selected) {
    throw new Error(`where.exe did not return a safe executable or command shim for ${command}`);
  }
  return selected;
}

function isBareCodeBuddyEntrypoint(value, pathApi) {
  return pathApi.basename(value).toLowerCase() === "codebuddy" && pathApi.extname(value) === "";
}

export function resolveNpmExecPath(options = {}) {
  if ((options.platform ?? process.platform) !== "win32") return undefined;
  return findWindowsNpmExecPath(options.env ?? process.env, options);
}

export function resolveWindowsNpmInvocation(args, env, options = {}) {
  if ((options.platform ?? process.platform) !== "win32") return { command: "npm", args };
  const npmCli = findWindowsNpmExecPath(env, options);
  if (!npmCli) {
    throw new Error(
      "npm CLI JavaScript entrypoint was not found; set MEMORAX_CODE_NPM_EXEC_PATH, "
      + "npm_execpath, or NPM_CLI_JS",
    );
  }
  return { command: options.nodePath ?? process.execPath, args: [npmCli, ...args] };
}

function findWindowsNpmExecPath(env, options) {
  const nodeDir = path.win32.dirname(options.nodePath ?? process.execPath);
  const fileExists = options.existsSync ?? existsSync;
  return [
    env.MEMORAX_CODE_NPM_EXEC_PATH,
    env.npm_execpath,
    env.NPM_CLI_JS,
    path.win32.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.win32.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ].find((candidate) => typeof candidate === "string"
    && path.win32.isAbsolute(candidate)
    && /\.(?:cjs|js|mjs)$/i.test(candidate)
    && fileExists(candidate));
}
