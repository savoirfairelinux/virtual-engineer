import { z } from "zod";
import type { IncomingMessage } from "node:http";
import { getLogger } from "../logger.js";
import { writeJson, readBody, asRecord, SECRET_MASK, parseConfig, zodErrorBody, requireStore } from "./adminRouteUtils.js";
import { recordAudit, type AuditCapableStore } from "./adminAudit.js";
import {
  McpServerConfigError,
  validateAgentMcpServers,
  type AgentMcpServerBinding,
} from "../domain/mcpServers.js";
import type { McpServerStoreApi } from "../state/stores/mcpServerStore.js";
import {
  makeAgentId,
  type AgentId,
  type AgentRecord,
  type AgentType,
  type OAuthAppStore,
  type IntegrationStore,
  type PromptStore,
  type ProviderId,
  type ProjectRecord,
  type ReviewCodeTool,
  type ReviewDepth,
  type ReviewStrategy,
} from "../interfaces.js";
import {
  defaultProviderAuthService,
  type ProviderAuthService,
} from "../agents/providerAuthService.js";
import { exchangeForSessionToken, fetchAvailableModels, fetchAvailableModelsWithPat } from "../agents/copilotModelsService.js";
import { decryptRequiredManagedCredential, StoredCredentialDecryptionError } from "../utils/encryption.js";
import { getProviderDescriptor } from "../plugins/registry.js";
import type { Router } from "./router.js";
import type { PluginManager } from "../plugins/pluginManager.js";
import type { ProjectAccessStore, ProjectsRouteStore } from "./adminProjectsShared.js";
import { syncProjectLinkedRules } from "./adminProjectsRoutes.js";
import {
  normalizeReviewStrategyConfig,
  REVIEW_CODE_TOOL_PROVIDERS,
  ReviewStrategyConfigError,
  resolveReviewCodeTools,
  resolveReviewDepth,
  resolveReviewStrategy,
  type ReviewStrategyConfigResult,
} from "../agents/reviewStrategy.js";
import {
  normalizeModelConfigToolAuthorization,
  ToolAuthorizationConfigError,
} from "../agents/toolAuthorizationValidation.js";
import { getAuthContext, getEffectivePermissions } from "./authContext.js";
import { requestCanAccessResource } from "./authContext.js";
import { canAccessResource } from "./authorization/policyEngine.js";

const log = getLogger("admin-agents");

/** Subset of state-store methods required by the agents routes. */
export interface AgentsRouteStore {
  createAgent(input: {
    id?: string;
    name: string;
    type: AgentType;
    modelConfigJson: string;
    integrationId?: string | null;
    systemPromptId: string;
    instructionsPromptId: string;
    feedbackInstructionsPromptId?: string | null;
    maxConcurrent?: number;
    enabled?: boolean;
    ownerUserId?: string | null;
  }): Promise<AgentRecord>;
  getAgentById(id: AgentId): Promise<AgentRecord | null>;
  listAgents(filter?: { type?: AgentType; enabled?: boolean }): Promise<AgentRecord[]>;
  updateAgent(
    id: AgentId,
    partial: Partial<Pick<AgentRecord, "name" | "type" | "modelConfigJson" | "integrationId" | "systemPromptId" | "instructionsPromptId" | "feedbackInstructionsPromptId" | "maxConcurrent" | "enabled">>
  ): Promise<AgentRecord>;
  deleteAgent(id: AgentId): Promise<void>;
  setAgentEnabled(id: AgentId, enabled: boolean): Promise<void>;
  listProjects(filter?: { type?: AgentType; enabled?: boolean }): Promise<ProjectRecord[]>;
}

export interface AgentsRouteDeps {
  pluginManager?: PluginManager | undefined;
  agentStore?: AgentsRouteStore | undefined;
  projectStore?: ProjectsRouteStore | undefined;
  projectAccessStore?: ProjectAccessStore | undefined;
  promptStore?: Pick<PromptStore, "getPrompt"> | undefined;
  integrationStore?: Pick<IntegrationStore, "getIntegration"> | undefined;
  oAuthAppStore?: OAuthAppStore | undefined;
  auditStore?: AuditCapableStore | undefined;
  adminAuthSecret?: string | undefined;
  providerAuthService?: ProviderAuthService | undefined;
  mcpServerStore?: Pick<McpServerStoreApi, "getMcpServerById" | "getAgentMcpServers" | "setAgentMcpServers"> | undefined;
}

async function syncLinkedProjectRulesForAgent(
  agentId: AgentId,
  projectStore: ProjectsRouteStore,
  projectAccessStore: ProjectAccessStore
): Promise<void> {
  const projects = await projectStore.listProjects();
  const linkedProjects = projects.filter((project) => project.agentId === agentId);
  for (const project of linkedProjects) {
    await syncProjectLinkedRules(project.id, projectStore, projectAccessStore);
  }
}

type PluginOAuthRouteAction = "device-code" | "token" | "start" | "complete";
const VALID_OAUTH_ACTIONS = new Set<string>(["device-code", "token", "start", "complete"]);

class PluginOAuthConfigError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
    this.name = "PluginOAuthConfigError";
  }
}

