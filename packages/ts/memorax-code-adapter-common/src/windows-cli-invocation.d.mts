type WindowsResolutionOptions = {
  platform?: NodeJS.Platform;
  nodePath?: string;
  existsSync?: typeof import("node:fs").existsSync;
};

type Invocation = { command: string; args: string[] };

export function resolveWindowsCliInvocation(
  command: string,
  args: string[],
  options?: WindowsResolutionOptions & {
    env?: NodeJS.ProcessEnv;
    resolvedCommand?: string;
    whereOutput?: unknown;
    spawnSync?: typeof import("node:child_process").spawnSync;
  },
): Invocation;

export function selectWindowsCommandCandidate(command: string, output: unknown): string;

export function resolveNpmExecPath(
  options?: WindowsResolutionOptions & { env?: NodeJS.ProcessEnv },
): string | undefined;

export function resolveWindowsNpmInvocation(
  args: string[],
  env: NodeJS.ProcessEnv,
  options?: WindowsResolutionOptions,
): Invocation;
