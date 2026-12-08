#!/usr/bin/env node

import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import {
  dirname,
  extname,
  join,
  normalize,
  relative,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";
import { CLIENT_DESCRIPTORS } from "../packages/ts/memorax-code-adapter-common/src/clients/client-descriptors.mjs";
import { renderDefaultConfigSections } from "../packages/ts/memorax-code-adapter-common/src/memorax-code-config-defaults.mjs";

const CLIENT_GUIDES = [
  "README.md",
  "README.zh.md",
  "SECURITY.md",
  "ARCHITECTURE.md",
];
const NPM_README = join("packages", "npm", "memorax-code", "README.md");
const SHIPPED_DOCS_MANIFEST = join(
  "packages",
  "npm",
  "memorax-code",
  "shipped-docs.json",
);
const OPTIONAL_REPO_DOCS = [
  "CHANGELOG.md",
  join(".github", "pull_request_template.md"),
];
const CANONICAL_SKILL_DIR = join(
  "packages",
  "ts",
  "memorax-code-codex-adapter",
  "skills",
  "memorax-code",
);
const CONFIG_DEFAULTS_MODULE = join(
  "packages",
  "ts",
  "memorax-code-adapter-common",
  "src",
  "memorax-code-config-defaults.mjs",
);
const SKILL_TEXT_EXTENSIONS = new Set([".md", ".yaml", ".yml", ".json", ".mjs"]);

export function checkDocumentation(repositoryRoot = process.cwd()) {
  const root = resolve(repositoryRoot);
  const errors = [];
  const anchorCache = new Map();
  const docsRoot = join(root, "docs");
  const publicMarkdown = [
    ...[...CLIENT_GUIDES, "CONTRIBUTING.md", "AGENTS.md", NPM_README]
      .map((file) => join(root, file)),
    ...(existsSync(docsRoot) ? markdownFiles(docsRoot) : []),
    ...OPTIONAL_REPO_DOCS
      .map((file) => join(root, file))
      .filter((file) => existsSync(file)),
  ];

  for (const path of publicMarkdown) {
    const file = displayPath(root, path);
    const requiresClients = CLIENT_GUIDES.includes(file);
    if (!existsSync(path)) {
      if (requiresClients) errors.push(`${file} is missing`);
      continue;
    }
    const text = readFileSync(path, "utf8");
    if (requiresClients) {
      for (const { id } of CLIENT_DESCRIPTORS) {
        if (!new RegExp(`\\b${id}\\b`, "i").test(text)) {
          errors.push(`${file} is missing supported client ${id}`);
        }
      }
    }
    checkPersonalPaths(root, path, text, errors);
    checkRelativeLinks(root, path, text, errors, anchorCache);
    if (file === ".github/pull_request_template.md") {
      checkPlainTextDocAnchors(root, path, text, errors, anchorCache);
    }
  }

  checkSkillAndAgentAssets(root, errors, anchorCache);
  checkVerificationProfileMakeTargets(root, errors);
  checkDefaultConfigDocumentation(root, errors);
  checkShippedDocs(root, errors);
  return errors;
}

function markdownFiles(directory) {
  const paths = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) paths.push(...markdownFiles(path));
    else if (entry.isFile() && extname(entry.name).toLowerCase() === ".md") {
      paths.push(path);
    }
  }
  return paths;
}

function regularFilesByExtension(directory, allowedExtensions) {
  const paths = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) paths.push(...regularFilesByExtension(path, allowedExtensions));
    else if (stat.isFile() && allowedExtensions.has(extname(entry.name).toLowerCase())) {
      paths.push(path);
    }
  }
  return paths;
}

function checkSkillAndAgentAssets(root, errors, anchorCache) {
  const assetPaths = [];
  const canonicalSkillRoot = join(root, CANONICAL_SKILL_DIR);
  if (existsSync(canonicalSkillRoot) && !lstatSync(canonicalSkillRoot).isSymbolicLink()) {
    assetPaths.push(...regularFilesByExtension(canonicalSkillRoot, SKILL_TEXT_EXTENSIONS));
  }

  const tsPackagesRoot = join(root, "packages", "ts");
  if (existsSync(tsPackagesRoot) && !lstatSync(tsPackagesRoot).isSymbolicLink()) {
    for (const entry of readdirSync(tsPackagesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^memorax-code-.+-adapter$/.test(entry.name)) continue;
      const agentsRoot = join(tsPackagesRoot, entry.name, "agents");
      if (!existsSync(agentsRoot) || lstatSync(agentsRoot).isSymbolicLink()) continue;
      assetPaths.push(...regularFilesByExtension(agentsRoot, SKILL_TEXT_EXTENSIONS));
    }
  }

  for (const path of assetPaths.sort()) {
    const text = readFileSync(path, "utf8");
    checkPersonalPaths(root, path, text, errors);
    if (extname(path).toLowerCase() === ".md") {
      checkRelativeLinks(root, path, text, errors, anchorCache);
    }
  }
}

