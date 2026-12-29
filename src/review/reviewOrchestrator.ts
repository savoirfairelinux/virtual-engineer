import { randomUUID } from "node:crypto";
import { getLogger } from "../logger.js";
import { toRejectionError } from "../utils/rejection.js";
import {
  type AgentAdapter,
  type AgentLogEvent,
  type AgentResult,
  type ExternalChangeId,
  type InlineReviewComment,
  type ProjectPushTargetRecord,
  type ProjectReviewConfig,
  type ProjectRecord,
  type ReviewAgentResult,
  type ReviewChangeDetails,
  type ReviewChangeDiff,
  type ReviewDiscussionThread,
  type ReviewProvider,
  type ReviewTriggerCause,
  type StateStore,
  type Task,
  type TaskId,
  type ThreadReplyRecordInput,
  type WorkspaceRunner,
  type WorkspaceHandle,
  TERMINAL_STATES,
  makeTaskId,
  makeTicketId,
} from "../interfaces.js";
import { buildReviewPrompt, type SinceLastReviewDelta } from "./reviewPromptBuilder.js";
import { collectRepositoryHistory, REVIEW_HISTORY_DEPTH } from "./repositoryHistory.js";
import { getReviewDecision, parseReviewResult } from "./reviewResultParser.js";
import {
  appendReviewOutputContract,
  getReviewOutputJsonSchema,
} from "./reviewOutputContract.js";
import { filterCommentsByAllowedFiles } from "./commentFilter.js";
import { computeCommentHash, computeThreadReplyHash } from "./commentHash.js";
import { applyVolumeAndSeverityGate, buildFoldedSummary, severityRank } from "./commentSeverity.js";
import { agentLogBus, pushToTaskBuffer, clearTaskEventBuffer } from "../agents/agentEventBus.js";
import { evaluateExistingReviewTask } from "./reviewRetriggerGuard.js";
import { processReviewStderrLine } from "./reviewStderrEvents.js";
import { DeepReviewFailureError, runDeepReview, type DeepStageOutput, type DeepStageRecord, type DeepStageRequest } from "./deepReview.js";
import { AgentWorkerProtocolError, type WorkerOutputDiagnostics } from "../workspace/agentWorkerProtocol.js";
import { shouldSkipReviewPosting, selectRepliesToPost } from "./reviewPostingGate.js";
import { ConcurrencyDrainError, type ConcurrencyLease, type ConcurrencyTracker } from "../orchestrator/concurrencyTracker.js";
import type { TaskLifecycleCoordinator } from "../orchestrator/taskLifecycleCoordinator.js";
import { ProjectReconfigurationIncompatibleError } from "../domain/projectConfiguration.js";
import { isReviewBranchSelected } from "../domain/reviewRepository.js";
import { planSystemContext, prepareSystemContext, resolveSystemBranches, type SystemContextPlan } from "./systemContext/prepare.js";
import { summarizeSystemFeedback, type RepoFeedback } from "./systemContext/feedback.js";
import { loadCitationSources, verifySystemCitations, type CitationSources } from "./systemContext/citations.js";
import type { SystemMap } from "./systemContext/registry.js";

const log = getLogger("review-orchestrator");
const MAX_SUPERSEDED_REVIEW_RETRIES = 3;
const CLEAN_MERGE_REVIEW_SUMMARY =
  "Clean merge: this merge commit has no changes relative to the automatic merge of its parents, " +
  "so no review needs to be run.";

class ReviewCancelledError extends Error {}

class ReviewSupersededError extends Error {
  constructor(readonly latestDetails: ReviewChangeDetails) {
    super(`Review superseded by patchset ${latestDetails.currentPatchset}`);
  }
}

/** The change closed or moved on before the deep review's final stage. */
class DeepReviewStaleError extends Error {
  constructor(readonly latestDetails: ReviewChangeDetails) {
    super(`Deep review stopped before its final stage: change is ${latestDetails.status} at patchset ${latestDetails.currentPatchset}`);
  }
}

function workerOutputDiagnostics(error: unknown): WorkerOutputDiagnostics | undefined {
  const errors = error instanceof DeepReviewFailureError ? error.stageErrors : [error];
  for (let index = errors.length - 1; index >= 0; index--) {
    const stageError = errors[index];
    if (stageError instanceof AgentWorkerProtocolError) return stageError.diagnostics;
  }
  return undefined;
}

/**
 * Paths that accept inline comments. A merge carries the provider's authoritative list, even
 * when empty; an empty regular diff (e.g. a transient fetch failure) falls back to no filtering.
 */
function allowedCommentFiles(diff: ReviewChangeDiff): ReadonlySet<string> | undefined {
  if (diff.merge !== undefined) return new Set(diff.merge.commentableFiles);
  return diff.files.length > 0 ? new Set(diff.files.map((f) => f.path)) : undefined;
}

function referencedExternalFindings(
  references: NonNullable<ReviewAgentResult["existingThreadFindings"]>,
  threads: readonly ReviewDiscussionThread[],
  details: ReviewChangeDetails,
  kind: "github" | "gitlab",
): Array<{ comment: InlineReviewComment; url: string | null }> {
  const eligible = threads.filter((thread) => !thread.resolved && thread.comments[0] !== undefined && !thread.comments[0].isOwn).slice(0, 100);
  const byId = new Map(eligible.map((thread) => [thread.threadId, thread]));
  const seen = new Set<string>();
  return references.map(({ threadId, severity }) => {
    const thread = byId.get(threadId);
    if (thread === undefined || seen.has(threadId)) throw new Error(`Invalid existing review thread reference: ${threadId}`);
    seen.add(threadId);
    const first = thread.comments[0]!;
    let url: string | null = null;
    if (first.url !== undefined) {
      try {
        const base = new URL(details.url);
        const candidate = new URL(first.url, base);
        const anchor = kind === "github" ? /^#discussion_r\d+$/ : /^#note_\d+$/;
        if (["https:", "http:"].includes(candidate.protocol) && candidate.origin === base.origin &&
            candidate.pathname === base.pathname && !candidate.search && !candidate.username && !candidate.password &&
            anchor.test(candidate.hash)) {
          url = candidate.href;
        } else {
          log.warn({ threadId }, "discarding invalid existing review thread URL");
        }
      } catch {
        log.warn({ threadId }, "discarding invalid existing review thread URL");
      }
    }
    return {
      comment: { file: thread.file ?? "Review discussion", line: thread.line ?? 0, message: `${first.author}: ${first.message}`, severity },
      url,
    };
  });
}

export function buildReviewSystemPrompt(
  systemPrompt: string,
  reviewProviderKind: string,
  agentProvider: string,
): string {
  return agentProvider === "copilot" || agentProvider === "claude" || agentProvider === "codex" || agentProvider === "gemini" || agentProvider === "opencode" || agentProvider === "cursor"
    ? systemPrompt
    : appendReviewOutputContract(systemPrompt, reviewProviderKind);
}

export interface ReviewOrchestratorDeps {
  stateStore: Pick<
    StateStore,
    | "createReviewTask"
    | "getTask"
    | "getTaskByTicketId"
    | "transition"
    | "setReviewedPatchset"
    | "setFailureReason"
    | "startAgentCycle"
    | "saveAgentCycle"
    | "getAgentCycles"
    | "findProjectsByReviewTarget"
    | "getProjectById"
    | "updateExternalChangeId"
    | "findReviewedCodeReviewTask"
    | "getPostedReviewCommentHashes"
    | "getPostedReviewComments"
    | "markReviewCommentsPosted"
      | "markReviewCommentResolved"
    | "getHandledThreadReplyHashes"
    | "markThreadReplyPosted"
  > & {
    getProjectReviewConfig(projectId: ProjectRecord["id"]): Promise<ProjectReviewConfig | null>;
    getReviewFindingOutcomes?: StateStore["getReviewFindingOutcomes"];
  };
  reviewProvider: ReviewProvider;
  /** Gerrit integration ID — used to look up the project via the review_target table. */
  integrationId: string;
  /** Workspace runner — the review always runs in a Docker container. */
  workspaceRunner: WorkspaceRunner;
  /** Build the git clone URL and optional SSH key paths for the change's repository. */
  buildCloneTarget: (details: ReviewChangeDetails) => { cloneUrl: string; sshKeyPath: string | null; sshAgentPubKeyPath?: string | null; sshKnownHostsPath: string | null };
  /**
   * Repository keys discovered on the review integration. Review projects with system context
   * enabled clone the ones sharing the reviewed repository's namespace as read-only context.
   */
  listSystemRepositories?: (() => Promise<string[]>) | undefined;
  /** Branches of a repository; system context repositories are cloned on the change's target branch when they have it. */
  listSystemBranches?: ((repoKey: string) => Promise<readonly string[]>) | undefined;
  /** Apply a provider-specific patchset onto the cloned workspace (e.g. Gerrit `refs/changes/…`). Omit for GitLab MR branches. */
  applyPatchset?: (handle: WorkspaceHandle, details: ReviewChangeDetails, signal?: AbortSignal) => Promise<void>;
  /** Source label persisted on review tasks, typically `<provider>:<integrationId>`. */
  sourceLabel?: string | undefined;
  /**
   * Per-project adapter+model+token resolver, invoked in `runReview()` once the task's
   * own VE project is known. This orchestrator instance is shared across every
   * project matching a given review integration (see `startReviewTask`), so model
   * and token selection MUST happen per-task here rather than once at construction
   * time. Returning `null` fails the task; review execution never falls back to
   * an agent belonging to another project.
   */
  resolveAgentForProject: (project: ProjectRecord) => Promise<{
    adapter: AgentAdapter;
    concurrency: import("../orchestrator/concurrencyTracker.js").ConcurrencyLimits;
    reviewStrategy: import("../interfaces.js").ReviewStrategy;
    /** `deep` runs the staged pipeline; absent means a standard single run. */
    reviewDepth?: import("../interfaces.js").ReviewDepth | undefined;
    /** Resolve current MCP permissions and headers just before each sandbox launch. */
    resolveMcpServers?: (() => Promise<import("../domain/mcpServers.js").ResolvedMcpServer[]>) | undefined;
    /** Code-intelligence tools prepared in each review sandbox; absent means none. */
    reviewCodeTools?: readonly import("../interfaces.js").ReviewCodeTool[] | undefined;
    model: string | undefined;
    token: string;
    systemPrompt: string;
    instructionsPrompt: string;
    providerOptions?: Record<string, unknown> | undefined;
    aiderBackend?: string | undefined;
    aiderApiBase?: string | undefined;
    openCodeProvider?: string | undefined;
    openCodeApiBase?: string | undefined;
  } | null>;
  /** Maximum number of inline comments posted per review pass. Defaults to 20. */
  maxReviewComments?: number | undefined;
  /** Maximum number of discussion-thread replies posted per review pass. Defaults to 20. */
  maxReviewReplies?: number | undefined;
  /** Minimum severity for a comment to be posted inline. Defaults to "info". */
  reviewMinSeverity?: string | undefined;
  /** Host-side deadline for one review-agent execution. */
  agentTimeoutMs?: number | undefined;
  /** Sandbox image for review runs. Defaults to the agent image built into the runner. */
  agentContainerImage?: string | undefined;
  concurrencyTracker?: Pick<ConcurrencyTracker, "acquireWhenAvailable" | "release"> | undefined;
  lifecycleCoordinator?: TaskLifecycleCoordinator | undefined;
  agentAdapter?: AgentAdapter | undefined;
}

