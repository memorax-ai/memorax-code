type CodeBuddyClient = "codebuddy" | "workbuddy";
type PathCheck = (command: string, platform: NodeJS.Platform) => boolean;
type DirectoryList = (directory: string, platform: NodeJS.Platform) => string[];

export function defaultCodeBuddyHome(env?: NodeJS.ProcessEnv, homeDir?: string, platform?: NodeJS.Platform): string;
export function defaultWorkBuddyHome(env?: NodeJS.ProcessEnv, homeDir?: string, platform?: NodeJS.Platform): string;
export function codeBuddyMetadataClient(metadata: unknown, options?: {
  workBuddyHome?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): CodeBuddyClient | undefined;
export function isWorkBuddyBundledCommand(command: unknown): boolean;
export function readCodeBuddyPackageMetadata(pluginRoot?: string): (Record<string, unknown> & { version: 1 }) | undefined;
export function resolveHookCodeBuddyCommand(options?: {
  client?: CodeBuddyClient;
  env?: NodeJS.ProcessEnv;
  pluginRoot?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  pathExists?: PathCheck;
  listDirectory?: DirectoryList;
}): string;
export function findBundledWorkBuddyCommand(options: {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  platform: NodeJS.Platform;
  pathExists: PathCheck;
  listDirectory?: DirectoryList;
  applicationRoots?: Iterable<string>;
  windowsRoots?: Iterable<string>;
}): string | undefined;
export function workBuddyWindowsRoots(localAppData: string, programFiles?: string, programFilesX86?: string): string[];
