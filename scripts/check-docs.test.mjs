import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFile,
  mkdtemp,
  mkdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkDocumentation, extractMarkdownAnchors } from "./check-docs.mjs";

const README_SYNC_SCRIPT = fileURLToPath(
  new URL("./check-readme-sync.sh", import.meta.url),
);

test("documentation contract accepts a complete minimal fixture", async (t) => {
  const root = await fixture(t);
  assert.deepEqual(checkDocumentation(root), []);
});

test("each client guide must name every supported client", async (t) => {
  const root = await fixture(t);
  for (const file of ["ARCHITECTURE.md", "SECURITY.md", "README.md", "README.zh.md"]) {
    await writeFile(join(root, file), clientList.replace("Qoder", "Qoderly"));
    assert.deepEqual(checkDocumentation(root), [`${file} is missing supported client qoder`]);
    await writeFile(join(root, file), clientList);
  }
  await rm(join(root, "SECURITY.md"));
  assert.deepEqual(checkDocumentation(root), ["SECURITY.md is missing"]);
});

test("documentation contract rejects a broken relative link", async (t) => {
  const root = await fixture(t);
  await writeFile(
    join(root, "docs", "configuration.md"),
    "# Configuration\n\n[Missing](missing.md)\n",
  );
  assert.ok(
    checkDocumentation(root).some((error) => error.includes("links to missing path")),
  );
});

test("documentation contract checks the root contributor guide", async (t) => {
  const root = await fixture(t);
  await writeFile(
    join(root, "CONTRIBUTING.md"),
    "# Contributing\n\n[Missing](missing.md)\n",
  );
  assert.ok(
    checkDocumentation(root).some((error) => error.includes("links to missing path")),
  );
});

test("documentation contract checks the root architecture guide", async (t) => {
  const root = await fixture(t);
  await writeFile(
    join(root, "ARCHITECTURE.md"),
    "# Architecture\n\n[Missing](missing.md)\n",
  );
  assert.ok(
    checkDocumentation(root).some((error) => error.includes("links to missing path")),
  );
});

test("documentation contract rejects personal absolute paths", async (t) => {
  const root = await fixture(t);
  await writeFile(
    join(root, "docs", "configuration.md"),
    "# Configuration\n\nDo not publish /Users/example/private/config.toml.\n",
  );
  assert.ok(
    checkDocumentation(root).some(
      (error) => error.includes("contains a personal absolute path"),
    ),
  );
});

test("documentation contract requires shipped docs to exist", async (t) => {
  const root = await fixture(t);
  await writeFile(
    join(root, "packages", "npm", "memorax-code", "shipped-docs.json"),
    `${JSON.stringify(["configuration.md", "troubleshooting.md"], null, 2)}\n`,
  );
  assert.ok(
    checkDocumentation(root).some(
      (error) => error.includes("npm shipped doc is missing from docs/: troubleshooting.md"),
    ),
  );
});

test("documentation contract keeps npm README references equal to the manifest", async (t) => {
  const root = await fixture(t);
  await writeFile(
    join(root, "packages", "npm", "memorax-code", "README.md"),
    "# Package\n\n- `docs/configuration.md`\n- `docs/internal.md`\n",
  );
  assert.ok(
    checkDocumentation(root).some(
      (error) => error.includes("docs references must exactly match"),
    ),
  );
});

test("documentation contract requires shipped document links to stay inside the package", async (t) => {
  const root = await fixture(t);
  await writeFile(
    join(root, "docs", "configuration.md"),
    "# Configuration\n\n[Internal](internal.md)\n",
  );
  await writeFile(join(root, "docs", "internal.md"), "# Internal\n");
  assert.ok(
    checkDocumentation(root).some(
      (error) => error.includes("links to an unshipped document: internal.md"),
    ),
  );
});

test("documentation contract validates same-file, cross-file, explicit id, Chinese, numbered, and duplicate anchors", async (t) => {
  const root = await fixture(t);
  await writeFile(
    join(root, "docs", "configuration.md"),
    [
      "# Configuration",
      "",
      "## 2.1 Setup Steps",
      "",
      "## 中文标题",
      "",
      "## Repeated",
      "## Repeated",
      "",
      '<a id="explicit-anchor"></a>',
      "## Custom",
      "",
      "```md",
      "## Fenced Heading",
      "[Ignored](#does-not-exist)",
      "```",
      "",
      "- [Numbered](#21-setup-steps)",
      "- [Chinese](#中文标题)",
      "- [Dup 1](#repeated)",
      "- [Dup 2](#repeated-1)",
      "- [Explicit](#explicit-anchor)",
      "",
    ].join("\n"),
  );
  await appendFile(
    join(root, "README.md"),
    "\n- [Cross](docs/configuration.md#21-setup-steps)\n- [Explicit](docs/configuration.md#explicit-anchor)\n",
  );
  assert.deepEqual(checkDocumentation(root), []);

  const anchors = extractMarkdownAnchors(
    "## Fenced\n## `.repo_memory/PROFILE.md`\n## _Emphasized_ `foo_bar`\n```\n## Hidden\n```\n",
  );
  assert.equal(anchors.has("fenced"), true);
  assert.equal(anchors.has("repo_memoryprofilemd"), true);
  assert.equal(anchors.has("repomemoryprofilemd"), false);
  assert.equal(anchors.has("emphasized-foo_bar"), true);
  assert.equal(anchors.has("hidden"), false);

  await appendFile(join(root, "docs", "configuration.md"), "\n[Broken Same](#fenced-heading)\n");
  assert.ok(
    checkDocumentation(root).some((error) => error.includes("links to missing anchor: #fenced-heading")),
  );

  await appendFile(join(root, "README.md"), "\n[Broken Cross](docs/configuration.md#missing-section)\n");
  assert.ok(
    checkDocumentation(root).some((error) => error.includes("links to missing anchor: docs/configuration.md#missing-section")),
  );
});

