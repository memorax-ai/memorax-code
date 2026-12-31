#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { lstat, readFile, readdir, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const productionRoots = [
  "packages/npm/memorax-code/bin/",
  "packages/npm/memorax-code/lib/",
  "packages/ts/memorax-code-adapter-common/src/",
  "packages/ts/memorax-code-backend/src/",
];
const adapterProductionSource =
  /^packages\/ts\/memorax-code-[a-z0-9]+(?:-[a-z0-9]+)*-adapter\/(?:src|hooks|runtime-hooks|scripts|skills\/memorax-code\/scripts)\//;

const reviewedNetworkSources = new Set([
  "packages/npm/memorax-code/lib/trial-provision-client.mjs",
  "packages/ts/memorax-code-adapter-common/src/backend-command.mjs",
  "packages/ts/memorax-code-adapter-common/src/backend-command.d.mts",
  "packages/ts/memorax-code-adapter-common/src/attribution/client.mjs",
  "packages/ts/memorax-code-adapter-common/src/hooks/ensure-backend-runner.mjs",
  "packages/ts/memorax-code-adapter-common/src/hooks/memory-search-guidance.mjs",
  "packages/ts/memorax-code-backend/src/app/backend-server.ts",
  "packages/ts/memorax-code-backend/src/clients/claude/memory-hook-runtime.ts",
  "packages/ts/memorax-code-backend/src/clients/codex/memory-hook-runtime.ts",
  "packages/ts/memorax-code-backend/src/clients/dsh/memory-hook-runtime.ts",
  "packages/ts/memorax-code-backend/src/clients/opencode/memory-hook-runtime.ts",
  "packages/ts/memorax-code-backend/src/lifecycle/backend/service.ts",
  "packages/ts/memorax-code-backend/src/lifecycle/backend/status.ts",
  "packages/ts/memorax-code-backend/src/memory/automatic-writeback.ts",
  "packages/ts/memorax-code-backend/src/memory/cli.ts",
  "packages/ts/memorax-code-backend/src/memory/harness-runtime.ts",
  "packages/ts/memorax-code-backend/src/memory/search-guidance.ts",
  "packages/ts/memorax-code-backend/src/memory/writeback-buffer.ts",
  "packages/ts/memorax-code-backend/src/repo-memory/detect-updates.ts",
  "packages/ts/memorax-code-backend/src/provider/jev/adapter.ts",
  "packages/ts/memorax-code-backend/src/provider/memorax/adapter.ts",
  "packages/ts/memorax-code-backend/src/provider/memorax/http.ts",
  "packages/ts/memorax-code-backend/src/transport/http/health.ts",
  "packages/ts/memorax-code-backend/src/transport/http/attribution.ts",
  "packages/ts/memorax-code-backend/src/transport/http/json.ts",
  "packages/ts/memorax-code-backend/src/transport/http/memory-hook.ts",
  "packages/ts/memorax-code-backend/src/transport/http/request.ts",
  "packages/ts/memorax-code-backend/src/provider/attribution/client.ts",
  // The local pairing request sends only version, profile digest and home-bound proof.
  "packages/ts/memorax-code-backend/src/attribution/cli.ts",
  "packages/ts/memorax-code-backend/src/attribution/delivery.ts",
  "packages/ts/memorax-code-claude-adapter/runtime-hooks/memory-skill-reminder.mjs",
  "packages/ts/memorax-code-claude-adapter/runtime-hooks/memory-turn.mjs",
  "packages/ts/memorax-code-claude-adapter/src/cli.mjs",
  "packages/ts/memorax-code-codex-adapter/runtime-hooks/memory-skill-reminder.mjs",
  "packages/ts/memorax-code-codex-adapter/runtime-hooks/memory-writeback.mjs",
  "packages/ts/memorax-code-codex-adapter/src/cli.mjs",
  "packages/ts/memorax-code-dsh-adapter/src/http-client.mjs",
  "packages/ts/memorax-code-opencode-adapter/src/cli.mjs",
  "packages/ts/memorax-code-opencode-adapter/src/plugin.mjs",
  "packages/ts/memorax-code-opencode-adapter/src/repo-memory-server-runner.mjs",
  "packages/ts/memorax-code-backend/src/clients/codebuddy/memory-hook-runtime.ts",
  "packages/ts/memorax-code-backend/src/clients/trae/memory-hook-runtime.ts",
  "packages/ts/memorax-code-backend/src/clients/cursor/memory-hook-runtime.ts",
  "packages/ts/memorax-code-backend/src/clients/qoder/memory-hook-runtime.ts",
  "packages/ts/memorax-code-backend/src/clients/antigravity/memory-hook-runtime.ts",
  "packages/ts/memorax-code-backend/src/clients/pi/memory-hook-runtime.ts",
  "packages/ts/memorax-code-codebuddy-adapter/hooks/runtime-hook.mjs",
  "packages/ts/memorax-code-trae-adapter/hooks/runtime-hook.mjs",
  "packages/ts/memorax-code-cursor-adapter/hooks/runtime-hook.mjs",
  "packages/ts/memorax-code-qoder-adapter/hooks/runtime-hook.mjs",
  "packages/ts/memorax-code-antigravity-adapter/hooks/runtime-hook.mjs",
  "packages/ts/memorax-code-pi-adapter/src/extension.mjs",
]);

