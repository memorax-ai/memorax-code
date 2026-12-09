import type { ClientDescriptor } from "../../../memorax-code-adapter-common/src/clients/client-descriptors.mjs";
import { claudeAdapterLifecycle } from "../clients/claude/lifecycle.js";
import { codeBuddyAdapterLifecycle, workBuddyAdapterLifecycle } from "../clients/codebuddy/lifecycle.js";
import { codexAdapterLifecycle } from "../clients/codex/lifecycle.js";
import { cursorAdapterLifecycle } from "../clients/cursor/lifecycle.js";
import { openCodeAdapterLifecycle } from "../clients/opencode/lifecycle.js";
import { qoderAdapterLifecycle } from "../clients/qoder/lifecycle.js";
import { antigravityAdapterLifecycle } from "../clients/antigravity/lifecycle.js";
import { piAdapterLifecycle } from "../clients/pi/lifecycle.js";
import { traeAdapterLifecycle } from "../clients/trae/lifecycle.js";
import type { AdapterLifecycleParticipant } from "./participant.js";

// DSH binds its mutation participant inside the native Profile lifecycle lock.
export const ADAPTER_PARTICIPANTS = {
  codex: codexAdapterLifecycle,
  claude: claudeAdapterLifecycle,
  opencode: openCodeAdapterLifecycle,
  codebuddy: codeBuddyAdapterLifecycle,
  workbuddy: workBuddyAdapterLifecycle,
  trae: traeAdapterLifecycle,
  cursor: cursorAdapterLifecycle,
  qoder: qoderAdapterLifecycle,
  antigravity: antigravityAdapterLifecycle,
  pi: piAdapterLifecycle,
} satisfies Record<Exclude<ClientDescriptor["id"], "dsh">, AdapterLifecycleParticipant<unknown>>;
