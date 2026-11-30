import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export function createRuntimeObservation({ client, homeField, plugin = false }) {
  const keys = ["version", "observedAt", homeField, ...(plugin ? ["client", "pluginVersion"] : ["runtimeDigest"])];

  function path(memoraxCodeHome, runtimeClient = client) {
    return join(memoraxCodeHome, "adapters", plugin ? runtimeClient : client, "runtime-observed.json");
  }

  async function write(options) {
    const { memoraxCodeHome, client: runtimeClient = client } = options;
    const record = {
      version: 1,
      ...(plugin ? { client: runtimeClient, pluginVersion: options.pluginVersion } : { runtimeDigest: options.runtimeDigest }),
      [homeField]: options[homeField],
      observedAt: new Date().toISOString(),
    };
    const destination = path(memoraxCodeHome, runtimeClient);
    const temporary = `${destination}.tmp-${process.pid}-${randomUUID()}`;
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
    return record;
  }

  async function read(memoraxCodeHome, runtimeClient = client) {
    try {
      const value = JSON.parse(await readFile(path(memoraxCodeHome, runtimeClient), "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)
        || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))
        || value.version !== 1 || !nonEmptyString(value[homeField])
        || typeof value.observedAt !== "string" || !Number.isFinite(Date.parse(value.observedAt))) return undefined;
      const validIdentity = plugin
        ? value.client === runtimeClient && nonEmptyString(value.pluginVersion)
        : typeof value.runtimeDigest === "string" && /^[a-f0-9]{64}$/.test(value.runtimeDigest);
      return validIdentity ? value : undefined;
    } catch {
      return undefined;
    }
  }

  return { path, write, read };
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}
