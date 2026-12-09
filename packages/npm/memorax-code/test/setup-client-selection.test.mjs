import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { CLIENT_DESCRIPTORS } from "../../../ts/memorax-code-adapter-common/src/clients/client-descriptors.mjs";
import {
  LIFECYCLE_CLIENT_IDS, SETUP_CLIENTS, clientLabel, clientSelectionMessage, detectedClientMessage, enabledClientText,
  failedLifecycleAdapters, memoraxCodeEnabled, parseScriptedAnswers, readSetupStatusReport, restoredLifecycleClientsMatch,
  sameClientSelection, sameLifecycleClientSelection, setManagedClientSelection, statusCommandText,
} from "../lib/setup-reconcile.mjs";
import { stageAdapterCommon } from "./support/stage-package-fixture.mjs";

test("Setup uses the client catalog in checkout and installed package layouts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memorax-setup-reconcile-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await stageAdapterCommon(root);
  const modulePath = join(root, "lib", "setup-reconcile.mjs");
  await copyFile(new URL("../lib/setup-reconcile.mjs", import.meta.url), modulePath);
  const staged = await import(pathToFileURL(modulePath).href);
  assert.deepEqual(staged.LIFECYCLE_CLIENT_IDS, LIFECYCLE_CLIENT_IDS);
  assert.deepEqual(LIFECYCLE_CLIENT_IDS, CLIENT_DESCRIPTORS.map(({ id }) => id));
  assert.deepEqual(SETUP_CLIENTS, LIFECYCLE_CLIENT_IDS.filter((id) => id !== "dsh"));
  for (const { id, displayName } of CLIENT_DESCRIPTORS) {
    assert.equal(staged.clientLabel(id), id === "dsh" ? "DeepSeek Harness" : displayName);
  }
  assert.equal(staged.setManagedClientSelection("", ["cursor"], { configuredClients: ["cursor"] }),
    "[clients]\ndsh = true\ncursor = true\n");
  assert.deepEqual(failedLifecycleAdapters({
    qoderAdapter: { ok: false }, antigravityAdapter: { ok: false }, piAdapter: { ok: false }, codexAdapter: { ok: true }, dshAdapter: { ok: false },
  }).map(({ client }) => client), ["dsh", "qoder", "antigravity", "pi"]);
});

test("selection rewrites keep comments, unrelated fields and existing DSH intent", () => {
  const original = ["[clients]", '"claude" = true # keep', "cursor = true", "dsh = false", "custom = 42",
    "", "[memorax]", 'user_id = "fixture"', ""].join("\r\n");
  const updated = setManagedClientSelection(original, ["workbuddy"], {
    configuredClients: ["claude", "cursor", "workbuddy"], undecidedClients: ["cursor"], existingSetup: true,
  });
  assert.equal(updated, ["[clients]", "workbuddy = true", '"claude" = false # keep', "dsh = false", "custom = 42",
    "", "[memorax]", 'user_id = "fixture"', ""].join("\r\n"));
  assert.equal(setManagedClientSelection(updated, ["workbuddy"], {
    configuredClients: ["claude", "workbuddy"], existingSetup: true,
  }), updated);
  assert.equal(setManagedClientSelection("", [], { configuredClients: [], existingSetup: true }), "");
  assert.equal(setManagedClientSelection("", [], { configuredClients: [] }), "[clients]\ndsh = true\n");
  assert.equal(setManagedClientSelection("", ["codex", "opencode"], {
    configuredClients: ["claude", "opencode", "codex"], existingSetup: true,
  }), "[clients]\ncodex = true\nclaude = false\nopencode = true\n");
});

