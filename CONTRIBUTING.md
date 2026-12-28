# Contributing to MemoraX Code

Thank you for helping improve MemoraX Code. Keep changes focused, preserve
client-native behavior, and verify the smallest contract affected by the
change.

## Development Setup

Run commands from the repository root. Source development requires Git,
Node.js 24 with npm, GNU Make, Bash, `curl`, and standard Unix tools (the
Makefile and package gates invoke Bash scripts, so PowerShell alone is
insufficient). In WSL on Windows, keep the checkout, Node, npm, and Git inside
Linux; those results verify Linux behavior, not native Windows. Native Windows
checks require Windows Node.js, PowerShell 7+, and Git for Windows with Bash
(for Shared Skill provider fixtures). Run native Windows tests **without**
`--test-force-exit`—forced shutdown can abort Node while Windows handles close;
keep per-test timeouts and let processes exit normally.

On macOS and Linux, the marketplace tests also require Python 3 for the
isolated Hermes fixture. Run `make test-marketplace` directly. The fixtures
use only standard libraries and need no Backend build, CLI or service.

```bash
git status --short --branch
npm ci --prefix packages/ts/memorax-code-backend
npm run build --prefix packages/ts/memorax-code-backend
```

Backend compilation produces `dist/` entrypoints consumed by Backend, Shared
Skill, and some adapter tests. Rebuild after TypeScript changes; adapter test
scripts do not build the Backend automatically.

### Isolated Development Environment

Use temporary state for lifecycle, install, migration, and destructive checks.
This Bash wrapper keeps your shell home intact and starts child commands with a
clean environment so inherited credentials, command overrides, and client-home
aliases cannot target developer state:

```bash
memorax_dev_root="$(mktemp -d)"
mkdir -p "$memorax_dev_root"/{user,state,tmp}
memorax_dev() {
  env -i PATH="$PATH" \
    HOME="$memorax_dev_root/user" \
    MEMORAX_CODE_HOME="$memorax_dev_root/state" \
    npm_config_cache="$memorax_dev_root/npm-cache" \
    TMPDIR="$memorax_dev_root/tmp" \
    "$@"
}
```

`env -i` clears inherited client-home aliases, XDG paths, credentials, and
`MEMORAX_CODE_*_COMMAND` overrides so default client paths resolve under the
temporary home. Let each test set its own fixture overrides—do not prepopulate
competing overrides (for example, a global `CODEBUDDY_HOME` overrides a test's
`WORKBUDDY_HOME` fixture).

For direct lifecycle experiments, isolate every affected client home and inject
synthetic command fixtures. Account for primary overrides and aliases
(`CODEX_HOME`, `CLAUDE_CONFIG_DIR`/`CLAUDE_HOME`, `DSH_HOME`,
`OPENCODE_CONFIG_DIR`/`XDG_CONFIG_HOME`,
`CODEBUDDY_HOME`/`CODEBUDDY_CONFIG_DIR`,
`WORKBUDDY_HOME`/`WORKBUDDY_CONFIG_DIR`, `TRAE_CN_HOME`/`TRAE_HOME`,
`CURSOR_HOME`, `QODER_CONFIG_DIR`/`QODER_CLI_HOME`/`QODER_CONFIG_DIR_NAME`,
`ANTIGRAVITY_CONFIG_DIR`/`GEMINI_CLI_HOME`, and `PI_CODING_AGENT_DIR` (also isolate
`MEMORAX_CODE_PI_COMMAND` or keep the native `pi` off `PATH`); see
[isolated-process-support.mjs](scripts/ci/shared/isolated-process-support.mjs)).

**Isolation boundaries**:
- `PATH` still contains installed programs, so a temporary `HOME` alone does
  not stop real-client execution.
- Native Windows isolation also needs temporary `USERPROFILE`, `APPDATA`, and
  `LOCALAPPDATA` while keeping system variables required to spawn tools.
- A temporary `HOME` does **not** isolate the OS credential store; credential-
  store integration checks remain explicit opt-in.
- Never copy real credentials, `.env.local`, transcripts, MemoraX content, or
  retained traces into fixtures; keep temporary state outside Git.

### Run and Debug Source

Build once, then run a focused test through the isolated wrapper (`node --test`
does not compile TypeScript):

