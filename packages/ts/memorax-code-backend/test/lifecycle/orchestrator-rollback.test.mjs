import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claudeAdapterLifecycle } from "../../dist/clients/claude/lifecycle.js";
import { codexAdapterLifecycle } from "../../dist/clients/codex/lifecycle.js";
import { cursorAdapterLifecycle } from "../../dist/clients/cursor/lifecycle.js";
import { openCodeAdapterLifecycle } from "../../dist/clients/opencode/lifecycle.js";
import { traeAdapterLifecycle } from "../../dist/clients/trae/lifecycle.js";
import { writeActiveManagedClients } from "../../dist/lifecycle/active-clients.js";
import { stopBackendService } from "../../dist/lifecycle/backend/service.js";
import { collectMemoraxCodeStatus, startMemoraxCodeService, uninstallMemoraxCodeService } from "../../dist/lifecycle/orchestrator.js";
import { codeBuddyAdapterLifecycle, workBuddyAdapterLifecycle } from "../../dist/clients/codebuddy/lifecycle.js";
import { antigravityAdapterLifecycle } from "../../dist/clients/antigravity/lifecycle.js";
import { piAdapterLifecycle } from "../../dist/clients/pi/lifecycle.js";
import { enableAntigravityAdapter, readAntigravityAdapterStatus } from "../../../memorax-code-antigravity-adapter/src/config.mjs";
import { qoderAdapterLifecycle } from "../../dist/clients/qoder/lifecycle.js";
import { defaultMemoraxCodeCommand, enableTraeAdapter, readTraeAdapterStatus } from "../../../memorax-code-trae-adapter/src/config.mjs";
import { freePort } from "../support/helpers.mjs";

const participants = {
  codex: codexAdapterLifecycle,
  claude: claudeAdapterLifecycle,
  opencode: openCodeAdapterLifecycle,
  trae: traeAdapterLifecycle,
  cursor: cursorAdapterLifecycle,
};

for (const [failedClient, recoverySucceeds] of [["claude", true], ["claude", false], ["cursor", true], ["dsh", true]]) {
  test(`failed ${failedClient} preparation rolls back new integrations when Backend recovery ${recoverySucceeds ? "succeeds" : "fails"}`, async (t) => {
    const options = await serviceFixture(t);
    const events = [];
    writeActiveManagedClients(options.home, { codex: false, claude: false, dsh: false, opencode: true });
    for (const [id, participant] of Object.entries(participants)) {
      t.mock.method(participant, "status", async () => ({ ok: true, enabled: id === "opencode" }));
      t.mock.method(participant, "prepareEnable", async () => {
        events.push(`prepare:${id}`);
        if (id === failedClient && !recoverySucceeds) await preventBackendStart(options.home);
        return { ok: id !== failedClient, installed: true, enabled: true, action: "prepare", skipped: id === "trae" };
      });
      t.mock.method(participant, "disable", async () => {
        events.push(`disable:${id}`);
        return { ok: true, enabled: false, action: "disable" };
      });
    }
    const selected = Object.keys(participants);
    const dshHome = join(options.home, "isolated-dsh");
    if (failedClient === "dsh") {
      selected.push("dsh");
      await mkdir(dshHome);
      // A directory read fails during preparation, after DSH quiesces its inactive authority.
      await writeFile(join(dshHome, "profiles"), "unavailable profiles");
    }
    const result = await startMemoraxCodeService(options, ["--clients", selected.join(","), "--dsh-home", dshHome]);
    assert.equal(result.ok, false);
    const reason = `${failedClient}_adapter_enable_failed_backend_${recoverySucceeds ? "recovered" : "recovery_failed"}`;
    assert.equal(result.backend.reason, reason);
    assert.equal(result.backend.ok, recoverySucceeds, result.backend.error);
    if (failedClient === "claude") assert.equal(result.reason, reason);
    const rolledBack = ["cursor", "claude", "codex"].filter(id => id !== failedClient);
    assert.deepEqual(events, [
      ...Object.keys(participants).map(id => `prepare:${id}`),
      ...rolledBack.map(id => `disable:${id}`),
    ]);
    for (const id of rolledBack) assert.equal(result[`${id}Adapter`].enabled, false);
    assert.equal(result[`${failedClient}Adapter`].ok, false);
    assert.equal(result.opencodeAdapter.action, "prepare", "previously enabled integration stays active");
    assert.equal(result.traeAdapter.skipped, true);
    const marker = JSON.parse(await readFile(join(options.home, "runtime", "backend", "managed-clients.json"), "utf8"));
    for (const id of selected) assert.equal(marker[id], true, `cleanup scope retains ${id}`);
  });
}

