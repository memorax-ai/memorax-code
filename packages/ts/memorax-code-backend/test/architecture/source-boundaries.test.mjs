import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CLIENT_DESCRIPTORS } from "../../../memorax-code-adapter-common/src/clients/client-descriptors.mjs";
import { TRACE_RUNTIME_CLIENTS } from "../../dist/trace/config.js";

const backendRoot = fileURLToPath(new URL("../..", import.meta.url));
const backendSrc = join(backendRoot, "src");
const backendRootFacades = [
  "memorax-cli.ts",
  "memorax-code.ts",
  "repo-memory.ts",
  "server.ts",
  "service-entrypoint.ts",
  "user-profile.ts",
];
const importPatterns = [
  /\bimport\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["']/g,
  /\bimport\s+["']([^"']+)["']/g,
  /\bexport\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
];
const clientModules = await sourceModules(join(backendSrc, "clients"));
const nativeReaders = [
  "clients/codex/rollout-turn.ts",
  "clients/codex/session-turn-index.ts",
  "clients/claude/transcript-turn.ts",
  "clients/dsh/session-turn.ts",
  "clients/opencode/message-turn.ts",
  "clients/codebuddy/jsonl-history.ts",
  "clients/cursor/database-snapshot.ts",
  "clients/cursor/database-turn.ts",
  "clients/qoder/transcript-turn.ts",
];
const clientMemoryRuntimes = [];
for (const module of clientModules) {
  if ((await directRelativeImports(module)).includes("memory/harness-runtime")) {
    clientMemoryRuntimes.push(module);
  }
}

const rules = [
  {
    name: "local User Profile management stays independent from Backend services and remote memory",
    importers: ["personal-memory/user-profile.ts", "personal-memory/cli.ts"],
    forbidden: ["node:http", "node:https", "app/", "transport/", "provider/", "memory/", "lifecycle/"],
  },
  {
    name: "provider kernel stays independent from server and adapter lifecycle",
    importers: ["provider/memorax/adapter.ts", "provider/memorax/http.ts", "provider/jev/adapter.ts"],
    forbidden: ["server-", "entrypoints/", "transport/http/", "clients/codex/plugin-install"],
  },
  {
    name: "provider config stays independent from server routing",
    importers: ["config/memorax-code.ts", "provider/memorax/config.ts", "provider/jev/config.ts"],
    forbidden: ["server-", "entrypoints/", "transport/http/"],
  },
  {
    name: "Jev evaluates normalized input without native content, trace, filesystem, or lifecycle authority",
    importers: ["provider/jev/adapter.ts"],
    forbidden: [
      "clients/",
      "trace/",
      "repository/",
      "node:fs",
      "node:fs/promises",
      "node:child_process",
      "app/",
      "lifecycle/",
      "memory/background-diagnostics",
      "memory/cli-diagnostics",
    ],
  },
  {
    name: "repository memory identity stays independent from child processes and synchronous filesystem I/O",
    importers: ["repository/scope.ts"],
    forbidden: ["node:child_process", "node:fs"],
  },
  {
    name: "search guidance uses materialized context without native parsing or retained trace authority",
    importers: ["memory/search-guidance.ts"],
    forbidden: ["clients/", "trace/", "node:fs", "node:fs/promises", "app/", "lifecycle/", "transport/"],
  },
  {
    name: "request-time memory production does not depend on adapter lifecycle",
    importers: [
      "memory/automatic-writeback.ts",
      "memory/harness-runtime.ts",
      ...clientMemoryRuntimes,
      ...nativeReaders,
      "memory/turn-coordinator.ts",
      "memory/search-guidance.ts",
      "memory/service.ts",
      "memory/writeback-buffer.ts",
      "memory/writeback-chunk.ts",
    ],
    forbidden: ["clients/codex/plugin-install"],
  },
  {
    name: "memory service stays independent from HTTP and Backend composition",
    importers: ["memory/service.ts"],
    forbidden: ["node:http", "server-", "entrypoints/", "transport/http/", "app/state"],
  },
  {
    name: "only the memory service composes native client implementations",
    importers: (await sourceModules(join(backendSrc, "memory"))).filter((module) => module !== "memory/service.ts"),
    forbidden: ["clients/"],
  },
  {
    name: "shared harness memory runtime stays independent from native clients, HTTP, composition, and provider transport",
    importers: ["memory/harness-runtime.ts"],
    forbidden: [
      "clients/",
      "node:http",
      "node:https",
      "server-",
      "entrypoints/",
      "transport/http/",
      "app/",
      "lifecycle/",
      "provider/memorax/adapter",
      "provider/memorax/http",
      "provider/jev/adapter",
    ],
  },
  {
    name: "memory service kernel receives Backend diagnostics through a port",
    importers: [
      "memory/automatic-writeback.ts",
      "memory/harness-runtime.ts",
      ...clientMemoryRuntimes,
      "provider/memorax/adapter.ts",
      "provider/jev/adapter.ts",
      "memory/turn-coordinator.ts",
      "memory/service.ts",
    ],
    forbidden: ["shared/debug-log"],
  },
  {
    name: "Backend state does not own the memory service",
    importers: ["app/state.ts"],
    forbidden: ["memory/service"],
  },
  {
    name: "automatic writeback stays independent from Codex prompt parsing and Backend routing",
    importers: ["memory/automatic-writeback.ts"],
    forbidden: ["server-", "entrypoints/", "transport/http/"],
  },
  {
    name: "Hook memory runtimes use normalized automatic writeback",
    importers: [
      ...clientMemoryRuntimes,
      "memory/turn-coordinator.ts",
    ],
    forbidden: ["memory/writeback"],
  },
  {
    name: "client memory runtimes and native readers stay independent from HTTP and Backend composition",
    importers: [
      ...clientMemoryRuntimes,
      ...nativeReaders,
    ],
    forbidden: ["node:http", "server-", "entrypoints/", "transport/http/", "app/state"],
  },
  {
    name: "memory turn coordinator stays independent from HTTP, Backend composition, and client transcripts",
    importers: ["memory/turn-coordinator.ts"],
    forbidden: ["node:http", "server-", "entrypoints/", "transport/http/", "app/state", "clients/"],
  },
  {
    name: "HTTP server stays independent from install watchdog and client plugin lifecycle",
    importers: ["app/backend-server.ts"],
    forbidden: ["lifecycle/install-watchdog", "clients/codex/plugin-install", "lifecycle/client-plugin-removal"],
  },
  {
    name: "server CLI uses the app server instead of the compatibility entrypoint",
    importers: ["entrypoints/backend-cli.ts"],
    forbidden: ["server"],
  },
  {
    name: "lifecycle contracts stay independent from lifecycle implementations",
    importers: ["lifecycle/contracts.ts"],
    forbidden: [
      "lifecycle/lock",
      "lifecycle/backend/result",
      "lifecycle/orchestrator",
      "entrypoints/backend-cli",
      "lifecycle/backend/service",
      "service-entrypoint",
    ],
  },
  {
    name: "lifecycle report projections stay independent from client discovery and mutation",
    importers: ["lifecycle/client-reports.ts"],
    forbidden: [
      "clients/",
      "node:fs",
      "node:fs/promises",
      "node:child_process",
      "node:http",
      "node:https",
      "app/",
      "entrypoints/",
      "transport/",
      "lifecycle/orchestrator",
      "lifecycle/backend/service",
    ],
  },
  {
    name: "lifecycle helpers consume contracts instead of the service implementation",
    importers: [
      "lifecycle/participant.ts",
      "lifecycle/lock.ts",
      "lifecycle/backend/cleanup.ts",
      "lifecycle/backend/token.ts",
      "clients/codex/lifecycle.ts",
    ],
    forbidden: ["lifecycle/backend/service", "service-entrypoint"],
  },
  {
    name: "local trace stays independent from native clients, memory and server paths",
    importers: await sourceModules(join(backendSrc, "trace")),
    forbidden: ["clients/", "memory/", "server-", "entrypoints/", "transport/http/"],
  },
];

test("every native client has a memory runtime covered by shared source boundaries", () => {
  const clients = (modules) => [...new Set(modules.map((module) => module.split("/")[1]))].sort();
  assert.notEqual(clientModules.length, 0);
  assert.deepEqual(clients(clientMemoryRuntimes), clients(clientModules));
});

test("trace runtime covers every descriptor trace ID in the established order", () => {
  assert.deepEqual(TRACE_RUNTIME_CLIENTS, [
    "codex", "claude", "dsh", "opencode", "codebuddy", "workbuddy", "trae", "cursor", "qoder",
  ]);
  assert.deepEqual(TRACE_RUNTIME_CLIENTS, CLIENT_DESCRIPTORS.map(({ traceClientId }) => traceClientId));
});

test("backend source boundaries keep production, observability, and lifecycle imports separated", async () => {
  const violations = [];
  for (const rule of rules) {
    for (const importer of rule.importers) {
      const imports = await directRelativeImports(importer);
      for (const target of imports) {
        if (rule.forbidden.some((forbidden) => matchesForbiddenTarget(target, forbidden))) {
          violations.push(`${importer} imports ${target} (${rule.name})`);
        }
      }
    }
  }

  assert.deepEqual(violations, []);
});

test("backend source root contains only stable entrypoints and compatibility facades", async () => {
  const entries = await readdir(backendSrc, { withFileTypes: true });
  const rootModules = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => entry.name)
    .sort();

  assert.deepEqual(rootModules, backendRootFacades);
});