export function extractMarkdownAnchors(text) {
  const anchors = new Set();
  const slugCounts = new Map();
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const match of line.matchAll(/<[a-zA-Z][^>]*\b(?:id|name)=["']([^"']+)["']/g)) {
      anchors.add(match[1]);
    }
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (!heading) continue;
    const slug = headingSlug(heading[1]);
    if (!slug) continue;
    const seen = slugCounts.get(slug) ?? 0;
    slugCounts.set(slug, seen + 1);
    anchors.add(seen === 0 ? slug : `${slug}-${seen}`);
  }
  return anchors;
}

function headingSlug(rawHeading) {
  let text = String(rawHeading).trim().replace(/\s+#+$/, "");
  text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  text = text.replace(/<[^>]+>/g, "");
  // Strip inline-code ticks and emphasis delimiters while preserving underscores inside identifiers/code.
  const codeSegments = [];
  text = text.replace(/`([^`]+)`/g, (_, inner) => {
    const token = `\u0000${codeSegments.length}\u0000`;
    codeSegments.push(inner);
    return token;
  });
  text = text.replace(/(?<![\p{L}\p{N}])__([^_]+)__(?![\p{L}\p{N}])/gu, "$1");
  text = text.replace(/(?<![\p{L}\p{N}])_([^_]+)_(?![\p{L}\p{N}])/gu, "$1");
  text = text.replace(/[*~]/g, "");
  text = text.replace(/\u0000(\d+)\u0000/g, (_, idx) => codeSegments[Number(idx)]);
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

function anchorsForFile(path, anchorCache) {
  let anchors = anchorCache.get(path);
  if (!anchors) {
    anchors = extractMarkdownAnchors(readFileSync(path, "utf8"));
    anchorCache.set(path, anchors);
  }
  return anchors;
}

function checkPersonalPaths(root, path, text, errors) {
  const patterns = [
    /\/Users\/[^/\s]+\/[^\s]*/g,
    /\b[A-Za-z]:\\Users\\[^\\\s]+\\[^\s]*/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      errors.push(
        `${displayPath(root, path)}:${lineNumber(text, match.index)} `
        + `contains a personal absolute path: ${match[0]}`,
      );
    }
  }
}

function checkRelativeLinks(root, path, text, errors, anchorCache) {
  let fenced = false;
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const match of line.matchAll(/!?\[[^\]]*]\(([^)\n]+)\)/g)) {
      const rawTarget = linkTarget(match[1]);
      if (!rawTarget || isExternalLink(rawTarget)) continue;
      if (rawTarget.startsWith("/")) {
        errors.push(
          `${displayPath(root, path)}:${index + 1} `
          + `uses an absolute local Markdown link: ${rawTarget}`,
        );
        continue;
      }
      const hashIndex = rawTarget.indexOf("#");
      const rawPath = (hashIndex >= 0 ? rawTarget.slice(0, hashIndex) : rawTarget).split("?", 1)[0];
      const rawFragment = hashIndex >= 0 ? rawTarget.slice(hashIndex + 1) : "";
      let resolved = path;
      if (rawPath) {
        let decodedPath;
        try {
          decodedPath = decodeURIComponent(rawPath);
        } catch {
          errors.push(
            `${displayPath(root, path)}:${index + 1} `
            + `contains an invalid encoded Markdown link: ${rawTarget}`,
          );
          continue;
        }
        resolved = normalize(resolve(dirname(path), decodedPath));
        if (!existsSync(resolved)) {
          errors.push(
            `${displayPath(root, path)}:${index + 1} `
            + `links to missing path: ${rawTarget}`,
          );
          continue;
        }
      }
      if (!rawFragment) continue;
      if (extname(resolved).toLowerCase() !== ".md") continue;
      let decodedFragment;
      try {
        decodedFragment = decodeURIComponent(rawFragment);
      } catch {
        errors.push(
          `${displayPath(root, path)}:${index + 1} `
          + `contains an invalid encoded Markdown anchor: ${rawTarget}`,
        );
        continue;
      }
      const anchors = anchorsForFile(resolved, anchorCache);
      if (!anchors.has(decodedFragment) && !anchors.has(decodedFragment.toLowerCase())) {
        errors.push(
          `${displayPath(root, path)}:${index + 1} `
          + `links to missing anchor: ${rawTarget}`,
        );
      }
    }
  }
}

function checkPlainTextDocAnchors(root, path, text, errors, anchorCache) {
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    for (const match of line.matchAll(/\b((?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.md)#([A-Za-z0-9\p{L}_-]+)/gu)) {
      const [rawRef, docRel, fragment] = match;
      const resolved = normalize(resolve(root, docRel));
      if (!existsSync(resolved)) {
        errors.push(`${displayPath(root, path)}:${index + 1} references missing path: ${rawRef}`);
        continue;
      }
      const anchors = anchorsForFile(resolved, anchorCache);
      if (!anchors.has(fragment) && !anchors.has(fragment.toLowerCase())) {
        errors.push(`${displayPath(root, path)}:${index + 1} references missing anchor: ${rawRef}`);
      }
    }
  }
}

function checkVerificationProfileMakeTargets(root, errors) {
  const contributingPath = join(root, "CONTRIBUTING.md");
  const makefilePath = join(root, "Makefile");
  if (!existsSync(contributingPath) || !existsSync(makefilePath)) return;
  const lines = readFileSync(contributingPath, "utf8").split(/\r?\n/);
  let start = -1;
  let headingLevel = 0;
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(?:```|~~~)/.test(lines[i])) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const match = lines[i].match(/^(#{1,6})\s+(.*)$/);
    if (match && headingSlug(match[2]) === "verification-profiles") {
      start = i;
      headingLevel = match[1].length;
      break;
    }
  }
  if (start < 0) return;
  let end = lines.length;
  fenced = false;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*(?:```|~~~)/.test(lines[i])) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const match = lines[i].match(/^(#{1,6})\s+/);
    if (match && match[1].length <= headingLevel) {
      end = i;
      break;
    }
  }
  const sectionText = lines.slice(start + 1, end).join("\n");
  const makefile = readFileSync(makefilePath, "utf8");
  const declaredTargets = new Set(
    [...makefile.matchAll(/^([a-zA-Z0-9_.-]+):/gm)].map((match) => match[1]),
  );
  for (const match of sectionText.matchAll(/`make\s+([^`\n]+)`/g)) {
    const tokens = match[1].trim().split(/\s+/);
    for (const token of tokens) {
      if (token.startsWith("-") || token.includes("=")) continue;
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(token)) break;
      if (!declaredTargets.has(token)) {
        errors.push(
          `CONTRIBUTING.md#verification-profiles references missing Makefile target: make ${token}`,
        );
      }
    }
  }
}

