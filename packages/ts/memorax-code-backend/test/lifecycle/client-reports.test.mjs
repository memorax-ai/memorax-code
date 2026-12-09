import { join } from "node:path";
import { tmpdir } from "node:os";
import { diagnoseLifecycleReport, clientDeploymentDiagnosticLines } from "../../dist/lifecycle/cli-diagnostics.js";
import assert from "node:assert/strict";
import { readdir, readFile, mkdtemp, rm } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { CLIENT_DESCRIPTORS } from "../../../memorax-code-adapter-common/src/clients/client-descriptors.mjs";
import {
  LIFECYCLE_CLIENTS,
  isAdapterReady,
  lifecycleAdapterReports,
  summarizeAdapterReport,
} from "../../dist/lifecycle/client-reports.js";

const clients = [
  { id: "codex", name: "Codex", reportKey: "codexAdapter", skillKey: "codexSkills" },
  { id: "claude", name: "Claude Code", reportKey: "claudeAdapter", skillKey: "claudeSkills" },
  { id: "dsh", name: "DSH", reportKey: "dshAdapter" },
  { id: "opencode", name: "OpenCode", reportKey: "opencodeAdapter", skillKey: "opencodeSkills" },
  { id: "codebuddy", name: "CodeBuddy CLI", reportKey: "codebuddyAdapter", skillKey: "codebuddySkills", hookKey: "codebuddyHooks" },
  { id: "workbuddy", name: "WorkBuddy", reportKey: "workbuddyAdapter", skillKey: "codebuddySkills", hookKey: "codebuddyHooks" },
  { id: "trae", name: "Trae", reportKey: "traeAdapter", skillKey: "traeSkills", hookKey: "traeHooks" },
  { id: "cursor", name: "Cursor", reportKey: "cursorAdapter", skillKey: "cursorSkills", hookKey: "cursorHooks" },
  { id: "qoder", name: "Qoder", reportKey: "qoderAdapter", skillKey: "qoderSkills", hookKey: "qoderHooks" },
  { id: "antigravity", name: "Antigravity", reportKey: "antigravityAdapter", skillKey: "antigravitySkills", hookKey: "antigravityHooks" },
  { id: "pi", name: "Pi", reportKey: "piAdapter", skillKey: "piSkills", hookKey: "piExtension" },
];

function installedAdapter(client) {
  return {
    ok: true,
    installed: true,
    enabled: true,
    integration: "plugin",
    backendUrlMatches: true,
    ...(client.skillKey ? { [client.skillKey]: { ok: true, status: "installed" } } : {}),
    ...(client.hookKey ? { [client.hookKey]: { ok: true, status: "unverified", configured: true, runtimeObserved: false } } : {}),
  };
}

test("the declared client descriptor tuple matches each runtime identity and display name", () => {
  const path = fileURLToPath(new URL("../../../memorax-code-adapter-common/src/clients/client-descriptors.d.mts", import.meta.url));
  const program = ts.createProgram([path], { types: [], lib: ["lib.es5.d.ts"] });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(path);
  const symbol = checker.getExportsOfModule(checker.getSymbolAtLocation(source))
    .find((entry) => entry.name === "CLIENT_DESCRIPTORS");
  const tuple = checker.getTypeOfSymbolAtLocation(symbol, source);
  assert.ok(checker.isTupleType(tuple));
  const rows = checker.getTypeArguments(tuple).map((row) => Object.fromEntries(row.getProperties().map((field) => [
    field.name, checker.getTypeOfSymbolAtLocation(field, source).value,
  ])));
  assert.deepEqual(rows, CLIENT_DESCRIPTORS);
});

test("lifecycle client catalog covers every Backend client without duplicate report keys", async () => {
  assert.equal(new Set(LIFECYCLE_CLIENTS.map(({ reportKey }) => reportKey)).size, LIFECYCLE_CLIENTS.length);
  assert.equal(LIFECYCLE_CLIENTS.every(({ name }) => typeof name === "string" && name.length > 0), true);
  const entries = await readdir(new URL("../../src/clients/", import.meta.url), { withFileTypes: true });
  assert.deepEqual(
    // WorkBuddy shares the native CodeBuddy implementation, not its identity.
    [...new Set(LIFECYCLE_CLIENTS.map(({ id }) => id === "workbuddy" ? "codebuddy" : id))].sort(),
    entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(),
  );
});

