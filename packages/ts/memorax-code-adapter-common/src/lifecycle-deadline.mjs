export const LIFECYCLE_DEADLINE_ENV = "MEMORAX_CODE_LIFECYCLE_DEADLINE_MS";

export class LifecycleDeadlineError extends Error {
  constructor(code) {
    const invalid = code === "LIFECYCLE_DEADLINE_INVALID";
    super(invalid
      ? `${LIFECYCLE_DEADLINE_ENV} must be a finite positive integer timestamp`
      : "the lifecycle deadline has been exhausted", {
      cause: Object.assign(new Error(invalid ? "invalid lifecycle deadline" : "lifecycle deadline exceeded"), {
        code: invalid ? "EINVAL" : "ETIMEDOUT",
      }),
    });
    this.name = "LifecycleDeadlineError";
    this.code = code;
  }
}

export function resolveLifecycleDeadline({ deadlineMs, env = process.env } = {}) {
  const value = deadlineMs === undefined ? env[LIFECYCLE_DEADLINE_ENV] : deadlineMs;
  if (value === undefined) return undefined;
  if ((typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value)))
    || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
    throw new LifecycleDeadlineError("LIFECYCLE_DEADLINE_INVALID");
  }
  return Number(value);
}

export function lifecycleTimeoutMs(maximumMs, { deadlineMs, nowMs = Date.now(), reserveMs = 0 } = {}) {
  if (deadlineMs === undefined) return maximumMs;
  const remainingMs = Math.max(0, deadlineMs - nowMs - reserveMs);
  if (remainingMs <= 0) throw new LifecycleDeadlineError("LIFECYCLE_DEADLINE_EXCEEDED");
  return Math.min(maximumMs, remainingMs);
}
