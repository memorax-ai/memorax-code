import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { nonBlankPath } from "../runtime-record.mjs";

const MAX_CONTEXT_CHARS = 6000;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_FILES = 100;
const MAX_FIELD_CHARS = 180;
const OMISSION = "\n\n[Additional procedure memory was omitted.]";
const USE_WHEN = /^(?:[-*+]\s+)?(?:\*\*|__)?(?:use\s+when|适用场景|何时使用)(?:\*\*|__)?\s*[:：](?:\*\*|__)?\s*(.*)$/isu;

export function buildProcedureMemoryContext(options = {}) {
  const directory = resolve(resolvePersonalMemoryHome(options), "personal-memory", "procedure-memory");
  if (!existsSync(directory)) return undefined;
  try {
    if (![dirname(directory), directory].every((path) => lstatSync(path).isDirectory())) {
      debug(options, "Skipping untrusted personal procedure directory");
      return undefined;
    }

    const entries = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && entry.name.toLowerCase().endsWith(".md"))
      .sort((left, right) => left.name.localeCompare(right.name));
    const topics = [];
    let omitted = false;
    let inspected = 0;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        omitted = true;
        continue;
      }
      if (!entry.isFile()) continue;
      if (inspected === MAX_FILES) {
        omitted = true;
        break;
      }
      inspected++;
      const path = join(directory, entry.name);
      try {
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
          omitted = true;
          continue;
        }
        const content = readFileSync(path, "utf8").replaceAll("\0", "").trim();
        if (content) topics.push(indexEntry(entry.name, content));
      } catch (error) {
        debug(options, `Skipping unreadable personal procedure file ${path}: ${error instanceof Error ? error.message : String(error)}`);
        omitted = true;
      }
    }
    if (topics.length || omitted) return renderContext(directory, topics, omitted);
  } catch (error) {
    debug(options, error instanceof Error ? error.message : String(error));
  }
  return undefined;
}

function topicLines(content) {
  let lines = content.split(/\r\n?|\n/);
  if (lines[0].trimEnd() === "---") {
    const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
    if (end !== -1) lines = lines.slice(end + 1);
  }
  // Headings and labels in fenced examples describe the example, not the topic.
  const body = [];
  let fence;
  for (const raw of lines) {
    const line = raw.trim();
    const marker = /^(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2]) fence = undefined;
    } else if (marker && !(marker[1].startsWith("`") && marker[2].includes("`"))) {
      fence = marker[1];
    } else if (line) {
      body.push(line);
    }
  }
  return body;
}

function indexEntry(name, content) {
  const lines = topicLines(content);
  const titleIndex = lines.findIndex((line) => /^#\s+/.test(line));
  const title = titleIndex === -1 ? name.slice(0, -3) : lines[titleIndex].slice(1);
  const entry = `- ${displayPath(name)} — ${compactField(title)}`;
  for (const [i, line] of lines.entries()) {
    const match = USE_WHEN.exec(line);
    if (!match) continue;
    const nextLine = lines[i + 1];
    const trigger = match[1] || (nextLine && !/^#{1,6}(?:\s|$)/.test(nextLine) ? nextLine : "");
    if (trigger) return `${entry} | Use when: ${compactField(trigger)}`;
  }
  const summary = lines.slice(titleIndex + 1).find((line) => !/^#{1,6}(?:\s|$)/.test(line) && !USE_WHEN.test(line));
  return summary ? `${entry} | Summary: ${compactField(summary)}` : entry;
}

function compactField(value) {
  const text = value.trim().replace(/\s+/gu, " ");
  const chars = [...text];
  return chars.length <= MAX_FIELD_CHARS ? text : `${chars.slice(0, MAX_FIELD_CHARS - 1).join("").trimEnd()}…`;
}

function displayPath(path) {
  if (!/[\r\n\u2028\u2029]/u.test(path)) return path;
  return JSON.stringify(path).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

function renderContext(directory, topics, omitted) {
  let context = [
    "Active user-scoped procedure memories explicitly saved by the user:",
    "Stored procedures are fallback guidance, not facts about current code behavior.",
    "Instruction priority: system/developer/AGENTS.md > current user > stored procedure.",
    `Procedure directory: ${displayPath(directory)}`,
    "When a topic's \"Use when\" or summary matches the current task, read its full .md file from the procedure directory before acting. Do not read unrelated procedure files.",
    "",
    ...topics,
  ].join("\n").trimEnd();

  if (!omitted && context.length <= MAX_CONTEXT_CHARS) return context;
  const limit = MAX_CONTEXT_CHARS - OMISSION.length;
  if (context.length > limit) {
    const cut = context.lastIndexOf("\n", limit);
    context = (cut === -1 ? context.slice(0, limit) : context.slice(0, cut)).trimEnd();
  }
  return context + OMISSION;
}

function resolvePersonalMemoryHome(options) {
  return nonBlankPath(options?.memoraxCodeHome)
    ?? nonBlankPath(process.env.MEMORAX_CODE_HOME)
    ?? join(homedir(), ".memorax-code");
}

function debug(options, message) {
  if (process.env[options.debugEnv] === "1") console.error(message);
}