export interface StartReviewInput {
  changeId: ExternalChangeId;
  patchset?: number;
  project?: string;
  subject?: string;
  ownerAccountId?: string;
  /**
   * Manual trigger flag. When true, a fresh review is launched even if VE has
   * already reviewed the current patchset (e.g. a human removed VE then re-added
   * it as a reviewer). Automatic triggers (stream backfill, polling-loop
   * discovery, webhook re-deliveries) omit this so they never double-review an
   * already-reviewed patchset.
   */
  force?: boolean;
  /** Identifies whether the trigger came from a revision or a reviewer assignment. */
  triggerCause?: ReviewTriggerCause | undefined;
  /**
   * Restricts the trigger to these VE projects. Project-scoped discovery
   * (polling) sets this so one binding's discovery never starts reviews for
   * another binding that shares the repository.
   */
  projectIds?: readonly string[] | undefined;
}

/**
 * ReviewOrchestrator drives the code-review lifecycle for a single change:
 *
 *   REVIEW_PENDING → REVIEW_RUNNING → REVIEW_COMMENTING
 *                  → REVIEW_WATCHING (if change is still open)
 *                  → REVIEW_DONE     (if merged / abandoned)
 *
 * It is intentionally agnostic of the concrete review backend (Gerrit, GitLab,
 * GitHub) and of the way the agent is executed (local CLI, Docker container,
 * remote service): both are injected as `reviewProvider` and `agent`.
 */
export class ReviewOrchestrator {
  constructor(private readonly deps: ReviewOrchestratorDeps) {}

  /**
   * Entry point used by the webhook handler. Idempotent per project: if an
   * active task already exists for a (project, change, patchset) triple, that
   * task is returned unchanged.
   *
   * Returns an array of tasks — one per VE project that covers this change.
   * Returns an empty array when the change cannot be reviewed (not OPEN, no
   * matching project, …).
   */
  async startReviewTask(input: StartReviewInput): Promise<Task[]> {
    const details = await this.deps.reviewProvider.getChangeDetails(input.changeId);
    if (details.status !== "OPEN") {
      log.info(
        { changeId: input.changeId, status: details.status, branch: details.targetBranch },
        "skipping review: change is not OPEN"
      );
      return [];
    }

    // Cross-instance duplicate-review guard. VE's local dedup state (task rows,
    // posted_review_comments) is empty on a fresh instance, so the per-task
    // guards below cannot tell that a *previous* instance already reviewed this
    // change. Ask the review server whether the VE account has already posted a
    // review on the current patchset — the authoritative cross-instance signal.
    // Only automatic triggers are gated; a manual reviewer re-add (input.force)
    // still re-reviews an already-reviewed patchset.
    if (input.force !== true && this.deps.reviewProvider.hasReviewedCurrentPatchset) {
      let reviewedOnServer = false;
      try {
        reviewedOnServer = await this.deps.reviewProvider.hasReviewedCurrentPatchset(input.changeId);
      } catch (err) {
        log.warn(
          { changeId: input.changeId, err },
          "hasReviewedCurrentPatchset check failed — proceeding with review"
        );
      }
      if (reviewedOnServer) {
        log.info(
          { changeId: input.changeId, patchset: details.currentPatchset, branch: details.targetBranch },
          "VE already reviewed the current patchset on the review server — skipping automatic re-trigger"
        );
        return [];
      }
    }

    const targetProjects = await this.deps.stateStore.findProjectsByReviewTarget(
      this.deps.integrationId,
      details.project
    );
    const projectScope = input.projectIds ? new Set(input.projectIds) : undefined;
    const projects = projectScope
      ? targetProjects.filter((project) => projectScope.has(project.id))
      : targetProjects;
    if (projects.length === 0) {
      log.info(
        {
          changeId: input.changeId,
          integrationId: this.deps.integrationId,
          gerritProject: details.project,
          branch: details.targetBranch,
        },
        "skipping review: no VE project configured for this review target"
      );
      return [];
    }

    const sourceLabel = this.deps.sourceLabel ?? this.deps.reviewProvider.kind;
    const tasks: Task[] = [];
    const projectReviewConfigStore = this.deps.stateStore;
    const triggerCause = input.triggerCause ?? (input.force === true ? "reviewer-assigned" : "revision");
    const configuredProjects: Array<{
      project: ProjectRecord;
      reviewConfig: import("../interfaces.js").ProjectReviewConfig;
    }> = [];

    for (const project of projects) {
      const reviewConfig = await projectReviewConfigStore.getProjectReviewConfig(project.id);
      if (reviewConfig === null) {
        log.warn({ projectId: project.id, changeId: input.changeId }, "skipping review project without review configuration");
        continue;
      }
      if (!isReviewBranchSelected(reviewConfig.branches, details.targetBranch)) {
        log.info(
          {
            projectId: project.id,
            changeId: input.changeId,
            branch: details.targetBranch,
            selectedBranches: reviewConfig.branches,
          },
          "skipping review: target branch is not selected for this review project"
        );
        continue;
      }
      configuredProjects.push({ project, reviewConfig });
    }

    const reviewerProbe = this.deps.reviewProvider.isReviewer?.bind(this.deps.reviewProvider);
    const assignmentProbeAvailable = reviewerProbe !== undefined;
    const manualAssignmentByProject = new Map<string, boolean>();
    if (assignmentProbeAvailable && triggerCause !== "reviewer-assigned") {
      for (const { project, reviewConfig } of configuredProjects) {
        if ((reviewConfig.assignmentMode ?? "manual") !== "manual") continue;
        try {
          manualAssignmentByProject.set(
            project.id,
            await reviewerProbe(input.changeId),
          );
        } catch (err) {
          log.warn({ projectId: project.id, changeId: input.changeId, err }, "initial reviewer assignment check failed");
          manualAssignmentByProject.set(project.id, false);
        }
      }
    }
    let automaticAssignmentChecked = false;
    let automaticAssignment = false;

    for (const { project, reviewConfig } of configuredProjects) {

      const assignmentMode = reviewConfig.assignmentMode ?? "manual";
      if (assignmentMode === "automatic" && triggerCause === "backfill") {
        log.debug(
          { projectId: project.id, changeId: input.changeId },
          "skipping automatic review project during assignment backfill",
        );
        continue;
      }

      if (assignmentMode === "automatic") {
        if (typeof this.deps.reviewProvider.ensureReviewerAssignment !== "function") {
          log.warn(
            { projectId: project.id, changeId: input.changeId },
            "skipping automatic review project because the provider cannot assign reviewers",
          );
          continue;
        }
        // A successful provider-native ensure operation is the assignment
        // contract. A second read is both redundant and racy on APIs with
        // eventual consistency (notably GitHub requested_reviewers).
        if (!automaticAssignmentChecked) {
          automaticAssignmentChecked = true;
          try {
            automaticAssignment = await this.deps.reviewProvider.ensureReviewerAssignment(input.changeId);
          } catch (err) {
            log.warn(
              { projectId: project.id, changeId: input.changeId, branch: details.targetBranch, triggerCause, err },
              "automatic reviewer assignment failed — skipping review",
            );
            automaticAssignment = false;
          }
        }
        if (!automaticAssignment) {
          log.debug(
            { projectId: project.id, changeId: input.changeId },
            "provider could not ensure reviewer assignment — skipping automatic review",
          );
          continue;
        }
      } else if (triggerCause !== "reviewer-assigned" && assignmentProbeAvailable) {
        if (manualAssignmentByProject.get(project.id) !== true) {
          log.warn(
            { projectId: project.id, changeId: input.changeId, branch: details.targetBranch, assignmentMode },
            "manual review project was not assigned to VE before this trigger — skipping",
          );
          continue;
        }
      }

      const projectLease = await this.deps.lifecycleCoordinator?.acquireProjectStart(project.id);
      if (projectLease === null) continue;
      try {
      // Per-project ticketId prevents collisions when multiple projects cover the same change.
      const ticketId = makeTicketId(`${sourceLabel}:${details.changeNumber}:${project.id}`);

      const existing = await this.deps.stateStore.getTaskByTicketId(ticketId);
      if (existing && existing.taskType === "code-review") {
        // Duplicate-review guard: decide whether to skip this trigger, reuse
        // the existing task, re-queue it for the new patchset, or fall
        // through to create a fresh task. See evaluateExistingReviewTask for
        // the full rationale (duplicate-review bug seen when a project is
        // "resynced" — automatic triggers must never re-review a patchset VE
        // has already reviewed; only a manual `force` bypasses that guard).
        const action = evaluateExistingReviewTask({
          existingState: existing.state,
          reviewedPatchset: existing.reviewedPatchset,
          existingCurrentPatchset: existing.currentPatchset,
          detailsCurrentPatchset: details.currentPatchset,
          force: input.force === true,
        });

        if (action === "requeue-new-patchset" || action === "await-in-flight-new-patchset") {
          // Always update the stored patchset number for admin-UI bookkeeping.
          if (existing.externalChangeId !== null) {
            await this.deps.stateStore.updateExternalChangeId(
              existing.taskId,
              existing.externalChangeId,
              details.currentPatchset,
              details.url
            );
          }
        }

        switch (action) {
          case "skip-already-reviewed":
            log.info(
              { taskId: existing.taskId, patchset: details.currentPatchset, state: existing.state },
              "patchset already reviewed — skipping automatic re-trigger"
            );
            continue;
          case "reuse-manual-retrigger":
            log.info(
              { taskId: existing.taskId, patchset: details.currentPatchset },
              "manual re-trigger — re-running review on current patchset"
            );
            tasks.push(existing);
            continue;
          case "skip-watching":
            // We already reviewed this patchset and are watching for a new one.
            // Do NOT push to tasks — a second runReview call on the same patchset
            // triggers a redundant agent run, a spurious `submitReview` call, and
            // the 422 "Line could not be resolved" / race-condition failures we've seen.
            log.debug(
              { taskId: existing.taskId, patchset: existing.currentPatchset },
              "review already completed for patchset — skipping re-trigger"
            );
            continue;
          case "skip-in-flight":
            // Review is actively in flight — skip to avoid a concurrent second pass.
            log.debug(
              { taskId: existing.taskId, state: existing.state, changeId: input.changeId },
              "review already in flight — skipping duplicate trigger"
            );
            continue;
          case "reuse-pending":
            // REVIEW_PENDING with same patchset: task was created (or manually reset)
            // but runReview has not yet run. Push so the caller will run it.
            tasks.push(existing);
            continue;
          case "requeue-new-patchset":
            // Previous review completed — re-queue for a fresh review pass.
            log.info(
              { taskId: existing.taskId, oldPatchset: existing.currentPatchset, newPatchset: details.currentPatchset },
              "new patchset on watched change — re-triggering review"
            );
            tasks.push({ ...existing, currentPatchset: details.currentPatchset });
            continue;
          case "await-in-flight-new-patchset":
            // A run is already in flight. runReview fetches fresh details from
            // the review provider, so the new patchset will be picked up
            // naturally. No second trigger needed.
            continue;
          case "fallthrough":
            // Terminal existing task that is NOT a duplicate of an
            // already-reviewed patchset (e.g. REVIEW_FAILED retry, or a manual
            // force on a change whose prior review is DONE): fall through to
            // create a fresh review task.
            break;
        }
      }

      // Secondary guard: when the integration was deleted and recreated with a
      // new UUID, getTaskByTicketId returns null (the ticketId changed), but a
      // prior task may have already reviewed this patchset for this change+project.
      // Automatic triggers (force !== true) must not create a duplicate in that case.
      if (existing === null && input.force !== true) {
        const priorReviewed = await this.deps.stateStore.findReviewedCodeReviewTask(
          input.changeId, project.id
        );
        if (priorReviewed !== null && priorReviewed.reviewedPatchset === details.currentPatchset) {
          log.info(
            { changeId: input.changeId, patchset: details.currentPatchset, projectId: project.id, priorTaskId: priorReviewed.taskId },
            "patchset already reviewed by prior integration instance — skipping automatic re-trigger"
          );
          continue;
        }
      }

      const taskId = makeTaskId(`review-${details.changeNumber}-${randomUUID().slice(0, 8)}`);
      const task = await this.deps.stateStore.createReviewTask({
        taskId,
        ticketId,
        subject: details.subject,
        description: details.description,
        sourceLabel,
        changeId: input.changeId,
        patchset: details.currentPatchset,
        reviewUrl: details.url,
        displayId: String(details.changeNumber),
        projectId: project.id,
      });
      log.info({ taskId, changeId: input.changeId, patchset: details.currentPatchset, projectId: project.id }, "code-review task created");
      tasks.push({ ...task, projectId: project.id });
      } finally {
        projectLease?.release();
      }
    }

    return tasks;
  }

