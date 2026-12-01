import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";

const { resolveNpmExecPath, resolveWindowsNpmInvocation } = await import(
  existsSync(new URL("./memorax-code-adapter-common/", import.meta.url))
    ? "./memorax-code-adapter-common/src/windows-cli-invocation.mjs"
    : "../../../ts/memorax-code-adapter-common/src/windows-cli-invocation.mjs"
);

export { resolveNpmExecPath };

export function resolveNpmInvocation(npmArgs, options = {}) {
  return resolveWindowsNpmInvocation(npmArgs, options.env ?? process.env, options);
}

export function npmCommandCwd(env = process.env) {
  for (const candidate of [env.HOME, homedir(), "/"]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return "/";
}

export async function runNpmCommand(npmArgs, options = {}) {
  const env = options.env ?? process.env;
  const invocation = resolveNpmInvocation(npmArgs, options);
  const cwd = options.cwd ?? npmCommandCwd(env);
  const child = (options.spawnProcess ?? spawn)(invocation.command, invocation.args, {
    cwd,
    env: { ...env, PWD: cwd },
    stdio: options.stdio ?? "inherit",
    windowsHide: options.windowsHide ?? false,
  });
  return await waitForChildProcess(child);
}

export async function waitForChildProcess(child) {
  return await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({
      exitCode: signal ? 1 : (code ?? 1),
      signal,
    }));
  });
}
