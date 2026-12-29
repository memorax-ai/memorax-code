import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "memorax-lightweight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "package");
  const home = join(dir, "home");
  const lib = join(root, "lib");
  await mkdir(home, { mode: 0o700 });
  await cp(new URL("../lib/", import.meta.url), lib, { recursive: true });
  await cp(new URL("../bin/", import.meta.url), join(root, "bin"), { recursive: true });
  await cp(new URL("../package.json", import.meta.url), join(root, "package.json"));
  await cp(new URL("../../../ts/memorax-code-adapter-common/src/", import.meta.url),
    join(lib, "memorax-code-adapter-common/src"), { recursive: true });
  await cp(new URL("../../../ts/memorax-code-backend/node_modules/smol-toml/", import.meta.url),
    join(root, "node_modules/smol-toml"), { recursive: true });
  const run = (name, args, extra = {}) => spawnSync(process.execPath, [join(root, "bin", name + ".mjs"), ...args],
    { cwd: dir, env: { ...process.env, HOME: dir, MEMORAX_CODE_HOME: home, ...extra },
      input: "synthetic-only\n", encoding: "utf8", timeout: 10000 });
  return { home, lib, root, run };
}

test("lightweight setup rejects conflicting flags and piped input before setup or persistence", async (t) => {
  const { home, run } = await fixture(t);
  for (const flags of [["--existing-account"], ["--non-interactive"], ["--lightweight"], ["--reconfigure"], ["--api-key", "synthetic-only"], []]) {
    const p = run("memorax-code", ["setup", "--lightweight", ...flags]);
    assert.equal(p.status, flags.length ? 2 : 1);
    assert.doesNotMatch(p.stdout + p.stderr, /synthetic-only|ERR_MODULE_NOT_FOUND/);
  }
  assert.match(run("memorax-code", ["setup", "--help"]).stdout, /--lightweight/);
  assert.deepEqual(await readdir(home), []);
});

async function setupFixture(t) {
  const { home, root, lib } = await fixture(t);
  const dist = join(lib, "memorax-code-backend/dist");
  await mkdir(join(dist, "repository"), { recursive: true });
  await mkdir(join(dist, "provider/memorax"), { recursive: true });
  await writeFile(join(dist, "repository/scope.js"), `
    export const resolveRepositoryMemoryScope = async () =>
      ({ ok: true, scope: { scopeKind: "local-directory" } });
  `);
  await writeFile(join(dist, "provider/memorax/adapter.js"), `
    import assert from "node:assert/strict";
    export const memoraxConfigFromEnv = (_, { memorax: account }) => {
      assert.equal(account.api_key, "synthetic-hidden-key");
      return { ok: true, config: { userId: account.user_id } };
    };
    export async function invokeMemoraxMemoryProvider(_, request) {
      assert.equal(request.operation, "query");
      assert.equal(request.context.limit, 1);
      console.log("read-only verification");
      return { ok: !process.env.TEST_REJECT, httpStatus: process.env.TEST_REJECT ? 401 : 200 };
    }
  `);
  const terminal = join(root, "test-terminal.mjs");
  await writeFile(terminal, `
    import { PassThrough } from "node:stream";
    const input = new PassThrough();
    input.isTTY = true;
    Object.defineProperty(process, "stdin", { value: input });
    Object.defineProperty(process.stdout, "isTTY", { value: true });
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, ...args) => {
      if (String(chunk).includes("MemoraX username:")) {
        setImmediate(() => input.write("synthetic-user\\n"));
      } else if (String(chunk).includes("API Key (hidden):")) {
        setImmediate(() => input.write("synthetic-hidden-key\\n"));
      }
      return write(chunk, ...args);
    };
  `);
  const setup = (reject, ...extra) => {
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(terminal).href,
      join(root, "bin/memorax-code"), "setup", "--lightweight", ...extra], {
      cwd: root, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 15_000,
      env: { ...process.env, MEMORAX_CODE_HOME: home, TEST_REJECT: reject ? "1" : "" },
    });
    assert.ifError(result.error);
    assert.equal(result.status, reject ? 1 : 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-hidden-key/);
    assert.equal(result.stdout.match(/read-only verification/g)?.length, 1, result.stderr);
    if (reject) assert.match(result.stderr, /HTTP 401/);
  };
  const profile = join(home, "lightweight");
  const config = join(profile, "config.toml");
  return { home, profile, config, setup };
}

