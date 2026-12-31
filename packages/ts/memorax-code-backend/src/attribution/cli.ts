import { statSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { AttributionGrantCommittedError, AttributionGrantNotReleasedError, AttributionGrantUncertainError, readAttributionConsent, setAttributionConsent, withAttributionConsentLock } from "../../../memorax-code-adapter-common/src/attribution/consent.mjs";
import { firstUseJournalIssues, pendingFirstUseCount } from "../../../memorax-code-adapter-common/src/attribution/first-use-intent.mjs";
import { conflictingEventIds, readAttributionQueue } from "../../../memorax-code-adapter-common/src/attribution/event-queue.mjs";
import { wakeAttributionBackend } from "../../../memorax-code-adapter-common/src/attribution/client.mjs";
import { inspectAttributionOutbox, readAttributionOutbox } from "./event-queue.js";
import { attributionTemporaryCount, disableAttribution, queueRevocations, withdrawalStatus } from "./revocations.js";
import { defaultWorkBuddyHome } from "../../../memorax-code-adapter-common/src/clients/codebuddy-command.mjs";
import { attributionProfileKeys, isOwnedInstall, readAttributionInstall, workBuddyProfileKey } from "../../../memorax-code-adapter-common/src/attribution/install-identity.mjs";
import { localBackendRecoveryArguments, resolveBackendConnection } from "../../../memorax-code-adapter-common/src/backend-connection.mjs";
import { postBackendCommand } from "../../../memorax-code-adapter-common/src/backend-command.mjs";
import { argValue, hasOption } from "../lifecycle/cli-args.js";
import { pairingIdentity } from "./delivery.js";
import { pairingLink } from "../config/attribution-env.js";
import { isInstallId } from "../../../memorax-code-adapter-common/src/attribution/state.mjs";

async function status(home: string) {
  // An absent home is an uninitialized installation. A non-directory or
  // inaccessible ancestor is a command error, even in fail-closed mode.
  try {
    if (!statSync(home).isDirectory()) throw new Error("Invalid attribution home");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Attribution home unavailable");
  }
  // Follow the transfer/withdrawal lock order. Do not repair any state or
  // open the credential store while observing a single grant generation.
  return withAttributionConsentLock({ memoraxCodeHome: home }, () => readStatus(home));
}

async function readStatus(home: string) {
  const consent = readAttributionConsent({ memoraxCodeHome: home });
  const pending = new Set<string>();
  let pendingEvents: number | null = null;
  let registrationUnconfirmed = 0;
  let initializing = 0;
  let unresolvedBatches = 0;
  try {
    const outbox = await readAttributionOutbox(home);
    if (consent.enabled) unresolvedBatches = (await inspectAttributionOutbox(home, outbox)).unresolved;
    const shared = await readAttributionQueue({ memoraxCodeHome: home });
    if (consent.enabled) unresolvedBatches += (await inspectAttributionOutbox(home, shared, "shared")).unresolved;
    const events = [...outbox.events, ...shared.events];
    const known = new Set<string>();
    if (consent.enabled) {
      const keys = attributionProfileKeys(home);
      if (consent.instances?.some((entry) => !keys.includes(entry.profile_key))) throw new Error("Missing profile");
      for (const profileKey of keys) {
        const install = readAttributionInstall({ memoraxCodeHome: home, profileKey });
        const claimed = consent.instances?.some((row) => row.profile_key === profileKey);
        if (!claimed && (!install || install.installation_status === "retired")) continue;
        if (!install || !isOwnedInstall(consent, install)) throw new Error("Unverified attribution profile");
        if (install.installation_status === "registration_pending") registrationUnconfirmed++;
        if (install.installation_status === "initializing") initializing++;
        for (const marker of [install.activated, install.used]) {
          if (!marker) continue;
          known.add(marker.event_id);
          if (marker.delivery_state !== "confirmed") pending.add(marker.event_id);
        }
      }
    }
    for (const event of events) {
      if (!isInstallId(event?.event_id) || consent.enabled && !known.has(event.event_id)) {
        throw new Error("Unverified queued event");
      }
      pending.add(event.event_id);
    }
    if (conflictingEventIds(home, events).size) throw new Error("Conflicting queued events");
    pendingEvents = pending.size;
  } catch {
    // A damaged marker may be the last evidence of an already confirmed
    // first use. Keep it observable even after both queues were emptied.
    if (consent.enabled && !unresolvedBatches) unresolvedBatches = 1;
  }
  const journalIssues = firstUseJournalIssues(home, consent);
  const pendingFirstUses = pendingFirstUseCount(home, consent);
  const unknownFirstUses = pendingFirstUses === null;
  const temporaryRecords = attributionTemporaryCount(home);
  const withdrawal = withdrawalStatus(home, consent);
  return {
    enabled: consent.enabled, generation: consent.generation, pendingEvents,
    registrationUnconfirmed: pendingEvents === null ? null : registrationUnconfirmed,
    initializing: pendingEvents === null ? null : initializing,
    ...withdrawal, unresolvedRecords: withdrawal.unresolvedRecords + unresolvedBatches + journalIssues + (unknownFirstUses && journalIssues === 0 ? 1 : 0),
    temporaryRecords, pendingFirstUses,
    recoveryPending: !!consent.recovery_pending || unknownFirstUses, grantPending: !!consent.grant_pending,
    cleanupPending: withdrawal.cleanupPending || unknownFirstUses || journalIssues > 0 || temporaryRecords !== 0 || !consent.enabled && (pendingEvents !== 0 || !!consent.recovery_pending),
    credentialIssues: consent.credential_issues?.length ?? 0,
    credentialIssueTypes: [...new Set(consent.credential_issues?.map((entry) => entry.reason))],
  };
}

const attributionUsage = "Usage: memorax-code attribution [status|enable [--yes]|disable|pair [--workbuddy-home DIR]] [--home DIR]";

function attributionAction(args: readonly string[]): string | undefined {
  const positional: string[] = [];
  const options = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) { positional.push(arg); continue; }
    const separator = arg.indexOf("=");
    const name = separator < 0 ? arg : arg.slice(0, separator);
    if (options.has(name)) return undefined;
    options.add(name);
    if (name === "--yes") {
      if (separator >= 0) return undefined;
    } else if (name === "--home" || name === "--workbuddy-home") {
      const value = separator < 0 ? args[++i] : arg.slice(separator + 1);
      if (!value?.trim() || value.startsWith("-")) return undefined;
    } else return undefined;
  }
  if (positional.length > 1) return undefined;
  const action = positional[0] ?? "status";
  if (!["status", "enable", "disable", "pair"].includes(action)) return undefined;
  if (options.has("--yes") && action !== "enable") return undefined;
  if (options.has("--workbuddy-home") && action !== "pair") return undefined;
  return action;
}

