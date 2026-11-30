export interface SharedRepoMemory {
  head: string;
  path: string;
  publishedAt?: string;
}

type DefaultBranchSnapshot = {
  ref: string;
  branch: string;
  head: string;
};

type SharedSnapshotOptions = {
  home: string;
  repo: string;
  snapshot: DefaultBranchSnapshot & { baseHead: string | null };
  root: string;
  validate: (root: string) => boolean;
};

export function sharedRepoMemoryPath(home: string, repo: string): string;
export function readSharedRepoMemory(home: string, repo: string): SharedRepoMemory | undefined;
export function defaultBranchSnapshot(repo: string): DefaultBranchSnapshot | undefined;
export function sharedSnapshotRoot(jobPath: string): string;
export function prepareSharedRepoMemorySnapshot(options: SharedSnapshotOptions): void;
export function sharedRepoMemorySnapshotMatches(repo: string, snapshot: DefaultBranchSnapshot, root: string): boolean;
export function publishSharedRepoMemorySnapshot(options: SharedSnapshotOptions): boolean;
export function bundleHeadMatches(repo: string, root: string, head: string): boolean;
export function shareableRepoMemoryWorktree(repo: string): boolean;
export function sharedRepoMemoryAttemptCoolingDown(options: {
  home: string;
  repo: string;
  baseHead: string | null;
  cooldownHours: number;
  nowMs?: number;
}): boolean;
export function recordSharedRepoMemoryAttempt(options: {
  home: string;
  repo: string;
  snapshot: { head: string; baseHead: string | null };
  nowMs?: number;
}): void;
