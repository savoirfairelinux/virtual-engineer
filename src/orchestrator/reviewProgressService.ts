import { z } from "zod";
import type { ExternalChangeId, TaskId } from "../domain/identifiers.js";
import { isSameRepository, makeExternalChangeId, parseQualifiedChangeId } from "../domain/identifiers.js";
import type { ChangePerRepository, Task, TaskState } from "../domain/tasks.js";
import type {
  FeedbackItem,
  IntegrationBindingContext,
  ReviewChangeStatus,
  ReviewComment,
  ReviewConnector,
} from "../interfaces.js";
import { getLogger } from "../logger.js";
import type { VcsConnector } from "../vcs/vcsConnector.js";
import {
  isCiFeedbackComment,
  pendingRetryFeedback,
  retryFeedbackMetadata,
  type ReviewFeedbackScope,
} from "./feedbackProcessor.js";

const log = getLogger("review-progress");

type ReviewProgressConnector = ReviewConnector | VcsConnector;

type ChangeCommentScope = Pick<ChangePerRepository, "changeId" | "integrationId" | "repoKey">;

export interface StreamFeedback {
  integrationId: string;
  changeId: string;
  repoKey: string | undefined;
  comments: ReviewComment[];
}

/** Comments processed for one change row, resolved later on that row's own connector. */
interface ProcessedChangeComments {
  change: ChangeCommentScope;
  comments: ReviewComment[];
}

const savedComments = z.array(z.object({
  id: z.string(),
  author: z.string(),
  message: z.string(),
  filePath: z.string().optional(),
  line: z.number().optional(),
  unresolved: z.boolean(),
  patchset: z.number(),
  updatedAt: z.iso.datetime().transform((value) => new Date(value)),
  reviewSystem: z.enum(["gerrit", "gitlab", "github"]).optional(),
}));

const savedCommentResolution = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("task"), changeId: z.string(), comments: savedComments }),
  z.object({
    scope: z.literal("repository"),
    changes: z.array(z.object({
      change: z.object({ changeId: z.string(), integrationId: z.string(), repoKey: z.string() }),
      comments: savedComments,
    })),
  }),
]);

/** Legacy task-level ids carry no repository; the store already scoped the task to the event repository. */
function matchesExternalChangeId(recordedChangeId: string, eventChangeId: string): boolean {
  return recordedChangeId === eventChangeId
    || parseQualifiedChangeId(eventChangeId)?.changeId === recordedChangeId;
}

/** A qualified hosted event matches a change row only for the same native number and repository. */
function matchesChangeRow(change: ChangePerRepository, eventChangeId: string): boolean {
  if (change.changeId === eventChangeId) return true;
  const qualified = parseQualifiedChangeId(eventChangeId);
  return qualified !== null
    && change.changeId === qualified.changeId
    && isSameRepository(change.repoKey, qualified.repository);
}

export interface ReviewProgressDependencies {
  getChangesForTask(taskId: TaskId): Promise<ChangePerRepository[]>;
  transition(taskId: TaskId, state: TaskState, metadata?: Record<string, unknown>): Promise<Task>;
  updateChangeStatus(taskId: TaskId, changeRowId: string, status: ReviewChangeStatus): Promise<void>;
  getTask(taskId: TaskId): Promise<Task | null>;
  resolveReviewConnector(task: Pick<Task, "taskId" | "projectId" | "externalChangeId">): Promise<ReviewConnector>;
  resolveVcsConnector(
    integrationId: string,
    context: IntegrationBindingContext
  ): Promise<VcsConnector | undefined>;
  /** Review connector bound to one repository of an integration, or null when unavailable. */
  resolveRepositoryReviewConnector(integrationId: string, repoKey: string): Promise<ReviewConnector | null>;
  getDefaultVcsConnector(): VcsConnector | undefined;
  extractNewFeedback(
    taskId: TaskId,
    changeId: ExternalChangeId,
    comments: ReviewComment[],
    scope?: ReviewFeedbackScope,
  ): Promise<readonly [FeedbackItem[], ReviewComment[]]>;
  reactsToCiFailures(task: Task): Promise<boolean>;
  getMaxAgentCycles(): number;
  runAgentCycle(task: Task, feedback: FeedbackItem[]): Promise<void>;
  closeTicket(task: Task): Promise<void>;
  abandonTask(task: Task, reason: string): Promise<void>;
}

export class ReviewProgressService {
  constructor(private readonly dependencies: ReviewProgressDependencies) {}

