import type { ApiAgent, ApiProjectDetail } from "../../types.ts";
import type { TicketSource } from "./projectFormTypes.ts";

export const PROJECT_STARTERS = {
  coding: {
    label: "Coding starter",
    description: "Polls for assigned tickets and proposes changes in the repositories you choose. Starts with one push target, using the discovered default branch when available (otherwise main). CI retries and ticket comments are off.",
  },
  review: {
    label: "Review starter",
    description: "Uses manual assignment: VE reviews only when added as a reviewer. Leave the branch list empty to cover all branches, or enter exact branch names.",
  },
} as const;

interface SourceScope {
  readonly integrationId: string | null;
  readonly keys: readonly string[];
}

export interface DuplicateProjectDraft {
  readonly type: ApiProjectDetail["type"];
  readonly name: string;
  readonly agentId: string;
  readonly sourceScope: SourceScope | null;
}

export function buildDuplicateProjectDraft(project: ApiProjectDetail, readableAgents: readonly ApiAgent[]): DuplicateProjectDraft {
  const source = project.type === "coding" ? project.ticketSource : project.reviewConfig;
  return {
    type: project.type,
    name: `${project.name} (copy)`,
    agentId: readableAgents.find((agent) => agent.id === project.agentId && agent.enabled && agent.type === project.type)?.id ?? "",
    sourceScope: source ? {
      integrationId: source.integration?.id ?? null,
      keys: ("ticketProjectKey" in source ? [source.ticketProjectKey] : source.repos).map((key) => key.trim()),
    } : null,
  };
}

export function duplicateScopeError(
  draft: DuplicateProjectDraft,
  ticketSource: TicketSource,
  reviewIntegrationId: string,
  reviewRepoKeys: readonly string[],
): string | null {
  const scope = draft.sourceScope;
  if (!scope) return null;
  const integrationId = draft.type === "coding" ? ticketSource.integrationId : reviewIntegrationId;
  if (scope.integrationId !== null && scope.integrationId !== integrationId) return null;
  const keys = draft.type === "coding" ? [ticketSource.ticketProjectKey] : reviewRepoKeys;
  if (!keys.some((key) => scope.keys.includes(key.trim()))) return null;
  return draft.type === "coding"
    ? "Choose a different ticket source from the source project."
    : "Choose review repositories not used by the source project on this connection.";
}
