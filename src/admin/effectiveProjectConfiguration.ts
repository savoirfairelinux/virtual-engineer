import type { ProviderId, ReviewDepth, ReviewStrategy } from "../interfaces.js";
import type { ProjectConfigurationDiagnostic } from "./projectConfigurationDiagnostics.js";

type Unavailable = { readonly status: "unavailable" };
type Resolved<T, Source> = { readonly status: "resolved"; readonly source: Source; readonly value: T };
type Field<T, Source> = Resolved<T, Source> | Unavailable;

export type EffectivePrompt = Field<{ readonly id: string; readonly label: string }, "agent" | "project_override">;

export interface EffectiveAgentConfiguration {
  readonly agent: Field<{ readonly id: string; readonly name: string }, "project">;
  readonly provider: Field<{ readonly id: string; readonly name: string; readonly provider: ProviderId }, "integration">;
  readonly model: Field<string, "agent" | "project_override">
    | { readonly status: "default"; readonly source: "provider_default" | "native_review" };
  readonly standingRules: EffectivePrompt;
  readonly taskInstructions: EffectivePrompt;
}

export interface EffectiveCodingRetry {
  readonly instructions: EffectivePrompt;
  readonly limits: Resolved<{
    readonly maxAgentCycles: number;
    readonly maxRetryAttempts: number;
  }, "workflow_settings">;
  readonly reactToCiFailures: Resolved<boolean, "project">;
}

export interface EffectiveReview {
  readonly strategy: Field<ReviewStrategy, "agent">
    | { readonly status: "default"; readonly source: "built_in"; readonly value: "ve_direct" };
  readonly depth: Field<ReviewDepth, "agent">
    | { readonly status: "default"; readonly source: "built_in"; readonly value: "standard" };
}

export type EffectiveProjectConfiguration = EffectiveAgentConfiguration & { readonly projectId: string } & (
  | { readonly projectType: "coding"; readonly retry: EffectiveCodingRetry; readonly review: null }
  | { readonly projectType: "review"; readonly retry: null; readonly review: EffectiveReview }
);

export interface EffectiveProjectConfigurationResponse {
  readonly effectiveConfiguration: EffectiveProjectConfiguration;
  readonly diagnostics: readonly ProjectConfigurationDiagnostic[];
}

export interface ProjectTaskInstructionsEditor {
  readonly instructions: {
    readonly id: string;
    readonly label: string;
    readonly source: "agent" | "project_override";
    readonly content: string;
  } | null;
  readonly canCustomize: boolean;
  readonly canReset: boolean;
  readonly revision: string | null;
}
