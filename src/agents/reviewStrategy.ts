import { REVIEW_CODE_TOOLS, type AgentType, type ReviewCodeTool, type ReviewDepth, type ReviewStrategy } from "../interfaces.js";
import { MCP_SERVER_AGENT_PROVIDERS } from "../domain/mcpServers.js";
import type { ReviewStrategyDescriptor } from "../plugins/registry.js";
import { resolveProviderOptions } from "./providerOptions.js";

export interface ReviewStrategyConfigInput {
  agentType: AgentType;
  modelConfig: Record<string, unknown>;
  systemPromptId: string;
  feedbackInstructionsPromptId: string | null;
  providerName: string | null;
  supportedStrategies: readonly ReviewStrategyDescriptor[];
}

export interface ReviewStrategyConfigResult {
  reviewStrategy: ReviewStrategy;
  reviewDepth: ReviewDepth;
  reviewCodeTools: ReviewCodeTool[];
  modelConfig: Record<string, unknown>;
  feedbackInstructionsPromptId: string | null;
}

export class ReviewStrategyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewStrategyConfigError";
  }
}

const NATIVE_REVIEW_STRATEGIES: readonly ReviewStrategy[] = ["copilot_native", "goose_native", "codex_native", "opencode_native"];

export function resolveReviewStrategy(modelConfig: Record<string, unknown>): ReviewStrategy {
  const value = resolveProviderOptions(modelConfig)["reviewStrategy"];
  if (value === undefined || value === "ve_direct") return "ve_direct";
  const match = NATIVE_REVIEW_STRATEGIES.find((strategy) => strategy === value);
  if (match) return match;
  throw new ReviewStrategyConfigError(`Unknown review strategy '${typeof value === "string" ? value : JSON.stringify(value)}'`);
}

/** Read the VE-owned `reviewDepth` option; absent means `standard`. */
export function resolveReviewDepth(modelConfig: Record<string, unknown>): ReviewDepth {
  const value = resolveProviderOptions(modelConfig)["reviewDepth"];
  if (value === undefined || value === "standard") return "standard";
  if (value === "deep") return "deep";
  throw new ReviewStrategyConfigError(`Unknown review depth '${typeof value === "string" ? value : JSON.stringify(value)}'`);
}

/** Code tools run as sandbox-local MCP servers, so they need a provider that registers MCP servers. */
export const REVIEW_CODE_TOOL_PROVIDERS: readonly string[] = MCP_SERVER_AGENT_PROVIDERS;

/** Read the VE-owned `reviewCodeTools` option; absent means no tools. */
export function resolveReviewCodeTools(modelConfig: Record<string, unknown>): ReviewCodeTool[] {
  const value = resolveProviderOptions(modelConfig)["reviewCodeTools"];
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ReviewStrategyConfigError("reviewCodeTools must be a list of tool names");
  }
  const tools: ReviewCodeTool[] = [];
  for (const item of value) {
    const tool = REVIEW_CODE_TOOLS.find((known) => known === item);
    if (tool === undefined) {
      throw new ReviewStrategyConfigError(`Unknown review code tool '${typeof item === "string" ? item : JSON.stringify(item)}'`);
    }
    if (!tools.includes(tool)) tools.push(tool);
  }
  return tools;
}

export function normalizeReviewStrategyConfig(
  input: ReviewStrategyConfigInput
): ReviewStrategyConfigResult {
  const reviewStrategy = resolveReviewStrategy(input.modelConfig);
  const reviewDepth = resolveReviewDepth(input.modelConfig);
  const reviewCodeTools = resolveReviewCodeTools(input.modelConfig);
  if (reviewDepth === "deep") {
    if (input.agentType !== "review") {
      throw new ReviewStrategyConfigError("Deep review is only available for review agents");
    }
    if (reviewStrategy !== "ve_direct") {
      throw new ReviewStrategyConfigError(`Deep review requires the VE direct review strategy, not '${reviewStrategy}'`);
    }
  }
  if (reviewCodeTools.length > 0) {
    if (input.agentType !== "review") {
      throw new ReviewStrategyConfigError("Review code tools are only available for review agents");
    }
    if (reviewStrategy !== "ve_direct") {
      throw new ReviewStrategyConfigError(`Review code tools require the VE direct review strategy, not '${reviewStrategy}'`);
    }
  }
  if (reviewStrategy === "ve_direct") {
    return {
      reviewStrategy,
      reviewDepth,
      reviewCodeTools,
      modelConfig: input.modelConfig,
      feedbackInstructionsPromptId: input.feedbackInstructionsPromptId,
    };
  }

  if (input.agentType !== "review") {
    throw new ReviewStrategyConfigError("Copilot native review is only available for review agents");
  }

  const descriptor = input.supportedStrategies.find(({ id }) => id === reviewStrategy);
  if (!descriptor) {
    throw new ReviewStrategyConfigError(
      `Provider '${input.providerName ?? "unlinked"}' does not support review strategy '${reviewStrategy}'`
    );
  }
  if (input.systemPromptId !== descriptor.requiredSystemPromptId) {
    throw new ReviewStrategyConfigError(
      `Review strategy '${reviewStrategy}' requires agent instructions '${descriptor.requiredSystemPromptId}'`
    );
  }

  const modelConfig = { ...input.modelConfig };
  delete modelConfig["model"];
  const providerOptions = resolveProviderOptions(modelConfig);
  delete providerOptions["reasoningEffort"];
  providerOptions["reviewStrategy"] = reviewStrategy;
  modelConfig["providerOptions"] = providerOptions;

  return {
    reviewStrategy,
    reviewDepth,
    reviewCodeTools,
    modelConfig,
    feedbackInstructionsPromptId: null,
  };
}