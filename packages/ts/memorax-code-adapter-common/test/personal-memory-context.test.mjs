import { strict as assert } from "node:assert";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { buildProcedureMemoryContext } from "../src/personal-memory/procedure-memory-context.mjs";
import { buildUserProfilePreferencesContext } from "../src/personal-memory/user-profile-context.mjs";

const PERSONAL_MEMORY_CONTEXT_OPTIONS = {
  adapterDir: "codex",
  debugEnv: "MEMORAX_CODE_CODEX_HOOK_DEBUG",
  sessionKeyPrefix: "codex",
};

test("symlinked oversized and invalid global preference files fail closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-user-profile-context-untrusted-"));
  const cases = [
    ["symlinked", async (repo, path) => {
      const target = join(repo, "personal-memory", "user-profile", "preferences-target.md");
      await rename(path, target);
      await symlink(target, path);
    }],
    ["symlinked-parent", async (repo, path) => {
      const directory = dirname(path);
      const target = join(repo, "user-profile-target");
      await rename(directory, target);
      await symlink(target, directory);
    }],
    ["oversized", async (_repo, path) => writeFile(path, "x".repeat((64 * 1024) + 1))],
    ["invalid", async (_repo, path) => writeFile(path, "# invalid preferences\n")],
    ["blank-description", async (repo) => writePreferences(repo, [
      preference("pref_blank", " \t", "this must not become the description", "never"),
    ])],
  ];

  try {
    for (const [name, mutate] of cases) {
      const repo = await createRepo(root, name);
      await writePreferences(repo, [preference(`pref_${name}`, `${name} must not appear`, "always", "never")]);
      const path = join(repo, "personal-memory", "user-profile", "preferences.md");
      await mutate(repo, path);
      assert.equal(buildUserProfilePreferencesContext({ ...PERSONAL_MEMORY_CONTEXT_OPTIONS, memoraxCodeHome: repo }), undefined, name);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preference context contains only active fields and remains bounded", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-user-profile-context-limit-"));
  try {
    const repo = await createRepo(root, "limit");
    const entries = Array.from({ length: 30 }, (_, index) => preference(
      `pref_${index}`,
      `preference-${index} ${"detail ".repeat(30)}`,
      `scope-${index}`,
      `exception-${index}`,
    ));
    entries.push({
      ...preference("pref_deleted", "deleted preference must not appear", "always", "never"),
      status: "deleted",
    });
    await writePreferences(repo, entries);

    const context = buildUserProfilePreferencesContext({ ...PERSONAL_MEMORY_CONTEXT_OPTIONS, memoraxCodeHome: repo });
    assert.ok(context);
    assert.ok(context.length <= 4000);
    assert.match(context, /Description: preference-0/);
    assert.match(context, /Applies when: scope-0/);
    assert.match(context, /Do not apply when: exception-0/);
    assert.doesNotMatch(context, /pref_0/);
    assert.doesNotMatch(context, /deleted preference must not appear/);
    assert.match(context, /Additional user preferences were omitted/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function preference(id, description, appliesWhen, doNotApplyWhen) {
  return { id, type: "communication", status: "active", description, appliesWhen, doNotApplyWhen };
}

async function writePreferences(repo, entries) {
  const directory = join(repo, "personal-memory", "user-profile");
  await mkdir(directory, { recursive: true });
  const blocks = entries.map((entry) => [
    `## Preference ${entry.id}`,
    "",
    `- Type: \`${entry.type}\``,
    `- Status: \`${entry.status}\``,
    "- Confidence: `user_stated`",
    "- Created: `2026-07-18T00:00:00.000Z`",
    "- Updated: `2026-07-18T00:00:00.000Z`",
    `- Description: ${entry.description}`,
    `- Applies when: ${entry.appliesWhen}`,
    `- Do not apply when: ${entry.doNotApplyWhen}`,
    `- Raw lookup: \`preferenceId=${entry.id}\``,
  ].join("\n"));
  await writeFile(join(directory, "preferences.md"), [
    "---",
    'schema: "user_profile_memory.v0.1"',
    'scope: "user"',
    'owner: "user-profile-memory"',
    'trust_state: "user_stated"',
    'updated_at: "2026-07-18T00:00:00.000Z"',
    `active_count: ${entries.filter((entry) => entry.status === "active").length}`,
    `total_count: ${entries.length}`,
    "---",
    "",
    blocks.join("\n\n---\n\n"),
    "",
  ].join("\n"));
}

async function createRepo(root, name) {
  const home = join(root, `home-${name}`);
  await mkdir(home);
  return home;
}

test("only configured global memory is read, regardless of workspace or legacy files", async () => {
  const root = await mkdtemp(join(tmpdir(), "memorax-global-memory-home-"));
  try {
    const home = join(root, "home");
    await writePreferences(home, [preference("pref_global", "Use concise answers.", "always", "never")]);
    const procedures = join(home, "personal-memory", "procedure-memory");
    await mkdir(procedures);
    await writeFile(join(procedures, "testing.md"), "# Testing\nRun the focused tests.");
    for (const workspace of ["repo-a", "non-git"]) {
      const cwd = join(root, workspace);
      await mkdir(join(cwd, ".repo_memory", "user-profile"), { recursive: true });
      await writeFile(join(cwd, ".repo_memory", "user-profile", "preferences.md"), "legacy memory must be ignored");
      const options = { memoraxCodeHome: home, cwd };
      assert.match(buildUserProfilePreferencesContext(options), /Use concise answers/);
      assert.ok(buildProcedureMemoryContext(options).includes("- testing.md — Testing | Summary: Run the focused tests."));
      assert.equal(buildUserProfilePreferencesContext({ ...options, memoraxCodeHome: join(root, "empty-home") }), undefined);
      assert.equal(buildProcedureMemoryContext({ ...options, memoraxCodeHome: join(root, "empty-home") }), undefined);
    }
    const profile = join(home, "personal-memory", "user-profile", "preferences.md");
    const content = await readFile(profile, "utf8");
    await writeFile(profile, content.replace("user_profile_memory.v0.1", "repo_user_profile_memory.v0.1"));
    assert.equal(buildUserProfilePreferencesContext({ memoraxCodeHome: home }), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("both readers resolve MEMORAX_CODE_HOME when no explicit home is supplied", async () => {
  const home = await mkdtemp(join(tmpdir(), "memorax-global-memory-default-"));
  const previous = process.env.MEMORAX_CODE_HOME;
  try {
    await writePreferences(home, [preference("pref_env", "Read configured home.", "always", "never")]);
    const directory = join(home, "personal-memory", "procedure-memory");
    await mkdir(directory);
    await writeFile(join(directory, "testing.md"), "# Testing\nUse configured home.");
    process.env.MEMORAX_CODE_HOME = home;
    assert.match(buildUserProfilePreferencesContext(), /Read configured home/);
    assert.ok(buildProcedureMemoryContext().includes("- testing.md — Testing | Summary: Use configured home."));
    assert.equal(buildUserProfilePreferencesContext({ memoraxCodeHome: join(home, "other") }), undefined);
    assert.equal(buildProcedureMemoryContext({ memoraxCodeHome: join(home, "other") }), undefined);
  } finally {
    if (previous === undefined) delete process.env.MEMORAX_CODE_HOME;
    else process.env.MEMORAX_CODE_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

async function procedureFixture(t) {
  const home = await mkdtemp(join(tmpdir(), "memorax-procedure-index-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, "personal-memory", "procedure-memory");
  await mkdir(directory, { recursive: true });
  return {
    home, directory,
    write: (name, text) => writeFile(join(directory, name), text),
    read: () => buildProcedureMemoryContext({ memoraxCodeHome: home }),
  };
}

const omission = "\n\n[Additional procedure memory was omitted.]";
const indexLines = (context) => context.split("\n").filter((line) => line.startsWith("- "));

test("all 24 long English and Chinese procedures fit as sorted single-line topics", async (t) => {
  const { home, directory, write } = await procedureFixture(t);
  const expected = [];
  for (let i = 23; i >= 0; i--) {
    const name = i % 2 ? `检查-${i}.md` : `review-${i}.md`;
    const title = i % 2 ? `发布检查 ${i}` : `Release review ${i}`;
    const trigger = i % 2 ? "准备发布时。" : "Preparing a release.";
    await write(name, `# ${title}\nUse when: ${trigger}\n\n## Steps\n${"Body step stays in the file.\n".repeat(900)}`);
    expected.push({ name, line: `- ${name} — ${title} | Use when: ${trigger}` });
  }
  expected.sort((left, right) => left.name.localeCompare(right.name));
  const context = buildProcedureMemoryContext({ memoraxCodeHome: relative(process.cwd(), home) });
  assert.ok(context.startsWith("Active user-scoped procedure memories explicitly saved by the user:\n"));
  assert.ok(context.includes(`\nProcedure directory: ${directory}\n`));
  assert.match(context, /read its full \.md file from the procedure directory before acting\. Do not read unrelated procedure files\./);
  assert.deepEqual(indexLines(context), expected.map(({ line }) => line));
  assert.doesNotMatch(context, /Body step|## Steps|was omitted/);
  assert.ok(context.length <= 6000);
});

test("topic metadata skips frontmatter, recognizes trigger labels, and distinguishes fallback summaries", async (t) => {
  const { write, read } = await procedureFixture(t);
  const cases = [
    ["a.md", "\uFEFF---\r\n# Decoy title\r\nUse when: decoy trigger\r\n---\r\n#  Build\tChecks\r\n**uSe WhEn:** fixing\0   builds\nStep one.", "Build Checks | Use when: fixing builds"],
    ["b.md", "# 测试\n- **适用场景：**\n\n\t测试\t发布流程。\n不要注入。", "测试 | Use when: 测试 发布流程。"],
    ["c.md", "# C\n何时使用：审核时。\n正文。", "C | Use when: 审核时。"],
    ["d.md", "Ignore this preamble.\n# First\n## Details\n\n Keep  the   first body line.\n# Second\nNext line.", "First | Summary: Keep the first body line."],
    ["e.MD", "## Checklist\nNo heading here.\nSecond line.", "e | Summary: No heading here."],
    ["f.md", "# Title only", "Title only"],
    ["g.md", "# G\n- Use when:\n\n\nTesting.\nStep one.", "G | Use when: Testing."],
    ["h.md", `# H\n**Use when**: ${"测".repeat(178)}🔎🚲end`, `H | Use when: ${"测".repeat(178)}🔎…`],
    ["i.md", `# I\n${"s".repeat(220)}`, `I | Summary: ${"s".repeat(179)}…`],
    ["j.md", "---\nexample: |\n  ---\n  # Decoy\n---\n~~~md\n# Example\nUse when: decoy\n~~~\n# Real topic\nFor manual reviews.", "Real topic | Summary: For manual reviews."],
    ["k.md", "# Empty trigger\nUse when:\n## Steps\nRun unit tests first.", "Empty trigger | Summary: Run unit tests first."],
    ["l.md", "# Inline code\n```memorax-cli``` verifies local state.\nUse when: checking inline fences.", "Inline code | Use when: checking inline fences."],
  ];
  for (const [name, content] of cases) await write(name, content);
  const context = read();
  assert.deepEqual(indexLines(context), cases.map(([name, , fields]) => `- ${name} — ${fields}`));
  assert.doesNotMatch(context, /decoy|preamble|Step one|不要注入|Next line|Second line|\0|was omitted/i);
});

test("hidden, nested, non-Markdown and blank files do not create an index or omission", async (t) => {
  const { directory, read, write } = await procedureFixture(t);
  await write(".hidden.md", "hidden");
  await write("notes.txt", "not Markdown");
  await write("blank.md", "  \0\t\r\n");
  await mkdir(join(directory, "nested.md"));
  await write("nested.md/topic.md", "nested");
  assert.equal(read(), undefined);
});

test("a linked procedure or personal-memory directory is never indexed", async (t) => {
  const { directory, home, read, write } = await procedureFixture(t);
  await write("topic.md", "Outside the trust boundary.");
  for (const path of [directory, dirname(directory)]) {
    const target = join(home, "moved-directory");
    await rename(path, target);
    await symlink(target, path, "dir");
    assert.equal(read(), undefined);
    await rm(path);
    await rename(target, path);
  }
});

test("a symlink, oversized file or unreadable file each signals omission without hiding valid topics", async (t) => {
  const { directory, read, write } = await procedureFixture(t);
  await write("good.md", "# Valid\nUse when: testing.\n".padEnd(64 * 1024, "x"));
  const expected = ["- good.md — Valid | Use when: testing."];
  const initial = read();
  assert.deepEqual(indexLines(initial), expected);
  assert.ok(!initial.endsWith(omission));
  const bad = join(directory, "bad.md");
  const checkOmission = () => {
    const context = read();
    assert.deepEqual(indexLines(context), expected);
    assert.ok(context.endsWith(omission));
  };

  await symlink(join(directory, "good.md"), bad);
  checkOmission();
  await rm(bad);
  await write("bad.md", "x".repeat(64 * 1024 + 1));
  checkOmission();
  await write("bad.md", "Unreadable");
  // Reproduce a read failure on Windows and as root, where chmod is insufficient.
  const original = fs.readFileSync;
  const mock = t.mock.method(fs, "readFileSync", (path, ...args) => {
    if (path === bad) throw Object.assign(new Error("fixture access denied"), { code: "EACCES" });
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    checkOmission();
    await rm(join(directory, "good.md"));
    assert.ok(read().endsWith(omission));
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("100 short topics fit; the 101st is omitted in filename order", async (t) => {
  const { read, write } = await procedureFixture(t);
  const expected = [];
  for (let i = 0; i < 100; i++) {
    const name = `${String(i).padStart(3, "0")}.md`;
    await write(name, "# T");
    expected.push(`- ${name} — T`);
  }
  const full = read();
  assert.deepEqual(indexLines(full), expected);
  assert.ok(!full.endsWith(omission));
  await write("100.md", "# T");
  const capped = read();
  assert.deepEqual(indexLines(capped), expected);
  assert.ok(capped.endsWith(omission));
});

test("the 6000-character budget includes the omission notice and stops between entries", async (t) => {
  const { read, write } = await procedureFixture(t);
  const trigger = "字".repeat(180);
  const expected = [];
  for (let i = 0; i < 40; i++) {
    const name = `topic-${String(i).padStart(2, "0")}.md`;
    await write(name, `# Topic\nUse when: ${trigger}`);
    expected.push(`- ${name} — Topic | Use when: ${trigger}`);
  }
  const context = read();
  const shown = indexLines(context);
  assert.ok(shown.length > 0 && shown.length < expected.length);
  assert.deepEqual(shown, expected.slice(0, shown.length));
  assert.ok(context.endsWith(shown.at(-1) + omission));
  assert.ok(context.length <= 6000);
  assert.ok(context.length + 1 + expected[shown.length].length > 6000);
});
