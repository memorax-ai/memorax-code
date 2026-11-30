import { createAdapterLifecycleParticipant, recordedRemovalHome } from "../../lifecycle/adapter-participant.js";
import { argValue } from "../../lifecycle/cli-args.js";
import { backendServiceHome } from "../../lifecycle/lock.js";

export const cursorAdapterLifecycle = createAdapterLifecycleParticipant({
  id: "cursor",
  removalKind: "adapter",
  async load() {
    const native = await import(new URL("../../../../memorax-code-cursor-adapter/src/config.mjs", import.meta.url).href);
    return {
      status: native.readCursorAdapterStatus,
      enable: native.enableCursorAdapter,
      disable: native.disableCursorAdapter,
      remove: native.removeCursorAdapterInstallation,
    };
  },
  options: ({ argv, serviceOptions }) => ({
    memoraxCodeHome: backendServiceHome(serviceOptions),
    cursorHome: argValue(argv, "--cursor-home") || undefined,
  }),
  removalOptions: (options) => ({
    memoraxCodeHome: options.memoraxCodeHome,
    cursorHome: recordedRemovalHome(options, "cursor", "cursorHome"),
  }),
});