function checkDefaultConfigDocumentation(root, errors) {
  const configDocPath = join(root, "docs", "configuration.md");
  const configDefaultsPath = join(root, CONFIG_DEFAULTS_MODULE);
  if (!existsSync(configDocPath) || !existsSync(configDefaultsPath)) return;
  const docText = readFileSync(configDocPath, "utf8");
  const sections = parseRenderedDefaultSections(renderDefaultConfigSections());
  for (const [section, keys] of sections) {
    if (section.startsWith("trace.")) {
      if (!docText.includes(`[${section}]`)) {
        errors.push(`docs/configuration.md is missing default config section [${section}]`);
      }
      continue;
    }
    const hasSectionHeader = docText.includes(`[${section}]`);
    const hasAllDottedKeys = keys.length > 0 && keys.every((key) => docText.includes(`${section}.${key}`));
    if (!hasSectionHeader && !hasAllDottedKeys) {
      errors.push(`docs/configuration.md is missing default config section [${section}]`);
    }
  }
}

function parseRenderedDefaultSections(tomlText) {
  const sections = new Map();
  let current = null;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) {
      current = header[1].trim();
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    const assignment = line.match(/^([a-zA-Z0-9_-]+)\s*=/);
    if (current && assignment) {
      sections.get(current).push(assignment[1]);
    }
  }
  return sections;
}

function linkTarget(raw) {
  const value = String(raw).trim();
  if (!value) return "";
  if (value.startsWith("<")) {
    const end = value.indexOf(">");
    return end > 0 ? value.slice(1, end) : value;
  }
  return value.split(/\s+/, 1)[0];
}

