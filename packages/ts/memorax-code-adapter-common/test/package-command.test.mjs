import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveHookClaudeCommand } from "../src/clients/claude-command.mjs";
import { readCodeBuddyPackageMetadata, resolveHookCodeBuddyCommand } from "../src/clients/codebuddy-command.mjs";
import { resolveHookCodexCommand } from "../src/clients/codex-command.mjs";

test("Hook command resolution preserves each client's metadata version, path and override rules", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memorax-command-record-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, ".memorax-code-package.json");
  const command = join(root, "managed-command");
  const metadata = { client: "codebuddy", codexCommand: command, claudeCommand: command, codeBuddyCommand: command };
  const options = { env: {}, pluginRoot: `  ${root}  ` };

  await writeFile(command, "", { mode: 0o755 });
  await writeFile(path, JSON.stringify({ ...metadata, version: 2 }));
  assert.equal(resolveHookCodexCommand(options), command);
  assert.equal(resolveHookClaudeCommand(options), command);
  assert.equal(readCodeBuddyPackageMetadata(root), undefined);
  assert.equal(resolveHookCodeBuddyCommand(options), "codebuddy");

  if (process.platform !== "win32") {
    await chmod(command, 0o644);
    assert.equal(resolveHookCodexCommand(options), "codex");
    assert.equal(resolveHookClaudeCommand(options), "claude");
  }
  await rm(command);
  await writeFile(path, JSON.stringify({ ...metadata, version: 1, codexCommand: " persisted-codex " }));
  assert.equal(resolveHookCodexCommand(options), "persisted-codex");
  assert.equal(resolveHookClaudeCommand(options), "claude");
  assert.equal(resolveHookCodeBuddyCommand({ ...options, env: { CODEBUDDY_CLI_PATH: "other" } }), command);
  assert.equal(resolveHookCodexCommand({ ...options, env: { MEMORAX_CODE_CODEX_COMMAND: 42, CODEX_CLI_PATH: " cli " } }), "cli");
  assert.equal(resolveHookClaudeCommand({ ...options, env: { MEMORAX_CODE_CLAUDE_COMMAND: " cli " } }), "cli");
});
