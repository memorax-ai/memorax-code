import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { withJsonFileLockAsync } from "../../../memorax-code-adapter-common/src/config-utils.mjs";
import { nonBlankPath } from "../../../memorax-code-adapter-common/src/runtime-record.mjs";
import { LifecycleDeadlineError, lifecycleTimeoutMs, resolveLifecycleDeadline, type LifecycleDeadlineErrorCode } from "../../../memorax-code-adapter-common/src/lifecycle-deadline.mjs";
import type { BackendServiceOptions } from "./contracts.js";

const BACKEND_LIFECYCLE_LOCK_TIMEOUT_MS = 25000;
const BACKEND_LIFECYCLE_LOCK_STALE_MS = 5000;
const BACKEND_LIFECYCLE_LOCK_RETRY_MS = 20;

export class BackendLifecycleLockError extends Error {
  readonly code: "BACKEND_LIFECYCLE_LOCK_TIMEOUT" | "BACKEND_LIFECYCLE_LOCK_FAILED" | LifecycleDeadlineErrorCode;
  readonly lockPath: string;

  constructor(lockPath: string, cause?: unknown) {
    super(cause instanceof LifecycleDeadlineError ? cause.message : cause === undefined
      ? `timed out waiting for Backend lifecycle authority lock: ${lockPath}`
      : `failed to acquire Backend lifecycle authority lock: ${lockPath}`, { cause });
    this.code = cause instanceof LifecycleDeadlineError ? cause.code
      : cause === undefined ? "BACKEND_LIFECYCLE_LOCK_TIMEOUT" : "BACKEND_LIFECYCLE_LOCK_FAILED";
    this.name = "BackendLifecycleLockError";
    this.lockPath = lockPath;
  }
}

export function backendServiceHome(options: BackendServiceOptions = {}): string {
  // The detached Backend changes cwd; resolve once in the caller's directory.
  return resolve(nonBlankPath(options.home) ?? nonBlankPath(process.env.MEMORAX_CODE_HOME) ?? join(homedir(), ".memorax-code"));
}

export function backendLifecycleLockTarget(options: BackendServiceOptions = {}): string {
  return join(backendServiceHome(options), "runtime", "backend", "backend.lifecycle");
}

export async function withBackendLifecycleLock<T>(
  options: BackendServiceOptions,
  operation: () => T | Promise<T>,
): Promise<T> {
  const target = backendLifecycleLockTarget(options);
  let entered = false;
  try {
    const deadlineMs = resolveLifecycleDeadline(options);
    const timeoutMs = lifecycleTimeoutMs(BACKEND_LIFECYCLE_LOCK_TIMEOUT_MS, { deadlineMs });
    return await withJsonFileLockAsync(target, () => {
      lifecycleTimeoutMs(BACKEND_LIFECYCLE_LOCK_TIMEOUT_MS, { deadlineMs });
      entered = true;
      return operation();
    }, {
      timeoutMs,
      staleMs: BACKEND_LIFECYCLE_LOCK_STALE_MS,
      retryMs: Math.min(BACKEND_LIFECYCLE_LOCK_RETRY_MS, timeoutMs),
    });
  } catch (error) {
    // An operation can acquire other locks; its failures retain their owner.
    if (entered) throw error;
    if (errorCode(error) === "JSON_FILE_LOCK_TIMEOUT") {
      throw new BackendLifecycleLockError(`${target}.lock`);
    }
    throw new BackendLifecycleLockError(`${target}.lock`, error);
  }
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error
    ? error.code
    : undefined;
}
