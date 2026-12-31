import type { AttributionEvent, AttributionInstall } from "./install-identity.mjs";
import type { DeferredSessionSnapshot, SessionSnapshot } from "./session-binding.mjs";
type ActivationOptions = Omit<Parameters<typeof import("./install-identity.mjs").ensureAttributionInstall>[0], "signal"> & {
  sessionId?: string; onBinding?: (bindingId: string) => void | Promise<void>;
};
type ActivationResult = Readonly<{
  enabled: boolean; install: AttributionInstall | null; created: boolean; initializing?: boolean; profileKey?: string; path?: string; bindingId?: string;
}>;
export declare function wakeAttributionBackend(memoraxCodeHome: string, signal?: AbortSignal): Promise<boolean>;
export declare function recordWorkBuddyActivation(options: ActivationOptions): Promise<ActivationResult>;
export declare function bindWorkBuddySession(options: ActivationOptions & { sessionId: string }): Promise<ActivationResult>;
export declare function queueWorkBuddyEvent(options: { memoraxCodeHome: string; install: AttributionInstall; event: AttributionEvent; signal?: AbortSignal }): Promise<void>;
export declare function recordWorkBuddyFirstUse(snapshot: (SessionSnapshot | DeferredSessionSnapshot) & { memoraxCodeHome: string; sessionId: string; homeKey?: string; activationPending?: boolean; firstUseAt?: string; pendingEventId?: string }): Promise<AttributionEvent | null>;
