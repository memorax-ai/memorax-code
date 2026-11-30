import { existsSync } from "node:fs";

const packagedCommon = new URL("../memorax-code-adapter-common/src/", import.meta.url);
const commonRoot = existsSync(packagedCommon) ? packagedCommon : new URL("../../memorax-code-adapter-common/src/", import.meta.url);
const { createRuntimeObservation } = await import(new URL("hooks/runtime-observation.mjs", commonRoot).href);

export const {
  path: traeRuntimeObservationPath,
  read: readTraeRuntimeObservation,
  write: writeTraeRuntimeObservation,
} = createRuntimeObservation({ client: "trae", homeField: "traeHome" });