test("memorax-code lifecycle delegates client implementation details to adapter participants", async () => {
  const source = await readFile(join(backendSrc, "lifecycle", "orchestrator.ts"), "utf8");

  assert.doesNotMatch(source, /clients\/codex\/plugin-install/);
  assert.doesNotMatch(source, /memorax-code-[a-z0-9-]+-adapter\/src/);
});

test("managed Backend owns automatic-update wakeups instead of client Hooks", async () => {
  const backendCli = await readFile(join(backendSrc, "entrypoints", "backend-cli.ts"), "utf8");
  const scheduler = await readFile(join(
    backendSrc,
    "lifecycle",
    "automatic-update-scheduler.ts",
  ), "utf8");
  const stateRecord = await readFile(join(
    backendRoot,
    "..",
    "memorax-code-adapter-common",
    "src",
    "automatic-update-state.mjs",
  ), "utf8");
  const ensureBackendHook = await readFile(join(
    backendRoot,
    "..",
    "memorax-code-adapter-common",
    "src",
    "hooks",
    "ensure-backend-runner.mjs",
  ), "utf8");

  assert.match(backendCli, /startBackendAutomaticUpdateScheduler/);
  assert.match(scheduler, /spawnProcess/);
  assert.doesNotMatch(stateRecord, /spawn|startAutomaticUpdateScheduler/);
  assert.doesNotMatch(ensureBackendHook, /AutomaticUpdate|automatic-update-scheduler/);
});

