# Virtual Engineer — Architecture

Virtual Engineer is a host-side Node.js orchestrator with two runtime flows:

- **Ticket-driven code generation**: poll enabled coding projects for assigned work, run an agent cycle in an ephemeral **OpenShell sandbox**, then push the resulting review objects through the host VCS layer.
- **VE-as-reviewer**: accept review events (webhook, Gerrit stream-event, or review-assignment poll), create `code-review` tasks, and run the agent in the same sandbox with `REVIEW_MODE=1` against the patchset diff.

The orchestrator always runs **on the host**. Sandboxes are **ephemeral** and are destroyed after each cycle, together with the host scratch workspace. The pluggable agent engines are **Copilot**, **Claude**, **Aider**, **Goose**, **Codex**, **Gemini CLI**, **OpenCode**, and **Cursor**.

## High-level flows

### Code generation

```text
ticket source integration
   → PollingLoop.pollProjectTickets()
   → Orchestrator.startTaskForProject()
   → OpenShellWorkspaceRunner: host clone (HostGitExecutor) → sandbox create
     → upload → post-clone hook (in sandbox) → exec → download
    → CopilotAdapter / ClaudeAdapter / AiderAdapter / GooseAdapter / CodexAdapter
       / GeminiAdapter / OpenCodeAdapter / CursorAdapter
   → agent-worker (node /app/agent-worker/dist/index.js) in the sandbox
   → AgentResult (+ optional commit chain)
   → host-side VCS push
   → Gerrit / GitLab / GitHub review
   → webhook feedback back into Orchestrator
```

Gerrit `change-merged` events carry the project identity to the orchestrator, which marks the matching active change row and closes a code-generation task only after all active rows are merged.

### Code review

```text
review-system webhook / Gerrit stream-event / review-assignment poll
   → /webhooks/:integrationId/:event (or stream listener / PollingLoop.pollReviewProjects())
   → buildReviewTrigger()
   → ReviewOrchestrator.startReviewTask() [per-project branch selection + manual/automatic policy]
   → workspaceRunner.runReviewInDocker() (OpenShell sandbox, REVIEW_MODE=1)
   → Review provider posts comments / vote
   → REVIEW_WATCHING / REVIEW_DONE / REVIEW_FAILED
```

Review routing is integration-scoped end to end: `buildReviewTrigger()` resolves
the exact active review integration from the webhook `integrationId`, falling
back only to active `review` integrations whose descriptor declares
`createReviewer()`, and review tasks persist `ticketSourceLabel = <type>:<integrationId>`
with integration-scoped `ticketId`s so multiple active review-provider rows
cannot collide on the same change number.

Startup recovery and admin resume/retry rebuild a review runtime only for the
task's persisted integration after validating its current project integration
and any repository-qualified change id. A concrete binding mismatch transitions
the active task to `REVIEW_FAILED`; a compatible binding with an unavailable
runtime leaves the task unchanged. Review tasks never fall through to the
code-generation continuation path.

Code-generation cycles and review passes share an in-process agent-slot queue.
Review tasks claim a slot before fetching provider details and diffs, so a
pending review cannot fill the shared review-diff tmpfs while another agent is
working. Code tasks claim the same integration-scoped slot before building
context or creating a workspace. The wait queue is ordered by task creation
time, so recovery and concurrent triggers grant the next freed slot to the
oldest waiting task even when a newer task reaches the queue first; queued
waits are cancellable and disappear on shutdown/restart. The admin task list
and detail display this live wait separately from persisted task states.

## Layers

### Polling — `src/orchestrator/pollingLoop.ts`