function mergePluginOAuthConfig(
  pluginType: ProviderId,
  existingConfig: Record<string, unknown>,
  updates: Record<string, unknown>
): Record<string, unknown> {
  const descriptor = getProviderDescriptor(pluginType);
  const merged: Record<string, unknown> = {
    ...existingConfig,
    ...updates,
  };

  if (!descriptor) {
    return merged;
  }

  for (const secretField of descriptor.requiredFields.filter((field) => field.type === "password")) {
    const incomingValue = updates[secretField.key];
    if (
      incomingValue === undefined ||
      incomingValue === null ||
      incomingValue === "" ||
      incomingValue === SECRET_MASK
    ) {
      if (secretField.key in existingConfig) {
        merged[secretField.key] = existingConfig[secretField.key];
      } else {
        delete merged[secretField.key];
      }
    }
  }

  for (const key of Object.keys({ ...existingConfig, ...updates })) {
    if (!/secret/i.test(key)) {
      continue;
    }
    if (descriptor.requiredFields.some((field) => field.key === key && field.type === "password")) {
      continue;
    }
    const incomingValue = updates[key];
    if (
      incomingValue === undefined ||
      incomingValue === null ||
      incomingValue === "" ||
      incomingValue === SECRET_MASK
    ) {
      if (key in existingConfig) {
        merged[key] = existingConfig[key];
      } else {
        delete merged[key];
      }
    }
  }

  return merged;
}

async function resolvePluginOAuthConfig(
  pluginType: ProviderId,
  body: Record<string, unknown>,
  integrationStore?: Pick<IntegrationStore, "getIntegration">
): Promise<Record<string, unknown>> {
  const updates = asRecord(body["config"]);
  const integrationId = body["integrationId"];
  if (typeof integrationId !== "string" || !integrationId || !integrationStore) {
    return updates;
  }

  const existing = await integrationStore.getIntegration(integrationId);
  if (!existing) {
    throw new PluginOAuthConfigError("Integration not found", 404);
  }
  if (existing.provider !== pluginType) {
    throw new PluginOAuthConfigError("Integration type mismatch", 400);
  }

  return mergePluginOAuthConfig(pluginType, parseConfig(existing.configJson), updates);
}

/** Detect "secret-like" keys in an arbitrary modelConfig object. */
const SECRET_KEY_PATTERNS = ["token", "password", "secret", "apikey", "key"];

/** Returns true if the field name matches a known secret-key pattern. */
function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SECRET_KEY_PATTERNS.some((pattern) => lower.includes(pattern));
}

/** Mask all secret-looking string values in a model config object. */
export function maskAgentSecrets(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) {
    if (isSecretKey(k) && typeof v === "string" && v.length > 0) {
      out[k] = SECRET_MASK;
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Merge updates into an existing config, treating SECRET_MASK as "preserve
 * existing value" for any secret-looking key.
 */
export function mergeAgentConfig(
  existing: Record<string, unknown>,
  updates: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing };
  for (const [k, v] of Object.entries(updates)) {
    if (isSecretKey(k) && v === SECRET_MASK) {
      // preserve existing
      continue;
    }
    merged[k] = v;
  }
  return merged;
}

export interface AgentSummary {
  id: string;
  name: string;
  type: AgentType;
  enabled: boolean;
  maxConcurrent: number;
  model: string | null;
  reviewStrategy: ReviewStrategy;
  reviewDepth: ReviewDepth;
  /** MCP servers the agent selected; `allowWrite` unlocks write tools up to the server ceiling. */
  mcpServers: Array<{ id: string; allowWrite: boolean }>;
  reviewCodeTools: ReviewCodeTool[];
  integrationId: string | null;
  systemPromptId: string | null;
  instructionsPromptId: string | null;
  feedbackInstructionsPromptId: string | null;
  ownerUserId: string | null;
  projectCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AgentDetail extends AgentSummary {
  modelConfig: Record<string, unknown>;
}

/** Convert an AgentRecord to its summary API shape. */
function toAgentSummary(
  agent: AgentRecord,
  projectCount: number,
  integrationId: string | null = agent.integrationId,
  mcpServers: readonly AgentMcpServerBinding[] = [],
): AgentSummary {
  const config = parseConfig(agent.modelConfigJson);
  const model = typeof config["model"] === "string" ? (config["model"]) : null;
  return {
    id: agent.id,
    name: agent.name,
    type: agent.type,
    enabled: agent.enabled,
    maxConcurrent: agent.maxConcurrent,
    model,
    reviewStrategy: resolveReviewStrategy(config),
    reviewDepth: resolveReviewDepth(config),
    mcpServers: mcpServers.map((binding) => ({ id: binding.mcpServerId, allowWrite: binding.allowWrite })),
    reviewCodeTools: safeReviewCodeTools(config),
    integrationId,
    systemPromptId: agent.systemPromptId,
    instructionsPromptId: agent.instructionsPromptId,
    feedbackInstructionsPromptId: agent.feedbackInstructionsPromptId,
    ownerUserId: agent.ownerUserId ?? null,
    projectCount,
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
  };
}

/** Convert an AgentRecord to its full detail API shape with masked model config. */
function toAgentDetail(
  agent: AgentRecord,
  projectCount: number,
  integrationId: string | null = agent.integrationId,
  mcpServers: readonly AgentMcpServerBinding[] = [],
): AgentDetail {
  const config = parseConfig(agent.modelConfigJson);
  return {
    ...toAgentSummary(agent, projectCount, integrationId, mcpServers),
    modelConfig: maskAgentSecrets(config),
  };
}

const createSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1, "Agent name is required"),
  type: z.enum(["coding", "review"], {
    error: "Agent type must be either 'coding' or 'review'",
  }),
  modelConfig: z.record(z.string(), z.unknown()).default({}),
  integrationId: z.string().nullable().optional(),
  systemPromptId: z.string().trim().min(1, "System Prompt is required"),
  instructionsPromptId: z.string().trim().min(1, "Instructions Prompt is required"),
  feedbackInstructionsPromptId: z.string().nullable().optional(),
  maxConcurrent: z.number({ error: "Max concurrent must be a number" }).int("Max concurrent must be an integer").min(1, "Max concurrent must be at least 1").optional(),
  enabled: z.boolean().optional(),
  mcpServers: z.array(z.object({
    id: z.string().min(1, "MCP server id is required"),
    allowWrite: z.boolean().default(false),
  })).max(20, "At most 20 MCP servers per agent").optional(),
});