export async function runAttributionCli(args: readonly string[], home: string): Promise<Readonly<Record<string, unknown>>> {
  const action = attributionAction(args);
  if (!action) return { ok: false, error: attributionUsage };
  if (action === "status") {
    try { return { ok: true, action, ...await status(home) }; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "JSON_FILE_LOCK_TIMEOUT") throw error;
      return { ok: false, action, changing: true, enabled: null, generation: null,
        pendingEvents: null, pendingFirstUses: null, pendingRevocations: null, registrationUnconfirmed: null, initializing: null,
        unresolvedRecords: null, cleanupPending: null, error: "Attribution is changing. Retry status." };
    }
  }
  if (action === "enable") {
    const accepted = args.includes("--yes") || await confirmEnable();
    if (!accepted) {
      const { enabled, generation } = readAttributionConsent({ memoraxCodeHome: home });
      return { ok: false, action, enabled, generation, error: "Attribution consent was not granted" };
    }
    await queueRevocations(home);
    let consent;
    try {
      consent = await setAttributionConsent(true, { memoraxCodeHome: home });
    } catch (error) {
      if (error instanceof AttributionGrantCommittedError) {
        return { ok: false, action, enabled: true, generation: error.generation, grantCommitted: true,
          error: "Consent is active. A storage operation failed after publication. Check status or disable collection." };
      }
      if (error instanceof AttributionGrantNotReleasedError) {
        return { ok: false, action, enabled: false, grantCommitted: false,
          error: "Consent was not released. Check storage and retry the opt-in." };
      }
      if (!(error instanceof AttributionGrantUncertainError)) throw error;
      return { ok: false, action, enabled: null, grantUncertain: true,
        error: "Storage could not verify the outcome. Collection may be active. Check status or disable collection before retrying." };
    }
    await wakeAttributionBackend(home);
    return { ok: true, action, enabled: consent.enabled, generation: consent.generation ?? 0 };
  }
  if (action === "disable") {
    const { installIds } = await disableAttribution(home);
    await wakeAttributionBackend(home);
    return { ok: true, action, ...await status(home), retiredInstallations: installIds.length };
  }
  if (action === "pair") {
    const configured = argValue(args, "--workbuddy-home");
    if (hasOption(args, "--workbuddy-home") && (!configured?.trim() || configured.startsWith("--"))) {
      throw new Error("--workbuddy-home requires a directory");
    }
    const profileKey = workBuddyProfileKey(configured ?? defaultWorkBuddyHome());
    const { proof } = pairingIdentity(home, profileKey);
    const connection = resolveBackendConnection({ memoraxCodeHome: home });
    if (!connection.token || localBackendRecoveryArguments(connection) === undefined) {
      throw new Error("Pairing requires a local Backend with a token");
    }
    const response = await postBackendCommand({
      connection, path: "/attribution/pair", body: { version: 1, profile_key: profileKey, expected: proof },
      timeoutMs: 15_000, redirect: "error", memoraxCodeHome: home,
    });
    if (!response.ok) throw new Error("Pairing unavailable. Check consent, WorkBuddy activation and Backend configuration.");
    const result = await response.json() as { ok?: boolean; authorization_url?: string };
    if (result.ok !== true || pairingIdentity(home, profileKey).proof !== proof) throw new Error("Pairing context changed");
    return { ok: true, action, authorization_url: pairingLink(result.authorization_url) };
  }
  throw new Error("Unknown attribution command. Use status, enable, disable or pair.");
}

async function confirmEnable(): Promise<boolean> {
  if (!stdin.isTTY || !stdout.isTTY) return false;
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await terminal.question(
      "Enable anonymous attribution for every WorkBuddy profile sharing this MemoraX Code home? "
      + "The plugin stores an installation ID, source, first version, event IDs, activation/use names and times, "
      + "and local session bindings. Only installation and event data (user_id null) go to the configured HTTPS service. "
      + "A legacy migration leaves a local one-time digest after withdrawal to prevent duplicate claims. "
      + "Run memorax-code attribution disable to stop and queue withdrawal. [y/N] ",
    );
    return ["y", "yes"].includes(answer.trim().toLowerCase());
  } finally { terminal.close(); }
}
