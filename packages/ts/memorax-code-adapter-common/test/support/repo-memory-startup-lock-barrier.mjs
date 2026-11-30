import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as marker from "../../src/repo-memory/repo-memory-job-marker.mjs";

export function waitForBarrier(path) {
  const end = Date.now() + 10_000;
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(path)) {
    if (Date.now() >= end) throw new Error(`fixture barrier timed out: ${basename(path)}`);
    Atomics.wait(sleep, 0, 0, 10);
  }
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fs.realpathSync(process.argv[2]);
  if (dirname(root) !== fs.realpathSync(tmpdir()) || !basename(root).startsWith("repo-memory-job-state-")) {
    throw new Error("the startup lock fixture requires its own temporary repository");
  }
  if (typeof marker.withRepoMemoryStartupLock !== "function") throw new Error("the startup claim protocol is required");
  const input = { memoraxCodeHome: join(root, "memorax-code"), repoRealpath: join(root, "repo") };
  const { lockDir } = marker.startupLockPathForRepo(input.memoraxCodeHome, input.repoRealpath);
  const pause = () => {
    fs.writeFileSync(join(root, "before-claim"), "");
    waitForBarrier(join(root, "resume"));
  };
  const point = process.argv[3];
  if (point === "before-identity") {
    const mkdir = fs.mkdirSync;
    fs.mkdirSync = (...args) => {
      const result = mkdir(...args);
      if (args[0] === lockDir) pause();
      return result;
    };
  }
  const open = fs.openSync;
  let transitions = 0;
  fs.openSync = (path, flags, ...args) => {
    if (path === `${lockDir}.transition.lock` && flags === "wx") transitions++;
    if (flags === "wx" && ((point === "reap" && path === join(lockDir, ".reap-claim.lock"))
      || (point === "publish" && path === `${lockDir}.transition.lock` && transitions === 2))) {
      fs.openSync = open;
      syncBuiltinESMExports();
      pause();
    }
    return open(path, flags, ...args);
  };
  syncBuiltinESMExports();
  const { acquired, reason } = marker.tryAcquireRepoMemoryStartupLock(input);
  fs.writeFileSync(join(root, "result"), JSON.stringify({ acquired, reason }));
  fs.writeFileSync(join(root, "finished"), "");
}
