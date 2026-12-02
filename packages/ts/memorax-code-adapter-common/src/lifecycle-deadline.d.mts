export const LIFECYCLE_DEADLINE_ENV: "MEMORAX_CODE_LIFECYCLE_DEADLINE_MS";
export type LifecycleDeadlineErrorCode = "LIFECYCLE_DEADLINE_INVALID" | "LIFECYCLE_DEADLINE_EXCEEDED";
export class LifecycleDeadlineError extends Error {
  readonly code: LifecycleDeadlineErrorCode;
  constructor(code: LifecycleDeadlineErrorCode);
}
export function resolveLifecycleDeadline(options?: {
  deadlineMs?: number;
  env?: Record<string, string | undefined>;
}): number | undefined;
export function lifecycleTimeoutMs(maximumMs: number, options?: {
  deadlineMs?: number;
  nowMs?: number;
  reserveMs?: number;
}): number;
