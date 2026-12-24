import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join, extname, resolve } from "node:path";
import { getLogger } from "../logger.js";
import { getBuildInfo, type BuildInfo } from "../version.js";
import { oauthAppResourceId, parseOAuthAppResourceId } from "../domain/accessControl.js";
import type { OAuthAppStore, IntegrationStore, PromptStore, StateStore, Integration, DomainCapability, EffectivePolicyRule, ProjectId, ResourceType, Task, TaskId } from "../interfaces.js";
import { renderAdminDashboardHtml } from "./dashboard.js";
import { registerOverviewRoutes } from "./adminOverviewRoutes.js";
import type { PluginManager } from "../plugins/pluginManager.js";
import type { ProviderAuthService } from "../agents/providerAuthService.js";
import { type AgentsRouteStore, registerAgentRoutes } from "./adminAgentsRoutes.js";
import { type ProjectsRouteDeps, type ProjectsRouteStore, registerProjectRoutes } from "./adminProjectsRoutes.js";
import { registerEffectiveProjectConfigurationRoutes } from "./adminEffectiveProjectConfigurationRoutes.js";
import { registerSharedChangeImpactRoutes } from "./adminSharedChangeImpactRoutes.js";
import {
  handleWebhookRequest,
  isWebhookPath,
  type WebhookCapableOrchestrator,
  type ProjectLookupStore,
} from "../webhooks/webhookServer.js";
import { isAllowedGitLabProxyTarget } from "../utils/gitlabAuth.js";
import { writeJson, writeHtml } from "./adminRouteUtils.js";
import { fetchGitLabProxyImage } from "./adminImageProxy.js";
import { mintImageProxyToken, consumeImageProxyToken } from "./imageProxyTokenStore.js";
import { registerTaskRoutes } from "./adminTaskRoutes.js";
import { registerPromptRoutes } from "./adminPromptRoutes.js";
import { registerStreamRoutes } from "./adminStreamRoutes.js";
import { registerConcurrencyRoutes } from "./adminConcurrencyRoutes.js";
import { registerProjectStatisticsRoutes } from "./adminProjectStatisticsRoutes.js";
import { registerRuntimePolicyRoutes } from "./adminRuntimePolicyRoutes.js";
import { registerMcpServerRoutes } from "./adminMcpServerRoutes.js";
import { registerDenialRoutes } from "./adminDenialRoutes.js";
import { registerSettingsRoutes, type SettingsController } from "./adminSettingsRoutes.js";
import { registerWebhookRoutes } from "./adminWebhookRoutes.js";
import { registerIntegrationRoutes } from "./adminIntegrationRoutes.js";
import { registerAgentEngineRoutes } from "./adminAgentEngineRoutes.js";
import { registerUpdateRoutes } from "./adminUpdateRoutes.js";
import type { AgentEngineStateStore } from "../agents/agentEngines.js";
import { registerAuthRoutes, type AuthRouteAuditStore, type AuthRouteUserStore } from "./adminAuthRoutes.js";
import { registerAuthSourceRoutes } from "./adminAuthSourceRoutes.js";
import type { AuthSourceStoreApi } from "../state/stores/authSourceStore.js";
import type { UserIdentityStoreApi } from "../state/stores/userIdentityStore.js";
import { createDirectorySessionGuard, type DirectorySessionGuardStore } from "./authentication/directorySessionGuard.js";
import type { DirectoryGroupStoreApi } from "../state/stores/directoryGroupStore.js";
import {
  createDirectoryAccountResolver,
  createDirectoryAuthenticator,
  type DirectoryAuthenticatorStore,
} from "./authentication/directoryAuthenticator.js";
import { registerAuditRoutes, type AuditReadStore } from "./adminAuditRoutes.js";
import { registerPolicyRoutes, type PolicyRoutesStore } from "./adminPoliciesRoutes.js";
import { createAdminAuthService, type AdminAuthService, type AdminAuthStateStore } from "./adminAuthService.js";
import type { PasswordAuthenticator } from "./authentication/passwordAuthenticator.js";
import {
  getAuthContext,
  requestCanAccessResource,
  setAuthContext,
  getEffectivePermissions,
  setEffectivePermissions,
} from "./authContext.js";
import { makeAgentId, makeProjectId, makeTaskId } from "../interfaces.js";
import { Router, type RouteMeta, type RouteParams } from "./router.js";
import {
  buildEffectivePermissions,
  can,
  canAccessResource,
  hasPotentialResourceAccess,
  type EffectivePermissions,
  type ResourceDescriptor,
} from "./authorization/policyEngine.js";
import { resourceTypeOf } from "./authorization/permissions.js";
import { bindDefaultPolicyForRole, type DefaultPolicyBinderStore } from "./authorization/seedPolicies.js";
import type { AuthContext } from "./adminAuthService.js";
import type { AdminUser, Group, UserRole } from "../interfaces.js";

export { getAuthContext } from "./authContext.js";
export type { AuthContext } from "./adminAuthService.js";

// process.cwd() is the project root in both dev (tsx src/) and prod (node dist/src/index.js).
const DIST_UI_DIR = resolve(process.cwd(), "dist/admin-ui");

const MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js":   "application/javascript; charset=utf-8",
  ".mjs":  "application/javascript; charset=utf-8",
  ".css":  "text/css; charset=utf-8",
  ".svg":  "image/svg+xml",
  ".png":  "image/png",
  ".jpg":  "image/jpeg",
  ".ico":  "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf":  "font/ttf",
  ".json": "application/json",
  ".map":  "application/json",
};

