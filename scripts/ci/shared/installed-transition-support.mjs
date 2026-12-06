import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { CLIENTS, alive, readJson, readProcessInventory, requireCheck, assertNoOwnedProcesses, assertPortFree, terminate, waitForExit } from "./isolated-process-support.mjs";
import { downloadNpm } from "./npm-download.mjs";
import { downloadNativeClient } from "./native-client-download.mjs";
import { NPM_CLIENTS } from "./ci-evidence.mjs";
import { verifyBackendReplacementState } from "./backend-replacement-assertions.mjs";
import { removeNativeFixture } from "./native-profile.mjs";

// These fixtures own the isolated installation and their spawned processes.
// Product lifecycle commands own only Backend/adapter/transition shutdown.
export async function installTransitionClient(context, { client, clientVersion }, env = process.env) {
  requireCheck(/^sha512-[A-Za-z0-9+/]{86}==$/.test(env.CLIENT_INTEGRITY ?? "")
    && /^[a-f0-9]{40}$/.test(env.CLIENT_SHASUM ?? ""), "TRANSITION_CLIENT_SOURCE_MISSING");
  const tarball = await downloadNativeClient(client, clientVersion, join(context.root, "client.tgz"),
    { integrity: env.CLIENT_INTEGRITY, shasum: env.CLIENT_SHASUM });
  await downloadNpm(["install", "--global", "--prefix", context.prefix, "--no-audit", "--no-fund", tarball],
    { env: context.env, cwd: context.workspace, start: context.start, operation: "transition-client", summaryPath: context.summaryPath });
  delete context.env[`MEMORAX_CODE_SKIP_${client.toUpperCase()}_ADAPTER_INSTALL`];
  if (client === "codex") delete context.env.MEMORAX_CODE_SKIP_CODEX_PLUGIN_INSTALL;
  context.env.PATH = join(context.prefix, process.platform === "win32" ? "" : "bin") + delimiter + context.env.PATH;
  context.env[`MEMORAX_CODE_${client.toUpperCase()}_COMMAND`] = process.platform === "win32" && client === "opencode"
    ? join(context.prefix, "node_modules/opencode-ai/bin/opencode.exe")
    : join(context.prefix, process.platform === "win32" ? `${client}.cmd` : `bin/${client}`);
  context.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  context.env.DISABLE_AUTOUPDATER = "1";
}
export async function verifyTransitionClient(context, { client, clientVersion }) {
  const manifest = await readJson(join(context.prefix, process.platform === "win32" ? "node_modules" : "lib/node_modules", NPM_CLIENTS[client], "package.json"));
  requireCheck(manifest.name === NPM_CLIENTS[client] && manifest.version === clientVersion, "TRANSITION_CLIENT_VERSION_MISMATCH");
  const { resolveWindowsCliInvocation } = await import(pathToFileURL(join(context.packageRoot, "lib/windows-cli-invocation.mjs")));
  const invocation = resolveWindowsCliInvocation(context.env[`MEMORAX_CODE_${client.toUpperCase()}_COMMAND`], ["--version"], { env: context.env });
  const result = await context.run(invocation.command, invocation.args);
  const versions = result.stdout.match(/(?<![\w.+-])\d+\.\d+\.\d+(?![\w.+-])/g);
  requireCheck(versions?.length === 1 && versions[0] === clientVersion, "TRANSITION_CLIENT_VERSION_MISMATCH");
  return versions[0];
}
export async function setupTransition(context, { client }) {
  await mkdir(context.env.MEMORAX_CODE_HOME, { recursive: true });
  const config = `[clients]\n${CLIENTS.map((name) => `${name} = ${name === client}`).join("\n")}\n[jev]\nenabled = false\napi_key = ""\n`;
  await writeFile(join(context.env.MEMORAX_CODE_HOME, "config.toml"), config, { mode: 0o600 });
  const key = `sk_${"U".repeat(43)}`;
  await context.product(["setup", "--existing-account", "--non-interactive"], { input: `${key}\n`, timeoutMs: 180000 });
  requireCheck((await readFile(join(context.env.MEMORAX_CODE_HOME, "config.toml"), "utf8")).includes(key), "TRANSITION_ACCOUNT_NOT_SAVED");
  return readyTransition(context, client);
}
export async function readyTransition(context, client) {
  const status = JSON.parse((await context.product(["status", "--clients", client ?? "none", "--json"])).stdout);
  requireCheck(status.ok === true && status.backend?.ok === true, "TRANSITION_BACKEND_NOT_READY");
  if (client) requireCheck(status[`${client}Adapter`]?.ok === true && status[`${client}Adapter`]?.enabled === true,
    "TRANSITION_CLIENT_NOT_READY");
  const state = await readJson(context.statePath());
  requireCheck(Number.isSafeInteger(state.pid) && state.pid > 1 && typeof state.instanceId === "string"
    && state.instanceId.trim().length > 0, "TRANSITION_BACKEND_IDENTITY_MISSING");
  context.pids.add(state.pid);
  return state;
}
export async function preservedState(context) {
  const memory = join(context.env.MEMORAX_CODE_HOME, "personal-memory", "synthetic.md");
  await mkdir(join(context.env.MEMORAX_CODE_HOME, "personal-memory"), { recursive: true });
  await writeFile(memory, "Synthetic retained personal memory.\n", { mode: 0o600 });
  return { config: await readFile(join(context.env.MEMORAX_CODE_HOME, "config.toml")), memory: await readFile(memory), memoryPath: memory };
}
export async function verifyTransitionReplacement(context, options, before, saved) {
  assert.equal((await readJson(join(context.packageRoot, "package.json"))).version, options.expectedVersion);
  const after = await readJson(context.statePath()); context.pids.add(after.pid);
  if (before.pid !== after.pid) await waitForExit(before.pid);
  await verifyBackendReplacementState(before, { readAfter: async () => after, expectedUrl: `http://127.0.0.1:${context.port}` });
  await assertPreservedState(context, saved);
  requireCheck(!existsSync(join(context.env.MEMORAX_CODE_HOME, "runtime/install/package-transition.json")), "UPGRADE_TRANSITION_NOT_CLEARED");
  const status = JSON.parse((await context.product(["status", "--clients", options.client ?? "none", "--json"])).stdout);
  requireCheck(status.ok === true && status.backend?.ok === true, "UPGRADE_CANDIDATE_NOT_READY");
  if (options.client) {
    const folder = join(context.packageRoot, "lib", `memorax-code-${options.client}-adapter`);
    // The installed candidate's own status reader checks the real registration,
    // loader digest and materialized Hook generation, not just an npm manifest.
    requireCheck(status[`${options.client}Adapter`]?.ok === true && status[`${options.client}Adapter`]?.enabled === true, "UPGRADE_CLIENT_REGISTRATION_NOT_READY");
    requireCheck(existsSync(folder), "UPGRADE_ADAPTER_MISSING");
    if (options.client === "codex" || options.client === "claude") {
      const skills = status[`${options.client}Adapter`][`${options.client}Skills`];
      requireCheck(typeof skills?.rootPath === "string", "UPGRADE_SKILL_ROOT_MISSING");
      const installed = await readJson(join(skills.rootPath, "..", `.${options.client}-plugin`, "plugin.json"));
      assert.equal(installed.name, `memorax-code-${options.client}-adapter`);
      const { readCurrentClientHookRuntime } = await import(pathToFileURL(join(context.packageRoot,
        "lib/memorax-code-adapter-common/src/hooks/hook-runtime-generation.mjs")).href);
      const hookRuntime = readCurrentClientHookRuntime(context.env.MEMORAX_CODE_HOME);
      assert.equal(hookRuntime.status, "valid", "UPGRADE_HOOK_RUNTIME_MISSING");
      assert.equal(hookRuntime.record.packageVersion, options.expectedVersion);
      // Codex updates delegate through the durable Hook runtime generation while keeping the trusted plugin shell intact.
      if (options.client === "claude") assert.equal(installed.version, options.expectedVersion);
      else requireCheck(typeof installed.version === "string" && installed.version.trim().length > 0, "UPGRADE_CODEX_PLUGIN_VERSION_MISSING");
    } else if (options.client === "opencode") {
      const state = await readJson(join(context.env.MEMORAX_CODE_HOME, "adapters/opencode/state.json"));
      assert.equal(state.pluginSourceSha256, createHash("sha256").update(await readFile(state.pluginSourcePath)).digest("hex"));
    } else {
      const installed = await readJson(join(context.env.CODEBUDDY_HOME, "plugins/cache/memorax-code-local/memorax-code-codebuddy-adapter",
        options.expectedVersion, ".codebuddy-plugin/plugin.json"));
      assert.equal(installed.version, options.expectedVersion);
    }
  }
}
export async function assertPreservedState(context, saved) {
  assert.deepEqual(await readFile(join(context.env.MEMORAX_CODE_HOME, "config.toml")), saved.config);
  assert.deepEqual(await readFile(saved.memoryPath), saved.memory);
}
async function terminateFixtureBackend(context, recorded) {
  const current = existsSync(context.statePath()) ? await readJson(context.statePath()) : recorded;
  if (!current) return;
  requireCheck(current.version === 1 && Number.isSafeInteger(current.pid) && current.pid > 1 && current.pid !== process.pid
    && /^[A-Za-z0-9_-]+$/.test(current.instanceId ?? "") && current.url === `http://127.0.0.1:${context.port}`,
  "TRANSITION_CLEANUP_IDENTITY_INVALID");
  if (recorded) requireCheck(current.pid === recorded.pid && current.instanceId === recorded.instanceId,
    "TRANSITION_CLEANUP_IDENTITY_CHANGED");
  if (!alive(current.pid)) return;
  const escape = (value) => value.replaceAll("\\", "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const nodes = [...new Set([process.execPath, realpathSync(process.execPath)])];
  const prefixes = [...new Set([context.prefix, realpathSync(context.prefix)])];
  // A PID file alone is not signal authority. Match the installed Backend
  // entrypoint inside this fixture and its exact instance marker on every signal.
  const commands = nodes.flatMap((node) => prefixes.map((prefix) => new RegExp(
    `^"?${escape(node)}"?\\s+"?${escape(prefix)}/.*?/memorax-code-backend/dist/service-entrypoint\\.js"?\\s+--memorax-code-backend-instance(?:=|\\s+)${escape(current.instanceId)}(?:\\s|$)`,
    process.platform === "win32" ? "i" : "")));
  const assertOwned = async () => {
    const state = existsSync(context.statePath()) ? await readJson(context.statePath()) : current;
    requireCheck(state.pid === current.pid && state.instanceId === current.instanceId, "TRANSITION_CLEANUP_IDENTITY_CHANGED");
    const record = (await readProcessInventory(context)).find((item) => item.pid === current.pid);
    if (!record && !alive(current.pid)) return false;
    const instance = record?.command.match(/(?:^|\s)--memorax-code-backend-instance(?:=|\s+)([A-Za-z0-9_-]+)(?:\s|$)/)?.[1];
    requireCheck(instance === current.instanceId && commands.some((command) => command.test(record.command.replaceAll("\\", "/"))),
      "TRANSITION_CLEANUP_PROCESS_NOT_OWNED");
    return true;
  };
  if (!await assertOwned()) return;
  if (process.platform === "win32") {
    await context.run(join(context.env.SystemRoot, "System32/taskkill.exe"), ["/PID", String(current.pid), "/T", "/F"], { timeoutMs: 20000 });
  } else {
    try { process.kill(current.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    try { await waitForExit(current.pid, 2000); } catch {
      if (await assertOwned()) try { process.kill(current.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  }
  await waitForExit(current.pid);
}
export async function cleanupTransition(context, { client, ephemeral = false, env = process.env } = {}) {
  const errors = []; let before, processesClean = true;
  try {
    before = existsSync(context.statePath()) ? await readJson(context.statePath()) : null;
    if (existsSync(context.entrypoint)) {
      const stopped = JSON.parse((await context.product(["stop", "--clients", client ?? "none", "--json"], { timeoutMs: 90000 })).stdout);
      requireCheck(stopped.ok === true, "TRANSITION_CLEANUP_STOP_FAILED");
    } else requireCheck(before === null, "TRANSITION_CLEANUP_ENTRYPOINT_MISSING");
    if (before) await waitForExit(before.pid);
    requireCheck(!existsSync(context.statePath()), "TRANSITION_CLEANUP_STATE_RETAINED");
  } catch {
    errors.push("stop");
    try { await terminateFixtureBackend(context, before); }
    catch { processesClean = false; errors.push("backend_identity_cleanup"); }
  }
  for (const child of context.children) try { await terminate(child); } catch { processesClean = false; errors.push("process"); }
  try { await assertNoOwnedProcesses(context); } catch { processesClean = false; errors.push("process_inventory"); }
  for (const port of context.ports) try { await assertPortFree(port); } catch { processesClean = false; errors.push("port"); }
  // Preserve PID/identity records and diagnostics until all owned processes and
  // listeners are confirmed gone, even if product shutdown itself failed.
  if (processesClean) {
    try { await removeNativeFixture(context.root, { profile: ephemeral && !errors.length ? "probe" : "full", env }); }
    catch { errors.push("directory"); }
  }
  return errors.length === 0;
}
