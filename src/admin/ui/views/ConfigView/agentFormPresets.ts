import type { ApiAgent, ApiPrompt } from "../../types.ts";

export interface AgentPromptBindings {
  systemPromptId: string;
  instructionsPromptId: string;
  feedbackInstructionsPromptId: string;
}

const STANDARD_PROMPTS: Readonly<Record<ApiAgent["type"], Readonly<AgentPromptBindings>>> = {
  coding: {
    systemPromptId: "system_generic_code",
    instructionsPromptId: "instructions_generic_code",
    feedbackInstructionsPromptId: "instructions_feedback_code",
  },
  review: {
    systemPromptId: "system_review",
    instructionsPromptId: "instructions_review",
    feedbackInstructionsPromptId: "",
  },
};

export function readableStandardPrompts(
  type: ApiAgent["type"],
  prompts: readonly ApiPrompt[],
): AgentPromptBindings {
  const preset = STANDARD_PROMPTS[type];
  const resolve = (id: string, promptType: ApiPrompt["promptType"]): string =>
    prompts.some((prompt) => prompt.id === id && prompt.promptType === promptType && prompt.builtin) ? id : "";
  return {
    systemPromptId: resolve(preset.systemPromptId, "system"),
    instructionsPromptId: resolve(preset.instructionsPromptId, "instructions"),
    feedbackInstructionsPromptId: resolve(preset.feedbackInstructionsPromptId, "instructions"),
  };
}
