import { createAdapterLifecycleParticipant, recordedRemovalHome } from "../../lifecycle/adapter-participant.js";
import { argValue } from "../../lifecycle/cli-args.js";
import { backendServiceHome } from "../../lifecycle/lock.js";

export const piAdapterLifecycle = createAdapterLifecycleParticipant({
  id: "pi",
  removalKind: "adapter",
  async load() {
    const native = await import(new URL("../../../../memorax-code-pi-adapter/src/config.mjs", import.meta.url).href);
    return {
      status: native.readPiAdapterStatus,
      enable: native.enablePiAdapter,
      disable: native.disablePiAdapter,
      remove: native.removePiAdapter,
    };
  },
  options: ({ argv, serviceOptions }) => ({
    memoraxCodeHome: backendServiceHome(serviceOptions),
    piHome: argValue(argv, "--pi-home") || undefined,
  }),
  removalOptions: (options) => ({
    memoraxCodeHome: options.memoraxCodeHome,
    piHome: recordedRemovalHome(options, "pi", "piHome"),
  }),
});
