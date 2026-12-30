---
name: memorax-code
description: >-
  Use this single router for persistent coding, repository-local, work, and
  user-global personal memory across conversations and agents.
  If key context is missing, invoke it BEFORE answering or seeking clarification:
  (1) recalling past requests, discussions, attempts, work, or decisions,
  even without the word "memory",
  (2) resuming work that needs prior tasks, deliverables, or templates absent
  from the chat and attachments, or
  (3) retrieving prior fixes, coding or work decisions, meeting agreements,
  business discussions, repo memory, indexed documents or images, or saved
  preferences.
  Invoke it for user-sent documents, even without text.
  Use work memory for talks, briefs, diligence, and outreach on specific
  business topics even with complete inputs.
  Save verified coding lessons, work decisions, reusable procedures, rules, checklists,
  or lasting preferences (style, language, format).
  Skip self-contained one-off tasks and general or real-time Q&A unless
  recall, work drafting, saving, or upload applies.
---

# MemoraX Code

Classify the requested memory authority first, then its operation. Load only the matching reference unless the request genuinely spans authorities or operations. Reuse relevant coding-memory results from this conversation when they already cover the facts needed. Follow the selected operation reference to decide whether to search or add.

After selecting an operation reference, read it completely in a standalone
tool call and wait for the full result before constructing or executing that
operation. Never combine reading a required reference with the command or
action it governs in the same shell command or tool call.

## Account for manual CLI operations

Honor an explicit choice of account. In Pi, when using the Skill discovered
from the global package (no managed `.memorax-code-package.json` beside this
Skill), prefer the lightweight account even when both exist. Check only for
the presence of `lightweight/config.toml` under `MEMORAX_CODE_HOME` (default
`~/.memorax-code`). Never open it. If absent, keep the regular account. If
uncertain, ask which account to use before sending anything. Managed clients
keep their regular account by default.

For lightweight use, insert `--lightweight` immediately after the executable
in every reference example, including on Windows. Use `memorax-cli --lightweight search`,
`memorax-cli --lightweight add` and, for diagnosis, `memorax-cli --lightweight status`.
Keep the selected account throughout. Never retry on another account after an error.

## Authority Router

### MemoraX Code Coding Memory

Use MemoraX Code coding memory for reusable engineering knowledge learned across coding work: prior fixes, failed approaches, coding conventions, implementation pitfalls, validation patterns, and design rationale.

- Read [references/memorax-search.md](references/memorax-search.md) to recall or search coding memory.
- Read [references/memorax-add.md](references/memorax-add.md) to save a grounded reusable coding lesson.

### Repo Memory

Use repo memory for repository identity, architecture maps, module routing, local commit history, and GitHub or GitLab PR, MR, and issue evidence stored under `.repo_memory/PROFILE.md`, `.repo_memory/resources/`, and `.repo_memory/raw/`.

- Read [references/repo-read.md](references/repo-read.md) to inspect existing repo memory.
- Read [references/repo-build.md](references/repo-build.md) for first-time creation, full rebuilds, or full refreshes.
- Read [references/repo-update.md](references/repo-update.md) for incremental updates to an existing bundle.
- Read [references/repo-templates.md](references/repo-templates.md) only when the build or update operation needs to author repo memory files.

### Work Memory and Document Evidence

Use work memory for supplied or indexed office documents, Markdown/text
documents, indexed images, business policies, and previous business discussions. Use
document evidence when the task needs details from an indexed file. This
authority does not replace Repo Memory for live code, or personal memory for
the user's procedures and communication preferences.

- When the user sends a supported office document (PDF, DOCX, XLSX, PPTX)
  or Markdown/plain-text document (`.md`, `.markdown`, `.txt`) — including a
  bare attachment with no accompanying request — read
  [references/work-memory.md](references/work-memory.md) completely in a
  standalone tool call first and submit it to MemoraX by default, unless the
  user asks not to save it or it is an excluded file (source code, logs,
  archives, or credential/`.env` files).
- For substantive work on a specific business subject, follow the drafting
  rules in [references/work-memory.md](references/work-memory.md) before
  writing. A complete attachment can still leave choices about framing,
  examples, risks, and audience. Evaluate Search independently of Add.
- Read [references/work-memory.md](references/work-memory.md) for document or
  business-memory Search and explicit structured Add.

### Personal Memory