test("restored and ordered lifecycle selections require matching client intent", () => {
  assert.equal(sameClientSelection(["codex", "trae"], ["codex", "trae"]), true);
  assert.equal(sameLifecycleClientSelection(["trae", "codex"], ["codex", "trae"]), false);
  assert.equal(sameLifecycleClientSelection(["trae"], ["trae"]), true);
  const retained = { codex: false, claude: false, workbuddy: true };
  assert.equal(restoredLifecycleClientsMatch(retained, ["workbuddy"]), true);
  assert.equal(restoredLifecycleClientsMatch(retained, ["codebuddy"]), false);
  for (const invalid of [undefined, [], {}, { codex: false }, { codex: false, claude: false, cursor: "false" }]) {
    assert.equal(restoredLifecycleClientsMatch(invalid, []), false);
  }
});

test("readiness requires a supported summary and distinguishes accepted from ready", () => {
  const ready = { ready: true, accepted: true, optionalUnavailable: false, activationRequired: false };
  const optional = { ...ready, ready: false, optionalUnavailable: true };
  const summary = { version: 1, backendReady: true, clients: { codex: ready, dsh: optional } };
  const json = (fields) => JSON.stringify({ action: "status", ok: true, summary, ...fields });
  const parsed = readSetupStatusReport(json({}));
  assert.equal(memoraxCodeEnabled(parsed, ["codex", "dsh"], ["codex"]), true);
  assert.equal(memoraxCodeEnabled(parsed, ["codex", "dsh"], ["dsh"]), false);
  assert.equal(memoraxCodeEnabled(parsed, ["cursor"], []), false);
  assert.equal(memoraxCodeEnabled(readSetupStatusReport(json({ ok: false })), [], []), false);
  assert.equal(memoraxCodeEnabled(readSetupStatusReport(json({ summary: { ...summary, backendReady: false } })), [], []), false);
  for (const output of ["Backend: ready", json({ action: "start" }), json({ summary: { ...summary, version: 2 } }),
    json({ summary: { ...summary, clients: [] } }), json({ summary: { ...summary, clients: { codex: { ready: true } } } })]) {
    assert.equal(readSetupStatusReport(output), undefined);
    assert.equal(memoraxCodeEnabled(readSetupStatusReport(output), [], []), false);
  }
});

test("Setup displays clients in catalog order with the native DSH and WorkBuddy wording", () => {
  assert.equal(clientLabel("dsh"), "DeepSeek Harness");
  assert.equal(clientSelectionMessage(["qoder", "claude"], { dshSelected: true }),
    "Configuring MemoraX Code for Claude Code, DeepSeek Harness, and Qoder.");
  assert.equal(detectedClientMessage([], ["default"]), "Detected existing DeepSeek Harness profiles; configuring the native DSH plugin and shared Backend.");
  assert.equal(detectedClientMessage([]), "No supported client runtime was detected; starting the shared Backend without client adapters.");
  const disabled = Object.fromEntries(SETUP_CLIENTS.map((id) => [`${id}AdapterEnabled`, false]));
  assert.equal(enabledClientText(disabled), "");
  assert.equal(statusCommandText(disabled), "`memorax-code status`");
  const enabled = { ...disabled, codexAdapterEnabled: true, workbuddyAdapterEnabled: true, qoderAdapterEnabled: true, antigravityAdapterEnabled: true, piAdapterEnabled: true };
  assert.equal(enabledClientText(enabled), "Codex, WorkBuddy, Qoder, Antigravity, or Pi");
  assert.equal(statusCommandText(enabled), "`memorax-code status`, `memorax-code-codex status`, `memorax-code status --clients workbuddy`, `memorax-code-qoder status`, `memorax-code-antigravity status`, and `memorax-code-pi status`");
});

test("scripted answers retain interior blanks and drop only the final line terminator", () => {
  assert.deepEqual(parseScriptedAnswers(""), []);
  assert.deepEqual(parseScriptedAnswers("\n"), [""]);
  assert.deepEqual(parseScriptedAnswers(" yes \r\n\r\nno\r\n"), [" yes ", "", "no"]);
  assert.deepEqual(parseScriptedAnswers("yes\n\n"), ["yes", ""]);
});
