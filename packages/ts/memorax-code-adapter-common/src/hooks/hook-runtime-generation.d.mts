export type ClientHookRuntimeGeneration = Readonly<{
  version: number;
  runtimeAbi: number;
  generationId: string;
  packageVersion: string;
  contentDigest: string;
  createdAt: string;
  generationPath?: string;
  reused?: boolean;
}>;

type CurrentClientHookRuntimeRecord = Readonly<{
  version: number;
  runtimeAbi: number;
  generationId: string;
  packageVersion: string;
  contentDigest: string;
  activatedAt: string;
}>;

export type ActivatedClientHookRuntimeGeneration = CurrentClientHookRuntimeRecord & Readonly<{
  generationPath: string;
  durability: "confirmed" | "uncertain";
  durabilityErrorCode?: string;
}>;

export const CLIENT_HOOK_RUNTIME_ABI: number;

export function clientHookRuntimePaths(memoraxCodeHome: string): {
  home: string;
  root: string;
  currentPath: string;
  generationsRoot: string;
  installLockPath: string;
};

type StageClientHookRuntimeOptions = {
  packageRoot: string;
  memoraxCodeHome: string;
  now?: () => Date;
  syncFile?: (path: string) => void;
  syncDirectory?: (path: string) => void;
};

export function stageClientHookRuntimeGeneration(options: StageClientHookRuntimeOptions): ClientHookRuntimeGeneration;

export function activateClientHookRuntimeGeneration(options: {
  memoraxCodeHome: string;
  generation: ClientHookRuntimeGeneration;
  now?: () => Date;
}): ActivatedClientHookRuntimeGeneration;

export function prepareClientHookRuntimeGeneration(options: StageClientHookRuntimeOptions): {
  generation: ClientHookRuntimeGeneration;
  current: ActivatedClientHookRuntimeGeneration;
};

export function readCurrentClientHookRuntime(memoraxCodeHome: string):
  | { status: "absent" }
  | { status: "invalid"; reason: string }
  | { status: "valid"; record: CurrentClientHookRuntimeRecord; generation: ClientHookRuntimeGeneration; generationPath: string };

export function resolveClientHookRuntimeModule(options: {
  memoraxCodeHome: string;
  client: "codex" | "claude-code";
  component: string;
  generationId: string;
}): { generation: ClientHookRuntimeGeneration; generationPath: string; modulePath: string } | undefined;
