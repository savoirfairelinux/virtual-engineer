# Testing

## Frameworks

- **Vitest** (`npm test`, `npm run test:watch`, `npm run test:coverage`) for all unit + integration specs in `tests/unit/`. Tests use the Node environment by default; targeted React behavior specs opt into jsdom with `@vitest-environment jsdom` and use Testing Library. Vitest is the **only** test runner — there is no Playwright setup and no `tests/e2e/` directory.

## Dependency validation

- Runtime schemas use Zod 4.6.7 or newer. Root and agent-worker overrides keep transitive Zod copies on the patched release line; both lockfiles must be updated together. Schema migrations preserve custom admin validation messages, explicit string-keyed records, LDAP parse results, and provider defaults.
- CI treats `npm audit --omit=dev` in the root and in `agent-worker/` as blocking checks. Development-tooling audits are informational. Validate both production dependency trees when updating lockfiles; do not bypass these audit gates.
- A root override pins `minimatch` to `^11.0.1` only under `@typescript-eslint/typescript-estree` (GHSA-g3hv-75wg-m249), because typescript-eslint still declares `^10.2.2`; ESLint's `minimatch@3` copies are outside the advisory range. Remove the override once typescript-eslint accepts a patched release.
- npm 10.9.x can abort with `Cannot read properties of null (reading 'edgesOut')` while re-resolving Vitest's optional peers. Produce such lockfile updates with npm 11 (`npx npm@11 install --package-lock-only ...`), then normalize the lockfile with Node 22's npm (`npm install --package-lock-only`) and confirm `npm ci`.

## Layout

Copilot unavailable-model regressions in `copilotWorker.test.ts` cover explicit-model discovery, disabled policies, a single safe fallback to `auto`, remaining request budgets, cleanup, and unrelated-error/native-review exclusions. `agentEventTypes.test.ts` checks live warning normalization; `agentCyclePresentation.test.ts` checks persisted warnings for successful/failed cycles, and `admin-ui/workerDiagnostics.test.tsx` checks escaped warning rendering after collapse and reload. Existing stderr-pipeline/review-stderr tests cover their shared event transport.

```text
tests/
  unit/
    admin-ui/               # jsdom/server-rendered Configuration SPA specs
    helpers/                # fixtures + builders
    *.test.ts[x]            # one file per source module + integration scenarios
```

### Test families by area

`pushTargetCloneValidation` uses synthetic URLs and in-process project route
mocks for save-time origin checks. `orchestrator.projectMode` verifies that a
refused stored target never reaches credential resolution or workspace cloning.
It also verifies checkout-specific identity, a shared lookup per integration, and
cleanup and retry when active push configuration changes. `workerCommitProtocol`
checks checkout ownership across rewrites and failures in confirmed checkouts.

`tests/unit/` currently holds 150+ test files. This table lists the families; run `ls tests/unit/` for the authoritative, always-current list.

