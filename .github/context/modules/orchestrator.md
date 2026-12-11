# Modules — Orchestrator

**Source:** [src/orchestrator/](../../../src/orchestrator/).

This module set covers the **ticket-driven code-generation runtime**. The separate VE-as-reviewer flow lives in [src/review/](../../../src/review/).

## Review execution — `src/review/reviewOrchestrator.ts`

- `startReviewTask()` reviews changes on every target branch by default. When a project's review binding lists `branches`, a project whose list does not contain `details.targetBranch` (exact match, `refs/heads/` ignored) is skipped before the manual reviewer probe and before automatic `ensureReviewerAssignment()`, for every trigger cause including an explicit reviewer assignment. Skip logs carry the change's `branch`. Branch-list edits gate only new triggers; queued, running, and watching tasks are not re-evaluated.
- `buildReviewPrompt()` returns `{ prompt, attachments }`. `DEFAULT_MAX_INLINE_DIFF_CHARS` (400,000 characters, ~100k tokens) bounds the combined full diff, inter-patchset delta, file listing, delta guidance, attachment notices, and diff separators. Content that fits is inlined completely. Larger diffs are attached in full as `.git/ve-review/change.diff` (and `.git/ve-review/since-last-review.diff` only when the delta exceeds its share, at most half the remaining budget). Files and per-file omission notices are inlined only while they fit; the file listing becomes a compact notice, and every omitted file remains listed in the complete attachment behind its mandatory pointer. A custom budget too small for that pointer fails explicitly. `runReviewInDocker` writes the attachments into the host repository before upload. Agents without file-read tools in review mode (Goose, Aider) reject attachment-dependent reviews before creating a sandbox rather than publish a partial review; fully inlined reviews remain supported. Providers that reject an oversized prompt fail the cycle instead of posting a partial review; provider-side context handling remains model-dependent. Such a context-window rejection is reported as a readable, non-retryable failure reason in the admin UI only; nothing is posted to the review.
- Gerrit stream-events forces a review (`force: true`) on `reviewer-added` for VE only when another account added VE (a manual relaunch). When the event's `adder` is VE itself (its own `automatic` assignment, whose review already started from the revision trigger), the trigger is not forced, so the duplicate-review guards (`skip-in-flight`, `skip-watching`, `hasReviewedCurrentPatchset`) skip it while still starting a review that was never created. A payload without `adder` keeps the forced behaviour.
- When `diff.merge` is present (a Gerrit merge diffed against its automatic merge), the prompt adds a **Merge commit** section that scopes the review to the merge's own changes, lists the merged commits (at most 100, with an explicit remainder count) as already reviewed context, and names the paths that accept inline comments. Inline comments are filtered by `merge.commentableFiles` before dedup, folding, persistence, and posting, even when that list is empty; a regular empty diff still falls back to no filtering. Merges skip the inter-patchset delta. A merge with an empty diff (clean merge) runs no agent: the pass releases its agent slot, emits `review.agent_skipped`, and publishes a neutral English message with vote 0 through the normal freshness, unchanged-verdict, and completion path, recording `metadata.agentSkipped = "clean_merge"`.
- Non-clean merge reviews always publish their summary and vote, including on automatic re-reviews with an unchanged vote and no new inline comments: findings on non-commentable paths can only appear in the summary. Clean merges and ordinary Gerrit reviews retain unchanged-verdict suppression.
- A review result is bound to the patchset used for checkout, diff construction, prompt construction, and agent execution. Immediately before provider effects, `runReview()` fetches fresh change details and posts only when both the patchset still matches and the change remains `OPEN`.
- Review agents cannot run Git, so the host passes recent history in the prompt. The review clone keeps `REVIEW_HISTORY_DEPTH` (50) commits of the target branch; after the patchset is applied, `collectRepositoryHistory()` (`src/review/repositoryHistory.ts`) reads `refs/heads/<targetBranch>` through `execGitInVolume` and renders the last 20 commits with full messages (each capped at 1,200 characters) and the last 5 commit subjects touching each changed path (at most 20 paths), bounded to 16,000 characters. `buildReviewPrompt()` adds it as a **Repository history** section, so the prompt is built after workspace preparation. The target branch is logged rather than `HEAD` because hosted PR/MR heads are fetched with `--depth=1`. A history read failure is logged and the review continues without the section.
- On re-review, providers that implement `getInterPatchsetDiff()` contribute a focused delta between the last reviewed revision and the current one; patchset identifiers are identity tokens, so the orchestrator checks inequality rather than assuming numeric ordering.
- Copilot and Claude submit their typed result through the worker-owned `ve_submit_review` MCP tool; Aider retains the delimited JSON fallback. In both cases `parseReviewResult()` remains the host-side authority before filtering, deduplication, comments, replies, or votes. The MCP server never performs provider effects itself.
- GitHub and GitLab reviews require a concise change overview, a before-approval action for negative decisions, and an explicit `still_present` / `fixed` / `uncertain` assessment with evidence for every active numbered previous finding. Missing, duplicate, or invented IDs fail the pass before provider effects; resolved provider discussions alone do not prove a fix. Only verified still-present findings appear in the new overview, with their previously saved links. Verified fixes are counted and retired in the local ledger only after the overview is published (a regression with the same hash retires its predecessor just before it is recorded), so a failed publication keeps them active for the next attempt; uncertainty is neither called fixed nor presented as confirmed.
- Hosted providers publish a formatted overview with a colored verdict, severity counts, findings linking to their inline comments, a change description without the PR/MR title, and the Virtual Engineer website footer. The inline severity/volume gate folds lower-priority findings into the overview without a fabricated link. Gerrit retains its existing comment/vote path. Hosted review callbacks persist each confirmed posted finding and the remote publication ID as soon as available; an ambiguous posting failure preserves that ID in the cycle and requires a controlled retry rather than replaying provider effects.
- Severity labels `high`, `medium`, and `low` are normalized alongside `error`, `warning`, and `info` for inline gating and overview counts; unknown labels retain the existing informational fallback.
- When a newer patchset arrives during analysis, the completed cycle is retained with `metadata.superseded = true`, while provider and posting-ledger effects are skipped. The task records the latest patchset and starts a fresh internal pass; repeated supersession is bounded to three retries before `REVIEW_FAILED`.
- When the change becomes merged or abandoned during analysis, the discarded cycle is retained and the task finishes at `REVIEW_DONE` without comments, replies, vote, ledger writes, or `reviewedPatchset` advancement.
- `REVIEW_COMMENTING` is entered before the first provider call. It therefore means remote effects may be partially applied and must not be blindly replayed after a restart; `reviewedPatchset` and the successful cycle metadata are the local completion signals.
- Every provider and ledger effect re-checks that the task remains active. An abandoned or otherwise inactive task stops the current pass and any pending supersession rerun without being rewritten as `REVIEW_FAILED`.
- Startup recovery is separate from code-gen `resumeActiveTasks()`: `recoverActiveReviews()` starts active review tasks in creation order while their recovery runs concurrently, and the shared `ConcurrencyTracker` wait queue is ordered by task creation time so a newer task whose runtime resolves first cannot acquire a slot ahead of an older waiting task, replays `REVIEW_PENDING`, resumes an orphaned `REVIEW_RUNNING` task in its existing running cycle without incrementing the count, reconciles completed `REVIEW_COMMENTING`, and leaves `REVIEW_WATCHING` to the status poller. Review recovery, code-generation recovery, and initial workspace reconciliation also start concurrently so one slow task cannot serialize unrelated recovery. Before resolving a targeted runtime, review bootstrap validates that the current project review binding still exists and still matches the task's qualified repository; it resolves the runtime from the project's current integration instead of rejecting on persisted integration snapshot drift. A removed binding or qualified-repository mismatch is persisted and transitions the active task to `REVIEW_FAILED`, while a matching binding whose runtime is merely unavailable remains active. Admin resume/retry uses this same task-targeted path and never falls back to code-generation continuation for review tasks. Admin retry runs the review with `force: true`, bypassing the Gerrit unchanged-verdict posting gate (`shouldSkipReviewPosting`) so a manual retrigger always republishes; Gerrit resume and automatic re-reviews still stay silent when nothing is new and the vote matches the previous cycle. Hosted GitHub/GitLab reviews never use that gate: every re-review publishes its verdict, stating "No new findings" when appropriate and relinking still-present prior findings without re-posting them inline. Review credentials, model, adapter, and concurrency identity all resolve from the task project's selected agent integration; a missing, disabled, invalid, or inactive project agent makes the task `REVIEW_FAILED`, and the workspace runner requires that exact adapter instead of falling back to its process-wide adapter. Review diff retrieval and workspace/agent execution wait on the same integration-scoped `ConcurrencyTracker` used by code generation, so concurrent recovery cannot exceed that agent's `maxConcurrent`. An ambiguous `REVIEW_COMMENTING` becomes `REVIEW_FAILED` with an explicit partial-provider-effects reason rather than replaying comments or votes; a successful cycle explicitly archived because the change became `MERGED` or `ABANDONED` safely finalizes as `REVIEW_DONE`.
- A review pass claims `REVIEW_RUNNING` before allocating a cycle or invoking the provider. Concurrent triggers that lose this claim return without side effects, so one patchset cannot create duplicate agent runs.
- One review deadline starts before provider details/diff, pauses without consuming the execution budget while waiting for agent capacity when lifecycle cancellation is available, and restarts with a full window once a slot is acquired. Without lifecycle coordination, the execution deadline remains the bounded queue-cancellation path. Lifecycle cancellation remains active while queued. The restarted deadline covers provider details/diff and abortable workspace creation/clone/patch checkout, agent execution, freshness checks, comments/replies/vote, ledger persistence, and final provider status. Signal-aware workspace operations are awaited to termination before cleanup. A timeout after entering `REVIEW_COMMENTING` preserves that ambiguous state for restart recovery instead of claiming provider effects did not happen.
- Each new review pass atomically allocates its cycle number and persists an explicit `running` row through `startAgentCycle`, then replaces that row with the final success/failure payload. Inactive-task cancellation also finalizes the row with a visible reason, so completed tasks cannot retain a stale running cycle.
- Worker execution/protocol failures persist their bounded, secret-filtered diagnostics in the failed cycle's `metadata.workerOutput`, with stdout also available as `agentLogs`. No provider effects occur for these failures. Sandbox cleanup is unchanged; diagnostics remain in the cycle after cleanup. Older cycles without diagnostics cannot recover the discarded output.