const updateSchema = z.object({
  name: z.string().min(1, "Agent name cannot be empty").optional(),
  type: z.enum(["coding", "review"], {
    error: "Agent type must be either 'coding' or 'review'",
  }).optional(),
  modelConfig: z.record(z.string(), z.unknown()).optional(),
  integrationId: z.string().nullable().optional(),
  systemPromptId: z.string().trim().min(1, "System Prompt cannot be empty").optional(),
  instructionsPromptId: z.string().trim().min(1, "Instructions Prompt cannot be empty").optional(),
  feedbackInstructionsPromptId: z.string().nullable().optional(),
  maxConcurrent: z.number({ error: "Max concurrent must be a number" }).int("Max concurrent must be an integer").min(1, "Max concurrent must be at least 1").optional(),
  enabled: z.boolean().optional(),
  mcpServers: z.array(z.object({
    id: z.string().min(1, "MCP server id is required"),
    allowWrite: z.boolean().default(false),
  })).max(20, "At most 20 MCP servers per agent").optional(),
});

/** Stored configs are validated on save; a malformed legacy value reads as no tools. */
function safeReviewCodeTools(config: Record<string, unknown>): ReviewCodeTool[] {
  try {
    return resolveReviewCodeTools(config);
  } catch {
    return [];
  }
}

async function normalizeAgentStrategy(
  deps: AgentsRouteDeps,
  input: {
    type: AgentType;
    modelConfig: Record<string, unknown>;
    integrationId: string | null;
    systemPromptId: string;
    feedbackInstructionsPromptId: string | null;
  }
): Promise<ReviewStrategyConfigResult> {
  const result = await normalizeAgentStrategyConfig(deps, input);
  if (result.reviewCodeTools.length > 0) {
    const integration = input.integrationId && deps.integrationStore
      ? await deps.integrationStore.getIntegration(input.integrationId)
      : null;
    if (!integration || !REVIEW_CODE_TOOL_PROVIDERS.includes(integration.provider)) {
      throw new ReviewStrategyConfigError(
        `Review code tools require a ${REVIEW_CODE_TOOL_PROVIDERS.join(" or ")} agent integration`,
      );
    }
  }
  return result;
}

async function normalizeAgentStrategyConfig(
  deps: AgentsRouteDeps,
  input: {
    type: AgentType;
    modelConfig: Record<string, unknown>;
    integrationId: string | null;
    systemPromptId: string;
    feedbackInstructionsPromptId: string | null;
  }
): Promise<ReviewStrategyConfigResult> {
  const strategy = resolveReviewStrategy(input.modelConfig);
  if (strategy === "ve_direct") {
    return normalizeReviewStrategyConfig({
      agentType: input.type,
      modelConfig: input.modelConfig,
      systemPromptId: input.systemPromptId,
      feedbackInstructionsPromptId: input.feedbackInstructionsPromptId,
      providerName: null,
      supportedStrategies: [],
    });
  }

  if (!input.integrationId || !deps.integrationStore) {
    throw new ReviewStrategyConfigError(`Review strategy '${strategy}' requires a linked agent integration`);
  }
  const integration = await deps.integrationStore.getIntegration(input.integrationId);
  if (!integration) {
    throw new ReviewStrategyConfigError(`Agent integration '${input.integrationId}' not found`);
  }
  const capability = getProviderDescriptor(integration.provider)?.capabilities.agent_execution;
  return normalizeReviewStrategyConfig({
    agentType: input.type,
    modelConfig: input.modelConfig,
    systemPromptId: input.systemPromptId,
    feedbackInstructionsPromptId: input.feedbackInstructionsPromptId,
    providerName: integration.provider,
    supportedStrategies: capability?.reviewStrategies ?? [],
  });
}

async function agentMcpSelections(deps: AgentsRouteDeps, agentId: string): Promise<AgentMcpServerBinding[]> {
  if (!deps.mcpServerStore) return [];
  return (await deps.mcpServerStore.getAgentMcpServers(agentId)).map(({ binding }) => binding);
}

/** Validate newly requested selections and persisted selections when their execution context changes. */
async function normalizeAgentMcpServers(
  deps: AgentsRouteDeps,
  input: {
    agentId: string | null;
    requested: Array<{ id: string; allowWrite: boolean }> | undefined;
    revalidateStoredSelections?: boolean | undefined;
    type: AgentType;
    provider: string | null;
    reviewStrategy: ReviewStrategy;
  },
): Promise<AgentMcpServerBinding[] | undefined> {
  if (input.requested === undefined && input.revalidateStoredSelections !== true) return undefined;
  const store = deps.mcpServerStore;
  const existingSelections = input.agentId !== null ? await agentMcpSelections(deps, input.agentId) : [];
  const selections = input.requested !== undefined
    ? input.requested.map((item) => ({ mcpServerId: item.id, allowWrite: item.allowWrite }))
    : existingSelections;
  if (selections.length > 0 && !store) throw new McpServerConfigError("MCP server store not available");
  const validated = await validateAgentMcpServers(
    selections,
    { type: input.type, provider: input.provider, nativeReview: input.type === "review" && input.reviewStrategy !== "ve_direct" },
    (id) => store?.getMcpServerById(id) ?? Promise.resolve(null),
    input.revalidateStoredSelections === true ? [] : existingSelections,
  );
  return validated;
}

/** Resolve the provider id for an agent from its linked integration.
 * Returns `null` when the agent has no integration or the integration cannot
 * be found (the toolAuthorization validator treats null as "no provider"). */
