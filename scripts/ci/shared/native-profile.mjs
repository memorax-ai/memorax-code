// Shared argument and receipt boundary; native suites remain the content authority.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";

export function parseNativeProfile(args, env = process.env, { native = false } = {}) {
  const positional = [], seen = new Set();
  let profile = "full", includeRepoMemory = false, reportPath = env.MEMORAX_ACCEPTANCE_REPORT_PATH;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--") || (native && ["--late-approval", "--interrupt-case"].includes(arg))) { positional.push(arg); continue; }
    if (!["--profile", "--include-repo-memory", "--report"].includes(arg) || seen.has(arg)) throw new Error("NATIVE_PROFILE_ARGUMENTS_INVALID");
    seen.add(arg);
    if (arg === "--include-repo-memory") includeRepoMemory = true;
    else {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error("NATIVE_PROFILE_ARGUMENTS_INVALID");
      if (arg === "--profile") profile = value; else reportPath = value;
    }
  }
  if (!["full", "probe"].includes(profile) || (includeRepoMemory && profile !== "probe")) throw new Error("NATIVE_PROFILE_INVALID");
  return { positional, profile, includeRepoMemory, reportPath };
}
export function configureNativeProfile() {
  const options = parseNativeProfile(process.argv.slice(2), process.env, { native: true });
  process.argv.splice(2, Infinity, ...options.positional);
  process.env.MEMORAX_NATIVE_PROFILE = options.profile;
  return options;
}
export function writeSuiteReceipt(name, report) {
  const directory = process.env.MEMORAX_NATIVE_SUITE_RESULT_DIR;
  if (!directory) return;
  if (!/^[a-z][a-z0-9-]+$/.test(name)) throw new Error("NATIVE_RECEIPT_NAME_INVALID");
  mkdirSync(directory, { recursive: true });
  const version = report.codexVersion ?? report.claudeVersion ?? report.openCodeVersion ?? report.codebuddyVersion ?? report.runtimeVersion ?? report.bundledRuntimeVersion;
  const safeCode = (value) => typeof value === "string" && /^[A-Z][A-Z0-9_]{0,95}$/.test(value) ? value : null;
  const safeStage = typeof report.stage === "string" && /^[A-Za-z0-9 _./-]{1,120}$/.test(report.stage) ? report.stage : null;
  const receiverErrors = Array.isArray(report.receiverErrors) ? report.receiverErrors.map(safeCode).filter(Boolean).slice(0, 12) : [];
  writeFileSync(join(directory, `${name}.json`), JSON.stringify({ status: report.status,
    cleanupConfirmed: report.cleanup === "PASS", actualVersion: version ?? null,
    code: safeCode(report.error) ?? "NATIVE_CHECK_FAILED",
    ...(safeStage ? { stage: safeStage } : {}),
    ...(Number.isInteger(report.observedModelRequests) ? { observedModelRequests: report.observedModelRequests } : {}),
    ...(Number.isInteger(report.observedMemoryRequests) ? { observedMemoryRequests: report.observedMemoryRequests } : {}),
    ...(receiverErrors.length ? { receiverErrors } : {}) }) + "\n");
}
export async function removeNativeFixture(root, { profile = process.env.MEMORAX_NATIVE_PROFILE, env = process.env, remove = rm, warn = console.warn } = {}) {
  try { await remove(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }); }
  catch (error) {
    // Call only after process and listener cleanup has been confirmed. Product
    // uninstall/retirement errors must never use this ephemeral-directory rule.
    if (profile !== "probe" || env.GITHUB_ACTIONS !== "true" || !["ENOTEMPTY", "EBUSY"].includes(error.code)) throw error;
    const message = `Ephemeral native fixture removal returned ${error.code}; process and port cleanup was confirmed.`;
    warn(`::warning::${message}`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `- Warning: ${message}\n`);
  }
}

// Presentation wrappers are not product contracts. Still require the complete
// installed reference and a parseable native tool result returned to the model.
export function assertReferenceContent(output, expected) {
  const lines = String(output).replaceAll("\r\n", "\n").split("\n").map((line) => line.replace(/^\s*\d+[→|:\t]/, ""));
  const normalized = lines.join("\n");
  const normalizedTrimSpace = lines.map((line) => line.replace(/^ /, "")).join("\n");
  const required = expected.replaceAll("\r\n", "\n").trim().split("\n").filter((line) => line.trim());
  if (!required.every((line) => normalized.includes(line) || normalizedTrimSpace.includes(line))) {
    throw Object.assign(new Error("NATIVE_SKILL_REFERENCE_INCOMPLETE"), { nativeCode: "NATIVE_SKILL_REFERENCE_INCOMPLETE" });
  }
}
export function nativeToolJson(output) {
  const text = String(output), start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw Object.assign(new Error("NATIVE_SKILL_RESULT_JSON_MISSING"), { nativeCode: "NATIVE_SKILL_RESULT_JSON_MISSING" });
  }
  try { return JSON.parse(text.slice(start, end + 1)); } catch {}
  for (let index = start; index >= 0 && index < text.length; index = text.indexOf("{", index + 1)) {
    let depth = 0, inString = false, escaped = false;
    for (let cursor = index; cursor < text.length; cursor += 1) {
      const ch = text[cursor];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          try { return JSON.parse(text.slice(index, cursor + 1)); } catch { break; }
        }
      }
    }
  }
  throw Object.assign(new Error("NATIVE_SKILL_RESULT_JSON_INVALID"), { nativeCode: "NATIVE_SKILL_RESULT_JSON_INVALID" });
}
