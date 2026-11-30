import { CLIENT_DESCRIPTORS, type ClientDescriptor } from "../../../memorax-code-adapter-common/src/clients/client-descriptors.mjs";
import { dshPackageRemoval } from "../clients/dsh/lifecycle.js";
import { resolveRemovalOptions } from "./adapter-participant.js";
import { ADAPTER_PARTICIPANTS } from "./adapter-participants.js";
import { withBackendLifecycleLock } from "./lock.js";
import type { AdapterRemovalReport, ClientPluginRemovalOptions } from "./participant.js";

export type { ClientPluginRemovalOptions } from "./participant.js";

const PACKAGE_REMOVERS = { ...ADAPTER_PARTICIPANTS, dsh: dshPackageRemoval };
type ClientId = ClientDescriptor["id"];
type PreparedRemoval<Id extends ClientId> = Awaited<ReturnType<(typeof PACKAGE_REMOVERS)[Id]["prepareRemove"]>>;
type PluginReports = {
  [Id in ClientId as `${Id}Plugin`]: Awaited<ReturnType<PreparedRemoval<Id>>> | ClientPluginRemovalFailure;
};

export type ClientPluginRemovalReport = PluginReports & {
  ok: boolean;
  action: "client-plugin-removal-cleanup";
};

type ClientPluginRemovalFailure = {
  ok: false;
  action: string;
  reason: "plugin_remove_failed";
  message: string;
};

type PluginEntry = readonly [`${ClientId}Plugin`, AdapterRemovalReport];

export async function prepareClientPluginRemovalCleanup(
  options: ClientPluginRemovalOptions = {},
): Promise<() => Promise<ClientPluginRemovalReport>> {
  const resolved = resolveRemovalOptions(options);
  const removals = await Promise.all(CLIENT_DESCRIPTORS.map(({ id }) => prepareRemoval(id, resolved)));
  return async () => {
    try {
      return await withBackendLifecycleLock({ home: resolved.memoraxCodeHome }, async () =>
        cleanupReport(await Promise.all(removals.map((remove) => remove()))));
    } catch (error) {
      const failure = removalFailure("client-plugin-removal-cleanup", error);
      return cleanupReport(CLIENT_DESCRIPTORS.map(({ id }) => [`${id}Plugin`, failure]));
    }
  };
}

async function prepareRemoval(id: ClientId, options: ClientPluginRemovalOptions): Promise<() => Promise<PluginEntry>> {
  const participant = PACKAGE_REMOVERS[id];
  let remove: () => Promise<AdapterRemovalReport>;
  try {
    remove = await participant.prepareRemove(options);
  } catch (error) {
    // The Backend can start even when one optional installer is unavailable.
    return async () => [`${id}Plugin`, removalFailure(participant.packageRemovalAction, error)];
  }
  return async () => {
    try {
      return [`${id}Plugin`, await remove()];
    } catch (error) {
      return [`${id}Plugin`, removalFailure(participant.packageRemovalAction, error)];
    }
  };
}

function cleanupReport(entries: PluginEntry[]): ClientPluginRemovalReport {
  return {
    ok: entries.every(([, report]) => report.ok),
    action: "client-plugin-removal-cleanup",
    // Both the prepared removals and lock failures supply one entry per descriptor.
    ...Object.fromEntries(entries) as PluginReports,
  };
}

function removalFailure(action: string, error: unknown): ClientPluginRemovalFailure {
  return {
    ok: false, action, reason: "plugin_remove_failed",
    message: error instanceof Error ? error.message : String(error),
  };
}
