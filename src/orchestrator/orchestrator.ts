import pRetry from "p-retry";
import { randomUUID } from "crypto";
import type {
  AgentResult,
  FeedbackItem,
  Integration,
  IntegrationBindingContext,
  ReviewComment,
  ReviewConnector,
  TicketConnector,
  StateStore,
  WorkspaceRunner,
  WorkspaceHandle,
  ProjectRecord,
  ProjectPushTargetRecord,
} from "../interfaces.js";
import { TicketApiError, TicketNotFoundError } from "../interfaces.js";
import type { IntegrationStore } from "../interfaces.js";
import {
  makeTaskId,
  makeTicketId,
  parseQualifiedChangeId,
  type ExternalChangeId,
  type TicketId,
} from "../domain/identifiers.js";
import { ProjectReconfigurationIncompatibleError } from "../domain/projectConfiguration.js";
import {
  TERMINAL_STATES,
  type CodeGenState,
  type Task,
} from "../domain/tasks.js";
import { getLogger } from "../logger.js";
import { FeedbackProcessor, pendingRetryMetadata } from "./feedbackProcessor.js";
import { TaskLifecycleCoordinator } from "./taskLifecycleCoordinator.js";
import { ConcurrencyDrainError } from "./concurrencyTracker.js";
import {
  ReviewProgressService,
  type ReviewProgressDependencies,
  type StreamFeedback,
} from "./reviewProgressService.js";
import { clearTaskEventBuffer } from "../agents/agentEventBus.js";
import { normalizeAgentResult, getModifiedFileCount } from "../agents/agentEventTypes.js";
import { resolveProviderOptions } from "../agents/providerOptions.js";
import { getProviderDescriptor } from "../plugins/registry.js";
import { normalizeGitIdentityValue, type GitCommitIdentity, type VcsConnector } from "../vcs/vcsConnector.js";
import { VcsConnectorFactory } from "../vcs/vcsFactory.js";
import { redactUrls } from "../utils/redactUrl.js";
import { toRejectionError } from "../utils/rejection.js";
import { describeContextOverflow, isInfrastructureError } from "../utils/errorClassifier.js";
import {
  buildAgentTaskContext,
  type ProjectAgentRuntime,
} from "./agentContextBuilder.js";
import { AgentRuntimeResolver } from "./agentRuntimeResolver.js";
import { ProjectPushService, StalePushIntegrationError } from "./projectPushService.js";
import { enrichPushTargets } from "./pushTargetEnrichment.js";
import { ProjectConnectorResolver } from "./projectConnectorResolver.js";
import { type ProjectModeDeps } from "./projectMode.js";
export type { ProjectModeDeps } from "./projectMode.js";

const log = getLogger("orchestrator");

/** Config keys that only affect webhook intake or reviewing, never cloning, identity, or pushing. */
const NON_PUSH_CONFIG_KEYS = new Set(["webhookSecret", "webhookAllowedIps", "reviewerAccountId"]);
const GIT_AUTHOR_CONFIG_KEYS = new Set(["gitAuthorName", "gitAuthorEmail"]);

/**
 * Snapshot of the integration settings that can affect a push. Author fields are
 * compared by their effective value. Unknown keys are kept so a new push-relevant
 * field is never silently ignored.
 */
