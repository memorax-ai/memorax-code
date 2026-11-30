export function stringValue(value: unknown): string | undefined;
export function readPackageMetadata(pluginRoot?: string): Record<string, unknown> | undefined;
export function isCommandPath(command: string): boolean;
export function commandPathAccessible(command: string, mode?: number): boolean;
