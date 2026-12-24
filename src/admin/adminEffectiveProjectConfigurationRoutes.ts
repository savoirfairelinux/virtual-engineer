import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  normalizeConfiguredModel, resolveReviewProjectConfig, selectCodingInstructions, selectProjectAgentConfig,
  selectReviewSystemPrompt, type AgentConfigSelection,
} from "../agents/projectAgentConfig.js";
import { ReviewStrategyConfigError } from "../agents/reviewStrategy.js";
import { readProjectOverrides } from "../domain/projectTaskInstructions.js";
import { makeProjectId, type IntegrationStore, type ProjectRecord, type Prompt, type PromptType } from "../interfaces.js";
import { getProviderDescriptor } from "../plugins/registry.js";
import { recordAudit, type ProjectsRouteDeps, type ProjectsRouteStore } from "./adminProjectsShared.js";
import { readBody, requireStore, writeJson, zodErrorBody } from "./adminRouteUtils.js";
import { getAuthContext, getEffectivePermissions, requestCanAccessResource } from "./authContext.js";
import { can } from "./authorization/policyEngine.js";
import type {
  EffectiveAgentConfiguration, EffectiveProjectConfigurationResponse, EffectivePrompt, EffectiveReview, ProjectTaskInstructionsEditor,
} from "./effectiveProjectConfiguration.js";
import type { RouteHandler, Router } from "./router.js";

type WorkflowLimits = { readonly maxAgentCycles: number; readonly maxRetryAttempts: number };

interface EffectiveProjectConfigurationDeps {
  readonly projectStore: Pick<ProjectsRouteStore,
    "getProjectById" | "getAgentById" | "getPrompt" | "getProjectTaskInstructionsRevision" | "changeProjectTaskInstructions"
  > | undefined;
  readonly integrationStore: Pick<IntegrationStore, "getIntegration"> | undefined;
  readonly workflowLimits: WorkflowLimits;
  readonly auditStore?: ProjectsRouteDeps["auditStore"];
}

const unavailable = { status: "unavailable" } as const;
const unavailableReview: EffectiveReview = { strategy: unavailable, depth: unavailable };

interface AgentDescription extends EffectiveAgentConfiguration {
  readonly retryInstructions: EffectivePrompt;
  readonly review: EffectiveReview;
}

async function readablePrompt(
  req: IncomingMessage,
  store: Pick<ProjectsRouteStore, "getPrompt">,
  id: string | null,
  promptType: PromptType,
): Promise<Prompt | null> {
  if (!id) return null;
  const prompt = await store.getPrompt(id);
  if (prompt?.promptType !== promptType || !requestCanAccessResource(req, "prompt.read", {
    type: "prompt", id: prompt.id, ownerUserId: prompt.ownerUserId ?? null,
  })) return null;
  return prompt;
}

async function describePrompt(
  req: IncomingMessage,
  store: Pick<ProjectsRouteStore, "getPrompt">,
  selection: AgentConfigSelection<string | null>,
  promptType: PromptType,
): Promise<EffectivePrompt> {
  const prompt = await readablePrompt(req, store, selection.value, promptType);
  return prompt
    ? { status: "resolved", source: selection.source, value: { id: prompt.id, label: prompt.label } }
    : unavailable;
}

