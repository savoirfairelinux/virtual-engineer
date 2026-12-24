export type PromptBindingSlot = "systemPromptId" | "instructionsPromptId" | "feedbackInstructionsPromptId";

export interface ImpactResource {
  readonly id: string;
  readonly name: string;
}

interface PromptReference extends ImpactResource {
  readonly slots: readonly PromptBindingSlot[];
}

export interface EffectivePromptUse {
  readonly stage: "standing" | "task" | "retry";
  readonly source: "agent" | "project_override";
}

export interface PromptImpact {
  readonly kind: "prompt";
  readonly agents: readonly PromptReference[];
  readonly projectOverrides: readonly PromptReference[];
  readonly effectiveProjects: readonly (ImpactResource & { readonly uses: readonly EffectivePromptUse[] })[];
}

export interface AgentBindingProposal {
  readonly systemPromptId?: string;
  readonly instructionsPromptId?: string;
  readonly feedbackInstructionsPromptId?: string | null;
  readonly type?: "coding" | "review";
  readonly reviewStrategy?: "ve_direct" | "copilot_native" | "goose_native" | "codex_native" | "opencode_native";
}

export interface AgentBindingImpact {
  readonly kind: "agent_bindings";
  readonly changes: readonly {
    readonly slot: PromptBindingSlot;
    readonly inheriting: readonly ImpactResource[];
    readonly overriding: readonly ImpactResource[];
    readonly notUsed: readonly ImpactResource[];
  }[];
}

export type SharedChangeImpact = PromptImpact | AgentBindingImpact;

export interface SharedChangeImpactResponse {
  readonly impact: SharedChangeImpact;
}
