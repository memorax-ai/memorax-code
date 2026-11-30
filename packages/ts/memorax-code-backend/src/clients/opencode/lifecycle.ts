import { createAdapterLifecycleParticipant, recordedRemovalHome } from "../../lifecycle/adapter-participant.js";
import { argValue } from "../../lifecycle/cli-args.js";
import { backendServiceHome } from "../../lifecycle/lock.js";

export const openCodeAdapterLifecycle = createAdapterLifecycleParticipant({
  id: "opencode",
  removalKind: "plugin",
  includeEnableErrorDetails: true,
  async load() {
    const native = await import(new URL("../../../../memorax-code-opencode-adapter/src/plugin-install.mjs", import.meta.url).href);
    return {
      status: native.readOpenCodePluginStatus,
      enable: native.ensureOpenCodePluginInstalled,
      disable: native.disableOpenCodePlugin,
      remove: native.removeOpenCodePluginInstallation,
    };
  },
  options: ({ argv, serviceOptions, backendUrl }) => ({
    memoraxCodeHome: backendServiceHome(serviceOptions),
    openCodeConfigDir: argValue(argv, "--opencode-config-dir") || undefined,
    ...(backendUrl ? { backendUrl } : {}),
  }),
  removalOptions: (options) => ({
    memoraxCodeHome: options.memoraxCodeHome,
    openCodeConfigDir: recordedRemovalHome(options, "opencode", "openCodeConfigDir"),
  }),
});