/**
 * Admin HTTP server — REST API for orchestrator status, task control, prompts, integrations,
 * agents, projects, concurrency, and webhooks.
 * Auth: DB-backed session tokens (user accounts); ADMIN_AUTH_SECRET is used only for
 * OAuth token encryption at rest.
 */

const log = getLogger("admin-server");

export interface AdminRuntimeConfig {
  nodeEnv: "development" | "production" | "test";
  logLevel: "trace" | "debug" | "info" | "warn" | "error" | "fatal";
  maxAgentCycles: number;
  maxRetryAttempts: number;
  pollingIntervalMs: number;
  agentTimeoutMs?: number | undefined;
  /** Max retry attempts for the ticket-close call. Defaults to 5 when omitted. */
  ticketCloseMaxRetries?: number | undefined;
  /** Minimum backoff (ms) between ticket-close retries. Defaults to 5000 when omitted. */
  ticketCloseRetryMinTimeoutMs?: number | undefined;
  adminAuthSecret?: string | undefined;
  /** Mirror of `ADMIN_TRUST_PROXY`. When true, IP is read from X-Forwarded-For. */
  adminTrustProxy?: boolean | undefined;
}

export interface AdminPollingStatusSource {
  isRunning(): boolean;
  getIntervals(): {
    intervalMs: number;
  };
}

export interface AdminProviderSummary {
  id: string;
  name: string;
  category: "ticketing" | "review" | "agent" | "runtime";
  /** Domain capabilities this provider fulfils (empty for runtime entries). */
  domainCapabilities: DomainCapability[];
  /**
   * Event-intake mechanisms per domain capability, e.g.
   * `{ issue_tracking: ["polling", "webhook"], code_review: ["stream"] }`.
   */
  intake: Partial<Record<DomainCapability, Array<"polling" | "webhook" | "stream">>>;
  enabled: boolean;
  configured: boolean;
  status: "ready" | "disabled" | "incomplete" | "error";
  details: readonly string[];
}

export interface AdminServerDependencies {
  stateStore: Pick<StateStore, "getActiveTasks" | "getAllTasks" | "getTask" | "getAgentCycles" | "getAgentCycleEvents" | "getStateTransitions" | "getChangesForTask" | "getChangesForTasks" | "pauseTask" | "resumeTask" | "retryTask" | "abandonTask" | "deleteTask" | "deleteTaskGroup" | "getCostSummary" | "getModelUsageSummary">
    & Partial<Pick<StateStore, "getReviewVoteCounts">>
    & Partial<Pick<StateStore, "getCurrentStateEnteredAt">>
    & Partial<Pick<StateStore, "getProjectStatistics">>;
  /** Explicit test/embed escape hatch. Never accepted when nodeEnv is production. */
  allowUnauthenticatedAdmin?: boolean | undefined;
  /** Credential authority for `POST /auth/login` and setup; defaults to local scrypt passwords. */
  authenticator?: PasswordAuthenticator | undefined;
  /** Phase 3: store backing the /api/admin/agents routes. */
  agentStore?: AgentsRouteStore;
  providerAuthService?: ProviderAuthService | undefined;
  /** Phase 3: store backing the /api/admin/projects routes. */
  projectStore?: ProjectsRouteStore;
  projectRoutes?: Pick<ProjectsRouteDeps, "validateSkillSourcesConnection"> | undefined;
  integrationStore?: IntegrationStore;
  oAuthAppStore?: OAuthAppStore;
  promptStore?: PromptStore | undefined;
  config: AdminRuntimeConfig;
  polling: AdminPollingStatusSource;
  providers: readonly AdminProviderSummary[] | (() => readonly AdminProviderSummary[]);
  pluginManager?: PluginManager;
  taskControl?: {
    resumeTask(taskId: ReturnType<typeof makeTaskId>): Promise<void>;
    retryTask(taskId: ReturnType<typeof makeTaskId>): Promise<void>;
    abandonTask?(taskId: ReturnType<typeof makeTaskId>): Promise<Task>;
    deleteProject?(projectId: ProjectId): Promise<void>;
  };
  /** Called after an integration config update — invalidates cached VCS connectors. */
  onIntegrationUpdated?: (integrationId: string) => void;
  /** Called after a project is created/updated/enabled/disabled/deleted. */
  onProjectChange?: () => void;
  /**
   * Webhook receiver. When provided, mounts `POST /webhooks/:integrationId/:event`
   * (HMAC secret is the auth) and admin routes for rotating the per-integration secret.
   */
  webhooks?: {
    projectStore: ProjectLookupStore;
    orchestrator: WebhookCapableOrchestrator;
    /** Public base URL used to render copy-paste-ready webhook URLs (e.g. https://ve.example.com). */
    publicBaseUrl?: string;
  };
  /** Optional live integration stream runtime state, keyed by integration id. */
  integrationStreams?: {
    getStatus(integrationId: string): unknown;
  };
  /**
   * When provided, mounts `GET /api/admin/concurrency` (read-only) with live in-memory counters.
   * `max_concurrent` NULL = unlimited.
   */
  concurrency?: {
    /** Live in-memory run-slot counters from {@link ConcurrencyTracker}. */
    snapshot(): { global: number; perProject: Record<string, number>; perAgent: Record<string, number> };
    isWaiting?(taskId: TaskId): boolean;
  };
  /**
   * When provided, mounts `GET/PUT /api/admin/settings` for editing the runtime
   * workflow settings (polling interval, max cycles, max retries). Changes are
   * persisted and hot-applied by the controller.
   */
  settings?: SettingsController | undefined;
  /** When provided, mounts runtime-policy CRUD + binding routes. */
  runtimePolicyStore?: import("../state/stores/runtimePolicyStore.js").RuntimePolicyStoreApi | undefined;
  /** When provided, mounts MCP server routes and agent MCP server selections. */
  mcpServerStore?: import("../state/stores/mcpServerStore.js").McpServerStoreApi | undefined;
  /** When provided, mounts the policy-denial audit-log routes. */
  denialStore?: import("../state/stores/denialStore.js").DenialStoreApi | undefined;
  /** Build metadata surfaced at GET /api/admin/status; defaults to getBuildInfo(). */
  buildInfo?: BuildInfo | undefined;
  /** OpenShell gateway health probe surfaced at GET /api/admin/runtime/status. */
  runtimeGateway?: { healthy(): Promise<boolean>; address: string | undefined } | undefined;
  /**
   * When provided, mounts `GET/PUT /api/admin/agent-engines` and blocks
   * creating/enabling agent integrations whose engine image is not installed.
   */
  agentEngines?: AgentEngineStateStore | undefined;
  /**
   * When provided, mounts `GET/POST /api/admin/system/update`: release checks
   * and update requests carried out by the host updater service.
   */
  updates?: import("./adminUpdateRoutes.js").UpdateRouteDeps["updates"];
}

