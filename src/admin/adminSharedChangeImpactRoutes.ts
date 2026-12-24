import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { PROMPT_BINDING_SLOTS, selectProjectPromptOverrides } from "../agents/projectAgentConfig.js";
import { resolveReviewStrategy, ReviewStrategyConfigError } from "../agents/reviewStrategy.js";
import { makeAgentId, type AgentRecord, type IntegrationStore, type ProjectRecord, type PromptStore } from "../interfaces.js";
import { describeEffectiveProjectAgent } from "./adminEffectiveProjectConfigurationRoutes.js";
import type { AgentsRouteStore } from "./adminAgentsRoutes.js";
import type { ProjectsRouteStore } from "./adminProjectsShared.js";
import { parseConfig, readBody, requireStore, writeJson } from "./adminRouteUtils.js";
import { requestCanAccessResource } from "./authContext.js";
import type { Router } from "./router.js";
import type { AgentBindingImpact, EffectivePromptUse, ImpactResource, PromptImpact, SharedChangeImpactResponse } from "./sharedChangeImpact.js";

interface SharedChangeImpactDeps {
  readonly projectStore: Pick<ProjectsRouteStore, "listProjects"> | undefined;
  readonly agentStore: Pick<AgentsRouteStore, "listAgents" | "getAgentById"> | undefined;
  readonly promptStore: Pick<PromptStore, "getPrompt"> | undefined;
  readonly integrationStore: Pick<IntegrationStore, "getIntegration"> | undefined;
}

type PromptImpactStores = { [Key in keyof SharedChangeImpactDeps]: NonNullable<SharedChangeImpactDeps[Key]> };

const agentProposal = z.strictObject({
  type: z.enum(["coding", "review"]).optional(),
  reviewStrategy: z.enum(["ve_direct", "copilot_native", "goose_native", "codex_native", "opencode_native"]).optional(),
  systemPromptId: z.string().trim().min(1).optional(),
  instructionsPromptId: z.string().trim().min(1).optional(),
  feedbackInstructionsPromptId: z.string().trim().min(1).nullable().optional(),
});

function readableProjects(req: IncomingMessage, projects: readonly ProjectRecord[]): ProjectRecord[] {
  return projects.filter((project) => requestCanAccessResource(req, "project.read", {
    type: "project", id: project.id, ownerUserId: project.ownerUserId ?? null,
  }));
}

function readableAgent(req: IncomingMessage, agent: AgentRecord): boolean {
  return requestCanAccessResource(req, "agent.read", {
    type: "agent", id: agent.id, ownerUserId: agent.ownerUserId ?? null,
  });
}

function describeResource({ id, name }: ImpactResource): ImpactResource {
  return { id, name };
}

async function previewPrompt(
  req: IncomingMessage,
  deps: PromptImpactStores,
  promptId: string,
): Promise<PromptImpact> {
  const [allProjects, allAgents] = await Promise.all([deps.projectStore.listProjects(), deps.agentStore.listAgents()]);
  const projects = readableProjects(req, allProjects);
  const agents = allAgents.filter((agent) => readableAgent(req, agent)).flatMap((agent) => {
    const slots = PROMPT_BINDING_SLOTS.filter((slot) => agent[slot]?.trim() === promptId);
    return slots.length ? [{ ...describeResource(agent), slots }] : [];
  });
  const referencingAgents = new Set(agents.map(({ id }) => id));
  const projectsWithOverrides = projects.map((project) => {
    const overrides = selectProjectPromptOverrides(project);
    const slots = PROMPT_BINDING_SLOTS.filter((slot) => overrides[slot] === promptId);
    return { project, slots };
  });
  const projectOverrides = projectsWithOverrides.flatMap(({ project, slots }) =>
    slots.length ? [{ ...describeResource(project), slots }] : []);
  const effectiveProjects = await Promise.all(projectsWithOverrides.flatMap(({ project, slots }) =>
    slots.length || referencingAgents.has(project.agentId) ? [describeUse(project)] : []));

  async function describeUse(project: ProjectRecord): Promise<PromptImpact["effectiveProjects"][number] | null> {
    const { description } = await describeEffectiveProjectAgent(req, {
      getAgentById: (id) => deps.agentStore.getAgentById(id),
      getPrompt: (id) => deps.promptStore.getPrompt(id),
    }, deps.integrationStore, project);
    const uses: EffectivePromptUse[] = [];
    if (description.standingRules.status === "resolved" && description.standingRules.value.id === promptId) {
      uses.push({ stage: "standing", source: description.standingRules.source });
    }
    if (description.taskInstructions.status === "resolved" && description.taskInstructions.value.id === promptId) {
      uses.push({ stage: "task", source: description.taskInstructions.source });
    }
    if (project.type === "coding" && description.retryInstructions.status === "resolved"
      && description.retryInstructions.value.id === promptId) {
      uses.push({ stage: "retry", source: description.retryInstructions.source });
    }
    return uses.length ? { ...describeResource(project), uses } : null;
  }

  return { kind: "prompt", agents, projectOverrides, effectiveProjects: effectiveProjects.filter((project) => project !== null) };
}