test("lifecycle reports include only present clients in catalog order and retain raw reports", () => {
  const trae = Object.freeze({ ok: false, reason: "not-installed", globalHooksActivationRequired: true });
  const codex = Object.freeze({ ok: true, installed: true });
  const dsh = Object.freeze({ optional: true, skipped: true, reason: "not-detected" });
  const raw = Object.freeze({ traeAdapter: trae, unknownAdapter: {}, codexAdapter: codex, claudeAdapter: undefined, dshAdapter: dsh });
  const before = JSON.stringify(raw);
  const selected = lifecycleAdapterReports(raw);
  assert.deepEqual(selected.map(({ client }) => client.id), ["codex", "dsh", "trae"]);
  assert.equal(selected[0].report, codex);
  assert.equal(selected[1].report, dsh);
  assert.equal(selected[2].report, trae);
  assert.equal(JSON.stringify(raw), before);
  assert.deepEqual(lifecycleAdapterReports({}), []);
});

for (const client of clients) {
  test(`${client.name} report summary preserves readiness and native status fields`, () => {
    const raw = installedAdapter(client);
    const before = structuredClone(raw);
    const summary = summarizeAdapterReport(raw);
    assert.equal(summary.ready, true);
    assert.equal(summary.installed, true);
    assert.equal(summary.enabled, true);
    assert.equal(isAdapterReady(raw), true);
    assert.equal(summary.integration, "plugin");
    assert.equal(summary.skillStatus, client.skillKey ? "installed" : undefined);
    assert.equal(summary.hookStatus, client.hookKey ? "unverified" : undefined);
    assert.equal(summary.configured, client.hookKey ? true : undefined);
    assert.equal(summary.runtimeObserved, client.hookKey ? false : undefined);
    assert.equal(summary.activationRequired, false);
    assert.deepEqual(raw, before);

    for (const patch of [
      { ok: false },
      { installed: false },
      { enabled: false },
      { backendUrlMatches: false },
      { integration: "unsupported" },
    ]) {
      const failed = { ...raw, ...patch };
      assert.equal(isAdapterReady(failed), false, JSON.stringify(patch));
      assert.equal(summarizeAdapterReport(failed).ready, false, JSON.stringify(patch));
    }

    for (const key of [client.skillKey, client.hookKey].filter(Boolean)) {
      for (const status of ["missing", "invalid"]) {
        const failed = { ...raw, [key]: { ok: false, status } };
        assert.equal(isAdapterReady(failed), false, `${key} ${status}`);
        const failedSummary = summarizeAdapterReport(failed);
        assert.equal(failedSummary.ready, false, `${key} ${status}`);
        assert.equal(key === client.skillKey ? failedSummary.skillStatus : failedSummary.hookStatus, status);
      }
    }
  });
}

test("readiness preserves optional report fields and nested integration without inferring installation", () => {
  const legacy = { installed: true, enabled: true, state: { integration: "hooks" } };
  assert.equal(isAdapterReady(legacy), true);
  assert.equal(summarizeAdapterReport(legacy).integration, "hooks");
  assert.equal(isAdapterReady({ ...legacy, integration: "unsupported" }), false);
  assert.equal(isAdapterReady({ installed: true, enabled: true }), false);
  assert.equal(summarizeAdapterReport({ installed: true, enabled: true }).integration, undefined);
  assert.equal(summarizeAdapterReport({}).installed, false);
  assert.equal(summarizeAdapterReport({}).enabled, false);
  assert.equal(isAdapterReady({ integration: "hooks", enabled: true }), false);
  assert.equal(isAdapterReady({ integration: "hooks", installed: true }), false);
  assert.equal(isAdapterReady({ state: { integration: "hooks", enabled: true }, installed: true }), false);
});

test("configured Hooks and observed runtime remain separate from installation readiness", () => {
  for (const client of clients.filter(({ hookKey }) => hookKey)) {
    const raw = installedAdapter(client);
    const configured = summarizeAdapterReport(raw);
    assert.equal(configured.ready, true);
    assert.equal(configured.configured, true);
    assert.equal(configured.runtimeObserved, false);

    const observed = summarizeAdapterReport({
      ...raw,
      [client.hookKey]: { ok: true, status: "observed", configured: true, runtimeObserved: true },
    });
    assert.equal(observed.ready, true);
    assert.equal(observed.configured, true);
    assert.equal(observed.runtimeObserved, true);
    assert.equal(observed.hookStatus, "observed");
  }
});

test("Trae Global Hooks activation requirement is retained without becoming a readiness blocker", () => {
  const raw = Object.freeze({
    ...installedAdapter(clients.find(({ id }) => id === "trae")),
    traeHooks: Object.freeze({ ok: true, status: "unverified", configured: true, runtimeObserved: false }),
    globalHooksActivationRequired: true,
  });
  const summary = summarizeAdapterReport(raw);
  assert.equal(summary.ready, true);
  assert.equal(summary.activationRequired, true);
  assert.equal(summary.configured, true);
  assert.equal(summary.runtimeObserved, false);
  assert.equal(raw.globalHooksActivationRequired, true);
  assert.equal(Object.hasOwn(raw, "activationRequired"), false);
});