  async resumeRetry(task: Task, metadata: Record<string, unknown>): Promise<void> {
    await this.dependencies.runAgentCycle(task, pendingRetryFeedback(metadata));
    if (metadata["commentResolution"] === undefined) return;
    if ((await this.dependencies.getTask(task.taskId))?.state !== "IN_REVIEW") return;

    const saved = savedCommentResolution.safeParse(metadata["commentResolution"]);
    if (!saved.success) {
      log.warn({ taskId: task.taskId }, "invalid persisted review comment resolution metadata");
      return;
    }

    if (saved.data.scope === "task") {
      const { comments } = saved.data;
      const changeId = makeExternalChangeId(saved.data.changeId);
      await this.resolveTaskComments(task, changeId, comments, () =>
        this.dependencies.resolveReviewConnector({ ...task, externalChangeId: changeId })
      );
    } else {
      await this.resolveProcessedComments(task, saved.data.changes, () => this.dependencies.resolveReviewConnector(task));
    }
  }

  async check(task: Task, stream?: StreamFeedback): Promise<void> {
    const perRepoChanges = await this.dependencies.getChangesForTask(task.taskId);
    if (perRepoChanges.length > 0) {
      await this.checkMultiRepository(task, perRepoChanges, stream);
      return;
    }

    await this.checkSingleRepository(task, stream?.comments);
  }

  async markChangeMerged(
    task: Task,
    integrationId: string,
    externalChangeId: string,
    repoKey?: string
  ): Promise<void> {
    const changes = await this.dependencies.getChangesForTask(task.taskId);
    if (changes.length === 0) {
      if (!matchesExternalChangeId(task.externalChangeId ?? "", externalChangeId)) {
        log.info(
          { taskId: task.taskId, integrationId, externalChangeId },
          "merged event does not match the task's legacy change id"
        );
        return;
      }
      const mergedTask = await this.dependencies.transition(task.taskId, "MERGED");
      await this.dependencies.closeTicket(mergedTask);
      return;
    }

    const matchingChanges = changes.filter(
      (change) =>
        change.integrationId === integrationId
        && (repoKey === undefined || change.repoKey === repoKey)
        && change.status !== "NO_CHANGE"
        && change.status !== "ORPHANED"
        && matchesChangeRow(change, externalChangeId)
    );
    if (matchingChanges.length !== 1) {
      log.warn(
        { taskId: task.taskId, integrationId, externalChangeId, matchCount: matchingChanges.length },
        "merged event did not resolve to one active change row"
      );
      return;
    }

    const matchingChange = matchingChanges[0]!;
    await this.dependencies.updateChangeStatus(task.taskId, matchingChange.id, "MERGED");

    const updatedChanges = await this.dependencies.getChangesForTask(task.taskId);
    const activeChanges = updatedChanges.filter(
      (change) => change.status !== "NO_CHANGE" && change.status !== "ORPHANED"
    );
    if (activeChanges.length === 0 || !activeChanges.every((change) => change.status === "MERGED")) {
      log.info(
        { taskId: task.taskId, mergedChangeId: matchingChange.changeId, activeChangeCount: activeChanges.length },
        "merged event recorded; other active changes remain"
      );
      return;
    }

    const mergedTask = await this.dependencies.transition(task.taskId, "MERGED");
    await this.dependencies.closeTicket(mergedTask);
  }

