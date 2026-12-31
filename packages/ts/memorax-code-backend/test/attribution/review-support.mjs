import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runAttributionCli } from "../../dist/attribution/cli.js";
import { createAttributionDelivery } from "../../dist/attribution/delivery.js";
import { drainAttributionQueue, readAttributionOutbox } from "../../dist/attribution/event-queue.js";
import { runMemoryCli } from "../../dist/memory/cli.js";
import { recordWorkBuddyActivation } from "../../../memorax-code-adapter-common/src/attribution/client.mjs";
import { readAttributionConsent, setAttributionConsent } from "../../../memorax-code-adapter-common/src/attribution/consent.mjs";
import { readAttributionQueue } from "../../../memorax-code-adapter-common/src/attribution/event-queue.mjs";
import { readAttributionInstall, workBuddyProfileKey, attributionInstallPath } from "../../../memorax-code-adapter-common/src/attribution/install-identity.mjs";
import { createAttributionCredentialStore } from "../../../memorax-code-adapter-common/src/credentials/attribution-credential-store.mjs";

const originalEnv = new WeakMap();
export const goodLink = "https://account.invalid/confirm/0123456789abcdef0123456789abcdef";
export async function until(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!await predicate()) {
    if (Date.now() >= deadline) assert.fail("condition not reached before deadline");
    await delay(10);
  }
}

export async function scenario(t, { enabled = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "attribution-review-"));
  const home = join(root, "state");
  const pluginRoot = join(root, "plugin");
  const runtime = join(home, "runtime", "attribution");
  const previous = process.env;
  if (!originalEnv.has(t)) originalEnv.set(t, previous);
  process.env = {
    ...previous, MEMORAX_CODE_HOME: home, MEMORAX_CODE_BACKEND_URL: "http://127.0.0.1:1",
    MEMORAX_CODE_BACKEND_TOKEN: "", MEMORAX_CODE_ATTRIBUTION_BASE_URL: "https://ingest.invalid",
    MEMORAX_CODE_ATTRIBUTION_PAIR_URL: "https://account.invalid/confirm/",
  };
  const active = [];
  t.after(async () => {
    for (const sender of active) await sender.close();
    process.env = originalEnv.get(t);
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(pluginRoot, ".codebuddy-plugin"), { recursive: true });
  await writeFile(join(pluginRoot, ".codebuddy-plugin/plugin.json"), JSON.stringify({ version: "0.1.25-preview.2" }));
  const options = { memoraxCodeHome: home };
  const vault = new Map();
  const calls = [];
  function driver(key) {
    return {
      async load() { return vault.get(key) ?? null; },
      async save(value) { vault.set(key, value); },
      async delete() { return vault.delete(key); },
    };
  }
  function profile(name = "a") {
    const workBuddyHome = join(root, name);
    const profileKey = workBuddyProfileKey(workBuddyHome);
    const file = attributionInstallPath(home, profileKey);
    const backend = driver(name);
    const config = { ...options, workBuddyHome, pluginRoot, profileKey, credentialBackend: backend };
    const read = () => readAttributionInstall(config);
    async function start(sessionId = "s") {
      await mkdir(workBuddyHome, { recursive: true });
      const result = await recordWorkBuddyActivation({ ...config, sessionId });
      if (!result.enabled) return result;
      const state = JSON.parse(await readFile(join(runtime, "session-bindings.json"), "utf8"));
      const entry = state.bindings.find((row) => row.profile_key === result.profileKey && row.session_id === sessionId);
      return {
        ...result,
        env: {
          MEMORAX_CODE_HOME: home, WORKBUDDY_HOME: workBuddyHome,
          MEMORAX_CODE_ATTRIBUTION_CLIENT: "workbuddy", MEMORAX_CODE_ATTRIBUTION_SESSION_ID: sessionId,
          MEMORAX_CODE_ATTRIBUTION_BINDING_ID: entry?.binding_id,
          MEMORAX_CODE_MEMORAX_ENDPOINT: "http://memory.invalid", MEMORAX_CODE_MEMORAX_API_KEY: "synthetic",
          MEMORAX_CODE_MEMORAX_USER_ID: "synthetic-user",
        },
      };
    }
    return { name, config, file, backend, profileKey, read, start };
  }
  const a = profile();
  const b = profile("b");
  const mapping = new Map();
  const store = ({ installId, signal }) => {
    const backend = mapping.get(installId);
    if (!backend) throw new Error("Missing mock driver for instance");
    return createAttributionCredentialStore({ ...options, signal, installId, backend });
  };
  for (const item of [a, b]) {
    const start = item.start;
    let grant;
    item.start = async (...args) => {
      const consent = readAttributionConsent(options);
      if (consent.enabled && grant && grant !== consent.generation && item.config.credentialBackend === item.backend) {
        item.backend = item.config.credentialBackend = driver(item.name + "-" + consent.generation);
      }
      if (consent.enabled) grant = consent.generation;
      const result = await start(...args);
      if (result.install) mapping.set(result.install.install_id, item.config.credentialBackend);
      return result;
    };
  }
  if (enabled) await setAttributionConsent(true, options);
  function sender(handler, factory = store, scheduling) {
    const result = createAttributionDelivery(home, async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ path: url.pathname, body });
      const answer = await handler?.(url.pathname, body, init);
      if (answer instanceof Response) return answer;
      return Response.json(answer ?? { ok: true, confirmed_event_ids: body.events?.map((e) => e.event_id), authorization_url: goodLink });
    }, factory, scheduling);
    active.push(result);
    return result;
  }
  async function send(handler) {
    const service = sender(handler);
    try { await service.drain(); } finally { await service.close(); }
  }
  const search = (env, respond = async () => [{ id: "hit" }]) => runMemoryCli(["search", "--query", "synthetic-search"], {
    cwd: root, env, fetchImpl: async () => Response.json({ success: true, data: { data: await respond() } }),
  });
  return {
    home, root, pluginRoot, runtime, options, a, b, calls, vault, search, send, sender, store,
    manage: (...args) => runAttributionCli(args, home), drain: () => drainAttributionQueue(home),
    shared: () => readAttributionQueue(options), outbox: () => readAttributionOutbox(home),
    consent: () => readAttributionConsent(options),
  };
}
