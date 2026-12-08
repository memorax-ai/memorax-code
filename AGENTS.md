# MemoraX Code Agent Guide

These are mandatory working rules for coding agents. Use
[CONTRIBUTING.md](CONTRIBUTING.md) for development and verification procedures
and [ARCHITECTURE.md](ARCHITECTURE.md) for system boundaries. Current user
instructions, live source, and executable tests take precedence over memory.

## 1. Start Safely

- Run `git status --short --branch`; confirm the intended worktree and preserve
  unrelated tracked, untracked, and staged changes.
- Read nearby implementation and tests. Keep changes focused; do not mix
  unrelated formatting, renaming, dependencies, or lockfile rewrites, or run
  broad auto-fix commands without need.
- Use English for source identifiers, comments, docstrings, and canonical
  documentation. Keep `README.md` and `README.zh.md` semantically aligned when
  shared content changes (CI checks file pairing, not translation accuracy).
- Treat `.repo_memory/` as Git-ignored retrieval guidance, not code authority;
  never publish it.

## 2. Architecture Routing

Read [ARCHITECTURE.md](ARCHITECTURE.md) before changing module or test placement,
entrypoints, control/data flow, state or authority, packaging/materialization,
or cross-package or cross-capability dependencies. Preserve its boundaries;
intentional changes must update the architecture and affected executable
contracts in the same change.

## 3. Hook, Session, and Scope Invariants

- Version and client-qualify Hook commands; validate required session, turn,
  and prompt correlation at HTTP ingress and fail closed on incomplete,
  conflicting, unknown, or client-inapplicable identities.
- Automatic writeback uses only the matching client's
  [native content authority](ARCHITECTURE.md#native-writeback-authority).
  Hook/plugin text is primary authority **only** for Trae's validated
  `UserPromptSubmit`/`Stop` pair and never a fallback elsewhere. Trace,
  latest-turn guesses, and another client's format are never fallbacks.
- Keep session, turn metadata, trace, and operational identity client-qualified
  so equal native IDs across clients stay isolated (preserve `claude` vs
  `claude-code` external identity boundaries).
- Derive repository identity read-only without executing Git and fail closed on
  symlink escapes or invalid markers. Pin each live session per Base User ID
  to its workspace and repository scope (`memory/repository-session.ts`):
  - Only a malformed/incomplete direct-`.git` directory may upgrade in-session
    to verified Git scope for the same Base User ID and canonical root, and it
    **must discard pending fallback writeback** (never replay across namespaces).
  - By contrast, a projectless `General` session binding its approved client
    default workspace for the first time keeps the same remote namespace and
    **must retain pending turns**.
  - All other missing, malformed, or conflicting scope changes fail closed; a
    changed Base User ID requires a new binding.
- Consume matching turn metadata only after **local writeback enqueue
  acceptance** (not remote write). Rejection, missing content, interruption,
  and concurrent replacement require explicit retention or discard reasons.
- Use versioned private authority with bounded file locking or version
  validation for cross-process records (Backend connection, token, PID, Hook
  generation, lifecycle, package transition); in-memory queues alone are not
  cross-process authority. Keep the Backend on loopback by default; external
  binding requires explicit opt-in and authentication.

## 4. Data and User-Facing Boundaries

- Never log, commit, or publish credentials, Backend tokens, or Authorization
  headers.
- Never commit or publish private transcripts, raw rollouts, retained traces,
  personal memory, or user absolute paths. Local trace and diagnostic storage
  must follow [SECURITY.md](SECURITY.md#local-data-and-diagnostics); review and
  redact any diagnostic excerpt before sharing. MemoraX receives only documented
  query/add/writeback payloads, never local trace or transcript paths.
- Keep the shared `memorax-code` Skill valid in every supported client's
  packaging. Packaged Skills address product users; exclude maintainer runbooks,
  private paths, unpublished plans, secrets, internal fixtures, and diagnostics.
- Follow [documentation ownership](CONTRIBUTING.md#documentation-ownership).
  Keep README onboarding self-contained and bilingual; place detailed behavior
  in its owning guide.

## 5. Verification

- Follow [verification profiles](CONTRIBUTING.md#verification-profiles),
  starting with the smallest affected contract and expanding across crossed
  boundaries. Tracked documentation edits also require the Documentation profile.
- Use the [isolated development environment](CONTRIBUTING.md#isolated-development-environment)
  for lifecycle, install, migration, or destructive tests; isolate MemoraX state
  and every affected client home, alias, and command source.
- Native-client tests run automatically only with isolated state, synthetic
  credentials, and local mock services, as in
  [Codex functional CI](CONTRIBUTING.md#codex-functional-ci). All other
  real-client tests, live-provider, live MemoraX/Jev, and OS credential-store
  checks require explicit opt-in; keep credentials and artifacts outside Git and
  redact shared results.
- When changing CI workflows or acceptance harnesses, follow
  [CONTRIBUTING.md](CONTRIBUTING.md#native-ci-retries-and-platform-emergencies)
  and the shared contracts (`acceptance-result.mjs`, hash-verified candidate
  tarballs, `instanceId`-based Backend replacement checks—never require Windows
  PID change). Preserve first-failure evidence, never auto-retry functional
  failures, and never convert cancellation into success.

## 6. Git and Handoff

- Name branches `<type>/<scope>-<description>` in lowercase kebab-case (`feat`,
  `fix`, `refactor`, `docs`, `test`, `chore`); no agent-specific prefix.
- Use commit titles `type:(module) content`; separate mechanical formatting
  from behavior changes.
- Do not amend, rebase, force-push, or rewrite another contributor's history
  without explicit authorization. Push only when explicitly asked.
- Do not commit `dist/`, build output, package staging, dependency graphs,
  metrics, trace/report bundles, or temporary test artifacts.
- Report behavior changes, verification performed, checks not run, remaining
  risk, and worktree state in the handoff.