  private async checkSingleRepository(
    task: Task,
    streamComments?: ReviewComment[]
  ): Promise<void> {
    const changeId = task.externalChangeId;
    if (!changeId) {
      log.warn({ taskId: task.taskId }, "IN_REVIEW but no external change id - waiting");
      return;
    }

    const reviewConnector = await this.dependencies.resolveReviewConnector(task);

    let status: ReviewChangeStatus;
    try {
      status = await reviewConnector.getChangeStatus(changeId);
    } catch (err) {
      log.warn({ taskId: task.taskId, changeId, err }, "failed to fetch review change status - staying IN_REVIEW");
      return;
    }

    if (status === "MERGED") {
      log.info({ taskId: task.taskId }, "change MERGED");
      const mergedTask = await this.dependencies.transition(task.taskId, "MERGED");
      await this.dependencies.closeTicket(mergedTask);
      return;
    }

    if (status === "ABANDONED") {
      await this.dependencies.abandonTask(task, "change was abandoned externally");
      return;
    }

    const comments = await reviewConnector.getUnresolvedComments(changeId, task.currentPatchset);
    const ciComments = reviewConnector.getCICheckFailures
      ? await reviewConnector.getCICheckFailures(changeId).catch((err: unknown) => {
          log.warn({ taskId: task.taskId, changeId, err }, "failed to fetch CI check failures (non-fatal)");
          return [] as ReviewComment[];
        })
      : [];
    const baseComments = ciComments.length > 0 ? [...comments, ...ciComments] : comments;
    const allComments = streamComments && streamComments.length > 0
      ? [...streamComments, ...baseComments]
      : baseComments;
    const scopedComments = await this.scopeCiComments(task, allComments);

    const feedbackTask = await this.dependencies.transition(task.taskId, "FEEDBACK_PROCESSING");
    const [feedbackItems, processedComments] = await this.dependencies.extractNewFeedback(
      feedbackTask.taskId,
      changeId,
      scopedComments
    );

    if (feedbackItems.length === 0) {
      log.debug({ taskId: task.taskId }, "no new actionable comments, back to IN_REVIEW");
      await this.dependencies.transition(task.taskId, "IN_REVIEW");
      return;
    }

    const maxAgentCycles = this.dependencies.getMaxAgentCycles();
    if (feedbackTask.cycleCount > maxAgentCycles) {
      await this.dependencies.abandonTask(
        feedbackTask,
        `Max cycles ${maxAgentCycles} reached during review`
      );
      return;
    }

    log.info(
      { taskId: task.taskId, feedbackCount: feedbackItems.length },
      "actionable feedback found, starting retry cycle"
    );
    const retryTask = await this.dependencies.transition(task.taskId, "RETRY_CYCLE", {
      ...retryFeedbackMetadata(feedbackItems),
      commentResolution: { scope: "task", changeId, comments: processedComments },
    });
    await this.dependencies.runAgentCycle(retryTask, feedbackItems);

    const updatedTask = await this.dependencies.getTask(task.taskId);
    if (updatedTask?.state !== "IN_REVIEW") return;

    await this.resolveTaskComments(task, changeId, processedComments, () => Promise.resolve(reviewConnector));
  }

  private async resolveTaskComments(
    task: Task,
    changeId: ExternalChangeId,
    comments: ReviewComment[],
    getReviewConnector: () => Promise<ReviewConnector>,
  ): Promise<void> {
    if (comments.length === 0) return;
    try {
      await (await getReviewConnector()).resolveComments(changeId, comments);
      log.info({ taskId: task.taskId, count: comments.length }, "resolved review comments");
    } catch (err) {
      log.warn({ taskId: task.taskId, err }, "failed to resolve review comments (non-fatal)");
    }
  }