Use personal memory for user-owned procedures and durable profile or interaction
preferences stored globally under `$MEMORAX_CODE_HOME/personal-memory/`. The
default home is `~/.memorax-code`; the two authorities are
`procedure-memory/*.md` and `user-profile/preferences.md`. Applicability may
mention a repository, tool, or workflow, but the files are not repository-local.

- Read [references/personal-read.md](references/personal-read.md) to list, recall, or apply personal memory.
- Read [references/personal-write.md](references/personal-write.md) to save, update, forget, or delete personal memory.

## Tie Breakers

- Route ordered actions, checklists, prerequisites, gates, exceptions, and validation rules to personal procedure memory, even when phrased as "I prefer", "I like", "我的习惯", or "我喜欢".
- Route preferred name, answer language, tone, verbosity, explanation style, and result presentation to personal profile memory.
- Route task-learned repairs, coding pitfalls, project engineering conventions, and reusable design lessons to MemoraX Code coding memory.
- Route prior project discussions, experiment conclusions, saved engineering findings, earlier fixes, and reusable project lessons to MemoraX Code coding memory. Do not route them to repo memory merely because they concern a project. Use repo memory for repository identity, architecture, module maps, commits, PRs, MRs, and issues.
- Route repository architecture, module maps, commit history, PRs, MRs, and issues to repo memory. Verify claims about current behavior against live code.
- Route supplied or indexed documents, indexed images, and business discussions to work memory. Sending a supported office document (PDF, DOCX, XLSX, PPTX) or Markdown/text document (`.md`, `.markdown`, `.txt`) triggers default upload through [references/work-memory.md](references/work-memory.md) unless the user asks not to save it, requests temporary-only use, or the file is excluded (source code, logs, archives, or credentials/secrets/`.env`). Never scan the workspace or upload files merely visible or open in an editor.
- Use both repo memory and MemoraX Code coding memory only when a request genuinely needs distinct repository evidence and reusable engineering lessons. This can apply to implementation, debugging, refactoring, migration planning, or validation when the answer may depend on repository module maps, commit/PR/issue evidence, and prior fixes, pitfalls, conventions, validation patterns, or design rationale. Do not use both authorities just because a request mentions a repository, file, module, or "previous".
- Route current-task instructions and temporary plans to the current task only; do not persist them.
- Current-task-only applies only when completing the request does not depend on prior project state. Do not select it merely because the requested action happens in the current turn. When implementation, debugging, review, experiment continuation, or validation depends on earlier project decisions, results, fixes, constraints, or plans that the user has not explicitly and completely supplied, route to MemoraX Code coding memory.
- Do not infer an authority from verbs such as "remember", "recall", "refresh", or "update" alone. Ask one focused question when the target remains ambiguous.

Examples:

- "先测试再提 PR，帮我记住" routes to personal procedure write.
- "以后优先使用 node 来读取 git" routes to personal procedure write even without "记住".
- "我喜欢中文简短回答" routes to personal profile write.
- "这次先别跑测试" stays with the current task and is not saved.
- "之前这个 bug 怎么修的？" routes to MemoraX Code coding memory search unless the user asks for commit or PR evidence.
- "这个仓库的架构是什么？" routes to repo memory read.
- "重新生成仓库 memory" routes to repo memory build.
- "更新一下 memory" requires clarification when no authority is identifiable.

Decide personal-memory writes by intent, not wording. Save a procedure or
profile preference when the user means it to keep applying after the current
task, it covers a class of situations rather than one current object, and it is
the user's own rule or preference, even without words such as "remember" or
"记住". Finish the current task first and keep memory remarks at the end of
the answer: when the intent is clear, save it and say so briefly; when
durability or scope is unclear, ask one short question instead of saving, never
before or during the task. When a save accompanies another task, write it only
after every task action, including any command the task still needs to run, has
finished, and do not mention the planned save in preambles or progress messages.
Deleting saved memory still requires an explicit request.

## Natural Final-Answer Mention

In Codex, Claude Code, DeepSeek Harness, OpenCode, CodeBuddy/WorkBuddy, Trae, Cursor, Qoder, Antigravity, and Pi, mention memory in the final answer when memory read in the current turn materially changed localization, a decision, implementation, validation, or the delivered answer. Eligible sources are an accepted Coding Memory result from a successful explicit `memorax-cli search`, a relevant Repo Memory read, applied Procedure Memory, or applied Profile Memory. A Search or read alone is insufficient: omit the mention for empty, unrelated, stale, rejected, merely confirmatory, or unused memory.

