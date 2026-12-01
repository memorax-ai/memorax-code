import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const MAX_POINTER_BYTES = 4096;

// Only local Git metadata defines sharing; remote URLs and branch names do not.
export function repoMemoryRepositoryPath(repo) {
  const root = canonicalDirectory(repo);
  const marker = join(root, ".git");
  const kind = lstatSync(marker, { throwIfNoEntry: false });
  if (!kind) return root;
  let gitDir;
  if (kind.isDirectory()) gitDir = realpathSync(marker);
  else if (kind.isFile()) {
    const match = /^gitdir:[ \t]*(.+)$/i.exec(readPointer(marker, kind));
    const target = match?.[1].trim();
    if (!target) throw new Error("invalid Repo Memory Git directory pointer");
    gitDir = canonicalDirectory(resolve(root, target));
  } else throw new Error("invalid Repo Memory Git marker");

  const head = readPointer(join(gitDir, "HEAD")).trim();
  if (!/^ref: refs\/[^\0\r\n]+$/.test(head) && !/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/.test(head)) {
    throw new Error("invalid Repo Memory Git HEAD");
  }
  const commonPointer = join(gitDir, "commondir");
  const commonInfo = lstatSync(commonPointer, { throwIfNoEntry: false });
  const commonDir = commonInfo
    ? canonicalDirectory(resolve(gitDir, readPointer(commonPointer, commonInfo).trim())) : gitDir;
  if (!isDirectory(join(commonDir, "objects"))
    || (!isDirectory(join(commonDir, "refs")) && !isDirectory(join(commonDir, "reftable")))) {
    throw new Error("invalid Repo Memory Git common directory");
  }
  if (commonDir !== gitDir) {
    const child = relative(join(commonDir, "worktrees"), gitDir);
    if (!child || child === ".." || child.startsWith(`..${sep}`) || child.includes(sep)
      || realpathSync(resolve(gitDir, readPointer(join(gitDir, "gitdir")).trim())) !== realpathSync(marker)) {
      throw new Error("invalid Repo Memory linked worktree metadata");
    }
  }
  return commonDir;
}

function isDirectory(path) {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory();
}

function canonicalDirectory(path) {
  const canonical = realpathSync(path);
  if (!isDirectory(canonical)) throw new Error("invalid Repo Memory Git directory");
  return canonical;
}

function readPointer(path, info = lstatSync(path, { throwIfNoEntry: false })) {
  if (!info?.isFile() || info.size > MAX_POINTER_BYTES) throw new Error("invalid Repo Memory Git pointer");
  const bytes = readFileSync(path);
  const text = bytes.toString("utf8").replace(/\r?\n$/, "");
  if (bytes.length > MAX_POINTER_BYTES || !text.trim() || /[\r\n\0]/.test(text)) {
    throw new Error("invalid Repo Memory Git pointer");
  }
  return text;
}