const localTraceCoreSources = new Set([
  "packages/npm/memorax-code/lib/setup-diagnostics.mjs",
  "packages/npm/memorax-code/lib/update-diagnostics.mjs",
  "packages/ts/memorax-code-adapter-common/src/deployment-failure.mjs",
  "packages/ts/memorax-code-adapter-common/src/diagnostic-record.mjs",
  "packages/ts/memorax-code-adapter-common/src/hooks/hook-diagnostics.mjs",
  "packages/ts/memorax-code-backend/src/memory/background-diagnostics.ts",
  "packages/ts/memorax-code-backend/src/memory/cli-diagnostics.ts",
  "packages/ts/memorax-code-backend/src/lifecycle/cli-diagnostics.ts",
  "packages/ts/memorax-code-backend/src/lifecycle/diagnostic-history.ts",
  "packages/ts/memorax-code-backend/src/memory/reminder-trace-recorder.ts",
  "packages/ts/memorax-code-backend/src/trace/cache.ts",
  "packages/ts/memorax-code-backend/src/trace/config.ts",
  "packages/ts/memorax-code-backend/src/trace/context.ts",
  "packages/ts/memorax-code-backend/src/trace/project.ts",
  "packages/ts/memorax-code-backend/src/trace/store.ts",
]);

const providerTransportSources = new Set([
  "packages/ts/memorax-code-backend/src/provider/attribution/client.ts",
  "packages/ts/memorax-code-backend/src/provider/jev/adapter.ts",
  "packages/ts/memorax-code-backend/src/provider/memorax/adapter.ts",
  "packages/ts/memorax-code-backend/src/provider/memorax/http.ts",
]);

const reviewedTraceAwareOutboundSources = new Set([
  // Reads the current turn only to resolve workspace scope; memory payload
  // construction remains centralized in provider/memorax/adapter.ts.
  "packages/ts/memorax-code-backend/src/memory/cli.ts",
]);

const reviewedBackgroundDiagnosticSources = new Set([
  // Failure-only projections write fixed local diagnostics, never read diagnostic
  // or trace artifacts, and never add diagnostic fields to outbound payloads.
  "packages/ts/memorax-code-adapter-common/src/backend-command.mjs",
  "packages/ts/memorax-code-adapter-common/src/hooks/ensure-backend-runner.mjs",
  "packages/ts/memorax-code-backend/src/memory/automatic-writeback.ts",
]);

const providerTransportSourcePrefixes = [
  "packages/ts/memorax-code-backend/src/provider/attribution/",
  "packages/ts/memorax-code-backend/src/provider/jev/",
  "packages/ts/memorax-code-backend/src/provider/memorax/",
];
const lifecycleContractsSource =
  "packages/ts/memorax-code-backend/src/lifecycle/contracts.ts";
