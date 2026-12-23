/**
 * Deep review: a staged alternative to the single review run.
 *
 * Intent selects relevant specialists; targeted verification can resolve
 * merge-critical uncertainty before the final stage produces the review.
 */
import type { InlineReviewComment, ReviewAgentResult, ReviewDiscussionThread } from "../interfaces.js";
import { ConcurrencyDrainError } from "../orchestrator/concurrencyTracker.js";
import { ONION_LAYERS, PANEL_SPECIALISTS, rankerInstructions, verifierInstructions, withOuterNotes, type SpecialistId } from "./deepReviewPrompts.js";

const VERIFICATION_STAGES = ["verify-1", "verify-2"] as const;
export type DeepStageId = "intent" | SpecialistId | typeof VERIFICATION_STAGES[number] | "rank";

export interface DeepStageRequest {
  stageId: DeepStageId;
  /** 1 for the first try, 2 for the retry. */
  attempt: number;
  /** Workflow Instructions of the stage, used in place of the agent's bound prompt. */
  instructions: string;
  /**
   * `finding`: the change, diff, prior comments without reassessment, and the
   * inter-patchset delta. `full`: the same inputs as a standard single pass.
   */
  context: "finding" | "full";
}

export interface DeepStageOutput {
  rawOutput: string;
  result: ReviewAgentResult;
}

export interface DeepStageRecord {
  id: DeepStageId;
  attempts: number;
  /** Candidate comments kept from a finding stage, or comments of the final stage. */
  comments: number;
  durationMs: number;
  failed: boolean;
}

export interface DeepReviewInput {
  /** Aborts the whole pass; an aborted stage is never retried. */
  signal: AbortSignal;
  runStage: (request: DeepStageRequest) => Promise<DeepStageOutput>;
  /** Return false for errors that must escape the retry loop unchanged. */
  isRetryableError?: ((error: unknown) => boolean) | undefined;
  /** Keep non-cosmetic, commentable findings; the final review gate decides which are posted inline. */
  selectCandidates: (comments: readonly InlineReviewComment[]) => InlineReviewComment[];
  priorThreads?: readonly ReviewDiscussionThread[] | undefined;
  hosted?: boolean | undefined;
  emit?: ((type: string, data: Record<string, unknown>) => void) | undefined;
  /** Receives one record per stage as stages finish. */
  records?: DeepStageRecord[] | undefined;
  now?: (() => number) | undefined;
}

const MAX_ATTEMPTS = 2;

interface StageRun {
  output: DeepStageOutput | undefined;
  errors: unknown[];
}