test("backend source dependency graph remains acyclic", async () => {
  const modules = await sourceModules();
  const moduleSet = new Set(modules);
  const graph = new Map();
  for (const importer of modules) {
    const text = await readFile(join(backendSrc, importer), "utf8");
    const targets = importSpecifiers(text)
      .filter((specifier) => specifier.startsWith("."))
      .map((specifier) => sourceImportTarget(importer, specifier))
      .filter((target) => target && moduleSet.has(target));
    graph.set(importer, [...new Set(targets)].sort());
  }

  assert.deepEqual(dependencyCycles(graph), []);
});

async function directRelativeImports(importer) {
  const text = await readFile(join(backendSrc, importer), "utf8");
  return [...new Set(importSpecifiers(text).map((specifier) => (
    specifier.startsWith(".")
      ? stripTypeScriptExtension(sourceImportTarget(importer, specifier))
      : specifier
  )))].sort();
}

function importSpecifiers(text) {
  const specs = [];
  for (const pattern of importPatterns) {
    for (const match of text.matchAll(pattern)) {
      specs.push(match[1]);
    }
  }
  return specs;
}

function matchesForbiddenTarget(target, forbidden) {
  if (forbidden.endsWith("-") || forbidden.endsWith("/")) return target.startsWith(forbidden);
  return target === forbidden || target.startsWith(`${forbidden}-`);
}

async function sourceModules(directory = backendSrc) {
  const entries = await readdir(directory, { withFileTypes: true });
  const modules = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) modules.push(...await sourceModules(path));
    else if (entry.isFile() && entry.name.endsWith(".ts")) {
      modules.push(relative(backendSrc, path).split(sep).join("/"));
    }
  }
  return modules;
}

function sourceImportTarget(importer, specifier) {
  const importerPath = join(backendSrc, importer);
  const targetPath = resolve(dirname(importerPath), specifier.replace(/\.m?js$/, ".ts"));
  return relative(backendSrc, targetPath).split(sep).join("/");
}

function stripTypeScriptExtension(value) {
  return value.replace(/\.ts$/, "");
}

function dependencyCycles(graph) {
  const complete = new Set();
  const active = new Set();
  const stack = [];
  const cycles = [];

  function visit(module) {
    if (complete.has(module)) return;
    active.add(module);
    stack.push(module);
    for (const dependency of graph.get(module) ?? []) {
      if (active.has(dependency)) {
        cycles.push([...stack.slice(stack.indexOf(dependency)), dependency].join(" -> "));
      } else {
        visit(dependency);
      }
    }
    stack.pop();
    active.delete(module);
    complete.add(module);
  }

  for (const module of [...graph.keys()].sort()) visit(module);
  return cycles;
}
