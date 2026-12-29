#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runBackendEntrypoint } from "../lib/run-entrypoint.mjs";

const lightweight = process.argv[2] === "--lightweight";
if (lightweight) process.argv.splice(2, 1);
const args = process.argv.slice(2);

if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  console.log(`Usage: memorax-cli [status|search|add] [options]

Use memorax-cli --lightweight COMMAND to select the private memory-only account.

Memory commands:
  status [--json] [--config-only]
  search --query TEXT [--session-id ID] [--limit N] [--json]
  add --memory TEXT --type TYPE --reason REASON [--session-id ID] [--content-type code]

Run the command from the active task workspace so MemoraX Code can enforce its repository scope.`);
  process.exit(0);
}

if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const pkg = JSON.parse(readFileSync(join(scriptDir, "..", "package.json"), "utf8"));
  console.log(`memorax-cli ${pkg.version}`);
  process.exit(0);
}

if (args.includes("--lightweight")) {
  console.error("Use --lightweight once before the command.");
  process.exit(2);
}

if (lightweight) {
  try {
    if (!["status", "search", "add"].includes(args[0])) throw new Error("unsupported command");
    const { selectLightweightAccount } = await import("../lib/lightweight-account.mjs");
    selectLightweightAccount();
  } catch {
    const error = "Lightweight account unavailable. Check account overrides or run memorax-code setup --lightweight.";
    if (args.includes("--json")) console.log(JSON.stringify({ ok: false, errorCode: "LIGHTWEIGHT_ACCOUNT_UNAVAILABLE", error }));
    else console.error(error);
    process.exit(1);
  }
}
await runBackendEntrypoint("memorax-cli.js");