  /**
   * Run a single review pass against the given task. Performs the full
   * REVIEW_PENDING → ... → REVIEW_WATCHING / REVIEW_DONE transition.
   */
  async runReview(taskId: TaskId, options?: { force?: boolean }): Promise<void> {
    await this.runCoordinatedReview(taskId, options, false);
  }

  /** Recover an active code-review task after the host process restarts. */
  async recoverReview(taskId: TaskId): Promise<void> {
    const task = await this.deps.stateStore.getTask(taskId);
    if (!task) throw new Error(`Review task not found: ${taskId}`);
    if (task.taskType !== "code-review") {
      throw new Error(`Task ${taskId} is not a code-review task`);
    }

    if (task.state === "REVIEW_PENDING") {
      await this.runReview(taskId);
      return;
    }
    if (task.state === "REVIEW_RUNNING") {
      await this.runCoordinatedReview(taskId, undefined, true);
      return;
    }
    if (task.state === "REVIEW_WATCHING") {
      return;
    }
    if (task.state !== "REVIEW_COMMENTING") {
      throw new Error(
        `recoverReview called on task in non-recoverable state: ${task.state} (taskId: ${taskId})`
      );
    }

    const cycles = await this.deps.stateStore.getAgentCycles(taskId);
    const currentCycle = cycles.find((cycle) => cycle.cycleNumber === task.cycleCount);
    const metadata = currentCycle?.result.metadata;
    const completedCurrentPatchset =
      currentCycle?.result.status === "success" &&
      metadata?.["reviewMode"] === true &&
      metadata["patchset"] === task.currentPatchset &&
      task.reviewedPatchset === task.currentPatchset;
    const completedClosedChange =
      currentCycle?.result.status === "success" &&
      metadata?.["reviewMode"] === true &&
      metadata["superseded"] === true &&
      metadata["analyzedPatchset"] === task.currentPatchset &&
      (metadata["changeStatus"] === "MERGED" || metadata["changeStatus"] === "ABANDONED");

    if (completedClosedChange) {
      await this.deps.stateStore.transition(taskId, "REVIEW_DONE");
      return;
    }

    if (!completedCurrentPatchset) {
      const remoteId = metadata?.["reviewPublicationId"];
      const reason =
        "Review interrupted during provider posting; remote effects may be partial and require a controlled retry" +
        (typeof remoteId === "string" ? ` (remote publication: ${remoteId})` : "");
      await this.deps.stateStore.setFailureReason(taskId, reason);
      await this.deps.stateStore.transition(taskId, "REVIEW_FAILED");
      return;
    }

    if (task.externalChangeId === null) {
      throw new Error(`Review task ${taskId} has no change id`);
    }
    const details = await this.deps.reviewProvider.getChangeDetails(task.externalChangeId);
    await this.deps.stateStore.transition(
      taskId,
      details.status === "OPEN" ? "REVIEW_WATCHING" : "REVIEW_DONE"
    );
  }

  private async runCoordinatedReview(
    taskId: TaskId,
    options: { force?: boolean } | undefined,
    resumeRunning: boolean,
  ): Promise<void> {
    if (this.deps.lifecycleCoordinator === undefined) {
      await this.runReviewPass(taskId, options, 0, resumeRunning);
      return;
    }
    await this.deps.lifecycleCoordinator.runTask(
      taskId,
      (signal) => this.runReviewPass(taskId, options, 0, resumeRunning, signal),
    );
  }