test("consecutive preparation failures roll back only integrations enabled by each attempt", async (t) => {
  const options = await serviceFixture(t);
  const selected = {
    codex: codexAdapterLifecycle, claude: claudeAdapterLifecycle, opencode: openCodeAdapterLifecycle,
    codebuddy: codeBuddyAdapterLifecycle, workbuddy: workBuddyAdapterLifecycle,
    trae: traeAdapterLifecycle, cursor: cursorAdapterLifecycle, qoder: qoderAdapterLifecycle, antigravity: antigravityAdapterLifecycle, pi: piAdapterLifecycle,
  };
  const retained = ["claude", "opencode", "workbuddy", "qoder", "antigravity", "pi"];
  const enabled = new Set(retained);
  const attempts = [];
  const calls = [];
  for (const [id, participant] of Object.entries(selected)) {
    t.mock.method(participant, "status", async () => {
      calls.push(`status:${id}`);
      if (id === "claude") {
        if (attempts.length) throw new Error("status unavailable");
        return { ok: false, enabled: false };
      }
      if (id === "workbuddy") return { ok: true, enabled: false, state: { unreadable: true } };
      if (id === "qoder" || id === "antigravity") return { ok: true, enabled: false, state: { enabled: true, installPending: false } };
      return { ok: true, enabled: enabled.has(id) };
    });
    t.mock.method(participant, "prepareEnable", async () => {
      calls.push(`prepare:${id}`);
      if (id === "cursor") return { ok: false };
      if (id === "trae") return { ok: true, skipped: true };
      enabled.add(id);
      return { ok: true, enabled: true };
    });
    t.mock.method(participant, "disable", async () => {
      calls.push(`disable:${id}`);
      enabled.delete(id);
      return { ok: true, enabled: false };
    });
  }
  const ids = Object.keys(selected);
  writeActiveManagedClients(options.home, Object.fromEntries(ids.map(id => [id, enabled.has(id)])));
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    calls.length = 0;
    const result = await startMemoraxCodeService(options, ["--clients", ids.join(",")]);
    const marker = JSON.parse(await readFile(join(options.home, "runtime", "backend", "managed-clients.json"), "utf8"));
    attempts.push({ result, enabled: [...enabled], calls: [...calls], marker });
  }
  assert.deepEqual(attempts.map(attempt => attempt.enabled), [retained, retained]);
  for (const { result, calls, marker } of attempts) {
    assert.equal(result.ok, false);
    assert.equal(result.backend.reason, "cursor_adapter_enable_failed_backend_recovered");
    assert.deepEqual(calls, [
      ...ids.flatMap(id => [`status:${id}`, `prepare:${id}`]),
      "disable:codebuddy", "disable:codex",
    ]);
    for (const id of ids) assert.equal(marker[id], true);
  }
});

