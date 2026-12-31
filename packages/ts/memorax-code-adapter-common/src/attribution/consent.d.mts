import type { AttributionInstall, AttributionMarker } from "./install-identity.mjs";
type Options = { memoraxCodeHome?: string; signal?: AbortSignal };
export type AttributionRevocation = Readonly<{ install_id: string; generation?: number; queued_at: string; withdrawal_id?: string; receipt?: string; local_only?: string }>;
export type CredentialIssue = "missing" | "unavailable" | "rejected";
export type AttributionConsent = Readonly<{
  home_key?: string; revision?: number; foreign_home?: boolean; grant_pending?: boolean; recovery_pending?: boolean; version: number; enabled: boolean; generation: number; updatedAt?: string; allow_legacy?: boolean;
  cleanup_pending?: boolean; unresolved?: readonly string[]; revocations?: readonly AttributionRevocation[];
  instances?: readonly Readonly<{ install_id: string; profile_key: string; generation: number; phase?: "reserved" | "writing" | "publishable"; first_use?: Omit<AttributionMarker, "event_name"> & { clock_binding?: string } }>[];
  credential_issues?: readonly Readonly<{ install_id: string; reason: CredentialIssue }>[];
}>;
export declare class AttributionGrantNotReleasedError extends Error {}
export declare class AttributionGrantUncertainError extends Error {}
export declare class AttributionGrantCommittedError extends Error {
  constructor(generation: number);
  readonly generation: number;
}
export declare function attributionHomeKey(home: string): string;
export declare function upgradeAttributionWithdrawals(options: Options): Promise<void>;
export declare function isUnpublishedWithdrawal(entry: AttributionRevocation): boolean;
export declare function attributionConsentPath(memoraxCodeHome: string): string;
export declare function withAttributionConsentLock<T>(options: Options, operation: () => T | Promise<T>): Promise<T>;
export declare function readAttributionConsent(options?: Options): AttributionConsent;
export declare function setAttributionConsent(enabled: boolean, options?: Options): Promise<AttributionConsent>;
export declare function ensureAttributionRecovery(options: Options): AttributionConsent;
export declare function rememberAttributionInstance(options: Options, install: AttributionInstall, phase?: "writing" | "publishable"): AttributionConsent;
export declare function rememberAttributionUse(options: Options, install: AttributionInstall, createdHere?: boolean): void;
export declare function restoreAttributionUse(consent: AttributionConsent, install: AttributionInstall): AttributionInstall;
type Collected = readonly string[] | { installIds: readonly string[]; unresolved: readonly string[]; neverStarted?: readonly string[]; localOnly?: readonly string[] };
export declare function disableAttributionConsent(
  options: Options & { resumeOnly?: boolean; recoverLostGrant?: boolean }, prepareRevocation: (stopped: AttributionConsent) => Collected | Promise<Collected>,
  afterPersist?: (consent: AttributionConsent, stopped: AttributionConsent) => Promise<void>,
): Promise<Readonly<{ consent: AttributionConsent; installIds: readonly string[] }>>;
export declare function hasRevocationReceipt(entry: AttributionRevocation): boolean;
export declare function recordRevocationReceipt(options: Options, entry: AttributionRevocation): void;
export declare function acknowledgeAttributionRevocation(installIds: readonly string[], options?: Options & { generation?: number; withdrawalId?: string }): Promise<boolean>;
export declare function setCredentialIssue(options: Options, installId: string, reason?: CredentialIssue): Promise<void>;