  private async runReviewPass(
    taskId: TaskId,
    options: { force?: boolean } | undefined,
    supersededRetries: number,
    resumeRunning: boolean,
    lifecycleSignal?: AbortSignal,
  ): Promise<void> {
    let task = await this.deps.stateStore.getTask(taskId);
    if (!task) throw new Error(`Review task not found: ${taskId}`);
    if (task.taskType !== "code-review") {
      throw new Error(`Task ${taskId} is not a code-review task`);
    }
    if (task.externalChangeId === null) {
      throw new Error(`Review task ${taskId} has no change id`);
    }
    const changeId = task.externalChangeId;

    // Guard against calling runReview on terminal or otherwise non-resumable
    // states (e.g. REVIEW_DONE, REVIEW_FAILED, FAILED). Attempting transitions
    // from these states would throw InvalidTransitionError from the state
    // machine and leave the task in a confusing error state.
    const VALID_ENTRY_STATES = new Set(["REVIEW_PENDING", "REVIEW_WATCHING", "REVIEW_RUNNING"]);
    if (TERMINAL_STATES.has(task.state) || !VALID_ENTRY_STATES.has(task.state)) {
      throw new Error(
        `runReview called on task in non-resumable state: ${task.state} (taskId: ${taskId})`
      );
    }

    if (task.state === "REVIEW_RUNNING" && !resumeRunning) {
      log.warn(
        { taskId },
        "runReview: task already REVIEW_RUNNING — skipping concurrent invocation"
      );
      return;
    }

    if (task.state === "REVIEW_WATCHING" || task.state === "REVIEW_PENDING") {
      try {
        task = await this.deps.stateStore.transition(taskId, "REVIEW_RUNNING", {}, task.state);
      } catch (err: unknown) {
        const current = await this.deps.stateStore.getTask(taskId);
        if (
          err instanceof Error &&
          err.message.startsWith("Task state changed concurrently:") &&
          current !== null &&
          current.state !== task.state
        ) {
          log.info({ taskId, state: current.state }, "review execution already claimed by another invocation");
          return;
        }
        throw err;
      }
    }

    const runningResult = {
      status: "running" as const,
      modifiedFiles: [],
      summary: "",
      agentLogs: "",
      metadata: { reviewMode: true },
    };
    let cycleNumber: number;
    try {
      const currentCycle = resumeRunning && task.cycleCount > 0
        ? (await this.deps.stateStore.getAgentCycles(taskId)).find(
            (cycle) => cycle.cycleNumber === task.cycleCount && cycle.result.status === "running"
          )
        : undefined;
      cycleNumber = currentCycle?.cycleNumber
        ?? await this.deps.stateStore.startAgentCycle(taskId, runningResult);
      if (currentCycle !== undefined) {
        await this.deps.stateStore.saveAgentCycle(taskId, cycleNumber, runningResult);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to allocate review cycle";
      await this.deps.stateStore.setFailureReason(taskId, message);
      await this.deps.stateStore.transition(taskId, "REVIEW_FAILED");
      throw err;
    }

    // Collected agent log events for persistence.
    const collectedEvents: AgentLogEvent[] = [];

    const emitReviewEvent = (type: string, data: Record<string, unknown> = {}): void => {
      const event: AgentLogEvent = {
        type,
        timestamp: new Date().toISOString(),
        data,
        taskId,
        cycleNumber,
      };
      collectedEvents.push(event);
      pushToTaskBuffer(event);
      agentLogBus.emit("event", event);
    };

    const timeoutMs = this.deps.agentTimeoutMs ?? 3_600_000;
    const timeoutError = new Error(`Review timed out after ${timeoutMs}ms`);
    const deadlineController = new AbortController();
    const cancelForLifecycle = (): void => {
      deadlineController.abort(lifecycleSignal?.reason ?? new Error(`Review task ${taskId} was cancelled`));
    };
    lifecycleSignal?.addEventListener("abort", cancelForLifecycle, { once: true });
    if (lifecycleSignal?.aborted === true) cancelForLifecycle();
    // One deadline per pass: pausing keeps the remaining time instead of resetting it.
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineRemainingMs = timeoutMs;
    let deadlineResumedAt = 0;
    const startDeadline = (): void => {
      if (deadlineTimer !== undefined || deadlineController.signal.aborted) return;
      deadlineResumedAt = Date.now();
      deadlineTimer = setTimeout(() => deadlineController.abort(timeoutError), Math.max(0, deadlineRemainingMs));
    };
    const pauseDeadline = (): void => {
      if (deadlineTimer === undefined) return;
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
      deadlineRemainingMs -= Date.now() - deadlineResumedAt;
    };
    const clearDeadline = (): void => {
      pauseDeadline();
      lifecycleSignal?.removeEventListener("abort", cancelForLifecycle);
    };
    const withinDeadline = <T>(operation: Promise<T>): Promise<T> =>
      this.withAbortSignal(operation, deadlineController.signal, timeoutError);
    startDeadline();
    let cycleLease: ConcurrencyLease | undefined;
    let reviewPublicationId: string | undefined;
    /** Deep-review cycle metadata; the stage records fill in as stages finish. */
    let deepMetadata: { reviewDepth: "deep"; stages: DeepStageRecord[] } | undefined;

    try {
      const project = task.projectId
        ? await withinDeadline(this.deps.stateStore.getProjectById(task.projectId))
        : null;
      if (!project) {
        throw new Error(
          `No VE project linked to review task "${taskId}". ` +
          `Ensure startReviewTask was called before runReview.`
        );
      }

      const projectAgentRuntime = await withinDeadline(this.deps.resolveAgentForProject(project));
      if (!projectAgentRuntime) {
        throw new Error(`No runnable review agent configured for project ${project.id}`);
      }

      if (this.deps.concurrencyTracker !== undefined) {
        const lifecycleCanCancelQueue = lifecycleSignal !== undefined;
        if (lifecycleCanCancelQueue) pauseDeadline();
        cycleLease = await this.awaitSignalAware(
          this.deps.concurrencyTracker.acquireWhenAvailable(
            project.id,
            project.agentId,
            deadlineController.signal,
            taskId,
            task.createdAt.getTime(),
            projectAgentRuntime.concurrency,
          ),
          deadlineController.signal,
          timeoutError,
        );
        if (lifecycleCanCancelQueue) startDeadline();
        await withinDeadline(this.assertReviewStillActive(taskId));
      }

      emitReviewEvent("review.started", { changeId, patchset: task.currentPatchset, cycleNumber });

      const details = await withinDeadline(
        this.deps.reviewProvider.getChangeDetails(changeId, deadlineController.signal)
      );
      const diff = await withinDeadline(
        this.deps.reviewProvider.getChangeDiff(changeId, details.currentPatchset, deadlineController.signal)
      );

      const reviewConfig = await withinDeadline(
        this.deps.stateStore.getProjectReviewConfig(project.id)
      );
      if (reviewConfig === null) {
        throw new ProjectReconfigurationIncompatibleError(
          `Review configuration was removed from project ${project.id} while task ${taskId} was active. Manual retry is required.`,
        );
      }
      if (!reviewConfig.repos.includes(details.project)) {
        throw new ProjectReconfigurationIncompatibleError(
          `Review repository ${details.project} was removed from project ${project.id} while task ${taskId} was active. Manual retry is required.`,
        );
      }

      // Resolve the adapter/model/token to use for this project. This orchestrator instance
      // may be shared across several projects (one per review integration), so the
      // per-project agent must be resolved here — per task — rather than once when
      // the orchestrator was built. A missing runtime is fatal for this task.
      const { name: engine } = projectAgentRuntime.adapter;
      if (reviewConfig.systemContext?.enabled === true && (engine === "aider" || engine === "goose")) {
        throw new Error(`${engine} cannot read system context files; choose a review engine with file-read tools or disable system context`);
      }
      const reviewInstructions = projectAgentRuntime.instructionsPrompt;
      const reviewSystemPrompt = buildReviewSystemPrompt(
        projectAgentRuntime.systemPrompt,
        this.deps.reviewProvider.kind,
        engine,
      );

      const { cloneUrl, sshKeyPath, sshAgentPubKeyPath, sshKnownHostsPath } = this.deps.buildCloneTarget(details);
      const cloneTarget: ProjectPushTargetRecord = {
        id: -1,
        projectId: project.id,
        integrationId: this.deps.integrationId,
        repoKey: details.project,
        cloneUrl,
        targetBranch: details.targetBranch,
        role: "primary",
        commitOrder: 1,
        localPath: ".",
        sshKeyPath,
        ...(sshAgentPubKeyPath != null ? { sshAgentPubKeyPath } : {}),
        reviewerEmails: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const systemContext = await withinDeadline(this.planSystemContext(reviewConfig, details, diff, project.id));

      // Feed comments VE already posted on this change back into the
      // prompt so the agent does not re-raise points it has already made.
      const hostedReview = this.deps.reviewProvider.kind === "github" || this.deps.reviewProvider.kind === "gitlab";
      const priorComments = (await withinDeadline(this.deps.stateStore.getPostedReviewComments(taskId)))
        .filter((comment) => !hostedReview || !comment.resolved);

      // Fetch open human discussion threads so the agent can reply. Guarded:
      // providers without thread support skip this entirely. A thread is
      // eligible when it is unresolved, has at least one human (non-own)
      // comment, and the latest human message has not already been answered
      // (tracked by the reply ledger).
      const threadById = new Map<string, { thread: ReviewDiscussionThread; handledHash: string }>();
      const eligibleThreads: ReviewDiscussionThread[] = [];
      let priorReviewThreads: ReviewDiscussionThread[] = [];
      const threadsSupported =
        typeof this.deps.reviewProvider.getDiscussionThreads === "function" &&
        typeof this.deps.reviewProvider.postThreadReply === "function";
      if (threadsSupported && this.deps.reviewProvider.getDiscussionThreads !== undefined) {
        try {
          const handledHashes = await withinDeadline(this.deps.stateStore.getHandledThreadReplyHashes(taskId));
          const allThreads = await withinDeadline(
            this.deps.reviewProvider.getDiscussionThreads(changeId, deadlineController.signal)
          );
          priorReviewThreads = allThreads;
          for (const thread of allThreads) {
            if (thread.resolved) continue;
            const lastHuman = [...thread.comments].reverse().find((c) => !c.isOwn);
            if (lastHuman === undefined) continue;
            const handledHash = computeThreadReplyHash({
              threadId: thread.threadId,
              author: lastHuman.author,
              message: lastHuman.message,
            });
            if (handledHashes.has(handledHash)) continue;
            eligibleThreads.push(thread);
            threadById.set(thread.threadId, { thread, handledHash });
          }
        } catch (err) {
          if (deadlineController.signal.aborted) throw timeoutError;
          log.warn({ err, taskId }, "failed to fetch discussion threads; continuing without replies");
        }
      }

      // On a re-review, surface what changed since the patchset VE last
      // reviewed so the agent focuses new findings on the delta. Guarded:
      // providers without inter-patchset diff support skip this entirely, and
      // empty deltas are dropped by the prompt builder. A merge's tip-to-tip
      // delta would reintroduce the merged branch, so merges skip it.
      let sinceLastReview: SinceLastReviewDelta | undefined;
      const previousReviewed = task.reviewedPatchset;
      if (
        diff.merge === undefined &&
        previousReviewed !== null &&
        previousReviewed !== details.currentPatchset &&
        typeof this.deps.reviewProvider.getInterPatchsetDiff === "function"
      ) {
        try {
          const deltaDiff = await this.deps.reviewProvider.getInterPatchsetDiff(
            details,
            previousReviewed,
            details.currentPatchset,
            deadlineController.signal,
          );
          sinceLastReview = {
            fromPatchset: previousReviewed,
            toPatchset: details.currentPatchset,
            diff: deltaDiff,
          };
        } catch (err) {
          log.warn(
            { err, taskId, fromPatchset: previousReviewed, toPatchset: details.currentPatchset },
            "failed to compute inter-patchset delta; continuing with full diff only"
          );
        }
      }

      // Archive a result made stale by a closed change (returns true) or a
      // newer patchset (throws ReviewSupersededError) without side effects.
      const discardStaleResult = async (latestDetails: ReviewChangeDetails, rawOutput: string): Promise<boolean> => {
        if (latestDetails.status !== "OPEN") {
          await this.assertReviewStillActive(taskId);
          emitReviewEvent("review.closed", {
            analyzedPatchset: details.currentPatchset,
            status: latestDetails.status,
          });
          await this.deps.stateStore.saveAgentCycle(taskId, cycleNumber, {
            status: "success",
            modifiedFiles: [],
            summary: `Review result discarded because the change became ${latestDetails.status}`,
            agentLogs: rawOutput,
            agentEvents: collectedEvents,
            metadata: {
              reviewMode: true,
              superseded: true,
              analyzedPatchset: details.currentPatchset,
              changeStatus: latestDetails.status,
              ...deepMetadata,
            },
          });
          clearTaskEventBuffer(taskId);
          await this.deps.stateStore.transition(taskId, "REVIEW_COMMENTING");
          await this.deps.stateStore.transition(taskId, "REVIEW_DONE");
          return true;
        }
        if (latestDetails.currentPatchset !== details.currentPatchset) {
          if (supersededRetries >= MAX_SUPERSEDED_REVIEW_RETRIES) {
            throw new Error(
              `Review superseded more than ${MAX_SUPERSEDED_REVIEW_RETRIES} times; latest patchset is ${latestDetails.currentPatchset}`
            );
          }
          emitReviewEvent("review.superseded", {
            analyzedPatchset: details.currentPatchset,
            latestPatchset: latestDetails.currentPatchset,
          });
          await this.deps.stateStore.saveAgentCycle(taskId, cycleNumber, {
            status: "success",
            modifiedFiles: [],
            summary: `Review result discarded because patchset ${latestDetails.currentPatchset} replaced ${details.currentPatchset}`,
            agentLogs: rawOutput,
            agentEvents: collectedEvents,
            metadata: {
              reviewMode: true,
              superseded: true,
              analyzedPatchset: details.currentPatchset,
              latestPatchset: latestDetails.currentPatchset,
              ...deepMetadata,
            },
          });
          clearTaskEventBuffer(taskId);
          throw new ReviewSupersededError(latestDetails);
        }
        return false;
      };

      // A clean merge changes nothing beyond already-reviewed commits, so no agent runs.
      const cleanMerge = !hostedReview && diff.merge !== undefined && diff.files.length === 0;
      let rawOutput: string;
      let result: ReviewAgentResult;
      let citationSources: CitationSources | undefined;
      if (cleanMerge) {
        if (cycleLease !== undefined) {
          this.deps.concurrencyTracker?.release(cycleLease);
          cycleLease = undefined;
        }
        emitReviewEvent("review.agent_skipped", { reason: "clean_merge", patchset: details.currentPatchset });
        rawOutput = "";
        result = { comments: [], summary: CLEAN_MERGE_REVIEW_SUMMARY, score: 0, replies: [] };
      } else {
        // `finding` context serves deep-review finding stages: no discussion
        // threads and no reassessment. `full` is the standard single pass.
        let repositoryHistory: string | undefined;
        // System context is prepared once on the seed workspace; deep-review forks copy it.
        let systemPromptSection = "";
        let preparedSystemMap: SystemMap | undefined;
        let systemIndexWritten = false;
        const buildPassPrompt = (instructionsPrompt: string, context: DeepStageRequest["context"]): ReturnType<typeof buildReviewPrompt> =>
          buildReviewPrompt({
            details,
            diff,
            instructionsPrompt,
            ...(priorComments.length > 0
              ? {
                  priorComments: priorComments.map((c) => ({
                    ...(hostedReview ? { id: c.id } : {}),
                    file: c.file,
                    line: c.line,
                    message: c.message,
                  })),
                  reassessPriorFindings: context === "full" && hostedReview,
                }
              : {}),
            ...(context === "full" && eligibleThreads.length > 0 ? { discussionThreads: eligibleThreads } : {}),
            ...(sinceLastReview !== undefined ? { sinceLastReview } : {}),
            ...(repositoryHistory !== undefined ? { repositoryHistory } : {}),
          });
        const deepReview = projectAgentRuntime.reviewDepth === "deep";

        if (this.deps.workspaceRunner.prepareProjectWorkspace === undefined) {
          throw new Error(
            "workspaceRunner does not support prepareProjectWorkspace — cannot clone repository for review."
          );
        }

        if (this.deps.workspaceRunner.runReviewInDocker === undefined) {
          throw new Error(
            "workspaceRunner does not support runReviewInDocker — Docker review execution is required."
          );
        }
        if (deepReview && this.deps.workspaceRunner.forkReviewWorkspace === undefined) {
          throw new Error(
            "workspaceRunner does not support forkReviewWorkspace — deep review requires forked review workspaces."
          );
        }
        const prepareProjectWorkspace = this.deps.workspaceRunner.prepareProjectWorkspace.bind(this.deps.workspaceRunner);
        const runReviewInDocker = this.deps.workspaceRunner.runReviewInDocker.bind(this.deps.workspaceRunner);

        const reviewCodeTools = projectAgentRuntime.reviewCodeTools ?? [];
        const runAgentIn = async (
          reviewHandle: WorkspaceHandle,
          { prompt, attachments: promptAttachments }: ReturnType<typeof buildReviewPrompt>,
          eventTags?: Record<string, unknown>,
        ): Promise<string> => {
          const stderrLineBuffer = { partial: "" };
          const mcpServers = projectAgentRuntime.resolveMcpServers === undefined
            ? []
            : await withinDeadline(projectAgentRuntime.resolveMcpServers());
          deadlineController.signal.throwIfAborted();
          const reviewResult = await this.awaitSignalAware(runReviewInDocker(reviewHandle, {
            projectId: project.id,
            reviewStrategy: projectAgentRuntime.reviewStrategy,
            changeId,
            revisionNumber: details.changeNumber,
            patchset: details.currentPatchset,
            targetBranch: details.targetBranch,
            repositoryName: details.project,
            prompt: prompt + systemPromptSection,
            ...(promptAttachments.length > 0 ? { attachments: promptAttachments } : {}),
            systemPrompt: reviewSystemPrompt,
            reviewOutputSchema: getReviewOutputJsonSchema(this.deps.reviewProvider.kind, eventTags?.["stageId"] === "rank"),
            agentToken: projectAgentRuntime.token,
            model: projectAgentRuntime.model,
            abortSignal: deadlineController.signal,
            ...(projectAgentRuntime.providerOptions !== undefined && Object.keys(projectAgentRuntime.providerOptions).length > 0
              ? { providerOptions: projectAgentRuntime.providerOptions }
              : {}),
            agentAdapter: projectAgentRuntime.adapter,
            ...(this.deps.agentContainerImage !== undefined
              ? { containerImage: this.deps.agentContainerImage }
              : {}),
            ...(projectAgentRuntime.aiderBackend !== undefined ? { aiderBackend: projectAgentRuntime.aiderBackend } : {}),
            ...(projectAgentRuntime.aiderApiBase !== undefined ? { aiderApiBase: projectAgentRuntime.aiderApiBase } : {}),
            ...(projectAgentRuntime.openCodeProvider !== undefined ? { openCodeProvider: projectAgentRuntime.openCodeProvider } : {}),
            ...(projectAgentRuntime.openCodeApiBase !== undefined ? { openCodeApiBase: projectAgentRuntime.openCodeApiBase } : {}),
            ...(project.skillSourcesJson !== "[]"
              ? { skillSourcesJson: project.skillSourcesJson }
              : {}),
            ...(mcpServers.length > 0 ? { mcpServers } : {}),
            ...(reviewCodeTools.length > 0 ? { reviewCodeTools } : {}),
            ...(systemIndexWritten ? { systemContext: true } : {}),
          }, {
            onStderrChunk: (chunk: string) => {
              stderrLineBuffer.partial += chunk;
              const lines = stderrLineBuffer.partial.split("\n");
              stderrLineBuffer.partial = lines.pop() ?? "";
              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                processReviewStderrLine(trimmed, taskId, cycleNumber, collectedEvents, eventTags);
              }
            },
          }), deadlineController.signal, timeoutError);
          if (stderrLineBuffer.partial.trim()) {
            processReviewStderrLine(stderrLineBuffer.partial.trim(), taskId, cycleNumber, collectedEvents, eventTags);
          }
          return reviewResult.rawOutput;
        };

        let handle: WorkspaceHandle | undefined;
        let deepResult: ReviewAgentResult | undefined;
        let staleDetails: ReviewChangeDetails | undefined;

        try {
          handle = await this.awaitSignalAware(
            this.deps.workspaceRunner.createWorkspace(taskId, deadlineController.signal),
            deadlineController.signal,
            timeoutError,
          );

          const cloneResult = await this.awaitSignalAware(
            prepareProjectWorkspace(
              handle,
              [cloneTarget, ...(systemContext?.targets ?? [])],
              project.postCloneScript || undefined,
              sshKnownHostsPath ?? undefined,
              deadlineController.signal,
              { historyDepth: REVIEW_HISTORY_DEPTH },
            ),
            deadlineController.signal,
            timeoutError,
          );
          if (!cloneResult.success) {
            throw new Error(`Repository clone failed: ${cloneResult.error ?? "unknown error"}`);
          }

          if (this.deps.applyPatchset !== undefined) {
            await this.awaitSignalAware(
              this.deps.applyPatchset(handle, details, deadlineController.signal),
              deadlineController.signal,
              timeoutError,
            );
          }

          if (systemContext !== undefined) {
            const prepared = await this.awaitSignalAware(
              prepareSystemContext({
                handle,
                details,
                plan: systemContext,
                execGit: this.deps.workspaceRunner.execGitInVolume?.bind(this.deps.workspaceRunner),
                fetchRef: this.deps.workspaceRunner.fetchRefInVolume?.bind(this.deps.workspaceRunner),
                signal: deadlineController.signal,
              }),
              deadlineController.signal,
              timeoutError,
            );
            emitReviewEvent("review.context_prepared", prepared.event);
            if (prepared.map.missing.length > 0) log.warn({ missing: prepared.map.missing }, "system context repositories unavailable");
            systemPromptSection = prepared.promptSection;
            preparedSystemMap = prepared.map;
            systemIndexWritten = prepared.indexWritten;
          }

          // Review agents cannot run Git: hand them the recent history instead.
          if (this.deps.workspaceRunner.execGitInVolume !== undefined) {
            const execGit = this.deps.workspaceRunner.execGitInVolume.bind(this.deps.workspaceRunner);
            const historyHandle = handle;
            try {
              repositoryHistory = await this.awaitSignalAware(
                collectRepositoryHistory(
                  (args) => execGit(historyHandle, args, undefined, deadlineController.signal),
                  { branch: details.targetBranch, paths: diff.files.map((file) => file.path) },
                ),
                deadlineController.signal,
                timeoutError,
              );
            } catch (err) {
              if (deadlineController.signal.aborted) throw err;
              log.warn({ err, taskId }, "failed to read repository history; reviewing without it");
            }
          }

          if (!deepReview) {
            const standardPrompt = buildPassPrompt(reviewInstructions, "full");
            emitReviewEvent("review.prompt_built", {
              promptLength: standardPrompt.prompt.length,
              patchset: details.currentPatchset,
              ...(standardPrompt.attachments.length > 0
                ? { attachments: standardPrompt.attachments.map((a) => ({ fileName: a.fileName, length: a.content.length })) }
                : {}),
            });
            emitReviewEvent("review.agent_started", {
              mode: "docker",
              reviewStrategy: projectAgentRuntime.reviewStrategy,
            });
            rawOutput = await runAgentIn(handle, standardPrompt);
          } else {
            emitReviewEvent("review.agent_started", {
              mode: "docker",
              reviewStrategy: projectAgentRuntime.reviewStrategy,
              reviewDepth: "deep",
            });
            deepMetadata = { reviewDepth: "deep", stages: [] };
            try {
              const outcome = await this.runDeepReviewStages({
                seed: handle,
                taskId,
                projectId: project.id,
                agentId: project.agentId,
                concurrency: projectAgentRuntime.concurrency,
                priority: task.createdAt.getTime(),
                signal: deadlineController.signal,
                takePassLease: () => {
                  const lease = cycleLease;
                  cycleLease = undefined;
                  return lease;
                },
                setDeadlinePaused: lifecycleSignal === undefined
                  ? undefined
                  : (paused): void => { if (paused) pauseDeadline(); else startDeadline(); },
                runAgent: (stageHandle, request) =>
                  runAgentIn(stageHandle, buildPassPrompt(request.instructions, request.context), {
                    stageId: request.stageId,
                    attempt: request.attempt,
                  }),
                selectCandidates: (comments) => {
                  return filterCommentsByAllowedFiles([...comments], allowedCommentFiles(diff), {
                    changeId,
                    phase: "deep-review-candidates",
                  }).filter((comment) => severityRank(comment.severity) > severityRank("nit"));
                },
                priorThreads: priorReviewThreads,
                hosted: hostedReview,
                beforeRank: async () => {
                  const latest = await withinDeadline(
                    this.deps.reviewProvider.getChangeDetails(changeId, deadlineController.signal)
                  );
                  if (latest.status !== "OPEN" || latest.currentPatchset !== details.currentPatchset) {
                    throw new DeepReviewStaleError(latest);
                  }
                },
                emit: emitReviewEvent,
                records: deepMetadata.stages,
              });
              rawOutput = outcome.rawOutput;
              deepResult = outcome.result;
            } catch (err) {
              if (!(err instanceof DeepReviewStaleError)) throw err;
              staleDetails = err.latestDetails;
              rawOutput = "";
            }
          }
          if (preparedSystemMap !== undefined && rawOutput !== "") {
            // The seed is destroyed below, so the cited files are read now.
            let messages: string[] = [];
            try {
              messages = (deepResult ?? parseReviewResult(rawOutput, this.deps.reviewProvider.kind)).comments.map((comment) => comment.message);
            } catch {
              // Unparseable output fails below; the raw text is still scanned.
            }
            citationSources = await loadCitationSources([rawOutput, ...messages], preparedSystemMap, handle.hostWorkspacePath)
              .catch((err: unknown) => {
                log.warn({ err, taskId }, "failed to read the files cited by the review");
                return undefined;
              });
          }
        } finally {
          if (handle !== undefined) {
            await this.deps.workspaceRunner.destroyWorkspace(handle).catch((err: unknown) =>
              log.warn({ err, taskId }, "failed to destroy review workspace")
            );
          }
          if (cycleLease !== undefined) {
            this.deps.concurrencyTracker?.release(cycleLease);
            cycleLease = undefined;
          }
        }

        if (staleDetails !== undefined) {
          await discardStaleResult(staleDetails, rawOutput);
          return;
        }

        emitReviewEvent("review.agent_completed", { outputLength: rawOutput.length });
        if (deepResult !== undefined) {
          result = deepResult;
        } else {
          emitReviewEvent("review.parsing", {});
          result = parseReviewResult(rawOutput, this.deps.reviewProvider.kind);
        }
      }
      const decision = getReviewDecision(result);
      if (hostedReview && decision < 0 && !result.requiredAction?.trim()) {
        throw new Error("A negative hosted review requires an actionable before approval step");
      }
      const activePrior = hostedReview ? priorComments.filter((comment) => !comment.resolved) : [];
      const assessments = result.priorFindingAssessments ?? [];
      const assessmentById = new Map(assessments.map((assessment) => [assessment.findingId, assessment]));
      if (hostedReview && (
        assessments.length !== activePrior.length ||
        assessmentById.size !== activePrior.length ||
        activePrior.some((comment) => !assessmentById.has(comment.id))
      )) {
        throw new Error("Invalid prior finding assessment: every active finding must be assessed exactly once");
      }

      // Drop comments referencing files outside the patchset diff before dedup,
      // gating, persistence and summary folding. Otherwise hallucinated-path
      // comments would be recorded in posted_review_comments and surface in the
      // folded-summary appendix even though postReview filters them before
      // posting them inline.
      const allowedReviewFiles = allowedCommentFiles(diff);
      let inDiffComments = filterCommentsByAllowedFiles(result.comments, allowedReviewFiles, {
        changeId,
        phase: "pre-dedup",
      });
      if (citationSources !== undefined) {
        const checked = verifySystemCitations(inDiffComments, citationSources);
        inDiffComments = checked.comments;
        emitReviewEvent("review.citations_checked", {
          verified: checked.verified,
          broken: checked.broken,
          annotated: checked.annotated,
          dropped: checked.dropped.length,
          droppedComments: checked.dropped.map((comment) => ({ file: comment.file, line: comment.line, message: comment.message })),
        });
        if (checked.dropped.length > 0) {
          log.warn(
            { changeId, droppedCount: checked.dropped.length, droppedFiles: checked.dropped.map((comment) => comment.file) },
            "dropped review comments whose system citations do not resolve",
          );
        }
      }

      // The result is valid only for the exact patchset used to build its diff,
      // checkout and prompt. If a newer patchset arrived while the agent was
      // running, archive this cycle without side effects and analyze the new
      // revision before posting anything.
      const latestDetails = await withinDeadline(
        this.deps.reviewProvider.getChangeDetails(changeId, deadlineController.signal)
      );
      if (await discardStaleResult(latestDetails, rawOutput)) return;
      const reviewPatchset = details.currentPatchset;
      const fixedFindings = activePrior.filter((comment) => assessmentById.get(comment.id)?.status === "fixed");
      const fixedHashes = new Set(fixedFindings.map((comment) => comment.commentHash));
      // Fixed findings stay active until publication succeeds so a failed or
      // retried publication can still report them. A regression with the same
      // hash retires its fixed predecessor first because only one active row
      // per hash may exist.
      const retiredFixedIds = new Set<number>();
      const retireFixedFindings = async (hash?: string): Promise<void> => {
        for (const comment of fixedFindings) {
          if (retiredFixedIds.has(comment.id) || (hash !== undefined && comment.commentHash !== hash)) continue;
          await this.assertReviewStillActive(taskId);
          await this.deps.stateStore.markReviewCommentResolved(comment.id);
          retiredFixedIds.add(comment.id);
        }
      };

      // Deduplicate inline comments against ones VE already posted on
      // this change. Only newly-found issues are published; the overall vote and
      // summary still reflect the full result.
      const postedHashes = await this.deps.stateStore.getPostedReviewCommentHashes(taskId);
      const newComments = inDiffComments.filter(
        (c) => !postedHashes.has(computeCommentHash(c)) || fixedHashes.has(computeCommentHash(c)),
      );
      const dedupedCount = inDiffComments.length - newComments.length;

      // Gate inline volume + severity. Comments below the minimum
      // severity or beyond the cap are folded into the summary instead of being
      // posted inline, keeping the review focused on what matters.
      const { posted: commentsToPost, folded } = applyVolumeAndSeverityGate(newComments, {
        minSeverity: this.deps.reviewMinSeverity ?? "info",
        maxComments: this.deps.maxReviewComments ?? 20,
      });
      if (hostedReview) {
        for (let index = commentsToPost.length - 1; index >= 0; index--) {
          const comment = commentsToPost[index];
          if (comment !== undefined && comment.line === 0) {
            commentsToPost.splice(index, 1);
            folded.push(comment);
          }
        }
      }
      const summary = result.summary + buildFoldedSummary(folded);

      // Validate the agent's replies against the eligible thread set: drop
      // hallucinated threadIds and duplicates, require a non-empty body, and
      // cap the volume. Replies are posted independently of the summary gate.
      const maxReplies = this.deps.maxReviewReplies ?? 20;
      const repliesToPost = selectRepliesToPost(result.replies, threadById, maxReplies);
      const externalFindings = hostedReview && deepMetadata !== undefined
        ? referencedExternalFindings(result.existingThreadFindings ?? [], priorReviewThreads, details, this.deps.reviewProvider.kind === "github" ? "github" : "gitlab")
        : [];

      // Avoid re-posting an identical Gerrit verdict on re-reviews. When a pass
      // finds nothing new to say (no inline comments, no folded notes) and the
      // overall vote matches the last review cycle, stay silent instead of
      // spamming another summary + vote notification. Hosted reviews always
      // publish: each re-review runs on a new revision (or a manual retry), and
      // the overview states "no new findings" while relinking still-open ones.
      // This gate is decoupled from discussion replies: a pending reply is
      // always delivered through its own path below and never forces the
      // verdict to be re-posted.
      const hasNothingNew = commentsToPost.length === 0 && folded.length === 0 && fixedFindings.length === 0;
      const previousDecision = await this.getLastReviewDecision(taskId);
      const skipPosting = !hostedReview && (diff.merge === undefined || cleanMerge) && shouldSkipReviewPosting({
        force: options?.force === true,
        cycleNumber,
        hasNothingNew,
        previousDecision,
        decision,
      });

      emitReviewEvent("review.posting_comments", {
        commentCount: commentsToPost.length,
        foldedCount: folded.length,
        dedupedCount,
        replyCount: repliesToPost.length,
        vote: decision,
        skipped: skipPosting,
        summary: summary.slice(0, 200),
      });

      await this.assertReviewStillActive(taskId);
      await this.deps.stateStore.transition(taskId, "REVIEW_COMMENTING");

      if (!skipPosting) {
        if (hostedReview) {
          if (this.deps.reviewProvider.postReviewOverview === undefined ||
              result.changeOverview === undefined || result.requiredAction === undefined) {
            throw new Error("Hosted review provider cannot publish a structured overview");
          }
          const expectedInlineHashes = new Set(commentsToPost.map(computeCommentHash));
          const expectedFindingHashes = new Set(newComments.map(computeCommentHash));
          const persistedFindingHashes = new Set<string>();
          const publication = {
            details,
            summary: result.summary,
            changeOverview: result.changeOverview,
            requiredAction: result.requiredAction,
            score: decision,
            comments: commentsToPost,
            folded,
            previous: [
              ...activePrior.filter((comment) => assessmentById.get(comment.id)?.status === "still_present")
              .map((comment) => ({
                comment: { file: comment.file, line: comment.line, message: comment.message, severity: comment.severity },
                url: comment.providerCommentUrl,
              })),
              ...externalFindings,
            ],
            reReview: task.reviewedPatchset !== null,
            fixedCount: fixedFindings.length,
            onPublicationCreated: async (remoteId: string): Promise<void> => {
              reviewPublicationId = remoteId;
              await this.deps.stateStore.saveAgentCycle(taskId, cycleNumber, {
                status: "running",
                modifiedFiles: [],
                summary: result.summary,
                agentLogs: rawOutput,
                agentEvents: collectedEvents,
                metadata: { reviewMode: true, patchset: reviewPatchset, reviewPublicationId: remoteId },
              });
            },
            onFindingPosted: async (finding: import("../interfaces.js").PublishedReviewFinding): Promise<void> => {
              const commentHash = computeCommentHash(finding.comment);
              if (!expectedFindingHashes.has(commentHash)) {
                throw new Error("Provider reported a published finding that was not requested");
              }
              if (finding.disposition === "inline" && !finding.url) {
                throw new Error("Provider reported an inline finding without a comment link");
              }
              if (finding.disposition === "folded" && finding.url !== null) {
                throw new Error("Provider reported a folded finding with an inline comment link");
              }
              if (persistedFindingHashes.has(commentHash)) return;
              await retireFixedFindings(commentHash);
              await this.deps.stateStore.markReviewCommentsPosted(taskId, changeId, [{
                commentHash,
                file: finding.comment.file,
                line: finding.comment.line,
                message: finding.comment.message,
                severity: finding.comment.severity,
                providerThreadId: finding.providerThreadId,
                providerCommentUrl: finding.url,
                disposition: finding.disposition,
              }]);
              persistedFindingHashes.add(commentHash);
            },
          };
          const posted = await withinDeadline(this.deps.reviewProvider.postReviewOverview(
            changeId, reviewPatchset, publication, deadlineController.signal,
          ));
          reviewPublicationId = posted.remoteId ?? reviewPublicationId;
          const returnedInlineHashes = new Set(
            posted.findings.map((finding) => computeCommentHash(finding.comment)),
          );
          if ([...expectedInlineHashes].some((hash) => !returnedInlineHashes.has(hash))) {
            throw new Error("Provider omitted a published finding from the review overview");
          }
          await retireFixedFindings();
          for (const finding of posted.findings) {
            await publication.onFindingPosted(finding);
          }
          for (const comment of folded) {
            await publication.onFindingPosted({
              comment, url: null, providerThreadId: null, disposition: "folded",
            });
          }
        } else {
          await withinDeadline(this.postReview(
            taskId, changeId, reviewPatchset, commentsToPost, summary, decision, diff, deadlineController.signal,
          ));
        }
      }

      // Persist all newly-handled comment hashes (posted inline AND folded) so
      // future re-reviews skip them — avoiding both inline and summary spam.
      if (!hostedReview && newComments.length > 0) {
        await this.assertReviewStillActive(taskId);
        await this.deps.stateStore.markReviewCommentsPosted(
          taskId,
          changeId,
          newComments.map((c) => ({
            commentHash: computeCommentHash(c),
            file: c.file,
            line: c.line,
            message: c.message,
            severity: c.severity,
          })),
        );
      }
      // Post replies to human discussion threads (independent of the summary
      // gate). Each successfully-posted reply is recorded in the ledger so the
      // same human message is never answered twice across re-reviews.
      const postedReplies: ThreadReplyRecordInput[] = [];
      if (repliesToPost.length > 0 && this.deps.reviewProvider.postThreadReply !== undefined) {
        for (const r of repliesToPost) {
          try {
            await this.assertReviewStillActive(taskId);
            await withinDeadline(this.deps.reviewProvider.postThreadReply(
              changeId,
              reviewPatchset,
              r.threadId,
              r.message,
              deadlineController.signal,
            ));
            postedReplies.push({
              threadId: r.threadId,
              handledCommentHash: r.handledHash,
              replyMessage: r.message,
            });
          } catch (err) {
            if (deadlineController.signal.aborted) throw deadlineController.signal.reason ?? err;
            log.warn({ err, taskId, threadId: r.threadId }, "failed to post discussion reply");
          }
        }
        if (postedReplies.length > 0) {
          await this.assertReviewStillActive(taskId);
          await this.deps.stateStore.markThreadReplyPosted(taskId, changeId, postedReplies);
        }
      }

      await this.assertReviewStillActive(taskId);
      await this.deps.stateStore.setReviewedPatchset(taskId, reviewPatchset);

      emitReviewEvent("review.completed", {
        commentCount: commentsToPost.length,
        foldedCount: folded.length,
        dedupedCount,
        replyCount: postedReplies.length,
        vote: decision,
        skipped: skipPosting,
        patchset: reviewPatchset,
      });

      // Save the review cycle to the database for history.
      const cycleResult: AgentResult = {
        status: "success",
        modifiedFiles: [],
        summary: result.summary,
        agentLogs: rawOutput,
        agentEvents: collectedEvents,
        metadata: {
          reviewMode: true,
          patchset: reviewPatchset,
          commentCount: result.comments.length,
          replyCount: postedReplies.length,
          vote: decision,
          comments: result.comments,
          score: result.score,
          ...(cleanMerge ? { agentSkipped: "clean_merge" } : {}),
          ...(reviewPublicationId !== undefined ? { reviewPublicationId } : {}),
          ...(activePrior.length > 0 ? { reassessedFindingIds: activePrior.map((comment) => comment.id) } : {}),
          ...deepMetadata,
        },
      };
      await this.deps.stateStore.saveAgentCycle(taskId, cycleNumber, cycleResult);
      clearTaskEventBuffer(taskId);

      // After commenting we either keep watching (open) or finish.
      const refreshed = await withinDeadline(
        this.deps.reviewProvider.getChangeDetails(changeId, deadlineController.signal)
      );
      if (refreshed.status === "OPEN") {
        await this.deps.stateStore.transition(taskId, "REVIEW_WATCHING");
      } else {
        await this.deps.stateStore.transition(taskId, "REVIEW_DONE");
      }
      return;
    } catch (err) {
      if (cycleLease !== undefined) {
        this.deps.concurrencyTracker?.release(cycleLease);
        cycleLease = undefined;
      }
      if (err instanceof ReviewSupersededError) {
        await this.deps.stateStore.updateExternalChangeId(
          taskId,
          changeId,
          err.latestDetails.currentPatchset,
          err.latestDetails.url,
        );
        const current = await this.deps.stateStore.getTask(taskId);
        if (current?.state !== "REVIEW_RUNNING" && current?.state !== "REVIEW_COMMENTING") {
          log.info(
            { taskId, state: current?.state },
            "review patchset changed, but the task is no longer active; skipping rerun",
          );
          return;
        }
        log.info(
          {
            taskId,
            patchset: err.latestDetails.currentPatchset,
            retry: supersededRetries + 1,
          },
          "review patchset changed during analysis; restarting with latest revision",
        );
        return this.runReviewPass(taskId, options, supersededRetries + 1, true, lifecycleSignal);
      }
      if (err instanceof ConcurrencyDrainError) {
        // No agent ran: requeue instead of leaving REVIEW_RUNNING, which
        // startup reconciliation would fail as orphaned.
        await this.deps.stateStore.saveAgentCycle(taskId, cycleNumber, {
          status: "failed",
          modifiedFiles: [],
          summary: err.message,
          agentLogs: "",
          agentEvents: collectedEvents,
          metadata: { reviewMode: true, error: err.message, cancelled: true, deferredByShutdown: true },
        }).catch((saveErr: unknown) =>
          log.warn({ err: saveErr, taskId }, "failed to save deferred review cycle")
        );
        clearTaskEventBuffer(taskId);
        await this.deps.stateStore.transition(taskId, "REVIEW_PENDING", { reason: "shutdown-before-agent-start" }, "REVIEW_RUNNING");
        log.info({ taskId }, "shutdown began before the review agent started; requeued for startup recovery");
        return;
      }
      if (err instanceof ReviewCancelledError || lifecycleSignal?.aborted === true) {
        const message = "Review stopped because task is no longer active";
        await this.deps.stateStore.saveAgentCycle(taskId, cycleNumber, {
          status: "failed",
          modifiedFiles: [],
          summary: message,
          agentLogs: "",
          agentEvents: collectedEvents,
          metadata: { reviewMode: true, error: message, cancelled: true, ...(reviewPublicationId !== undefined ? { reviewPublicationId } : {}) },
        }).catch((saveErr: unknown) =>
          log.warn({ err: saveErr, taskId }, "failed to save cancelled review cycle")
        );
        clearTaskEventBuffer(taskId);
        log.info({ taskId }, "review stopped because task is no longer active");
        return;
      }
      const message = (err as Error).message ?? "review failed";
      log.error({ err, taskId }, "code review failed");
      emitReviewEvent("review.failed", { message });

      // Save a failure cycle for visibility.
      const workerOutput = workerOutputDiagnostics(err);
      const failCycleResult: AgentResult = {
        status: "failed",
        modifiedFiles: [],
        summary: message,
        agentLogs: workerOutput?.stdout ?? "",
        agentEvents: collectedEvents,
        metadata: { reviewMode: true, error: message, ...(reviewPublicationId !== undefined ? { reviewPublicationId } : {}), ...(workerOutput !== undefined ? { workerOutput } : {}), ...deepMetadata },
      };
      await this.deps.stateStore.saveAgentCycle(taskId, cycleNumber, failCycleResult).catch(
        (saveErr: unknown) => log.warn({ err: saveErr, taskId }, "failed to save review failure cycle")
      );
      clearTaskEventBuffer(taskId);

      try {
        await this.deps.stateStore.setFailureReason(taskId, message);
        const failedTask = await this.deps.stateStore.getTask(taskId);
        if (failedTask?.state !== "REVIEW_COMMENTING") {
          await this.deps.stateStore.transition(taskId, "REVIEW_FAILED");
        }
      } catch (transitionErr) {
        log.error({ err: transitionErr, taskId }, "failed to mark review task as REVIEW_FAILED");
      }
      throw err;
    } finally {
      clearDeadline();
    }
  }

  // ─── Internals ──────────────────────────────────────────────────────────────

  /**
   * Run the deep review stages from one prepared seed workspace. Each stage
   * runs in its own fork and holds exactly one concurrency slot while it runs;
   * the first stage takes over the slot the pass already holds, and no stage
   * waits for a slot while holding one.
   */
  private async runDeepReviewStages(input: {
    seed: WorkspaceHandle;
    taskId: TaskId;
    projectId: ProjectRecord["id"];
    agentId: Parameters<ConcurrencyTracker["acquireWhenAvailable"]>[1];
    concurrency: import("../orchestrator/concurrencyTracker.js").ConcurrencyLimits;
    priority: number;
    signal: AbortSignal;
    takePassLease: () => ConcurrencyLease | undefined;
    /** Pauses the pass deadline while a stage waits for a slot and none runs; undefined keeps it running. */
    setDeadlinePaused: ((paused: boolean) => void) | undefined;
    runAgent: (handle: WorkspaceHandle, request: DeepStageRequest) => Promise<string>;
    selectCandidates: (comments: readonly InlineReviewComment[]) => InlineReviewComment[];
    priorThreads: ReviewDiscussionThread[];
    hosted: boolean;
    beforeRank: () => Promise<void>;
    emit: (type: string, data: Record<string, unknown>) => void;
    records: DeepStageRecord[];
  }): Promise<DeepStageOutput> {
    const runner = this.deps.workspaceRunner;
    if (runner.forkReviewWorkspace === undefined) {
      throw new Error("workspaceRunner does not support forkReviewWorkspace — deep review requires forked review workspaces.");
    }
    const forkReviewWorkspace = runner.forkReviewWorkspace.bind(runner);
    const tracker = this.deps.concurrencyTracker;
    let waiting = 0;
    let running = 0;
    const syncDeadline = (): void => input.setDeadlinePaused?.(waiting > 0 && running === 0);

    const runStage = async (request: DeepStageRequest): Promise<DeepStageOutput> => {
      let lease = input.takePassLease();
      if (lease === undefined && tracker !== undefined) {
        waiting++;
        syncDeadline();
        try {
          lease = await tracker.acquireWhenAvailable(input.projectId, input.agentId, input.signal, input.taskId, input.priority, input.concurrency);
        } finally {
          waiting--;
        }
      }
      running++;
      syncDeadline();
      let handle: WorkspaceHandle | undefined;
      try {
        if (request.stageId === "rank") await input.beforeRank();
        handle = await forkReviewWorkspace(input.seed, input.signal);
        const rawOutput = await input.runAgent(handle, request);
        const result = parseReviewResult(rawOutput, this.deps.reviewProvider.kind);
        if (input.hosted && request.stageId === "rank" && result.existingThreadFindings === undefined) {
          throw new Error("Deep review consolidation omitted existingThreadFindings");
        }
        return { rawOutput, result };
      } finally {
        running--;
        if (handle !== undefined) {
          await runner.destroyWorkspace(handle).catch((err: unknown) =>
            log.warn({ err, taskId: input.taskId, stageId: request.stageId }, "failed to destroy deep review stage workspace")
          );
        }
        if (lease !== undefined) tracker?.release(lease);
        syncDeadline();
      }
    };

    return runDeepReview({
      signal: input.signal,
      runStage,
      selectCandidates: input.selectCandidates,
      priorThreads: input.priorThreads,
      hosted: input.hosted,
      isRetryableError: (error) => !(error instanceof DeepReviewStaleError),
      emit: input.emit,
      records: input.records,
    });
  }

  private async planSystemContext(
    reviewConfig: ProjectReviewConfig,
    details: ReviewChangeDetails,
    diff: ReviewChangeDiff,
    projectId: ProjectRecord["id"],
  ): Promise<SystemContextPlan | undefined> {
    const config = reviewConfig.systemContext;
    if (config?.enabled !== true) return undefined;
    let discovered: string[] = [];
    try {
      discovered = (await this.deps.listSystemRepositories?.()) ?? [];
    } catch (err) {
      log.warn({ err }, "system repository discovery unavailable; using explicit includes only");
    }
    const plan = planSystemContext({
      config,
      discovered,
      details,
      changeText: [details.subject, details.description, ...diff.files.map((file) => file.patch ?? "")].join("\n"),
      changedFiles: diff.files.map((file) => ({ path: file.path, patch: file.patch ?? "" })),
      projectId,
      integrationId: this.deps.integrationId,
      buildCloneTarget: this.deps.buildCloneTarget,
    });
    if (plan.targets.length === 0) return undefined;
    const resolved = await resolveSystemBranches(plan, details.targetBranch, this.deps.listSystemBranches);
    const feedback = await this.loadSystemFeedback(projectId, [details.project, ...plan.targets.map((target) => target.repoKey)]);
    return feedback === undefined ? resolved : { ...resolved, feedback };
  }

  /**
   * Outcomes of earlier findings per system repository they cite. Only hosted reviews reassess
   * prior findings, so other providers have no outcome to learn from.
   */
  private async loadSystemFeedback(
    projectId: ProjectRecord["id"],
    repoKeys: readonly string[],
  ): Promise<ReadonlyMap<string, RepoFeedback> | undefined> {
    const kind = this.deps.reviewProvider.kind;
    if ((kind !== "github" && kind !== "gitlab") || this.deps.stateStore.getReviewFindingOutcomes === undefined) return undefined;
    try {
      const feedback = summarizeSystemFeedback(await this.deps.stateStore.getReviewFindingOutcomes(projectId), repoKeys);
      return feedback.size > 0 ? feedback : undefined;
    } catch (err) {
      log.warn({ err, projectId }, "failed to read review finding outcomes; ranking without feedback");
      return undefined;
    }
  }

  private withAbortSignal<T>(operation: Promise<T>, signal: AbortSignal, timeoutError: Error): Promise<T> {
    if (signal.aborted) return Promise.reject(toRejectionError(signal.reason, timeoutError));
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(toRejectionError(signal.reason, timeoutError));
      signal.addEventListener("abort", onAbort, { once: true });
      void operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  private async awaitSignalAware<T>(operation: Promise<T>, signal: AbortSignal, timeoutError: Error): Promise<T> {
    try {
      return await operation;
    } catch (err) {
      if (signal.aborted) throw signal.reason ?? timeoutError;
      throw err;
    }
  }

  private async assertReviewStillActive(taskId: TaskId): Promise<void> {
    const current = await this.deps.stateStore.getTask(taskId);
    if (current?.state !== "REVIEW_RUNNING" && current?.state !== "REVIEW_COMMENTING") {
      throw new ReviewCancelledError(`Review task ${taskId} is no longer active`);
    }
  }

  /**
  * Return the normalized decision (-1/0/1) recorded on the most recent prior
  * review cycle, or null when there is no prior cycle / decision stored.
  * Used to suppress redundant publication when a re-review finds nothing new.
   */
  private async getLastReviewDecision(taskId: TaskId): Promise<-1 | 0 | 1 | null> {
    const cycles = await this.deps.stateStore.getAgentCycles(taskId);
    for (let i = cycles.length - 1; i >= 0; i--) {
      const meta = cycles[i]?.result?.metadata;
      const vote = meta?.["vote"];
      if (vote === -1 || vote === 0 || vote === 1) return vote;
    }
    return null;
  }

  /** Post review comments and vote on the given change revision via the review provider. */
  private async postReview(
    taskId: TaskId,
    changeId: ExternalChangeId,
    revision: number,
    comments: InlineReviewComment[],
    summary: string,
    score: -1 | 0 | 1,
    diff: ReviewChangeDiff,
    signal: AbortSignal,
  ): Promise<void> {
    const allowedFiles = allowedCommentFiles(diff);
    const filteredComments = filterCommentsByAllowedFiles(comments, allowedFiles, { changeId, revision });
    // Prefer the combined call when available so a retry posts comments + vote in
    // one review event instead of two, avoiding duplicate inline comments.
    if (typeof this.deps.reviewProvider.postReviewWithComments === "function") {
      await this.deps.reviewProvider.postReviewWithComments(
        changeId,
        revision,
        filteredComments,
        summary,
        score,
        undefined,
        signal,
      );
      return;
    }
    // Fallback two-call path for providers without combined posting. Guard on the
    // post-filter count so a batch where every comment is filtered out (all paths
    // outside the diff) never triggers an empty postReviewComments call.
    if (filteredComments.length > 0 || summary.trim().length > 0) {
      await this.deps.reviewProvider.postReviewComments(
        changeId,
        revision,
        filteredComments,
        summary,
        undefined,
        signal,
      );
    }
    await this.assertReviewStillActive(taskId);
    await this.deps.reviewProvider.vote(changeId, revision, score, summary, signal);
  }

}

// Helper re-export for tests / consumers that want to type a raw details
// object without importing from interfaces directly.
export type { ReviewChangeDetails };
