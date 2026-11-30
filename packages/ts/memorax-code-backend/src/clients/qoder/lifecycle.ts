import { createAdapterLifecycleParticipant, recordedRemovalHome } from "../../lifecycle/adapter-participant.js";
import { argValue } from "../../lifecycle/cli-args.js";
import { backendServiceHome } from "../../lifecycle/lock.js";

export const qoderAdapterLifecycle = createAdapterLifecycleParticipant({
  id: "qoder",
  removalKind: "adapter",
  async load() {
    const native = await import(new URL("../../../../memorax-code-qoder-adapter/src/config.mjs", import.meta.url).href);
    return {
      status: native.readQoderAdapterStatus,
      enable: native.enableQoderAdapter,
      disable: native.disableQoderAdapter,
      remove: native.removeQoderAdapter,
    };
  },
  options: ({ argv, serviceOptions }) => ({
    memoraxCodeHome: backendServiceHome(serviceOptions),
    qoderHome: argValue(argv, "--qoder-home") || undefined,
  }),
  removalOptions: (options) => ({
    memoraxCodeHome: options.memoraxCodeHome,
    qoderHome: recordedRemovalHome(options, "qoder", "qoderHome"),
  }),
});
