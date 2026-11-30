import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildUserProfilePreferencesContext } from "../../../memorax-code-adapter-common/src/personal-memory/user-profile-context.mjs";
import { runUserProfileCli } from "../../dist/personal-memory/cli.js";
import { executeUserProfile, readPreferences, StorageError, userProfilePreferencesPath } from "../../dist/personal-memory/user-profile.js";

const active = {
  description: "Keep notes concise.",
  applies_when: "When planning.",
  do_not_apply_when: "Never guess.",
};

function profile(fields = active) {
  const blocks = ["active", "superseded", "deleted"].map((status) => [
    `## Preference pref_${status}`,
    "- Type: `workflow`",
    `- Status: \`${status}\``,
    "- Confidence: user_stated",
    "- Created: `2026-01-01`",
    "- Updated: `2026-01-02`",
    `- Description: ${status === "active" ? fields.description : "Hidden history."}`,
    `- Applies when: ${fields.applies_when}`,
    `- Do not apply when: ${fields.do_not_apply_when}`,
  ].join("\n"));
  return [
    "---", 'schema: "user_profile_memory.v0.1"', "scope: user",
    "owner: user-profile-memory", "trust_state: user_stated", "active_count: 1", "total_count: 3",
    "---", "", ...blocks, "",
  ].join("\n");
}

function temporaryHome(t) {
  const home = mkdtempSync(join(tmpdir(), "memorax-profile-bytes-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test("the Backend and Hook interpret the same preferences.md bytes", async (t) => {
  const home = temporaryHome(t);
  const path = userProfilePreferencesPath(home);
  mkdirSync(dirname(path), { recursive: true });
  const text = profile();
  const ticks = { description: "`foo` and `bar`", applies_when: "Use `rg` instead of `grep`", do_not_apply_when: "`manual`" };
  const wide = { description: "\u0085Use\u001cshort\u3000notes.\u0085", applies_when: "\uFEFFkeep\uFEFF", do_not_apply_when: "A\u2028B\u2029C" };
  const limit = Buffer.concat([Buffer.from(text), Buffer.alloc(64 * 1024 - Buffer.byteLength(text), 0x20)]);
  for (const [name, bytes, expected] of [
    ["LF with superseded and deleted history", text, active],
    ["CRLF", text.replaceAll("\n", "\r\n"), active],
    ["bare CR", text.replaceAll("\n", "\r"), active],
    ["trailing inline code", profile({ ...active, description: ticks.applies_when }), { ...active, description: ticks.applies_when }],
    ["separate code spans and literal scope backticks", profile(ticks), ticks],
    ["Python whitespace and literal byte-order marks in fields", profile(wide), {
      description: "Use short notes.", applies_when: "\uFEFFkeep\uFEFF", do_not_apply_when: "A B C",
    }],
    ["empty field before another field", text.replace("- Applies when: When planning.", "- Applies when:"), { ...active, applies_when: "" }],
    ["tab after field label", text.replace("Description: ", "Description:\t"), active],
    ["literal dash placeholders", profile({ ...active, applies_when: "-", do_not_apply_when: "-" }), { ...active, applies_when: "-", do_not_apply_when: "-" }],
    ["exactly 64 KiB", limit, active],
    ["malformed UTF-8", Buffer.concat([Buffer.from(text), Buffer.from([0xc3, 0x28])])],
    ["embedded NUL", text.replace("concise", "con\0cise")],
    ["UTF-8 BOM before frontmatter", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)])],
    ["bare uppercase Status", text.replace("`active`", "ACTIVE")],
    ["backticked uppercase Status", text.replace("`active`", "`ACTIVE`")],
    ["unpaired metadata backtick", text.replace("`workflow`", "`workflow")],
    ["invalid inactive metadata", text.replace("`deleted`", "DELETED")],
    ["active count mismatch", text.replace("active_count: 1", "active_count: 2")],
    ["total count mismatch", text.replace("total_count: 3", "total_count: 2")],
    ["over 64 KiB", Buffer.concat([limit, Buffer.from(" ")])],
  ]) {
    await t.test(name, () => {
      writeFileSync(path, typeof bytes === "string" ? Buffer.from(bytes) : bytes);
      const context = buildUserProfilePreferencesContext({ memoraxCodeHome: home });
      if (!expected) {
        assert.throws(() => readPreferences(path), StorageError);
        assert.equal(context, undefined);
        return;
      }
      const entries = readPreferences(path);
      assert.deepEqual(entries.map(({ description, applies_when, do_not_apply_when }) => ({
        description, applies_when, do_not_apply_when,
      })), [expected]);
      assert.deepEqual(context?.split("\n\n").slice(1), [[
        `- Description: ${expected.description}`,
        `  Applies when: ${expected.applies_when || "-"}`,
        `  Do not apply when: ${expected.do_not_apply_when || "-"}`,
      ].join("\n")]);
    });
  }
});

test("add and update reject NUL arguments before creating or rewriting preferences", async (t) => {
  const home = temporaryHome(t);
  const path = userProfilePreferencesPath(home);
  t.mock.method(process.stderr, "write", () => true);
  t.mock.method(process.stdout, "write", () => true);
  // OS argv cannot carry NUL. Exercise the same CLI handler with literal values.
  for (const command of ["add", "update"]) {
    if (command === "update") {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, profile());
    }
    assert.throws(() => executeUserProfile({
      command, home, description: "Updated.", appliesWhen: "Always.", doNotApplyWhen: "not\0writable",
      ...(command === "add" ? { type: "workflow" } : { id: "pref_active" }),
    }), /Preference arguments must not contain NUL/);
    for (const options of [
      ["--description", "not\0writable"],
      ["--applies-when", "not\0writable"],
      ["--do-not-apply-when", "not\0writable"],
      ["--applies-when=not\0writable", "--applies-when", "Always."],
    ]) {
      const args = [command, "--home", home, "--description", "Updated.", "--applies-when", "Always.",
        ...(command === "add" ? ["--type", "workflow"] : ["--id", "pref_active"]), ...options];
      assert.equal(await runUserProfileCli(args), 1, `${command} ${options[0]}`);
      if (command === "add") assert.equal(existsSync(dirname(path)), false);
      else assert.equal(readFileSync(path, "utf8"), profile());
    }
  }
});

test("the byte parser checks the supplied view's size before decoding", async () => {
  const { parseUserProfilePreferencesBytes } = await import("../../../memorax-code-adapter-common/src/personal-memory/user-profile-parser.mjs");
  const bytes = new TextEncoder().encode(profile());
  const padded = new Uint8Array(bytes.length + 2).fill(0xff);
  padded.set(bytes, 1);
  assert.deepEqual(parseUserProfilePreferencesBytes(padded), { ok: false, reason: "file is not valid UTF-8" });
  const result = parseUserProfilePreferencesBytes(padded.subarray(1, -1));
  assert.equal(result.ok, true);
  assert.equal(result.preferences[0].description, active.description);
  assert.deepEqual(parseUserProfilePreferencesBytes(new Uint8Array(64 * 1024 + 1).fill(0xff)), {
    ok: false, reason: "preferences.md is too large",
  });
});