test("documentation contract checks plain-text doc anchors in PR template and CHANGELOG links", async (t) => {
  const root = await fixture(t);
  await mkdir(join(root, ".github"), { recursive: true });
  await writeFile(join(root, "CONTRIBUTING.md"), "# Contributing\n\n### Verification Profiles\n");
  await writeFile(
    join(root, ".github", "pull_request_template.md"),
    "<!-- See CONTRIBUTING.md#verification-profiles -->\n",
  );
  await writeFile(join(root, "CHANGELOG.md"), "# Changelog\n\nSee [Guide](docs/configuration.md#configuration).\n");
  assert.deepEqual(checkDocumentation(root), []);

  await writeFile(
    join(root, ".github", "pull_request_template.md"),
    "<!-- See CONTRIBUTING.md#missing-profile -->\n",
  );
  assert.ok(
    checkDocumentation(root).some((error) => error.includes("references missing anchor: CONTRIBUTING.md#missing-profile")),
  );
});

test("documentation contract scans canonical Skill and adapter agent files for personal paths and links without following symlinks", async (t) => {
  const root = await fixture(t);
  const skillDir = join(root, "packages", "ts", "memorax-code-codex-adapter", "skills", "memorax-code");
  const claudeSkillsDir = join(root, "packages", "ts", "memorax-code-claude-adapter", "skills");
  const cursorAgentsDir = join(root, "packages", "ts", "memorax-code-cursor-adapter", "agents");
  await mkdir(join(skillDir, "references"), { recursive: true });
  await mkdir(claudeSkillsDir, { recursive: true });
  await mkdir(cursorAgentsDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "# Skill\n\n[Ref](references/read.md#usage)\n");
  await writeFile(join(skillDir, "references", "read.md"), "# Read\n\n## Usage\n");
  await writeFile(join(cursorAgentsDir, "memorax-repo-memory.md"), "# Agent\n");
  try {
    await symlink("../../memorax-code-codex-adapter/skills/memorax-code", join(claudeSkillsDir, "memorax-code"));
  } catch {
    // Ignore on platforms restricting symlinks; check still covers canonical & agents dirs.
  }
  assert.deepEqual(checkDocumentation(root), []);

  await appendFile(join(skillDir, "references", "read.md"), "\nLeaky /Users/alice/secret/file\n");
  await appendFile(join(cursorAgentsDir, "memorax-repo-memory.md"), "\nBad [Link](missing.md)\n");
  const errors = checkDocumentation(root);
  assert.ok(errors.some((error) => error.includes("references/read.md") && error.includes("personal absolute path")));
  assert.ok(errors.some((error) => error.includes("memorax-repo-memory.md") && error.includes("links to missing path")));
  // Ensure the Claude symlink was not followed and reported twice.
  assert.equal(errors.filter((error) => error.includes("memorax-code-claude-adapter")).length, 0);
});

test("documentation contract verifies Verification Profiles Makefile targets", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "Makefile"), "test:\n\t@true\nlint:\n\t@true\ndocs-check:\n\t@true\n");
  await writeFile(
    join(root, "CONTRIBUTING.md"),
    "# Contributing\n\n### Verification Profiles\n\n| P | Cmd |\n|---|---|\n| All | `make test lint` and `make docs-check` |\n",
  );
  assert.deepEqual(checkDocumentation(root), []);

  await appendFile(join(root, "CONTRIBUTING.md"), "| Bad | `make nonexistent-target` |\n");
  assert.ok(
    checkDocumentation(root).some((error) => error.includes("missing Makefile target: make nonexistent-target")),
  );

  // Promoting the heading level must not silently disable the gate.
  await writeFile(
    join(root, "CONTRIBUTING.md"),
    "# Contributing\n\n## Verification Profiles\n\n| Bad | `make nonexistent-h2` |\n",
  );
  assert.ok(
    checkDocumentation(root).some((error) => error.includes("missing Makefile target: make nonexistent-h2")),
  );
});