function bindingImpact(
  agent: AgentRecord,
  proposal: z.infer<typeof agentProposal>,
  projects: readonly ProjectRecord[],
): AgentBindingImpact {
  const type = proposal.type ?? agent.type;
  const oldStrategy = agent.type === "review" ? resolveReviewStrategy(parseConfig(agent.modelConfigJson)) : "ve_direct";
  const strategy = type === "review" ? proposal.reviewStrategy ?? oldStrategy : "ve_direct";
  const native = strategy !== "ve_direct";
  const linkedProjects = projects.filter(({ agentId }) => agentId === agent.id)
    .map((project) => ({ project, overrides: selectProjectPromptOverrides(project) }));
  const changes = PROMPT_BINDING_SLOTS.filter((slot) =>
    (proposal[slot] !== undefined && (proposal[slot]?.trim() || null) !== (agent[slot]?.trim() || null))
    || (slot === "systemPromptId" && native !== (oldStrategy !== "ve_direct")))
    .map((slot) => {
      const inheriting: ImpactResource[] = [];
      const overriding: ImpactResource[] = [];
      const notUsed: ImpactResource[] = [];
      for (const { project, overrides } of linkedProjects) {
        const target = project.type !== type || (project.type === "review" && slot === "feedbackInstructionsPromptId")
          ? notUsed
          : overrides[slot] === undefined || (native && slot === "systemPromptId") ? inheriting : overriding;
        target.push(describeResource(project));
      }
      return { slot, inheriting, overriding, notUsed };
    });
  return { kind: "agent_bindings", changes };
}

export function registerSharedChangeImpactRoutes(router: Router, deps: SharedChangeImpactDeps): void {
  router.add("GET", "/api/admin/prompts/:id/impact", async (req, res, params) => {
    res.setHeader("cache-control", "no-store");
    const { projectStore, agentStore, promptStore, integrationStore } = deps;
    if (!requireStore(projectStore, res, "Project store not available")
      || !requireStore(agentStore, res, "Agent store not available")
      || !requireStore(promptStore, res, "Prompt store not available")
      || !requireStore(integrationStore, res, "Integration store not available")) return;
    const promptId = params["id"] ?? "";
    if (!await promptStore.getPrompt(promptId)) { writeJson(res, 404, { error: "Prompt not found" }); return; }
    const response: SharedChangeImpactResponse = {
      impact: await previewPrompt(req, { projectStore, agentStore, promptStore, integrationStore }, promptId),
    };
    writeJson(res, 200, response);
  }, { permission: "prompt.read", resourceParam: "id" });

  router.add("POST", "/api/admin/agents/:id/binding-impact", async (req, res, params) => {
    res.setHeader("cache-control", "no-store");
    const { projectStore, agentStore } = deps;
    if (!requireStore(projectStore, res, "Project store not available")
      || !requireStore(agentStore, res, "Agent store not available")) return;
    const agent = await agentStore.getAgentById(makeAgentId(params["id"] ?? ""));
    if (!agent) { writeJson(res, 404, { error: "Agent not found" }); return; }
    const proposal = agentProposal.safeParse(await readBody(req));
    if (!proposal.success) { writeJson(res, 400, { error: "Invalid agent binding proposal" }); return; }
    try {
      const response: SharedChangeImpactResponse = {
        impact: bindingImpact(agent, proposal.data, readableProjects(req, await projectStore.listProjects())),
      };
      writeJson(res, 200, response);
    } catch (err: unknown) {
      if (!(err instanceof ReviewStrategyConfigError)) throw err;
      writeJson(res, 409, { error: "Current review strategy is unavailable" });
    }
  }, { permission: "agent.read", resourceParam: "id" });
}
