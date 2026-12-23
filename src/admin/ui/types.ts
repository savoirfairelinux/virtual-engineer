/* ─── API response shapes ─────────────────────────────────────────────── */

export type TaskState =
  | "DETECTED" | "CONTEXT_BUILDING" | "AGENT_RUNNING"
  | "IN_REVIEW" | "FEEDBACK_PROCESSING" | "RETRY_CYCLE"
  | "MERGED" | "CLOSING" | "DONE" | "FAILED" | "ABANDONED"
  | "REVIEW_PENDING" | "REVIEW_RUNNING" | "REVIEW_COMMENTING"
  | "REVIEW_WATCHING" | "REVIEW_DONE" | "REVIEW_FAILED";

export type TaskType = "code-gen" | "code-review";
export type TaskWorkflowBucket = "active" | "watching" | "done" | "failed";
export type ReviewAssignmentMode = "manual" | "automatic";

export interface ApiTask {
  taskId: string;
  taskType: TaskType;
  ticketId: string;
  ticketSourceLabel: string;
  ticketTitle: string;
  ticketDescription: string;
  state: TaskState;
  gerritChangeId: string | null;
  currentPatchset: number;
  reviewedPatchset: number | null;
  cycleCount: number;
  failureReason: string | null;
  ticketUrl: string | null;
  reviewUrl: string | null;
  displayId: string | null;
  projectId?: string | null;
  projectName?: string | null;
  createdAt: string;
  updatedAt: string;
  waitingForAgentSlot?: boolean;
  permissions?: { operate: boolean; delete: boolean };
  changesPerRepo?: ChangePerRepo[];
}

export interface ChangePerRepo {
  repoKey: string;
  changeId: string;
  reviewUrl: string | null;
  status: string;
  reviewSystem: string;
  commitIndex: number;
  subjectHash: string | null;
}

export interface AgentLogEvent {
  type: string;
  timestamp: string;
  data: unknown;
  taskId: string;
  cycleNumber: number;
}

export interface AgentResult {
  status: "running" | "success" | "no_change" | "failed";
  modifiedFiles: string[] | Record<string, string[]>;
  summary: string;
  agentLogs: string;
  agentEvents?: AgentLogEvent[];
  externalChangeId?: string;
  metadata: Record<string, unknown>;
}

export interface ValidationResult {
  status: "passed" | "failed" | "skipped";
  testOutput: string;
  lintOutput: string;
  durationMs: number;
}

export interface ApiCycle {
  id: number;
  taskId: string;
  cycleNumber: number;
  result: AgentResult;
  validationResult: ValidationResult | null;
  createdAt: string;
  /** Wall-clock ms from cycle start to last agent event. Null when no events were recorded. */
  durationMs: number | null;
  /** Provider usage and, when available, GitHub-computed cost. Null when no usage data was captured. */
  cost: CycleCost | null;
}

export interface CycleCostTokens {
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
}

export interface CycleCost {
  priced: boolean;
  aiCredits: number;
  usd: number;
  premiumRequests: number;
  tokens: CycleCostTokens;
  modelId: string | null;
}