## `Orchestrator` — `orchestrator.ts`

`Orchestrator` owns the code-gen task lifecycle. It builds `TaskContext`, invokes the selected agent adapter, persists results, and coordinates VCS / review feedback.

Project-specific responsibilities are delegated to focused services while the
existing private methods remain compatibility facades:

- `projectMode.ts` defines the shared project-mode dependency contract.
- `projectConnectorResolver.ts` resolves ticket, review, and host-side VCS
	connectors, including repository-qualified change IDs and binding context.
- `agentRuntimeResolver.ts` resolves the project-linked coding adapter and its
	provider-specific credentials and options, including fail-closed fallbacks.
- `pushTargetEnrichment.ts` checks every saved GitHub/GitLab clone URL against the
	linked integration's HTTPS Git origin using stored metadata. A refusal stops
	the cycle before VCS credential resolution or workspace creation; there is
	no unauthenticated or SSH fallback for a refused target.
- `projectPushService.ts` performs trusted host-side multi-repository pushes,
	direct push calls, Change-Id persistence, and orphan-row tracking. It does
	not perform task transitions or provider-side workflow effects.

Key public methods:

- `startTaskForProject(ticket, project, ticketSourceLabel)`
- `resumeActiveTasks()`
- `handleReviewEvent(changeId, taskId?)`
- `triggerFeedbackForChange(integrationId, externalChangeId)`
- `markChangeMerged(integrationId, externalChangeId, gerritProject?)`
- `markChangeAbandoned(integrationId, externalChangeId)`
- `abandonTask(taskId)` / `deleteProject(projectId)` for lifecycle-owned admin mutations