test("documentation contract checks default config sections when config-defaults module is present", async (t) => {
  const root = await fixture(t);
  const defaultsDir = join(root, "packages", "ts", "memorax-code-adapter-common", "src");
  await mkdir(defaultsDir, { recursive: true });
  await writeFile(join(defaultsDir, "memorax-code-config-defaults.mjs"), "// marker\n");
  await writeFile(
    join(root, "docs", "configuration.md"),
    [
      "# Configuration",
      "[jev]",
      "[memory.writeback]",
      "memory.add.output_language",
      "[memory.skill_reminder]",
      "[memory.repo_update]",
      "[trace.codex] [trace.claude] [trace.dsh] [trace.opencode] [trace.codebuddy]",
      "[trace.workbuddy] [trace.trae] [trace.cursor] [trace.qoder] [trace.antigravity] [trace.pi]",
    ].join("\n"),
  );
  assert.deepEqual(checkDocumentation(root), []);

  await writeFile(join(root, "docs", "configuration.md"), "# Configuration\n[jev]\n");
  const errors = checkDocumentation(root);
  assert.ok(errors.some((error) => error.includes("missing default config section [memory.writeback]")));
  assert.ok(errors.some((error) => error.includes("missing default config section [trace.qoder]")));
  assert.ok(errors.some((error) => error.includes("missing default config section [trace.pi]")));
});

for (const [label, files, status] of [
  ["rejects English-only changes", ["README.md"], 1],
  ["rejects Chinese-only changes", ["README.zh.md"], 1],
  ["accepts paired changes across commits", ["README.md", "README.zh.md"], 0],
  ["accepts changes without README edits", ["notes.txt"], 0],
]) {
  test(`README sync ${label} in an explicit range`, async (t) => {
    const root = await gitFixture(t);
    const base = git(root, ["rev-parse", "HEAD"]);
    for (const file of files) {
      await appendFile(join(root, file), "\nUpdated content.\n");
      git(root, ["add", file]);
      git(root, ["commit", "-m", `update ${file}`]);
    }

    const result = spawnSync("bash", [README_SYNC_SCRIPT], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        README_SYNC_BASE_REF: base,
        README_SYNC_HEAD_REF: "HEAD",
      },
    });
    assert.equal(result.status, status, result.stderr);
    if (status === 0) {
      assert.match(result.stdout, /README language sync check passed/);
    } else {
      assert.match(result.stderr, /README language sync check failed/);
      assert.doesNotMatch(result.stdout, /check passed/);
    }
  });
}

test("README sync rejects an invalid explicit base ref", async (t) => {
  const root = await gitFixture(t);
  const result = spawnSync("bash", [README_SYNC_SCRIPT], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      README_SYNC_BASE_REF: "refs/heads/missing-base",
      README_SYNC_HEAD_REF: "HEAD",
    },
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /invalid base\/head ref/);
});

test("README sync falls back when automatic origin/main is unrelated", async (t) => {
  const root = await gitFixture(t);
  await appendFile(join(root, "README.md"), "\nEnglish update.\n");
  await appendFile(join(root, "README.zh.md"), "\n中文更新。\n");
  git(root, ["add", "README.md", "README.zh.md"]);
  git(root, ["commit", "-m", "paired update"]);

  const emptyTree = git(root, ["mktree"], "");
  const unrelated = git(root, ["commit-tree", emptyTree, "-m", "unrelated"]);
  git(root, ["update-ref", "refs/remotes/origin/main", unrelated]);

  const result = spawnSync("bash", [README_SYNC_SCRIPT], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      README_SYNC_BASE_REF: "",
      README_SYNC_HEAD_REF: "HEAD",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /README language sync check passed/);
});

const clientList = "Codex, Claude Code, DSH, OpenCode, CodeBuddy/WorkBuddy, Trae, Cursor, Qoder, Antigravity, Pi";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-docs-check-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, "docs"), { recursive: true });
  await mkdir(join(root, "packages", "npm", "memorax-code"), { recursive: true });
  await writeFile(
    join(root, "README.md"),
    "# Project\n\n[Configuration](docs/configuration.md)\n",
  );
  await writeFile(
    join(root, "README.zh.md"),
    "# 项目\n\n[配置](docs/configuration.md)\n",
  );
  for (const file of ["ARCHITECTURE.md", "SECURITY.md", "README.md", "README.zh.md"]) {
    await appendFile(join(root, file), `\n${clientList}\n`);
  }
  await writeFile(join(root, "docs", "configuration.md"), "# Configuration\n");
  await writeFile(
    join(root, "packages", "npm", "memorax-code", "README.md"),
    "# Package\n\n- `docs/configuration.md`\n",
  );
  await writeFile(
    join(root, "packages", "npm", "memorax-code", "shipped-docs.json"),
    `${JSON.stringify(["configuration.md"], null, 2)}\n`,
  );
  return root;
}

async function gitFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "memorax-code-readme-sync-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.name", "MemoraX Code Docs Test"]);
  git(root, ["config", "user.email", "docs-test@example.invalid"]);
  await writeFile(join(root, "README.md"), "# Project\n");
  await writeFile(join(root, "README.zh.md"), "# 项目\n");
  git(root, ["add", "README.md", "README.zh.md"]);
  git(root, ["commit", "-m", "initial"]);
  return root;
}

function git(root, args, input) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    input,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