export interface ApiTransition {
  id: number;
  taskId: string;
  fromState: TaskState;
  toState: TaskState;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export type DomainCapability = "issue_tracking" | "code_review" | "source_control" | "agent_execution";
export type ReviewStrategy = "ve_direct" | "copilot_native";
export type ReviewDepth = "standard" | "deep";
export type McpServerAccess = "none" | "read" | "write";

export interface ApiMcpTool {
  name: string;
  access: "read" | "write";
  enabled: boolean;
}

/** Credential-free MCP server view used by the agent form. */
export interface ApiMcpServerOption {
  id: string;
  name: string;
  description: string;
  tools: ApiMcpTool[];
  codingAccess: McpServerAccess;
  reviewAccess: McpServerAccess;
  enabled: boolean;
}

export interface ApiMcpServer extends ApiMcpServerOption {
  url: string;
  /** Header name to masked value. */
  headers: Record<string, string>;
  agentCount: number;
}
export type ReviewCodeTool = "code_graph" | "git_history";

export interface ReviewStrategyDescriptor {
  id: "copilot_native";
  label: string;
  description: string;
  experimental: boolean;
  modelSelection: "provider";
  requiredSystemPromptId: string;
}

/**
 * Provider brand icon metadata as serialized by the admin API. `slug` is the
 * simpleicons.org slug and `hex` is the brand colour without the leading `#`.
 */
export interface ProviderIcon {
  slug: string;
  hex: string;
}

export interface ApiIntegration {
  id: string;
  provider: string;
  name: string;
  enabled: boolean;
  ownerUserId?: string | null;
  active?: boolean;
  capabilities: string[];
  domainCapabilities: DomainCapability[];
  reviewAssignmentModes?: ReviewAssignmentMode[];
  icon?: ProviderIcon | null;
  config?: Record<string, string>;
  discoverySupported?: boolean;
  streamEventsSupported?: boolean;
  streamStatus?: unknown;
  discoveredAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
  discoveredResources?: {
    ticketProjects?: Array<{
      key: string;
      name: string;
      url?: string;
    }>;
    repositories?: Array<{
      key: string;
      name: string;
      cloneUrlSsh?: string;
      cloneUrlHttp?: string;
      defaultBranch?: string;
      branches?: string[];
      webUrl?: string;
    }>;
    models?: Array<{
      id: string;
      name: string;
      vendor?: string;
      version?: string;
      category?: string;
      contextWindowTokens?: number;
      capabilities?: unknown;
      supportedReasoningEfforts?: string[];
    }>;
    discoveredAt?: string;
  } | null;
}

export interface PluginField {
  key: string;
  label: string;
  type: "text" | "url" | "password" | "number" | "select" | "textarea";
  required?: boolean;
  placeholder?: string;
  description?: string;
  valueType?: "string" | "number" | "boolean";
  options?: Array<{ value: string; label: string }>;
  dependsOn?: { field: string; value: string };
  /** When true the field is not rendered in the UI (managed internally by OAuth flows etc.). */
  hidden?: boolean;
  /** When true the field is rendered inside a collapsed Advanced settings section. */
  advanced?: boolean;
}

export interface ApiPluginOAuth {
  mode: "device" | "redirect";
  tokenField: string;
  dependsOn?: { field: string; value: string };
  providerName: string;
  heading: string;
  connectLabel: string;
  reconnectLabel: string;
  pendingLabel: string;
  startPath: string;
  completePath: string;
}

export interface ApiPlugin {
  provider: string;
  name: string;
  capabilities: string[];
  domainCapabilities: DomainCapability[];
  reviewAssignmentModes?: ReviewAssignmentMode[];
  icon?: ProviderIcon | null;
  requiredFields: PluginField[];
  agentConfigFields: PluginField[];
  reviewStrategies?: ReviewStrategyDescriptor[];
  /** True when the provider supports the generic SSH auth UI (agent / generated-key). */
  supportsSshAuth?: boolean;
  oauth?: ApiPluginOAuth;
  /** Set when the provider's agent engine image is not installed. */
  unavailableReason?: string;
}

export interface ApiAgent {
  id: string;
  name: string;
  type: "coding" | "review";
  integrationId: string | null;
  enabled: boolean;
  maxConcurrent: number | null;
  model: string | null;
  reviewStrategy: ReviewStrategy;
  reviewDepth?: ReviewDepth;
  mcpServers?: Array<{ id: string; allowWrite: boolean }>;
  reviewCodeTools?: ReviewCodeTool[];
  systemPromptId: string | null;
  instructionsPromptId: string | null;
  feedbackInstructionsPromptId: string | null;
  ownerUserId?: string | null;
  modelConfig?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface ApiProject {
  id: string;
  name: string;
  type: "coding" | "review";
  enabled: boolean;
  agentId: string | null;
  ownerUserId?: string | null;
  skillSources?: Array<{ source: string; skills: string[]; installAll?: boolean; sshUser?: string; sshPort?: number; sshKeyPath?: string; sshKnownHostsPath?: string }>;
  createdAt: string;
  updatedAt: string;
}

/** Full project payload returned by `GET /api/admin/projects/:id`. */
export interface ApiProjectDetail extends ApiProject {
  ticketSource?: {
    integration: { id: string; name: string; provider: string } | null;
    ticketProjectKey: string;
  } | null;
  reviewConfig?: {
    integration: { id: string; name: string; provider: string } | null;
    repos: string[];
    assignmentMode?: "manual" | "automatic";
    /** Empty means every target branch is reviewed. */
    branches?: string[];
    /** Review with the other repositories of the reviewed repository's system. */
    systemContext?: { enabled: boolean; include: string[]; exclude: string[] };
  } | null;
  pushTargets?: Array<{
    integrationId: string | null;
    repoKey: string;
    cloneUrl: string;
    targetBranch: string;
    role: "primary" | "submodule" | "dependency" | "related";
    commitOrder: number;
    localPath: string;
  }>;
  postCloneScript?: string;
  gerritTopicOverride?: string | null;
  useFullTicketUrlInCommits?: boolean;
  postReviewLinkToTicket?: boolean;
  reactToCiFailures?: boolean;
}

export interface ApiPrompt {
  id: string;
  label: string;
  content: string;
  promptType: "system" | "instructions";
  builtin?: boolean | undefined;
  ownerUserId?: string | null;
  updatedAt: string;
  usedByCount?: number;
}

export interface ApiOAuthApp {
  provider: string;
  baseUrl: string;
  clientId: string;
  ownerUserId?: string | null;
}

export interface ApiBuildInfo {
  version: string;
  gitSha?: string | undefined;
  buildDate?: string | undefined;
}

export interface ApiStatus {
  version?: ApiBuildInfo | undefined;
  polling: { running: boolean; intervalMs: number };
  runtime: {
    nodeEnv: string;
    logLevel: string;
    maxAgentCycles: number;
    maxRetryAttempts: number;
  };
}

export interface ApiConfig {
  config: {
    nodeEnv: string;
    logLevel: string;
    maxAgentCycles: number;
    maxRetryAttempts: number;
    pollingIntervalMs: number;
    agentTimeoutMs: number;
    ticketCloseMaxRetries: number;
    ticketCloseRetryMinTimeoutMs: number;
  };
}

export interface ApiProvider {
  id: string;
  name: string;
  category: "ticketing" | "review" | "agent" | "runtime";
  enabled: boolean;
  configured: boolean;
  status: "ready" | "disabled" | "incomplete" | "error";
  details: string[];
}

export interface ApiOverview {
  stats: {
    activeTasks: number;
    runningTasks: number;
    queuedTasks: number;
    watchingTasks: number;
    completedLast7d: number;
    failedLast7d: number;
    abandonedLast7d: number;
    activeProviders: number;
  };
  throughput: number[];        // last 14 polling ticks
  reviewVotes: { plus2: number; plus1: number; minus1: number; minus2: number };
  runtime: {
    environment: string;
    version: string;
    uptime: string;
    dbSize: string;
    maxCycles: number;
    maxRetries: number;
    pollingInterval: string;
    logLevel: string;
  };
}

export interface ApiCycleCostTokens {
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
}

export interface ApiCostSummaryProject {
  projectId: string | null;
  projectName: string | null;
  workflowBucket: TaskWorkflowBucket;
  usd: number;
  aiCredits: number;
  premiumRequests: number;
  runCount: number;
  tokens: ApiCycleCostTokens;
  runCountWithTokens: number;
}

export interface ApiCostSummary {
  totalUsd: number;
  totalAiCredits: number;
  totalPremiumRequests: number;
  totalRuns: number;
  totalTokens: ApiCycleCostTokens;
  totalRunsWithTokens: number;
  perProject: ApiCostSummaryProject[];
  sinceEpochSeconds: number | null;
}

export interface ApiModelUsageEntry {
  modelId: string | null;
  workflowBucket: TaskWorkflowBucket;
  runCount: number;
  usd: number;
  tokens: ApiCycleCostTokens;
  runCountWithTokens: number;
}

export interface ApiModelUsageProject {
  projectId: string | null;
  projectName: string | null;
  workflowBucket: TaskWorkflowBucket;
  models: ApiModelUsageEntry[];
}

export interface ApiModelUsageSummary {
  byModel: ApiModelUsageEntry[];
  perProject: ApiModelUsageProject[];
  totalRuns: number;
  totalUsd: number;
  totalTokens: ApiCycleCostTokens;
  sinceEpochSeconds: number | null;
}

export interface ApiProjectStatistics {
  projectId: string;
  sinceEpochSeconds: number | null;
  current: {
    taskCount: number;
    byState: Record<TaskState, number>;
    byBucket: Record<TaskWorkflowBucket, number>;
  };
  period: {
    tasksCreated: number;
    terminalTasks: number;
    terminalByState: Record<TaskState, number>;
    terminalByBucket: Record<TaskWorkflowBucket, number>;
  };
  execution: {
    cycles: number;
    tasksWithCycles: number;
    retryTasks: number;
    averageCyclesPerTask: number | null;
    validation: {
      samples: number;
      passed: number;
      failed: number;
      skipped: number;
    };
  };
  cost: {
    totalUsd: number;
    totalAiCredits: number;
    totalPremiumRequests: number;
    totalRuns: number;
    totalTokens: ApiCycleCostTokens;
    totalRunsWithTokens: number;
    byBucket: Array<{
      workflowBucket: TaskWorkflowBucket;
      usd: number;
      aiCredits: number;
      premiumRequests: number;
      runCount: number;
      tokens: ApiCycleCostTokens;
      runCountWithTokens: number;
    }>;
  };
  models: ApiModelUsageEntry[];
  timing: {
    samples: number;
    averageSeconds: number | null;
    medianSeconds: number | null;
  };
  liveConcurrency: { active: number } | null;
}

/* ─── Auth / users / audit ────────────────────────────────────────────── */

export type UserRole = "admin" | "operator" | "viewer";

/** Current identity from GET /api/admin/auth/me. `id` is null in bootstrap mode (no users yet — see adminServer.ts). */
export interface SerializedCapabilities {
  superuser: boolean;
  /** permission → "*" (all) or a list of scoped resource ids. */
  grants: Record<string, "*" | string[]>;
  resourceOwnerGrants?: string[];
  projectOwnerGrants?: string[];
  registeredUserGrants?: string[];
}

export interface ApiMe {
  id: string | null;
  username: string;
  role: UserRole;
  /** Set when the account signs in through a directory instead of a local password. */
  authSource?: { id: string; name: string } | null;
  capabilities?: SerializedCapabilities;
}

/* ─── PBAC: groups / policies ─────────────────────────────────────────── */

export interface ApiGroup {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  memberCount?: number;
}

export interface ApiGroupMember {
  id: string;
  username: string;
  role: UserRole;
}

export interface ApiGroupDetail extends ApiGroup {
  members: ApiGroupMember[];
  /** Members through a directory group mapping; managed by the directory, not editable here. */
  directoryMembers?: ApiGroupMember[];
}

export interface ApiPolicy {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  createdAt: string;
  updatedAt: string;
  ruleCount?: number;
  bindingCount?: number;
  bindings?: Array<{ principalType: "user" | "group" | "system"; principalId: string; principalName: string }>;
}

export interface ApiPolicyRule {
  id?: string;
  permission: string;
  resourceId: string | null;
}

export interface ApiPolicyBinding {
  id: string;
  policyId: string;
  principalType: "user" | "group" | "system";
  principalId: string;
}

export interface ApiPolicyDetail extends Omit<ApiPolicy, "bindings"> {
  rules: ApiPolicyRule[];
  bindings: ApiPolicyBinding[];
}

export interface SetupStatus {
  needsSetup: boolean;
  credentialEncryptionConfigured: boolean;
}

export interface ApiUserAuthSource {
  id: string;
  name: string;
  externalUsername: string;
  lastLoginAt: string | null;
}

export interface ApiUser {
  id: string;
  username: string;
  role: UserRole;
  enabled: boolean;
  authSource?: ApiUserAuthSource | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApiAuditEntry {
  id: number;
  actorUserId: string | null;
  actorName: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface ApiAuditPage {
  entries: ApiAuditEntry[];
  actions: string[];
  total: number;
  limit: number;
  offset: number;
}

export interface ApiAuditIntegrationOption {
  id: string;
  name: string;
}

export interface ApiAuditDateRange {
  from: string | null;
  to: string | null;
}

export interface ApiAuditOptions {
  actions: string[];
  actors: string[];
  targetTypes: string[];
  integrations: ApiAuditIntegrationOption[];
  dateRange: ApiAuditDateRange;
}

/* ─── Bootstrap injected by the server ────────────────────────────────── */
export interface VeAdminBootstrap {
  requiresAuth: boolean;
  authMode: "none" | "bearer" | "hmac" | "mixed";
  gerritBaseUrl: string | null;
  gitlabBaseUrl: string | null;
  ticketLinkTemplates: Record<string, string>;
  providerLogos?: Record<string, string>;
}

declare global {
  interface Window {
    __VE_ADMIN_BOOTSTRAP__?: VeAdminBootstrap;
  }
}

export interface ApiAgentEngine {
  id: string;
  label: string;
  isDefault: boolean;
  requested: boolean;
  /** `null` when the launcher has not reported install state. */
  installed: boolean | null;
  /** Installed but kept by the launcher (`AGENT_ENGINES` or in use) without a request. */
  forced: boolean;
  integrationCount: number;
}

export interface ApiAgentEngines {
  engines: ApiAgentEngine[];
  installStateKnown: boolean;
  rebuildRequired: boolean;
}

export type ApiUpdateState =
  | "preparing" | "stopping" | "starting" | "verifying" | "rolling_back"
  | "succeeded" | "failed" | "rolled_back";

/** GET /api/admin/system/update. Timestamps: `checkedAt` ms, others seconds. */
export interface ApiSystemUpdate {
  current: ApiBuildInfo;
  latest: { version: string; url: string; publishedAt?: string | undefined } | null;
  latestError: string | null;
  checkedAt: number;
  updateAvailable: boolean;
  updaterInstalled: boolean;
  request: { version: string; requestedBy: string; requestedAt: number } | null;
  status: { state: ApiUpdateState; from?: string | undefined; to?: string | undefined; message: string; updatedAt: number } | null;
  inProgress: boolean;
}
