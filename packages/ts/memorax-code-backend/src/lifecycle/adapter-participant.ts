import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CLIENT_DESCRIPTORS, type ClientDescriptor } from "../../../memorax-code-adapter-common/src/clients/client-descriptors.mjs";
import { attachDeploymentFailure, deploymentFailure } from "../../../memorax-code-adapter-common/src/deployment-failure.mjs";
import { readJsonRuntimeRecord } from "../../../memorax-code-adapter-common/src/runtime-record.mjs";
import type {
  AdapterLifecycleContext,
  AdapterLifecycleParticipant,
  AdapterRemovalReport,
  AdapterReport,
  ClientPluginRemovalOptions,
} from "./participant.js";

type NativeOptions = Record<string, unknown>;
type MaybePromise<T> = T | Promise<T>;
type NativeAdapter = {
  status(options: NativeOptions): MaybePromise<AdapterReport>;
  enable(options: NativeOptions): MaybePromise<AdapterReport>;
  disable(options: NativeOptions): MaybePromise<AdapterReport>;
  remove(options: NativeOptions): MaybePromise<AdapterRemovalReport>;
};

type LifecycleOptionsContext = AdapterLifecycleContext & { backendUrl?: string };
type ResolvedRemovalOptions = ClientPluginRemovalOptions & { homeDir: string; memoraxCodeHome: string };

export function createAdapterLifecycleParticipant<Native extends NativeAdapter>(definition: {
  id: ClientDescriptor["id"];
  removalKind: "plugin" | "adapter";
  load(): Promise<Native>;
  options(context: LifecycleOptionsContext, adapter: Native): MaybePromise<NativeOptions>;
  removalOptions(options: ResolvedRemovalOptions, adapter: Native): MaybePromise<NativeOptions>;
  includeEnableErrorDetails?: boolean;
}): AdapterLifecycleParticipant<AdapterRemovalReport> {
  const packageRemovalAction = `${definition.id}-${definition.removalKind}-remove`;
  const load = () => definition.load().catch((error) => { throw attachDeploymentFailure(error, "adapter-load"); });

  async function run(phase: "status" | "enable" | "disable", context: LifecycleOptionsContext): Promise<AdapterReport> {
    try {
      const native = await load();
      return await native[phase](await definition.options(context, native));
    } catch (error) {
      const details = phase === "enable" && definition.includeEnableErrorDetails && error instanceof Error;
      return {
        ok: false, action: phase, failure: deploymentFailure(error, "deploy"),
        error: error instanceof Error ? error.message : String(error),
        ...(details && "stage" in error && typeof error.stage === "string" ? { stage: error.stage } : {}),
        ...(details && "code" in error && typeof error.code === "string" ? { errorCode: error.code } : {}),
      };
    }
  }

  return {
    status: (context) => run("status", context),
    prepareEnable: (context) => run("enable", context),
    disable: (context) => run("disable", context),
    async remove(context) {
      try {
        const native = await load();
        return await native.remove(await definition.options(context, native));
      } catch (error) {
        return {
          ok: false, action: packageRemovalAction, reason: `${definition.removalKind}_remove_failed`,
          failure: deploymentFailure(error, "plugin-remove"), message: error instanceof Error ? error.message : String(error),
        };
      }
    },
    packageRemovalAction,
    async prepareRemove(options) {
      const native = await load();
      const target = await definition.removalOptions(resolveRemovalOptions(options), native);
      return async () => native.remove(target);
    },
  };
}

export function resolveRemovalOptions(options: ClientPluginRemovalOptions): ResolvedRemovalOptions {
  const homeDir = resolve(options.homeDir ?? process.env.HOME ?? homedir());
  const memoraxCodeHome = resolve(options.memoraxCodeHome ?? process.env.MEMORAX_CODE_HOME ?? join(homeDir, ".memorax-code"));
  return { ...options, homeDir, memoraxCodeHome };
}

export function recordedRemovalHome(
  options: ResolvedRemovalOptions,
  client: ClientDescriptor["id"],
  field: "codexHome" | "claudeHome" | "dshHome" | "openCodeConfigDir" | "traeHome" | "cursorHome" | "qoderHome" | "antigravityHome" | "piHome",
): string | undefined {
  if (options[field] !== undefined) return options[field] || undefined;
  const { adapterStateDir } = CLIENT_DESCRIPTORS.find(({ id }) => id === client)!;
  const state = readJsonRuntimeRecord(join(options.memoraxCodeHome, "adapters", adapterStateDir, "state.json"));
  const value = state.status === "present" ? state.value[field] : undefined;
  return typeof value === "string" && value.trim() ? value : undefined;
}
