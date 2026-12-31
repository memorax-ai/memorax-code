# MemoraX Code Architecture

This document defines the stable structure, process boundaries, authority
model, runtime invariants, and code-placement rules of MemoraX Code. It is a
boundary map, not a roadmap, changelog, or file inventory.

## 1. Purpose and Sources of Truth

- Live source, manifests, and executable tests are authoritative for current
  behavior. This document captures architectural intent and invariants.
- [AGENTS.md](AGENTS.md) defines coding-agent rules, runtime/data invariants,
  and Git handoff requirements.
- [CONTRIBUTING.md](CONTRIBUTING.md) defines development setup, verification
  profiles, CI/release runbooks, and
  [documentation ownership](CONTRIBUTING.md#documentation-ownership).
- [SECURITY.md](SECURITY.md) defines security and trust-boundary policy.
- [README](README.md) owns ordinary onboarding;
  [Configuration](docs/configuration.md) owns settings and semantics;
  [Troubleshooting](docs/troubleshooting.md) owns diagnosis and recovery.

Do not copy volatile values (package versions, ports, timeouts, retry counts,
byte limits, test counts, or file allowlists) into this document. Link to their
owning source or manifest instead.

## 2. System Shape and Package Ownership

MemoraX Code integrates Codex, Claude Code, DeepSeek Harness (DSH), OpenCode,
CodeBuddy CLI, WorkBuddy, Trae, Cursor, Qoder, Antigravity, and Pi with one local
Backend. The Backend is a capability-oriented modular monolith. Clients retain
ownership of models, model-provider credentials, native tools, model-provider
traffic, and native transcript/message/Hook creation. The sole outbound
semantic-evaluation exception is the opt-in Jev provider using a separate
credential; it never executes client tasks or proxies client model traffic.

```mermaid
flowchart LR
  Clients["Client-owned runtimes<br/>Codex, Claude Code, DSH, OpenCode,<br/>CodeBuddy, WorkBuddy, Trae, Cursor, Qoder, Antigravity, Pi"]
  Adapters["Client Deployment Adapters<br/>native plugins, Hooks, subagents, canonical Skill"]
  Common["adapter-common<br/>records, locks, Hook & Repo Memory primitives"]
  subgraph Backend["Backend Modular Monolith"]
    Service["managed Backend HTTP service"]
    MemoryCLI["memorax-cli process"]
  end
  Npm["npm package + scripts<br/>wrappers, setup, staging, gates"]
  MemoraX["MemoraX API"]
  Jev["Jev API (opt-in)"]
  Local["Local state<br/>config, private records, trace"]

  Clients --> Adapters
  Adapters -->|"shared source imports"| Common
  Backend -->|"shared source imports"| Common
  Adapters -. "versioned local HTTP" .-> Service
  Npm -. "assembles & stages" .-> Backend
  Npm -. "assembles & stages" .-> Adapters
  Npm -->|"lifecycle"| Service
  Npm -->|"trial provision"| MemoraX
  Clients -->|"shared Skill via shell"| MemoryCLI
  Service -->|"automatic Add"| MemoraX
  Service -->|"bounded semantic judgment"| Jev
  MemoryCLI -->|"explicit Search/Add"| MemoraX
  Service --> Local
  MemoryCLI --> Local
```

### 2.1 Repository components

Adapters deploy native integrations, bridge client events to versioned Backend
commands, and present returned context/diagnostics. Backend client runtimes own
native content interpretation for memory workflows.

| Component | Stable responsibility | Must not own |
| --- | --- | --- |
| [Backend](packages/ts/memorax-code-backend) | Local memory service, native interpretation, repository scope, local memory helpers, trace, lifecycle, update scheduling, and opt-in attribution delivery; see [capability ownership](#43-capability-ownership) | Client model execution, client provider credentials, or native transcript creation |
| [adapter-common](packages/ts/memorax-code-adapter-common) | Shared client descriptors, connection/record/lock/diagnostic primitives, credential storage, Hook transport/generations, Windows CLI invocation, Repo Memory helpers, and local attribution identity/queue primitives | Backend composition, native content interpretation, MemoraX requests, or client plugin policy |
| [Codex adapter](packages/ts/memorax-code-codex-adapter) | Codex plugin, Hooks, workspace observation, and the canonical shared Skill | Rollout interpretation or Backend writeback orchestration |
| [Standalone Codex plugin](plugins/codex/memorax-work) | Project recall and explicit save Skills through the local lightweight CLI | Account storage, managed Hooks, Backend lifecycle, or automatic writeback |
| [Claude Code adapter](packages/ts/memorax-code-claude-adapter) | Claude plugin, Hooks, installer, and marketplace source | Transcript interpretation or Backend memory orchestration |
| [DSH adapter](packages/ts/memorax-code-dsh-adapter) | Cordis Turn bridge, persisted-interval delivery, Profile/runtime-generation lifecycle, and supervised Repo Memory | Backend event interpretation or DSH provider/session ownership |
| [OpenCode adapter](packages/ts/memorax-code-opencode-adapter) | Plugin/thin loader, SDK record delivery, shell-session identity, workspace evidence, and supervised Repo Memory | Backend message interpretation or provider configuration |
| [CodeBuddy/WorkBuddy adapter](packages/ts/memorax-code-codebuddy-adapter) | Marketplace plugin, global prompt Hook, transcript bridge, and supervised Repo Memory for both `codebuddy` and `workbuddy` identities | Backend transcript interpretation or provider configuration |
| [Trae adapter](packages/ts/memorax-code-trae-adapter) | Marker-owned Global Hooks, versioned runtime and Skill deployment, and Hook observation | Global Hooks activation, provider settings, or guessed native Sessions |
| [Cursor adapter](packages/ts/memorax-code-cursor-adapter) | Marker-owned native Hooks, versioned runtime, shared Skill, and managed Repo Memory subagent | Native SQLite/transcript interpretation or third-party import settings |
| [Qoder adapter](packages/ts/memorax-code-qoder-adapter) | Marker-owned user-settings Hooks, private runtime generations, shared Skill, and managed Repo Memory subagent | Qoder plugin registry, provider settings, or native transcript interpretation |
| [Antigravity adapter](packages/ts/memorax-code-antigravity-adapter) | Native plugin bundle (`plugin.json`, Hook bundle, shared Skill, managed Repo Memory subagent), immutable runtime, and step tracking | Language-server `config.json` writes, tool approval, or final answer selection |
| [Pi adapter](packages/ts/memorax-code-pi-adapter) | Read-only npm package discovery (yielding to an existing Skill), marker-owned native extension and Skill, immutable runtime generations, and session-tree event correlation | Pi settings, native transcript interpretation, or background Repo Memory maintenance |
| [npm package](packages/npm/memorax-code) | Installed CLI wrappers, setup/update reconciliation, trial provisioning, and package replacement hooks | Backend lifecycle semantics, uninstall orchestration, or artifact staging |
| [scripts](scripts) | Build, staging/materialization, packaging, and repository/CI gates | Product runtime authority |
| [.github](.github) | Contribution templates and CI workflows | Product runtime behavior |

`adapter-common` is a source layer consumed by the Backend and all
adapters, not a standalone deployed service. Package assembly in `npm` does not
transfer runtime ownership from the Backend or adapters.

### 2.2 Physical dependency directions

- Backend and adapters may import `adapter-common`; `adapter-common` never
  imports them back.
- Adapter production Hook/plugin runtimes do not import Backend implementation.
  They call the managed Backend over versioned, client-qualified local HTTP
  using `adapter-common/src/backend-command.mjs` (resolving current connection
  authority per request without retrying or starting the Backend inside the
  transport helper).
- Backend lifecycle loads adapter installers/configs through lifecycle
  participants (`src/lifecycle/adapter-participants.ts`). Request-time memory
  processing must not depend on plugin installation or install-watchdog logic.
- Data-plane commands (`memorax-cli`, `repo-memory`, `user-profile`, `logs`)
  and the managed server skip npm client-command discovery probes; lifecycle
  commands narrow probes to explicit valid `--clients` selections.
- The canonical user-facing `memorax-code` Skill lives solely in the Codex
  adapter (`packages/ts/memorax-code-codex-adapter/skills/memorax-code`) and is
  materialized into all other client artifacts during packaging; never maintain
  independent checked-in Skill copies.
- **Deliberate physical asymmetry**: client integrations mirror real client
  authority rather than forced directory symmetry. Codex install/Hook-trust
  glue lives in Backend `clients/codex`, while other client installers live in
  their adapters; CodeBuddy CLI and WorkBuddy share one adapter package but
  enforce strict identity, config-root, Hook-observation, trace, and cleanup
  isolation; `claude` uses `"claude"` for CLI/config/trace and `"claude-code"`
  for Hook wire, Turn coordination, writeback keys, and adapter state
  (`CLIENT_DESCRIPTORS` in
  [client-descriptors.mjs](packages/ts/memorax-code-adapter-common/src/clients/client-descriptors.mjs)).
  Cached Hooks and extensions (Cursor, Trae, Qoder, Antigravity, CodeBuddy/WorkBuddy, Pi) verify
  the enabled generation both at entry and under the recovery lock so a stopped
  installation cannot be silently revived. Preserve participant contracts and
  real client authority instead of forcing uniform directory shapes.

## 3. Runtime Flows

The system separates the **control plane** (installation, setup, updates,
lifecycle) from the **data plane** (Hooks, retrieval, explicit CLI, writeback,
local memory).

The optional `setup --lightweight` route in the npm wrapper returns before
the setup and lifecycle paths. It uses the existing repository scope and
MemoraX provider for a read-only check, then the shared configuration lock
to persist a separate profile. The leading `memorax-cli --lightweight` flag
selects that profile for explicit commands. No setup completion, service
authority, adapter or shared Hook runtime is provisioned by this route.

The standalone Codex plugin uses this route exclusively. It selects the
newest compatible dedicated CLI before checking global installations. Both
Skills require a stable release, a supported lightweight authentication
protocol and intact entrypoints. Account failures stop the operation without
switching profiles. Only the CLI prompts for credentials in a local terminal.

### 3.1 Installation and lifecycle control plane

```mermaid
sequenceDiagram
  participant User
  participant Update as npm / automatic updater
  participant Transition as transition & recovery records
  participant Setup as setup CLI
  participant Lifecycle as Backend lifecycle
  participant Participants as client participants
  participant Service as managed Backend

  Update->>Transition: record replacement intent & retire under lock
  Update->>Lifecycle: restore & verify managed runtime (only if permit unrevoked)
  Update->>Transition: consume transition only after healthy status
  User->>Setup: setup (interactive or --existing-account)
  Setup->>Lifecycle: stage immutable Hook runtime & reconcile selected clients
  Lifecycle->>Participants: prepare integrations (DSH activates after Backend ready)
  Lifecycle->>Service: start/verify Backend, then activate staged Hooks
  Setup->>Transition: commit setup-completion only after final verification
```

Non-obvious control-plane invariants (implementation details live in
`packages/npm/memorax-code/lib/package-{transition,update}.mjs`,
`adapter-common/src/package-recovery.mjs`, and `backend/src/lifecycle/`):

- **Strict separation of npm hooks and setup**: npm replacement hooks never
  prompt, discover newly installed clients, or authorize Hooks; setup commits
  `setup-completion.json` only after final verification succeeds.
- **Uninstall client union**: full `uninstall` without explicit `--clients`
  unions configured and active clients (`configured ∪ active`); an explicit
  `--clients` selection targets only the requested clients (`orchestrator.ts`).
- **Cross-process lock order**: all recovery paths acquire locks strictly in
  order `transition record -> Backend lifecycle -> DSH state`, never reversed.
  Ordinary lifecycle `start`/`stop` never acquires the transition lock.
- **Recovery permission authority**: `package-recovery.json` (protected by the
  Backend lifecycle lock) grants automatic restoration only to the transition
  ID whose retirement completed cleanly. A subsequent user `stop`, `restart`,
  or `uninstall` advances the stop revision and **revokes unattended automatic
  recovery permission**; npm never grants permission itself. Explicit manual
  recovery (`update --recover` or setup retry) renews user intent rather than
  relying on an old automatic permit.
- **Failure & durability honesty**: publishing `retired` and confirming crash
  durability are distinct steps (never rewrite a published `retired` record
  back to `retiring`). A failed npm update remains a failed result even when
  the prior Backend service is successfully restored.
- **DSH package-replacement quiesce**: during package replacement
  (`MEMORAX_CODE_PACKAGE_REPLACEMENT=1`), `stop` quiesces managed DSH runtime
  authority in place and stops the Backend without invoking `dsh` or mutating
  installed Profiles, their runtime generation, managed Profile claims, or
  active-client intent (which replacement `start` still prefers over
  `config.toml`); ordinary `stop`, `uninstall`, and explicit deselection still
  remove the managed plugin via DSH's plugin manager. Quiescence revokes
  automatic handling and Backend recovery (not a whole-machine power-loss
  guarantee); the static bundled Skill remains readable, and a DSH process
  launched while quiescent must restart or reload the plugin after activation.
  See [DSH configuration](docs/configuration.md#deepseek-harness-integration-paths)
  and [DSH troubleshooting](docs/troubleshooting.md#deepseek-harness-profile-integration-is-inactive).
- **Bounded termination & Windows confirmation limit**: on POSIX, the outer
  supervisor owns the transient process group and requires bounded termination
  (`ESRCH`). On Windows, `install.retire` may confirm only a clean
  `stop --clients none` that executes no external client-native commands and
  reports only a successful `dsh-plugin-quiesce` (either skipped/unmanaged with
  `reason: "not_managed"`, or managed, non-skipped, and quiesced with both
  `enabled: false` and `authorityEnabled: false`; a `dsh-plugin-disable` report
  does not qualify). That narrow confirmation **cannot** be extrapolated to
  prove all historical or third-party child processes exited, and does not cover
  `start`, failed-stop native-command compensation/reactivation, dead updaters,
  or power loss. Record age and the absence of an update lock never prove an
  installer exited.
- **Install watchdog self-cleanup**: the running managed Backend preloads
  removal handlers in memory so `npm uninstall -g` cleanup still works after
  package files disappear from disk.

### 3.2 Hook and retrieval data flow

```mermaid
sequenceDiagram
  participant Client as Native client
  participant Hook as Adapter Hook / plugin
  participant Backend as Backend HTTP + MemoryService
  participant Jev as Jev (opt-in)
  participant Local as Scope, Turn, & Trace state

  Client->>Hook: prompt / session / tool / stop event
  Hook->>Backend: versioned client-qualified HTTP command
  Backend->>Local: resolve read-only scope & pin session
  Backend->>Jev: optional bounded semantic judgment
  Backend-->>Hook: local reminders / guidance / quota notices
  Hook-->>Client: native context injection (no MemoraX Search)
```

- **No MemoraX Search in Hooks**: turn-start Hooks provide local reminders,
  User Profile/Procedure guidance, and optional Jev guidance, never MemoraX
  Search requests. Retrieval is initiated by the agent via the `memorax-code`
  Skill or by the user via `memorax-cli`.
- **Two adjacent contrasting scope rules** (`memory/repository-session.ts`):
  1. A malformed or incomplete direct-`.git` directory is the **sole**
     degraded local-folder fallback that may upgrade in-session to verified Git
     scope for the same Base User ID and canonical root; upgrading **must
     discard pending fallback turns** and never replay them across namespaces.
  2. By contrast, a projectless `General` session binding its approved client
     default workspace for the first time keeps the **same remote namespace**
     and **must retain pending turns**.
- All other missing, unreadable, symlink-escaped, or conflicting scope changes
  fail closed without rebinding.

### 3.3 Manual memory CLI flow

`memorax-cli` runs the Backend memory CLI entrypoint directly (no managed
Backend HTTP dependency for Search/Add). It resolves workspace scope from the
trusted Hook/current-turn or active workspace using the same read-only Git
scope rules as Hooks and never falls back to a bare Base User ID.

The standalone OpenClaw and Hermes plugins only return a fixed local reminder
for a marked query in a trusted project. They never run the CLI, forward user
text or register an end-of-turn callback. Users run Search and Add manually
in the intended project with their chosen CLI connection.

### 3.4 Automatic writeback

```mermaid
sequenceDiagram
  participant Hook as Client Hook / plugin
  participant Backend as MemoryService + TurnCoordinator
  participant Native as Matching Native Authority
  participant Buffer as Local Writeback Buffer
  participant MemoraX as MemoraX API

  Hook->>Backend: turn-start (session, turn, prompt identity)
  Hook->>Backend: turn-complete / stop
  Backend->>Native: read & verify exact completed turn
  Backend->>Buffer: enqueue normalized QA (local acceptance)
  Note over Backend,Buffer: Consume turn metadata only after local enqueue acceptance
  Buffer->>MemoraX: asynchronous Add (no task polling)
```

- Every client's sole permitted content source is tabulated in
  [Native writeback authority](#native-writeback-authority). Trae's validated
  `UserPromptSubmit`/`Stop` Hook pair is the **only** Hook-text primary
  authority; Hook text, trace, latest-turn guesses, and another client's format
  are never fallbacks.
- Turn metadata is consumed only after **local writeback enqueue acceptance**
  (never equate local enqueue with remote persistence). Rejected, missing,
  interrupted, or superseded turns record explicit retention/discard reasons.
- The Backend does not poll MemoraX async Add tasks after acceptance.

### 3.5 Repo Memory coordination

- Repo Memory maintains **one shared mainline baseline** per repository under
  `$MEMORAX_CODE_HOME/repo-memory-bases/` anchored to the local `origin/HEAD`
  default branch; linked worktrees read the same immutable published version
  without per-branch builds or mutations, and verify claims against live source.
  Explicit local `.repo_memory/` bundles remain separate.
- **Authorization vs. execution boundary**: worktree authorization comes from
  Backend turn-start (not adapter-local `cwd`), and authorization is **not** a
  tool sandbox. Background runners author inside a private snapshot and the
  shared helper publishes the baseline **only after validation passes**; a
  model summary or clean launch exit is never proof of valid publication.
- **Personal Memory separation**: User Profile (`user-profile/preferences.md`)
  and Procedure Memory (`procedure-memory/*.md`) are global under
  `$MEMORAX_CODE_HOME/personal-memory/`, require neither Git nor repository
  scope, and intentionally ignore/never migrate legacy `.repo_memory/` sidecars.

## 4. Backend Modular Monolith

The Backend is organized by capability, not a single global layered hierarchy.

### 4.1 Composition roots and stable facades

| Location | Architectural role | Must remain free of |
| --- | --- | --- |
| `src/entrypoints/backend-cli.ts` | Management CLI and process composition | Memory business rules |
| `src/app/backend-server.ts` | Runtime HTTP composition, observability fan-out, and graceful shutdown | Installation and plugin lifecycle |
| `src/memory/service.ts` | Secondary composition root inside memory; wires client runtimes, turn coordination, repository sessions, and writeback | Node HTTP and process entrypoint concerns |
| `src/server.ts` | Stable `memorax-code-backend` executable and `createBackendServer` export facade | Composition logic beyond delegating to owning modules |

The exact root entrypoint allowlist (`memorax-code.ts`, `memorax-cli.ts`,
`repo-memory.ts`, `user-profile.ts`, `service-entrypoint.ts`, `server.ts`) is
enforced by `backendRootFacades` in
[source-boundaries.test.mjs](packages/ts/memorax-code-backend/test/architecture/source-boundaries.test.mjs).
New implementation goes into a capability directory; adding a root file
requires updating the architecture contract in the same change.

### 4.3 Capability ownership

| Path | Responsibility | Important boundary |
| --- | --- | --- |
| `src/entrypoints` | CLI parsing, direct-execution detection, signals, process dispatch | Does not own memory rules |
| `src/app` | Backend state/security, runtime assembly, observability fan-out, active requests, shutdown | Does not install plugins or own lifecycle control plane |
| `src/transport/http` | HTTP auth, request/JSON helpers, error mapping, health, Hook wire ingress, and authenticated loopback attribution handoff and pairing | Outbound provider HTTP stays in `provider/` |
| `src/attribution` | Local consent and instance validation, durable queue handoff, bounded retry, withdrawal recovery and CLI controls | No native transcript/query content; outbound HTTP belongs to `provider/attribution` |
| `src/lifecycle` | Contracts, participants (`adapter-participants.ts`), client selection, `client-reports.ts` projections, locks, orchestrator, install watchdog, `lifecycle/backend/` process control | Request-time memory flow does not depend on it; `client-reports.ts` stays read-only/pure |
| `src/clients/<client>` | Native interpretation, correlation, interruption/recovery, trace adaptation, lifecycle participation | Request runtimes stay HTTP-independent and use only matching [native authority](#native-writeback-authority) |
| `src/memory` | Commands, `harness-runtime.ts` shared workflow, retrieval guidance, writeback, turn coordination, repository session pinning, manual CLI, buffering/chunking | Client-neutral modules do not parse native transcripts; only `memory/service.ts` imports `clients/` |
| `src/personal-memory` | Global User Profile CRUD and atomic storage under `$MEMORAX_CODE_HOME/personal-memory` | No Backend HTTP, remote providers, transcripts, repository scope, or Procedure Memory mutation |
| `src/repo-memory` | Repo Memory preparation, Git/provider facet collection, delta detection, validation, resolution | Prepares/validates bundles; agents author durable Markdown |
| `src/repository` | Read-only repository identity (`scope.ts`) | No `git` child processes, no synchronous `node:fs`, no memory/HTTP/lifecycle imports |
| `src/provider/memorax` | MemoraX config, Search/Add payloads, HTTP transport, normalized results | Independent from server routing and plugin lifecycle |
| `src/provider/jev` | Opt-in bounded semantic evaluation transport and binary decisions | No native content, trace, filesystem, session/scope, or model-proxy authority |
| `src/provider/attribution` | HTTPS transport for explicitly configured attribution service requests | No client-owned provider credentials, account identity creation, or analysis database ownership |
| `src/trace` | Client-qualified trace config/context/store, current-turn state, retention, JSONL persistence | Network-free; independent of native parsers and `memory/` |
| `src/config` | Backend, MemoraX Code, and proxy config/env interpretation | Independent from server route composition |
| `src/shared` | Narrow utilities (JSONL append, record guards, debug log, message time, Windows CLI) | Not a dumping ground for domain policy |

## 5. Dependency Model and Executable Contracts

### 5.1 Why there is no top-level layer order

Four top-level directory pairs have intentional bidirectional relationships
while keeping the module import graph strictly acyclic:

| Directory pair | Why it exists |
| --- | --- |
| `app` ↔ `transport` | `app` composes routes; HTTP helpers consume narrow `BackendState` |
| `clients` ↔ `memory` | `memory/service.ts` composes client runtimes; runtimes consume client-neutral memory contracts |
| `clients` ↔ `lifecycle` | Clients implement lifecycle participants; orchestration consumes participants |
| `memory` ↔ `provider` | Memory invokes providers; providers emit memory-owned observability ports |

Do not impose a fictional global `entrypoint -> application -> domain ->
infrastructure` hierarchy. Move composition outward, define narrow ports in the
capability that owns their semantics (multi-directory use does not make a port
`shared`), and keep the module graph acyclic.

### 5.2 Important ports and contracts

| Contract | Owner | Purpose |
| --- | --- | --- |
| `MemoryService` | `memory/service.ts` | HTTP-independent command surface for memory workflows |
| `HarnessMemoryRuntime` | `memory/harness-runtime.ts` | Shared Turn-start and validated completion workflow across all clients |
| `MemoryObservabilityHook` / `MemoryDiagnosticLogger` | `memory/observability.ts` | Decouples memory/provider kernels from concrete trace sinks and debug logs |
| `MemoryTurnCoordinator` | `memory/turn-coordinator.ts` | Client-neutral Turn correlation and metadata consumption |
| `RepositoryMemorySessionRuntime` | `memory/repository-session.ts` | Session scope pinning, degraded-`.git` upgrade, and `General` workspace binding |
| `AdapterLifecycleParticipant` / registry | `lifecycle/participant.ts`, `lifecycle/adapter-participants.ts` | Typed participant contract covering all non-DSH `ClientDescriptor` entries |
| `client-reports` & `contracts` | `lifecycle/client-reports.ts`, `lifecycle/contracts.ts` | Pure readiness projections and injectable lifecycle contracts |

### 5.3 Executable architecture contracts

| Contract | Location | Enforces |
| --- | --- | --- |
| Backend source boundaries | [source-boundaries.test.mjs](packages/ts/memorax-code-backend/test/architecture/source-boundaries.test.mjs) | Root facade allowlist, client runtime coverage, trace client order/membership, forbidden direct imports, lifecycle delegation, and acyclic relative-import graph |
| Backend Promise handling | [floating-promises.test.mjs](packages/ts/memorax-code-backend/test/architecture/floating-promises.test.mjs) | TypeScript expression statements with thenable results must await, explicitly discard, or handle rejection |
| Adapter-common boundaries & declarations | [architecture-boundaries.test.mjs](packages/ts/memorax-code-adapter-common/test/architecture-boundaries.test.mjs), [declarations.test.mjs](packages/ts/memorax-code-adapter-common/test/declarations.test.mjs) | Shared primitives stay below Backend/adapters and client-neutral; `.d.mts` exports match runtime `.mjs` exports |
| Local-only trace boundary | [check-local-trace-only.mjs](scripts/check-local-trace-only.mjs) | Reviewed network sources, network-free trace/diagnostic cores, outbound isolation, and staged symlink containment |
| Harness & package coverage | [harness-coverage.test.mjs](packages/npm/memorax-code/test/harness-coverage.test.mjs), [npm-package-layout.mjs](scripts/npm-package-layout.mjs) | Adapter/Backend directory alignment, runtime & canonical Skill source mappings, `make test` reachability, and artifact layout |
| Documentation contract | [check-docs.mjs](scripts/check-docs.mjs), [check-readme-sync.sh](scripts/check-readme-sync.sh) | Client guide coverage, local links, personal paths, shipped-doc manifest consistency, and paired README updates |

Do not weaken an executable contract merely to make a new import pass. Move
composition outward or introduce a narrow port; if the intended boundary
changes, update this document and the executable contract together.

## 6. Authority and Trace Boundaries

Normative fail-closed, privacy, and publication rules remain in
[AGENTS.md §3](AGENTS.md#3-hook-session-and-scope-invariants) and
[AGENTS.md §4](AGENTS.md#4-data-and-user-facing-boundaries); public threat and
data-protection policy lives in [SECURITY.md](SECURITY.md).

### 6.1 Authority map

| Concern | Authority | Non-authoritative / derived views |
| --- | --- | --- |
| Client models, provider credentials, tools, traffic | Native client | Backend and adapters never proxy or persist these |
| Client IDs across CLI/config, Hook wire, trace, adapter state | `CLIENT_DESCRIPTORS` in `adapter-common/src/clients/client-descriptors.mjs` | Reports, diagnostics, and writeback use each boundary's declared ID |
| Jev semantic evaluation | Explicit Jev config + separate credential + caller-normalized text | Probabilistic hint only; never session, scope, completion, or permission authority |
| Hook command identity | Versioned, client-qualified command + validated session/turn fields | Raw HTTP payloads |
| Automatic writeback content | Matching client/Turn [native authority](#native-writeback-authority) | Hook text (outside Trae), trace, latest-turn guesses, other client formats |
| Workspace & repository scope | Read-only `repository/scope.ts` + `repository-session.ts` pinning | Project labels and raw Hook `cwd` |
| Backend process & connection | Versioned private connection/token/PID records + lifecycle lock | In-memory state in any single process |
| Package transition & recovery permit | Versioned private `package-transition.json` + `package-recovery.json` + locks | npm exit state, record age, or installed file presence |
| Completed setup & auto-update cadence | Versioned private `setup-completion.json` & `automatic-update.json` + locks | Config presence, Backend liveness, or process timers |
| Client selection | `[clients]` in `config.toml` (explicit choices; absent = undecided; direct start seeds 4 historical defaults only on missing file) | Detected clients or lifecycle state |
| Quota reminders | Versioned private local record (one-way connection fingerprint) + MemoraX balances + matching secure trial record for Mark ID | Raw API keys or in-memory state |
| MemoraX results & Add acceptance | Normalized `provider/memorax` response | Observability and trace |
| Current-turn operational state | Client-qualified current-turn records (independent of `trace.enabled`) | CLI workspace association and recovery bridge; never writeback content |
| WorkBuddy collection and withdrawal | Home-bound grant and instance roster, including progress before credential creation and before registration | Prepare a stop-only mirror and a disabled primary. The R3 development Hook sees collection as disabled at this point. Only an explicit opt-in may atomically release the matching request after its directory sync. A current reader verifies the release before recording the first instance. Upgrade the Hook and Backend together before starting a session. Loss of this release before the first durable roster update leaves collection disabled. Publish stops first. Portable bindings, queues and keyless grants cannot establish ownership. |
| WorkBuddy recovery | A matching control revision, generation, profile and instance, with a verified withdrawal receipt before deleting a potentially published credential | Status observes both queues and profiles under the grant lock and can count a verified primary during mirror repair. Sending and pairing still require recovery. An initializing profile alone cannot prove that registration never started. Restore trusted records at the original home if ownership is unknown. |
| WorkBuddy interrupted initialization | A provisional bridge is local evidence only. An authenticated drain may resume the same writing reservation after a verified credential save. | Never mint credentials from the Backend. Check the home, grant, installation, profile and unique binding before and after credential I/O. A missing credential needs another authorized Hook. A provisional binding alone does not imply registration. |
| WorkBuddy local delivery | An authenticated asynchronous wake acknowledges no IDs. The synchronous drain acknowledges only durable transfers. | Local queue and intent publications may trigger a coalesced scan if wakes fail. A file notification conveys no identity, never overrides retry deadlines, and the regular idle scan survives watcher failure. |
| WorkBuddy pending hit | One inert intent per observed hit, using an independent atomic record if the journal is busy | Preserve the earliest verifiable event ID and wall time. Neither a bound session alone nor trace data establishes a hit. Only an active instance can publish events. Retire intents and verified abandoned temporary files on stop. Isolate malformed private journals on stop and report retained evidence separately from the withdrawal ledger. Recheck pending hits under the binding lock. A single post-activation check catches a lost wake without resetting remote retry delays. |
| WorkBuddy first events | Original marker ID and time under the grant and profile locks, with first-use progress in the active roster until stop | Stage a hit before waiting for a busy grant. If the publication lock is busy, an independent event file can preserve the hit but cannot authorize delivery. The commit path holds the grant and profile locks before taking the publication lock. Revalidate the exact binding and compare the live hit with all eligible journal records at the profile checkpoint. Keep any previously queued or committed ID. Only a grant-locked writer may restore the profile marker from matching roster evidence. Keep the observed wall time through clock rollback. Bind an early use to its activation locally. Older early checkpoints require a matching profile marker. Validate the original ISO offset and clock evidence before converting the wire copy to UTC. Both queues require a verified installation. Restore a missing parent from local evidence. Re-sync exact confirmations before pruning replays locally. Hold contradictory rows for recovery. |
| Local trace & diagnostics | Client-qualified trace JSONL & immutable content-free diagnostic records | Local-only; never outbound payload or Turn-content authority |
| Repo Memory & Personal Memory | Shared mainline baseline (`origin/HEAD`); user-global `$MEMORAX_CODE_HOME/personal-memory` | `.repo_memory/` personal sidecars are ignored and not migrated |

#### Native writeback authority

Per-client content authority and owning contract suites (parser details live in
each client's `src/clients/<client>/` module; test links represent contract
coverage, not real-client E2E):

| Harness | Automatic writeback authority | Native Backend tests | Adapter tests |
| --- | --- | --- | --- |
| Codex | Exact Turn in rollout JSONL | [Codex](packages/ts/memorax-code-backend/test/clients/codex) | [Codex adapter](packages/ts/memorax-code-codex-adapter/test) |
| Claude Code | Correlated prompt in transcript JSONL | [Claude](packages/ts/memorax-code-backend/test/clients/claude) | [Claude adapter](packages/ts/memorax-code-claude-adapter/test) |
| DSH | Exact persisted Session Event Log interval | [DSH](packages/ts/memorax-code-backend/test/clients/dsh) | [DSH adapter](packages/ts/memorax-code-dsh-adapter/test) |
| OpenCode | Matching SDK session-message records | [OpenCode](packages/ts/memorax-code-backend/test/clients/opencode) | [OpenCode adapter](packages/ts/memorax-code-opencode-adapter/test) |
| CodeBuddy/WorkBuddy | Correlated native transcript JSONL | [CodeBuddy](packages/ts/memorax-code-backend/test/clients/codebuddy) | [CodeBuddy adapter](packages/ts/memorax-code-codebuddy-adapter/test) |
| Trae | Validated Turn-ID and correlated `UserPromptSubmit`/`Stop` Hook pair | [Trae](packages/ts/memorax-code-backend/test/clients/trae) | [Trae adapter](packages/ts/memorax-code-trae-adapter/test) |
| Cursor | Correlated native SQLite turn/steps, completed Stop, and matching final-response digest | [Cursor](packages/ts/memorax-code-backend/test/clients/cursor) | [Cursor adapter](packages/ts/memorax-code-cursor-adapter/test) |
| Qoder | Exact human `uuid`/`requestSetId`, matching `parentUuid` branch, and final assistant `end_turn` in native transcript JSONL | [Qoder](packages/ts/memorax-code-backend/test/clients/qoder) | [Qoder adapter](packages/ts/memorax-code-qoder-adapter/test) |
| Antigravity | Correlated explicit user step and final model text in native transcript JSONL, with `NO_TOOL_CALL` Stop | [Antigravity](packages/ts/memorax-code-backend/test/clients/antigravity) | [Antigravity adapter](packages/ts/memorax-code-antigravity-adapter/test) |
| Pi | One unchanged human prompt and the observed final assistant entry on the settled native JSONL branch, between the pinned start and end nodes | [Pi](packages/ts/memorax-code-backend/test/clients/pi) | [Pi adapter](packages/ts/memorax-code-pi-adapter/test) |

### 6.2 State classes and shutdown ownership

- **Ephemeral state**: active HTTP requests, turn coordination, repository
  session bindings, in-flight provider calls, observability writes.
- **Durable local state**: `config.toml`, private runtime/transition/setup/
  update/quota records, trial credentials, active client selection, local trace
  JSONL, diagnostics, Repo Memory, and Personal Memory. Cross-process state
  requires bounded locking (`adapter-common/src/config-utils.mjs`), atomic
  replacement, or version validation—an in-memory mutex is never cross-process
  authority.
- **Shutdown ownership**: the runtime composition root (`app/backend-server.ts`)
  owns bounded graceful shutdown (close HTTP intake → drain active requests →
  wait for in-flight background work → drain memory service and observability
  within one deadline). Lifecycle control requests shutdown rather than closing
  internal resources ad hoc.

### 6.3 Observability and local-only data flow

```mermaid
flowchart LR
  Events["Backend automatic writeback events"] --> Fanout["app/memory-observability"]
  Fanout --> Trace["client-qualified local trace"]
  LocalWriters["harness turn, reminder, & CLI trace writers"] --> Trace
```

- Not all local trace writers pass through `app/memory-observability`: harness
  turn registration, reminder recording, and the manual CLI write local records
  through `trace/store.ts` directly.
- Raw transcripts, transcript paths, retained traces, and content-free
  diagnostic records stay strictly local; only documented normalized payloads
  cross the MemoraX/Jev outbound boundary (enforced by
  [check-local-trace-only.mjs](scripts/check-local-trace-only.mjs)).

## 7. Packaging and Distribution

```mermaid
flowchart LR
  Source["Backend dist + npm + adapter-common + client adapters"] --> Stage["stage & materialize canonical Skill / marketplace"]
  Stage --> Gates["layout, source & local-only gates"]
  Gates --> Pack["npm pack + packed-file checks"]
  Pack --> Install["isolated installed-package checks"]
```

- Source mappings live in [npm-source-files.mjs](scripts/npm-source-files.mjs),
  required artifact paths in [npm-package-layout.mjs](scripts/npm-package-layout.mjs),
  and shipped user docs in [shipped-docs.json](packages/npm/memorax-code/shipped-docs.json).
- All managed client Skill artifacts materialize from the canonical Codex source;
  installed CLI wrappers resolve staged entrypoints through
  [run-entrypoint.mjs](packages/npm/memorax-code/lib/run-entrypoint.mjs).
- The [Codex marketplace catalog](.agents/plugins/marketplace.json) points
  directly to the standalone plugin. Its two project memory Skills ship
  separately from npm and the managed `memorax-code` Skill.
- Always run installed-package checks in the
  [isolated development environment](CONTRIBUTING.md#isolated-development-environment).

## 8. Test Architecture and Change Routing

Backend capability tests mirror `src/<capability>` under `test/<capability>`
with two structural exceptions: `src/repo-memory` is exercised through
repository-root `test/shared-skill` (via the canonical Skill launcher), and
`test/architecture` inspects `src/` directly for topology/boundary contracts.
Direct `adapter-common` contracts live in `packages/ts/memorax-code-adapter-common/test`.
Standalone marketplace contracts in `test/marketplace` check installation
instructions, manifests, reminder-only Hooks and the Codex lightweight CLI
selection and invocation rules with isolated host fixtures.
Backend, `adapter-common`, and `test/shared-skill` discover nested tests
recursively; the adapter packages currently use flat `test/*.test.mjs`
globs, so update a package's `scripts.test` before nesting tests inside it.
Before moving or renaming tests, search `scripts/` and `.github/` for explicit
paths and name patterns.

Layered CI acceptance (L0–L3, L1 platform checks, serial macOS L2, active
transitions, release acceptance, and compatibility radar) is owned by
[CONTRIBUTING.md](CONTRIBUTING.md#validation) (see also
[Serial macOS L2 and Observation Period](CONTRIBUTING.md#serial-macos-l2-and-observation-period)).
Use [verification profiles](CONTRIBUTING.md#verification-profiles) and the
[harness onboarding checklist](CONTRIBUTING.md#adding-a-harness) for commands:

| Change surface | Primary evidence | Contracts to inspect | Verification profile |
| --- | --- | --- | --- |
| One Backend capability | Matching `test/<area>` | Source boundaries when imports change | Backend |
| Repo Memory collection, validation, or update | `test/shared-skill` via canonical launcher | Source boundaries and canonical launcher | Repo Memory |
| Repo Memory scheduling, supervision, or policy | `adapter-common` supervisor/evaluator tests + affected adapter tests | Worker protocol and canonical launcher | Adapter-common/shared Hook + Repo Memory |
| Shared Skill guidance, resources, or launchers | `test/shared-skill` | Canonical source mapping and package shape when staged | Shared Skill (+ Install/artifacts if staged layout changes) |
| Runtime composition | `test/app` | Backend source boundaries | Backend |
| Hook HTTP or adapter-visible command schema | `test/transport/http` + affected adapters | Backend source boundaries and package shape when staged | Backend + Adapter-common/shared Hook (+ Install/artifacts if staged) |
| Backend root entrypoint or compatibility facade | Entrypoint, architecture, and npm package tests | Source boundaries and package shape | Backend + Install/artifacts |
| Client-native parsing or identity | `test/clients/<client>` | Source boundaries | Backend |
| Client adapter plugin or Hook deployment | Matching adapter suite + affected Backend contracts | Package shape when staged | Matching client profile (+ Adapter-common/shared Hook & Install/artifacts as applicable) |
| Adapter-common | `adapter-common` tests + affected Backend, shared Skill, and adapter suites | Package shape when staged | Adapter-common/shared Hook (+ Install/artifacts if staged) |
| MemoraX/Jev provider, trace, or outbound transport | Matching Backend tests | Local-only trace boundary | Backend + Trace/local-only boundary |
| Test relocation | Moved owning suite | Explicit paths in `scripts/` and `.github/` | Matching named profile |
| Packaging/materialization | npm package tests and artifact gates | Package shape and local-only trace boundary | Install/artifacts |
| Cross-package architecture | All affected suites | Every affected executable contract | Broad cross-layer (+ Install/artifacts if staging changes) |
| Documentation only | Documentation contract | Links, anchors, and shipped-doc registration | Documentation |

## 9. Maintaining This Document

Update `ARCHITECTURE.md` in the same change when any of these change
meaningfully:

- package ownership or a physical package dependency;
- a composition root or process boundary;
- capability directory responsibility or a stable root entrypoint;
- state, transcript, repository-scope, memory, or trace authority;
- an intentional forbidden-dependency exception or executable contract; or
- the local-only data, packaging, or test-ownership boundary.

Refactors inside an existing documented capability do not require updating this
file when ownership, authority, dependencies, entrypoints, and test placement
stay unchanged. Do not record file/line counts, commit IDs, PR numbers,
temporary branches, or future split candidates here.