function pushIntegrationFingerprint(integration: Integration | null): string | null {
  if (integration === null) return null;
  let config: unknown = integration.configJson;
  try {
    const parsed = JSON.parse(integration.configJson) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const stored = parsed as Record<string, unknown>;
      const normalized = getProviderDescriptor(integration.provider)?.normalizeStoredConfig?.(stored) ?? stored;
      config = Object.fromEntries(Object.entries(normalized)
        .filter(([key]) => !NON_PUSH_CONFIG_KEYS.has(key))
        .map(([key, value]) => [key, GIT_AUTHOR_CONFIG_KEYS.has(key) ? normalizeGitIdentityValue(value) : value] as const)
        .filter(([, value]) => value !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
  } catch {
    // Compare the raw JSON when it cannot be parsed.
  }
  return JSON.stringify([integration.provider, integration.enabled, config]);
}

/**
 * Fail a completed cycle whose commits can no longer be pushed, keeping the logs
 * and events that record what the worker did and what it cost.
 */
function discardStaleResult(result: AgentResult, summary: string): AgentResult {
  return {
    status: "failed",
    modifiedFiles: [],
    summary,
    agentLogs: result.agentLogs,
    agentEvents: result.agentEvents,
    metadata: { stalePushIntegration: true },
  };
}

function getCloneUrlProjectPath(cloneUrl: string): string | null {
  let repositoryPath: string;
  try {
    repositoryPath = new URL(cloneUrl).pathname;
  } catch {
    const scpMatch = /^(?:[^@/\s]+@)?(?:\[[^\]]+\]|[^:/\s]+):(.+)$/.exec(cloneUrl);
    if (!scpMatch?.[1]) return null;
    repositoryPath = scpMatch[1];
  }
  return repositoryPath.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
}

function cloneUrlMatchesGerritProject(cloneUrl: string, gerritProject: string): boolean {
  const repositoryPath = getCloneUrlProjectPath(cloneUrl);
  if (!repositoryPath) return false;
  return repositoryPath === gerritProject || repositoryPath.endsWith(`/${gerritProject}`);
}

export interface OrchestratorConfig {
  maxAgentCycles: number;
  maxRetryAttempts: number;
  agentTimeoutMs: number;
  gitAuthorName: string;
  gitAuthorEmail: string;
  agentContainerImage: string;
  adminAuthSecret?: string | undefined;
  /** Max retry attempts for the ticket-close call in `closeTicket()`. Defaults to 5 when omitted. */
  ticketCloseMaxRetries?: number | undefined;
  /** Minimum backoff (ms) between ticket-close retries. Defaults to 5000 when omitted. */
  ticketCloseRetryMinTimeoutMs?: number | undefined;
}

/**
 * Drives the ticket-driven code-generation lifecycle: clone → agent → push → review → merge → close.
 * Persists all state via `StateStore`; resumes in-flight tasks after a restart via `resumeActiveTasks()`.
 */
export class Orchestrator {
  private readonly feedbackProcessor: FeedbackProcessor;
  private readonly activeWorkflows = new Map<string, Promise<void>>();
  private readonly activeTaskSignals = new Map<string, AbortSignal>();
  private readonly reviewProgressService: ReviewProgressService;
  private config: OrchestratorConfig;
  private vcsConnector: VcsConnector | undefined;
  private readonly vcsConnectorFactory: VcsConnectorFactory;
  private readonly projectConnectorResolver: ProjectConnectorResolver;
  private readonly agentRuntimeResolver: AgentRuntimeResolver;
  private readonly projectPushService: ProjectPushService;
  private projectMode: ProjectModeDeps | null = null;
  /**
   * Task ids whose `runWorkflow` is currently executing. Guards against
   * concurrent re-entry when the same task is driven from multiple triggers
   * (boot recovery, stalled-task polling, review events) at once.
   */
  private readonly inFlightTasks = new Set<string>();
  constructor(
    config: OrchestratorConfig,
    private readonly stateStore: StateStore,
    private readonly workspaceRunner: WorkspaceRunner,
    vcsConnector?: VcsConnector,
    private readonly integrationStore?: IntegrationStore,
    projectMode?: ProjectModeDeps,
    private readonly lifecycleCoordinator = new TaskLifecycleCoordinator(),
  ) {
    this.config = config;
    this.vcsConnectorFactory = new VcsConnectorFactory({ adminAuthSecret: config.adminAuthSecret });
    this.vcsConnector = vcsConnector;
    this.feedbackProcessor = new FeedbackProcessor(stateStore);
    this.projectMode = projectMode ?? null;
    this.projectConnectorResolver = new ProjectConnectorResolver({
      getProjectMode: (): ProjectModeDeps | null => this.projectMode,
      stateStore,
      vcsConnectorFactory: this.vcsConnectorFactory,
      ...(integrationStore !== undefined ? { integrationStore } : {}),
    });
    this.agentRuntimeResolver = new AgentRuntimeResolver({
      getProjectMode: (): ProjectModeDeps | null => this.projectMode,
    });
    this.projectPushService = new ProjectPushService({
      stateStore,
      workspaceRunner,
      resolveVcsConnectorForTarget: (integrationId, context): Promise<VcsConnector> =>
        this.projectConnectorResolver.resolveVcsConnectorForTarget(integrationId, context),
      resolvePushRef: (
        task: Pick<Task, "taskId" | "pushRef">,
        compute: () => string,
      ): Promise<string> => this.resolvePushRef(task, compute),
    });
    this.reviewProgressService = new ReviewProgressService({
      getChangesForTask: (taskId): ReturnType<ReviewProgressDependencies["getChangesForTask"]> =>
        this.stateStore.getChangesForTask(taskId),
      transition: (taskId, state, metadata): ReturnType<ReviewProgressDependencies["transition"]> =>
        metadata === undefined
          ? this.stateStore.transition(taskId, state)
          : this.stateStore.transition(taskId, state, metadata),
      updateChangeStatus: (taskId, changeRowId, status): ReturnType<ReviewProgressDependencies["updateChangeStatus"]> =>
        this.stateStore.updateChangePerRepositoryStatusById(taskId, changeRowId, status),
      getTask: (taskId): ReturnType<ReviewProgressDependencies["getTask"]> =>
        this.stateStore.getTask(taskId),
      resolveReviewConnector: (task): ReturnType<ReviewProgressDependencies["resolveReviewConnector"]> =>
        this.resolveReviewConnector(task),
      resolveVcsConnector: (integrationId, context): ReturnType<ReviewProgressDependencies["resolveVcsConnector"]> =>
        this.tryResolveVcsConnectorForTarget(integrationId, context),
      resolveRepositoryReviewConnector: (
        integrationId,
        repoKey,
      ): ReturnType<ReviewProgressDependencies["resolveRepositoryReviewConnector"]> =>
        this.projectConnectorResolver.resolveRepositoryReviewConnector(integrationId, repoKey),
      getDefaultVcsConnector: (): ReturnType<ReviewProgressDependencies["getDefaultVcsConnector"]> =>
        this.vcsConnector,
      extractNewFeedback: (taskId, changeId, comments, scope): ReturnType<ReviewProgressDependencies["extractNewFeedback"]> =>
        this.feedbackProcessor.extractNewFeedback(taskId, changeId, comments, scope),
      reactsToCiFailures: (task): ReturnType<ReviewProgressDependencies["reactsToCiFailures"]> =>
        this.projectReactsToCiFailures(task),
      getMaxAgentCycles: (): ReturnType<ReviewProgressDependencies["getMaxAgentCycles"]> =>
        this.config.maxAgentCycles,
      runAgentCycle: (task, feedback): ReturnType<ReviewProgressDependencies["runAgentCycle"]> =>
        this.runAgentCycle(task, feedback),
      closeTicket: (task): ReturnType<ReviewProgressDependencies["closeTicket"]> =>
        this.closeTicket(task),
      abandonTask: (task, reason): ReturnType<ReviewProgressDependencies["abandonTask"]> =>
        this.handleAbandoned(task, reason),
    });
  }

  /** Enable or refresh project-mode dependencies at runtime without a restart. */
  setProjectMode(mode: ProjectModeDeps | null): void {
    this.projectMode = mode;
  }

  /** Apply partial runtime overrides (config and/or VCS connector) without restarting. */
  updateRuntime(runtime: {
    config?: Partial<OrchestratorConfig>;
    vcsConnector?: VcsConnector;
  }): void {
    if (runtime.config) {
      const nextConfig: OrchestratorConfig = {
        ...this.config,
        ...runtime.config,
      };
      this.config = nextConfig;
    }
    if (runtime.vcsConnector) {
      this.vcsConnector = runtime.vcsConnector;
      // Clear per-integration cache so next cycle picks up fresh connectors.
      this.vcsConnectorFactory.clear();
    }
  }

  /** Create a project-bound task and run its workflow. The only public task-creation entry point. */
  async startTaskForProject(
    ticket: { id: string; subject?: string; description?: string; webUrl?: string | undefined },
    project: ProjectRecord,
    ticketSourceLabel: string
  ): Promise<void> {
    const projectLease = await this.lifecycleCoordinator.acquireProjectStart(project.id);
    if (projectLease === null) {
      log.info({ projectId: project.id, ticketId: ticket.id }, "project is being deleted; skipping task creation");
      return;
    }
    let task: Task | undefined;
    try {
    const ticketId = makeTicketId(ticket.id);
    // Active-task identity is scoped by (project, ticket): two projects bound to
    // different repos under the same integration may legitimately have tickets
    // with the same number, and must not alias onto one another.
    const existing = await this.stateStore.getActiveTaskByTicketId(ticketId, project.id);
    if (existing) {
      log.info(
        { ticketId, existingTaskId: existing.taskId, state: existing.state, projectId: project.id },
        "project task already in progress, reusing existing task"
      );
      return;
    }
    const failedAttempts = await this.stateStore.getFailedAttemptCount(ticketId, ticketSourceLabel, project.id);
    if (failedAttempts >= this.config.maxRetryAttempts) {
      log.warn(
        { ticketId, source: ticketSourceLabel, failedAttempts, projectId: project.id },
        "project ticket has exhausted max retry attempts, not creating new task"
      );
      return;
    }

    const taskId = makeTaskId(randomUUID());
    // Snapshot the ticket source on the task so it can be adopted by a future
    // project if this project is later deleted. project_id is written atomically
    // so the (project_id, ticket_id) active-uniqueness index applies at insert.
    const ticketSource = await this.projectMode?.projectStore.getProjectTicketSource(project.id);
    task = await this.stateStore.createTask(
      taskId,
      ticketId,
      ticket.subject,
      ticket.description,
      ticketSourceLabel,
      ticket.webUrl,
      ticket.id,
      ticketSource
        ? { integrationId: ticketSource.integrationId, ticketProjectKey: ticketSource.ticketProjectKey }
        : undefined,
      project.id
    );
    log.info(
      { taskId: task.taskId, ticketId, projectId: project.id, source: ticketSourceLabel },
      "created project-mode task"
    );
    } finally {
      projectLease.release();
    }
    if (task === undefined) return;
    await this.runWorkflow(task);
  }

  /** Re-run the workflow for all active non-review tasks after a process restart. */
  async resumeActiveTasks(): Promise<void> {
    const activeTasks = await this.stateStore.getActiveTasks();
    // Code-review tasks are managed by ReviewOrchestrator (via the polling loop);
    // do not resume them through the ticket workflow.
    const ticketTasks = activeTasks.filter((t) => t.taskType !== "code-review")
      .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
    log.info({ count: ticketTasks.length }, "resuming active tasks");
    for (const task of ticketTasks) {
      this.runWorkflow(task).catch((err: unknown) => {
        log.error({ taskId: task.taskId, err }, "unhandled error resuming task");
      });
    }
  }

  /** Resume a task left in a pre-cycle state after an interrupted workflow. */
  async resumeStalledCodeGenTask(taskId: ReturnType<typeof makeTaskId>): Promise<void> {
    if (this.activeWorkflows.has(taskId)) return;
    const task = await this.stateStore.getTask(taskId);
    if (!task || task.taskType === "code-review") return;
    if (task.state !== "CONTEXT_BUILDING" && task.state !== "RETRY_CYCLE") return;
    await this.runWorkflow(task);
  }

  /**
   * Polling fallback for code-review tasks stuck in REVIEW_WATCHING.
   * Queries the review system for the current change status and transitions
   * to REVIEW_DONE (merged) or ABANDONED accordingly. This compensates for
   * missed `change-merged` stream events when the Gerrit SSH connection drops.
   */
  async checkReviewWatchingTask(taskId: ReturnType<typeof makeTaskId>): Promise<void> {
    const task = await this.stateStore.getTask(taskId);
    if (!task || task.state !== "REVIEW_WATCHING" || !task.externalChangeId) {
      return;
    }
    let reviewConnector: ReviewConnector;
    try {
      reviewConnector = await this.resolveReviewConnector(task);
    } catch (err) {
      if (err instanceof ProjectReconfigurationIncompatibleError) {
        const reason = redactUrls(err.message);
        await this.stateStore.setFailureReason(taskId, reason);
        await this.stateStore.transition(taskId, "REVIEW_FAILED", { error: reason }, "REVIEW_WATCHING");
        log.warn({ taskId, reason }, "project reconfiguration made the review task incompatible");
        return;
      }
      log.warn({ taskId, err }, "checkReviewWatchingTask: could not resolve review connector — skipping");
      return;
    }
    let status: string;
    try {
      status = await reviewConnector.getChangeStatus(task.externalChangeId);
    } catch (err) {
      log.warn({ taskId, changeId: task.externalChangeId, err }, "checkReviewWatchingTask: failed to fetch change status — staying REVIEW_WATCHING");
      return;
    }
    if (status === "MERGED") {
      log.info({ taskId, changeId: task.externalChangeId }, "checkReviewWatchingTask: change is MERGED — transitioning to REVIEW_DONE");
      await this.stateStore.transition(taskId, "REVIEW_DONE");
    } else if (status === "ABANDONED") {
      log.info({ taskId, changeId: task.externalChangeId }, "checkReviewWatchingTask: change is ABANDONED — abandoning review task");
      await this.handleAbandoned(task, "change was abandoned externally (poll)");
    }
  }

  /** Handle an external review event by looking up the in-flight task and checking review progress. */
  async handleReviewEvent(changeId: ExternalChangeId, taskId?: Task["taskId"]): Promise<void> {
    const task = taskId !== undefined
      ? await this.stateStore.getTask(taskId)
      : await this.stateStore.findTaskByExternalChangeId(null, changeId);
    if (!task) {
      log.debug({ changeId }, "no active task for review change");
      return;
    }

    await this.runTaskLifecycle(task.taskId, async () => {
      const current = await this.stateStore.getTask(task.taskId) ?? task;
      log.debug(
        { taskId: current.taskId, changeId, state: current.state, ticketId: current.ticketId },
        "handling review event for task"
      );
      if (TERMINAL_STATES.has(current.state)) {
        log.debug({ taskId: current.taskId, state: current.state }, "task already in terminal state, ignoring review event");
        return;
      }
      if (current.state !== "IN_REVIEW") {
        log.debug({ taskId: current.taskId, state: current.state }, "task not in IN_REVIEW, ignoring review event");
        return;
      }
      await this.checkReviewProgress(current);
    });
  }

  /**
   * Webhook entry points — look up every task tracking a review-system change id
   * and apply the appropriate lifecycle step to each independently. All three are
   * no-ops for unknown or terminal tasks; the polling loop remains the
   * source-of-truth fallback.
   */
  async triggerFeedbackForChange(
    integrationId: string,
    externalChangeId: string,
    streamComments?: ReviewComment[],
    gerritProject?: string,
  ): Promise<void> {
    const tasks = await this.findTasksForExternalChange(integrationId, externalChangeId);
    if (tasks.length === 0) {
      log.info({ integrationId, externalChangeId }, "webhook feedback: no task for change (likely a human-authored change, ignoring)");
      return;
    }
    await this.dispatchToTasks(tasks, (task) => this.runTaskLifecycle(task.taskId, async () => {
      const current = await this.stateStore.getTask(task.taskId) ?? task;
      if (TERMINAL_STATES.has(current.state)) return;
      if (current.state !== "IN_REVIEW") {
        log.info({ taskId: current.taskId, state: current.state, externalChangeId }, "webhook feedback: task not IN_REVIEW, ignoring");
        return;
      }
      log.info({ taskId: current.taskId, integrationId, externalChangeId }, "webhook feedback: triggering review progress check");
      let stream: StreamFeedback | undefined;
      if (streamComments?.length) {
        const repoKey = gerritProject === undefined
          ? undefined
          : await this.resolveGerritRepoKey(current, integrationId, gerritProject);
        if (repoKey === null) {
          log.warn(
            { taskId: current.taskId, integrationId, externalChangeId, gerritProject },
            "ignoring stream comments: Gerrit project did not resolve to one push target"
          );
        } else {
          stream = { integrationId, changeId: externalChangeId, repoKey, comments: streamComments };
        }
      }
      await this.checkReviewProgress(current, stream);
    }));
  }

  /** Webhook handler: mark the associated tasks' change as merged and close their tickets. */
  async markChangeMerged(integrationId: string, externalChangeId: string, gerritProject?: string): Promise<void> {
    const tasks = await this.findTasksForExternalChange(integrationId, externalChangeId);
    if (tasks.length === 0) {
      log.info({ integrationId, externalChangeId }, "webhook merged: no task for change, ignoring");
      return;
    }
    await this.dispatchToTasks(tasks, (task) => this.runTaskLifecycle(task.taskId, async () => {
      const current = await this.stateStore.getTask(task.taskId) ?? task;
      if (TERMINAL_STATES.has(current.state)) return;
      if (current.state === "REVIEW_WATCHING") {
        log.info({ taskId: current.taskId, externalChangeId }, "webhook merged: marking review task REVIEW_DONE");
        await this.stateStore.transition(current.taskId, "REVIEW_DONE");
        return;
      }
      if (current.state !== "IN_REVIEW") {
        log.info({ taskId: current.taskId, state: current.state }, "webhook merged: task not IN_REVIEW/REVIEW_WATCHING, ignoring");
        return;
      }
      let repoKey: string | undefined;
      if (gerritProject !== undefined) {
        const resolvedRepoKey = await this.resolveGerritRepoKey(current, integrationId, gerritProject);
        if (resolvedRepoKey === null) {
          log.warn(
            { taskId: current.taskId, integrationId, externalChangeId, gerritProject },
            "webhook merged: Gerrit project did not resolve to one push target"
          );
          return;
        }
        repoKey = resolvedRepoKey;
      }
      log.info({ taskId: current.taskId, integrationId, externalChangeId }, "webhook merged: checking change convergence");
      await this.reviewProgressService.markChangeMerged(current, integrationId, externalChangeId, repoKey);
    }));
  }

  /** Webhook handler: mark the associated tasks as abandoned when a change is externally abandoned. */
  async markChangeAbandoned(integrationId: string, externalChangeId: string): Promise<void> {
    const tasks = await this.findTasksForExternalChange(integrationId, externalChangeId);
    if (tasks.length === 0) {
      log.info({ integrationId, externalChangeId }, "webhook abandoned: no task for change, ignoring");
      return;
    }
    await this.dispatchToTasks(tasks, (task) => this.runTaskLifecycle(task.taskId, async () => {
      const current = await this.stateStore.getTask(task.taskId) ?? task;
      if (TERMINAL_STATES.has(current.state)) return;
      log.info({ taskId: current.taskId, externalChangeId }, "webhook abandoned: marking task ABANDONED");
      await this.handleAbandoned(current, "change was abandoned externally (webhook)");
    }));
  }

  /**
   * Resolve every exact-ID review task across projects, independently from the
   * uniquely resolved coding task and a repository-qualified hosted id's native
   * number within that repository. A review task for
   * `owner/repo#42` therefore never hides the coding task that opened PR 42, and
   * `B#42` can never select repository A's PR/MR 42.
   */
  private async findTasksForExternalChange(integrationId: string, externalChangeId: string): Promise<Task[]> {
    const reviewTasks = await this.stateStore.findReviewTasksByExternalChangeId(integrationId, externalChangeId);
    const tasks = new Map(reviewTasks.map((task) => [task.taskId, task]));
    const exact = await this.stateStore.findTaskByExternalChangeId(integrationId, externalChangeId);
    if (exact !== null) tasks.set(exact.taskId, exact);
    const qualified = parseQualifiedChangeId(externalChangeId);
    if (qualified !== null) {
      const native = await this.stateStore.findTaskByExternalChangeId(
        integrationId,
        qualified.changeId,
        qualified.repository,
      );
      if (native !== null) tasks.set(native.taskId, native);
    }
    return [...tasks.values()];
  }

  /** Apply a webhook step to each task; a failure for one task never skips the others. */
  private async dispatchToTasks(tasks: Task[], step: (task: Task) => Promise<void>): Promise<void> {
    const failures: unknown[] = [];
    for (const task of tasks) {
      try {
        await step(task);
      } catch (err) {
        log.error({ taskId: task.taskId, err }, "webhook step failed for one task");
        failures.push(err);
      }
    }
    if (failures.length > 0) throw failures[0];
  }

  private async resolveGerritRepoKey(
    task: Task,
    integrationId: string,
    gerritProject: string
  ): Promise<string | null> {
    if (!task.projectId || !this.projectMode) return null;
    const pushTargets = await this.projectMode.projectStore.listProjectPushTargets(task.projectId);
    const matchingTargets = pushTargets.filter((target) => {
      if (target.integrationId !== integrationId) return false;
      if (target.repoKey === gerritProject) return true;
      return cloneUrlMatchesGerritProject(target.cloneUrl, gerritProject);
    });
    return matchingTargets.length === 1 ? matchingTargets[0]!.repoKey : null;
  }

  /** Resume an existing task's workflow, typically after a manual retry. */
  async continueTask(taskId: TicketId | ReturnType<typeof makeTaskId>): Promise<void> {
    const task = await this.stateStore.getTask(makeTaskId(String(taskId)));
    if (!task) {
      throw new Error(`Task not found: ${String(taskId)}`);
    }

    await this.runWorkflow(task);
  }

  async abandonTask(taskId: ReturnType<typeof makeTaskId>): Promise<Task> {
    let abandoned: Task | undefined;
    await this.lifecycleCoordinator.cancelTaskAndRun(taskId, async () => {
      const current = await this.stateStore.getTask(taskId);
      if (!current) throw new Error(`Task not found: ${taskId}`);
      abandoned = TERMINAL_STATES.has(current.state)
        ? current
        : await this.stateStore.abandonTask(taskId);
    });
    if (!abandoned) throw new Error(`Task not found: ${taskId}`);
    return abandoned;
  }

  async deleteProject(projectId: import("../interfaces.js").ProjectId): Promise<void> {
    const projectStore = this.projectMode?.projectStore;
    if (!projectStore?.deleteProject) throw new Error("Project deletion is not configured");
    await this.lifecycleCoordinator.deleteProject(
      projectId,
      async () => (await this.stateStore.getAllTasks())
        .filter((task) => task.projectId === projectId)
        .map((task) => task.taskId),
      () => projectStore.deleteProject!(projectId),
    );
  }

  /** Invalidate the cached VCS connector for an integration after a config update. */
  invalidateVcsConnector(integrationId: string): void {
    this.vcsConnectorFactory.invalidate(integrationId);
  }

  /** Resolve the VCS connector for a push target; returns undefined on transient lookup failures. */
  private async tryResolveVcsConnectorForTarget(
    integrationId: string,
    context?: IntegrationBindingContext
  ): Promise<VcsConnector | undefined> {
    return this.projectConnectorResolver.tryResolveVcsConnectorForTarget(integrationId, context);
  }

  /** Resolve the ticket connector for a project-bound task via the project's ticket source. */
  private async resolveTicketConnector(task: Pick<Task, "taskId" | "projectId">): Promise<TicketConnector> {
    return this.projectConnectorResolver.resolveTicketConnector(task);
  }

  /** Resolve the review connector for a project-bound task via review config or push targets. */
  private async resolveReviewConnector(
    task: Pick<Task, "taskId" | "projectId" | "externalChangeId">
  ): Promise<ReviewConnector> {
    return this.projectConnectorResolver.resolveReviewConnector(task);
  }

  /** Drive the state machine from the task's current state, dispatching to the appropriate step. */
  private async runWorkflow(task: Task): Promise<void> {
    // Code-review tasks are managed exclusively by ReviewOrchestrator.
    if (task.taskType === "code-review") {
      log.debug({ taskId: task.taskId, state: task.state }, "skipping code-review task in ticket orchestrator");
      return;
    }

    const activeWorkflow = this.activeWorkflows.get(task.taskId);
    if (activeWorkflow !== undefined) {
      log.debug({ taskId: task.taskId }, "joining active task workflow");
      await activeWorkflow;
      return;
    }

    const workflow = this.runTaskLifecycle(task.taskId, async () => {
      const current = await this.stateStore.getTask(task.taskId);
      if (!current && this.lifecycleCoordinator.wasTaskDeleted(task.taskId)) return;
      await this.executeWorkflow(current ?? task);
    });
    this.activeWorkflows.set(task.taskId, workflow);
    try {
      await workflow;
    } finally {
      if (this.activeWorkflows.get(task.taskId) === workflow) {
        this.activeWorkflows.delete(task.taskId);
      }
    }
  }

  private async runTaskLifecycle(taskId: Task["taskId"], operation: () => Promise<void>): Promise<void> {
    await this.lifecycleCoordinator.runTask(taskId, async (signal) => {
      this.activeTaskSignals.set(taskId, signal);
      try {
        await operation();
      } finally {
        this.activeTaskSignals.delete(taskId);
      }
    });
  }

  private async executeWorkflow(task: Task): Promise<void> {
    // Guard against concurrent re-entry: a task already being driven (e.g. still
    // building context or mid-cycle) must not be picked up again by the
    // stalled-task poll or a second trigger.
    if (this.inFlightTasks.has(task.taskId)) {
      log.debug({ taskId: task.taskId, state: task.state }, "workflow already in flight; skipping re-entry");
      return;
    }
    this.inFlightTasks.add(task.taskId);
    log.info({ taskId: task.taskId, state: task.state }, "running workflow from state");

    // The code-review early-return above guarantees task.state is a CodeGenState here.
    const codeGenState = task.state as CodeGenState;
    try {
      switch (codeGenState) {
        case "DETECTED":
          await this.runFromDetected(task);
          break;
        case "CONTEXT_BUILDING":
          await this.runFromContextBuilding(task);
          break;
        case "AGENT_RUNNING":
          await this.runAgentCycle(task);
          break;
        case "RETRY_CYCLE":
          await this.reviewProgressService.resumeRetry(task, pendingRetryMetadata(await this.stateStore.getStateTransitions(task.taskId)));
          break;
        case "IN_REVIEW":
          await this.checkReviewProgress(task);
          break;
        case "FEEDBACK_PROCESSING":
          await this.processFeedback(task);
          break;
        case "MERGED":
        case "CLOSING":
          await this.closeTicket(task);
          break;
        case "DONE":
        case "FAILED":
        case "ABANDONED":
          break;
        default: {
          const _exhaustive: never = codeGenState;
          log.warn({ state: _exhaustive }, "unhandled code-gen state in runWorkflow");
        }
      }
    } catch (err) {
      await this.handleFatalError(task, err);
    } finally {
      this.inFlightTasks.delete(task.taskId);
    }
  }

  /** Transition a detected ticket to context-building: mark in-progress and add a start note. */
  private async runFromDetected(task: Task): Promise<void> {
    const ticketConnector = await this.resolveTicketConnector(task);
    await ticketConnector.getTicket(task.ticketId);
    await ticketConnector.transitionToInProgress(task.ticketId);
    await this.addTicketNote(
      task,
      `Virtual Engineer (task ${task.taskId}) is starting work on this ticket.`
    );
    task = await this.stateStore.transition(task.taskId, "CONTEXT_BUILDING");
    await this.runFromContextBuilding(task);
  }

  /** Advance context-building to the first agent cycle. */
  private async runFromContextBuilding(task: Task): Promise<void> {
    await this.runAgentCycle(task);
  }

  /** Execute one agent cycle: build context, invoke the agent, push changes, and advance state. */
  private async runAgentCycle(task: Task, reviewFeedback: FeedbackItem[] = []): Promise<void> {
    let cycleLease: import("./concurrencyTracker.js").ConcurrencyLease | null = null;
    let pendingRetry: Task | null = null;
    const projectIdForCycle = task.projectId ?? (await this.stateStore.getTask(task.taskId))?.projectId ?? null;
    if (!task.projectId && projectIdForCycle) {
      task.projectId = projectIdForCycle;
    }
    const existingRunningCycle = task.state === "AGENT_RUNNING" && task.cycleCount > 0
      ? (await this.stateStore.getAgentCycles(task.taskId)).find(
          (cycle) => cycle.cycleNumber === task.cycleCount && cycle.result.status === "running"
        )
      : undefined;
    if (task.state === "AGENT_RUNNING" && task.cycleCount > 0 && existingRunningCycle === undefined) {
      task = await this.stateStore.transition(task.taskId, "RETRY_CYCLE", undefined, "AGENT_RUNNING");
    }
    const isRetryCycle = task.state === "RETRY_CYCLE";
    try {
      if (projectIdForCycle && this.projectMode?.concurrencyTracker) {
        const project = await this.projectMode.projectStore.getProjectById(projectIdForCycle);
        if (project) {
          const signal = this.activeTaskSignals.get(task.taskId);
          if (signal === undefined) {
            throw new Error(
              `Missing lifecycle signal while acquiring concurrency slot for task ${task.taskId}`
            );
          }
          try {
            cycleLease = await this.projectMode.concurrencyTracker.acquireWhenAvailable(
              project.id, project.agentId, signal, task.taskId, task.createdAt.getTime(),
            );
          } catch (err) {
            if (signal.aborted === true) return;
            if (err instanceof ConcurrencyDrainError) {
              log.info({ taskId: task.taskId, state: task.state }, "shutdown began before the agent cycle started; startup recovery resumes it with its persisted feedback");
              return;
            }
            throw err;
          }
        }
      }

      const ticketConnector = await this.resolveTicketConnector(task);
      const ticket = await ticketConnector.getTicket(task.ticketId);
      const priorFeedback = await this.buildPriorFeedback(task, reviewFeedback);
      const currentCycle = task.state === "AGENT_RUNNING" && task.cycleCount > 0
        ? existingRunningCycle
        : undefined;
      const runningResult = {
        status: "running" as const,
        modifiedFiles: [],
        summary: "",
        agentLogs: "",
        metadata: {},
      };
      let cycleNumber: number;
      if (currentCycle !== undefined) {
        cycleNumber = currentCycle.cycleNumber;
        await this.stateStore.saveAgentCycle(task.taskId, cycleNumber, runningResult);
      } else {
        task = await this.stateStore.transition(task.taskId, "AGENT_RUNNING");
        cycleNumber = await this.stateStore.startAgentCycle(task.taskId, runningResult);
      }

      log.info({ taskId: task.taskId, cycleNumber }, "starting agent cycle");

      let handle: WorkspaceHandle | undefined;
      try {
      if (!task.projectId || !this.projectMode || !this.workspaceRunner.prepareProjectWorkspace) {
        throw new Error(
          `Task ${task.taskId} is not project-bound; project-mode is the only supported workflow.`
        );
      }
      let cloneUrl: string;
      let cloneBranch: string;
      let projectPushTargets: import("../interfaces.js").ProjectPushTargetRecord[] = [];
      let projectRecord: ProjectRecord | null = null;

      projectRecord = await this.projectMode.projectStore.getProjectById(task.projectId);
      if (!projectRecord) {
        throw new Error(`Project not found for task: ${task.projectId}`);
      }
      projectPushTargets = await this.projectMode.projectStore.listProjectPushTargets(task.projectId);
      if (projectPushTargets.length === 0) {
        throw new Error(`Project "${projectRecord.name}" (${task.projectId}) has no push targets configured`);
      }
      const existingChanges = await this.stateStore.getChangesForTask(task.taskId);
      for (const change of existingChanges) {
        if (change.status === "NO_CHANGE" || change.status === "ORPHANED") continue;
        const targetStillConfigured = projectPushTargets.some(
          (target) => target.integrationId === change.integrationId && target.repoKey === change.repoKey,
        );
        if (!targetStillConfigured) {
          throw new ProjectReconfigurationIncompatibleError(
            `Project reconfiguration removed or reassigned repository "${change.repoKey}" for active change "${change.changeId}" (integration "${change.integrationId}"). Manual retry is required.`,
          );
        }
      }
      const vendorComponents = (await this.projectMode.projectStore.listProjectVendorComponents?.(task.projectId) ?? [])
        .map((component) => ({
          sourcePath: component.sourcePath,
          localPath: component.localPath,
          origin: component.origin,
        }));
      const sortedTargets = [...projectPushTargets].sort((a, b) => a.commitOrder - b.commitOrder);
      const root = sortedTargets.find((t) => t.localPath === ".") ?? sortedTargets[0]!;
      cloneUrl = root.cloneUrl;
      cloneBranch = root.targetBranch;
      log.info(
        { taskId: task.taskId, projectId: task.projectId, targetCount: projectPushTargets.length },
        "preparing project-mode workspace"
      );

      const readPushIntegration = async (id: string): Promise<Integration | null> => {
        try {
          return await (this.integrationStore ?? (this.stateStore as unknown as IntegrationStore)).getIntegration(id);
        } catch {
          throw new Error("Could not read push integration configuration");
        }
      };
      const integrationIds = [...new Set(projectPushTargets.map((target) => target.integrationId))];
      const integrationSnapshots = new Map(await Promise.all(integrationIds.map(async (id) => {
        const integration = await readPushIntegration(id);
        return [id, integration && { ...integration }] as const;
      })));
      const isIntegrationCurrent = async (id: string): Promise<boolean> =>
        pushIntegrationFingerprint(integrationSnapshots.get(id) ?? null)
          === pushIntegrationFingerprint(await readPushIntegration(id));
      const enrichment = await enrichPushTargets(projectPushTargets, {
        getIntegration: (id) => Promise.resolve(integrationSnapshots.get(id) ?? null),
        resolveIntegrationConfig: (integration) => this.projectConnectorResolver.resolveIntegrationConfig(integration),
        resolveVcsConnectorForTarget: (id, context) =>
          this.projectConnectorResolver.resolveVcsConnectorForTarget(id, context, integrationSnapshots.get(id) ?? null),
      });
      if (!enrichment.ok) throw new Error(enrichment.reason);

      const activeHandle = await this.workspaceRunner.createWorkspace(task.taskId);
      handle = activeHandle;
      const cloneResult = await this.workspaceRunner.prepareProjectWorkspace(
        activeHandle,
        enrichment.targets,
        projectRecord.postCloneScript,
        enrichment.targets.find((target) => target.id === root.id)?.sshKnownHostsPath
      );
      if (!cloneResult.success) {
        throw new Error(`Failed to prepare project workspace: ${cloneResult.error ?? "unknown error"}`);
      }

      const commitMessage = this.buildCommitMessage(task, ticket.subject);
      let projectAgentRuntime: ProjectAgentRuntime;
      try {
        projectAgentRuntime = await this.resolveProjectAgentRuntime(projectRecord);
      } catch (err) {
        await this.handleFatalError(task, err);
        return;
      }
      const resolvedCopilotModel = projectAgentRuntime.config.model?.trim() || undefined;
      const providerOptions = resolveProviderOptions(projectAgentRuntime.config.extra);
      if (!resolvedCopilotModel) {
        log.warn(
          { taskId: task.taskId, projectId: projectRecord?.id ?? null },
          "no model resolved from project agent config — container will use adapter default (DEFAULT_COPILOT_MODEL)"
        );
      }
      const rootConnector = await this.projectConnectorResolver.resolveVcsConnectorForTarget(
        root.integrationId,
        { repoKey: root.repoKey, targetBranch: root.targetBranch },
        integrationSnapshots.get(root.integrationId) ?? null,
      );
      const pushRef = await this.resolvePushRef(task, () =>
        rootConnector.buildPushSpec(cloneBranch, task.taskId, ticket.subject).ref
      );

      const hasPriorPatchset = await this.checkoutPriorPatchset(task, cycleNumber, activeHandle, root, rootConnector);
      const defaultIdentity = { name: this.config.gitAuthorName, email: this.config.gitAuthorEmail };
      const identityLookups = new Map<string, Promise<GitCommitIdentity>>();
      const targetSettings = await Promise.all(projectPushTargets.map(async (target) => {
        const connector = target.id === root.id
          ? rootConnector
          : await this.projectConnectorResolver.tryResolveVcsConnectorForTarget(
            target.integrationId,
            { repoKey: target.repoKey, targetBranch: target.targetBranch },
            integrationSnapshots.get(target.integrationId) ?? null,
          );
        let lookup = identityLookups.get(target.integrationId);
        if (lookup === undefined && connector?.resolveCommitIdentity !== undefined) {
          lookup = connector.resolveCommitIdentity();
          identityLookups.set(target.integrationId, lookup);
        }
        return {
          target,
          connector,
          identity: await lookup ?? defaultIdentity,
          useChangeIdContinuity: connector?.useChangeIdContinuity === true,
        };
      }));
      const commitIdentities = new Map<number, GitCommitIdentity>(
        targetSettings.map(({ target, identity }) => [target.id, identity]),
      );
      const changeIdContinuityRepoKeys = new Set(
        targetSettings.filter((settings) => settings.useChangeIdContinuity).map(({ target }) => target.repoKey),
      );
      const context = await buildAgentTaskContext({
        task,
        ticket,
        cycleNumber,
        hasPriorPatchset,
        commitMessage,
        cloneBranch,
        cloneUrl,
        pushRef,
        handle: activeHandle,
        priorFeedback,
        projectAgentRuntime,
        resolvedCopilotModel,
        providerOptions,
        useChangeIdContinuity: rootConnector.useChangeIdContinuity,
        changeIdContinuityRepoKeys,
        projectPushTargets,
        vendorComponents,
        projectRecord,
        agentContainerImage: this.config.agentContainerImage,
        rootCommitIdentity: commitIdentities.get(root.id) ?? defaultIdentity,
        commitIdentities,
        getChangesForTask: (taskId) => this.stateStore.getChangesForTask(taskId),
      });

      const agentResult = await this.withTimeout(
        (abortSignal) => this.workspaceRunner.runAgent(
          activeHandle,
          { ...context, abortSignal },
          projectAgentRuntime.adapter,
        ),
        this.config.agentTimeoutMs,
        `Agent timed out after ${this.config.agentTimeoutMs}ms`
      );

      // Normalize result to support both flat (single-repo) and repo-grouped (multi-repo) formats.
      let normalizedResult = normalizeAgentResult(agentResult);
      const fileCount = getModifiedFileCount(agentResult.modifiedFiles);

      log.info(
        { taskId: task.taskId, status: normalizedResult.status, files: fileCount },
        "agent cycle completed"
      );
      clearTaskEventBuffer(task.taskId);

      // Guard: the task may have been abandoned/deleted while the agent was
      // running (e.g. webhook change-abandoned + admin delete).  Re-read from
      // the database before writing any child rows to avoid FK violations.
      const freshTask = await this.stateStore.getTask(task.taskId);
      if (!freshTask) {
        log.warn({ taskId: task.taskId }, "task no longer exists after agent cycle; discarding result");
        return;
      }
      if (TERMINAL_STATES.has(freshTask.state)) {
        const summary = `Agent result discarded because task reached ${freshTask.state}`;
        await this.stateStore.saveAgentCycle(task.taskId, cycleNumber, {
          status: "failed",
          modifiedFiles: [],
          summary,
          agentLogs: "",
          metadata: { error: summary, cancelled: true },
        });
        log.warn(
          { taskId: task.taskId, state: freshTask.state },
          "task reached terminal state while agent was running; discarding result"
        );
        return;
      }

      if (normalizedResult.status === "success") {
        const unchanged = await Promise.all(integrationIds.map((id) => isIntegrationCurrent(id).catch(() => false)));
        if (unchanged.includes(false)) {
          const summary = "Push integration configuration changed or became unreadable during the agent cycle; discarding the result";
          log.warn({ taskId: task.taskId, cycleNumber }, summary);
          normalizedResult = discardStaleResult(normalizedResult, summary);
        }
      }

      if (normalizedResult.status === "no_change") {
        await this.stateStore.saveAgentCycle(task.taskId, cycleNumber, normalizedResult);
        await this.handleNoChange(task, cycleNumber);
        return;
      }

      if (normalizedResult.status === "failed") {
        await this.stateStore.saveAgentCycle(task.taskId, cycleNumber, normalizedResult);
        const overflowReason = describeContextOverflow(normalizedResult.summary);
        if (overflowReason !== null) {
          await this.handleAbandoned(task, overflowReason, { notifyTicket: false });
          return;
        }
        if (cycleNumber >= this.config.maxAgentCycles) {
          await this.handleAbandoned(task, `Agent failed after ${cycleNumber} cycles`);
          return;
        }

        const retryMetadata = isRetryCycle
          ? pendingRetryMetadata(await this.stateStore.getStateTransitions(task.taskId))
          : undefined;
        pendingRetry = await this.stateStore.transition(task.taskId, "RETRY_CYCLE", retryMetadata);
      } else {
        const hasAgentCommits = agentResult.commits != null && agentResult.commits.length > 0;

        if (rootConnector.useChangeIdContinuity && !agentResult.externalChangeId && !hasAgentCommits) {
          throw new Error("Agent reported success but did not return a Gerrit Change-Id or commits");
        }

        await this.stateStore.saveAgentCycle(task.taskId, cycleNumber, normalizedResult);

        // For Gerrit: agent commits[] are pre-validated; each becomes a separate change (topic-grouped).
        // For GitLab: all N commits land in one MR via force-push.
        let stalePush: StalePushIntegrationError | undefined;
        if (task.projectId && this.projectMode && projectPushTargets.length > 0) {
          try {
            await this.pushProjectChanges(
              task,
              activeHandle,
              projectPushTargets,
              commitMessage,
              agentResult.commits,
              projectRecord.gerritTopicOverride,
              new Map(targetSettings.map(({ target, connector }) => [target.id, connector])),
              isIntegrationCurrent,
            );
          } catch (err) {
            if (!(err instanceof StalePushIntegrationError)) throw err;
            stalePush = err;
          }
        }

        if (stalePush !== undefined) {
          const summary = `${stalePush.message}; discarding the result`;
          log.warn({ taskId: task.taskId, cycleNumber }, summary);
          await this.stateStore.saveAgentCycle(task.taskId, cycleNumber, discardStaleResult(normalizedResult, summary));
          if (cycleNumber >= this.config.maxAgentCycles) {
            await this.handleAbandoned(task, `Agent failed after ${cycleNumber} cycles`);
            return;
          }
          const retryMetadata = isRetryCycle
            ? pendingRetryMetadata(await this.stateStore.getStateTransitions(task.taskId))
            : undefined;
          pendingRetry = await this.stateStore.transition(task.taskId, "RETRY_CYCLE", retryMetadata);
        } else {
          task = await this.stateStore.transition(task.taskId, "IN_REVIEW");
          const ticketConn = await this.resolveTicketConnector(task);
          await ticketConn.transitionToInReview(task.ticketId);

          // Opt-in (default off): post the review URL(s) as a ticket note. A fix may
          // land in a different repo than the ticket, so the full URL is unambiguous.
          // Only on cycle 1 — later cycles add patchsets to the same change/URL.
          if (projectRecord?.postReviewLinkToTicket && cycleNumber === 1) {
            const changes = await this.stateStore.getChangesForTask(task.taskId);
            const links = changes
              .filter((c) => c.status !== "NO_CHANGE" && c.status !== "ORPHANED" && c.reviewUrl)
              .map((c) => `${c.repoKey}: ${c.reviewUrl}`);
            if (links.length > 0) {
              await this.addTicketNote(task, `Virtual Engineer opened a review:\n\n${links.join("\n")}`, false);
            }
          }
        }
      }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "Agent cycle failed";
        await this.stateStore.saveAgentCycle(task.taskId, cycleNumber, {
          status: "failed",
          modifiedFiles: [],
          summary: message,
          agentLogs: "",
          metadata: { error: message },
        }).catch((saveErr: unknown) => {
          log.warn({ err: saveErr, taskId: task.taskId }, "failed to save agent failure cycle");
        });
        clearTaskEventBuffer(task.taskId);
        throw err;
      } finally {
        if (handle !== undefined) {
          try {
            await this.workspaceRunner.destroyWorkspace(handle);
          } catch (err) {
            log.warn(
              { taskId: task.taskId, err },
              "workspace cleanup failed (non-fatal, task state unaffected)"
            );
          }
        }
      }
    } finally {
      if (cycleLease !== null && this.projectMode?.concurrencyTracker) {
        this.projectMode.concurrencyTracker.release(cycleLease);
      }
    }
    if (pendingRetry) {
      await this.runAgentCycle(pendingRetry, reviewFeedback);
    }
  }

  /**
   * On retry cycles with Change-Id continuity, fetch the existing Gerrit patchset into
   * the volume so the agent starts from its previous work rather than a blank slate.
   *
   * For multi-commit pushes, the primary change (commitIndex 0) is checked out as
   * detached HEAD, then commits 1..N are cherry-picked on top in order.
   * Cherry-pick failures for secondary commits are non-fatal (logged and skipped).
   */
  /**
   * Returns `true` if a prior patchset was successfully checked out into the
   * workspace volume (so the agent can amend existing commits), `false` if no
   * patchset was applied (first cycle, non-Gerrit connector, no stored change,
   * or checkout failure).
   */
  private async checkoutPriorPatchset(
    task: Task,
    cycleNumber: number,
    handle: WorkspaceHandle,
    root: ProjectPushTargetRecord,
    rootConnector: VcsConnector
  ): Promise<boolean> {
    if (cycleNumber <= 1 || !rootConnector.useChangeIdContinuity) return false;
    if (!rootConnector.resolvePatchsetOptions) return false;
    if (!this.workspaceRunner.applyPriorPatchset) return false;

    const storedChanges = await this.stateStore.getChangesForTask(task.taskId);
    const rootChanges = storedChanges
      .filter((c) => c.repoKey === root.repoKey && c.status !== "NO_CHANGE" && c.changeId !== "")
      .sort((a, b) => a.commitIndex - b.commitIndex);

    const primaryChange = rootChanges.find((c) => c.commitIndex === 0);
    if (!primaryChange) return false;

    try {
      const patchsetOpts = await rootConnector.resolvePatchsetOptions(primaryChange.changeId);
      // The connector cannot know the repo path; supply the full clone URL
      // (base + repo) so `git fetch` has a valid remote to pull refs/changes from.
      await this.workspaceRunner.applyPriorPatchset(handle, { ...patchsetOpts, vcsBaseUrl: root.cloneUrl });
      log.info(
        { taskId: task.taskId, changeId: primaryChange.changeId, revisionNumber: patchsetOpts.revisionNumber, patchset: patchsetOpts.patchset },
        "checked out existing patchset for retry cycle"
      );

      // Cherry-pick secondary commits (indices 1..N) on top of the primary.
      // Each is a separate Gerrit change; resolve its latest patchset and cherry-pick.
      const secondaryChanges = rootChanges.filter((c) => c.commitIndex > 0);
      if (secondaryChanges.length > 0 && this.workspaceRunner.cherryPickPriorPatchset) {
        for (const change of secondaryChanges) {
          try {
            const secOpts = await rootConnector.resolvePatchsetOptions(change.changeId);
            await this.workspaceRunner.cherryPickPriorPatchset(handle, { ...secOpts, vcsBaseUrl: root.cloneUrl });
            log.info(
              { taskId: task.taskId, changeId: change.changeId, commitIndex: change.commitIndex, revisionNumber: secOpts.revisionNumber, patchset: secOpts.patchset },
              "cherry-picked secondary patchset for retry cycle"
            );
          } catch (err) {
            log.warn(
              { taskId: task.taskId, changeId: change.changeId, commitIndex: change.commitIndex, err },
              "failed to cherry-pick secondary patchset; agent will see partial history"
            );
            // Stop cherry-picking further commits — they likely depend on this one.
            break;
          }
        }
      }
      return true;
    } catch (err) {
      log.warn(
        { taskId: task.taskId, changeId: primaryChange.changeId, err },
        "failed to checkout patchset for retry; agent will work from fresh clone"
      );
      return false;
    }
  }

  /** Resolve the per-project agent adapter and resolved config from the project's agent record. */
  private async resolveProjectAgentRuntime(project: ProjectRecord | null): Promise<ProjectAgentRuntime> {
    return this.agentRuntimeResolver.resolve(project);
  }

  /** Poll review system status; advance to MERGED, trigger a retry cycle, or stay IN_REVIEW. */
  /** Whether this task's project opts in to treating CI build failures as actionable feedback (default off). */
  private async projectReactsToCiFailures(task: Task): Promise<boolean> {
    if (!task.projectId || !this.projectMode) return false;
    const project = await this.projectMode.projectStore.getProjectById(task.projectId);
    return project?.reactToCiFailures ?? false;
  }

  private async checkReviewProgress(task: Task, stream?: StreamFeedback): Promise<void> {
    await this.reviewProgressService.check(task, stream);
  }

  /**
   * Returns the task's persisted pushRef if set, otherwise computes one via `compute()`,
   * persists it, and returns it. Guarantees a stable branch name across resume/retry cycles.
   */
  private async resolvePushRef(
    task: Pick<Task, "taskId" | "pushRef">,
    compute: () => string,
  ): Promise<string> {
    if (task.pushRef) {
      return task.pushRef;
    }
    const ref = compute();
    await this.stateStore.setTaskPushRef(task.taskId, ref);
    return ref;
  }

  /**
   * Project-mode push: for each push target sorted by `commitOrder`, dirty-check and push.
   * Clean repos are recorded as NO_CHANGE. Per-target failures are isolated.
   */
  private async pushProjectChanges(
    task: Task,
    handle: WorkspaceHandle,
    pushTargets: ProjectPushTargetRecord[],
    fallbackCommitMessage: string,
    agentCommits: import("../interfaces.js").CommitDescriptor[] | undefined = undefined,
    topicOverride: string | null = null,
    preparedConnectors?: ReadonlyMap<number, VcsConnector | undefined>,
    isIntegrationCurrent?: (integrationId: string) => Promise<boolean>,
  ): Promise<void> {
    return this.projectPushService.pushProjectChanges(
      task,
      handle,
      pushTargets,
      fallbackCommitMessage,
      agentCommits,
      topicOverride,
      preparedConnectors,
      isIntegrationCurrent,
    );
  }

  /** Re-enter review progress check from the FEEDBACK_PROCESSING state. */
  private async processFeedback(task: Task): Promise<void> {
    await this.checkReviewProgress(task);
  }

  /** Transition to CLOSING, close the external ticket with retry, and mark the task DONE. */
  private async closeTicket(task: Task): Promise<void> {
    task = await this.stateStore.transition(task.taskId, "CLOSING");
    const perRepoChanges = await this.stateStore.getChangesForTask(task.taskId);
    const firstActive = perRepoChanges.find((c) => c.status !== "NO_CHANGE" && c.status !== "ORPHANED");
    const changeRef = firstActive?.reviewUrl || `change ${task.externalChangeId ?? ""}`;

    const ticketConnector = await this.resolveTicketConnector(task);

    try {
      const closeResult = await pRetry(
        async () => {
          try {
            await ticketConnector.closeTicket(
              task.ticketId,
              `Virtual Engineer: ${changeRef} has been merged. Closing ticket automatically.`
            );
            return "closed" as const;
          } catch (err) {
            if (this.isTicketNotFoundError(err)) {
              return "not_found" as const;
            }
            throw err;
          }
        },
        { retries: this.config.ticketCloseMaxRetries ?? 5, minTimeout: this.config.ticketCloseRetryMinTimeoutMs ?? 5000 }
      );

      if (closeResult === "not_found") {
        log.warn(
          { taskId: task.taskId, ticketId: task.ticketId },
          "Redmine ticket no longer exists during close; marking task done"
        );
      }

      await this.stateStore.transition(task.taskId, "DONE");
      log.info({ taskId: task.taskId, ticketId: task.ticketId }, "task DONE — ticket closed");
    } catch (err) {
      await this.stateStore.setFailureReason(
        task.taskId,
        `Ticket close failed (change is merged): ${err instanceof Error ? err.message : String(err)}`
      );
      await this.stateStore.transition(task.taskId, "FAILED");
    }
  }

  /** Abandon a task when the agent cycle produced no file changes. */
  private async handleNoChange(task: Task, cycleNumber: number): Promise<void> {
    const reason = `Agent produced no changes after cycle ${cycleNumber}`;
    log.warn({ taskId: task.taskId }, reason);
    await this.stateStore.setFailureReason(task.taskId, reason);
    await this.stateStore.transition(task.taskId, "ABANDONED");
    await this.notifyTicketFailure(task, reason);
  }

  /** Persist a failure reason and abandon the task through the dedicated mutator, then notify the ticket. */
  private async handleAbandoned(
    task: Task,
    reason: string,
    options: { notifyTicket?: boolean } = {},
  ): Promise<void> {
    log.warn({ taskId: task.taskId, reason }, "task abandoned");
    await this.stateStore.setFailureReason(task.taskId, reason);
    await this.stateStore.abandonTask(task.taskId);
    if (options.notifyTicket !== false) {
      await this.notifyTicketFailure(task, reason);
    }
  }

  /** Handle unexpected errors by persisting them and transitioning the task to FAILED. */
  private async handleFatalError(task: Task, err: unknown): Promise<void> {
    // If the task no longer exists (deleted externally while running), there is
    // nothing to persist — log and bail out.
    let current: Task | null;
    try {
      current = await this.stateStore.getTask(task.taskId);
    } catch (readErr: unknown) {
      log.error(
        { taskId: task.taskId, err: readErr },
        "failed to re-read task state; continuing fatal error handling",
      );
      current = task;
    }
    if (!current) {
      log.warn({ taskId: task.taskId, err }, "task no longer exists; cannot record fatal error");
      return;
    }

    if (TERMINAL_STATES.has(current.state)) {
      log.warn(
        { taskId: task.taskId, currentState: current.state, err },
        "task reached a terminal state before fatal error handling; preserving it",
      );
      return;
    }

    if (this.isTicketNotFoundError(err)) {
      const reason = `Ticket ${task.ticketId} (${task.ticketSourceLabel}) was not found`;
      log.warn({ taskId: task.taskId, ticketId: task.ticketId, err }, "ticket missing during task execution");

      try {
        await this.stateStore.setFailureReason(task.taskId, reason);
        await this.stateStore.transition(task.taskId, "FAILED", { error: reason });
      } catch (innerErr) {
        log.error({ taskId: task.taskId, innerErr }, "failed to record fatal error in state store");
      }

      return;
    }

    const reason = err instanceof Error ? err.message : String(err);
    const overflowReason = describeContextOverflow(err);
    const safeReason = overflowReason ?? redactUrls(reason);
    log.error({ taskId: task.taskId, err: safeReason }, "fatal task error");
    try {
      await this.stateStore.setFailureReason(task.taskId, safeReason);
      await this.stateStore.transition(task.taskId, "FAILED", { error: safeReason });
      // Infrastructure / connectivity / config errors (e.g. the Gerrit SSH
      // connection cannot be established) are already surfaced in the admin UI.
      // Posting them as a ticket note duplicates that view and adds noise to the
      // ticket-following process, so skip the notification for those.
      if (overflowReason !== null) {
        log.warn(
          { taskId: task.taskId, ticketId: task.ticketId },
          "prompt exceeded the model context window — skipping ticket failure note"
        );
      } else if (err instanceof ProjectReconfigurationIncompatibleError || isInfrastructureError(err)) {
        log.warn(
          { taskId: task.taskId, ticketId: task.ticketId },
          err instanceof ProjectReconfigurationIncompatibleError
            ? "project reconfiguration made the task incompatible — skipping ticket failure note"
            : "infrastructure error — skipping ticket failure note"
        );
      } else {
        await this.notifyTicketFailure(task, `Virtual Engineer encountered an error: ${safeReason}`);
      }
    } catch (innerErr) {
      log.error({ taskId: task.taskId, innerErr }, "failed to record fatal error in state store");
    }
  }

  /** Post a failure note to the external ticket to inform stakeholders. */
  private async notifyTicketFailure(task: Task, reason: string): Promise<void> {
    await this.addTicketNote(
      task,
      `Virtual Engineer was unable to complete this task.\n\nReason: ${reason}\n\nTask ID: ${task.taskId}`,
      false
    );
  }

  /** Append a note to the external ticket, returning false on non-fatal errors. */
  private async addTicketNote(
    task: Pick<Task, "taskId" | "ticketId" | "projectId">,
    note: string,
    isPrivate = false
  ): Promise<boolean> {
    try {
      const ticketConnector = await this.resolveTicketConnector(task);
      await ticketConnector.addNote(task.ticketId, note, isPrivate);
      return true;
    } catch (err) {
      if (this.isTicketNotFoundError(err)) {
        log.warn({ taskId: task.taskId, ticketId: task.ticketId }, "skipping note because ticket no longer exists");
        return false;
      }

      if (this.isTicketApiError(err)) {
        log.warn(
          { taskId: task.taskId, ticketId: task.ticketId, statusCode: (err).statusCode, err },
          "failed to add note to ticket (non-fatal)"
        );
        return false;
      }

      log.warn({ taskId: task.taskId, ticketId: task.ticketId, err }, "failed to add note to ticket (non-fatal)");
      return false;
    }
  }

  /**
   * Collect prior agent-cycle failure logs as feedback items for the next cycle.
   * Logs of a cycle discarded for stale push settings describe a successful run,
   * so they are not reported to the agent as a failure.
   */
  private async buildPriorFeedback(task: Task, reviewFeedback: FeedbackItem[] = []): Promise<FeedbackItem[]> {
    const cycles = await this.stateStore.getAgentCycles(task.taskId);
    const feedback: FeedbackItem[] = [];
    const lastCycle = cycles.at(-1);
    if (
      lastCycle?.result.status === "failed"
      && lastCycle.result.agentLogs
      && lastCycle.result.metadata["stalePushIntegration"] !== true
    ) {
      feedback.push({
        source: "lint_failure",
        content: lastCycle.result.agentLogs.slice(0, 3000),
      });
    }
    return [...feedback, ...reviewFeedback];
  }

  /**
   * Fallback commit message used when the agent-worker does not return a valid
   * Conventional Commits message. Produces a clean `feat: <subject>` string
   * (max 72 chars, no trailing period). The agent-provided message is preferred
   * when it passes validation in CopilotAdapter.
   */
  private buildCommitMessage(_task: Task, ticketSubject: string): string {
    const subject = ticketSubject.slice(0, 72).replace(/\.$/, "");
    return `feat: ${subject}`;
  }

  /** Abort an operation at its deadline and await its termination before rejecting. */
  private withTimeout<T>(
    operation: Promise<T> | ((signal: AbortSignal) => Promise<T>),
    timeoutMs: number,
    message: string,
  ): Promise<T> {
    const controller = new AbortController();
    if (typeof operation !== "function") {
      const wrappedPromise = new Promise<T>((resolve, reject) => {
        const legacyTimer = setTimeout(() => {
          clearTimeout(legacyTimer);
          reject(new Error(message));
        }, timeoutMs);
        operation.then(
          (value) => {
            clearTimeout(legacyTimer);
            resolve(value);
          },
          (err: unknown) => {
            clearTimeout(legacyTimer);
            reject(toRejectionError(err));
          },
        );
      });
      void wrappedPromise.catch(() => undefined);
      return wrappedPromise;
    }
    return (async (): Promise<T> => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      try {
        return await operation(controller.signal);
      } catch (err) {
        if (timedOut) throw new Error(message);
        throw err;
      } finally {
        clearTimeout(timer);
      }
    })();
  }

  /** Type guard: true when the error originates from a missing ticket. */
  private isTicketNotFoundError(err: unknown): err is TicketNotFoundError {
    return err instanceof TicketNotFoundError;
  }

  /** Type guard: true when the error is a ticket API HTTP error. */
  private isTicketApiError(err: unknown): err is TicketApiError {
    return err instanceof TicketApiError;
  }
}