const lifecycleFetchTypeProperty = /^\s*fetch\?:\s*typeof\s+fetch;\s*$/m;
const nestedProviderTransportImport =
  /from\s+["'](?:\.\.?\/)+provider\/(?:memorax|jev)\/(?:adapter|http)\.js["']/;
const siblingProviderTransportImport =
  /from\s+["']\.\/(?:adapter|http)\.js["']/;

const attributionProvider = "packages/ts/memorax-code-backend/src/provider/attribution/";
const attributionTransportImport =
  /(?:\b(?:postAttributionJson|createAttributionDelivery)\b|(?:from\s*|import\s*\(?\s*|require\s*\(\s*)["'][^"']*\/(?:provider\/attribution\/[^"']+|attribution\/delivery\.[jt]s)["'])/;
const attributionSiblingImport =
  /(?:from\s*|import\s*\(?\s*|require\s*\(\s*)["']\.\.?\/[^"']+\.js["']/;
const attributionPayloadFields = new Set([
  "install_id", "utm_source", "plugin_version", "events", "event_id", "event_name", "event_time", "user_id",
]);

const backendCommandDependency =
  /(?:\bpostBackendCommand\b|(?:from\s*|import\s*\()\s*["'][^"']*\/backend-command\.mjs["'])/;

const networkCapabilityPatterns = [
  [/\bfetch(?:Impl)?\b/, "fetch"],
  [/\b(?:WebSocket|XMLHttpRequest)\b/, "browser network API"],
  [/node:(?:http|https|http2|net|tls|dgram)\b/, "Node network module"],
  [/(?:^|[^A-Za-z0-9_])(?:curl|wget)(?:[^A-Za-z0-9_]|$)/m, "external network command"],
];

const outboundCapabilityPatterns = [
  [/\b(?:fetch|fetchImpl)\s*\(/, "HTTP request"],
  [/\b(?:invokeMemoraxMemoryProvider|callMemo(?:Search|Add))\s*\(/, "MemoraX request"],
  [/\bevaluateJevSearch\s*\(/, "Jev request"],
  [/\bnew\s+(?:WebSocket|XMLHttpRequest)\b/, "browser network request"],
  [/node:(?:https|http2|net|tls|dgram)\b/, "outbound-capable Node network module"],
  [/(?:^|[^A-Za-z0-9_])(?:curl|wget)(?:[^A-Za-z0-9_]|$)/m, "external network command"],
];

const localTraceStorageDependency =
  /(?:from\s+["'](?:\.\.?\/)+trace\/(?:config|store)\.js["']|\bclientTracePaths\b|\bmemoraxCodeHomeForTrace\b|(?:diagnostic-record\.mjs|cli-diagnostics\.js|diagnostic-history\.js))/;

const backgroundDiagnosticDependency = /(?:hook-diagnostics\.mjs|background-diagnostics\.js)/;

export async function collectLocalTraceOnlyFailures({
  repoRoot = defaultRepoRoot,
  artifactRoots = [],
  includeSource = true,
} = {}) {
  const failures = [];
  if (includeSource) {
    const modules = [];
    for (const path of trackedFiles(repoRoot)) {
      await inspectFile(resolve(repoRoot, path), path, {
        failures,
        sourcePath: path, modules,
      });
    }
    inspectModules(modules, failures);
    for (const entry of reviewedNetworkSources) {
      if (!lstatSync(join(repoRoot, entry), { throwIfNoEntry: false })?.isFile()) {
        failures.push(`${entry}: reviewed network source is missing or is not a file`);
      }
    }
  }
  for (const artifactRoot of artifactRoots) {
    const root = resolve(artifactRoot);
    const modules = [];
    await walk(root, async (path, artifactPath) => {
      await inspectFile(path, artifactPath, {
        failures,
        sourcePath: sourcePathForArtifact(artifactPath), modules,
      });
    }, failures);
    inspectModules(modules, failures);
  }
  return failures;
}

export async function assertLocalTraceOnly(options = {}) {
  const failures = await collectLocalTraceOnlyFailures(options);
  if (failures.length === 0) return;
  throw new Error([
    "Local-only trace contract failed:",
    ...failures.map((failure) => `- ${failure}`),
  ].join("\n"));
}

function parseArgs(argv) {
  const roots = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== "--artifact") {
      throw new Error(`unknown argument: ${argv[index]}`);
    }
    const value = argv[++index];
    if (!value) throw new Error("--artifact requires a directory");
    roots.push(value);
  }
  return roots;
}

function trackedFiles(repoRoot) {
  const result = spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "packages"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 10_000,
      killSignal: "SIGKILL",
    },
  );
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || result.error?.message || "git ls-files failed");
  }
  return result.stdout.split("\0").filter(Boolean);
}

async function inspectFile(path, displayPath, options) {
  let content;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "EISDIR") return;
    throw error;
  }
  if (options.sourcePath && isProductionSource(options.sourcePath)) {
    options.modules.push({ content, sourcePath: options.sourcePath });
  }
}

function isProductionSource(path) {
  return productionRoots.some((prefix) => path.startsWith(prefix))
    || adapterProductionSource.test(path);
}

function inspectModules(modules, failures) {
  // Resolve relative imports using the source names normalized from dist.
  // A barrel file must not hide the transport from a trace-reading caller.
  const exposed = new Set();
  for (const item of modules) {
    const { content, sourcePath } = item;
    item.imports = [...content.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.\.?\/[^"']+)["']/g)]
      .map(([, name]) => posix.join(posix.dirname(sourcePath), name).replace(/\.js$/, ".ts"));
    item.direct = attributionTransportImport.test(content)
      || (sourcePath.startsWith(attributionProvider) && attributionSiblingImport.test(content))
      || item.imports.some((name) => name.endsWith("/attribution/delivery.ts"));
    item.reexports = /\bexport\s*(?:\*|\{)/.test(content);
  }
  let count;
  do {
    count = exposed.size;
    for (const item of modules) {
      if (!exposed.has(item.sourcePath) && (item.direct || item.imports.some((name) => exposed.has(name)))
        && (item.reexports || exposesTransport(item, exposed))) exposed.add(item.sourcePath);
    }
  } while (count !== exposed.size);
  for (const item of modules) {
    const attribution = item.direct || item.imports.some((name) => exposed.has(name));
    inspectProductionSource(item.content, item.sourcePath, failures, attribution);
  }
}

// A wrapper can expose a factory through a return or an exported alias.
// Merely composing the Backend once during server setup does not expose it.
function exposesTransport({ content, sourcePath }, exposed) {
  if (!/\bexport\b/.test(content)) return false;
  const bindings = new Set(["postAttributionJson", "createAttributionDelivery"]);
  for (const [, spec, path] of content.matchAll(/\bimport\s+([\w$\s{},*]+?)\s+from\s*["'](\.\.?\/[^"']+)["']/g)) {
    const target = posix.join(posix.dirname(sourcePath), path).replace(/\.js$/, ".ts");
    if (!target.endsWith("/attribution/delivery.ts") && !target.startsWith(attributionProvider) && !exposed.has(target)) continue;
    for (const symbol of spec.replace(/[{}]/g, "").split(",")) {
      const local = symbol.trim().split(/\s+as\s+/).at(-1);
      if (local) bindings.add(local);
    }
  }
  const declarations = [...content.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*([\w$]+)\s*(?=;|\n|$)/g)];
  let count;
  do {
    count = bindings.size;
    for (const [, left, right] of declarations) if (bindings.has(right)) bindings.add(left);
  } while (bindings.size !== count);
  for (const [, value] of content.matchAll(/(?:\breturn\b|=>|\bexport\s+(?:default\b|(?:const|let|var)\s+[\w$]+\s*=))\s*(?:await\s+)?\(?\s*([\w$]+)/g)) {
    if (bindings.has(value)) return true;
  }
  return false;
}

function inspectProductionSource(content, sourcePath, failures, attribution) {
  const networkCapabilityContent = sourcePath === lifecycleContractsSource
    ? content.replace(lifecycleFetchTypeProperty, "")
    : content;
  const capabilities = networkCapabilityPatterns
    .filter(([pattern]) => pattern.test(networkCapabilityContent))
    .map(([, label]) => label);
  const outboundCapabilities = outboundCapabilityPatterns
    .filter(([pattern]) => pattern.test(content))
    .map(([, label]) => label);
  // The composition root schedules retention cleanup. Exclude only those
  // two exact imports. Any new trace reader there still triggers the gate.
  const traceInput = sourcePath.endsWith("/app/backend-server.ts")
    ? content.replace(/^import \{ TRACE_RUNTIME_CLIENTS \} from "\.\.\/trace\/config\.js";$/m, "")
      .replace(/^import \{ pruneExpiredTraceSessionsForClient \} from "\.\.\/trace\/store\.js";$/m, "")
    : content;
  if (attribution || importsProviderTransport(content, sourcePath)) {
    capabilities.push("provider transport import");
    outboundCapabilities.push("provider transport import");
  }
  if (backendCommandDependency.test(content)) {
    capabilities.push("Backend command transport");
    outboundCapabilities.push("Backend command transport");
  }
  if (capabilities.length > 0) {
    if (localTraceCoreSources.has(sourcePath)) {
      failures.push(`${sourcePath}: local trace core depends on network capability (${capabilities.join(", ")})`);
    } else if (!reviewedNetworkSources.has(sourcePath)) {
      failures.push(`${sourcePath}: undeclared network-capable production module (${capabilities.join(", ")})`);
    }
  }
  if (
    (localTraceStorageDependency.test(traceInput)
      || (backgroundDiagnosticDependency.test(content) && !reviewedBackgroundDiagnosticSources.has(sourcePath)))
    && (outboundCapabilities.length > 0 || providerTransportSources.has(sourcePath))
    && (attribution || !reviewedTraceAwareOutboundSources.has(sourcePath))
  ) {
    failures.push(`${sourcePath}: unreviewed trace-aware outbound bridge`);
  }
  if (sourcePath.startsWith(attributionProvider) || sourcePath.endsWith("/attribution/delivery.ts")) {
    inspectPayloadFields(content, sourcePath, failures);
  }
}

// This static guard supplements exact per-endpoint runtime validation. Follow
// plain local object initializers, aliases and later property assignments.
function inspectPayloadFields(content, sourcePath, failures) {
  const names = new Set();
  const fields = [];
  for (const [, literal, name] of content.matchAll(/JSON\.stringify\(\s*(?:\{([^}]*)\}|([\w$]+))/g)) {
    if (name) names.add(name);
    else fields.push(literal);
  }
  const aliases = [...content.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*([\w$]+)\s*(?=;|\n|$)/g)];
  // Follow mutations of the object that actually reaches JSON.stringify,
  // including named sources and aliases. Unknown computed writes fail closed.
  const assignments = [...content.matchAll(/\bObject\s*\.\s*assign\s*\(\s*([\w$]+)\s*,([^)]*)\)/g)];
  let count;
  do {
    count = names.size;
    for (const [, left, right] of aliases) {
      if (names.has(left) || names.has(right)) { names.add(left); names.add(right); }
    }
    for (const [, target, sources] of assignments) {
      if (!names.has(target)) continue;
      for (const [part, literal, ref] of sources.matchAll(/\{([^{}]*)\}|([\w$]+)|[^,\s]+/g)) {
        if (literal !== undefined) fields.push(literal);
        else if (ref) names.add(ref);
        else if (part) failures.push(sourcePath + ": unexpected attribution field expression");
      }
    }
  } while (count !== names.size);
  for (const [, name, literal] of content.matchAll(/\b([\w$]+)(?:\s*:\s*[\w$<>, ]+)?\s*=\s*\{([^}]*)\}/g)) {
    if (names.has(name)) fields.push(literal);
  }
  for (const [, name, dot, bracket] of content.matchAll(/\b([\w$]+)(?:\.([\w$]+)|\[["']([\w$]+)["']\])\s*=(?!=)/g)) {
    if (names.has(name)) fields.push(dot || bracket);
  }
  for (const literal of new Set(fields)) {
    if (/\.\.\.|\[[^\]]+\]\s*:/.test(literal)) failures.push(sourcePath + ": unexpected attribution field expression");
    for (const [, key] of literal.matchAll(/(?:^|[,\{])\s*["']?([\w$]+)["']?\s*(?=:|,|$)/g)) {
      if (!attributionPayloadFields.has(key)) failures.push(sourcePath + ": unexpected attribution field " + key);
    }
  }
}

function importsProviderTransport(content, sourcePath) {
  return nestedProviderTransportImport.test(content)
    || (
      providerTransportSourcePrefixes.some((prefix) => sourcePath.startsWith(prefix))
      && siblingProviderTransportImport.test(content)
    );
}

async function walk(root, visitor, failures, directory = root) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    const artifactPath = normalizePath(relative(root, path));
    if (entry.isDirectory()) await walk(root, visitor, failures, path);
    else if (entry.isFile()) await visitor(path, artifactPath);
    else if (entry.isSymbolicLink()) {
      const targetType = await safeArtifactSymlinkTarget(root, path, artifactPath, failures);
      if (targetType === "file") await visitor(path, artifactPath);
    } else {
      failures.push(`${artifactPath}: artifact contains an unsupported filesystem entry`);
    }
  }
}

async function safeArtifactSymlinkTarget(root, path, artifactPath, failures) {
  let target;
  try {
    target = await readlink(path);
  } catch (error) {
    failures.push(`${artifactPath}: cannot read artifact symbolic link (${errorCode(error)})`);
    return undefined;
  }
  if (isAbsolute(target)) {
    failures.push(`${artifactPath}: artifact symbolic link must use a relative target`);
    return undefined;
  }
  const lexicalTarget = resolve(dirname(path), target);
  if (!isWithinRoot(root, lexicalTarget)) {
    failures.push(`${artifactPath}: artifact symbolic link escapes artifact root`);
    return undefined;
  }
  let resolvedTarget;
  try {
    resolvedTarget = await realpath(path);
  } catch (error) {
    failures.push(`${artifactPath}: artifact symbolic link target is unavailable (${errorCode(error)})`);
    return undefined;
  }
  const resolvedRoot = await realpath(root);
  if (!isWithinRoot(resolvedRoot, resolvedTarget)) {
    failures.push(`${artifactPath}: artifact symbolic link resolves outside artifact root`);
    return undefined;
  }
  const metadata = await lstat(resolvedTarget);
  if (metadata.isFile()) return "file";
  if (metadata.isDirectory()) return "directory";
  failures.push(`${artifactPath}: artifact symbolic link targets an unsupported filesystem entry`);
  return undefined;
}

function sourcePathForArtifact(rawPath) {
  let path = normalizePath(rawPath).replace(/^package\//, "");
  if (isProductionSource(path)) return path;

  if (path.startsWith("bin/")) {
    return `packages/npm/memorax-code/${path}`;
  }
  if (path.startsWith("lib/memorax-code-adapter-common/src/")) {
    return `packages/ts/memorax-code-adapter-common/src/${path.slice("lib/memorax-code-adapter-common/src/".length)}`;
  }
  if (path.startsWith("lib/memorax-code-backend/dist/") && path.endsWith(".js")) {
    return `packages/ts/memorax-code-backend/src/${path.slice("lib/memorax-code-backend/dist/".length, -3)}.ts`;
  }
  if (path.startsWith("lib/memorax-code-claude-marketplace/plugins/memorax-code-claude-adapter/")) {
    const pluginPath = path.slice("lib/memorax-code-claude-marketplace/plugins/memorax-code-claude-adapter/".length);
    if (pluginPath.startsWith("memorax-code-adapter-common/src/")) {
      return `packages/ts/memorax-code-adapter-common/src/${pluginPath.slice("memorax-code-adapter-common/src/".length)}`;
    }
    if (pluginPath.startsWith("skills/memorax-code/")) {
      return `packages/ts/memorax-code-codex-adapter/skills/memorax-code/${pluginPath.slice("skills/memorax-code/".length)}`;
    }
    return `packages/ts/memorax-code-claude-adapter/${pluginPath}`;
  }
  if (path.startsWith("lib/memorax-code-dsh-adapter/memorax-code-adapter-common/src/")) {
    return `packages/ts/memorax-code-adapter-common/src/${path.slice("lib/memorax-code-dsh-adapter/memorax-code-adapter-common/src/".length)}`;
  }
  const adapter = /^lib\/(memorax-code-[a-z0-9]+(?:-[a-z0-9]+)*-adapter)\/(.+)$/.exec(path);
  if (adapter) {
    const sourcePackage = adapter[2].startsWith("skills/memorax-code/")
      ? "memorax-code-codex-adapter"
      : adapter[1];
    return `packages/ts/${sourcePackage}/${adapter[2]}`;
  }
  if (path.startsWith("lib/") && !path.slice("lib/".length).includes("/")) {
    return `packages/npm/memorax-code/${path}`;
  }
  return undefined;
}

function isWithinRoot(root, path) {
  const relativePath = relative(resolve(root), resolve(path));
  return relativePath === ""
    || (!isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`));
}

function normalizePath(path) {
  return String(path).replaceAll("\\", "/").replace(/^\.\//, "");
}

function errorCode(error) {
  return typeof error?.code === "string" ? error.code : "unknown error";
}

if (isDirectInvocation()) {
  try {
    const artifactRoots = parseArgs(process.argv.slice(2));
    const failures = await collectLocalTraceOnlyFailures({ artifactRoots });
    if (failures.length > 0) {
      for (const failure of failures) console.error(`local-trace-only: ${failure}`);
      process.exitCode = 1;
    } else {
      console.log("Local-only trace contract check passed.");
    }
  } catch (error) {
    console.error(`local-trace-only: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}