async function resolveAgentProvider(
  deps: AgentsRouteDeps,
  integrationId: string | null | undefined,
): Promise<string | null> {
  if (!integrationId || !deps.integrationStore) return null;
  const integration = await deps.integrationStore.getIntegration(integrationId);
  return integration ? integration.provider : null;
}



/** Count the number of projects that reference the given agent id. */
async function countProjectsForAgent(
  req: IncomingMessage,
  store: AgentsRouteStore,
  agentId: AgentId
): Promise<number> {
  const all = await store.listProjects();
  const references = all.filter((project) => project.agentId === agentId);
  if (!getEffectivePermissions(req)) return references.length;
  return references.filter((project) => requestCanAccessResource(req, "project.read", {
    type: "project",
    id: project.id,
    ownerUserId: project.ownerUserId ?? null,
  })).length;
}

async function hasProjectsForAgent(store: AgentsRouteStore, agentId: AgentId): Promise<boolean> {
  return (await store.listProjects()).some((project) => project.agentId === agentId);
}

function writeAgentReferenceConflict(res: import("node:http").ServerResponse): void {
  writeJson(res, 409, {
    error: "Conflict",
    message: "Agent is referenced by one or more projects and cannot be deleted",
  });
}

async function readableAgentIntegrationId(
  req: IncomingMessage,
  deps: AgentsRouteDeps,
  agent: AgentRecord
): Promise<string | null> {
  if (!agent.integrationId) return null;
  if (!getEffectivePermissions(req)) return agent.integrationId;
  const integration = await deps.integrationStore?.getIntegration(agent.integrationId);
  if (!integration) return null;
  return requestCanAccessResource(req, "integration.read", {
    type: "integration",
    id: integration.id,
    ownerUserId: integration.ownerUserId ?? null,
  }) ? integration.id : null;
}

async function validateRequiredPrompts(
  promptStore: Pick<PromptStore, "getPrompt">,
  systemPromptId: string,
  instructionsPromptId: string,
  feedbackInstructionsPromptId: string | null = null,
): Promise<string | null> {
  const [systemPrompt, instructionsPrompt, feedbackPrompt] = await Promise.all([
    promptStore.getPrompt(systemPromptId),
    promptStore.getPrompt(instructionsPromptId),
    feedbackInstructionsPromptId === null
      ? Promise.resolve(null)
      : promptStore.getPrompt(feedbackInstructionsPromptId),
  ]);
  if (!systemPrompt) return `System Prompt '${systemPromptId}' not found`;
  if (!instructionsPrompt) return `Instructions Prompt '${instructionsPromptId}' not found`;
  if (feedbackInstructionsPromptId !== null && !feedbackPrompt) {
    return `Feedback Instructions Prompt '${feedbackInstructionsPromptId}' not found`;
  }
  if (systemPrompt.promptType !== "system") {
    return `Prompt '${systemPromptId}' is not a System Prompt`;
  }
  if (instructionsPrompt.promptType !== "instructions") {
    return `Prompt '${instructionsPromptId}' is not an Instructions Prompt`;
  }
  if (feedbackPrompt !== null && feedbackPrompt.promptType !== "instructions") {
    return `Feedback Instructions Prompt '${feedbackInstructionsPromptId}' is not an Instructions Prompt`;
  }
  return null;
}

async function findUnreadableAgentReference(
  req: import("node:http").IncomingMessage,
  deps: AgentsRouteDeps,
  input: {
    integrationId: string | null;
    systemPromptId: string;
    instructionsPromptId: string;
    feedbackInstructionsPromptId: string | null;
  }
): Promise<"integration.read" | "prompt.read" | null> {
  if (input.integrationId && deps.integrationStore) {
    const integration = await deps.integrationStore.getIntegration(input.integrationId);
    if (integration && !requestCanAccessResource(req, "integration.read", {
      type: "integration",
      id: integration.id,
      ownerUserId: integration.ownerUserId ?? null,
    })) return "integration.read";
  }

  if (!deps.promptStore) return null;
  const promptStore = deps.promptStore;
  const promptIds = [
    input.systemPromptId,
    input.instructionsPromptId,
    ...(input.feedbackInstructionsPromptId ? [input.feedbackInstructionsPromptId] : []),
  ];
  const prompts = await Promise.all(promptIds.map((id) => promptStore.getPrompt(id)));
  for (const prompt of prompts) {
    if (prompt && !requestCanAccessResource(req, "prompt.read", {
      type: "prompt",
      id: prompt.id,
      ownerUserId: prompt.ownerUserId ?? null,
    })) return "prompt.read";
  }
  return null;
}