test("the npm setup launcher verifies before saving and leaves full setup untouched", async (t) => {
  const { home, profile, config, setup } = await setupFixture(t);
  setup(true);
  assert.deepEqual(await readdir(profile), []);
  setup(false);
  const saved = await readFile(config, "utf8");
  assert.match(saved, /\[memory\.writeback\]\s+enabled = false/);
  assert.match(saved, /\[memory\.cli\]\s+add_enabled = true/);
  if (process.platform !== "win32") {
    assert.equal((await stat(profile)).mode & 0o777, 0o700);
    assert.equal((await stat(config)).mode & 0o777, 0o600);
  }
  setup(true, "--replace");
  assert.equal(await readFile(config, "utf8"), saved);
  assert.deepEqual(await readdir(home), ["lightweight"]);
  assert.deepEqual(await readdir(profile), ["config.toml"]);
});

test("lightweight --replace preserves the manual add opt-out across key and account changes", async (t) => {
  const { config, setup } = await setupFixture(t);
  setup(false);
  const saved = await readFile(config, "utf8");
  const disabled = saved.replace("add_enabled = true", "add_enabled = false");
  assert.match(disabled, /\[memory\.cli\]\s+add_enabled = false/);
  for (const previous of [
    disabled.replace("synthetic-hidden-key", "previous-key"),
    disabled.replace("synthetic-user", "previous-user").replace("synthetic-hidden-key", "previous-key"),
  ]) {
    assert.notEqual(previous, disabled);
    await writeFile(config, previous);
    setup(false, "--replace");
    assert.equal(await readFile(config, "utf8"), disabled);
  }
});

test("a full config never satisfies lightweight memory commands", async (t) => {
  const { home, run } = await fixture(t);
  const full = '[memorax]\nuser_id="full"\napi_key="synthetic-only"\n';
  await writeFile(join(home, "config.toml"), full);
  for (const command of ["add", "search", "status"]) {
    const result = run("memorax-cli", ["--lightweight", command, "--json"]);
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).errorCode, "LIGHTWEIGHT_ACCOUNT_UNAVAILABLE");
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-only/);
  }
  assert.equal(run("memorax-cli", ["status", "--lightweight"]).status, 2);
  assert.equal(await readFile(join(home, "config.toml"), "utf8"), full);
});

test("lightweight selection locks automatic writeback off and respects manual opt-outs", async (t) => {
  const { lib, home } = await fixture(t);
  const { selectLightweightAccount } = await import(pathToFileURL(join(lib, "lightweight-account.mjs")).href);
  const { CLIENT_DESCRIPTORS } = await import(pathToFileURL(join(lib, "memorax-code-adapter-common/src/clients/client-descriptors.mjs")).href);
  const profile = join(home, "lightweight");
  await mkdir(profile, { mode: 0o700 });
  const text = [
    "# MemoraX Code lightweight account v1", "[memorax]", 'endpoint="https://platform.memoraxai.com"',
    'user_id="test"', 'api_key="synthetic-only"', "[clients]",
    ...CLIENT_DESCRIPTORS.map(({ id }) => id + "=false"),
    "[memory.writeback]", "enabled=false", "",
  ].join("\n");
  const file = join(profile, "config.toml");
  await writeFile(file, text, { mode: 0o600 });
  const original = { MEMORAX_CODE_HOME: home, MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED: "true",
    MEMORAX_CODE_MEMORAX_WRITEBACK_ENABLED: "false", MEMORAX_CODE_MEMORY_CLI_ADD_ENABLED: "false" };
  const env = { ...original };
  selectLightweightAccount(env);
  assert.equal(env.MEMORAX_CODE_HOME, profile);
  assert.equal(env.MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED, "false");
  assert.equal(env.MEMORAX_CODE_MEMORY_CLI_ADD_ENABLED, "false");
  assert.equal(env.MEMORAX_CODE_MEMORAX_WRITEBACK_ENABLED, "false");
  for (const name of ["MEMORAX_CODE_MEMORAX_USER_ID", "MEMORAX_CODE_MEMORAX_API_KEY", "MEMORAX_CODE_MEMORAX_ENDPOINT", "NODE_TLS_REJECT_UNAUTHORIZED"]) {
    assert.throws(() => selectLightweightAccount({ ...original, [name]: "0" }));
  }
  for (const value of [text.replace("enabled=false", "enabled=true"), text.replace("codex=false", "codex=true"),
    text.replace("platform.memoraxai.com", "example.invalid"), ""]) {
    await writeFile(file, value);
    assert.throws(() => selectLightweightAccount({ ...original }));
  }
  if (process.platform !== "win32") {
    await rm(file);
    await writeFile(join(home, "other.toml"), text, { mode: 0o600 });
    await symlink(join(home, "other.toml"), file);
    assert.throws(() => selectLightweightAccount({ ...original }));
  }
});