/** Derive provider-specific URLs from active plugin manager integrations. */
function getProviderUrls(pluginManager: PluginManager | undefined): {
  gerritBaseUrl: string | undefined;
  gitlabBaseUrl: string | undefined;
  gitlabToken: string | undefined;
  ticketLinkTemplates: Record<string, string> | undefined;
} {
  if (!pluginManager) return { gerritBaseUrl: undefined, gitlabBaseUrl: undefined, gitlabToken: undefined, ticketLinkTemplates: undefined };
  const parseConfig = (integration: Integration | undefined): Record<string, unknown> | null => {
    if (!integration) return null;
    try {
      const parsed: unknown = pluginManager.decryptIntegrationConfig(integration);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch { return null; }
  };
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

  const gerritCandidates = pluginManager.getActiveIntegrationsByProvider("gerrit");
  const gerritConfig = parseConfig(gerritCandidates[0]);
  const gerritBaseUrl = str(gerritConfig?.["baseUrl"]);

  const gitlabCandidates = pluginManager.getActiveIntegrationsByProvider("gitlab");
  const gitlabIntegration = gitlabCandidates[0];
  const gitlabConfig = parseConfig(gitlabIntegration);
  const gitlabBaseUrl = str(gitlabConfig?.["baseUrl"]);
  const gitlabToken = str(gitlabConfig?.["token"]);

  const redmineCandidates = pluginManager.getActiveIntegrationsByProvider("redmine");
  const redmineConfig = parseConfig(redmineCandidates[0]);
  const redmineBaseUrl = str(redmineConfig?.["baseUrl"]);
  const ticketLinkTemplates = redmineBaseUrl
    ? { redmine: `${redmineBaseUrl}/issues/{id}` }
    : undefined;

  return { gerritBaseUrl, gitlabBaseUrl, gitlabToken, ticketLinkTemplates };
}

/** Create and return the admin HTTP server with all routes wired up. */
export function createAdminServer(dependencies: AdminServerDependencies): Server {
  const authRuntime = createAuthRuntime(dependencies);
  const router = buildApiRouter(dependencies, authRuntime);
  return createServer((request, response) => {
    // handleRequest never rejects (errors are caught below), so this is a safe fire-and-forget.
    void (async (): Promise<void> => {
      try {
        await handleRequest(request, response, dependencies, router, authRuntime);
      } catch (err: unknown) {
        log.error({ err, method: request.method, url: request.url }, "admin request failed");
        writeJson(response, 500, { error: "Internal server error" });
      }
    })();
  });
}

// ─── Session auth runtime ────────────────────────────────────────────────────

/** Combined user-store surface needed for session auth + user management. */
type AdminUserCapableStore = AdminAuthStateStore & AuthRouteUserStore;

/** Directory-link surface shared by the authenticator and the user routes. */
type AdminIdentityStore = DirectoryAuthenticatorStore & DirectorySessionGuardStore & UserIdentityStoreApi & AuthSourceStoreApi & DirectoryGroupStoreApi & {
  getGroupById(id: string): Promise<Group | null>;
};

/** Feature-detect the user-store methods required by admin session auth. */
function extractUserStore(stateStore: unknown): AdminUserCapableStore | null {
  const candidate = stateStore as Partial<AdminUserCapableStore> | null | undefined;
  if (
    candidate &&
    typeof candidate.countUsers === "function" &&
    typeof candidate.getUserByUsername === "function" &&
    typeof candidate.createSession === "function"
  ) {
    return candidate as AdminUserCapableStore;
  }
  return null;
}

/** Feature-detect the audit-store append method on the injected state store. */
function extractAuditStore(stateStore: unknown): AuthRouteAuditStore | null {
  const candidate = stateStore as Partial<AuthRouteAuditStore> | null | undefined;
  return candidate && typeof candidate.appendAuditEntry === "function"
    ? (candidate as AuthRouteAuditStore)
    : null;
}

/** Feature-detect the audit-store list method on the injected state store. */
function extractAuditReadStore(stateStore: unknown): AuditReadStore | null {
  const candidate = stateStore as Partial<AuditReadStore> | null | undefined;
  return candidate
    && typeof candidate.listAuditEntries === "function"
    && typeof candidate.getLatestAuditId === "function"
    && typeof candidate.listAuditDateRange === "function"
    && typeof candidate.listAuditActions === "function"
    && typeof candidate.listAuditActors === "function"
    && typeof candidate.listAuditIntegrations === "function"
    && typeof candidate.listAuditTargetTypes === "function"
    ? (candidate as AuditReadStore)
    : null;
}

/** PBAC rule-resolution surface used to build a user's effective permissions. */
interface PbacRuleStore {
  getEffectivePolicyRulesForUser(userId: string): Promise<EffectivePolicyRule[]>;
}

/** Feature-detect the PBAC rule-resolution method on the injected state store. */
function extractPbacStore(stateStore: unknown): PbacRuleStore | null {
  const candidate = stateStore as Partial<PbacRuleStore> | null | undefined;
  return candidate && typeof candidate.getEffectivePolicyRulesForUser === "function"
    ? (candidate as PbacRuleStore)
    : null;
}

/** Feature-detect the authentication-source store backing /api/admin/auth-sources. */
function extractAuthSourceStore(stateStore: unknown): AuthSourceStoreApi | null {
  const candidate = stateStore as Partial<AuthSourceStoreApi> | null | undefined;
  return candidate &&
    typeof candidate.listAuthSources === "function" &&
    typeof candidate.getAuthSourceById === "function" &&
    typeof candidate.createAuthSource === "function"
    ? (candidate as AuthSourceStoreApi)
    : null;
}

/** Feature-detect the directory-identity store backing linked (LDAP) users. */
function extractUserIdentityStore(stateStore: unknown): AdminIdentityStore | null {
  const candidate = stateStore as Partial<AdminIdentityStore> | null | undefined;
  return candidate &&
    extractAuthSourceStore(candidate) &&
    typeof candidate.getUserById === "function" &&
    typeof candidate.getUserByUsername === "function" &&
    typeof candidate.getUserIdentityByUserId === "function" &&
    typeof candidate.getUserIdentityBySubject === "function" &&
    typeof candidate.linkUserIdentity === "function" &&
    typeof candidate.replaceIdentityGroups === "function" &&
    typeof candidate.listGroupMappings === "function" &&
    typeof candidate.getGroupById === "function" &&
    typeof candidate.markSessionValidated === "function"
    ? (candidate as AdminIdentityStore)
    : null;
}

/** Feature-detect the policy-binding surface used to assign role-default policies. */
function extractPolicyBinder(stateStore: unknown): DefaultPolicyBinderStore | null {
  const candidate = stateStore as Partial<DefaultPolicyBinderStore> | null | undefined;
  return candidate &&
    typeof candidate.listPolicies === "function" &&
    typeof candidate.createBinding === "function"
    ? (candidate as DefaultPolicyBinderStore)
    : null;
}

/** Feature-detect the full policy/group management surface for the admin PBAC routes. */
function extractPolicyRoutesStore(stateStore: unknown): PolicyRoutesStore | null {
  const candidate = stateStore as Partial<PolicyRoutesStore> | null | undefined;
  return candidate &&
    typeof candidate.listPolicies === "function" &&
    typeof candidate.createGroup === "function" &&
    typeof candidate.setPolicyRules === "function" &&
    typeof candidate.getUserById === "function"
    ? (candidate as PolicyRoutesStore)
    : null;
}

interface AdminAuthRuntime {
  authService: AdminAuthService | null;
  userStore: AdminUserCapableStore | null;
  /** Cached "≥1 user exists" check — false when the store lacks user methods. */
  usersExist(): Promise<boolean>;
  invalidateUsersExistCache(): void;
  /**
   * Resolve a request identity's effective permissions. The `admin` role and
   * bootstrap are superusers; every other user's grants come from their bound
   * policies (empty — deny-all — when PBAC is unavailable). Always returns a
   * value: there is no role fallback.
   */
  resolvePermissions(ctx: AuthContext): Promise<EffectivePermissions>;
}

function createAuthRuntime(dependencies: AdminServerDependencies): AdminAuthRuntime {
  const userStore = extractUserStore(dependencies.stateStore);
  const pbacStore = extractPbacStore(dependencies.stateStore);
  if (dependencies.allowUnauthenticatedAdmin && dependencies.config.nodeEnv === "production") {
    throw new Error("Unauthenticated admin mode is not allowed in production");
  }
  if (!userStore && !dependencies.allowUnauthenticatedAdmin) {
    throw new Error("Admin user store is required unless allowUnauthenticatedAdmin is enabled");
  }
  if (!pbacStore && !dependencies.allowUnauthenticatedAdmin) {
    throw new Error("Admin PBAC store is required unless allowUnauthenticatedAdmin is enabled");
  }
  const identityStore = extractUserIdentityStore(dependencies.stateStore);
  const policyBinder = extractPolicyBinder(dependencies.stateStore);
  const authenticator = dependencies.authenticator ?? (userStore && identityStore
    ? createDirectoryAuthenticator({
        store: identityStore,
        adminAuthSecret: dependencies.config.adminAuthSecret,
        ...(policyBinder
          ? { onUserProvisioned: (user: AdminUser): Promise<void> => bindDefaultPolicyForRole(policyBinder, user.id, user.role) }
          : {}),
      })
    : undefined);
  const authService = userStore && !dependencies.allowUnauthenticatedAdmin
    ? createAdminAuthService({
        stateStore: userStore,
        authenticator,
        sessionGuard: identityStore
          ? createDirectorySessionGuard({ store: identityStore, adminAuthSecret: dependencies.config.adminAuthSecret })
          : undefined,
      })
    : null;
  let usersExistCache: boolean | null = null;
  return {
    authService,
    userStore,
    async usersExist(): Promise<boolean> {
      if (!userStore) return false;
      if (usersExistCache === null) {
        usersExistCache = (await userStore.countUsers()) > 0;
      }
      return usersExistCache;
    },
    invalidateUsersExistCache(): void {
      usersExistCache = null;
    },
    async resolvePermissions(ctx: AuthContext): Promise<EffectivePermissions> {
      if (ctx.role === "admin" || ctx.userId === null) {
        return buildEffectivePermissions("admin", []);
      }
      if (!pbacStore) return buildEffectivePermissions(ctx.role, []);
      const rules = await pbacStore.getEffectivePolicyRulesForUser(ctx.userId);
      return buildEffectivePermissions(ctx.role, rules);
    },
  };
}

/** Build the declarative API router for all /api/admin/* routes. */
function buildApiRouter(dependencies: AdminServerDependencies, authRuntime: AdminAuthRuntime): Router {
  const router = new Router();
  const policyBinder = extractPolicyBinder(dependencies.stateStore);
  const policyRoutesStore = extractPolicyRoutesStore(dependencies.stateStore);

  // Status / Config / Providers
  router.add("GET", "/api/admin/status", (_req, res, _params) => {
    const intervals = dependencies.polling.getIntervals();
    writeJson(res, 200, {
      version: dependencies.buildInfo ?? getBuildInfo(),
      polling: { running: dependencies.polling.isRunning(), intervalMs: intervals.intervalMs },
      runtime: {
        nodeEnv: dependencies.config.nodeEnv,
        logLevel: dependencies.config.logLevel,
        maxAgentCycles: dependencies.config.maxAgentCycles,
        maxRetryAttempts: dependencies.config.maxRetryAttempts,
      },
    });
    return Promise.resolve();
  }, { permission: "overview.read" });

  router.add("GET", "/api/admin/config", (_req, res, _params) => {
    writeJson(res, 200, {
      config: {
        nodeEnv: dependencies.config.nodeEnv,
        logLevel: dependencies.config.logLevel,
        maxAgentCycles: dependencies.config.maxAgentCycles,
        maxRetryAttempts: dependencies.config.maxRetryAttempts,
        pollingIntervalMs: dependencies.config.pollingIntervalMs,
        agentTimeoutMs: dependencies.config.agentTimeoutMs ?? 3_600_000,
        ticketCloseMaxRetries: dependencies.config.ticketCloseMaxRetries ?? 5,
        ticketCloseRetryMinTimeoutMs: dependencies.config.ticketCloseRetryMinTimeoutMs ?? 5000,
      },
    });
    return Promise.resolve();
  }, { permission: "overview.read" });

  // Mints a short-lived, single-use token for the /api/admin/img-proxy query
  // string; any authenticated user may call this (auth-self, no PBAC scope).
  router.add("GET", "/api/admin/img-proxy/token", (_req, res, _params) => {
    const { token, expiresAt } = mintImageProxyToken();
    // Prevent intermediary/shared caches from retaining this bearer-like token.
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    writeJson(res, 200, { token, expiresAt });
    return Promise.resolve();
  }, { authenticated: true });

  router.add("GET", "/api/admin/providers", async (req, res, _params) => {
    const providersList = typeof dependencies.providers === "function" ? dependencies.providers() : dependencies.providers;
    const integrations = dependencies.integrationStore
      ? await dependencies.integrationStore.getIntegrations()
      : [];
    const integrationsById = new Map(integrations.map((integration) => [integration.id, integration]));
    const visibleProviders = providersList.filter((provider) => {
      const integration = integrationsById.get(provider.id);
      return !integration || requestCanAccessResource(req, "integration.read", {
        type: "integration",
        id: integration.id,
        ownerUserId: integration.ownerUserId ?? null,
      });
    });
    writeJson(res, 200, {
      providers: visibleProviders.map((provider) => ({
        id: provider.id,
        name: provider.name,
        category: provider.category,
        enabled: provider.enabled,
        configured: provider.configured,
        status: provider.status,
        details: provider.details,
      })),
    });
  }, { permission: "overview.read" });

  registerStreamRoutes(router, {
    stateStore: dependencies.stateStore,
    projectStore: dependencies.projectStore,
    isTaskWaiting: (taskId) => dependencies.concurrency?.isWaiting?.(taskId) ?? false,
    async refreshAuthorization(req) {
      const original = getAuthContext(req);
      if (!original) return null;
      const token = extractBearerToken(req);
      const current = authRuntime.authService
        ? token && await authRuntime.authService.validateSession(token, { touch: false })
        : original;
      if (!current || current.userId !== original.userId) return null;
      return authRuntime.resolvePermissions(current);
    },
  });
  const auditStore = extractAuditStore(dependencies.stateStore) ?? undefined;
  const identityStore = extractUserIdentityStore(dependencies.stateStore) ?? undefined;
  const directoryAccounts = identityStore
    ? createDirectoryAccountResolver({ store: identityStore, adminAuthSecret: dependencies.config.adminAuthSecret })
    : undefined;
  registerAuthRoutes(router, {
    userStore: authRuntime.userStore ?? undefined,
    auditStore,
    authService: authRuntime.authService ?? undefined,
    identityStore,
    directoryAccounts,
    credentialEncryptionConfigured: Boolean(dependencies.config.adminAuthSecret),
    onUsersChanged: () => authRuntime.invalidateUsersExistCache(),
    ...(policyBinder
      ? { onUserCreated: (userId: string, role: UserRole): Promise<void> => bindDefaultPolicyForRole(policyBinder, userId, role) }
      : {}),
    trustProxy: dependencies.config.adminTrustProxy,
  });
  registerAuthSourceRoutes(router, {
    authSourceStore: extractAuthSourceStore(dependencies.stateStore) ?? undefined,
    identityStore,
    directoryGroupStore: identityStore,
    directoryAccounts,
    auditStore,
    adminAuthSecret: dependencies.config.adminAuthSecret,
  });
  registerAuditRoutes(router, { auditStore: extractAuditReadStore(dependencies.stateStore) ?? undefined });
  registerPolicyRoutes(router, { policyStore: policyRoutesStore ?? undefined, auditStore });
  registerPromptRoutes(router, { promptStore: dependencies.promptStore, agentStore: dependencies.agentStore, auditStore });
  registerTaskRoutes(router, {
    stateStore: dependencies.stateStore,
    projectStore: dependencies.projectStore,
    taskControl: dependencies.taskControl,
    auditStore,
    isTaskWaiting: (taskId) => dependencies.concurrency?.isWaiting?.(taskId) ?? false,
  });
  registerIntegrationRoutes(router, {
    integrationStore: dependencies.integrationStore,
    pluginManager: dependencies.pluginManager,
    oAuthAppStore: dependencies.oAuthAppStore,
    auditStore,
    integrationStreams: dependencies.integrationStreams,
    onIntegrationUpdated: dependencies.onIntegrationUpdated,
    adminAuthSecret: dependencies.config.adminAuthSecret,
    agentEngines: dependencies.agentEngines,
  });
  registerAgentEngineRoutes(router, {
    agentEngines: dependencies.agentEngines,
    integrationStore: dependencies.integrationStore,
    auditStore,
  });
  registerUpdateRoutes(router, {
    updates: dependencies.updates,
    buildInfo: () => dependencies.buildInfo ?? getBuildInfo(),
    auditStore,
  });
  registerAgentRoutes(router, {
    pluginManager: dependencies.pluginManager,
    agentStore: dependencies.agentStore,
    projectStore: dependencies.projectStore,
    projectAccessStore: policyRoutesStore ?? undefined,
    promptStore: dependencies.promptStore,
    integrationStore: dependencies.integrationStore,
    oAuthAppStore: dependencies.oAuthAppStore,
    auditStore,
    adminAuthSecret: dependencies.config.adminAuthSecret,
    providerAuthService: dependencies.providerAuthService,
    mcpServerStore: dependencies.mcpServerStore,
  });
  registerProjectRoutes(router, {
    projectStore: dependencies.projectStore,
    projectAccessStore: policyRoutesStore ?? undefined,
    integrationStore: dependencies.integrationStore,
    pluginManager: dependencies.pluginManager,
    adminAuthSecret: dependencies.config.adminAuthSecret,
    auditStore,
    onProjectChange: dependencies.onProjectChange,
    taskControl: dependencies.taskControl,
    ...dependencies.projectRoutes,
  });
  registerProjectStatisticsRoutes(router, {
    stateStore: dependencies.stateStore,
    projectStore: dependencies.projectStore,
    concurrency: dependencies.concurrency,
  });
  registerEffectiveProjectConfigurationRoutes(router, {
    projectStore: dependencies.projectStore,
    integrationStore: dependencies.integrationStore,
    workflowLimits: dependencies.config,
    auditStore,
  });
  registerSharedChangeImpactRoutes(router, {
    projectStore: dependencies.projectStore,
    agentStore: dependencies.agentStore,
    promptStore: dependencies.promptStore,
    integrationStore: dependencies.integrationStore,
  });
  registerConcurrencyRoutes(router, {
    concurrency: dependencies.concurrency,
    projectStore: dependencies.projectStore,
    agentStore: dependencies.agentStore,
  });
  registerSettingsRoutes(router, { settings: dependencies.settings });
  registerRuntimePolicyRoutes(router, { runtimePolicyStore: dependencies.runtimePolicyStore, gateway: dependencies.runtimeGateway });
  registerMcpServerRoutes(router, {
    mcpServerStore: dependencies.mcpServerStore,
    auditStore,
    adminAuthSecret: dependencies.config.adminAuthSecret,
  });
  registerDenialRoutes(router, { denialStore: dependencies.denialStore });
  registerWebhookRoutes(router, {
    integrationStore: dependencies.integrationStore,
    pluginManager: dependencies.pluginManager,
    auditStore,
    onIntegrationUpdated: dependencies.onIntegrationUpdated,
    webhookPublicBaseUrl: dependencies.webhooks?.publicBaseUrl,
  });
  registerOverviewRoutes(router, {
    stateStore: dependencies.stateStore,
    projectStore: dependencies.projectStore,
    config: dependencies.config,
    databasePath: process.env["DATABASE_PATH"] ?? "./data/virtual-engineer.db",
    pollingIntervalMs: dependencies.config.pollingIntervalMs,
  });

  return router;
}

/** Route an incoming admin HTTP request to the appropriate handler. */
async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: AdminServerDependencies,
  router: Router,
  authRuntime: AdminAuthRuntime
): Promise<void> {
  const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
  const path = requestUrl.pathname;
  const method = request.method ?? "GET";

  // ─── React admin UI static files (hashed → long-lived cache) ───────────────
  if (method === "GET" && path.startsWith("/admin-ui/")) {
    // ⚠️ SECURITY: Prevent path traversal — resolve and ensure it stays inside DIST_UI_DIR
    const relative = path.slice("/admin-ui/".length);
    const absolute = join(DIST_UI_DIR, relative);
    const realDist = resolve(DIST_UI_DIR);
    if (!absolute.startsWith(realDist + "/") && absolute !== realDist) {
      writeJson(response, 403, { error: "Forbidden" });
      return;
    }
    if (!existsSync(absolute)) {
      writeJson(response, 404, { error: "Not found" });
      return;
    }
    try {
      const buf = readFileSync(absolute);
      const ext = extname(absolute).toLowerCase();
      const contentType = MIME_MAP[ext] ?? "application/octet-stream";
      // Hashed assets get long cache; others short.
      const isHashed = /\.[a-f0-9]{8,}\./.test(relative);
      response.writeHead(200, {
        "content-type": contentType,
        "cache-control": isHashed ? "public, max-age=31536000, immutable" : "public, max-age=60",
        "x-content-type-options": "nosniff",
      });
      response.end(buf);
    } catch {
      writeJson(response, 500, { error: "Failed to read file" });
    }
    return;
  }

  // ⚠️ SECURITY: Generate a per-request cryptographic nonce for CSP
  const nonce = randomBytes(16).toString("base64url");
  applySecurityHeaders(response, nonce);

  // ─── Public routes (no auth required) ─────────────────────────────────────

  if (path === "/" || path === "/admin" || path === "/admin/") {
    if (method !== "GET") {
      writeJson(response, 405, { error: "Method not allowed" });
      return;
    }
    // Explicit test/embed open mode has no auth service; normal deployments do.
    const requiresAuth = authRuntime.authService !== null;
    writeHtml(response, 200, renderAdminDashboardHtml({
      requiresAuth,
      nonce,
      ...getProviderUrls(dependencies.pluginManager),
    }));
    return;
  }

  // Image proxy — auth via query param ?t= so <img> tags can use it. The
  // token is a short-lived, single-use image-proxy token (see
  // imageProxyTokenStore.ts), never the long-lived session bearer token.
  if (path === "/api/admin/img-proxy" && method === "GET") {
    const targetUrl = requestUrl.searchParams.get("url") ?? "";
    const queryToken = requestUrl.searchParams.get("t") ?? "";
    const proxyAuthorized = authRuntime.authService
      ? (await authRuntime.usersExist()) && consumeImageProxyToken(queryToken)
      : dependencies.allowUnauthenticatedAdmin === true;
    if (!proxyAuthorized) { writeJson(response, 401, { error: "Unauthorized" }); return; }
    const { gitlabBaseUrl, gitlabToken: gitlabTokenVal } = getProviderUrls(dependencies.pluginManager);
    if (!gitlabBaseUrl || !isAllowedGitLabProxyTarget(targetUrl, gitlabBaseUrl)) {
      writeJson(response, 400, { error: "Invalid proxy target" }); return;
    }
    const result = await fetchGitLabProxyImage({
      targetUrl,
      gitlabBaseUrl,
      gitlabToken: gitlabTokenVal ?? "",
    });
    if (!result.ok) {
      writeJson(response, result.statusCode, { error: result.error });
      return;
    }
    response.writeHead(200, {
      "content-type": result.contentType,
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
    });
    response.end(result.body);
    return;
  }

  // Unauthenticated health check endpoint (for container healthchecks)
  if (path === "/health") {
    if (method !== "GET") {
      writeJson(response, 405, { error: "Method not allowed" });
      return;
    }
    writeJson(response, 200, {
      status: "ok",
      timestamp: new Date().toISOString(),
    });
    return;
  }

  // Readiness includes the required agent runtime; liveness above stays process-only.
  if (path === "/ready") {
    if (method !== "GET") {
      writeJson(response, 405, { error: "Method not allowed" });
      return;
    }
    const ready = await dependencies.runtimeGateway?.healthy().catch(() => false) ?? false;
    writeJson(response, ready ? 200 : 503, { status: ready ? "ready" : "not_ready" });
    return;
  }

  // Generic per-integration webhook receiver — HMAC secret is the auth.
  if (isWebhookPath(path)) {
    if (!dependencies.webhooks || !dependencies.integrationStore) {
      writeJson(response, 404, { error: "Webhooks not enabled" });
      return;
    }
    await handleWebhookRequest(request, response, {
      integrationStore: dependencies.integrationStore,
      pluginManager: dependencies.pluginManager,
      projectStore: dependencies.webhooks.projectStore,
      orchestrator: dependencies.webhooks.orchestrator,
      trustProxy: dependencies.config.adminTrustProxy ?? false,
    });
    return;
  }

  // ─── Auth gate ────────────────────────────────────────────────────────────

  // Public auth endpoints — no credentials required.
  const isPublicAuthRoute =
    (method === "GET" && path === "/api/admin/auth/setup-status") ||
    (method === "POST" && path === "/api/admin/auth/login");

  if (!isPublicAuthRoute) {
    if (method === "POST" && path === "/api/admin/auth/setup") {
      // Bootstrap: setup is unauthenticated; the route handler enforces zero users exist.
      setAuthContext(request, { userId: null, username: "bootstrap", role: "admin" });
    } else if (authRuntime.authService) {
      if (!(await authRuntime.usersExist())) {
        sendUnauthorized(response);
        return;
      }
      const token = extractBearerToken(request);
      const context = token ? await authRuntime.authService.validateSession(token) : null;
      if (!context) {
        sendUnauthorized(response);
        return;
      }
      setAuthContext(request, context);
    } else {
      // Explicit non-production test/embed mode.
      setAuthContext(request, { userId: null, username: "bootstrap", role: "admin" });
    }
  }

  if (!["GET", "PATCH", "POST", "PUT", "DELETE"].includes(method)) {
    writeJson(response, 405, { error: "Method not allowed" });
    return;
  }

  // Resolve the request's PBAC permissions once and cache them for the gate and
  // for scope-aware list handlers.
  const authedContext = getAuthContext(request);
  if (authedContext) {
    setEffectivePermissions(request, await authRuntime.resolvePermissions(authedContext));
  }

  // ─── Authorization gate (pure PBAC — no role fallback) ──────────────────────

  const matched = router.match(method, path);
  if (matched) {
    const context = getAuthContext(request);
    if (context) {
      const meta = matched.meta;
      const perms = getEffectivePermissions(request);
      if (!perms) {
        writeJson(response, 403, { error: "forbidden" });
        return;
      }
      if (meta.authenticated) {
        // Auth-self routes: any authenticated identity may proceed.
      } else if (meta.permission) {
        const resource = await resolveScopeResource(meta, matched.params, dependencies);
        const authorized = meta.collection
          ? hasPotentialResourceAccess(perms, meta.permission)
          : resource === undefined
            ? can(perms, meta.permission)
            : resource === null
              ? can(perms, meta.permission, matched.params[meta.resourceParam ?? ""] ?? null)
              : canAccessResource(perms, meta.permission, resource, context.userId);
        if (!authorized) {
          writeJson(response, 403, { error: "forbidden", permission: meta.permission });
          return;
        }
      } else if (!perms.isSuperuser) {
        // Unannotated route → superuser only (fail-closed).
        writeJson(response, 403, { error: "forbidden" });
        return;
      }
    }
  }

  // ─── Modular route dispatch ───────────────────────────────────────────────

  if (await router.dispatch(request, response, path, method)) return;

  writeJson(response, 404, { error: "Not found" });
}

