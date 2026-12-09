import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  clearActiveManagedClients,
  readActiveManagedClients,
  writeActiveManagedClients,
} from "../../dist/lifecycle/active-clients.js";
import {
  loadManagedClientsConfig,
  parseManagedClients,
  resolveManagedClients,
} from "../../dist/lifecycle/client-selection.js";

test("managed clients default to all integrations", () => {
  assert.deepEqual(resolveManagedClients([], {}), {
    codex: true,
    claude: true,
    dsh: true,
    opencode: true,
  });
});

test("managed clients use persisted config", () => {
  assert.deepEqual(resolveManagedClients([], { clients: { codex: true, claude: false } }), {
    codex: true,
    claude: false,
    dsh: true,
    opencode: false,
  });
  assert.deepEqual(resolveManagedClients([], { clients: { codex: false, claude: true, opencode: true } }), {
    codex: false,
    claude: true,
    dsh: true,
    opencode: true,
  });
  assert.deepEqual(resolveManagedClients([], { clients: { codex: false, claude: false, trae: true } }), {
    codex: false,
    claude: false,
    dsh: true,
    opencode: false,
    trae: true,
  });
});

test("--clients accepts exact client sets and overrides persisted configuration", () => {
  for (const client of ["codex", "claude", "dsh", "opencode", "codebuddy", "workbuddy", "trae", "cursor", "qoder", "antigravity", "pi"]) {
    const expected = { codex: false, claude: false, dsh: false, opencode: false, [client]: true };
    assert.deepEqual(parseManagedClients(client), expected);
    assert.deepEqual(parseManagedClients(` ${client.toUpperCase()}, ${client} `), expected);
    assert.deepEqual(resolveManagedClients(["--clients", client], { clients: { codex: true, claude: true, dsh: true, opencode: true, codebuddy: true, workbuddy: true, trae: true, [client]: false } }), expected);
  }
  assert.deepEqual(parseManagedClients("codex,dsh,opencode"), { codex: true, claude: false, dsh: true, opencode: true });
  assert.deepEqual(parseManagedClients("codex,claude,dsh,opencode,trae"), { codex: true, claude: true, dsh: true, opencode: true, trae: true });
  assert.deepEqual(parseManagedClients("all"), { codex: true, claude: true, dsh: true, opencode: true, codebuddy: true, workbuddy: true, trae: true, cursor: true, qoder: true, antigravity: true, pi: true });
  assert.deepEqual(parseManagedClients("none"), { codex: false, claude: false, dsh: false, opencode: false });
});

test("optional managed clients are omitted unless explicitly enabled", () => {
  assert.deepEqual(resolveManagedClients([], { clients: { codebuddy: false, trae: false } }), {
    codex: false,
    claude: false,
    dsh: true,
    opencode: false,
  });
  for (const client of ["codebuddy", "workbuddy", "trae", "cursor", "qoder", "antigravity", "pi"]) {
    assert.deepEqual(resolveManagedClients([], { clients: { [client]: true, dsh: false } }), {
      codex: false,
      claude: false,
      dsh: false,
      opencode: false,
      [client]: true,
    });
  }
});

test("--clients rejects missing and unknown values", () => {
  assert.throws(() => resolveManagedClients(["--clients"], {}), /invalid --clients value/);
  assert.throws(() => parseManagedClients("codex,other"), /invalid --clients value/);
});

