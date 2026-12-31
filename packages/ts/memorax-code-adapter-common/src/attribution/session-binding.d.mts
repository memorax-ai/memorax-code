export type AttributionBinding = Readonly<{
  key: string; client: string; session_id: string; profile_key: string; install_id: string;
  generation: number; binding_id: string; provisional?: true;
}>;
export type SessionSnapshot = Readonly<{
  status: "matched"; profileKey: string; installId: string; generation: number; bindingId: string;
}>;
export type DeferredSessionSnapshot = Readonly<{
  status: "deferred"; profileKey: string; installId: string; generation: number; bindingId: string; homeKey?: string; activationPending?: boolean;
}>;
type Session = { memoraxCodeHome: string; client?: string; sessionId: string; signal?: AbortSignal };
export declare function attributionSessionBindingsPath(memoraxCodeHome: string): string;
export declare function clearAttributionSessions(memoraxCodeHome: string, signal?: AbortSignal): Promise<void>;
export declare function bindAttributionSession(options: Session & { profileKey: string; installId: string; allowInitializing?: boolean }): Promise<AttributionBinding | undefined>;
export declare function resolveAttributionSession(options: Session & { allowInitializing?: boolean }): Promise<Readonly<{ status: "missing" | "ambiguous" }> | SessionSnapshot & { initializing?: boolean }>;
export declare function readAttributionBindings(home: string): { bindings: AttributionBinding[]; legacy: Omit<AttributionBinding, "generation" | "binding_id">[]; invalid: boolean };