```bash
memorax_dev node --test --test-timeout=5000 --test-force-exit \
  packages/ts/memorax-code-backend/test/transport/http/memory-hook.test.mjs
```

Filter a case with `--test-name-pattern='...'` before the file path. To debug,
use `node --inspect-brk --test --test-concurrency=1` and omit
`--test-timeout`/`--test-force-exit` while paused.

For foreground HTTP development on a free local port:

```bash
memorax_dev env MEMORAX_CODE_BACKEND_HOST=127.0.0.1 \
  MEMORAX_CODE_BACKEND_PORT=18787 \
  MEMORAX_CODE_AUTO_UPDATE=false \
  MEMORAX_CODE_MEMORAX_WRITEBACK_ENABLED=false \
  node packages/ts/memorax-code-backend/dist/server.js
```

Verify with `curl --fail http://127.0.0.1:18787/health` (`ok: true`,
`service: "memorax-code-backend"`). Watch TypeScript with
`npm run dev --prefix packages/ts/memorax-code-backend` and optionally run the
server with `node --watch` / `--inspect`. For lifecycle changes, extend
synthetic lifecycle tests and run `Install/artifacts` instead of attaching to
live client configuration. Stop child processes before cleaning up:

```bash
rm -rf "$memorax_dev_root"
unset -f memorax_dev
unset memorax_dev_root
```

## Repository Ownership

