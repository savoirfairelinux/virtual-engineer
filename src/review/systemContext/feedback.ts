import type { ReviewFindingOutcome } from "../../interfaces.js";
import { findSystemCitations } from "./citations.js";

/** Assessed findings a repository needs before its outcomes move the ranking. */
export const MIN_ASSESSED_FINDINGS = 3;
const MIN_WEIGHT = 0.5;
const MAX_WEIGHT = 1.5;

export interface RepoFeedback {
  /** Findings citing the repository that a later review reassessed. */
  assessed: number;
  /** Of those, the ones VE verified fixed. */
  fixed: number;
}

/**
 * Outcomes of VE's earlier findings on this project, per system repository they cite. A finding
 * counts once per cited repository and only after a later review cycle reassessed it.
 */
export function summarizeSystemFeedback(
  outcomes: readonly ReviewFindingOutcome[],
  repoKeys: readonly string[],
): Map<string, RepoFeedback> {
  const feedback = new Map<string, RepoFeedback>();
  for (const outcome of outcomes) {
    if (!outcome.assessed) continue;
    const repos = new Set(findSystemCitations(outcome.message, repoKeys).map((citation) => citation.repo));
    for (const repo of repos) {
      const entry = feedback.get(repo) ?? { assessed: 0, fixed: 0 };
      entry.assessed += 1;
      if (outcome.fixed) entry.fixed += 1;
      feedback.set(repo, entry);
    }
  }
  return feedback;
}

/**
 * Ranking weight of a repository's evidence: 1 without enough history, otherwise 0.5 + the
 * Laplace-smoothed fixed ratio, so findings citing it that developers fixed raise its evidence
 * (up to ×1.5) and findings left unfixed lower it (down to ×0.5).
 */
export function feedbackWeight(feedback: RepoFeedback | undefined): number {
  if (feedback === undefined || feedback.assessed < MIN_ASSESSED_FINDINGS) return 1;
  const ratio = (feedback.fixed + 1) / (feedback.assessed + 2);
  return Math.min(MAX_WEIGHT, Math.max(MIN_WEIGHT, MIN_WEIGHT + ratio));
}