function isExternalLink(target) {
  return /^(?:https?:|mailto:|data:|app:)/i.test(target);
}

function ignoredLink(target) {
  return target.startsWith("#") || isExternalLink(target);
}

function checkShippedDocs(root, errors) {
  const manifestPath = join(root, SHIPPED_DOCS_MANIFEST);
  const readmePath = join(root, NPM_README);
  if (!existsSync(manifestPath)) {
    errors.push(`${SHIPPED_DOCS_MANIFEST} is missing`);
    return;
  }
  if (!existsSync(readmePath)) {
    errors.push(`${NPM_README} is missing`);
    return;
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    errors.push(`${SHIPPED_DOCS_MANIFEST} is invalid JSON: ${error.message}`);
    return;
  }
  if (!Array.isArray(manifest)
    || manifest.some((name) => typeof name !== "string"
      || !/^(?:[a-z0-9][a-z0-9.-]*\/)*[a-z0-9][a-z0-9.-]*\.md$/i.test(name)
      || name.split("/").some((part) => part === "." || part === ".."))
    || new Set(manifest).size !== manifest.length) {
    errors.push(`${SHIPPED_DOCS_MANIFEST} is not a unique relative Markdown path list`);
    return;
  }

  const sorted = [...manifest].sort((left, right) => left.localeCompare(right));
  if (manifest.some((name, index) => name !== sorted[index])) {
    errors.push(`${SHIPPED_DOCS_MANIFEST} must be sorted`);
  }
  for (const name of manifest) {
    if (!existsSync(join(root, "docs", name))) {
      errors.push(`npm shipped doc is missing from docs/: ${name}`);
    }
  }

  const readme = readFileSync(readmePath, "utf8");
  const referenced = [
    ...new Set(
      [...readme.matchAll(/\bdocs\/((?:[a-z0-9][a-z0-9.-]*\/)*[a-z0-9][a-z0-9.-]*\.md)\b/gi)]
        .map((match) => match[1]),
    ),
  ].sort((left, right) => left.localeCompare(right));
  if (JSON.stringify(referenced) !== JSON.stringify(sorted)) {
    errors.push(
      `${NPM_README} docs references must exactly match `
      + `${SHIPPED_DOCS_MANIFEST}: expected [${sorted.join(", ")}], `
      + `found [${referenced.join(", ")}]`,
    );
  }

  const shipped = new Set(manifest);
  const docsRoot = join(root, "docs");
  for (const name of manifest) {
    const sourcePath = join(docsRoot, name);
    if (!existsSync(sourcePath)) continue;
    const text = readFileSync(sourcePath, "utf8");
    for (const { rawTarget, line } of markdownLinks(text)) {
      const target = linkTarget(rawTarget);
      if (!target || ignoredLink(target)) continue;
      const targetWithoutSuffix = target.split("#", 1)[0].split("?", 1)[0];
      if (!targetWithoutSuffix) continue;
      let decoded;
      try {
        decoded = decodeURIComponent(targetWithoutSuffix);
      } catch {
        continue;
      }
      const resolved = normalize(resolve(dirname(sourcePath), decoded));
      const packagedTarget = relative(docsRoot, resolved).replaceAll("\\", "/");
      if (packagedTarget === ".." || packagedTarget.startsWith("../")) {
        errors.push(
          `npm shipped doc ${name}:${line} links outside the packaged docs: ${target}`,
        );
      } else if (extname(packagedTarget).toLowerCase() === ".md"
        && !shipped.has(packagedTarget)) {
        errors.push(
          `npm shipped doc ${name}:${line} links to an unshipped document: ${packagedTarget}`,
        );
      }
    }
  }
}

function markdownLinks(text) {
  const links = [];
  let fenced = false;
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const match of line.matchAll(/!?\[[^\]]*]\(([^)\n]+)\)/g)) {
      links.push({ rawTarget: match[1], line: index + 1 });
    }
  }
  return links;
}

function lineNumber(text, offset = 0) {
  return text.slice(0, offset).split(/\r?\n/).length;
}

function displayPath(root, path) {
  return relative(root, path).replaceAll("\\", "/");
}

function isMainModule() {
  return process.argv[1]
    && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  const errors = checkDocumentation();
  if (errors.length > 0) {
    console.error("Documentation contract check failed:");
    for (const error of errors) console.error(`- ${error}`);
    process.exitCode = 1;
  } else {
    console.log("Documentation contract check passed.");
  }
}