test("status summary reports checked clients, readiness, and optional acceptance independently", async () => {
  const { summarizeStatus } = await import("../../dist/lifecycle/client-reports.js");
  const adapters = Object.fromEntries(clients.map((client) => [client.reportKey, installedAdapter(client)]));
  adapters.claudeAdapter = { ok: true, installed: false };
  adapters.dshAdapter = { ok: false, optional: true };
  adapters.cursorAdapter.enabled = false;
  adapters.traeAdapter.globalHooksActivationRequired = true;
  const summary = summarizeStatus(true, adapters);
  assert.equal(summary.version, 1);
  assert.equal(summary.backendReady, true);
  assert.equal(Object.hasOwn(summary, "managedClients"), false);
  assert.deepEqual(Object.keys(summary.clients), clients.map(({ id }) => id));
  for (const { id, reportKey } of clients) {
    assert.deepEqual(summary.clients[id], {
      ...summarizeAdapterReport(adapters[reportKey]), accepted: id !== "cursor", optionalUnavailable: id === "dsh",
    });
  }
  assert.equal(summary.clients.claude.ready, false);
  assert.equal(summary.clients.trae.activationRequired, true);
  assert.equal(summary.clients.trae.hookStatus, "unverified");
  assert.equal(summary.clients.trae.integration, "plugin");
  const partial = summarizeStatus(false, { claudeAdapter: adapters.claudeAdapter, dshAdapter: { ok: false } });
  assert.deepEqual(Object.keys(partial.clients), ["claude", "dsh"]);
  assert.equal(partial.clients.claude.accepted, false);
  assert.equal(partial.clients.dsh.accepted, false);
  assert.equal(partial.clients.dsh.optionalUnavailable, false);
});

test("failed client deployments retain client identity without becoming Backend failures", async () => {
  const home = await mkdtemp(join(tmpdir(), "client-diagnostics-"));
  try {
    const adapters = Object.fromEntries(clients.map(({ reportKey }) => [reportKey, {
      ok: false, action: "enable", error: "private-config-canary",
      failure: { errorCode: "CLIENT_SKILL_PUBLISH_FAILED", stage: "skill-publish", systemCode: "EPERM", secret: "private-config-canary" },
    }]));
    const report = diagnoseLifecycleReport({ ok: false, action: "start", backend: { ok: true, action: "start" }, ...adapters }, { home });
    assert.equal(report.backend.ok, true);
    assert.equal(report.failure, undefined);
    assert.equal(report.diagnostic, undefined);
    assert.deepEqual(report.clientFailures.map(({ client }) => client), clients.map(({ id }) => id));
    assert.equal((await readdir(join(home, "runtime", "diagnostics"))).length, clients.length);
    for (const detail of report.clientFailures) {
      const text = await readFile(detail.diagnostic.path, "utf8");
      const record = JSON.parse(text);
      assert.equal(record.client, detail.client);
      assert.equal(record.operation, "client.start");
      assert.equal(record.systemCode, "EPERM");
      assert.equal(record.processState, "running");
      assert.doesNotMatch(text, /private-config-canary/);
      assert.equal(text.includes(home), false);
      assert.ok(clientDeploymentDiagnosticLines(detail).join("\n").includes(detail.diagnostic.id));
    }
    const skipped = diagnoseLifecycleReport({
      ok: false, action: "start",
      backend: { ok: true, skipped: true, alreadyRunning: false, action: "start" },
      dshAdapter: adapters.dshAdapter,
    }, { home });
    assert.equal(skipped.clientFailures[0].failure.processState, "unknown");
    assert.doesNotMatch(skipped.clientFailures[0].failure.impact, /Backend is running/);
    const conflict = diagnoseLifecycleReport({
      ok: false, action: "start", backend: { ok: true, action: "start" },
      codexAdapter: { ok: false, failure: {
        errorCode: "CLIENT_HOOKS_WRITE_FAILED", stage: "hooks-write", failureReason: "config_version_conflict",
      } },
    }, { home });
    assert.match(conflict.clientFailures[0].failure.userAction, /current configuration/);
    assert.doesNotMatch(conflict.clientFailures[0].failure.userAction, /disk space|permissions/);
  } finally { await rm(home, { recursive: true, force: true }); }
});