// ─── Auth & Security ────────────────────────────────────────────────────────

/** Send a 401 with the WWW-Authenticate challenge header. */
function sendUnauthorized(response: ServerResponse): void {
  response.setHeader("www-authenticate", 'Bearer realm="virtual-engineer-admin"');
  writeJson(response, 401, { error: "Unauthorized" });
}

/** Extract the raw Bearer token from the Authorization header, if any. */
function extractBearerToken(request: IncomingMessage): string | null {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith("Bearer ")) return null;
  const token = authorization.slice("Bearer ".length).trim();
  return token.length > 0 ? token : null;
}

/**
 * Resolve the resource a scoped permission check applies to.
 *
 * - Returns `undefined` for a global permission (no `resourceParam`) — the gate
 *   then requires an unscoped (all-resources) grant.
 * - For `task.*` permissions, resolves the owning **project** id and owner.
 *   A missing project lookup leaves ownership undefined so dynamic access
 *   fails closed while explicit project-id grants remain effective.
 * - Otherwise returns the raw path-parameter value (project/integration/agent/prompt id).
 */
async function resolveScopeResource(
  meta: RouteMeta,
  params: RouteParams,
  dependencies: AdminServerDependencies
): Promise<ResourceDescriptor | null | undefined> {
  if (!meta.resourceParam) return undefined;
  const raw = params[meta.resourceParam];
  if (!raw) return null;
  const resourceType = meta.resourceType ?? (meta.permission ? resourceTypeOf(meta.permission) : null);
  if (!resourceType) return null;

  try {
    if (resourceType === "task") {
      const task = await dependencies.stateStore.getTask(makeTaskId(raw));
      if (!task) return null;
      const project = task.projectId != null && dependencies.projectStore
        ? await dependencies.projectStore.getProjectById(task.projectId)
        : undefined;
      return {
        type: "task",
        id: raw,
        projectId: task.projectId ?? null,
        ownerUserId: task.projectId == null
          ? null
          : project
            ? project.ownerUserId ?? null
            : undefined,
      };
    }
    if (resourceType === "project") {
      const project = await dependencies.projectStore?.getProjectById(makeProjectId(raw));
      return project ? resourceDescriptor("project", project.id, project.ownerUserId ?? null) : null;
    }
    if (resourceType === "integration") {
      const integration = await dependencies.integrationStore?.getIntegration(raw);
      return integration ? resourceDescriptor("integration", integration.id, integration.ownerUserId ?? null) : null;
    }
    if (resourceType === "agent") {
      const agent = await dependencies.agentStore?.getAgentById(makeAgentId(raw));
      return agent ? resourceDescriptor("agent", agent.id, agent.ownerUserId ?? null) : null;
    }
    if (resourceType === "prompt") {
      const prompt = await dependencies.promptStore?.getPrompt(raw);
      return prompt ? resourceDescriptor("prompt", prompt.id, prompt.ownerUserId ?? null) : null;
    }
    if (resourceType === "oauth") {
      const identity = parseOAuthAppResourceId(raw);
      if (!identity) return null;
      const app = await dependencies.oAuthAppStore?.getOAuthApp(identity.provider, identity.baseUrl);
      return app
        ? resourceDescriptor(
            "oauth",
            oauthAppResourceId(app.provider, app.baseUrl),
            app.ownerUserId ?? null
          )
        : null;
    }
  } catch {
    return null;
  }
  return null;
}

function resourceDescriptor(
  type: ResourceType,
  id: string,
  ownerUserId: string | null
): ResourceDescriptor {
  return { type, id, ownerUserId };
}


/** Set security-oriented HTTP response headers on every admin response. */
function applySecurityHeaders(response: ServerResponse, nonce: string): void {
  // ⚠️ SECURITY: Prevent browser caching of sensitive admin responses
  response.setHeader("cache-control", "no-store");
  response.setHeader("pragma", "no-cache");
  // ⚠️ SECURITY: Prevent MIME type sniffing attacks
  response.setHeader("x-content-type-options", "nosniff");
  // ⚠️ SECURITY: Prevent clickjacking
  response.setHeader("x-frame-options", "DENY");
  // ⚠️ SECURITY: Limit Referer header exposure
  response.setHeader("referrer-policy", "no-referrer");
  // ⚠️ SECURITY: Nonce-based CSP — blocks injected scripts without the per-request nonce;
  // style-src 'self' covers Vite CSS assets served from /admin-ui/assets/ (no unsafe-inline)
  response.setHeader(
    "content-security-policy",
    `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'`
  );
}
