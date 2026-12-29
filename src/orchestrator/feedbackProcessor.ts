import type {
  FeedbackItem,
  ReviewComment,
  ExternalChangeId,
  StateStore,
  StateTransition,
  TaskId,
} from "../interfaces.js";
import type { ChangePerRepository } from "../domain/tasks.js";
import { getLogger } from "../logger.js";

const log = getLogger("feedback-processor");

export type ReviewFeedbackScope = Pick<ChangePerRepository, "integrationId" | "repoKey">;

const RETRY_FEEDBACK_METADATA_KEY = "feedback";
const FEEDBACK_SOURCES: ReadonlySet<string> = new Set<FeedbackItem["source"]>([
  "review_comment",
  "test_failure",
  "lint_failure",
  "ci_failure",
]);

/**
 * Metadata for the transition into RETRY_CYCLE that persists the review
 * feedback the cycle must address. Comments are marked processed before the
 * cycle runs, so a cycle that never starts (shutdown drain, crash) can only
 * recover them from here.
 */
export function retryFeedbackMetadata(feedback: readonly FeedbackItem[]): Record<string, unknown> {
  return { [RETRY_FEEDBACK_METADATA_KEY]: feedback };
}

function isFeedbackItem(value: unknown): value is FeedbackItem {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return typeof item["source"] === "string"
    && FEEDBACK_SOURCES.has(item["source"])
    && typeof item["content"] === "string";
}

/** Metadata persisted when the task entered its current RETRY_CYCLE. */
export function pendingRetryMetadata(transitions: readonly StateTransition[]): Record<string, unknown> {
  for (let index = transitions.length - 1; index >= 0; index -= 1) {
    const transition = transitions[index];
    // Same-state rows are pause/resume actions, not a new entry.
    if (transition?.toState !== "RETRY_CYCLE" || transition.fromState === "RETRY_CYCLE") continue;
    return transition.metadata;
  }
  return {};
}

export function pendingRetryFeedback(metadata: Record<string, unknown>): FeedbackItem[] {
  const feedback = metadata[RETRY_FEEDBACK_METADATA_KEY];
  return Array.isArray(feedback) ? feedback.filter(isFeedbackItem) : [];
}

/** True when a comment's id marks it as CI-failure-originated (`ci-run-*` from GitHub checks, `ci-failure-*` from Gerrit build messages). */
export function isCiFeedbackComment(comment: ReviewComment): boolean {
  return comment.id.startsWith("ci-run-") || comment.id.startsWith("ci-failure-");
}

/** Deduplicates review comments and formats them as FeedbackItems for the next agent cycle. */
export class FeedbackProcessor {
  constructor(private readonly stateStore: StateStore) {}

  /**
   * Returns new unresolved comments as [FeedbackItems, ReviewComments] and marks them processed.
   */
  async extractNewFeedback(
    taskId: TaskId,
    changeId: ExternalChangeId,
    comments: ReviewComment[],
    scope?: ReviewFeedbackScope,
  ): Promise<readonly [FeedbackItem[], ReviewComment[]]> {
    const processedIds = await this.stateStore.getProcessedCommentIds(taskId);
    const processedCommentId = (comment: ReviewComment): string => scope?.integrationId
      ? JSON.stringify([scope.integrationId, scope.repoKey, changeId, comment.id])
      : comment.id;

    // Historical unscoped entries must remain effective after an upgrade.
    const newComments = comments.filter(
      (c) => c.unresolved && !processedIds.has(c.id) && !processedIds.has(processedCommentId(c))
    );

    if (newComments.length === 0) {
      log.info(
        { taskId, changeId, totalFetched: comments.length, alreadyProcessed: processedIds.size },
        "no new actionable review comments"
      );
      return [[], []];
    }

    log.info(
      { taskId, changeId, count: newComments.length, totalFetched: comments.length },
      "new actionable review comments detected"
    );

    // Mark all as processed before returning — prevents re-processing on restart
    for (const comment of newComments) {
      await this.stateStore.markCommentProcessed(taskId, processedCommentId(comment));
    }

    const feedbackItems = newComments.map((c) => this.toFeedbackItem(c));
    return [feedbackItems, newComments];
  }

  /** Convert a ReviewComment to a FeedbackItem for agent consumption. */
  private toFeedbackItem(comment: ReviewComment): FeedbackItem {
    return {
      source: isCiFeedbackComment(comment) ? "ci_failure" : "review_comment",
      ...(comment.reviewSystem !== undefined ? { reviewSystem: comment.reviewSystem } : {}),
      content: comment.message,
      filePath: comment.filePath,
      line: comment.line,
    };
  }
}