/** Register agent and plugin OAuth routes on the given router. */
export function registerAgentRoutes(router: Router, deps: AgentsRouteDeps): void {
  const providerAuthService = deps.providerAuthService ?? defaultProviderAuthService;

  // ── Generic plugin OAuth routes (no agentStore needed) ──────────────────
  router.add("POST", "/api/admin/plugins/:type/oauth/:action", async (req, res, params) => {
    const pluginType = params["type"] as ProviderId ?? "";
    const action = params["action"] ?? "";
    if (!VALID_OAUTH_ACTIONS.has(action)) {
      writeJson(res, 404, { error: "OAuth route not available" }); return;
    }
    const oauthAction = action as PluginOAuthRouteAction;
    const auditOAuth = (): void => recordAudit(deps.auditStore, req, {
      action: "plugin.oauth",
      targetType: "plugin",
      targetId: pluginType,
      details: { provider: pluginType, action: oauthAction },
    });

    const body = (await readBody(req)) ?? {};
    const descriptor = getProviderDescriptor(pluginType);
    const integrationId = body["integrationId"];
    if (typeof integrationId === "string" && integrationId && deps.integrationStore) {
      const integration = await deps.integrationStore.getIntegration(integrationId);
      if (integration && !requestCanAccessResource(req, "integration.write", {
        type: "integration",
        id: integration.id,
        ownerUserId: integration.ownerUserId ?? null,
      })) {
        writeJson(res, 403, { error: "forbidden", permission: "integration.write" });
        return;
      }
    }
    let oauthConfig: Record<string, unknown>;
    try {
      oauthConfig = await resolvePluginOAuthConfig(pluginType, body, deps.integrationStore);
      if (descriptor?.resolveOAuthConfig) {
        oauthConfig = await descriptor.resolveOAuthConfig(oauthConfig, { oAuthAppStore: deps.oAuthAppStore });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      writeJson(res, err instanceof PluginOAuthConfigError ? err.statusCode : 400, { error: msg });
      return;
    }

    const oauth = descriptor?.oauth;
    const handler = descriptor?.createOAuthHandler?.(oauthConfig);
    if (!descriptor || !oauth || !handler || oauth.mode !== handler.kind) {
      writeJson(res, 404, { error: "OAuth route not available" }); return;
    }

    if (oauth.mode === "device") {
      if (oauthAction === "device-code") {
        try {
          const result = await providerAuthService.startAuthFlow(handler);
          auditOAuth();
          writeJson(res, 200, result);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn({ err, pluginType }, "provider device flow start failed");
          writeJson(res, 502, { error: msg });
        }
        return;
      }
      if (oauthAction !== "token") { writeJson(res, 404, { error: "OAuth route not available" }); return; }
      const deviceCode = body?.["deviceCode"];
      if (typeof deviceCode !== "string" || !deviceCode) {
        writeJson(res, 400, { error: "deviceCode is required" }); return;
      }
      try {
        const { encryptedToken, isPlaintext } = await providerAuthService.completeAuthFlow(
          handler, { deviceCode }, { adminAuthSecret: deps.adminAuthSecret }
        );
        auditOAuth();
        writeJson(res, 200, { encryptedToken, isPlaintext });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn({ err, pluginType }, "provider token exchange failed");
        writeJson(res, 502, { error: msg });
      }
      return;
    }

    if (oauthAction === "start") {
      const redirectUri = body?.["redirectUri"];
      const state = body?.["state"];
      const codeChallenge = body?.["codeChallenge"];
      const codeChallengeMethod = body?.["codeChallengeMethod"];
      if (typeof redirectUri !== "string" || !redirectUri) { writeJson(res, 400, { error: "redirectUri is required" }); return; }
      if (state !== undefined && typeof state !== "string") { writeJson(res, 400, { error: "state must be a string" }); return; }
      if (codeChallenge !== undefined && typeof codeChallenge !== "string") { writeJson(res, 400, { error: "codeChallenge must be a string" }); return; }
      if (codeChallengeMethod !== undefined && typeof codeChallengeMethod !== "string") { writeJson(res, 400, { error: "codeChallengeMethod must be a string" }); return; }
      try {
        const result = await providerAuthService.startAuthFlow(handler, {
          redirectUri,
          ...(state !== undefined ? { state } : {}),
          ...(codeChallenge !== undefined ? { codeChallenge } : {}),
          ...(codeChallengeMethod !== undefined ? { codeChallengeMethod } : {}),
        });
        auditOAuth();
        writeJson(res, 200, result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn({ err, pluginType }, "provider redirect flow start failed");
        writeJson(res, 502, { error: msg });
      }
      return;
    }

    if (oauthAction !== "complete") { writeJson(res, 404, { error: "OAuth route not available" }); return; }
    const code = body?.["code"];
    const state = body?.["state"];
    const redirectUri = body?.["redirectUri"];
    const codeVerifier = body?.["codeVerifier"];
    if (typeof code !== "string" || !code) { writeJson(res, 400, { error: "code is required" }); return; }
    if (typeof redirectUri !== "string" || !redirectUri) { writeJson(res, 400, { error: "redirectUri is required" }); return; }
    if (state !== undefined && typeof state !== "string") { writeJson(res, 400, { error: "state must be a string" }); return; }
    if (codeVerifier !== undefined && typeof codeVerifier !== "string") { writeJson(res, 400, { error: "codeVerifier must be a string" }); return; }
    try {
      const { encryptedToken, isPlaintext } = await providerAuthService.completeAuthFlow(
        handler,
        {
          code, redirectUri,
          ...(state !== undefined ? { state } : {}),
          ...(codeVerifier !== undefined ? { codeVerifier } : {}),
        },
        { adminAuthSecret: deps.adminAuthSecret }
      );
      auditOAuth();
      writeJson(res, 200, { encryptedToken, isPlaintext });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn({ err, pluginType }, "provider redirect completion failed");
      writeJson(res, 502, { error: msg });
    }
  }, { permission: "oauth.manage" });

  // ── Agent CRUD ─────────────────────────────────────────────────────────────
  router.add("GET", "/api/admin/agents", async (req, res, _params) => {
    if (!requireStore(deps.agentStore, res, "Agent store not available")) return;
    const store = deps.agentStore;
    const agents = await store.listAgents();
    const projects = await store.listProjects();
    const perms = getEffectivePermissions(req);
    const actorUserId = getAuthContext(req)?.userId ?? null;
    const visibleAgents = perms
      ? agents.filter((agent) => canAccessResource(
          perms,
          "agent.read",
          { type: "agent", id: agent.id, ownerUserId: agent.ownerUserId ?? null },
          actorUserId
        ))
      : agents;
    const visibleProjects = perms
      ? projects.filter((project) => canAccessResource(
          perms,
          "project.read",
          { type: "project", id: project.id, ownerUserId: project.ownerUserId ?? null },
          actorUserId
        ))
      : projects;
    const counts = new Map<string, number>();
    for (const project of visibleProjects) {
      counts.set(project.agentId, (counts.get(project.agentId) ?? 0) + 1);
    }
    const serialized = await Promise.all(visibleAgents.map(async (agent) => toAgentSummary(
      agent,
      counts.get(agent.id) ?? 0,
      await readableAgentIntegrationId(req, deps, agent),
      await agentMcpSelections(deps, agent.id),
    )));
    writeJson(res, 200, { agents: serialized });
  }, { permission: "agent.read", collection: true });

  router.add("POST", "/api/admin/agents", async (req, res, _params) => {
    if (!requireStore(deps.agentStore, res, "Agent store not available")) return;
    if (!requireStore(deps.promptStore, res, "Prompt store not available")) return;
    const store = deps.agentStore;
    const body = await readBody(req);
    if (!body) { writeJson(res, 400, { error: "Request body required" }); return; }
    const parsed = createSchema.safeParse(body);
    if (!parsed.success) { writeJson(res, 400, zodErrorBody(parsed.error, "Invalid agent payload")); return; }
    try {
      const unreadableReference = await findUnreadableAgentReference(req, deps, {
        integrationId: parsed.data.integrationId ?? null,
        systemPromptId: parsed.data.systemPromptId,
        instructionsPromptId: parsed.data.instructionsPromptId,
        feedbackInstructionsPromptId: parsed.data.feedbackInstructionsPromptId ?? null,
      });
      if (unreadableReference) {
        writeJson(res, 403, { error: "forbidden", permission: unreadableReference });
        return;
      }
      const strategyConfig = await normalizeAgentStrategy(deps, {
        type: parsed.data.type,
        modelConfig: parsed.data.modelConfig,
        integrationId: parsed.data.integrationId ?? null,
        systemPromptId: parsed.data.systemPromptId,
        feedbackInstructionsPromptId: parsed.data.feedbackInstructionsPromptId ?? null,
      });
      const provider = await resolveAgentProvider(deps, parsed.data.integrationId ?? null);
      normalizeModelConfigToolAuthorization(provider, parsed.data.type, strategyConfig.modelConfig);
      const mcpServers = await normalizeAgentMcpServers(deps, {
        agentId: null,
        requested: parsed.data.mcpServers,
        type: parsed.data.type,
        provider,
        reviewStrategy: strategyConfig.reviewStrategy,
      }) ?? [];
      const promptError = await validateRequiredPrompts(
        deps.promptStore,
        parsed.data.systemPromptId,
        parsed.data.instructionsPromptId,
        strategyConfig.feedbackInstructionsPromptId,
      );
      if (promptError) { writeJson(res, 400, { error: promptError }); return; }
      const created = await store.createAgent({
        ...(parsed.data.id !== undefined ? { id: parsed.data.id } : {}),
        name: parsed.data.name,
        type: parsed.data.type,
        modelConfigJson: JSON.stringify(strategyConfig.modelConfig),
        ...(parsed.data.integrationId !== undefined ? { integrationId: parsed.data.integrationId } : {}),
        systemPromptId: parsed.data.systemPromptId,
        instructionsPromptId: parsed.data.instructionsPromptId,
        ...(strategyConfig.feedbackInstructionsPromptId !== null
          ? { feedbackInstructionsPromptId: strategyConfig.feedbackInstructionsPromptId }
          : {}),
        ...(parsed.data.maxConcurrent !== undefined ? { maxConcurrent: parsed.data.maxConcurrent } : {}),
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
        ownerUserId: getAuthContext(req)?.userId ?? null,
      });
      if (mcpServers.length > 0) await deps.mcpServerStore?.setAgentMcpServers(created.id, mcpServers);
      recordAudit(deps.auditStore, req, {
        action: "agent.create",
        targetType: "agent",
        targetId: created.id,
        details: {
          name: created.name,
          type: created.type,
          reviewStrategy: strategyConfig.reviewStrategy,
          reviewDepth: strategyConfig.reviewDepth,
          reviewCodeTools: strategyConfig.reviewCodeTools,
          mcpServers,
        },
      });
      log.info(
        {
          agentId: created.id,
          name: created.name,
          type: created.type,
          integrationId: created.integrationId,
        },
        "agent created"
      );
      writeJson(res, 201, { agent: toAgentDetail(created, 0, created.integrationId, mcpServers) });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof ReviewStrategyConfigError || err instanceof ToolAuthorizationConfigError || err instanceof McpServerConfigError) {
        writeJson(res, 400, { error: msg });
        return;
      }
      log.warn({ err }, "create agent failed");
      writeJson(res, 500, { error: msg });
    }
  }, { permission: "agent.create" });

  // /agents/:id/available-models has a distinct path shape from /agents/:id (anchored regex), so registration order does not matter here
  router.add("GET", "/api/admin/agents/:id/available-models", async (req, res, params) => {
    if (!requireStore(deps.agentStore, res, "Agent store not available")) return;
    const id = makeAgentId(params["id"] ?? "");
    const agent = await deps.agentStore.getAgentById(id);
    if (!agent) { writeJson(res, 404, { error: "Agent not found" }); return; }
    let configJson: Record<string, unknown> = {};
    try {
      configJson = agent.modelConfigJson
        ? (JSON.parse(agent.modelConfigJson) as Record<string, unknown>)
        : {};
    } catch {
      // ignore parse errors
    }
    // PAT mode: resolve token from linked integration; OAuth: fall back to agent's sessionToken
    let githubToken: string | undefined;
    let isPat = false;
    if (agent.integrationId && deps.integrationStore) {
      const integration = await deps.integrationStore.getIntegration(agent.integrationId);
      if (integration) {
        if (!requestCanAccessResource(req, "integration.read", {
          type: "integration",
          id: integration.id,
          ownerUserId: integration.ownerUserId ?? null,
        })) {
          writeJson(res, 403, { error: "forbidden", permission: "integration.read" });
          return;
        }
        const pluginManager = deps.pluginManager;
        if (!requireStore(pluginManager, res, "Plugin manager not available")) return;
        let integrationConfig: Record<string, unknown> = {};
        try {
          integrationConfig = pluginManager.decryptIntegrationConfig(integration);
        } catch (err: unknown) {
          if (err instanceof StoredCredentialDecryptionError) {
            log.warn({ err, integrationId: integration.id }, "linked integration credential could not be decrypted");
            writeJson(res, 400, { error: err.message });
            return;
          }
          writeJson(res, 400, { error: "Stored integration config is invalid" });
          return;
        }
        if (integrationConfig["authMode"] === "pat") {
          const pat = typeof integrationConfig["token"] === "string" ? integrationConfig["token"].trim() : "";
          if (!pat) {
            writeJson(res, 400, { error: "No PAT configured for the linked integration" });
            return;
          }
          githubToken = pat;
          isPat = true;
        }
      }
    }
    if (githubToken === undefined) {
      const encrypted = typeof configJson["sessionToken"] === "string" ? configJson["sessionToken"] : undefined;
      if (!encrypted) {
        writeJson(res, 400, { error: "No session token configured for this agent" });
        return;
      }
      try {
        githubToken = decryptRequiredManagedCredential(encrypted, deps.adminAuthSecret);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "Stored token cannot be decrypted; reconnect OAuth.";
        log.warn({ err, agentId: id }, "agent session token could not be decrypted");
        writeJson(res, 400, { error: message });
        return;
      }
    }
    try {
      // PAT: use the @github/copilot-sdk CopilotClient which spawns the
      //      bundled CLI and handles its own token exchange internally.
      //      OAuth: exchange the user token for a short-lived session token
      //      first, then call the Copilot models HTTP API.
      const models = isPat
        ? await fetchAvailableModelsWithPat(githubToken)
        : await fetchAvailableModels(await exchangeForSessionToken(githubToken));
      writeJson(res, 200, { models });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn({ err }, "fetch available models failed");
      writeJson(res, 502, { error: msg });
    }
  }, { permission: "agent.read", resourceParam: "id" });

  router.add("GET", "/api/admin/agents/:id", async (req, res, params) => {
    if (!requireStore(deps.agentStore, res, "Agent store not available")) return;
    const store = deps.agentStore;
    const id = makeAgentId(params["id"] ?? "");
    const existing = await store.getAgentById(id);
    if (!existing) { writeJson(res, 404, { error: "Agent not found" }); return; }
    const count = await countProjectsForAgent(req, store, id);
    const integrationId = await readableAgentIntegrationId(req, deps, existing);
    writeJson(res, 200, { agent: toAgentDetail(existing, count, integrationId, await agentMcpSelections(deps, id)) });
  }, { permission: "agent.read", resourceParam: "id" });

  router.add("PUT", "/api/admin/agents/:id", async (req, res, params) => {
    if (!requireStore(deps.agentStore, res, "Agent store not available")) return;
    if (!requireStore(deps.promptStore, res, "Prompt store not available")) return;
    const store = deps.agentStore;
    const id = makeAgentId(params["id"] ?? "");
    const existing = await store.getAgentById(id);
    if (!existing) { writeJson(res, 404, { error: "Agent not found" }); return; }
    const body = await readBody(req);
    if (!body) { writeJson(res, 400, { error: "Request body required" }); return; }
    const parsed = updateSchema.safeParse(body);
    if (!parsed.success) { writeJson(res, 400, zodErrorBody(parsed.error, "Invalid agent payload")); return; }
    const systemPromptId = parsed.data.systemPromptId ?? existing.systemPromptId;
    const instructionsPromptId = parsed.data.instructionsPromptId ?? existing.instructionsPromptId;
    const feedbackInstructionsPromptId = parsed.data.feedbackInstructionsPromptId === undefined
      ? existing.feedbackInstructionsPromptId
      : parsed.data.feedbackInstructionsPromptId;
    if (!systemPromptId || !instructionsPromptId) {
      writeJson(res, 400, { error: "System Prompt and Instructions Prompt are required" });
      return;
    }
    const existingConfig = parseConfig(existing.modelConfigJson);
    const prospectiveConfig = parsed.data.modelConfig === undefined
      ? existingConfig
      : mergeAgentConfig(existingConfig, parsed.data.modelConfig);
    const prospectiveType = parsed.data.type ?? existing.type;
    const prospectiveIntegrationId = parsed.data.integrationId === undefined
      ? existing.integrationId
      : parsed.data.integrationId;
    try {
      const unreadableReference = await findUnreadableAgentReference(req, deps, {
        integrationId: prospectiveIntegrationId,
        systemPromptId,
        instructionsPromptId,
        feedbackInstructionsPromptId,
      });
      if (unreadableReference) {
        writeJson(res, 403, { error: "forbidden", permission: unreadableReference });
        return;
      }
      const strategyConfig = await normalizeAgentStrategy(deps, {
        type: prospectiveType,
        modelConfig: prospectiveConfig,
        integrationId: prospectiveIntegrationId,
        systemPromptId,
        feedbackInstructionsPromptId,
      });
      const provider = await resolveAgentProvider(deps, prospectiveIntegrationId);
      normalizeModelConfigToolAuthorization(provider, prospectiveType, strategyConfig.modelConfig);
      const mcpServers = await normalizeAgentMcpServers(deps, {
        agentId: id,
        requested: parsed.data.mcpServers,
        revalidateStoredSelections: prospectiveType !== existing.type
          || prospectiveIntegrationId !== existing.integrationId
          || strategyConfig.reviewStrategy !== resolveReviewStrategy(existingConfig),
        type: prospectiveType,
        provider,
        reviewStrategy: strategyConfig.reviewStrategy,
      });
      const promptError = await validateRequiredPrompts(
        deps.promptStore,
        systemPromptId,
        instructionsPromptId,
        strategyConfig.feedbackInstructionsPromptId,
      );
      if (promptError) { writeJson(res, 400, { error: promptError }); return; }
      const updates: Parameters<AgentsRouteStore["updateAgent"]>[1] = {
        modelConfigJson: JSON.stringify(strategyConfig.modelConfig),
        feedbackInstructionsPromptId: strategyConfig.feedbackInstructionsPromptId,
      };
      if (parsed.data.name !== undefined) updates.name = parsed.data.name;
      if (parsed.data.type !== undefined) updates.type = parsed.data.type;
      if (parsed.data.integrationId !== undefined) updates.integrationId = parsed.data.integrationId;
      if (parsed.data.systemPromptId !== undefined) updates.systemPromptId = parsed.data.systemPromptId;
      if (parsed.data.instructionsPromptId !== undefined) updates.instructionsPromptId = parsed.data.instructionsPromptId;
      if (parsed.data.maxConcurrent !== undefined) updates.maxConcurrent = parsed.data.maxConcurrent;
      if (parsed.data.enabled !== undefined) updates.enabled = parsed.data.enabled;
      const updated = await store.updateAgent(id, updates);
      if (mcpServers !== undefined) await deps.mcpServerStore?.setAgentMcpServers(id, mcpServers);
      const savedMcpServers = mcpServers ?? await agentMcpSelections(deps, id);
      const linkedDependenciesChanged =
        updated.integrationId !== existing.integrationId
        || updated.systemPromptId !== existing.systemPromptId
        || updated.instructionsPromptId !== existing.instructionsPromptId
        || updated.feedbackInstructionsPromptId !== existing.feedbackInstructionsPromptId;
      if (linkedDependenciesChanged && deps.projectStore && deps.projectAccessStore) {
        try {
          await syncLinkedProjectRulesForAgent(id, deps.projectStore, deps.projectAccessStore);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          log.error({ err, id }, "agent updated but linked-resource access synchronization failed");
          writeJson(res, 500, {
            error: "Agent updated but linked-resource access synchronization failed",
            message,
          });
          return;
        }
      }
      const count = await countProjectsForAgent(req, store, id);
      const integrationId = await readableAgentIntegrationId(req, deps, updated);
      recordAudit(deps.auditStore, req, {
        action: "agent.update",
        targetType: "agent",
        targetId: id,
        details: {
          name: updated.name,
          type: updated.type,
          reviewStrategy: strategyConfig.reviewStrategy,
          reviewDepth: strategyConfig.reviewDepth,
          reviewCodeTools: strategyConfig.reviewCodeTools,
          mcpServers: savedMcpServers,
        },
      });
      writeJson(res, 200, { agent: toAgentDetail(updated, count, integrationId, savedMcpServers) });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof ReviewStrategyConfigError || err instanceof ToolAuthorizationConfigError || err instanceof McpServerConfigError) {
        writeJson(res, 400, { error: msg });
        return;
      }
      log.warn({ err, id }, "update agent failed");
      writeJson(res, 500, { error: msg });
    }
  }, { permission: "agent.write", resourceParam: "id" });

  router.add("DELETE", "/api/admin/agents/:id", async (req, res, params) => {
    if (!requireStore(deps.agentStore, res, "Agent store not available")) return;
    const store = deps.agentStore;
    const id = makeAgentId(params["id"] ?? "");
    const existing = await store.getAgentById(id);
    if (!existing) { writeJson(res, 404, { error: "Agent not found" }); return; }
    if (await hasProjectsForAgent(store, id)) { writeAgentReferenceConflict(res); return; }
    try {
      await store.deleteAgent(id);
      recordAudit(deps.auditStore, req, { action: "agent.delete", targetType: "agent", targetId: id, details: { name: existing.name, type: existing.type } });
      res.statusCode = 204;
      res.end();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("still referenced") || msg.includes("FOREIGN KEY constraint")) {
        writeAgentReferenceConflict(res);
        return;
      }
      log.warn({ err, id }, "delete agent failed");
      writeJson(res, 500, { error: msg });
    }
  }, { permission: "agent.delete", resourceParam: "id" });

  router.add("PATCH", "/api/admin/agents/:id/enable", async (req, res, params) => {
    if (!requireStore(deps.agentStore, res, "Agent store not available")) return;
    const store = deps.agentStore;
    const id = makeAgentId(params["id"] ?? "");
    const existing = await store.getAgentById(id);
    if (!existing) { writeJson(res, 404, { error: "Agent not found" }); return; }
    await store.setAgentEnabled(id, true);
    recordAudit(deps.auditStore, req, { action: "agent.enable", targetType: "agent", targetId: id, details: { name: existing.name } });
    res.statusCode = 204;
    res.end();
  }, { permission: "agent.operate", resourceParam: "id" });

  router.add("PATCH", "/api/admin/agents/:id/disable", async (req, res, params) => {
    if (!requireStore(deps.agentStore, res, "Agent store not available")) return;
    const store = deps.agentStore;
    const id = makeAgentId(params["id"] ?? "");
    const existing = await store.getAgentById(id);
    if (!existing) { writeJson(res, 404, { error: "Agent not found" }); return; }
    await store.setAgentEnabled(id, false);
    recordAudit(deps.auditStore, req, { action: "agent.disable", targetType: "agent", targetId: id, details: { name: existing.name } });
    res.statusCode = 204;
    res.end();
  }, { permission: "agent.operate", resourceParam: "id" });
}
