import type { IncomingMessage } from "node:http";
import {
  normalizeConfiguredModel, resolveReviewProjectConfig, selectCodingInstructions, selectProjectAgentConfig,
  selectReviewSystemPrompt, type AgentConfigSelection,
} from "../agents/projectAgentConfig.js";
import { ReviewStrategyConfigError } from "../agents/reviewStrategy.js";
import { makeProjectId, type IntegrationStore, type ProjectRecord, type PromptType } from "../interfaces.js";
import { getProviderDescriptor } from "../plugins/registry.js";
import type { ProjectsRouteStore } from "./adminProjectsShared.js";
import { requireStore, writeJson } from "./adminRouteUtils.js";
import { requestCanAccessResource } from "./authContext.js";
import type {
  EffectiveAgentConfiguration, EffectiveProjectConfigurationResponse, EffectivePrompt, EffectiveReview,
} from "./effectiveProjectConfiguration.js";
import type { Router } from "./router.js";

type WorkflowLimits = { readonly maxAgentCycles: number; readonly maxRetryAttempts: number };

interface EffectiveProjectConfigurationDeps {
  readonly projectStore: Pick<ProjectsRouteStore, "getProjectById" | "getAgentById" | "getPrompt"> | undefined;
  readonly integrationStore: Pick<IntegrationStore, "getIntegration"> | undefined;
  readonly workflowLimits: WorkflowLimits;
}

const unavailable = { status: "unavailable" } as const;
const unavailableReview: EffectiveReview = { strategy: unavailable, depth: unavailable };

interface AgentDescription extends EffectiveAgentConfiguration {
  readonly retryInstructions: EffectivePrompt;
  readonly review: EffectiveReview;
}

async function describePrompt(
  req: IncomingMessage,
  store: Pick<ProjectsRouteStore, "getPrompt">,
  selection: AgentConfigSelection<string | null>,
  promptType: PromptType,
): Promise<EffectivePrompt> {
  if (!selection.value) return unavailable;
  const prompt = await store.getPrompt(selection.value);
  if (prompt?.promptType !== promptType || !requestCanAccessResource(req, "prompt.read", {
    type: "prompt", id: prompt.id, ownerUserId: prompt.ownerUserId ?? null,
  })) return unavailable;
  return { status: "resolved", source: selection.source, value: { id: prompt.id, label: prompt.label } };
}

async function describeAgent(
  req: IncomingMessage,
  store: NonNullable<EffectiveProjectConfigurationDeps["projectStore"]>,
  integrationStore: EffectiveProjectConfigurationDeps["integrationStore"],
  project: ProjectRecord,
): Promise<AgentDescription> {
  const empty: AgentDescription = {
    agent: unavailable, provider: unavailable, model: unavailable, standingRules: unavailable,
    taskInstructions: unavailable, retryInstructions: unavailable, review: unavailableReview,
  };
  const agent = await store.getAgentById(project.agentId);
  if (!agent?.enabled || agent.type !== project.type || !requestCanAccessResource(req, "agent.read", {
    type: "agent", id: agent.id, ownerUserId: agent.ownerUserId ?? null,
  })) return empty;

  const agentOnly: AgentDescription = {
    ...empty, agent: { status: "resolved", source: "project", value: { id: agent.id, name: agent.name } },
  };
  const integration = agent.integrationId ? await integrationStore?.getIntegration(agent.integrationId) : null;
  if (!integration?.enabled || !requestCanAccessResource(req, "integration.read", {
    type: "integration", id: integration.id, ownerUserId: integration.ownerUserId ?? null,
  })) return agentOnly;
  const execution = getProviderDescriptor(integration.provider)?.capabilities.agent_execution;
  if (!execution) return agentOnly;

  const withProvider: AgentDescription = {
    ...agentOnly,
    provider: {
      status: "resolved", source: "integration",
      value: { id: integration.id, name: integration.name, provider: integration.provider },
    },
  };
  let reviewConfig: ReturnType<typeof resolveReviewProjectConfig> | undefined;
  if (project.type === "review") {
    try {
      reviewConfig = resolveReviewProjectConfig(agent, project);
    } catch (err: unknown) {
      if (err instanceof ReviewStrategyConfigError) return withProvider;
      throw err;
    }
    const { reviewStrategy } = reviewConfig;
    if (reviewStrategy !== "ve_direct"
      && !execution.reviewStrategies?.some(({ id }) => id === reviewStrategy)) return withProvider;
  }

  const selections = selectProjectAgentConfig(agent, reviewConfig?.project ?? project);
  const strategy = reviewConfig?.reviewStrategy ?? "ve_direct";
  const system = selectReviewSystemPrompt<AgentConfigSelection<string | null>>(
    strategy, { source: "agent", value: agent.systemPromptId }, selections.systemPrompt,
  );
  const feedback = selectCodingInstructions(
    2, selections.instructionsPrompt, selections.feedbackPrompt.value ? selections.feedbackPrompt : null,
  );
  const [standingRules, taskInstructions, feedbackInstructions] = await Promise.all([
    describePrompt(req, store, system, "system"),
    describePrompt(req, store, selections.instructionsPrompt, "instructions"),
    project.type === "coding" && feedback !== selections.instructionsPrompt
      ? describePrompt(req, store, feedback, "instructions") : undefined,
  ]);
  const model = normalizeConfiguredModel(selections.model.value);
  return {
    ...withProvider,
    model: strategy !== "ve_direct" ? { status: "default", source: "native_review" }
      : model === undefined ? { status: "default", source: "provider_default" }
        : { status: "resolved", source: selections.model.source, value: model },
    standingRules,
    taskInstructions,
    retryInstructions: feedbackInstructions ?? taskInstructions,
    review: reviewConfig === undefined ? unavailableReview : {
      strategy: reviewConfig.usesDefaultStrategy
        ? { status: "default", source: "built_in", value: "ve_direct" }
        : { status: "resolved", source: "agent", value: reviewConfig.reviewStrategy },
      depth: reviewConfig.usesDefaultDepth
        ? { status: "default", source: "built_in", value: "standard" }
        : { status: "resolved", source: "agent", value: reviewConfig.reviewDepth },
    },
  };
}

export function registerEffectiveProjectConfigurationRoutes(router: Router, deps: EffectiveProjectConfigurationDeps): void {
  router.add("GET", "/api/admin/projects/:id/effective-configuration", async (req, res, params) => {
    res.setHeader("cache-control", "no-store");
    if (!requireStore(deps.projectStore, res, "Project store not available")) return;
    const project = await deps.projectStore.getProjectById(makeProjectId(params["id"] ?? ""));
    if (!project) { writeJson(res, 404, { error: "Project not found" }); return; }
    const { retryInstructions, review, ...agent } = await describeAgent(req, deps.projectStore, deps.integrationStore, project);
    const common = { ...agent, projectId: project.id };
    const response: EffectiveProjectConfigurationResponse = {
      effectiveConfiguration: project.type === "coding" ? {
        ...common, projectType: "coding", review: null,
        retry: {
          instructions: retryInstructions,
          limits: {
            status: "resolved", source: "workflow_settings",
            value: { maxAgentCycles: deps.workflowLimits.maxAgentCycles, maxRetryAttempts: deps.workflowLimits.maxRetryAttempts },
          },
          reactToCiFailures: { status: "resolved", source: "project", value: project.reactToCiFailures },
        },
      } : { ...common, projectType: "review", retry: null, review },
    };
    writeJson(res, 200, response);
  }, { permission: "project.read", resourceParam: "id" });
}