Ticket polling is **project-aware**. The loop iterates enabled coding projects, resolves each project's ticket source via the `issue_tracking` binding in `project_integration_bindings`, fetches assigned tickets through the linked integration, and calls `Orchestrator.startTaskForProject()`. Each tick also runs review-side polling: `pollReviewProjects()` discovers open PR/MR review assignments for enabled review projects (skipped for stream-events integrations such as Gerrit), `pollInReviewTasks()` re-checks `IN_REVIEW` code-gen tasks — tracked by a task-level id or by an active per-repository change — for status changes and new feedback, and `pollReviewWatchingTasks()` re-checks `REVIEW_WATCHING` review tasks for merged/abandoned outcomes. The watcher resolves project-bound review connectors from repository-qualified change ids and never chooses an arbitrary repository when a binding is ambiguous. See [modules/orchestrator.md](modules/orchestrator.md).

### Code-gen orchestrator — `src/orchestrator/orchestrator.ts`

Owns the ticket-driven lifecycle. Key public entry points:

- `startTaskForProject(...)`
- `resumeActiveTasks()` for non-terminal code-gen tasks
- `handleReviewEvent(changeId)`
- webhook-facing helpers `triggerFeedbackForChange()`, `markChangeMerged()`, `markChangeAbandoned()`

It builds `TaskContext`, launches agent cycles, persists agent output, manages retry semantics, and delegates push operations to `src/vcs/`.

`src/orchestrator/reviewProgressService.ts` owns code-generation review polling after a push: single/multi-repository convergence, feedback aggregation, CI-failure policy, retry dispatch, and comment resolution. `Orchestrator` supplies narrow lifecycle and connector callbacks and retains the state-machine side effects.

### Review runtime — `src/review/`

- `reviewOrchestrator.ts` drives `REVIEW_PENDING → ... → REVIEW_DONE/REVIEW_FAILED`; the agent runs in the OpenShell sandbox via `workspaceRunner.runReviewInDocker()` (name retained for compatibility; `REVIEW_MODE=1`, prompt read from `USER_PROMPT_FILE`). The repository is uploaded but never downloaded back, so review edits are discarded.
- `reviewPromptBuilder.ts` assembles task context and editable instructions; `reviewOutputContract.ts` owns the immutable Gerrit/GitHub/GitLab JSON contracts; `reviewResultParser.ts` parses and normalizes them
- Review system/instructions prompts are resolved per task from the project override or its assigned agent. Both references are mandatory and must resolve; review integrations provide no prompt fallback.

`src/index.ts` wires the sandbox review path through `buildReviewBundle()` / `buildReviewTrigger()`, resolving the active review integration's `createReviewer()` descriptor hook.

### State — `src/state/`

- `src/domain/identifiers.ts` — branded task, ticket, change, agent, and project identifiers with maker functions
- `src/domain/tasks.ts` — task state constants/types plus persisted task, per-repository change, and transition contracts
- `stateMachine.ts` — pure transition map
- `stateStore.ts` — typed SQLite store facade and domain-store composition
- `schema.ts` — `tasks`, `state_transitions`, `agent_cycles`, `processed_comments`, `posted_review_comments`, `review_thread_replies`, `integrations`, `oauth_apps`, `gitlab_oauth_apps`, `prompts`, `change_per_repository`, `agents`, `projects`, `project_integration_bindings`, `project_push_targets`, `app_concurrency`
- `databaseMigrations.ts` — canonical tracked migration runner plus frozen pre-ledger adoption bridge
- `migrate.ts` — explicit migration CLI entry; startup delegates to the same runner

The former `project_ticket_source` / `project_review_integration` / `project_review_repos` tables were **dropped** and replaced by `project_integration_bindings` (one row per `(project_id, capability)` with `capability ∈ issue_tracking | code_review | source_control | agent_execution`; `config_json` shapes: issue_tracking = `{ ticketProjectKey }`, code_review = `{ repos, assignmentMode, branches?, systemContext? }`). `assignmentMode` is `manual` or `automatic`, with legacy/missing values normalized to `manual`; automatic mode assigns VE remotely on revision events and does not backfill open changes. An absent or empty `branches` list reviews every target branch; otherwise only the listed exact branch names are reviewed. `systemContext` (`{ enabled, include, exclude }`) makes reviews clone the other repositories of the reviewed repository's system read-only (see `src/review/systemContext/`). Push targets stay in the dedicated `project_push_targets` table.

