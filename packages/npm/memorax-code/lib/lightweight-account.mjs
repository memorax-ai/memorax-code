// This entrypoint must stay independent of setup, updater and service lifecycle.
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parse, stringify } from "smol-toml";
import { CLIENT_DESCRIPTORS } from "./memorax-code-adapter-common/src/clients/client-descriptors.mjs";
import { MEMORAX_DEFAULT_BASE_URL } from "./memorax-code-adapter-common/src/memorax-defaults.mjs";
import {
  createConfigFileIfMissingWithLock, updateConfigFileWithLock,
} from "./memorax-code-adapter-common/src/memorax-code-config-file.mjs";

const prefix = "# MemoraX Code lightweight account v1\n";

function privateEntry(path, directory, optional = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && optional) return false;
  if (!stat || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
      || (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error("unsafe profile");
  }
  return true;
}

function profile(root, create) {
  const home = join(root, "lightweight");
  const path = join(home, "config.toml");
  const parent = lstatSync(root, { throwIfNoEntry: false });
  if (parent && (!parent.isDirectory() || (process.platform !== "win32"
      && (parent.uid !== process.getuid() || (parent.mode & 0o022))))) {
    throw new Error("unsafe account home");
  }

  if (create) mkdirSync(home, { recursive: true, mode: 0o700 });
  privateEntry(home, true);
  if (!privateEntry(path, false, create)) return { home, path };
  const text = readFileSync(path, "utf8");
  const config = parse(text);
  if (!text.startsWith(prefix) || config.memorax?.endpoint !== MEMORAX_DEFAULT_BASE_URL
      || !valid(config.memorax?.user_id) || !valid(config.memorax?.api_key)
      || config.memory?.writeback?.enabled !== false
      || CLIENT_DESCRIPTORS.some(({ id }) => config.clients?.[id] !== false)) {
    throw new Error("invalid profile");
  }
  return { home, path, text, addEnabled: config.memory?.cli?.add_enabled };
}

function valid(value) {
  return typeof value === "string" && value.trim() !== "" && !/[\u0000-\u001f\u007f]/u.test(value)
    && Buffer.byteLength(value, "utf8") <= 16384;
}

function guard(env) {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0"
      || ["USER_ID", "API_KEY", "ENDPOINT"].some((key) => env["MEMORAX_CODE_MEMORAX_" + key]?.trim())) {
    throw new Error("account or TLS override");
  }
}

export function selectLightweightAccount(env = process.env) {
  guard(env);
  const root = resolve(env.MEMORAX_CODE_HOME?.trim() || join(homedir(), ".memorax-code"));
  const { home } = profile(root, false);
  env.MEMORAX_CODE_HOME = home;
  env.MEMORAX_CODE_MEMORAX_ENDPOINT = MEMORAX_DEFAULT_BASE_URL;
  env.MEMORAX_CODE_MEMORY_WRITEBACK_ENABLED = "false";
  env.MEMORAX_CODE_MEMORY_WRITEBACK_BUFFER_ENABLED = "false";
  // Keep any global or manual-add opt-out from the calling environment.
}

async function promptAccount() {
  const input = process.stdin;
  const output = process.stdout;
  let muted = false;
  const display = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) output.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input, output: display, terminal: true, historySize: 0 });
  const abort = new AbortController();
  rl.on("SIGINT", () => abort.abort());
  rl.on("close", () => abort.abort());
  try {
    const user = (await rl.question("MemoraX username: ", { signal: abort.signal })).trim();
    if (!valid(user)) return;
    muted = true;
    output.write("MemoraX API Key (hidden): ");
    const key = (await rl.question("", { signal: abort.signal })).trim();
    if (valid(key)) return { user_id: user, api_key: key, endpoint: MEMORAX_DEFAULT_BASE_URL };
  } finally {
    rl.close();
    output.write("\n");
  }
}

async function verifyAccount(config) {
  // Use the same provider, validation and workspace scoping as explicit recall.
  // The candidate exists only in this process until the service accepts it.
  const { memoraxConfigFromEnv, invokeMemoraxMemoryProvider } =
    await import("./memorax-code-backend/dist/provider/memorax/adapter.js");
  const { resolveRepositoryMemoryScope } = await import("./memorax-code-backend/dist/repository/scope.js");
  const candidate = memoraxConfigFromEnv({}, config);
  if (!candidate.ok) throw new Error("invalid account");
  const workspaceRoot = mkdtempSync(join(tmpdir(), "memorax-check-"));
  try {
    const binding = await resolveRepositoryMemoryScope({ workspaceRoot, baseUserId: candidate.config.userId });
    if (!binding.ok || binding.scope.scopeKind !== "local-directory") throw new Error("invalid scope");
    const query = "MemoraX connection check";
    const result = await invokeMemoraxMemoryProvider(
      { sessionId: "lightweight-check", prompt: query },
      { operation: "query", query, context: { limit: 1, sources: ["dialogue"] } },
      { env: {}, config: candidate.config, repositoryScope: binding.scope },
    );
    return { ok: result.ok, httpStatus: result.httpStatus };
  } finally {
    rmdirSync(workspaceRoot);
  }
}

export async function setupLightweight(args, root) {
  const flags = new Set();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i].startsWith("--home=") ? "--home" : args[i];
    if (!["--lightweight", "--replace", "--home"].includes(flag) || flags.has(flag)) return 2;
    flags.add(flag);
    if (args[i] === "--home") i++;
  }
  if (!flags.has("--lightweight")) return 2;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("Lightweight setup requires an interactive terminal.");
    return 1;
  }
  guard(process.env);
  const before = profile(root, true);
  if (before.text && !flags.has("--replace")) {
    console.error("Lightweight account already configured. Use --replace to change it.");
    return 1;
  }
  console.log("MemoraX lightweight setup. One read-only check. No Hooks, service or automatic writeback.");
  const memorax = await promptAccount();
  if (!memorax) {
    console.error("Username and API Key are required.");
    return 1;
  }
  const config = {
    memorax,
    clients: Object.fromEntries(CLIENT_DESCRIPTORS.map(({ id }) => [id, false])),
    memory: {
      writeback: { enabled: false, buffer_enabled: false },
      cli: { add_enabled: before.addEnabled ?? true },
    },
    trace: Object.fromEntries(CLIENT_DESCRIPTORS.map(({ traceClientId }) =>
      [traceClientId, { enabled: false, capture_content: false }])),
  };
  const check = await verifyAccount(config);
  if (!check.ok) {
    const status = Number.isInteger(check.httpStatus) ? " (HTTP " + check.httpStatus + ")" : "";
    console.error("MemoraX read-only verification failed" + status + ". No account changes saved.");
    return 1;
  }
  const text = prefix + stringify(config);
  const { path } = profile(root, true);
  if (before.text === undefined) {
    if (!createConfigFileIfMissingWithLock(path, text)) throw new Error("account changed");
  } else {
    const result = updateConfigFileWithLock({
      path, parseToml: parse, warn: () => {},
      transform(previous) {
        if (previous !== before.text) throw new Error("account changed");
        return text;
      },
    });
    if (!["updated", "unchanged"].includes(result)) throw new Error("account update failed");
  }
  if (profile(root, false).text !== text) throw new Error("account verification failed");
  console.log("Lightweight account verified and saved. Automatic writeback is off.");
  return 0;
}
