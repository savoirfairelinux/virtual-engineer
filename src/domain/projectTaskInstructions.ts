import type { ProjectId } from "../interfaces.js";
import type { ActiveProjectTaskSummary } from "./projectConfiguration.js";

export interface ProjectTaskInstructionsStore {
  getProjectTaskInstructionsRevision(id: ProjectId): string | null;
  changeProjectTaskInstructions(id: ProjectId, input: ProjectTaskInstructionsChange): ProjectTaskInstructionsResult;
}

type ProjectTaskInstructionsChange = {
  readonly revision: string;
  readonly confirmedActiveTaskIds?: readonly string[] | undefined;
} & (
  | { readonly action: "save"; readonly content: string; readonly ownerUserId: string | null }
  | { readonly action: "reset" }
);

type ProjectTaskInstructionsResult =
  | { readonly status: "saved"; readonly promptId: string | null }
  | { readonly status: "stale" | "invalid" }
  | { readonly status: "confirmation_required"; readonly activeTasks: readonly ActiveProjectTaskSummary[] };

export function readProjectOverrides(json: string | null): Record<string, unknown> | null {
  if (json === null) return {};
  try {
    const value: unknown = JSON.parse(json);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export function projectAccessPolicyPrefix(projectId: string): string {
  return `project-access:${projectId}:group:`;
}
