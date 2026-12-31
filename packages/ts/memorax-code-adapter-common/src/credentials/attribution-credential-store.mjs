import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { withJsonFileLockAsync } from "../config-utils.mjs";
import { createLinuxSecretServiceBackend } from "./linux-secret-service.mjs";
import { createMacosKeychainBackend } from "./macos-keychain.mjs";
import { createWindowsDpapiBackend } from "./windows-dpapi.mjs";
import { secureCredentialBackendError } from "./secure-command.mjs";

const DOMAIN = "memorax-code:attribution-install:v1\0";
const CREDENTIAL_PATTERN = /^at1_[A-Za-z0-9_-]{43}$/;

export function attributionCredentialNamespace(installId) {
  if (typeof installId !== "string" || !/^[a-f0-9-]{36}$/i.test(installId)) throw new TypeError("Attribution installation ID is invalid");
  return createHash("sha256").update(DOMAIN).update(installId).digest("hex");
}

export function createAttributionCredentialStore(options = {}) {
  const rawHome = options.memoraxCodeHome ?? process.env.MEMORAX_CODE_HOME;
  if (typeof rawHome !== "string" || !rawHome.trim()) throw new TypeError("Attribution credential store requires a MemoraX Code home");
  const home = resolve(rawHome);
  const platform = options.platform ?? process.platform;
  const namespace = attributionCredentialNamespace(options.installId);
  const backendOptions = { ...(options.runtime ?? {}), namespace, environment: options.env ?? process.env };
  const backend = options.backend ?? (platform === "darwin" ? createMacosKeychainBackend(backendOptions)
    : platform === "linux" ? createLinuxSecretServiceBackend(backendOptions)
      : platform === "win32" ? createWindowsDpapiBackend(backendOptions)
        : unsupportedBackend());
  if (!["load", "save", "delete"].every((name) => typeof backend[name] === "function")) {
    throw secureCredentialBackendError("attribution-credential-store", "initialize", "backend_unavailable");
  }
  const lockPath = join(home, "runtime", "credentials", "attribution", namespace);
  const exclusive = (operation) => withJsonFileLockAsync(lockPath, operation, { signal: options.signal });
  return Object.freeze({
    async load() {
      return exclusive(async () => validateStored(await backend.load(), "load"));
    },
    async createIfAbsent(candidate) {
      if (typeof candidate !== "string" || !CREDENTIAL_PATTERN.test(candidate)) throw new TypeError("Attribution credential is invalid");
      return exclusive(async () => {
        const existing = validateStored(await backend.load(), "load");
        if (existing !== null) {
          options.signal?.throwIfAborted();
          options.beforeReuse?.();
          return Object.freeze({ credential: existing, created: false });
        }
        options.signal?.throwIfAborted();
        await options.beforeCreate?.();
        options.signal?.throwIfAborted();
        await backend.save(candidate);
        options.signal?.throwIfAborted();
        const stored = validateStored(await backend.load(), "save");
        if (stored !== candidate) throw secureCredentialBackendError("attribution-credential-store", "save", "storage_failed");
        return Object.freeze({ credential: stored, created: true });
      });
    },
    async delete() {
      return exclusive(async () => {
        options.signal?.throwIfAborted();
        const deleted = await backend.delete();
        options.signal?.throwIfAborted();
        if (typeof deleted !== "boolean" || await backend.load() !== null) throw secureCredentialBackendError("attribution-credential-store", "delete", "storage_failed");
        return Object.freeze({ deleted });
      });
    },
  });
}

function validateStored(value, operation) {
  if (value === null) return null;
  if (typeof value !== "string" || !CREDENTIAL_PATTERN.test(value)) throw secureCredentialBackendError("attribution-credential-store", operation, "invalid_response");
  return value;
}

function unsupportedBackend() {
  const fail = () => { throw secureCredentialBackendError("attribution-credential-store", "initialize", "backend_unavailable"); };
  return { load: fail, save: fail, delete: fail };
}
