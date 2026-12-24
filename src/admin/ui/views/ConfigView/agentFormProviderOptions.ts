import type { ApiMcpServerOption, ApiPlugin, McpServerAccess, PluginField, ReviewCodeTool, ReviewDepth, ReviewStrategy } from "../../types.js";

/** Agent providers whose sessions can use MCP servers. */
export const MCP_SERVER_PROVIDERS: readonly string[] = ["copilot", "claude"];

export interface McpServerSelection {
  id: string;
  allowWrite: boolean;
}

export function mcpServerCeiling(server: ApiMcpServerOption, type: "coding" | "review"): McpServerAccess {
  return type === "review" ? server.reviewAccess : server.codingAccess;
}

/** Servers the agent form offers for this agent type, provider and strategy. */
export function availableMcpServers(
  servers: readonly ApiMcpServerOption[],
  agent: { type: "coding" | "review"; provider: string | undefined; reviewStrategy: ReviewStrategy },
): ApiMcpServerOption[] {
  if (agent.provider === undefined || !MCP_SERVER_PROVIDERS.includes(agent.provider)) return [];
  if (agent.type === "review" && agent.reviewStrategy !== "ve_direct") return [];
  return servers.filter((server) => server.enabled && mcpServerCeiling(server, agent.type) !== "none");
}

/** Keep only selections still offered, and write unlocks only where the server allows them. */
export function mcpSelectionsForSave(
  selections: readonly McpServerSelection[],
  available: readonly ApiMcpServerOption[],
  type: "coding" | "review",
): McpServerSelection[] {
  return selections.flatMap((selection) => {
    const server = available.find(({ id }) => id === selection.id);
    if (server === undefined) return [];
    return [{ id: selection.id, allowWrite: selection.allowWrite && mcpServerCeiling(server, type) === "write" }];
  });
}

/** Code tools run as sandbox-local MCP servers, so they need a provider that registers MCP servers. */
export const REVIEW_CODE_TOOL_PROVIDERS: readonly string[] = MCP_SERVER_PROVIDERS;

export interface ReviewFormFields {
  type: "coding" | "review";
  reviewStrategy: ReviewStrategy;
  /** Deep review is only valid for VE direct review agents. */
  reviewDepth?: ReviewDepth | undefined;
  /** Code tools are only valid for VE direct review agents. */
  reviewCodeTools?: ReviewCodeTool[] | undefined;
  model: string;
  systemPromptId: string | undefined;
  feedbackInstructionsPromptId: string | undefined;
  providerOptions: Record<string, string>;
}

export function normalizeAgentReviewForm<T extends ReviewFormFields>(
  form: T,
  plugin: ApiPlugin | undefined,
): T {
  const descriptor = form.type === "review"
    ? plugin?.reviewStrategies?.find(({ id }) => id === form.reviewStrategy)
    : undefined;
  if (!descriptor) {
    const next = form.type === "review"
      ? form
      : { ...form, ...(form.reviewDepth === "deep" ? { reviewDepth: "standard" } : {}), ...(form.reviewCodeTools?.length ? { reviewCodeTools: [] } : {}) };
    return next.reviewStrategy === "ve_direct" ? next : { ...next, reviewStrategy: "ve_direct" };
  }

  const providerOptions = { ...form.providerOptions };
  delete providerOptions["reasoningEffort"];
  return {
    ...form,
    ...(form.reviewDepth === "deep" ? { reviewDepth: "standard" } : {}),
    ...(form.reviewCodeTools?.length ? { reviewCodeTools: [] } : {}),
    model: "",
    systemPromptId: descriptor.requiredSystemPromptId,
    feedbackInstructionsPromptId: "",
    providerOptions,
  };
}

export function buildAgentModelConfig(input: {
  reviewStrategy: ReviewStrategy;
  reviewDepth?: ReviewDepth | undefined;
  reviewCodeTools?: ReviewCodeTool[] | undefined;
  model: string;
  providerOptions: Record<string, unknown>;
  isEdit: boolean;
}): Record<string, unknown> {
  const providerOptions = { ...input.providerOptions };
  delete providerOptions["reviewDepth"];
  delete providerOptions["reviewCodeTools"];
  if (input.reviewStrategy === "copilot_native") {
    providerOptions["reviewStrategy"] = input.reviewStrategy;
    delete providerOptions["reasoningEffort"];
    return { providerOptions };
  }

  delete providerOptions["reviewStrategy"];
  if (input.reviewDepth === "deep") providerOptions["reviewDepth"] = "deep";
  if (input.reviewCodeTools !== undefined && input.reviewCodeTools.length > 0) {
    providerOptions["reviewCodeTools"] = [...input.reviewCodeTools];
  }
  return {
    ...(input.model ? { model: input.model } : input.isEdit ? { model: null } : {}),
    ...(Object.keys(providerOptions).length > 0 || input.isEdit ? { providerOptions } : {}),
  };
}

export function serializeProviderOptions(
  fields: PluginField[],
  values: Record<string, string>,
  existingOptions: Record<string, unknown> = {},
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...existingOptions };
  for (const field of fields) {
    delete result[field.key];
    const value = values[field.key]?.trim() ?? "";
    if (!value) continue;
    if (field.valueType === "number" || field.type === "number") {
      const numberValue = Number(value);
      if (Number.isFinite(numberValue) && numberValue > 0) result[field.key] = numberValue;
    } else if (field.valueType === "boolean") {
      result[field.key] = value === "true";
    } else {
      result[field.key] = value;
    }
  }
  return result;
}