  private async checkMultiRepository(
    task: Task,
    perRepoChanges: ChangePerRepository[],
    stream?: StreamFeedback,
  ): Promise<void> {
    const activeChanges = perRepoChanges.filter(
      (change) => change.status !== "NO_CHANGE" && change.status !== "ORPHANED"
    );
    if (activeChanges.length === 0) {
      log.info({ taskId: task.taskId }, "all per-repo changes are NO_CHANGE, treating as merged");
      const mergedTask = await this.dependencies.transition(task.taskId, "MERGED");
      await this.dependencies.closeTicket(mergedTask);
      return;
    }

    let fallbackReviewConnector: ReviewConnector | undefined;
    const getFallbackReviewConnector = async (): Promise<ReviewConnector> => {
      fallbackReviewConnector ??= await this.dependencies.resolveReviewConnector(task);
      return fallbackReviewConnector;
    };

    const reactToCiFailures = await this.dependencies.reactsToCiFailures(task);
    let allMerged = true;
    let anyAbandoned = false;
    const abandonedRepos: string[] = [];
    const allFeedback: FeedbackItem[] = [];
    const processedByChange: ProcessedChangeComments[] = [];

    // Without a project, the integration and Change-Id must still identify exactly one row.
    let streamTarget: ChangePerRepository | undefined;
    if (stream) {
      const matches = activeChanges.filter((change) =>
        change.integrationId === stream.integrationId
        && change.changeId === stream.changeId
        && (stream.repoKey === undefined || change.repoKey === stream.repoKey)
      );
      if (matches.length === 1) {
        streamTarget = matches[0];
      } else {
        log.warn(
          { taskId: task.taskId, integrationId: stream.integrationId, changeId: stream.changeId, matchCount: matches.length },
          "ignoring stream comments: expected one matching change row"
        );
      }
    }

    for (const change of activeChanges) {
      if (change.status === "MERGED") continue;
      if (change.status === "ABANDONED") {
        anyAbandoned = true;
        abandonedRepos.push(change.repoKey);
        continue;
      }

      const changeConnector = await this.resolveChangeConnector(change, getFallbackReviewConnector);
      if (!changeConnector) {
        log.warn(
          { taskId: task.taskId, repoKey: change.repoKey, integrationId: change.integrationId },
          "skipping per-repo review polling because the repo connector is unavailable"
        );
        allMerged = false;
        continue;
      }

      try {
        const currentStatus = await changeConnector.getChangeStatus(change.changeId as ExternalChangeId);

        if (currentStatus !== change.status) {
          await this.dependencies.updateChangeStatus(
            task.taskId,
            change.id,
            currentStatus
          );
          log.info(
            { taskId: task.taskId, repoKey: change.repoKey, oldStatus: change.status, newStatus: currentStatus },
            "per-repo change status updated"
          );
        }

        if (currentStatus === "ABANDONED") {
          anyAbandoned = true;
          abandonedRepos.push(change.repoKey);
        } else if (currentStatus !== "MERGED") {
          allMerged = false;
        }

        if (currentStatus === "OPEN") {
          await this.collectFeedback({
            task,
            change,
            changeConnector,
            getFallbackReviewConnector,
            reactToCiFailures,
            streamComments: change === streamTarget ? stream?.comments : undefined,
            allFeedback,
            processedByChange,
          });
        }
      } catch (err) {
        log.warn(
          { taskId: task.taskId, repoKey: change.repoKey, changeId: change.changeId, err },
          "failed to poll per-repo change status (non-fatal)"
        );
        allMerged = false;
      }
    }

    if (anyAbandoned) {
      await this.dependencies.abandonTask(
        task,
        `Change abandoned externally for repositories: ${abandonedRepos.join(", ")}`
      );
      return;
    }

    if (allMerged) {
      log.info(
        { taskId: task.taskId, repoCount: activeChanges.length },
        "all per-repo changes MERGED — task converged"
      );
      const mergedTask = await this.dependencies.transition(task.taskId, "MERGED");
      await this.dependencies.closeTicket(mergedTask);
      return;
    }

    const feedbackTask = await this.dependencies.transition(task.taskId, "FEEDBACK_PROCESSING");
    if (allFeedback.length === 0) {
      log.debug({ taskId: task.taskId }, "no new multi-repo feedback, back to IN_REVIEW");
      await this.dependencies.transition(task.taskId, "IN_REVIEW");
      return;
    }

    const maxAgentCycles = this.dependencies.getMaxAgentCycles();
    if (feedbackTask.cycleCount > maxAgentCycles) {
      await this.dependencies.abandonTask(
        feedbackTask,
        `Max cycles ${maxAgentCycles} reached during multi-repo review`
      );
      return;
    }

    log.info(
      { taskId: task.taskId, feedbackCount: allFeedback.length },
      "multi-repo feedback found, starting retry cycle"
    );
    const retryTask = await this.dependencies.transition(task.taskId, "RETRY_CYCLE", {
      ...retryFeedbackMetadata(allFeedback),
      commentResolution: { scope: "repository", changes: processedByChange },
    });
    await this.dependencies.runAgentCycle(retryTask, allFeedback);

    const updatedTask = await this.dependencies.getTask(task.taskId);
    if (updatedTask?.state !== "IN_REVIEW") return;

    await this.resolveProcessedComments(task, processedByChange, getFallbackReviewConnector);
  }

