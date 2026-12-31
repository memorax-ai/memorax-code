import type { TrialCredentialSecureBackend } from "./trial-credential-store.mjs";
export type AttributionCredentialStoreOptions = Readonly<{ memoraxCodeHome?: string; installId: string; signal?: AbortSignal; beforeReuse?(): void; beforeCreate?(): void | Promise<void>; env?: Record<string, string | undefined>; platform?: NodeJS.Platform; backend?: TrialCredentialSecureBackend; runtime?: Record<string, unknown> }>;
export type AttributionCredentialStore = Readonly<{ load(): Promise<string | null>; createIfAbsent(candidate: string): Promise<Readonly<{ credential: string; created: boolean }>>; delete(): Promise<Readonly<{ deleted: boolean }>> }>;
export declare function attributionCredentialNamespace(installId: string): string;
export declare function createAttributionCredentialStore(options?: AttributionCredentialStoreOptions): AttributionCredentialStore;
