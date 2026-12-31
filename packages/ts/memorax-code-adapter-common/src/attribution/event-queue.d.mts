import type { AttributionEvent, ensureAttributionInstall } from "./install-identity.mjs";

export type AttributionInstallation = Readonly<{
  install_id: string; utm_source: string; plugin_version: string; profile_key?: string;
}>;
type Options = { memoraxCodeHome?: string; signal?: AbortSignal };
type Batch = Readonly<{ installations: readonly AttributionInstallation[]; events: readonly AttributionEvent[] }>;
type Receipt = Readonly<{ eventIds: readonly string[]; installationIds: readonly string[] }>;
type Persistence = boolean | { accepted: boolean; queue: Batch } | { accepted: false };
export declare function conflictingEventIds(home: string, events: readonly unknown[]): Set<string>;
export declare function queuedFirstUse(home: string, install: import("./install-identity.mjs").AttributionInstall): import("./install-identity.mjs").AttributionMarker | undefined;
export declare function attributionEventQueuePath(memoraxCodeHome: string): string;
export declare function ensureQueuedAttributionInstall(options: Parameters<typeof ensureAttributionInstall>[0]): Promise<{
  result: Awaited<ReturnType<typeof ensureAttributionInstall>>; queuedActivation?: string;
}>;
export declare function enqueueAttribution(options: {
  memoraxCodeHome: string; signal?: AbortSignal; installation: AttributionInstallation; event: AttributionEvent;
}): Promise<Readonly<{ queued: boolean; event_id: string }>>;
export declare function readAttributionQueue(options?: Options): Promise<Batch & { readonly version: number }>;
export declare function acknowledgeAttributionQueue(options?: Options & Partial<Receipt>): Promise<Receipt>;
export declare function removeAttributionInstallation(options: Options & { installId: string }): Promise<Receipt>;
export declare function clearAttributionQueue(options?: Options): Promise<Receipt>;
export declare function transferAttributionQueue(options: Options & {
  ownedEventIds?(): Promise<ReadonlySet<string>>;
  persist(queue: Batch): Persistence | Promise<Persistence>;
  onPersisted?(queue: Batch): void | Promise<void>;
}): Promise<Receipt>;
