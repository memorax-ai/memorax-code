import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeDiagnosticRecord } from "../../../memorax-code-adapter-common/src/diagnostic-record.mjs";
import { readDiagnosticHistory } from "../../dist/lifecycle/diagnostic-history.js";

const fields = {
  source: "memorax-code",
  operation: "update",
  stage: "install",
  errorCode: "UPDATE_INSTALL_FAILED",
  error: "The npm package installation failed.",
  impact: "Automatic service restoration was not attempted.",
  userAction: "Confirm the previous installation has exited before explicit recovery.",
  version: "0.0.0",
  runtimeVersion: process.version,
  platform: process.platform,
  commandExitCode: 23,
  recoveryStatus: "process-tree-unconfirmed",
};

test("diagnostic history preserves written unconfirmed recovery in lists and ID lookups", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "memorax-diagnostic-history-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const written = writeDiagnosticRecord(home, fields);
  assert.equal(written.recorded, true);
  const record = JSON.parse(await readFile(written.path, "utf8"));
  const expected = { ok: true, records: [record], skipped: 0 };

  assert.deepEqual(readDiagnosticHistory(home), expected);
  assert.deepEqual(readDiagnosticHistory(home, { id: written.id }), expected);
});

test("diagnostic history skips unknown recovery outcomes and rejects their ID lookup", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "memorax-diagnostic-history-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const valid = writeDiagnosticRecord(home, fields);
  const unknown = writeDiagnosticRecord(home, { ...fields, recoveryStatus: "unknown-recovery-outcome" });
  assert.equal(valid.recorded, true);
  assert.equal(unknown.recorded, true);
  const record = JSON.parse(await readFile(valid.path, "utf8"));

  assert.deepEqual(readDiagnosticHistory(home), {
    ok: true, records: [record], skipped: 1, errorCode: "DIAGNOSTIC_RECORD_INVALID",
  });
  assert.deepEqual(readDiagnosticHistory(home, { id: unknown.id }), {
    ok: false, records: [], skipped: 0, errorCode: "DIAGNOSTIC_RECORD_INVALID",
  });
});