  private async collectFeedback(input: {
    task: Task;
    change: ChangePerRepository;
    changeConnector: ReviewProgressConnector;
    getFallbackReviewConnector: () => Promise<ReviewConnector>;
    reactToCiFailures: boolean;
    streamComments: ReviewComment[] | undefined;
    allFeedback: FeedbackItem[];
    processedByChange: ProcessedChangeComments[];
  }): Promise<void> {
    try {
      const comments = await this.getUnresolvedComments(
        input.changeConnector,
        input.change,
        input.getFallbackReviewConnector
      );
      let ciComments: ReviewComment[] = [];
      try {
        const ciSource = await this.resolveRowReviewConnector(input.change, input.getFallbackReviewConnector);
        if (ciSource.getCICheckFailures) {
          ciComments = await ciSource.getCICheckFailures(
            input.change.changeId as ExternalChangeId
          );
        }
      } catch (err) {
        log.warn(
          { taskId: input.task.taskId, repoKey: input.change.repoKey, err },
          "failed to fetch CI check failures for repo (non-fatal)"
        );
      }

      const allComments = [...(input.streamComments ?? []), ...comments, ...ciComments];
      const scopedComments = input.reactToCiFailures
        ? allComments
        : allComments.filter((comment) => !isCiFeedbackComment(comment));
      const [feedback, processed] = await this.dependencies.extractNewFeedback(
        input.task.taskId,
        input.change.changeId as ExternalChangeId,
        scopedComments,
        { integrationId: input.change.integrationId, repoKey: input.change.repoKey },
      );
      for (const item of feedback) {
        input.allFeedback.push({
          ...item,
          content: `[${input.change.repoKey}] ${item.content}`,
        });
      }
      if (processed.length > 0) {
        const { changeId, integrationId, repoKey } = input.change;
        input.processedByChange.push({ change: { changeId, integrationId, repoKey }, comments: processed });
      }
    } catch (err) {
      log.warn(
        { taskId: input.task.taskId, repoKey: input.change.repoKey, err },
        "failed to fetch feedback for repo (non-fatal)"
      );
    }
  }

  /** Resolve each change row's processed comments on that row's own connector and change id. */
  private async resolveProcessedComments(
    task: Task,
    processedByChange: ProcessedChangeComments[],
    getFallbackReviewConnector: () => Promise<ReviewConnector>
  ): Promise<void> {
    for (const { change, comments } of processedByChange) {
      try {
        const changeConnector = await this.resolveChangeConnector(change, getFallbackReviewConnector);
        if (!changeConnector) {
          log.warn(
            { taskId: task.taskId, repoKey: change.repoKey, integrationId: change.integrationId },
            "skipping comment resolution because the repo connector is unavailable"
          );
          continue;
        }

        if ("resolveComments" in changeConnector && typeof changeConnector.resolveComments === "function") {
          await changeConnector.resolveComments(change.changeId as ExternalChangeId, comments);
        } else {
          await (await this.resolveRowReviewConnector(change, getFallbackReviewConnector)).resolveComments(
            change.changeId as ExternalChangeId,
            comments
          );
        }
      } catch (err) {
        log.warn(
          { taskId: task.taskId, repoKey: change.repoKey, err },
          "failed to resolve comments for repo (non-fatal)"
        );
      }
    }
  }

  private async resolveChangeConnector(
    change: ChangeCommentScope,
    getFallbackReviewConnector: () => Promise<ReviewConnector>
  ): Promise<ReviewProgressConnector | undefined> {
    if (change.integrationId) {
      return this.dependencies.resolveVcsConnector(change.integrationId, { repoKey: change.repoKey });
    }
    return this.dependencies.getDefaultVcsConnector() ?? getFallbackReviewConnector();
  }

  private async getUnresolvedComments(
    connector: ReviewProgressConnector,
    change: ChangePerRepository,
    getFallbackReviewConnector: () => Promise<ReviewConnector>
  ): Promise<ReviewComment[]> {
    if ("getUnresolvedComments" in connector && typeof connector.getUnresolvedComments === "function") {
      return connector.getUnresolvedComments(change.changeId as ExternalChangeId);
    }
    return (await this.resolveRowReviewConnector(change, getFallbackReviewConnector))
      .getUnresolvedComments(change.changeId as ExternalChangeId);
  }

  /**
   * Rows recorded with an integration read their review connector for their
   * own repository. Only legacy rows without one use the task-level connector,
   * which cannot select a repository in a multi-repository project.
   */
  private async resolveRowReviewConnector(
    change: ChangeCommentScope,
    getFallbackReviewConnector: () => Promise<ReviewConnector>
  ): Promise<ReviewConnector> {
    if (!change.integrationId) return getFallbackReviewConnector();
    const connector = await this.dependencies.resolveRepositoryReviewConnector(change.integrationId, change.repoKey);
    if (!connector) {
      throw new Error(`No review connector is available for repository ${change.repoKey}`);
    }
    return connector;
  }

  private async scopeCiComments(task: Task, comments: ReviewComment[]): Promise<ReviewComment[]> {
    return (await this.dependencies.reactsToCiFailures(task))
      ? comments
      : comments.filter((comment) => !isCiFeedbackComment(comment));
  }
}