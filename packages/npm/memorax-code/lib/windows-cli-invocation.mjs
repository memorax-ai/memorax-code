import { existsSync } from "node:fs";

export const { resolveWindowsCliInvocation, selectWindowsCommandCandidate } = await import(
  existsSync(new URL("./memorax-code-adapter-common/", import.meta.url))
    ? "./memorax-code-adapter-common/src/windows-cli-invocation.mjs"
    : "../../../ts/memorax-code-adapter-common/src/windows-cli-invocation.mjs"
);