test("a later preparation failure preserves a refreshed Trae installation and reverses newly enabled clients", async (t) => {
  const options = await serviceFixture(t);
  const native = { memoraxCodeHome: options.home, traeHome: join(options.home, "trae") };
  const oldCommand = join(options.home, "previous-memorax-code.mjs");
  await writeFile(oldCommand, "// previous installation\n");
  const installed = await enableTraeAdapter({ ...native, memoraxCodeCommand: oldCommand });
  assert.equal(installed.enabled, true, installed.error);
  await rm(oldCommand);
  const stale = await readTraeAdapterStatus(native);
  assert.equal(stale.enabled, false);
  assert.equal(stale.traeHooks.configured, true);
  assert.equal(stale.traeSkills.ok, false);

  const rolledBack = [];
  for (const [id, participant] of [["codex", codexAdapterLifecycle], ["codebuddy", codeBuddyAdapterLifecycle], ["qoder", qoderAdapterLifecycle]]) {
    const before = id === "qoder" ? { enabled: true, installPending: true } : undefined;
    t.mock.method(participant, "status", async () => ({ ok: true, enabled: false, state: before }));
    t.mock.method(participant, "prepareEnable", async () => ({ ok: true, enabled: true }));
    t.mock.method(participant, "disable", async () => {
      rolledBack.push(id);
      return { ok: true, enabled: false };
    });
  }
  t.mock.method(cursorAdapterLifecycle, "status", async () => ({ ok: true, enabled: false }));
  t.mock.method(cursorAdapterLifecycle, "prepareEnable", async () => ({ ok: false }));
  const result = await startMemoraxCodeService(options, ["--clients=codex,codebuddy,trae,cursor,qoder", "--trae-home", native.traeHome]);
  assert.equal(result.backend.reason, "cursor_adapter_enable_failed_backend_recovered");
  const refreshed = await readTraeAdapterStatus(native);
  assert.equal(refreshed.enabled, true);
  assert.deepEqual(refreshed.state, { enabled: true, installPending: false });
  assert.equal(refreshed.traeSkills.ok, true);
  assert.equal(refreshed.traeHooks.configured, true);
  const metadata = JSON.parse(await readFile(join(refreshed.skillPath, ".memorax-code-package.json"), "utf8"));
  assert.equal(metadata.memoraxCodeCommand, defaultMemoraxCodeCommand());
  assert.deepEqual(rolledBack, ["qoder", "codebuddy", "codex"]);
});

test("two failed starts preserve a previously enabled Antigravity adapter even when its agent is missing", async (t) => {
  const options = await serviceFixture(t);
  const native = { memoraxCodeHome: options.home, antigravityHome: join(options.home, "antigravity") };
  assert.equal((await enableAntigravityAdapter(native)).enabled, true);
  t.mock.method(cursorAdapterLifecycle, "status", async () => ({ ok: true, enabled: false }));
  t.mock.method(cursorAdapterLifecycle, "prepareEnable", async () => ({ ok: false }));
  for (let attempt = 0; attempt < 2; attempt++) {
    await rm(join(native.antigravityHome, "plugins", "memorax-code", "agents", "memorax-repo-memory.md"));
    const stale = await readAntigravityAdapterStatus(native);
    assert.equal(stale.enabled, false);
    assert.deepEqual(stale.state, { enabled: true, installPending: false });
    const failure = await startMemoraxCodeService(options, ["--clients=cursor,antigravity", "--antigravity-home", native.antigravityHome]);
    assert.equal(failure.backend.reason, "cursor_adapter_enable_failed_backend_recovered");
    assert.equal(failure.antigravityAdapter.enabled, true);
    const refreshed = await readAntigravityAdapterStatus(native);
    assert.equal(refreshed.enabled, true);
    assert.equal(refreshed.antigravityRepoMemoryAgent.ok, true);
  }
});

test("Backend start failure disables Claude with the other prepared integrations", async (t) => {
  const options = await serviceFixture(t);
  const events = [];
  for (const [id, participant] of [["codex", codexAdapterLifecycle], ["claude", claudeAdapterLifecycle]]) {
    t.mock.method(participant, "status", async () => ({ ok: true, enabled: id === "claude" }));
    t.mock.method(participant, "prepareEnable", async () => {
      events.push(`prepare:${id}`);
      if (id === "claude") await preventBackendStart(options.home);
      return { ok: true, enabled: true };
    });
    t.mock.method(participant, "disable", async () => {
      events.push(`disable:${id}`);
      return { ok: true, enabled: false };
    });
  }
  const result = await startMemoraxCodeService(options, ["--clients", "codex,claude"]);
  assert.equal(result.ok, false);
  assert.equal(result.backend.ok, false);
  assert.equal(result.backend.stage, "read_state");
  assert.deepEqual(events, ["prepare:codex", "prepare:claude", "disable:codex", "disable:claude"]);
  assert.equal(result.codexAdapter.enabled, false);
  assert.equal(result.claudeAdapter.enabled, false);
});

test("Codex preparation failure stops before the middle group starts", async (t) => {
  const options = await serviceFixture(t);
  t.mock.method(codexAdapterLifecycle, "status", async () => ({ ok: true, enabled: false }));
  t.mock.method(codexAdapterLifecycle, "prepareEnable", async () => {
    await preventBackendStart(options.home);
    return { ok: false, action: "prepare" };
  });
  const claude = t.mock.method(claudeAdapterLifecycle, "prepareEnable", () => assert.fail("unexpected Claude preparation"));
  const result = await startMemoraxCodeService(options, ["--clients", "codex,claude"]);
  assert.equal(result.ok, false);
  assert.equal(result.backend.reason, "codex_adapter_enable_failed_backend_recovery_failed");
  assert.equal(result.codexAdapter.ok, false);
  assert.equal(Object.hasOwn(result, "claudeAdapter"), false);
  assert.equal(claude.mock.callCount(), 0);
});

