import { attachDeploymentFailure } from "../../../../memorax-code-adapter-common/src/deployment-failure.mjs";
import { createAdapterLifecycleParticipant } from "../../lifecycle/adapter-participant.js";
import { argValue, hasOption } from "../../lifecycle/cli-args.js";
import { backendServiceHome } from "../../lifecycle/lock.js";
import { resolveManagedClients, type ManagedClients } from "../../lifecycle/client-selection.js";
import type { AdapterRemovalReport, AdapterReport } from "../../lifecycle/participant.js";

type CodeBuddyClient = "codebuddy" | "workbuddy";
type CodeBuddyConfig = {
  readManagedCodeBuddyTarget(options: Record<string, unknown>): Promise<{ codeBuddyHome: string } | undefined>;
  resolveCodeBuddyClientSelection(clients: ManagedClients, options: { memoraxCodeHome: string; codeBuddyHome?: string; workBuddyHome?: string }): Promise<ManagedClients>;
  enableCodeBuddyAdapter(options: Record<string, unknown>): Promise<AdapterReport>;
  disableCodeBuddyAdapter(options: Record<string, unknown>): Promise<AdapterReport>;
  readCodeBuddyAdapterStatus(options: Record<string, unknown>): Promise<AdapterReport>;
  removeCodeBuddyPluginInstallation(options: Record<string, unknown>): Promise<AdapterRemovalReport>;
};

export const codeBuddyAdapterLifecycle = createCodeBuddyAdapterLifecycle("codebuddy");
export const workBuddyAdapterLifecycle = createCodeBuddyAdapterLifecycle("workbuddy");

export async function resolveCodeBuddyClientSelection(clients: ManagedClients, memoraxCodeHome: string, argv: string[] = []): Promise<ManagedClients> {
  if (!clients.codebuddy || clients.workbuddy !== undefined) return clients;
  return (await loadCodeBuddyConfig()).resolveCodeBuddyClientSelection(clients, {
    memoraxCodeHome,
    codeBuddyHome: argValue(argv, "--codebuddy-home"),
    workBuddyHome: argValue(argv, "--workbuddy-home"),
  });
}

function createCodeBuddyAdapterLifecycle(client: CodeBuddyClient) {
  return createAdapterLifecycleParticipant({
    id: client,
    removalKind: "plugin",
    async load() {
      const native = await loadCodeBuddyConfig();
      return {
        status: native.readCodeBuddyAdapterStatus,
        enable: native.enableCodeBuddyAdapter,
        disable: native.disableCodeBuddyAdapter,
        remove: native.removeCodeBuddyPluginInstallation,
        readTarget: native.readManagedCodeBuddyTarget,
      };
    },
    options: ({ argv, serviceOptions }, native) => lifecycleOptions(argv, backendServiceHome(serviceOptions), client, native.readTarget),
    async removalOptions(options, native) {
      const memoraxCodeHome = options.memoraxCodeHome;
      const explicitHome = client === "workbuddy" ? options.workBuddyHome : options.codeBuddyHome;
      const codeBuddyHome = explicitHome || (await native.readTarget({ client, memoraxCodeHome }))?.codeBuddyHome;
      return { client, memoraxCodeHome, codeBuddyHome };
    },
  });
}

async function loadCodeBuddyConfig(): Promise<CodeBuddyConfig> {
  return await import(new URL("../../../../memorax-code-codebuddy-adapter/src/config.mjs", import.meta.url).href)
    .catch((error) => { throw attachDeploymentFailure(error, "adapter-load"); });
}

async function lifecycleOptions(
  argv: string[],
  memoraxCodeHome: string,
  client: CodeBuddyClient,
  readTarget: CodeBuddyConfig["readManagedCodeBuddyTarget"],
): Promise<Record<string, unknown>> {
  const workBuddyHome = argValue(argv, "--workbuddy-home");
  const legacyHome = argValue(argv, "--codebuddy-home");
  let home = client === "workbuddy" ? workBuddyHome : legacyHome;
  const explicitCodeBuddySelection = hasOption(argv, "--clients") && resolveManagedClients(argv).codebuddy;
  if (legacyHome && !workBuddyHome && (client === "workbuddy" || !explicitCodeBuddySelection)) {
    // Owned legacy WorkBuddy roots apply to that product alone. Preserve the
    // CLI's retained root unless the user explicitly selects it with this flag.
    const target = await readTarget({ client: "workbuddy", memoraxCodeHome, codeBuddyHome: legacyHome });
    if (target) home = client === "workbuddy" ? target.codeBuddyHome : undefined;
  }
  return { client, ...(home ? { codeBuddyHome: home } : {}), ...(workBuddyHome ? { workBuddyHome } : {}), memoraxCodeHome };
}