See [state-machine.md](state-machine.md) and [database.md](database.md).

`src/interfaces.ts` remains the compatibility facade for domain exports while new state/orchestrator code can depend directly on the narrower domain modules.

### Agents — `src/agents/`

- `containerSpecBuilders.ts` owns the shared sandbox spec (`buildCodegenContainerSpec` / `buildReviewContainerSpec`); adapters supply only provider-specific env deltas and their egress spec
- `copilotAdapter.ts` builds the sandbox spec for the Copilot engine
- `claudeAdapter.ts` builds the container spec for the Claude Code engine (`AGENT_PROVIDER=claude`)
- `aiderAdapter.ts` builds the container spec for the Aider engine (`AGENT_PROVIDER=aider`, wraps any litellm backend)
- `gooseAdapter.ts` builds the container spec for the Goose engine (`AGENT_PROVIDER=goose`, MCP submission transport like Copilot/Claude)
- `codexAdapter.ts`, `geminiAdapter.ts`, `opencodeAdapter.ts`, and `cursorAdapter.ts` build specs for the remaining CLI engines; all eight engines support coding and review flows
- `copilotOAuthService.ts` / `copilotModelsService.ts` / `copilotConnectionValidator.ts` handle GitHub OAuth Device Flow, model discovery, and `POST /api/admin/integrations/test`
- `claudeConnectionValidator.ts` / `claudeModelsService.ts`, `aiderConnectionValidator.ts` / `aiderModelsService.ts`, `gooseConnectionValidator.ts` / `gooseModelsService.ts`, `codexConnectionValidator.ts` / `codexModelsService.ts`, `geminiConnectionValidator.ts` / `geminiModelsService.ts`, `opencodeConnectionValidator.ts` / `opencodeModelsService.ts`, and `cursorConnectionValidator.ts` / `cursorModelsService.ts` provide engine-specific validation and model discovery; `providerAuthService.ts` is the shared auth surface
- Agent adapters are production providers; deterministic behavior in unit tests
   comes from local fakes and Vitest mocks rather than an application provider.
- `cycleCost.ts` derives per-cycle cost from `assistant.usage` events
- `agentEventTypes.ts` normalizes persisted `AgentLogEvent` frames; `agentEventBus.ts` is the shared event bus for live agent log streaming

See [modules/agents.md](modules/agents.md).

### Connectors — `src/connectors/`

Provider-facing clients selected through the plugin system.

- Ticketing: `redmineConnector.ts`, `gitlabIssueConnector.ts`, `githubIssueConnector.ts`
- Shared infrastructure: `baseTicketConnector.ts`, `gerritSshClient.ts`, `gitlabHttpClient.ts`
- Review / review-discovery: `gerritConnector.ts`, `integrationStreamEvents.ts`, `gerritStreamEvents.ts`, `gerritSshReviewProvider.ts`, `gitlabMergeRequestConnector.ts`, `githubPullRequestReviewConnector.ts`, `githubReviewProvider.ts`

See [modules/connectors.md](modules/connectors.md).

### VCS — `src/vcs/`

Host-side push layer.

- `gerritVcsConnector.ts` pushes to Gerrit
- `gitlabVcsConnector.ts` pushes branches / MRs to GitLab
- `nodeGitRunner.ts` executes every connector git command via `execFile` (no shell), hardened with `trustedGitArgs` / `trustedGitEnv` from `src/utils/gitExec.ts`
- `vcsFactory.ts` resolves the connector from the active integration/runtime selection

The agent may create local commits, but the host still owns the final push orchestration and review-system credentials. Push runs directly on the host workspace directory — there is no credential-bearing helper container.

### Plugin system — `src/plugins/`