test("managed clients config accepts legal TOML table comments and quoted names", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-client-selection-"));
  try {
    await writeFile(join(home, "config.toml"), [
      '["clients"] # Keep Claude outside this lifecycle.',
      "codex = true",
      "claude = false",
      "",
    ].join("\n"));
    assert.deepEqual(loadManagedClientsConfig(home), {
      clients: { codex: true, claude: false },
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("managed clients config rejects invalid lifecycle TOML", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-client-selection-invalid-"));
  try {
    await writeFile(join(home, "config.toml"), [
      "[clients]",
      "codex = false",
      "claude = false",
      "",
      "broken = [",
      "",
    ].join("\n"));
    assert.throws(
      () => loadManagedClientsConfig(home),
      /failed to parse MemoraX Code lifecycle config/,
    );

    await writeFile(join(home, "config.toml"), [
      "[clients]",
      'codex = "true"',
      "claude = false",
      "",
    ].join("\n"));
    assert.throws(
      () => loadManagedClientsConfig(home),
      /clients\.codex must be a boolean/,
    );

    await writeFile(join(home, "config.toml"), [
      "[clients]",
      "codex = false",
      'trae = "true"',
      "",
    ].join("\n"));
    assert.throws(
      () => loadManagedClientsConfig(home),
      /clients\.trae must be a boolean/,
    );

    await writeFile(join(home, "config.toml"), 'model = "not-a-table"\n');
    assert.deepEqual(loadManagedClientsConfig(home), {});

  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("active managed clients persist and clear independently of config", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-active-client-selection-"));
  try {
    assert.equal(readActiveManagedClients(home), undefined);
    writeActiveManagedClients(home, { codex: false, claude: true, dsh: true, opencode: true, trae: true, pi: true });
    assert.deepEqual(readActiveManagedClients(home), { codex: false, claude: true, dsh: true, opencode: true, trae: true, pi: true });
    assert.deepEqual(
      JSON.parse(await readFile(join(home, "runtime", "backend", "managed-clients.json"), "utf8")),
      { codex: false, claude: true, dsh: true, opencode: true, trae: true, pi: true },
    );
    clearActiveManagedClients(home);
    assert.equal(readActiveManagedClients(home), undefined);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("active managed clients migrate legacy state without DSH or OpenCode to disabled", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-active-client-selection-legacy-"));
  try {
    const stateDir = join(home, "runtime", "backend");
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "managed-clients.json"), JSON.stringify({
      codex: true,
      claude: false,
    }));
    assert.deepEqual(readActiveManagedClients(home), {
      codex: true,
      claude: false,
      dsh: false,
      opencode: false,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});


test("Cursor selection is retained in active state and invalid configuration fails closed", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-cursor-selection-"));
  const clients = { codex: false, claude: false, dsh: false, opencode: false, cursor: true };
  try {
    writeActiveManagedClients(home, clients);
    assert.deepEqual(readActiveManagedClients(home), clients);
    await writeFile(join(home, "config.toml"), '[clients]\ncursor = "true"\n');
    assert.throws(() => loadManagedClientsConfig(home), /clients\.cursor must be a boolean/);
    await writeFile(join(home, "config.toml"), '[clients]\ncursor = true\ndsh = false\n[trace.cursor]\nenabled = false\ncapture_content = false\nretention_days = 2\nmax_event_chars = 80\nmax_file_bytes = 2048\n');
    const config = loadManagedClientsConfig(home);
    assert.deepEqual(resolveManagedClients([], config), clients);
    assert.deepEqual(config.trace.cursor, { enabled: false, capture_content: false, retention_days: 2, max_event_chars: 80, max_file_bytes: 2048 });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Qoder selection is retained in active state and invalid configuration fails closed", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-code-qoder-selection-"));
  const clients = { codex: false, claude: false, dsh: false, opencode: false, qoder: true };
  try {
    writeActiveManagedClients(home, clients);
    assert.deepEqual(readActiveManagedClients(home), clients);
    await writeFile(join(home, "config.toml"), '[clients]\nqoder = "true"\n');
    assert.throws(() => loadManagedClientsConfig(home), /clients\.qoder must be a boolean/);
    await writeFile(join(home, "config.toml"), '[clients]\nqoder = true\ndsh = false\n[trace.qoder]\nenabled = false\ncapture_content = false\nretention_days = 2\nmax_event_chars = 80\nmax_file_bytes = 2048\n');
    const config = loadManagedClientsConfig(home);
    assert.deepEqual(resolveManagedClients([], config), clients);
    assert.deepEqual(config.trace.qoder, { enabled: false, capture_content: false, retention_days: 2, max_event_chars: 80, max_file_bytes: 2048 });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
