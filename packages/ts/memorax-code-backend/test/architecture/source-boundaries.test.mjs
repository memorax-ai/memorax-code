import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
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
const clientModules = await sourceModules(join(backendSrc, "clients"));
const clientLifecycleModules = clientModules
  .filter((module) => module.endsWith("/lifecycle.ts"))
  .map(stripTypeScriptExtension);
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
  "clients/antigravity/transcript-turn.ts",
  "clients/pi/session-turn.ts",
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
    name: "repository memory identity stays independent from child processes, synchronous filesystem I/O, and higher-level domain workflows",
    importers: ["repository/scope.ts"],
    forbidden: [
      "node:child_process",
      "node:fs",
      "memory/",
      "clients/",
      "app/",
      "lifecycle/",
      "transport/",
      "provider/",
      "trace/",
    ],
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
    forbidden: ["lifecycle/", "clients/codex/plugin-install", ...clientLifecycleModules],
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
    name: "HTTP server composition stays independent from install watchdog and client plugin lifecycle",
    importers: await sourceModules(join(backendSrc, "app")),
    forbidden: ["lifecycle/", "clients/codex/plugin-install", ...clientLifecycleModules],
  },
  {
    name: "HTTP transport stays independent from outbound providers, native clients, and lifecycle",
    importers: await sourceModules(join(backendSrc, "transport", "http")),
    forbidden: ["provider/", "lifecycle/", "clients/", "entrypoints/"],
  },
  {
    name: "local Repo Memory CLI stays independent from Backend HTTP, lifecycle, and remote providers",
    importers: await sourceModules(join(backendSrc, "repo-memory")),
    forbidden: ["app/", "clients/", "entrypoints/", "lifecycle/", "memory/", "provider/", "trace/", "transport/"],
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
    "codex", "claude", "dsh", "opencode", "codebuddy", "workbuddy", "trae", "cursor", "qoder", "antigravity", "pi",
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
  for (const directory of ["lifecycle", "entrypoints"]) {
    for (const importer of await sourceModules(join(backendSrc, directory))) {
      const source = await readFile(join(backendSrc, importer), "utf8");
      assert.doesNotMatch(source, /memorax-code-[a-z0-9-]+-adapter\/src\b/, importer);
      if (directory === "lifecycle") assert.doesNotMatch(source, /clients\/codex\/plugin-install\b/, importer);
    }
  }
});

test("module-relative URLs count as imports when assigned or loaded directly", () => {
  const source = `
    const deferred = new URL('../later.ts', import.meta.url);
    await import(deferred.href);
    await import(new URL(
      "./native.mjs",
      import.meta.url,
    ).href);
    const sibling = new URL("helpers/module.js", import.meta.url);
    new URL("../package.json", import.meta.url);
    new URL("./native.js.map", import.meta.url);
    new URL("https://example.invalid/remote.js", import.meta.url);
    new URL("/absolute.js", import.meta.url);
    new URL("./other-base.ts", location.href);
    const example = 'new URL("./example.js", import.meta.url)';
    // new URL("./comment.js", import.meta.url)
  `;
  assert.deepEqual(importSpecifiers(source), ["../later.ts", "./native.mjs", "./helpers/module.js"]);
});

test("a child executable path does not hide an import of the same entrypoint", () => {
  const importer = "lifecycle/backend/service.ts";
  const path = 'fileURLToPath(new URL("../../service-entrypoint.js", import.meta.url))';
  const launch = `const executable = ${path}; spawn(process.execPath, [executable]);`;
  assert.deepEqual(importSpecifiers(launch, importer), []);
  for (const expression of ['new URL("../../service-entrypoint.js", import.meta.url).href', path, "executable"]) {
    assert.deepEqual(importSpecifiers(`${launch}\nimport(${expression});`, importer), ["../../service-entrypoint.js"]);
  }
  const deferred = 'const filename = fileURLToPath(new URL("../later.ts", import.meta.url)); import(filename);';
  assert.deepEqual(importSpecifiers(deferred, importer), ["../later.ts"]);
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
    const targets = importSpecifiers(text, importer)
      .filter((specifier) => specifier.startsWith("."))
      .map((specifier) => sourceImportTarget(importer, specifier))
      .filter((target) => target && moduleSet.has(target));
    graph.set(importer, [...new Set(targets)].sort());
  }

  assert.deepEqual(dependencyCycles(graph), []);
});

async function directRelativeImports(importer) {
  const text = await readFile(join(backendSrc, importer), "utf8");
  return [...new Set(importSpecifiers(text, importer).map((specifier) => (
    specifier.startsWith(".")
      ? stripTypeScriptExtension(sourceImportTarget(importer, specifier))
      : specifier
  )))].sort();
}

function importSpecifiers(text, importer = "module.ts") {
  const source = ts.createSourceFile(importer, text, ts.ScriptTarget.Latest, true);
  const specs = [];
  function visit(node) {
    let literal;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      literal = node.moduleSpecifier;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      literal = node.argument.literal;
    } else if (isDynamicImport(node)) {
      literal = node.arguments[0];
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL") {
      const specifier = relativeModuleUrl(node);
      if (specifier) specs.push(specifier);
    }
    if (literal && ts.isStringLiteralLike(literal)) specs.push(literal.text);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return specs;
}

function isDynamicImport(node) {
  return ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
}

function relativeModuleUrl(node) {
  if (node.arguments?.length !== 2) return;
  const [literal, base] = node.arguments;
  if (!ts.isStringLiteralLike(literal) || !ts.isPropertyAccessExpression(base)
    || base.name.text !== "url" || !ts.isMetaProperty(base.expression)
    || base.expression.keywordToken !== ts.SyntaxKind.ImportKeyword || base.expression.name.text !== "meta") return;

  const [path] = literal.text.split(/[?#]/, 1);
  if (!/\.(?:ts|js|mjs)$/.test(path) || /^(?:[\\/]|[a-z][a-z0-9+.-]*:)/i.test(path)) return;

  if (path === "../../service-entrypoint.js" && isSpawnedServiceEntrypoint(node)) return;
  return /^\.\.?\//.test(path) ? path : `./${path}`;
}

// The managed Backend passes its entrypoint to a child Node process. Only
// omit that edge if every use of the local path is a spawn executable argument.
function isSpawnedServiceEntrypoint(url) {
  const source = url.getSourceFile();
  const conversion = url.parent;
  if (source.fileName !== "lifecycle/backend/service.ts" || !ts.isCallExpression(conversion)
    || !ts.isIdentifier(conversion.expression) || conversion.expression.text !== "fileURLToPath") return false;
  const binding = conversion.parent;
  if (!ts.isVariableDeclaration(binding) || !ts.isIdentifier(binding.name)) return false;

  const uses = [];
  function collect(node) {
    if (ts.isIdentifier(node) && node.text === binding.name.text && node !== binding.name) uses.push(node);
    ts.forEachChild(node, collect);
  }
  collect(source);
  return uses.length > 0 && uses.every((use) => {
    const args = use.parent;
    const call = args.parent;
    return ts.isArrayLiteralExpression(args) && args.elements[0] === use
      && ts.isCallExpression(call) && call.arguments[1] === args
      && call.arguments[0].getText(source) === "process.execPath"
      && ["spawn", "(runtime.spawnProcess ?? spawn)"].includes(call.expression.getText(source));
  });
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