export class DeepReviewFailureError extends Error {
  constructor(message: string, readonly stageErrors: readonly unknown[]) {
    super(message);
    this.name = "DeepReviewFailureError";
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function planSpecialists(summary: string | undefined): typeof PANEL_SPECIALISTS {
  const plans = summary?.split("\n").filter((line) => line.trim().startsWith("SPECIALISTS:")) ?? [];
  if (plans.length !== 1) return PANEL_SPECIALISTS;
  const ids = plans[0]?.trim().slice("SPECIALISTS:".length).trim().split(/\s*,\s*/) ?? [];
  if (ids.length === 1 && ids[0] === "none") return [];
  if (!ids.every((id) => PANEL_SPECIALISTS.some((specialist) => specialist.id === id))) return PANEL_SPECIALISTS;
  return PANEL_SPECIALISTS.filter((specialist) => ids.includes(specialist.id));
}

function verificationQuestions(runs: readonly { run: StageRun }[]): string[] {
  const questions = new Set<string>();
  for (const { run } of runs) {
    for (const line of run.output?.result.summary.split("\n") ?? []) {
      const match = /^VERIFY:\s*(.+)$/.exec(line.trim());
      const question = match?.[1]?.trim().slice(0, 700);
      if (question) questions.add(question);
      if (questions.size === VERIFICATION_STAGES.length) return [...questions];
    }
  }
  return [...questions];
}

function substantiveSummary(summary: string | undefined): string {
  return (summary ?? "")
    .split("\n")
    .filter((line) => !/^\s*(?:SPECIALISTS|VERIFY):/.test(line))
    .join("\n")
    .trim()
    .slice(0, 1_800);
}

/** Concatenate comments in stage order, dropping exact repeats of (file, line, message). */
export function mergeCandidates(groups: ReadonlyArray<readonly InlineReviewComment[]>): InlineReviewComment[] {
  const seen = new Set<string>();
  const merged: InlineReviewComment[] = [];
  for (const comments of groups) {
    for (const comment of comments) {
      const key = `${comment.file}\0${comment.line}\0${comment.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(comment);
    }
  }
  return merged;
}

/** Run the deep review pipeline and return the final stage's output as the pass result. */
export async function runDeepReview(input: DeepReviewInput): Promise<DeepStageOutput> {
  const now = input.now ?? Date.now;
  const emit = input.emit ?? ((): void => undefined);
  const records = input.records ?? [];

  const runStage = async (
    stageId: DeepStageId,
    instructions: string,
    context: DeepStageRequest["context"],
    countComments: (output: DeepStageOutput) => number,
    maxAttempts = MAX_ATTEMPTS,
  ): Promise<StageRun & { record: DeepStageRecord }> => {
    const startedAt = now();
    const errors: unknown[] = [];
    let attempts = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      attempts = attempt;
      emit("review.stage_started", { stageId, attempt });
      try {
        input.signal.throwIfAborted();
        const output = await input.runStage({ stageId, attempt, instructions, context });
        const comments = countComments(output);
        const durationMs = now() - startedAt;
        emit("review.stage_completed", { stageId, comments, durationMs });
        return { output, errors, record: { id: stageId, attempts, comments, durationMs, failed: false } };
      } catch (err) {
        emit("review.stage_failed", { stageId, attempt, error: errorMessage(err) });
        errors.push(err);
        if (
          input.signal.aborted ||
          err instanceof ConcurrencyDrainError ||
          input.isRetryableError?.(err) === false
        ) {
          const record = { id: stageId, attempts, comments: 0, durationMs: now() - startedAt, failed: true };
          records.push(record);
          throw err;
        }
      }
    }
    return {
      output: undefined,
      errors,
      record: { id: stageId, attempts, comments: 0, durationMs: now() - startedAt, failed: true },
    };
  };

  const candidatesOf = new Map<DeepStageId, InlineReviewComment[]>();
  const runFindingStage = (stageId: DeepStageId, instructions: string): Promise<StageRun & { record: DeepStageRecord }> =>
    runStage(stageId, instructions, "finding", (output) => {
      const candidates = input.selectCandidates(output.result.comments);
      candidatesOf.set(stageId, candidates);
      return candidates.length;
    });

  const intentLayer = ONION_LAYERS[0];
  if (intentLayer === undefined) throw new Error("Deep review has no intent stage");
  const intent = await runFindingStage("intent", intentLayer.instructions);
  records.push(intent.record);
  const intentComments = candidatesOf.get("intent") ?? [];

  // allSettled: every specialist ends, and cleans up, before an abort propagates.
  const specialists = await Promise.allSettled(planSpecialists(intent.output?.result.summary).map((specialist) =>
    runFindingStage(specialist.id, withOuterNotes(specialist.instructions, intentComments))));
  const findingRuns: Array<{ id: DeepStageId; run: StageRun }> = [{ id: "intent", run: intent }];
  let specialistFailure: unknown;
  let specialistRejected = false;
  for (const settled of specialists) {
    if (settled.status === "rejected") {
      if (!specialistRejected) specialistFailure = settled.reason;
      specialistRejected = true;
      continue;
    }
    records.push(settled.value.record);
    findingRuns.push({ id: settled.value.record.id, run: settled.value });
  }
  if (specialistRejected) throw specialistFailure;
  input.signal.throwIfAborted();

  if (findingRuns.every(({ run }) => run.output === undefined)) {
    const stageErrors = findingRuns.flatMap(({ run }) => run.errors);
    const details = findingRuns.map(({ id, run }) => `${id}: ${errorMessage(run.errors.at(-1) ?? "failed")}`).join("; ");
    throw new DeepReviewFailureError(`Deep review failed: every finding stage failed (${details})`, stageErrors);
  }

  const candidates = mergeCandidates(findingRuns.map(({ id }) => candidatesOf.get(id) ?? []));
  const summaries = findingRuns.flatMap(({ id, run }) => {
    const summary = substantiveSummary(run.output?.result.summary);
    return summary.length > 0 ? [{ stageId: id, summary }] : [];
  });

  const questions = verificationQuestions(findingRuns);
  const verified = await Promise.allSettled(VERIFICATION_STAGES.flatMap((id, index) => {
    const question = questions[index];
    return question === undefined ? [] : [runStage(id, verifierInstructions(question), "finding", () => 0, 1)];
  }));
  const notes: string[] = [];
  let verificationFailure: unknown;
  let verificationRejected = false;
  for (const [index, stage] of verified.entries()) {
    if (stage.status === "rejected") {
      if (!verificationRejected) verificationFailure = stage.reason;
      verificationRejected = true;
      continue;
    }
    records.push(stage.value.record);
    const verdict = stage.value.output?.result.summary.trim().slice(0, 1800) || "No verification result; reassess independently.";
    notes.push(`${questions[index]}\n${verdict}`);
  }
  if (verificationRejected) throw verificationFailure;

  const rank = await runStage(
    "rank",
    rankerInstructions(candidates, notes, input.priorThreads, summaries, input.hosted),
    "full",
    (output) => output.result.comments.length,
  );
  records.push(rank.record);
  if (rank.output === undefined) {
    const stageErrors = [...findingRuns.flatMap(({ run }) => run.errors), ...rank.errors];
    throw new DeepReviewFailureError(
      `Deep review final stage failed: ${errorMessage(rank.errors.at(-1) ?? "unknown error")}`,
      stageErrors,
    );
  }
  return rank.output;
}
