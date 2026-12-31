export declare function isInstallId(value: unknown): value is string;
export declare function canonicalAttributionTime(value: unknown): string | null;
export declare function isProfileKey(value: unknown): value is string;
export declare function locked<T>(path: string, operation: () => T | Promise<T>, signal?: AbortSignal): Promise<T>;
export declare function publish(home: string, path: string, value: unknown, signal?: AbortSignal): void;