Use [ARCHITECTURE.md](ARCHITECTURE.md#21-repository-components) for package
ownership and [ARCHITECTURE.md](ARCHITECTURE.md#43-capability-ownership) for
Backend capability placement. Clients own models, provider credentials, tools,
and native conversation records; the Backend is a local memory and lifecycle
service, never a model-provider proxy.

## Making a Change

1. Inspect the branch, worktree, nearby implementation, and tests.
2. Keep behavior changes separate from unrelated formatting, renaming, or
   dependency updates.
3. Add or update the closest test for any changed contract.
4. Update the owning document per [Documentation Ownership](#documentation-ownership),
   then any affected summaries or links.
5. Run focused checks first, expanding across crossed package or lifecycle
   boundaries.

## Documentation Ownership

Each topic has one detailed home; other documents link to it. README must
remain self-contained for ordinary installation and first use—do not replace
essential onboarding with links just to avoid duplication. Source and executable
tests remain authoritative for behavior.

| Document | Owns | Update when |
| --- | --- | --- |
| [README](README.md) & [Chinese README](README.zh.md) | Product overview, supported-client entry, requirements, ordinary install/setup/activation, verification walkthrough, routine update/uninstall, navigation | Entry or ordinary onboarding changes; keep both languages semantically synchronized |
| [npm README](packages/npm/memorax-code/README.md) | Standalone npm quick start and links to shipped guides | Published quick start or navigation changes |
| [Configuration](docs/configuration.md) | Settings, defaults, paths, selection and update semantics | Configuration meaning or runtime config behavior changes |
| [Troubleshooting](docs/troubleshooting.md) | Symptoms, diagnosis, and recovery steps | Diagnosis or recovery procedure changes |
| [Architecture](ARCHITECTURE.md) | Package/capability ownership, runtime invariants, authority, dependencies, packaging, test routing | Documented boundary changes ([maintenance criteria](ARCHITECTURE.md#9-maintaining-this-document)) |
| [Agent guide](AGENTS.md) | Mandatory agent constraints, runtime/data invariants, Git rules | Agent working rule or invariant changes |
| [Contributor guide](CONTRIBUTING.md) | Dev setup, isolation, debugging, verification profiles, harness onboarding, CI/release runbooks, PR workflow | Development, verification, or release procedure changes |
| [Security policy](SECURITY.md) | Vulnerability reporting, trust policy, data-protection guarantees | Security or trust boundary changes |
| [Changelog](CHANGELOG.md) | Notable user-facing release changes | Release preparation or notable user-facing notes |
| [Canonical shared Skill](packages/ts/memorax-code-codex-adapter/skills/memorax-code/SKILL.md) & references | Product instructions consumed by coding clients | Agent-facing product behavior changes; keep maintainer runbooks out of the Skill |

Preserve existing links and heading anchors when reorganizing documents. Pages
shipped with npm are declared in
[shipped-docs.json](packages/npm/memorax-code/shipped-docs.json).

## Adding a Harness

Integrate new harnesses using existing contracts (wiring checks in
[harness-coverage.test.mjs](packages/npm/memorax-code/test/harness-coverage.test.mjs)
catch omitted plumbing but do not prove native content authority or replace
parser, lifecycle, or installed-package tests):

1. **Native authority**: implement native interpretation under
   `packages/ts/memorax-code-backend/src/clients/<client>` using
   [HarnessMemoryRuntime](packages/ts/memorax-code-backend/src/memory/harness-runtime.ts)
   and fail closed when authority is unavailable; record it in
   [native authority map](ARCHITECTURE.md#native-writeback-authority).
2. **Command boundary**: extend versioned Hook schemas and
   [HTTP contract tests](packages/ts/memorax-code-backend/test/transport/http/memory-hook.test.mjs),
   with synthetic native fixtures in `test/clients/<client>`.
3. **Lifecycle & reports**: register the client in
   [client-descriptors.mjs](packages/ts/memorax-code-adapter-common/src/clients/client-descriptors.mjs),
   implement [AdapterLifecycleParticipant](packages/ts/memorax-code-backend/src/lifecycle/participant.ts)
   and [adapter-participants.ts](packages/ts/memorax-code-backend/src/lifecycle/adapter-participants.ts),
   and wire [client-reports.ts](packages/ts/memorax-code-backend/src/lifecycle/client-reports.ts)
   and its tests. Catalog registration alone must never auto-enable a client.
4. **Packaging & version sync**: declare adapter sources and canonical Skill
   materialization in [npm-source-files.mjs](scripts/npm-source-files.mjs) (never
   maintain an independent Skill copy), check
   [npm-package-layout.mjs](scripts/npm-package-layout.mjs), and register
   versioned manifests in [sync-release-version.mjs](scripts/sync-release-version.mjs).
5. **Executable gates & docs**: update
   [source-boundaries.test.mjs](packages/ts/memorax-code-backend/test/architecture/source-boundaries.test.mjs)
   (native readers), [check-local-trace-only.mjs](scripts/check-local-trace-only.mjs)
   (reviewed network sources), `OWNERS` in
   [native-scope.mjs](scripts/ci/shared/native-scope.mjs), `Makefile`, and
   public client guides; run the matching [Verification Profiles](#verification-profiles).

## Validation

CI is implemented by [.github/workflows/ci.yml](.github/workflows/ci.yml),
[macos-codex-install.yml](.github/workflows/macos-codex-install.yml),
[cli-native-probe.yml](.github/workflows/cli-native-probe.yml), and
[compat-radar.yml](.github/workflows/compat-radar.yml), and verified by the
contract suites under `scripts/ci/shared/*.test.mjs`. Use
[ARCHITECTURE.md §8](ARCHITECTURE.md#8-test-architecture-and-change-routing) to
route changes to profiles.

### Merge Checks

| Required check on `main` | Workflow | Covers |
| --- | --- | --- |
| `Tests` | `ci.yml` | `make test lint` (Backend build/typecheck/tests, architecture & floating-promise gates, `adapter-common`, Shared Skill, all adapters, npm package tests, local-only trace gate) plus CI workflow/scope/manifest/result/L2/radar/desktop contract suites |
| `Documentation` | `ci.yml` | `make docs-check` (`check-docs.mjs`, its tests, and paired README sync) |
| `PR acceptance` | `macos-codex-install.yml` | Single candidate tarball (`make npm-package-build`) + every L1, active-transition, and native client matrix selected by [native-scope.mjs](scripts/ci/shared/native-scope.mjs), verified fail-closed via [acceptance-result.mjs](scripts/ci/shared/acceptance-result.mjs) |

**GitHub branch protection settings** (managed outside Git): require `Tests`,
`Documentation`, and `PR acceptance` from GitHub Actions, require up-to-date
branches, require a pull request before merging, and enable `enforce_admins`.
**Do not** require individual client result jobs—unselected client jobs are
skipped, while `PR acceptance` already requires every selected client result.
Preserve sanitized first-failure artifacts even when an authorized rerun passes.

### Package-only Dispatch

To build and checksum one clean runner candidate tarball without client
downloads or installation checks:

```bash
gh workflow run macos-codex-install.yml --ref <source-ref> -f mode=package-only
```

Package-only is **not** release acceptance. Download
`memorax-code-package-attempt<N>` and record the producer run/artifact IDs and
SHA-256 when handing the artifact to a later check.

### L1 Platform Acceptance

Client-free cross-OS platform checks live in `scripts/ci/platform/` (for the
required `--tarball`, `--output`, and candidate-identity arguments when running
`platform-lifecycle-check.mjs` locally inside `memorax_dev`, see
[macos-codex-install.yml](.github/workflows/macos-codex-install.yml)). All
consumers use the exact hash-verified candidate tarball without rebuilding, verify Backend
replacement by `instanceId` and matching `/health` response (never require a
PID change on Windows; see
[backend-replacement-assertions.mjs](scripts/ci/shared/backend-replacement-assertions.mjs)),
and fail closed on unconfirmed cleanup.

### Native Probe Profiles

`--profile probe` is the fast blocking PR/radar lane; `--profile full` runs
broader local/weekly diagnostics. Add `--include-repo-memory`
(`-IncludeRepoMemory` on PowerShell) to include the real CLI Repo Memory worker
contract check (it exercises the worker contract, not general successful
generation):

```bash
memorax_dev bash scripts/ci/codex/codex-install-check.sh \
  dist/npm/tarballs <exact-codex-version> --profile probe
memorax_dev bash scripts/ci/claude/claude-install-check.sh \
  dist/npm/tarballs <exact-claude-version> --profile probe --include-repo-memory
```

WorkBuddy uses
`workbuddy-e2e.mjs TARBALL_DIR BUNDLED_COMMAND RUNTIME_VERSION --profile probe`;
the standalone CodeBuddy CLI is never a substitute for the bundled command.

### Targeted Active-Client Transitions

Implemented in
[active-client-transition-check.mjs](scripts/ci/shared/active-client-transition-check.mjs).
**Ownership boundary**: the product owns managed Backend shutdown, adapter
disable/quiesce, and package transition authority; it **never** terminates a
user's foreground CLI process. The fixture owns its synthetic foreground
sentinel and closes it during fixture cleanup.

### Serial macOS L2 and Observation Period

Serial macOS CLI probes are orchestrated by
[macos-serial-l2.mjs](scripts/ci/shared/macos-serial-l2.mjs) (capping PRs to
one L1 + one serial L2 macOS runner). Track the 30-day observation window
without changing branch protection automatically:

- **Denominator `N`**: distinct `(PR number, head SHA)` pairs with a selected
  CLI L2 job created on attempt 1 reaching a terminal state (retries do not
  increase `N`; exclude only jobs cancelled before starting due to head
  supersession or user cancel, recorded separately; retain completed first
  attempts even if superseded later).
- **Effective `S2`**: a cancelled `macos-15` job with zero steps,
  `runner_id=0`, and annotation *"The job was not acquired by Runner of type
  hosted even after multiple attempts"*.
- **Queue time**: `started_at - created_at` for acquired jobs only (`S2` is not
  a zero-duration sample).
- **Sample floor**: evaluate after 30 days with at least **30 PR heads** and
  **20 acquired L2 jobs** (extend if unmet).
- **Maintainer review thresholds** (any trigger calls for reviewing moving
  macOS L2 to daily/release while keeping PR's single L1 macOS unit):
  1. First-attempt effective-`S2` head rate **> 1%** with **≥ 2 distinct heads**
     affected (small-sample anti-jitter rule; historical comparison was 5/41).
  2. Acquired-job queue **p90 > 10 minutes for two consecutive weeks** (≥ 10
     acquired L2 samples/week).
  3. **≥ 2 distinct heads** hit effective `S2` on both initial run and their
     single authorized manual rerun (record even before sample floor is met; do
     not rerun a second time).

Keep run IDs, annotations, denominators, and queue samples with the maintainer
decision. Cancellation never becomes a pass.

### Client Acceptance Versions

Pinned versions, Node pins, and provenance live in
[client-acceptance.json](scripts/ci/shared/client-acceptance.json) (validated by
[client-acceptance.test.mjs](scripts/ci/shared/client-acceptance.test.mjs);
blocking matrices never resolve `latest`).

| Channel | Four CLI clients | Cursor | WorkBuddy |
| --- | --- | --- | --- |
| Selected PR | Accepted: 3 OSes, Node 24, probe; baseline: Ubuntu/Node 24, probe | Accepted Ubuntu/Node 24 Linux/Xvfb probe | Accepted Linux DEB + Windows installer, Node 24, bundled probe |
| Release | Accepted as PR; baseline on Ubuntu at client min Node (20; Claude 22) | Same Linux/Xvfb probe + manual macOS/Windows checklist before publish | Accepted Linux/Windows probes; baseline Linux/Node 20 probe |
| Daily radar | Latest Ubuntu/Windows probes; Ubuntu Repo Memory worker | — | — |
| Weekly radar | Daily + Windows Repo Memory worker | Latest Ubuntu/Node 24 full native suite | Latest Linux/Windows probes + macOS static signed-package check |

#### Updating Accepted Versions

Daily two-OS radar runs are advisory. To promote a newer CLI release:

1. Dispatch `compat-radar.yml` using the summary's command with
   `plugin_source=main`, `include_macos=true`, and `expected_sha` on a reviewed
   branch or tag ref (GitHub dispatches branch/tag refs, not raw SHAs;
   published-plugin evidence cannot promote `main`).
2. Download `client-acceptance-refresh-attempt<N>` and inspect `refresh.json`,
   `client-acceptance.proposed.json`, and `client-acceptance.diff` (all three
   OSes, CI contracts, and L1 must pass on the exact same candidate SHA,
   tarball, run, and attempt—nothing is auto-committed).
3. Apply the reviewed diff in a PR and validate with
   `node --test scripts/ci/shared/client-acceptance.test.mjs` and
   `node scripts/ci/shared/client-acceptance.mjs npm-matrix <client>`.

**Weekly Node pin update**: update `24` and `22` in `client-acceptance.json` to
the runner-cached releases (`Found in cache` in `setup-node`), sync `24` to
`.node-version`, keep EOL `20` at its final release, and update the matching
`node:<release>-bookworm` OCI image index digest in
[provenance.json](scripts/fixtures/cursor-app/provenance.json) (verified by
`client-acceptance.test.mjs`).

### Release Acceptance

Manual dispatch of
[macos-codex-install.yml](.github/workflows/macos-codex-install.yml) defaults to
`mode=release-acceptance` (full `Tests` + `Documentation` + release matrices +
dynamic previous-release upgrade + active-transition + non-blocking
`latestObservation`; see
[release-acceptance.mjs](scripts/ci/shared/release-acceptance.mjs)). Diagnostic
modes (`package-only`, `provider-only`, `opencode-initialization-diagnostic`,
`workbuddy-download-diagnostic`) are never release acceptance.

Before publishing, resolve open `compat` Issues covering supported-version
regressions or serious writeback/credential/configuration faults. Publishing
stays manual and **is permitted only when the release acceptance record's final
`verdict` is `PASS`** (both acceptance and release eligibility passed—never
publish on `NOT_RELEASABLE` or `UNCONFIRMED`), using the exact accepted tarball:

1. Download the recorded package artifact from the accepted run. Do **not**
   rebuild (`make npm-publish-dry-run` builds a new file, not the accepted one).
2. Verify the file's SHA-256 against `release-acceptance-record-attempt<N>`.
3. Review `latestObservation` and open `compat` Issues, and attach the completed
   [isolated desktop checklist](#release-day-isolated-desktop-checklist).
4. Run `npm publish <file> --access public --tag latest`.
5. Compare `npm view @memorax/memorax-code@<version> dist.integrity dist.shasum`
   with the published file's SHA-512 and SHA-1.
6. Tag `v<version>` at the candidate commit and attach the same tarball and its
   `SHA256SUMS` to the GitHub Release.

### Compatibility Radar and Issues

[compat-radar.yml](.github/workflows/compat-radar.yml) runs on schedule and
never blocks PRs. `plugin_source=main` tests a dev candidate (not published
compatibility); `plugin_source=published` verifies the current npm tarball.
Manual dry-run:

```bash
gh workflow run compat-radar.yml --ref main \
  -f plugin_source=published -f include_weekly=true -f dry_run_issues=true
```

Deduplicated `compat` Issue planning and per-OS/worker closure rules live in
`scripts/ci/shared/compat-radar-*.mjs` and their tests.

<a id="release-day-isolated-desktop-checklist"></a>

### Pre-Release 15-Minute Isolated Manual Desktop Checklist

Reserve ~15 minutes per OS after acquiring the candidate tarball and official
Cursor/WorkBuddy distributions. Run on local macOS and a separate Windows
machine against the same candidate SHA and tarball hash; record exact client
version, source URL, hash, and signature result (Cursor's manifest pins Linux
only, and WorkBuddy's weekly macOS check is static-only). Never combine results
across builds or dates.

| Time | Check on both macOS and Windows | Required evidence |
| --- | --- | --- |
| 0–3 min | Create disposable `HOME`, `MEMORAX_CODE_HOME`, npm prefix/cache, workspace (and Windows `USERPROFILE`/`APPDATA`/`LOCALAPPDATA`/`TEMP`/`TMP`). Give Cursor separate `--user-data-dir`/extensions dir and WorkBuddy separate runtime home/config. Verify official hashes/signatures, install candidate, run setup. | Exact candidate/client identities, clean setup and Hook/Skill discovery; real profile untouched. |
| 3–6 min | Complete one synthetic turn per client. Inspect local receiver and native SQLite/session records (not Hook text or UI echo) for content authority, client/session/turn identity, scope, and redaction. | Exact expected Add, zero credential leakage, zero automatic Search. |
| 6–9 min | Start a turn, cancel it, observe cancellation, then complete a recovery turn in the same session. | Only the recovery Add with matching turn identity; no cancelled-turn Add (including after cleanup). |
| 9–12 min | Invoke the installed Skill through native client tools for explicit Search and Add. | Native tool execution of `memorax-cli` and matching receiver receipts. |
| 12–15 min | Stop/uninstall the product, close fixture-owned foreground clients, and inspect processes/ports. | Zero lingering Backend/listeners or fixture processes, preserved config where expected; remove disposable fixture only after cleanup is confirmed. |

Use synthetic accounts and local mock fixtures (live providers/accounts require
explicit opt-in and an isolated account; never touch a real profile or OS
credential store). Paste this redacted summary into the release PR **before
publishing** (one row per OS/client):

| OS / Node / client version | Candidate SHA / tarball SHA-256 | Setup + Hook load | Native writeback + redaction | Cancel + same-session recovery | Native Skill Search/Add | Cleanup | Evidence / unresolved items |
| --- | --- | --- | --- | --- | --- | --- | --- |

### Verification Profiles

Run from the repository root using `memorax_dev` for stateful checks. Shared
Skill, Codex, and CodeBuddy/WorkBuddy suites require a current Backend build
when run independently.

| Profile | Required checks |
| --- | --- |
| Backend | `npm run typecheck --prefix packages/ts/memorax-code-backend` and `npm test --prefix packages/ts/memorax-code-backend` (builds before testing) |
| Shared Skill | `npm run build --prefix packages/ts/memorax-code-backend`, then `make test-shared-skill`; add affected adapter profiles for native integration changes |
| Codex | `npm run build --prefix packages/ts/memorax-code-backend`, then `npm test --prefix packages/ts/memorax-code-codex-adapter` |
| Claude Code | `npm test --prefix packages/ts/memorax-code-claude-adapter` |
| DeepSeek Harness (DSH) | `npm test --prefix packages/ts/memorax-code-dsh-adapter` |
| OpenCode | `npm test --prefix packages/ts/memorax-code-opencode-adapter` |
| CodeBuddy/WorkBuddy | `npm run build --prefix packages/ts/memorax-code-backend`, then `npm test --prefix packages/ts/memorax-code-codebuddy-adapter` |
| Trae | `npm test --prefix packages/ts/memorax-code-trae-adapter` |
| Cursor | `npm test --prefix packages/ts/memorax-code-cursor-adapter` |
| Qoder | `npm test --prefix packages/ts/memorax-code-qoder-adapter` |
| Antigravity | `npm test --prefix packages/ts/memorax-code-antigravity-adapter` |
| Pi | `make test-pi-adapter`; installed-package coverage in [pi-npm-package-smoke.mjs](scripts/ci/pi/pi-npm-package-smoke.mjs) exercises extension discovery and cleanup without running Pi |
| Repo Memory | Backend + Shared Skill + `make test-adapter-common`; add affected adapter profiles when scheduling or launchers change |
| Adapter-common/shared Hook | `make test-adapter-common`, affected Backend tests, and all adapter suites (+ Shared Skill and Install/artifacts when applicable) |
| Lifecycle report interpretation | Backend (+ Install/artifacts for CLI/lifecycle changes) |
| Trace/local-only boundary | Affected package tests plus `make test-npm-package` |
| Documentation | `make docs-check` (also review uncommitted paired README diffs manually) |
| Install/artifacts | `make npm-package-check` |
| Broad cross-layer | `make test lint`; add Install/artifacts when staging or layout changes |

Native Windows package smoke lives in
[windows-npm-package-e2e.mjs](scripts/windows-npm-package-e2e.mjs) (validated by
[validate-windows-e2e-report.mjs](scripts/validate-windows-e2e-report.mjs)).
Live-provider, live MemoraX, live Jev, and real OS credential-store tests are
**explicit opt-in only**; keep credentials/artifacts outside Git, redact output,
and report native vs. synthetic evidence separately.

### DSH Native Compatibility Checks

Run isolated DSH E2E with `MEMORAX_CODE_DSH_E2E=1 make test-dsh-e2e` (optionally
set `MEMORAX_CODE_DSH_E2E_RUNTIME_PREFIX` to reuse a prebuilt runtime prefix
while keeping client/Backend state isolated). On macOS, check an official
Desktop runtime with:

```bash
node scripts/ci/dsh/dsh-desktop-native-check.mjs \
  --desktop-command "/path/to/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  --tarball "/path/to/memorax-code.tgz"
```

Pass `--artifacts-dir` outside the repository and redact before sharing. This
verifies the Desktop host runtime over loopback mocks, not GUI interaction or
native Windows behavior.

### Native CI First-Failure Evidence

Managed by [ci-evidence.mjs](scripts/ci/shared/ci-evidence.mjs). Set
`MEMORAX_CI_EVIDENCE_DIR` locally to collect redacted first-failure evidence. A
passing rerun never erases a prior functional failure.

### Native CI Failure Register

The [historical register](docs/archive/native-ci-failure-register.md) is
archived and no longer maintained. Track current failures through first-failure
evidence artifacts and deduplicated `compat` Issues.

### Native CI Retries and Platform Emergencies

Functional assertion failures are never retried automatically; diagnose the
first failure. Only downloads and read-only metadata queries allow bounded
step-local backoff (each retry emits `::warning::` and a step-summary entry).
The automatic `workflow_run` recheck workflow has been removed.

A confirmed `S2` zero-step platform cancellation permits **at most one
authorized manual rerun**. If the second attempt also fails to acquire a runner,
record both run/attempt IDs for the observation window and stop retrying. Never
rerun an unexplained timeout or convert cancellation into success.

Keep `enforce_admins` enabled normally. A single maintainer may perform an
emergency merge **only** for a confirmed platform outage (never for a functional
failure or unexplained timeout):

1. Confirm the run belongs to the current PR head with no newer replacement,
   record the outage basis, and verify **every other required check succeeded**
   (never relax while any other required check is pending, cancelled, or failed).
2. Document missing validations, run/attempt IDs, check summary, and accepted
   risk in the PR.
3. Record current protection settings and temporarily relax only the required
   administrator-enforcement constraint (keep required checks unchanged).
4. Immediately after merging, restore `enforce_admins`, query the protection
   API to confirm restoration, and record that confirmation in the PR.

### Codex Functional CI

Use exact pinned versions from
[client-acceptance.json](scripts/ci/shared/client-acceptance.json) (`<version>`):

```bash
memorax_dev make npm-package-check
bash scripts/ci/codex/codex-install-check.sh dist/npm/tarballs <version>
```

```powershell
./scripts/ci/codex/codex-install-check.ps1 -TarballDirectory dist/npm/tarballs -CodexVersion <version>
```

- **Windows user PATH caution**: the PowerShell wrapper cleans its temporary
  npm directory from user `PATH` in `finally`; avoid running concurrent
  installers that edit user `PATH` at the same time.
- **Pending model-inheritance check**: session-specific model/provider override
  inheritance is pending implementation, so the wrappers report it skipped and
  retain `scripts/ci/codex/codex-model-inheritance-check.mjs` as a standalone
  future acceptance check—re-enable it once implemented without weakening its
  assertions.
- **`mode=provider-only`**: manual opt-in dispatch for live provider smoke
  (never supplies PR/release native acceptance; incurs external API cost).

### Other Native Client Local Repro & Boundaries

Look up pinned `<version>` values in
[client-acceptance.json](scripts/ci/shared/client-acceptance.json) (append
`--profile probe` to match the fast PR lane; omit for `--profile full`):

- **OpenCode**:
  - `bash scripts/ci/opencode/opencode-install-check.sh dist/npm/tarballs <version>`
    (PowerShell: `./scripts/ci/opencode/opencode-install-check.ps1 -TarballDirectory dist/npm/tarballs -OpenCodeVersion <version>`).
  - Optional late-approval diagnostic:
    `node scripts/ci/opencode/opencode-permissions-check.mjs PACKAGE_ROOT OPENCODE_EXECUTABLE --late-approval`.
  - Initialization diagnostics live under workflow mode `opencode-initialization-diagnostic`.
- **Claude Code**:
  - `bash scripts/ci/claude/claude-install-check.sh dist/npm/tarballs <version>`
    (PowerShell: `./scripts/ci/claude/claude-install-check.ps1 -TarballDirectory dist/npm/tarballs -ClaudeVersion <version>`).
  - CLI-only smoke; current native synthetic fixtures do not cover
    `interruptedMessageId` reconciliation.
- **CodeBuddy CLI**:
  - `bash scripts/ci/codebuddy-workbuddy/codebuddy-install-check.sh dist/npm/tarballs <version>`
    (PowerShell: `./scripts/ci/codebuddy-workbuddy/codebuddy-install-check.ps1 -TarballDirectory dist/npm/tarballs -CodeBuddyVersion <version>`).
- **WorkBuddy** (bundled runtime—never substitute standalone CodeBuddy CLI;
  Linux baseline hash remains advisory; desktop GUI stays outside automation):
  - `memorax_dev node scripts/ci/codebuddy-workbuddy/workbuddy-e2e.mjs dist/npm/tarballs "$WORKBUDDY_BUNDLED_COMMAND" "$WORKBUDDY_RUNTIME_VERSION"`
  - `memorax_dev node scripts/ci/codebuddy-workbuddy/workbuddy-native-check.mjs "$PACKAGE_ROOT" "$WORKBUDDY_BUNDLED_COMMAND" "$WORKBUDDY_RUNTIME_VERSION"`
  - Manual interrupt diagnostics (kept manual outside automated CI):
    `memorax_dev node scripts/ci/codebuddy-workbuddy/codebuddy-permissions-check.mjs "$PACKAGE_ROOT" "$WORKBUDDY_BUNDLED_COMMAND" "$WORKBUDDY_RUNTIME_VERSION" workbuddy --interrupt-case user-inflight-interrupt` (or `user-wait-interrupt`).
- **Cursor App (Linux Docker/Xvfb canary—macOS/Windows GUI stays in the manual
  pre-release checklist)**:
  ```bash
  node --test scripts/ci/cursor/cursor-app-*.test.mjs
  memorax_candidate_tarball="$(node -p "require('./dist/npm/main-pack.json')[0].filename")"
  node scripts/ci/cursor/cursor-app-container-check.mjs \
    "dist/npm/tarballs/$memorax_candidate_tarball" \
    "$memorax_dev_root/cursor-app-report"
  ```
  Freeze PR releases offline via `node scripts/ci/cursor/cursor-app-release.mjs accepted MANIFEST`
  and append `MANIFEST accepted 24 --profile probe`; live Linux APT resolution
  (`resolve-linux MANIFEST`) requires `gpg` and `gpgv` (metadata-only `resolve`
  does not verify APT metadata and is not CI acceptance evidence).

## Pull Requests

Keep PRs focused, explain the changed behavior/invariant, list verification
performed and relevant checks not run, and call out client, scope, HTTP/state,
packaging, or security impact (see
[.github/pull_request_template.md](.github/pull_request_template.md)).
Reviewers prioritize correctness, safety, compatibility, and executable
contracts over style. Report vulnerabilities per [SECURITY.md](SECURITY.md).