Static descriptor registry plus DB-backed `PluginManager`. `src/index.ts` registers the built-in descriptors, supplies shared `AgentAdapterContext`, loads enabled integrations, and hot-refreshes runtime dependencies after admin mutations. Stream-capable integrations are additionally intersected with persisted runtime demand: an enabled review project starts its stream immediately, while a coding project starts one only after a non-terminal task has an external change to watch. Active tasks retain that demand after project disable, and the final consumer leaving stops the listener. Project changes request a bounded assignment backfill after reconciliation so a newly configured review project can discover changes that predate its listener without restarting SSH. Reconciliations are coalesced across project, integration, and task-state changes; shutdown drains stream work only up to a fixed timeout. `runtimeBuilder.ts` collects and configures every active agent adapter against the shared prompt store and workspace runner; the first adapter remains the runner's default while project routing resolves the adapter by integration id. Concrete connector, reviewer, adapter, and connection-test factories live on provider descriptors; explicit `PluginManager` override hooks remain available for tests and embedders. Startup credential migration encrypts raw and legacy `plain:` password fields with AES-256-GCM; it fails closed when stored credentials exist but `ADMIN_AUTH_SECRET` is absent. Historical unprefixed AES-GCM detection applies only to `sessionToken` and `sshPrivateKeyEnc`, avoiding collisions with valid base64 provider credentials.

See [modules/plugins.md](modules/plugins.md).

### Admin server — `src/admin/`

Serves the dashboard and auth-protected admin API for integrations, prompts, agents, projects, concurrency, task control, and webhook-secret management. Public webhook routes remain for Redmine / GitLab when webhook dependencies are provided; stream-capable review integrations surface live stream state in the dashboard, with Gerrit currently consuming host-side SSH `stream-events` listeners.

See [modules/admin.md](modules/admin.md).

### Workspace — `src/workspace/`

- Coding tasks take Git author and committer identity from each repository's
  push-target integration. The orchestrator resolves identities before
  starting the worker; runtime bootstrap only supplies a neutral fallback.
- `openShellWorkspaceRunner.ts` is the **sole** `WorkspaceRunner`. Per cycle it creates a uniquely named sandbox (`ve-<taskId>-<rand>`), applies the resolved runtime policy, opens the adapter's declared egress, uploads the host workspace (including `.git`, `noGitIgnore: true`) to `/sandbox`, runs the optional post-clone script **inside** the sandbox, execs the agent, downloads the repo back for the coding flow, then destroys sandbox, temporary credential provider, and host directory. Review runs upload only — nothing is downloaded back.
- `hostGitExecutor.ts` owns all host-side git plumbing (create workspace, clone, fetch/checkout, cherry-pick, `execGit`, trusted-metadata rebuild, destroy). Every invocation goes through `trustedGitArgs` / `trustedGitEnv`.
- After download, `restoreTrustedRemotes()` validates every recorded root/sub-repository using filesystem operations before rebuilding any `.git` metadata or allowing host Git. Only standalone `.git` directories with a valid, bounded (at most 4 KiB) `HEAD` and local `objects`/`refs` directories that Git would itself recognize (`HEAD` readable, `objects`/`refs` searchable) are accepted, so discovery cannot fall back to a parent repository; shared-repository markers (any `commondir` or `gitdir` entry), gitfiles, symlinks, and missing/bare layouts fail the coding run. It then strips leftover linked-worktree registrations (`.git/worktrees`, e.g. from agent worktree isolation) and rebuilds metadata from each host-recorded, credential-free remote. `listTrustedRepoPaths()` reports the sub-paths VE itself cloned, and `Orchestrator.pushProjectChanges()` refuses to run git in any other directory.
- `skillSources.ts` parses `projects.skill_sources_json`, builds `npx skills` arguments, and exports the shared SSH/env-building helpers used by both admin-side discovery and the host-side installer (`skillSourceInstaller.ts`) — see "External skill sources" below.
- Remaining files are discovery-side and unrelated to agent execution: `workspaceScanService.ts`, `workspaceManifestScanner.ts`, `repositoryManifestAccess.ts`, `integrationBindingResolver.ts`, `agentWorkerProtocol.ts`.

