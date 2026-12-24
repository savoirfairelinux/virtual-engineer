import type { AgentRecord, ProjectRecord, ResolvedAgentConfig, ReviewCodeTool, ReviewDepth, ReviewStrategy } from "../interfaces.js";
import { resolveProviderOptions } from "./providerOptions.js";
import { resolveReviewCodeTools, resolveReviewDepth, resolveReviewStrategy, ReviewStrategyConfigError } from "./reviewStrategy.js";

export interface AgentConfigSelection<T> {
  readonly value: T;
  readonly source: "agent" | "project_override";
}

interface AgentConfigSelections {
  readonly model: AgentConfigSelection<string | undefined>;
  readonly systemPrompt: AgentConfigSelection<string | null>;
  readonly instructionsPrompt: AgentConfigSelection<string | null>;
  readonly feedbackPrompt: AgentConfigSelection<string | null>;
}

const knownConfigKeys = new Set(["model", "apiKey", "sessionToken", "systemPromptId", "instructionsPromptId", "feedbackInstructionsPromptId"]);

export const PROMPT_BINDING_SLOTS = ["systemPromptId", "instructionsPromptId", "feedbackInstructionsPromptId"] as const;
type PromptBindingSlot = typeof PROMPT_BINDING_SLOTS[number];

function parseConfigRecord(json: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function promptOverride(value: unknown): string | null | undefined {
  return typeof value === "string" ? value.trim() || null : undefined;
}

/** Undefined inherits the agent; an explicitly blank override masks it. */
export function selectProjectPromptOverrides(project: ProjectRecord): Readonly<Record<PromptBindingSlot, string | null | undefined>> {
  const override = parseConfigRecord(project.agentOverrideJson ?? "{}") ?? {};
  return {
    systemPromptId: promptOverride(override["systemPromptId"]),
    instructionsPromptId: promptOverride(override["instructionsPromptId"]),
    feedbackInstructionsPromptId: promptOverride(override["feedbackInstructionsPromptId"]),
  };
}

function selectPrompt(override: unknown, agentValue: string | null): AgentConfigSelection<string | null> {
  const value = promptOverride(override);
  return value !== undefined
    ? { value, source: "project_override" }
    : { value: agentValue?.trim() || null, source: "agent" };
}

function selectConfig(
  agent: AgentRecord,
  agentConfig: Record<string, unknown>,
  override: Record<string, unknown>,
): AgentConfigSelections {
  const hasModelOverride = override["model"] != null;
  const model = hasModelOverride ? override["model"] : agentConfig["model"];
  return {
    model: {
      value: typeof model === "string" ? model : undefined,
      source: hasModelOverride ? "project_override" : "agent",
    },
    systemPrompt: selectPrompt(override["systemPromptId"], agent.systemPromptId),
    instructionsPrompt: selectPrompt(override["instructionsPromptId"], agent.instructionsPromptId),
    feedbackPrompt: selectPrompt(override["feedbackInstructionsPromptId"], agent.feedbackInstructionsPromptId),
  };
}

/** Select the model and prompt IDs without resolving credentials or loading prompts. */
export function selectProjectAgentConfig(agent: AgentRecord, project: ProjectRecord): AgentConfigSelections {
  return selectConfig(agent, parseConfigRecord(agent.modelConfigJson) ?? {}, parseConfigRecord(project.agentOverrideJson ?? "{}") ?? {});
}

/** Merge non-null overrides; required prompt selections must be present for execution. */
export function resolveAgentConfig(agent: AgentRecord, project: ProjectRecord): ResolvedAgentConfig {
  const agentConfig = parseConfigRecord(agent.modelConfigJson) ?? {};
  const override = parseConfigRecord(project.agentOverrideJson ?? "{}") ?? {};
  const { model, systemPrompt, instructionsPrompt, feedbackPrompt } = selectConfig(agent, agentConfig, override);
  if (!systemPrompt.value) throw new Error(`Agent '${agent.id}' has no system prompt configured`);
  if (!instructionsPrompt.value) throw new Error(`Agent '${agent.id}' has no instructions prompt configured`);

  const merged = { ...agentConfig, ...Object.fromEntries(Object.entries(override).filter(([, value]) => value != null)) };
  const apiKey = merged["apiKey"];
  const sessionToken = merged["sessionToken"];
  return {
    model: model.value,
    apiKey: typeof apiKey === "string" ? apiKey : undefined,
    encryptedSessionToken: typeof sessionToken === "string" ? sessionToken : undefined,
    systemPromptId: systemPrompt.value,
    instructionsPromptId: instructionsPrompt.value,
    feedbackInstructionsPromptId: feedbackPrompt.value,
    extra: Object.fromEntries(Object.entries(merged).filter(([key]) => !knownConfigKeys.has(key))),
  };
}

export function normalizeConfiguredModel(model: string | undefined): string | undefined {
  return model?.trim() || undefined;
}

export function selectCodingInstructions<T>(cycleNumber: number, initial: T, feedback: T | null): T {
  return cycleNumber > 1 ? feedback ?? initial : initial;
}

interface ReviewProjectConfig {
  readonly project: ProjectRecord;
  readonly reviewStrategy: ReviewStrategy;
  readonly reviewDepth: ReviewDepth;
  readonly reviewCodeTools: ReviewCodeTool[];
  readonly usesDefaultStrategy: boolean;
  readonly usesDefaultDepth: boolean;
}

function requireConfigRecord(json: string | null): Record<string, unknown> {
  const config = json ? parseConfigRecord(json) : {};
  if (config === null) throw new ReviewStrategyConfigError("Agent configuration must be a JSON object");
  return config;
}

export function resolveReviewProjectConfig(agent: AgentRecord, project: ProjectRecord): ReviewProjectConfig {
  const agentConfig = requireConfigRecord(agent.modelConfigJson);
  const options = resolveProviderOptions(agentConfig);
  const reviewStrategy = resolveReviewStrategy(agentConfig);
  // Strategy, depth, and tools come from the agent, never the project override.
  const config = {
    project,
    reviewStrategy,
    reviewDepth: resolveReviewDepth(agentConfig),
    reviewCodeTools: resolveReviewCodeTools(agentConfig),
    usesDefaultStrategy: options["reviewStrategy"] === undefined,
    usesDefaultDepth: options["reviewDepth"] === undefined,
  };
  if (reviewStrategy === "ve_direct") return config;

  const override = requireConfigRecord(project.agentOverrideJson);
  const providerOptions = { ...options, ...resolveProviderOptions(override) };
  delete providerOptions["reviewStrategy"];
  delete providerOptions["reasoningEffort"];
  delete override["model"];
  delete override["systemPromptId"];
  delete override["reviewStrategy"];
  delete override["reasoningEffort"];
  override["providerOptions"] = providerOptions;
  return { ...config, project: { ...project, agentOverrideJson: JSON.stringify(override) } };
}

export function selectReviewSystemPrompt<T>(
  strategy: ReviewStrategy,
  agent: T,
  resolved: T,
): T {
  return strategy === "copilot_native" ? agent : resolved;
}
