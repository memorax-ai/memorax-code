import { createAdapterLifecycleParticipant, recordedRemovalHome } from "../../lifecycle/adapter-participant.js";
import { argValue } from "../../lifecycle/cli-args.js";
import { backendServiceHome } from "../../lifecycle/lock.js";

export const traeAdapterLifecycle = createAdapterLifecycleParticipant({
  id: "trae",
  removalKind: "adapter",
  async load() {
    const native = await import(new URL("../../../../memorax-code-trae-adapter/src/config.mjs", import.meta.url).href);
    return {
      status: native.readTraeAdapterStatus,
      enable: native.enableTraeAdapter,
      disable: native.disableTraeAdapter,
      remove: native.removeTraeAdapterInstallation,
    };
  },
  options: ({ argv, serviceOptions }) => ({
    memoraxCodeHome: backendServiceHome(serviceOptions),
    traeHome: argValue(argv, "--trae-home") || undefined,
  }),
  removalOptions: (options) => ({
    memoraxCodeHome: options.memoraxCodeHome,
    traeHome: recordedRemovalHome(options, "trae", "traeHome"),
  }),
});