### External skill sources

`projects.skill_sources_json` is persisted, editable in the admin UI, and forwarded onto `AgentSession.skillSourcesJson` (`src/orchestrator/agentContextBuilder.ts`, `src/review/reviewOrchestrator.ts`). `OpenShellWorkspaceRunner` calls `skillSourceInstaller.ts`'s `installSkillSources()` on the **host**, after checkout and before upload, so the fetched skill files ride along with the ordinary workspace upload while SSH material never reaches the sandbox. Copilot, Claude, Goose, Codex, and OpenCode install into their native project-relative skill directories; Aider, Gemini CLI, and Cursor are skipped. See [modules/workspace.md](modules/workspace.md#external-skill-sources) for the full flow.

## Sandbox hardening

Isolation comes from **OpenShell runtime policies**, not from Docker flags. `buildCodegenContainerSpec()` / `buildReviewContainerSpec()` in [src/agents/containerSpecBuilders.ts](../../src/agents/containerSpecBuilders.ts) return only:

```ts
{ image, env, command, userPromptContent?, egress? }
```

There is no `networkMode`, no `additionalDockerArgs`, and no `--read-only` / `--cap-drop` / `--security-opt` / `--tmpfs`. `command` is always `["node", "/app/agent-worker/dist/index.js"]`.

- Base policy: `buildDefaultPolicyYaml()` ([src/openshell/openShellPolicyBuilder.ts](../../src/openshell/openShellPolicyBuilder.ts)) — `version: 1`, `filesystem_policy.read_only = [/usr, /lib, /proc, /dev/urandom, /app, /etc, /var/log]`, `filesystem_policy.read_write = [/sandbox, /tmp, /dev/null, /dev/pts]`, `landlock.compatibility: best_effort`, `process.run_as_user/run_as_group = sandbox`. `/dev/pts` is the narrow PTY device exception required by provider shells that call `forkpty`; it does not grant the rest of `/dev`. Network is deny-by-default (no `network_policies` section = no egress).
- Per-project / per-agent overrides compose through [src/openshell/runtimePolicyResolver.ts](../../src/openshell/runtimePolicyResolver.ts); after composition `enforceSandboxFloor()` re-asserts `process.run_as_user/group = sandbox` and rejects a `read_write` entry naming `/`, `/usr`, `/lib`, `/etc`, `/app`, `/bin`, `/sbin`, `/boot`, or `/var`.
- The OpenShell CLI writes `tracing` logs to stdout, so the command runner defaults `RUST_LOG=error` (an operator-set `RUST_LOG` is preserved) to keep parsed stdout (`sandbox exec` worker envelopes, `sandbox list` JSON) clean.
- Egress is opened explicitly per run via `OpenShellClient.allowEgress({ hosts, binaries })` from the adapter's `AgentEgressSpec` (`COPILOT_EGRESS` / `CLAUDE_EGRESS` / `src/agents/backendEgress.ts`).
- Sandbox paths: repository at `/sandbox/<basename(workspaceDir)>` (the exec `workdir`), prompt at `/tmp/user-prompt.txt`, MCP server description at `/tmp/ve-mcp-servers.json`, review prompt attachments (oversized diffs) at `<repo>/.git/ve-review/`, worker runtime at `/app/agent-worker/`, MCP submission artifact at `/tmp/ve-agent-submission.json`. `/workspace` and `/ve-home` no longer exist.
- Agent credentials never reach argv: `splitManagedProviderEnv()` moves each known credential env var into a short-lived attached OpenShell provider and fails closed on an unmapped `TOKEN|SECRET|API_KEY|APIKEY|PASSWORD|CREDENTIAL` name. MCP server header values get their own provider; the sandbox only sees placeholders, and network access is opened to each selected MCP server host for that run only. Push credentials, database credentials, and admin secrets never enter the sandbox.
- Returned coding artifacts are untrusted even when their paths were host-cloned: filesystem-only repository-layout validation and trusted-config rebuilding precede host Git. Both host Git runners also pin `protocol.ext.allow=never`; transport blocking alone does not establish metadata trust.
- Policy denials are harvested best-effort after every attempt by `collectPolicyDenials()` — `OpenShellClient.getSandboxLogs()` parsed through [src/openshell/denialEvents.ts](../../src/openshell/denialEvents.ts) (`parseDenialEvent`, `scrubSecrets`), deduplicated per sandbox by line fingerprint.