| Area | Families (file-name stems) |
|---|---|
| Admin routes / server + UI | `adminServer` (+ `.behavior`, `.integration`), `adminUiSse`, `logStreamReplay`, `adminImageProxy`, `imageProxyTokenStore`, `adminHealthEndpoint`, `adminOverviewRoutes`, `adminPluginRoutes`, `adminPromptRoutes`, `adminAgentsRoutes`, `adminAgentsOAuthRoutes`, `adminProjectsRoutes` (+ `.relaunch`), `adminProjectStatisticsRoutes`, `adminConcurrencyRoutes`, `adminSettingsRoutes`, `adminAgentEngineRoutes`, `adminUpdateRoutes` (incl. the release checker), `adminIntegrationsDiscover`, `adminWebhookSecretRoutes`, `adminCostRoutes`, `adminModelUsageRoutes`, `adminAuthService`, `localPasswordAuthenticator`, `adminAuthRoutes`, `adminAuthSourceRoutes`, `authSourcesSection`, `adminServerRbac`, `adminPoliciesRoutes`, `adminRuntimePolicyRoutes`, `adminRuntimeStatusRoute`, `runtimePolicyValidation`, `adminAudit`, `adminAuditRoutes`, `commonPasswords`, `loginRateLimiter`, `closeAdminServer`, `dashboard` (+ `.configurationTab`), `agentFormModal`, `toolAuthorizationSection`, `toolUsageSummary`, `projectFormModal`, `projectStatisticsView`, `apiIdentityBoundary`, `appIdentityHandoff`, `configDirtyRace`, `configRouting`, `configPageSurface`, `configNavigation`, `configPermissions`, `configListFilters`, `configListSearch`, `guidedTour`, `topBar`, `identityReset`, `auditSection`, `auditExportSection`, `policyRuleModel`, `policiesSection`, `agentEnginesPanel`, `updatesPanel`, `integrationTypePicker`, `providerSummary`, `taskFiltersFromHash`, `statusCategories`, `taskDetailLiveLogs` |
| Orchestrator / polling | `orchestrator` (+ `.projectMode`, `.webhookEntryPoints`, `.concurrency`), `orchestratorCommitMessage`, `projectConnectorResolver`, `agentRuntimeResolver`, `projectPushService`, `hostedReviewPolling`, `pollingLoop.projects`, `pollingLoop.concurrency`, `pollingLoop.reviewPolling`, `pollingLoop.stalledTasks`, `pollingLoop.updateConfig`, `concurrencyTracker`, `taskLifecycleCoordinator`, `feedbackProcessor`, `reviewProgressService`, `pauseResumeFlow` |
| State / stores | `taskDomain`, `stateMachine`, `stateStore` (+ `.projects`, `.cost`, `.reviewDedup`, `.modelUsage`), `projectStatisticsStore`, `settingsStore`, `databaseMigrations`, `migrations.projects`, `integrationStore`, `promptStore`, `runtimePolicyStore` (runtime policies/denials), `userStore`, `auditStore`, `pbacStores` |
| PBAC / authorization | `policyEngine`, `permissions`, `pbacStores`, `adminPoliciesRoutes`, `adminServerRbac` (owner/peer/group/admin isolation across projects, tasks, integrations, agents, prompts, OAuth apps; project-owner delegation and additive linked-resource grants; cross-owner reference, agent engine usage, and stream/aggregate leak regressions) |
| Admin authentication / LDAP | `ldapConfig`, `ldapDirectory`, `authSourceStore`, `adminAuthSourceRoutes`, `authSourcesSection`, `userIdentityStore`, `directoryAuthenticator`, `adminDirectoryUserRoutes`, `usersSectionDirectory`, `directoryGroupStore`, `adminDirectoryGroupRoutes`, `directorySessionGuard`, `adminDirectorySessionRoutes` |
| Connectors — Redmine | `redmineConnector`, `redmineDiscovery`, `webhookHandlerRedmine` |
| Connectors — Gerrit | `gerritConnector`, `gerritDiscovery`, `gerritSshDiscovery`, `gerritSshClient`, `gerritSshKeyPair`, `gerritSshReviewProvider`, `gerritStreamEvents`, `gerritVcsConnector` |
| Connectors — GitLab | `gitlabHttpClient`, `gitlabIssueConnector`, `gitlabIssueDiscovery`, `gitlabMergeRequestConnector`, `gitlabMergeRequestDiscovery`, `gitlabMergeRequestReviewProvider`, `gitlabVcsConnector`, `gitlabAuth`, `webhookHandlerGitlabIssue`, `webhookHandlerGitlabMergeRequest` |
| Connectors — GitHub | `githubIssueConnector`, `githubPullRequestReviewConnector`, `githubReviewProvider`, `githubVcsConnector`, `githubPluginDescriptors`, `githubOAuth`, `githubAuth`, `githubConnectionValidator`, `branchNaming`, `webhookHandlerGithubPullRequest` |
| VCS (shared) | `vcsConnector`, `vcsFactory`, `gitRunner`, `nodeGitRunner`, `baseTicketConnector`, `changeIdentityRepair` |
| Agents / shared + Copilot | `providerOptions`, `toolAuthorization`, `toolAuthorizationValidation`, `agentStderrPipeline`, `copilotAdapter` (+ `.promptInjection`), `containerSpecBuilders` (cross-provider contract, per-engine image), `agentEngines`, `copilotWorker`, `mcpSubmission`, `copilotConnectionValidator`, `copilotOAuthService`, `copilotModelsService`, `providerAuthService`, `agentEventTypes` (+ `.normalization`), `workerCommitProtocol`, `workerPromptLoader`, `promptSkillIntegrity`, `workerCopilotProvider`, `workerClaudeProvider`, `workerNetworkGuard`, `workerToolAuthorization`, `workerSkills` |
| Agents / Claude | `claudeAdapter`, `claudeDescriptor`, `claudeOAuth`, `claudeWorker`, `claudeConnectionValidator` |
| Agents / Aider | `aiderAdapter`, `aiderDescriptor`, `aiderConnectionValidator`, `aiderModelsService`, `aiderWorker` |
| Agents / Goose | `gooseAdapter`, `gooseDescriptor`, `gooseConnectionValidator`, `gooseModelsService`, `gooseWorker` |
| Agents / Codex | `codexAdapter`, `codexDescriptor`, `codexConnectionValidator`, `codexModelsService`, `workerCodexProvider` |
| Agents / Gemini CLI | `geminiAdapter`, `geminiDescriptor`, `geminiConnectionValidator`, `geminiModelsService`, `workerGeminiProvider` |
| Agents / OpenCode | `opencodeAdapter`, `opencodeDescriptor`, `opencodeConnectionValidator`, `opencodeModelsService`, `opencodeWorker` |
| Agents / Cursor | `cursorAdapter`, `cursorDescriptor`, `cursorConnectionValidator`, `cursorModelsService`, `workerCursorProvider` |
| Review runtime | `reviewOrchestrator` (including per-project manual/automatic assignment, no-backfill policy, and target-branch selection), `reviewRepository` (review repository and branch selection helpers), `reviewRecovery`, `reviewRetriggerGuard`, `reviewStderrEvents`, `reviewPostingGate`, `reviewPromptBuilder`, `reviewOverview`, `reviewOutputContract` (covered through parser/orchestrator suites), `reviewResultParser`, `reviewLiveLogs`, `liveLogFormat`, `liveLogWindow`, `agentCyclePresentation`, `commentHash`, `commentSeverity`, `revisionPatchset` |
| Cost / token tracking | `cycleCost`, `stateStore.cost`, `adminCostRoutes`, `liveMetrics`, `workerClaudeProvider` |
| Plugins / runtime wiring | `pluginManager` (+ `.multiInstance`), `registry`, `runtimeBootstrap` (historical name; covers bootstrap wiring in `src/index.ts`), `runtimeStartup`, `openShellWorkspaceRunner`, `openShellSandboxReconciler`, `runtimePolicyResolver`, `agentWorkerProtocol`, `openshell`, `hostGitExecutor`, `runnerContract`, `integrationStreamEvents` |
| Webhooks | `webhookServer`, `webhookHandlerRegistry` (+ the per-provider handlers listed above) |
| Workspace / utils / misc | `workspaceManifestScanner`, `repositoryManifestAccess`, `workspaceScanService` (direct config-error coverage plus admin route integration tests), `sshKeyResolver`, `sshFilePath`, `skillSourceDiscovery`, `buildRepositoryMap`, `config`, `logger`, `encryption`, `errorClassifier`, `gitExec`, `redactUrl`, `startScript` (incl. agent engine selection helpers, image build metadata, Git-revision cache invalidation, release-image pulls, bake-definition image names, and the agent Dockerfile's worker-last layer order), `updateScript` (update-lib helpers plus end-to-end `update.sh` runs: success, rollback (including the previous published-image mode when `VE_IMAGE_TAG` was not in `.env`, immutable running-image snapshots, and rollback version verification), unpublished or unavailable rollback images, symlinked snapshot inputs, downgrade, admin requests and lock contention, effective OpenShell state preservation for systemd, dirty checkout, optional SSH-agent discovery failures, `docker stop` failures, Docker query failures before or after the stop, a rollback that cannot remove the new container, and incomplete database backups that must leave the live database intact), `version` (build info resolution, package/lockfile/manifest alignment, and release workflow permissions/default token), `ticketFooterFormatter` |

Experimental Copilot native review coverage spans `agentFormModal`, `adminPluginRoutes`, `adminAgentsRoutes`, `adminProjectsRoutes`, `runtimeBootstrap`, `reviewOrchestrator`, `containerSpecBuilders`, `copilotAdapter`, `copilotWorker`, `workerNetworkGuard`, and `mcpSubmission`. Unit tests prove descriptor-driven UI canonicalization, agent-owned override precedence, strategy env propagation, exact `task(code-review, sync)` permission/provenance, and exactly one accepted MCP submission. A real-token smoke test is intentionally opt-in and must run in the hardened image after Copilot SDK/CLI lockfile upgrades; it must verify one native delegation, one valid submission artifact, no workspace mutation, and no direct fallback.

> **There are integration tests today.** Files ending in `.integration.test.ts` wire several modules together with mocked external I/O.

## Conventions

- `projectPushService` uses real SQLite persistence for the Gerrit/GitHub/GitLab matrix (one/two commits, original/rewritten chains). Hosted IDs and URLs must equal the native push result; Gerrit remains per-commit. `hostedReviewPolling` then follows a native GitHub/GitLab push through the real path — `PollingLoop.pollInReviewTasks()`, the `Orchestrator`, `ReviewProgressService`, and the real VCS/review connectors over a fake provider API — proving that a task tracked only by its per-repository row is polled, that GitLab states are normalized (open feedback starts a retry, a closed MR abandons), and that GitHub review feedback is read through the repository-bound review connector. `changeIdentityRepair` covers read-only defaults, per-repository branch proof (a shared mixed-provider push ref is blocked before any lookup, including with the real GitHub connector), source-branch lookups across target branches (including the real GitHub connector after a target-branch change), ambiguity, unproven secondary-row URLs, mixed-provider preservation, idempotence, multi-repository atomic application, stale snapshots, and rollback. Its CLI tests use only temporary databases and no live providers. The operator command `npm run repair:change-identities` (compiled form in the orchestrator image: `node dist/src/vcs/repairChangeIdentities.js`) defaults to a dry run; see [the rollout contract](modules/vcs.md#historical-hosted-change-repair) before using `--apply`.

- `orchestrator.webhookEntryPoints` drives repository-qualified hosted webhook events through a real SQLite store: another repository's event with the same native PR/MR number must leave the tracked task, its change rows, and its transitions unchanged, including after its project is rebound to that other repository. A review task matching the PR exactly must not hide the coding task (both are dispatched, even if one fails), and real GitLab MR payloads reach tasks bound by numeric project id or path but never another project's MR with the same IID. GitHub/GitLab/Gerrit merge and close events update all projects watching the same exact change even with a newer terminal task; one failed watcher does not block other watchers or the coding task, while ambiguous native-number coding matches remain untouched. Store tests verify plural review lookup excludes other integrations, repositories, numbers, coding tasks, and soft-deleted rows.

- GitHub issue tests verify shared error inheritance and redacted, bounded
  diagnostics. Closure regressions wire the real connector through
  `markChangeMerged()` with mocked HTTP `Response` objects and validated,
  stateful transitions: POST/PATCH 404 completes without retry, while non-404,
  transport, and lookalike errors retain retry/failure behavior.

- Dashboard shell tests mock the Vite manifest to verify the hashed brand-logo favicon URL and graceful omission when the logo is absent.

- Worker result transport tests (`workerResult`) cover delayed writes, large success/failure envelopes through actual Node process pipes, credential-filtered error events, write failure, and the 15-minute review budget.

- Protocol/runner/orchestrator tests cover masked and bounded diagnostic persistence with no review effects. `admin-ui/workerDiagnostics` covers escaped output, copy/download, and legacy cycles; `adminServerRbac` verifies cross-project diagnostic isolation through the existing cycles endpoint.

- Prompt/access regressions cover duplicate labels with opaque ids, private copies across users, immutable built-ins through the admin API, viewer read-only ceilings with ownership/explicit grants, preserved delegated reads, role-default rebinding, concurrent role updates and their returned snapshots, and operator settings restrictions. Configuration UI tests cover copy-route round-trips, prefilled private copies, copy navigation/unload guards and save cleanup, homonymous prompt list/selector labels, a non-fallback copy icon, create permission gating, and direct built-in edit routes.
- Prompt/skill integrity tests also assert that built-in prompt IDs, `prompts/*.md`, and seeded prompt-store entries stay in lockstep, while markdown links and concrete path references inside `prompts/` and `.github/skills/` remain valid.

- OpenShell denial tests cover both OCSF shorthand and key-value log formats; runner tests inject `getSandboxLogs` and assert task/project-attributed persistence on success and setup failure without requiring a live gateway. Overlapping snapshots must persist each raw event line once, preserve a later same-payload line with a distinct timestamp, and retry sink failures.

- All external I/O is mocked: `fetch`, `node:fs`, the OpenShell CLI (`child_process`), `child_process` SSH helpers, the GitHub Copilot SDK, Git network calls. Never hit real services.
- **LDAP exception:** directory suites run against a private, loopback-only OpenLDAP instance that the test starts itself. `tests/unit/helpers/ldapDirectoryServer.ts` creates a temporary directory with a throwaway CA and server certificate (`openssl`), a `slapd.conf` with the `memberof` overlay, and a base seed loaded by `slapadd`; it runs `slapd` on free LDAP/LDAPS ports, exposes `config()` / `addUser()` / `addGroup()` / `replaceAttribute()` / `deleteEntry()`, and stops and removes the instance afterwards. It uses the system `slapd` under `/`, or an extracted package when `VE_SLAPD_ROOT` is set (`apt-get download slapd && dpkg -x slapd_*.deb <dir>`; no root needed, and it avoids the system AppArmor profile). Suites use `describe.skipIf(!ldapAvailable)`; CI extracts `slapd` this way and sets `VE_REQUIRE_LDAP_TESTS=1`, which turns a missing `slapd` into a failure instead of a skip. `tests/unit/helpers/adminHttp.ts` starts a production-style admin server (`startAdminHttpServer`) with `requestJson` / `setupAdmin` / `login` helpers; jsdom UI suites forward relative SPA requests to it so the page is exercised against real routes and SQLite.
- OpenShell runner tests assert that agent credentials are attached at sandbox creation and omitted from exec-time environment arguments; only non-secret values such as prompt-file paths may be forwarded to `sandbox exec`.
- OpenShell command-runner tests use a simulated detached child process to assert that output retained across stdout/stderr stops at 32 MiB, live callbacks continue, and overflow escalates process-group termination from `SIGTERM` to `SIGKILL`. They also assert the runner defaults `RUST_LOG=error` unless the operator set `RUST_LOG`; protocol tests cover decoding the review envelope after OpenShell log lines on stdout. Client tests also cover bounded `provider delete` retries while a just-deleted sandbox is still attached.
- Live-log window tests keep React state updates pure and verify the 500-entry cap, matching dedup-key eviction, duplicate rejection inside the active window, and acceptance after eviction, plus the omitted-entry count, the replay restart/resume rule, and connection announcements staying out of the window. `logStreamReplay` proves the server replay reads only the newest 500 of 10,000 events, keeps history order across overlapping buffers, counts an event both persisted and buffered once at the 500-entry boundary without reading other payloads, bounds duplicate scanning, resumes only after a `Last-Event-ID` naming one record still in the live buffer, replays afresh once the cursor's cycle completed with plain diagnostics or when identical buffered records share the cursor, and bounds payload reads when a buffered event repeats throughout history; `adminServer` covers the same contract over SSE, `adminUiSse` the client cursor, and `admin-ui/taskDetailLiveLogs` that no log stream opens before the Logs tab, that it survives tab switches, and that it closes on task change.
- Runtime-startup tests cover named-profile precedence over direct OpenShell endpoints, ordered review/code-gen recovery, best-effort initial reconciliation, scheduler startup, and idempotent shutdown without importing or mocking all of `src/index.ts`.
- Startup/deployment tests source `scripts/start-lib.sh` and `deploy/k8s/deploy-lib.sh`. They also exercise `scripts/install.sh` with local Git fixtures and a simulated Docker daemon, covering the fixed `./virtual-engineer` clone target, reuse of an existing checkout (including the current directory), and refusal to reuse an unrelated `./virtual-engineer` directory. Gateway readiness is covered by `wait_for_container_log` (simulated `docker logs`) plus contract assertions that Docker-mode startup waits for the gateway's `Server listening` line and reports registration and connection failures separately. They verify Docker-default/experimental-Kubernetes driver selection, official OpenShell Docker gateway TOML (including persistent gateway-JWT paths and container-reachable listeners), private bridge callback publication, exclusion of runtime `data/` and local artifacts from Docker build contexts, the agent image's required `sandbox` account, deterministic runtime hashing, strict private GHCR digest references, OpenShell 0.0.83/chart/image pins, fail-closed OIDC values, pull secrets in both namespaces, named-profile registration, and a sandbox namespace PSA level compatible with OpenShell's required capabilities while preserving restricted audit/warn reporting, without invoking Docker or k3s. `updateScript` runs the real `scripts/update.sh` against a cloned Git fixture with a release tag, using fake `docker`, `curl` and `start.sh` executables on `PATH` that record calls and simulate the running image version and health.
- OpenShell client tests cover explicit profile/endpoint flags, lazy client-credentials renewal, upload cancellation, and transient-create cleanup: an authentication failure triggers one shared login and one safe control-plane command replay, direct endpoints never attempt profile login, `sandbox exec` stderr never triggers replay, and cancellation cannot start another create attempt or a post-login replay after ambiguous-resource cleanup.
- Review orchestrator race tests must model patchset changes during agent execution and assert that the stale pass has no provider or posting-ledger side effects; a newer patchset requires a fresh checkout, diff, and agent run before posting. The execution deadline covers provider reads, abortable host-Git preparation, agent termination, freshness, posting/replies, and final status, but pauses while queued for capacity and restarts with a full window once a slot is acquired; lifecycle cancellation remains active while queued. Clone cleanup waits for termination, while a post timeout preserves ambiguous `REVIEW_COMMENTING`.
- Agent-cycle lifecycle tests assert that code-generation and review orchestration persist `running` before the agent promise settles, then finalize the same task/cycle row; exception and cancellation paths must never leave a stale running result. State-store tests also cover atomic cycle allocation/upsert, legacy duplicate consolidation, and uniqueness under concurrent finalization.
- Task-detail request tests use the pure `taskDetailRequests` helper to prove that out-of-order polls and responses for a previously selected task cannot overwrite current cycle state, that slow same-task polls cannot overlap indefinitely, that a terminal task reload invalidates an older running snapshot, and that a delayed delete response cannot clear a newer selection. SSE tests likewise reject a chunk resolved after cleanup.
- Review recovery tests keep code-gen dispatch separate and cover restart behavior for `REVIEW_PENDING`, `REVIEW_RUNNING`, `REVIEW_COMMENTING`, and `REVIEW_WATCHING`, including existing-cycle reuse, concurrent claim loss, closed-change finalization, and parallel startup recovery; cancellation tests assert that timeout reaches the OpenShell command before workspace cleanup and provider effects.
- OpenShell cleanup tests assert that a failed sandbox delete retains attempt ownership for retry while host Git cleanup remains independent. Reconciler tests cover active, recent, foreign, orphaned, failed-delete, idempotent scheduling, and non-overlapping runs.
- Concurrency tracker tests retain every acquired lease and release that same lease. Shutdown-drain regressions cover queued acquisitions rejected with `ConcurrencyDrainError` (including drain beginning mid-acquisition), queued coding tasks left resumable, feedback retries recovering persisted feedback and resolving the original threads only on success (`orchestrator.projectMode`), queued reviews requeued to `REVIEW_PENDING`, work registered during intake shutdown (`runtimeBootstrap`), `TaskLifecycleCoordinator.waitForIdle()` timeout/abort, and the `start.sh` stop timeout and gateway restart ordering (`startScript`). Lifecycle coordinator regressions cover pre-start cancellation, review posting cancellation, creation leases, and project tombstoning before deletion waits. Broader coverage includes overlapping acquisitions across an agent integration change, idempotent double release, abort-during-drain queue ordering, lifecycle-coordinated queue handoff and tracker-only queue timeout/cancellation, serialized poll/webhook/admin lifecycle operations, active-task execution-identity reconfiguration rejection (while idempotent full-form saves remain allowed), atomic parent/child project rollback, and setup failures before a code-generation cycle row exists.
- Project reconfiguration tests verify the 409 task summary, confirmation by the exact active task IDs, transaction-time detection of tasks added after the prompt, and UI re-confirmation with the refreshed list. They also assert that save itself leaves task states unchanged and that later source/repository incompatibilities persist a manual-retry failure rather than being auto-relaunched.
- Task-log and global SSE tests disconnect before or during initial store reads and assert that listeners/timers are never installed or are removed before history resumes; client-side SSE tests reject chunks resolved after cleanup. Task-detail action tests also reject errors from a previously selected task.
- Workspace scan route tests model recursive provider reads explicitly: only matched enabled gitlinks are followed, while contrib package and CMake declarations are parsed as data and never executed.
- Workspace scan regressions cover revision-sensitive traversal identities, local/unsupported URI filtering, the eight-request GitHub/GitLab content-read bound, and clone-URL-scoped admin errors.
- kas coverage asserts that unrelated YAML never consumes the manifest budget (300 Helm-style values files plus over-quota kas candidates must still return a successful, truncated selection), that non-kas YAML is skipped without diagnostics, and that `origin` classification distinguishes internal, pushable, and patch-only members.
- BitBake coverage asserts that recipes are read only when the listing also exposes a kas candidate, that they consume their own budget rather than the manifest one, that they are ignored unless a kas config declared an internal layer, and that `${…}` URLs held in same-file variables or `*SRC_URI` aliases still resolve while genuinely unresolvable ones are skipped.
- React component behavior tests use Testing Library under a per-file jsdom environment. Keep the global Vitest environment as Node so server suites retain their current runtime; pure UI serializers and server-rendered surfaces stay Node tests where possible.
- Analytics export coverage lives in `adminOverviewRoutes` (CSV periods, task-update bins, cost/model/token semantics, quoting/formula protection, real-session admin-only boundaries even with policy grants) and `admin-ui/exportsSection` (role-gated full-page exports, independent export periods, download cleanup, cancellation/stale responses, retry, and return navigation). `configRouting`, `configNavigation`, and `configPermissions` cover the centralized Exports pages, legacy audit-export alias, grouped navigation, preserved audit grants, and direct analytics-page denial; `overviewCostOutcome` guards the absence of export controls from General View. Existing audit export suites guard the shared CSV/download behavior.
- Custom analytics filters are covered by `stateStore.cost` (cost/model SQL bounds and multi-project scope), `stateStore` (inclusive-start/exclusive-end review votes), `adminOverviewRoutes` (validation, filter forwarding and task/CSV boundaries), and `admin-ui/exportsSection` (full-width layout, Back before the title, custom dates, searchable multi-project selection, and client validation).
- `npm run typecheck:ui` runs both `tsconfig.admin-ui.json` (SPA source) and `tsconfig.admin-ui-tests.json` (jsdom/server-rendered Configuration specs under `tests/unit/admin-ui/`). Those tests are excluded from the Node-only root `tsconfig.json` pass; the same directory is also used by ESLint and `Dockerfile.orchestrator`, so adding another Configuration UI test requires no tooling inventory update.
- The orchestrator Docker builder copies both `tests/unit/admin-ui/` and `tests/unit/helpers/` before `typecheck:ui`: LDAP-backed UI tests import the shared database, HTTP-server, and directory fixtures. These are build-only inputs, not runtime image contents. The startup script's orchestrator image hash includes both test directories and `tsconfig.admin-ui-tests.json`; `startScript` regressions guard the copy order and cache inputs.
- MCP submission tests cover the persisted artifact, SDK start/complete correlation, failed-payload error propagation, correction of rejected attempts, and exactly one accepted submission; review permission tests cover the configured and declared VE server identities, raw/CLI-qualified tool names, safe permission telemetry, and rejection of cross-alias or unrelated tools.
- Mock with `vi.mock("…/foo.js", () => …)` for module-level stubs, or `vi.spyOn(obj, "method")` for instance-level.
- Gerrit SSH tests mock `child_process.execFile` callbacks with `{ stdout, stderr }` objects because the connectors promisify that API.
- Gerrit security regressions in `gerritConnector`, `gerritSshClient`, `gerritSshDiscovery`, `gerritStreamEvents`, `gerritSshReviewProvider`, and `gerritVcsConnector` cover unsafe identity rejection before process execution, `-l`/`--` boundaries, generated-key and agent modes, literal shell quoting, and raw/bracketed IPv6. Stream tests mock the default backfill process as well as the injected listener.
- `adminServerRbac` exercises Gerrit preflight through SQLite-backed sessions and seeded policies: missing/invalid sessions return 401, unauthorized users return 403, default Operators' malformed unsaved identities never reach a connection tester, and legitimate IPv6 identities work without storing an integration or provider secret.
- Use `vi.useFakeTimers()` + `vi.runAllTimersAsync()` for the polling loop. **Always** call `loop.stop()` before `runAllTimersAsync` (Vitest aborts after 10 000 timer iterations otherwise).
- Reset shared state in `beforeEach` (`vi.clearAllMocks()`, `resetConfig()` from `src/config.ts`, fresh in-memory SQLite).
- Helper builders / fixtures live in `tests/unit/helpers/` — prefer extending them over inlining.
- VCS connector tests inject `RecordingGitRunner` from `tests/unit/helpers/recordingGitRunner.ts` to record argument arrays/options and control async outputs or failures without spawning Git.
- Connector identity tests mock GitHub's authenticated `/user` and Gerrit's SSH account lookup, covering independent overrides, provider defaults, and safe fallback on lookup failure. `vcsIdentityDescriptors` checks that optional GitHub/GitLab form fields reach the connectors without injecting placeholder overrides.
- Returned-workspace regressions in `hostGitExecutor` use temporary filesystem fixtures and runner spies to prove root/nested shared-layout markers and malformed or oversized metadata are rejected without invoking Git or partially rebuilding earlier repositories; leftover linked-worktree registrations (root/nested, directory or file) are stripped without invoking Git, while a symlink inside one is still rejected first; a valid `HEAD` at the 4 KiB bound stays accepted, and real repositories on branches containing non-ASCII whitespace (U+00A0, U+2028, U+3000, U+FEFF) still restore while ASCII space/tab/DEL refs are rejected. Permission regressions (unreadable `HEAD`, non-searchable `objects`/`refs`) run an inert `rev-parse` probe proving Git would otherwise resolve to an agent-created parent repository; they skip as root, which bypasses permission checks. Read-only real Git probes verify effective fetch/push origins for every recorded repository, including multi-root workspaces, and override of repository `ext` permissions. Local empty-commit fixtures check detached/shallow history preservation and restoration after an agent leaves a locked linked worktree. `openShellWorkspaceRunner` verifies rejection after download, and `orchestrator.projectMode` verifies failed restoration cannot reach push. These regressions perform no helper, push, or network probes.
- Admin route tests with a reduced `stateStore` that intentionally omit user/session or PBAC rule-resolution methods must set `allowUnauthenticatedAdmin: true`; production-style auth tests use the full store and leave the fail-closed default unchanged. The escape hatch is rejected when `nodeEnv` is `production`.
- Remote skill source tests (`skillSourceDiscovery`) must mock `child_process`. They cover pinned `npx skills` list commands, bounded timeouts, SSH URL resolution with per-source user/port/known-hosts, agent- vs key-backed SSH env, approved-secrets-root enforcement, and that arbitrary orchestrator env vars (including `SSH_AUTH_SOCK` when unneeded) are never forwarded.
- Provider worker tests verify native repository behavior: Copilot enables config discovery without explicit skill directories, Claude enables user/project settings and all native skills without a VE plugin, and Aider receives no VE-injected repository manifests.
- Container-spec contract tests run the shared builders and all eight agent adapters (Copilot, Claude, Aider, Goose, Codex, Gemini CLI, OpenCode, Cursor) against the same code-generation/review expectations, including default review image selection. Command, prompt, Git identity, and skill environment behavior must remain provider-aligned; auth and model fields remain provider-specific. Sandbox isolation is asserted through OpenShell runtime policies, not per-container flags.
- Aider worker lifecycle tests cover code-generation/review arguments, environment allowlisting, output/error parsing, spawn failure, and timeout rejection with subprocess and temporary-directory cleanup.
- Copilot and Claude worker lifecycle tests mock their exact worker-resolved SDK entry points. They cover code-generation/review prompt setup, event/usage/result mapping, native discovery configuration, error/timeout teardown, subprocess environment allowlisting, and no-secret event output.
- `nodeGitRunner` tests use the Node executable as a deterministic child process to cover success, non-zero exit, timeout, cancellation, output caps, and credential redaction without invoking Git or a shell.
- Create file-backed SQLite test databases with `tempDatabasePath()` from `tests/unit/helpers/tempDatabase.ts`; it removes the database, WAL/SHM sidecars, and optional dedicated directory after each test.
- Migration tests exercise the shared runtime runner directly for fresh databases, ledger validation/idempotence, recognized legacy adoption (including appended columns, SQLite integer-PK/index artifacts, and known retired fields), schema/index/trigger drift, AUTOINCREMENT continuity, predecessor-binding preservation, unknown-database rejection, and transactional rollback. Keep those cases aligned with the version-controlled `drizzle/` history.
- Vitest is silent in `NODE_ENV=test` thanks to `src/logger.ts`; raise `LOG_LEVEL` if you need diagnostic output during a single test.
- Strict TypeScript applies to tests too (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, no `any`).

## Vitest skeleton

```ts
import { describe, it, expect, beforeEach, vi } from "vitest";
import { Orchestrator } from "../../src/orchestrator/orchestrator.js";

vi.mock("../../src/connectors/redmineConnector.js", () => ({
  RedmineConnector: vi.fn(() => ({
    getAssignedTickets: vi.fn().mockResolvedValue([]),
  })),
}));

describe("Orchestrator.startTask", () => {
  beforeEach(() => vi.clearAllMocks());

  it("creates a DETECTED task and transitions to CONTEXT_BUILDING", async () => {
    // arrange / act / assert
  });
});
```

## Coverage gates

`npm run test:coverage` uses the V8 provider and is the test command enforced by CI. Global floors are 79% statements, 68% branches, 84% functions, and 82% lines. Security-critical per-file floors (statements / branches / functions / lines) are:

- `src/admin/adminImageProxy.ts`: 90 / 75 / 100 / 91
- `src/admin/adminServer.ts`: 84 / 85 / 96 / 84
- `src/webhooks/webhookServer.ts`: 81 / 71 / 96 / 83
- `src/utils/gitlabAuth.ts`: 63 / 63 / 61 / 66

Shared infrastructure and extracted workflow modules also have focused non-regression floors:

- `src/agents/containerSpecBuilders.ts`: 100 / 96 / 100 / 100
- `src/vcs/gitRunner.ts`: 100 / 50 / 100 / 100
- `src/vcs/nodeGitRunner.ts`: 92 / 78 / 100 / 95
- `src/orchestrator/reviewProgressService.ts`: 88 / 73 / 93 / 89

These are truthful non-regression ratchets based on measured coverage. Raise them as coverage improves; do not lower them merely to land a change. Threshold failure must fail CI.

## Pre-commit gate (mandatory)

```sh
npm test            # unit + integration
npm run typecheck   # zero TS errors
npm run lint        # zero ESLint errors
```

## Related docs

- [INDEX.md](INDEX.md) — navigable context index
- [configuration.md](configuration.md) — env-var stubbing and `resetConfig`
- [modules/orchestrator.md](modules/orchestrator.md) — orchestrator test families
- [modules/agents.md](modules/agents.md) — agent test families
- [copilot-instructions.md](../copilot-instructions.md) — always-loaded Quality Gates