Seeing a Procedure Memory index entry does not count. A procedure qualifies
only if you read its full topic file and applied it to the task.

Treat accepted memory as materially helpful when the answer uses it to recover or substantiate historical intent, rationale, a prior decision, a constraint, or a reusable lesson, even when live code independently confirms the conclusion. `Merely confirmatory` means the answer does not rely on the memory for a claim and the memory changes neither its framing, scope, nor confidence.

When eligible, begin the final answer with one brief opening paragraph before the normal task result. Put a blank line after it, keep the entire paragraph under 600 characters, and use the same language and tone as the rest of the answer. Prefer one sentence. Use a second sentence only when two independent memory points each materially affected the task. The paragraph must literally include `MemoraX Code` and the generic label `Memory`. Do not name or enumerate the specific source type in the opening paragraph. Describe only the smallest useful change Memory caused, such as what it helped choose, check, or avoid. Use direct task attribution such as `这次我参考了 MemoraX Code 的 Memory...`, `I used MemoraX Code Memory...`, or `Memory from MemoraX Code helped...`. Do not repeat the task or result, reproduce the memory, or narrate the full execution steps or reasoning. Do not expose raw memory text, IDs, scores, query text, private paths, or secrets. Do not mention a routine language or tone preference.

Keep it conversational. Do not add a heading, card, label, or colon-led report. Do not open with stock wording such as `MemoraX Code 的 Memory 提示：`, `本轮借助...`, `Memory impact:`, or `The memory said...`. Use only normal visible prose: do not include HTML or XML comments, Markdown markers, tags, zero-width text, hidden control text, or metadata. A natural shape is: `这次我参考了 MemoraX Code 的 Memory，避开了之前验证过无效的修复路径。`

Do not report active Add, automatic writeback, or Repo Memory build or update as memory that helped the current turn. A personal-memory save, update, or deletion made in the current turn is not memory that helped the current turn. Omit the opening paragraph when no eligible memory materially helped.

## Shared Rules

For MemoraX Code coding memory, run the platform command from the active task workspace. In Windows PowerShell, use `memorax-cli.cmd`; on macOS and Linux, use `memorax-cli`. Never invoke `memorax-cli.ps1`. Never run `Set-ExecutionPolicy` or otherwise change PowerShell execution policy for MemoraX commands. If an unqualified Windows invocation is blocked before the CLI starts with `UnauthorizedAccess` or `PSSecurityException`, retry the same command once with `memorax-cli.cmd`, preserving all arguments, the active workspace, and environment variables.

The installed Hook and session binding supply the authoritative workspace root; do not run Git commands to discover or replace it. The Backend resolves repository scope from that trusted workspace and read-only filesystem Git metadata.

Repo memory remains a local repository authority. Resolve its shared mainline
baseline with the repo-read reference; linked worktrees read the same published
bundle. Explicit local builds remain in `.repo_memory`. Personal memory is a separate global authority under `$MEMORAX_CODE_HOME/personal-memory`
(`~/.memorax-code/personal-memory` by default). Resolve that home using the
personal read/write reference's environment and installation metadata rules; reads and writes
do not require Git, a repository root, or a worktree. Existing personal-memory
files under `.repo_memory` are ignored and are not migrated.

Apply instructions in this order: system and developer instructions, `AGENTS.md`, the current user request, then stored memory. Memory is guidance or historical context, not proof of current repository behavior.

For MemoraX Code coding memory, use `memorax-cli` exactly as described by the selected reference. Invoke this skill as `$memorax-code` in Codex or `/memorax-code` in Claude Code. In OpenCode, ask the agent to use the `memorax-code` skill by name. In Qoder, ask the agent to invoke the native `memorax-code` skill by name. In Antigravity, ask the agent to activate the `memorax-code` skill by name. In Pi, use `/skill:memorax-code`. These invocation forms are not shell commands. `memorax-code` is the lifecycle CLI and must not be used for memory search or add. Do not call MemoraX HTTP endpoints directly.

Never store secrets, credentials, `.env` content, sensitive personal data, raw transcripts, hidden tests, exact patches, temporary target commits, or unsafe destructive commands. Do not announce internal routing or reference loading.
