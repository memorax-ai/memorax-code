import { createAdapterLifecycleParticipant, recordedRemovalHome } from "../../lifecycle/adapter-participant.js";
import { argValue } from "../../lifecycle/cli-args.js";
import { backendServiceHome } from "../../lifecycle/lock.js";

export const antigravityAdapterLifecycle = createAdapterLifecycleParticipant({
  id: "antigravity",
  removalKind: "adapter",
  async load() {
    const native = await import(new URL("../../../../memorax-code-antigravity-adapter/src/config.mjs", import.meta.url).href);
    return {
      status: native.readAntigravityAdapterStatus,
      enable: native.enableAntigravityAdapter,
      disable: native.disableAntigravityAdapter,
      remove: native.removeAntigravityAdapter,
    };
  },
  options: ({ argv, serviceOptions }) => ({
    memoraxCodeHome: backendServiceHome(serviceOptions),
    antigravityHome: argValue(argv, "--antigravity-home") || undefined,
  }),
  removalOptions: (options) => ({
    memoraxCodeHome: options.memoraxCodeHome,
    antigravityHome: recordedRemovalHome(options, "antigravity", "antigravityHome"),
  }),
});
