type Descriptor<Id extends string, Name extends string, Wire extends string = Id> = Readonly<{
  id: Id;
  displayName: Name;
  wireClientId: Wire;
  traceClientId: Id;
  adapterStateDir: Wire;
}>;

export const CLIENT_DESCRIPTORS: readonly [
  Descriptor<"codex", "Codex">,
  Descriptor<"claude", "Claude Code", "claude-code">,
  Descriptor<"dsh", "DSH">,
  Descriptor<"opencode", "OpenCode">,
  Descriptor<"codebuddy", "CodeBuddy CLI">,
  Descriptor<"workbuddy", "WorkBuddy">,
  Descriptor<"trae", "Trae">,
  Descriptor<"cursor", "Cursor">,
  Descriptor<"qoder", "Qoder">,
  Descriptor<"antigravity", "Antigravity">,
  Descriptor<"pi", "Pi">,
];
export type ClientDescriptor = typeof CLIENT_DESCRIPTORS[number];

export function isWireClientId(value: unknown): value is ClientDescriptor["wireClientId"];
export function traceClientForWireClient<Wire extends ClientDescriptor["wireClientId"]>(
  wireClientId: Wire,
): Extract<ClientDescriptor, { wireClientId: Wire }>["traceClientId"];