export async function describeEffectiveProjectAgent(
  req: IncomingMessage,
  store: Pick<ProjectsRouteStore, "getAgentById" | "getPrompt">,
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

const instructionsPath = "/api/admin/projects/:id/effective-configuration/task-instructions";
const changeFields = {
  revision: z.string().regex(/^[0-9a-f]{64}$/),
  confirmedActiveTaskIds: z.array(z.string()).optional(),
};
const changeInstructions = z.discriminatedUnion("action", [
  z.strictObject({ ...changeFields, action: z.literal("save"), content: z.string().refine((value) => value.trim().length > 0) }),
  z.strictObject({ ...changeFields, action: z.literal("reset") }),
]);

function writeStaleInstructions(res: ServerResponse): void {
  writeJson(res, 409, {
    code: "TASK_INSTRUCTIONS_STALE",
    error: "Task instructions changed. Close and reopen the editor to load the latest version before saving.",
  });
}

async function describeInstructionsEditor(
  req: IncomingMessage,
  store: NonNullable<EffectiveProjectConfigurationDeps["projectStore"]>,
  integrationStore: EffectiveProjectConfigurationDeps["integrationStore"],
  project: ProjectRecord,
  revision: string,
): Promise<ProjectTaskInstructionsEditor> {
  const effective = await describeEffectiveProjectAgent(req, store, integrationStore, project);
  const selection = effective.taskInstructions;
  const prompt = selection.status === "resolved" ? await readablePrompt(req, store, selection.value.id, "instructions") : null;
  const resource = { type: "project", id: project.id, ownerUserId: project.ownerUserId ?? null } as const;
  const overrides = readProjectOverrides(project.agentOverrideJson);
  const canWrite = overrides !== null && requestCanAccessResource(req, "project.write", resource);
  const permissions = getEffectivePermissions(req);
  const canCustomize = canWrite && prompt !== null && permissions !== undefined && can(permissions, "prompt.create");
  let canReset = false;
  if (canWrite && Object.hasOwn(overrides, "instructionsPromptId")) {
    delete overrides["instructionsPromptId"];
    const inherited = await describeEffectiveProjectAgent(req, store, integrationStore, { ...project, agentOverrideJson: JSON.stringify(overrides) });
    canReset = inherited.taskInstructions.status === "resolved";
  }
  return {
    instructions: prompt && selection.status === "resolved"
      ? { id: prompt.id, label: prompt.label, content: prompt.content, source: selection.source }
      : null,
    canCustomize, canReset, revision: canCustomize || canReset ? revision : null,
  };
}

function registerInstructionsEditor(router: Router, deps: EffectiveProjectConfigurationDeps): void {
  const handle: RouteHandler = async (req, res, params) => {
    res.setHeader("cache-control", "no-store");
    const store = deps.projectStore;
    if (!requireStore(store, res, "Project store not available")) return;
    if (!store.getProjectTaskInstructionsRevision || !store.changeProjectTaskInstructions) {
      writeJson(res, 501, { error: "Project task instructions editor not available" }); return;
    }
    const id = makeProjectId(params["id"] ?? "");
    const change = req.method === "PUT" ? changeInstructions.safeParse(await readBody(req)) : null;
    if (change?.success === false) { writeJson(res, 400, zodErrorBody(change.error, "Invalid task instructions change")); return; }
    const revision = store.getProjectTaskInstructionsRevision(id);
    const project = await store.getProjectById(id);
    if (!project) { writeJson(res, 404, { error: "Project not found" }); return; }
    if (!requestCanAccessResource(req, "project.read", { type: "project", id, ownerUserId: project.ownerUserId ?? null })) {
      writeJson(res, 403, { error: "forbidden", permission: "project.read" }); return;
    }
    if (!revision) { writeStaleInstructions(res); return; }
    const editor = await describeInstructionsEditor(req, store, deps.integrationStore, project, revision);
    if (store.getProjectTaskInstructionsRevision(id) !== revision) { writeStaleInstructions(res); return; }
    if (!change) { writeJson(res, 200, editor); return; }
    const input = change.data;
    const permissions = getEffectivePermissions(req);
    if (input.action === "save" && (!permissions || !can(permissions, "prompt.create"))) {
      writeJson(res, 403, { error: "forbidden", permission: "prompt.create" }); return;
    }
    if (revision !== input.revision) { writeStaleInstructions(res); return; }
    if (input.action === "save" ? !editor.canCustomize : !editor.canReset) {
      writeJson(res, 403, { error: "This change requires readable task instructions and a valid project configuration." }); return;
    }
    const mayReadTasks = requestCanAccessResource(req, "task.read", {
      type: "task", id, projectId: id, ownerUserId: project.ownerUserId ?? null,
    });
    const confirmedActiveTaskIds = mayReadTasks ? input.confirmedActiveTaskIds : undefined;
    const result = store.changeProjectTaskInstructions(id, input.action === "save"
      ? { ...input, confirmedActiveTaskIds, ownerUserId: getAuthContext(req)?.userId ?? null }
      : { ...input, confirmedActiveTaskIds });
    if (result.status === "confirmation_required") {
      if (!mayReadTasks) {
        writeJson(res, 403, { error: "Task read access is required to confirm this change while the project has active tasks.", permission: "task.read" });
        return;
      }
      writeJson(res, 409, {
        code: "ACTIVE_TASKS_CONFIRMATION_REQUIRED",
        error: "Confirm the active tasks before changing task instructions.",
        activeTasks: result.activeTasks,
      });
      return;
    }
    if (result.status !== "saved") { writeStaleInstructions(res); return; }
    if (result.promptId !== null) {
      recordAudit(deps.auditStore, req, {
        action: "prompt.create", targetType: "prompt", targetId: result.promptId,
        details: { projectId: id, promptType: "instructions" },
      });
    }
    recordAudit(deps.auditStore, req, {
      action: "project.update", targetType: "project", targetId: id,
      details: { taskInstructions: input.action, promptId: result.promptId },
    });
    res.writeHead(204).end();
  };
  router.add("GET", instructionsPath, handle, { permission: "project.read", resourceParam: "id" });
  router.add("PUT", instructionsPath, handle, { permission: "project.write", resourceParam: "id" });
}

export function registerEffectiveProjectConfigurationRoutes(router: Router, deps: EffectiveProjectConfigurationDeps): void {
  registerInstructionsEditor(router, deps);
  router.add("GET", "/api/admin/projects/:id/effective-configuration", async (req, res, params) => {
    res.setHeader("cache-control", "no-store");
    if (!requireStore(deps.projectStore, res, "Project store not available")) return;
    const project = await deps.projectStore.getProjectById(makeProjectId(params["id"] ?? ""));
    if (!project) { writeJson(res, 404, { error: "Project not found" }); return; }
    const { retryInstructions, review, ...agent } = await describeEffectiveProjectAgent(req, deps.projectStore, deps.integrationStore, project);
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
