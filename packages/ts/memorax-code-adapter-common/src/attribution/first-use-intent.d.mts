import type { AttributionConsent } from "./consent.mjs";
import type { AttributionInstall, AttributionMarker } from "./install-identity.mjs";

export type FirstUseIntent = Readonly<{
  event_id: string;
  event_time: string;
  home_key: string;
  profile_key: string;
  install_id: string;
  binding_id: string;
  session_id: string;
  generation: number;
  activation_pending?: true;
  clock_binding?: string;
}>;
export declare const FIRST_USE_INTENT_VERSION: 1;
export declare function firstUseIntentPath(home: string): string;
export declare function firstUseTime(value?: unknown): string;
export declare function validFirstUseIntent(value: unknown): value is FirstUseIntent;
export declare function readFirstUseIntents(home: string): FirstUseIntent[];
export declare function inspectFirstUseIntent(home: string, consent: AttributionConsent, intent: FirstUseIntent): Readonly<{
  status: "recoverable" | "pending" | "ambiguous" | "stale" | "invalid" | "unknown";
  binding?: unknown;
  install?: AttributionInstall;
}>;
export declare function persistFirstUseIntent(snapshot: Readonly<{
  memoraxCodeHome: string;
  homeKey?: string;
  profileKey: string;
  installId: string;
  bindingId: string;
  sessionId: string;
  generation: number;
  firstUseAt?: string;
  pendingEventId?: string;
  activationPending?: boolean;
}>, signal?: AbortSignal): Promise<boolean>;
export declare function removeFirstUseIntent(home: string, eventId: string, signal?: AbortSignal): Promise<boolean>;
export declare function removeFirstUseIntentsForInstall(home: string, installId: string, generation: number, signal?: AbortSignal): Promise<boolean>;
export declare function clearFirstUseIntents(home: string, signal?: AbortSignal): Promise<boolean>;
export declare function needsWakeAfterGrant(snapshot: {
  memoraxCodeHome: string; homeKey: string; generation: number; installId: string; profileKey: string;
}, controller: AbortController): Promise<boolean>;
export declare function selectFirstUse(options: { memoraxCodeHome: string; profileKey: string; signal?: AbortSignal },
  consent: AttributionConsent, install: AttributionInstall, queued?: AttributionMarker,
  hit?: { event_time: string; event_id?: string }): AttributionInstall;
export declare function recoverFirstUseIntent(home: string, consent: AttributionConsent, intent: FirstUseIntent,
  queuedFirstUse?: (home: string, install: AttributionInstall) => AttributionMarker | undefined, signal?: AbortSignal): Promise<AttributionInstall | null>;
export declare function firstUseJournalIssues(home: string, consent: AttributionConsent): number;

export declare function pendingFirstUseCount(home: string, consent: AttributionConsent): number | null;