## Provider selection rules

- Enabled DB integrations win over env-only fallbacks.
- Multiple integrations of the same **provider** may be active simultaneously.
- `PluginManager.loadFromDatabase()` instantiates every enabled integration row and keeps it addressable by `integrationId`.
- Bootstrap configures every active `agent_execution` adapter, so per-integration project routing receives the prompt store and workspace runner even when several rows use the same provider.
- Runtime routing must resolve connectors by `integrationId`, capability, or explicit integration lists, not by assuming a single active provider.
- Project-mode routing uses `pluginManager.getConnectorForIntegration(integrationId)`.
- Review-mode webhook routing also resolves the exact Gerrit integration by `integrationId`; code-review tasks must retain that integration in `ticketSourceLabel` so resume/retry paths reopen the correct provider.

## Logging

Pino, module-scoped via `getLogger(...)`. Pretty in development, JSON in
production, silent by default in tests. After opening SQLite, `src/index.ts`
registers a synchronous `SqliteStateStore.resolveLogContext()` lookup with
`src/logger.ts`; shutdown clears the resolver before closing the store. The
Pino log formatter adds names for integration, project, agent, user, and prompt
IDs, and ticket/project context for task IDs. Lookup uses cached prepared
primary-key queries, so names reflect renames without a restart. An explicit
`projectId` controls which `projectName` is emitted even if the task belongs
to another project; existing log fields take precedence. Missing rows or
lookup failures leave the original record intact. See
[configuration.md](configuration.md) for the enriched field names and
[database.md](database.md#log-context-lookup) for the store contract.

## Deployment

- Orchestrator: long-running host Node process (`npm run dev`, systemd, PM2, or containerized orchestrator image)
- Agent runtime: per-cycle OpenShell sandbox from the image built by [Dockerfile.agent](../../Dockerfile.agent) (`AGENT_CONTAINER_IMAGE`, default `virtual-engineer-workspace:latest`, Copilot only; other engines run from opt-in `<name>-<engine>:<tag>` images — see [agents.md](modules/agents.md#agent-engine-images)); every image must contain a `sandbox` user/group whose home is `/sandbox`
- Optional [scripts/start.sh](../../scripts/start.sh) containerises the orchestrator and brings up the OpenShell gateway. `OPENSHELL_COMPUTE_DRIVER` defaults to `docker` (gateway-owned `openshell-docker` bridge); `kubernetes` (k3s/Helm) is experimental. Docker appears only as the gateway's compute driver — VE never runs `docker run` for an agent. It builds the orchestrator and agent images from the checkout, or with `VE_IMAGE_TAG` pulls the release images that [publish-images.yml](../workflows/publish-images.yml) builds in one `docker buildx bake` run ([docker-bake.hcl](../../docker-bake.hcl)) and pushes to Docker Hub for every release-please release: two repositories, `sflinux/virtual-engineer:<version>` and `sflinux/virtual-engineer-workspace:<version>` for Copilot or `:<version>-<engine>` for the other engines, with the build cache in `buildcache*` tags of the same repositories. Image names are pinned against `start-lib.sh` (`published_agent_image`) by `startScript.test.ts`. Both Dockerfiles keep dependency layers keyed to the dependencies (version field reset) and timestamp-pinned, so an update downloads only the layers a release changed (a few MB for a code-only release).
- The launcher drains the running orchestrator before Docker gateway reconciliation and shared CLI profile refresh, or before Kubernetes gateway upgrades and port-forward refresh. In-flight transfers can finish using the old transport. See [shutdown lifecycle](modules/orchestrator.md#runtime-wiring).
- [scripts/update.sh](../../scripts/update.sh) updates a `start.sh` deployment to a release with minimal downtime and automatic rollback: it fetches the `vX.Y.Z` tag and preflights tag-specific untracked/ignored path conflicts before pulling images, snapshots `.env`, the Git ref, image tags (`:ve-rollback`) and launcher markers, stops the orchestrator with `docker stop` (bounded by the container's own stop timeout), copies the stopped SQLite files to `$XDG_STATE_HOME/virtual-engineer/update-backups/update-*` (default: `~/.local/state/virtual-engineer/update-backups/update-*`), checks out the tag, sets `VE_IMAGE_TAG` in `.env`, runs `start.sh`, and requires both `/health` and Docker's `running` state plus the expected image version before reporting success (including rollback success). Snapshot copies reject symlinks and use no-follow opens; the host-owned backup directory must be outside the container-writable `DATA_DIR`. Every selected previous agent image must be available before the orchestrator stops. Any later failure removes the new orchestrator container, restores the snapshot, and restarts the previous version in its previous image mode: the published images of the running release (from `.env`, the shell, or an `image:` launcher marker) or the saved local images without rebuilding. The database is restored only from a complete backup (copied to `database.partial`, then renamed) and only after Docker confirms the container is absent; before that point the live database is left untouched. Container state comes from `docker ps --all` so an unreachable daemon aborts the update instead of passing for a stopped container. If `docker stop` fails while the orchestrator still runs, the update aborts without changing anything. Updates require `ADMIN_API_ENABLED` so the `/health` check is available, refuse downgrades and dirty checkouts, and run child processes without inheriting the host-only updater lock. Status and the installed marker live in `$XDG_STATE_HOME/virtual-engineer/updater/shared` (default: `~/.local/state/virtual-engineer/updater/shared`), mounted read-only in the orchestrator; timestamped logs and the lock remain in the host-only updater state directory.
- Admin-triggered updates use a split file handshake (`src/runtime/updateHandshake.ts` ↔ `scripts/update-lib.sh`): System settings writes `update.request` in `DATA_DIR`, including a generated log basename that is also stored in the `system.update_requested` audit entry. The host `virtual-engineer-updater.path` systemd unit (installed with `update.sh --install-service`) runs `update.sh --from-request` as the deploying user and writes the matching log under the host-only updater state directory. The status and installed marker are read from its `shared` subdirectory, mounted read-only at `/app/updater-state`; only the request remains in the container-writable data directory. The orchestrator never receives the Docker socket. `src/runtime/releaseCheck.ts` reads from `VE_RELEASES_API` (defaulting to the latest GitHub release), with a 1 h cache and a 5 min cache after a failure.

## Related docs

- [INDEX.md](INDEX.md) — navigable context index
- [state-machine.md](state-machine.md) — states and transitions
- [database.md](database.md) — SQLite schema
- [configuration.md](configuration.md) — env vars
- [modules/orchestrator.md](modules/orchestrator.md) — orchestrator deep-dive
- [modules/agents.md](modules/agents.md) — agent adapters deep-dive
- [modules/connectors.md](modules/connectors.md) — connectors deep-dive
- [modules/vcs.md](modules/vcs.md) — VCS push layer deep-dive
- [modules/plugins.md](modules/plugins.md) — plugin system deep-dive
- [modules/admin.md](modules/admin.md) — admin server deep-dive