test("uninstall preserves each client's removal report and excludes skipped DSH from removesPlugin", async (t) => {
  const options = await serviceFixture(t);
  const all = {
    ...participants, codebuddy: codeBuddyAdapterLifecycle, workbuddy: workBuddyAdapterLifecycle, qoder: qoderAdapterLifecycle, antigravity: antigravityAdapterLifecycle, pi: piAdapterLifecycle,
  };
  const calls = [];
  for (const [id, participant] of Object.entries(all)) {
    t.mock.method(participant, "disable", () => {
      calls.push(`disable:${id}`);
      return { ok: true, action: "disable" };
    });
    t.mock.method(participant, "remove", () => {
      calls.push(`remove:${id}`);
      return { ok: true, action: `remove:${id}` };
    });
  }
  const args = ["--no-npm-uninstall", "--dsh-home", join(options.home, "isolated-dsh")];
  const result = await uninstallMemoraxCodeService(options, ["--clients=all", ...args]);
  assert.equal(result.ok, true);
  assert.equal(result.npmPackageRemoval.reason, "disabled_by_flag");
  assert.equal(result.removesPlugin, true);
  const order = ["codex", "claude", "opencode", "codebuddy", "workbuddy", "trae", "cursor", "qoder", "antigravity", "pi"];
  assert.deepEqual(calls, ["disable", "remove"].flatMap(phase => order.map(id => `${phase}:${id}`)));
  for (const id of order) {
    const adapter = result[`${id}Adapter`];
    assert.equal(adapter.action, "disable");
    if (id === "claude" || id === "opencode") {
      assert.equal(adapter.pluginRemove.action, `remove:${id}`);
      assert.equal(result[`${id}Plugin`], undefined);
    } else {
      assert.equal(result[`${id}Plugin`].action, `remove:${id}`);
      assert.equal(adapter.pluginRemove, undefined);
    }
  }
  assert.equal(result.dshAdapter.skipped, true);
  assert.equal(result.dshPlugin, undefined);
  const dshOnly = await uninstallMemoraxCodeService(options, ["--clients=dsh", ...args]);
  assert.equal(dshOnly.ok, true);
  assert.equal(dshOnly.dshAdapter.skipped, true);
  assert.equal(dshOnly.removesPlugin, false);
});

test("status collects only the selected adapters in catalog order", async (t) => {
  const options = await serviceFixture(t);
  const calls = [];
  for (const [id, participant] of Object.entries({ cursor: cursorAdapterLifecycle, workbuddy: workBuddyAdapterLifecycle, claude: claudeAdapterLifecycle })) {
    t.mock.method(participant, "status", () => {
      calls.push(id);
      return { ok: true, installed: true, enabled: true, action: `status:${id}` };
    });
  }
  const status = await collectMemoraxCodeStatus(`http://127.0.0.1:${options.port}`, undefined, options, [
    "--clients=cursor,workbuddy,dsh,claude", "--dsh-home", join(options.home, "isolated-dsh"),
  ]);
  assert.deepEqual(calls, ["claude", "workbuddy", "cursor"]);
  assert.deepEqual(Object.keys(status).filter(key => key.endsWith("Adapter")), ["claudeAdapter", "dshAdapter", "workbuddyAdapter", "cursorAdapter"]);
  assert.equal(status.workbuddyAdapter.action, "status:workbuddy");
  assert.equal(status.dshAdapter.optional, undefined);
});

async function serviceFixture(t) {
  const home = await mkdtemp(join(tmpdir(), "memorax-start-rollback-"));
  const options = { home, host: "127.0.0.1", port: await freePort() };
  t.after(async () => {
    try { await stopBackendService(options); }
    finally { await rm(home, { recursive: true, force: true }); }
  });
  return options;
}

async function preventBackendStart(home) {
  await writeFile(join(home, "runtime", "backend", "backend.pid.json"), "{");
}