Important behaviors:

- project-aware task creation stores `projectId` on the task row
- Saving an execution-affecting project change never fails or cancels its active tasks. Existing non-terminal tasks continue and, on subsequent connector resolution, use the project's current ticket/review bindings instead of rejecting on ticket/review snapshot mismatch. Polling still keeps project identity scoped by binding context, and a retry cycle still checks that every active persisted change has a matching configured push target before starting the agent. A concrete change-row/push-target mismatch is persisted with the stable project-reconfiguration failure prefix and ends in `FAILED` or `REVIEW_FAILED`; the admin's automatic relaunch skips those failures so they remain available for manual retry.
- project-mode agent execution resolves the adapter exclusively through `project.agentId -> agents.integrationId`; a missing, disabled, non-coding, unlinked, or inactive project agent fails the task before `runAgent()` and never falls back to the process-wide runtime adapter
- when that project-linked agent is active, `runAgentCycle()` also applies `resolveAgentConfig(agent, project)` to the `TaskContext`, so per-project Copilot model, GitHub token, CLI URL, and prompt ids flow into the agent without changing the integration routing
- project agent runtime resolution reads credentials from the selected integration; managed OAuth envelopes remain stored until the provider adapter decrypts them, while API keys are materialized for direct use, and undecryptable configs fail closed
- OpenCode runtime resolution reads `openCodeProvider`, `openCodeApiKey`, and `openCodeApiBase` from the selected integration into `ResolvedAgentConfig.extra`; `agentContextBuilder.ts` forwards them onto coding `AgentSession` values, while `reviewBootstrap.ts` and `reviewOrchestrator.ts` carry the same selector, credential, and base URL into `ReviewWorkspaceInput`
- project-mode ticket/review/VCS resolution can build project-bound connectors from the active integration plus VE-owned binding context; GitLab therefore reads ticket project selection from the `issue_tracking` binding's `ticketProjectKey` and MR/push project selection from the relevant `repoKey` rather than from integration-global `projectId`. Review status polling applies the same rule: a repository-qualified change id must match a bound `repoKey`, while a bare id may use context only when one repository is bound; ambiguous multi-repository changes never select the first repository implicitly
- `runWorkflow()` is state-driven and restart-safe; an interrupted `AGENT_RUNNING` task with a persisted running result resumes that same cycle instead of consuming another cycle number
- one shared `TaskLifecycleCoordinator` serializes code-gen workflows, review passes, polling/webhooks, manual abandon, and project deletion. Review cancellation aborts and awaits provider/agent work before the admin mutation. Project deletion first tombstones the project against both code-gen and review task creation, waits any in-progress creation lease, then cancels and barriers every project task before removing rows; stale invocations for deleted task ids are suppressed
- webhook merge handling is dual-path: code-gen tasks mark one uniquely resolved, active per-repo/per-commit row `MERGED` and close the ticket only when every active row is merged; `NO_CHANGE` and `ORPHANED` rows do not block convergence. A repository-qualified hosted event (`owner/repo#42`, `group/project#7`) resolves its native PR/MR number only within that repository (case-insensitively), for task lookup, row selection, abandonment, and feedback triggers; another repository's event with the same number is ignored, and polling remains the reconciliation fallback. Merge, abandon, and feedback events resolve every matching task independently — the exact id (a review task's qualified id, a Gerrit Change-Id) and the repository-scoped native number (the coding task's row) — and apply the step to each, so a review task for the same PR/MR never hides the coding task; one task's failure does not skip the other and is rethrown afterwards. GitLab bindings may record a repository by `path_with_namespace` or numeric project id, so the GitLab MR/Note handler routes lifecycle and feedback events under both identities from the authenticated payload (`group/project#42` and `7#42`), each still scoped to rows of that identity; review triggers keep the path form. Gerrit project identity is resolved to the integration-bound push target using `repoKey`, exact clone path, or clone-path suffix matches (`.../<project>`, including authenticated `/a/` HTTP paths); ambiguous matches are ignored, and polling remains the reconciliation fallback. Legacy task-level Gerrit IDs resolve only when project configuration uniquely proves the integration and push target, and only for tasks without per-repository rows (recorded rows always take precedence over the current binding). Review tasks in `REVIEW_WATCHING` transition directly to `REVIEW_DONE`.
- fatal ticket handling is provider-agnostic: missing resources are detected via `TicketNotFoundError`, and non-fatal ticket API failures are handled via `TicketApiError` from `src/interfaces.ts`
- fatal workflow handling re-reads the task before persisting an error; a missing row is treated as external deletion, while a read error is logged and fatal handling continues from the in-memory task. If an operator or external event already moved it to a terminal state such as `ABANDONED`, the handler preserves that state and failure reason instead of attempting an invalid transition to `FAILED`
- review feedback for code-gen tasks is deduplicated via `processed_comments`
- Webhook dispatch enumerates all integration-scoped exact-ID review tasks with `findReviewTasksByExternalChangeId()`, including watchers from different review projects, then deduplicates them with the singular coding-task lookups. A newer terminal review task does not suppress active watchers. Repository-qualified native-number lookup remains singular and rejects ambiguous coding tasks.
- project pushes always require `VcsConnector.pushDirect()` and preserve the worker-normalized agent commit chain. `useChangeIdContinuity` determines persistence, never `reviewSystemLabel`: Gerrit uses `AgentResult.commits[]` for one change per commit, while GitHub/GitLab persist exactly one row per repository with the push result's native PR number/MR IID and unchanged URL, even after commit rewrites.
- the worker-owned `ve_submit_changes` MCP tool is a typed completion intent, not a push API. Commit collection, validation, Change-Id injection, `pushDirect()`, `change_per_repository` persistence, and state transitions still occur only after the agent container exits
- coding projects may override the ticket-derived Gerrit topic with `gerritTopicOverride`; otherwise the existing `VE-<task>-<title>` topic remains unchanged
- `useFullTicketUrlInCommits` formats a full ticket URL trailer and passes it through `AgentSession.ticketFooterLine` so direct-pushed agent commits receive it inside the worker
- Coding cycles load the project's human-curated `project_vendor_components` rows (`listProjectVendorComponents`, optional on `ProjectModeDeps.projectStore`) and forward them as `AgentSession.vendorComponents`, mapped down to `{ sourcePath, localPath, origin }`. The field is omitted when the project tracks none, and `cloneUrl` / `revision` are never forwarded.
- `postReviewLinkToTicket` posts the first cycle's non-orphaned review URLs back to the source ticket; later cycles reuse those reviews and do not post another note
- `reactToCiFailures` controls whether comments tagged as GitHub `ci-run-*` or Gerrit `ci-failure-*` become retry feedback; the default remains off
- `checkReviewProgress()` delegates to a single `ReviewProgressService` instance; the service owns single- and multi-repository status convergence, feedback aggregation, CI filtering, retry limits, and post-retry comment resolution. Persisted `MERGED` / `ABANDONED` change rows are terminal for polling and are not reopened by stale provider reads. For a per-repository row recorded with an integration, comments come from the row's VCS connector when it implements them (Gerrit, GitLab) and otherwise — like CI check failures and comment resolution — from the `code_review` connector bound to that row's repository (`resolveRepositoryReviewConnector`); it never falls back to the task-level review connector, which only serves legacy rows without an integration. Processed comments are resolved on the connector and change id of the row they were read from.
- review-progress dependencies are narrow callbacks for state access, connector resolution, feedback extraction, agent retry, ticket closure, and abandonment. They read the current project mode, VCS connector, and `maxAgentCycles`, so `setProjectMode()` and `updateRuntime()` remain effective without reconstructing the service
- project connector resolution is delegated to `ProjectConnectorResolver`, agent adapter/config resolution to `AgentRuntimeResolver`, and multi-repository push/change tracking to `ProjectPushService`; each service reads the current project mode through a getter so hot-refresh remains effective
- Gerrit push chains are tracked in `change_per_repository` with `commitIndex` and `subjectHash`
- orphaned prior changes are marked `ORPHANED` and excluded from merge convergence; `orphanExcessChanges()` uses the Gerrit commit count or index 0 for a branch-based PR/MR. Incorrect historical hosted rows can be reconciled explicitly with the [dry-run-first repair tool](vcs.md#historical-hosted-change-repair), without repushing or deleting Gerrit changes.
- **multi-commit Change-Id continuity**: on retry cycles, `perRepoChangeIds` now carries ALL commit indices per repo (single-commit repos get a flat string for backward compat; multi-commit repos get `{ "0": "I...", "1": "I..." }`). The agent-worker `resolveExistingChangeId()` looks up per-index entries so every commit reuses its prior Gerrit Change-Id. Only repositories whose own push target uses Change-Id continuity are included (`resolveChangeIdContinuityRepoKeys()`), independently of the root: a branch-based sub-repository's native PR/MR number never becomes a `Change-Id` trailer under a Gerrit root, and a Gerrit sub-repository keeps its Change-Ids under a GitHub/GitLab root. `existingChangeId` still follows the root target's capability
- **multi-commit workspace restoration**: `checkoutPriorPatchset()` checks out commit 0 via `applyGerritPatchset`, then cherry-picks commits 1..N in order via `cherryPickGerritPatchset`
- concurrency gating begins before code-generation context/workspace preparation and before review provider details/diff retrieval (not during ticket polling/task creation), keyed by `agents.integrationId` and limited by `agents.maxConcurrent`; both flows wait for the same slot rather than deferring to a later polling tick. The wait queue is ordered by task creation time so an older task is served first. Acquisition returns an opaque single-use lease that captures the exact project, agent, and integration counters to release even if setup fails or the agent configuration changes while work is running. Abandonment cancels a queued code task without marking it `FAILED`
- an agent-reported failed cycle records `RETRY_CYCLE`, then destroys its workspace and releases its concurrency slot before invoking the next cycle; this prevents same-task sandbox-name collisions and nested slot consumption. A failure reporting that the prompt exceeded the model context window is not retried: the task is abandoned with a readable reason shown only in the admin UI, without a ticket note. Fatal workflow errors of that kind likewise skip the ticket failure note.
- each new code-generation attempt claims `AGENT_RUNNING`, then atomically allocates and persists its explicit `running` cycle through `startAgentCycle`; preparation/push exceptions and task cancellation replace that same row with a failed result carrying the error reason
- every workspace attempt receives a unique OpenShell sandbox name (`ve-<taskId>-<8 hex>`) and host scratch directory; stale cleanup from an earlier attempt cannot collide with a retry
- The DB-backed Agent Timeout setting (seeded by `AGENT_TIMEOUT_MS`) is also passed to `openshell sandbox exec --timeout`; on expiry it aborts the local OpenShell CLI process group and waits for its termination before sandbox/workspace cleanup begins
- **review-system identity is per-push-target**: each `VcsConnector` implementation declares `reviewSystemLabel` (`"gerrit"`, `"gitlab"`, or `"github"`) and `buildPushSpec(baseBranch, taskId)` — mixed Gerrit+GitLab+GitHub projects are fully supported; the orchestrator never inspects integration type strings
- **SSH host identity is per-push-target**: workspace preparation enriches every target with its connector's `sshKnownHostsPath`, so mixed-host projects verify each clone against the correct host-key file instead of reusing the root repository's file; targets without one use trust-on-first-use against the VE-managed known_hosts file
- **ticket lifecycle transitions** (`transitionToInProgress`, `transitionToInReview`) are delegated to the `TicketConnector` implementation rather than driven from `OrchestratorConfig` status ID fields

## `pollingLoop.ts`

Every tick (`POLLING_INTERVAL_MS`, exponential backoff on repeated failures) runs **both ticket polling and review polling** concurrently via `Promise.all`:

### `pollProjectTickets()` (project mode only)

- iterates enabled coding projects
- resolves each project's ticket source through the `issue_tracking` binding in `project_integration_bindings`
- fetches assigned tickets via either `pluginManager.getConnectorForCapability(...)` or `pluginManager.createConnectorForCapability(..., { ticketProjectKey })` when the project owns the provider binding
- applies retry gates before calling `startTaskForProject()`
- skips a ticket whose project-scoped task is terminal (non-`FAILED`); when the project-scoped lookup misses, a `getLatestTaskByTicketSource(ticketId, integrationId, ticketProjectKey)` fallback also skips **orphaned** completed tasks (owning project deleted → `project_id` NULL, never re-adopted) so a fresh instance does not re-run finished work
- does **not** pre-defer on concurrency; concurrency is enforced later in `runAgentCycle()` to limit only active agent runs

### `pollReviewProjects()` (project mode + review trigger only)

- iterates enabled **review** projects and reads their review config
- for `automatic` projects with revision polling support (GitHub), stores a durable discovery watermark (initialized to the activation time) and polls PRs created or updated after it, even when VE is not yet requested; existing open PRs are not backfilled on activation or upgrade
- for `automatic` projects without revision polling support, continues to rely on revision webhooks/streams and provider-native assignment
- skips integrations whose descriptor declares `streamEvents` (e.g. Gerrit — those receive review assignments via the persistent SSH stream instead)
- calls the code_review connector's `getOpenReviewAssignments(repos)` for `manual` projects, or `getOpenReviewChanges(repos, since)` for supported `automatic` projects, then fires the `ReviewAssignmentTrigger` (`triggerReview(integrationId, changeId, { triggerCause, projectId })`) with the corresponding backfill/revision cause; `projectId` scopes `startReviewTask` to the polled project so one binding never starts reviews for another binding on the same repository
- manual trigger cooldowns and automatic revision state are keyed by project and change
- automatic polling triggers each head SHA once (state forgotten after an hour unseen), awaits the dispatches, and then compare-and-sets the watermark to the newest discovered update minus one second; a rejected trigger keeps the watermark before that change so the next tick retries it, and an incomplete connector scan does not advance the watermark
- wired from `src/index.ts` via `setReviewTrigger()`; a no-op when no trigger is set

### `pollInReviewTasks()` (always on)

- re-checks active code-gen tasks stuck in `IN_REVIEW` by calling `orchestrator.handleReviewEvent(changeId, taskId)`. A task qualifies with a non-null external change id or, since project pushes record changes only per repository, with at least one active `change_per_repository` row (not `NO_CHANGE` / `ORPHANED`, loaded in one `getChangesForTasks()` batch); its first active change id identifies the poll. This is the reconciliation path for missed GitHub/GitLab webhooks and Gerrit stream events. Passing the task selected from the active-task query prevents a shared external change id from being re-resolved to another integration's task; direct event callers may omit `taskId` and retain the legacy lookup path.

### `pollReviewWatchingTasks()` (always on)

- polling fallback for code-review tasks in `REVIEW_WATCHING`: calls `orchestrator.checkReviewWatchingTask(taskId)` to compensate for missed `change-merged` stream events. The watcher queries the project-bound `code_review` connector and transitions merged changes to `REVIEW_DONE` or abandons externally closed changes through `StateStore.abandonTask()` (the generic review transition map intentionally has no `REVIEW_WATCHING → ABANDONED` edge)
- for enabled polling-capable review integrations, manual projects check the exact PR/MR assignment when the connector exposes `hasReviewAssignment(changeId)`, except an explicit `reviewer-assigned` event is already assignment evidence and is trusted per project. Automatic projects trigger without that membership check; `ReviewOrchestrator.startReviewTask()` performs additive assignment without an eventual-consistency confirmation read, then compares the provider's current revision identity (GitHub `head.sha` → SHA-derived patchset) before re-running the agent. Trigger cooldowns are qualified by integration and change and shared with initial assignment polling, while status cooldowns remain separate.
- Trigger cooldowns are pruned after one polling interval, removed immediately when a watched change is unassigned, and cleared together with the repo-bound connector cache when polling stops or integrations hot-reload. The cache is keyed by integration and repository so several watched PRs do not recreate a connector or repeat `/user` resolution.

Status polling uses the separate per-task `reviewPollCooldowns` map for `IN_REVIEW` and `REVIEW_WATCHING` checks. It is keyed by task ID because change ids (Gerrit change numbers, GitLab IIDs, GitHub PR numbers, or one change reviewed by several projects) repeat across tasks and would otherwise suppress each other's polls. The `IN_REVIEW` reconciliation evicts entries no longer active, and polling stop/hot-reload clears the map. Trigger cooldowns use `reviewTriggerCooldowns` and are never used to suppress status checks.

## `concurrencyTracker.ts`

- `ConcurrencyTracker` gates code-generation cycles and review diff retrieval/workspace/agent execution, keyed by `agents.integrationId` and limited by `agents.maxConcurrent` plus the global `app_concurrency` cap
- it does **not** gate `PollingLoop` or `startTaskForProject`; slots are acquired before cycle preparation and released after the workspace is destroyed (before review posting)
- `acquire()` returns an opaque lease (or `null` at capacity), and `release()` consumes that exact lease once. `acquireWhenAvailable()` adds an abortable wait ordered by an optional creation-time `priority` (the task's `createdAt` epoch milliseconds): a lower-priority (older) waiter is served before a higher-priority (newer) one even if the newer task called `acquireWhenAvailable` first, so recovery and concurrent triggers cannot let a newer task jump the queue. Callers that omit `priority` default to the lowest precedence, preserving FIFO-by-call-order. Earlier compatible waiters still take priority over direct acquisitions. `isWaiting(taskId)` reports only an unsettled in-memory waiter for admin UI visibility, without changing the task state or persisting a queue position. Releases never re-read mutable agent configuration, so overlapping cycles and integration reassignment cannot decrement the wrong integration counter.
- `beginDrain()` (graceful shutdown) stops granting slots for good: `canStart()` is false, `acquire()` returns `null`, and queued or new `acquireWhenAvailable()` calls reject with `ConcurrencyDrainError` (also when draining begins mid-acquisition). Running agents keep their slots. A coding cycle that gets this error returns without changing its task state; a review requeues its task `REVIEW_RUNNING → REVIEW_PENDING`. Either way startup recovery resumes the task. `ReviewProgressService` records feedback and the original comment resolution targets in the `RETRY_CYCLE` transition metadata because `FeedbackProcessor` marks the comments processed first. Recovery loads that metadata, supplies the feedback to the retry, and resolves the original comments on their recorded changes only if the task returns to `IN_REVIEW`.

## `feedbackProcessor.ts`

- `extractNewFeedback()` filters out comments/notes already recorded in `processed_comments`
- `isCiFeedbackComment()` recognizes GitHub check-run and Gerrit build-failure IDs so the orchestrator can apply the per-project CI retry setting before deduplication
- Human review comments are emitted with the generic `FeedbackItem.source = "review_comment"`; the explicit `ReviewComment.reviewSystem` (`gerrit`, `gitlab`, or `github`) is copied through when a built-in connector supplies it, so provider identity is not guessed from comment ID formats. CI failures remain `source = "ci_failure"`.
- `markProcessed()` persists processed IDs once feedback has been consumed
- used on the `IN_REVIEW → FEEDBACK_PROCESSING` path

## `reviewProgressService.ts`

- polls legacy single-repository changes and `change_per_repository` rows through provider-neutral review/VCS contracts
- converges to `MERGED` when every active repository is merged (or all rows are `NO_CHANGE` / `ORPHANED`) and abandons the task when any active repository is abandoned
- aggregates repository-tagged feedback, applies the project `reactToCiFailures` policy before deduplication, enforces the current runtime cycle limit, and invokes the orchestrator-owned retry callback
- preserves each comment's `reviewSystem` while aggregating mixed-provider feedback and prefixing content with its repository key
- resolves processed comments only after the retry returns the task to `IN_REVIEW`; connector lookup, CI lookup, status polling, and comment-resolution failures remain non-fatal where they were before extraction
- carries the saved feedback and original comment targets through automatic retries of failed agent cycles so shutdown between attempts does not lose them

## Runtime wiring

`src/index.ts` creates the orchestrator once, then refreshes its runtime dependencies in place through `refreshRuntimeDependencies()` when integrations change. This updates connectors, VCS behavior, and admin-facing runtime summaries without restarting the process.

After the admin server binds successfully, `runtimeStartup.ts` enforces startup order: recover active reviews, resume code-generation tasks, run one best-effort workspace reconciliation, then start periodic reconciliation. Its lifecycle handle stops the reconciler idempotently during shutdown.

Shutdown (SIGTERM/SIGINT) stops polling, blocks recurrence and new agent slots, and shuts down the admin server and event streams before checking lifecycle idleness. The admin API and dashboard are unavailable during the wait; use process or container logs to monitor the drain. With a positive `SHUTDOWN_DRAIN_TIMEOUT_MS`, it waits for tracked operations (including work registered during intake shutdown and review publication after a slot is released) within the remaining drain window before closing the store. A second signal cancels the lifecycle wait. The signal handlers are registered before startup recovery, so workflows recovery resumes can drain too; recovery that completes during shutdown stops its sandbox reconciler and starts no polling. Startup marks tasks still in `AGENT_RUNNING` / `REVIEW_RUNNING` failed and does not guarantee a retry.

## Configuration dependencies

The module depends only on:

- `MAX_AGENT_CYCLES`
- `MAX_RETRY_ATTEMPTS`
- `AGENT_TIMEOUT_MS` (first-run default; `app_settings.agent_timeout_ms` overrides it at runtime)
- `gitAuthorName` / `gitAuthorEmail` (resolved from the active review integration's config at startup)
- `agentContainerImage`

All provider-specific credentials (SSH keys, GitLab tokens, Redmine URLs, status IDs) are owned by the connector implementations. All clone URLs and target branches are resolved from `project_push_targets`.

## Tests

- `tests/unit/orchestrator.test.ts`
- `tests/unit/orchestrator.projectMode.test.ts`
- `tests/unit/orchestrator.webhookEntryPoints.test.ts`
- `tests/unit/orchestrator.concurrency.test.ts`
- `tests/unit/orchestratorCommitMessage.test.ts`
- `tests/unit/projectConnectorResolver.test.ts`
- `tests/unit/agentRuntimeResolver.test.ts`
- `tests/unit/projectPushService.test.ts`
- `tests/unit/reviewOrchestrator.test.ts`
- `tests/unit/reviewRepository.test.ts`
- `tests/unit/reviewRecovery.test.ts`
- `tests/unit/pollingLoop.projects.test.ts`
- `tests/unit/pollingLoop.concurrency.test.ts`
- `tests/unit/pollingLoop.reviewPolling.test.ts`
- `tests/unit/concurrencyTracker.test.ts`
- `tests/unit/taskLifecycleCoordinator.test.ts`
- `tests/unit/feedbackProcessor.test.ts`
- `tests/unit/reviewProgressService.test.ts`

## Related docs

- [INDEX.md](../INDEX.md) — navigable context index
- [architecture.md](../architecture.md) — layered architecture and data flow
- [state-machine.md](../state-machine.md) — states, transitions, side effects
- [agents.md](agents.md) — agent adapters and the in-container worker
- [vcs.md](vcs.md) — host-side push layer
- [plugins.md](plugins.md) — descriptor registry and PluginManager
- [testing.md](../testing.md) — test layout and conventions
