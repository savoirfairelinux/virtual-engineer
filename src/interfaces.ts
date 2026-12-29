/** Core domain types and interface contracts. */

import {
  type AgentId,
  type ExternalChangeId,
  type ProjectId,
  type TaskId,
  type TicketId,
} from "./domain/identifiers.js";
import {
  type ChangePerRepository,
  type StateTransition,
  type Task,
  type TaskState,
  type TaskWorkflowBucket,
} from "./domain/tasks.js";
import type { ResolvedMcpServer } from "./domain/mcpServers.js";
import { sanitizeErrorDetail } from "./utils/redactUrl.js";
import type { GitCommitIdentity } from "./vcs/vcsConnector.js";

export {
  makeAgentId,
  makeExternalChangeId,
  makeProjectId,
  makeTaskId,
  makeTicketId,
  type AgentId,
  type ExternalChangeId,
  type ProjectId,
  type TaskId,
  type TicketId,
} from "./domain/identifiers.js";
export {
  CODE_GEN_STATES,
  CODE_GEN_TERMINAL_STATES,
  CODE_REVIEW_STATES,
  CODE_REVIEW_TERMINAL_STATES,
  TASK_STATES,
  TASK_STATUS_CATEGORIES,
  TASK_WORKFLOW_BUCKETS,
  TERMINAL_STATES,
  type ChangePerRepository,
  type CodeGenState,
  type CodeReviewState,
  type StateTransition,
  type Task,
  type TaskState,
  type TaskStatusCategory,
  type TaskType,
  type TaskWorkflowBucket,
} from "./domain/tasks.js";

// ─── Shared value types ───────────────────────────────────────────────────────

// ─── Phase 2: Agents / Projects / Concurrency types ───────────────────────────

export type AgentType = "coding" | "review";
export type ReviewStrategy = "ve_direct" | "copilot_native" | "goose_native" | "codex_native" | "opencode_native";
/** How a review agent runs a pass: one agent run, or the staged deep pipeline. */
export type ReviewDepth = "standard" | "deep";
/** Read-only code-intelligence tools a review agent can call inside its sandbox. */
export const REVIEW_CODE_TOOLS = ["code_graph", "git_history"] as const;
export type ReviewCodeTool = (typeof REVIEW_CODE_TOOLS)[number];
export type ProjectType = "coding" | "review";
export type PushTargetRole = "primary" | "submodule" | "dependency" | "related";

export interface AgentRecord {
  id: AgentId;
  name: string;
  type: AgentType;
  /** JSON-serialised model config: { model?, apiKey?, ... } */
  modelConfigJson: string;
  /** FK to the integrations table (AI adapter). Null when unlinked. */
  integrationId: string | null;
  systemPromptId: string | null;
  instructionsPromptId: string | null;
  /** Optional override used on retry (feedback) cycles. Falls back to instructionsPromptId when null. */
  feedbackInstructionsPromptId: string | null;
  maxConcurrent: number;
  enabled: boolean;
  ownerUserId?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProjectRecord {
  id: ProjectId;
  name: string;
  type: ProjectType;
  agentId: AgentId;
  /** JSON partial-merge override applied on top of the agent's modelConfigJson + prompts. NULL = no override. */
  agentOverrideJson: string | null;
  /** Bash script run on the host after cloning. Empty string means "no script". */
  postCloneScript: string;
  /** JSON list of remote skill sources fetched with `npx skills` when configured. */
  skillSourcesJson: string;
  /** Optional literal Gerrit topic that overrides the ticket-derived topic (buildGerritTopic) for all pushes from this project. NULL = use the ticket-derived topic. */
  gerritTopicOverride: string | null;
  /** When true, agent commit messages use the full ticket URL in the footer instead of the short "#id" form. */
  useFullTicketUrlInCommits: boolean;
  /** When true, VE posts a note on the source ticket with the review URL(s) once the first cycle opens a review. Default off — most teams already surface this via standard VCS/ticket integrations. */
  postReviewLinkToTicket: boolean;
  /** When true, CI build-failure notifications (e.g. Jenkins "Build Failed") count as actionable review feedback and trigger a retry cycle. Default off — some teams don't want VE auto-retrying on broken CI. Coding projects only. */
  reactToCiFailures: boolean;
  enabled: boolean;
  ownerUserId?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProjectConfigurationUpdateResult {
  project: ProjectRecord;
  executionChanged: boolean;
}

export interface ProjectTicketSourceRecord {
  id: number;
  projectId: ProjectId;
  integrationId: string;
  /** Project key in the ticket system (e.g. "PLATFORM", "my-org/sdk"). */
  ticketProjectKey: string;
  createdAt: Date;
}

export interface EventStreamDemand {
  requiredIntegrationIds: string[];
  reviewIntegrationIds: string[];
}

/**
 * A project's choice to use an integration for a specific domain capability,
 * with per-binding configuration (e.g. `{ ticketProjectKey }` for
 * `issue_tracking`, `{ repoKeys }` for `code_review`).
 */
export interface ProjectIntegrationBindingRecord {
  id: string;
  projectId: ProjectId;
  integrationId: string;
  capability: DomainCapability;
  config: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProjectPushTargetRecord {
  id: number;
  projectId: ProjectId;
  integrationId: string;
  /** Unique key within the project (e.g. "superproject", "core-lib"). */
  repoKey: string;
  cloneUrl: string;
  targetBranch: string;
  role: PushTargetRole;
  /** 1..N for deterministic multi-repo commit order. */
  commitOrder: number;
  /** Workspace-relative path (e.g. ".", "libs/core"). */
  localPath: string;
  /** SSH private-key path, or null when using the SSH agent. */
  sshKeyPath: string | null;
  /** SSH agent identity public-key path for identity pinning, or null when not pinning. */
  sshAgentPubKeyPath?: string | null | undefined;
  /** Reviewer email addresses attached to every change pushed to this target. */
  reviewerEmails: string[];
  /** Runtime-resolved known_hosts path for this target's SSH integration. */
  sshKnownHostsPath?: string | undefined;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * How a workspace-scanned repository relates to VE's push capability:
 * `internal` lives inside the root repository, `fork_pushable` maps to an
 * enabled integration VE can push to, `patch_required` is upstream-only, and
 * `ambiguous` matches several integrations.
 */
export type VendorComponentOrigin = "internal" | "fork_pushable" | "patch_required" | "ambiguous";

/** A vendored / external component of a coding project, as classified by a workspace scan. */
export interface ProjectVendorComponentRecord {
  id: number;
  projectId: ProjectId;
  /** Real manifest path in the checkout (e.g. "daemon/contrib/src/fmt/package.json"). */
  sourcePath: string;
  /** Declared checkout path, which may be synthetic and absent from disk. */
  localPath: string | null;
  cloneUrl: string | null;
  revision: string | null;
  origin: VendorComponentOrigin;
  createdAt: Date;
  updatedAt: Date;
}

/** Field set accepted when replacing a project's vendor components. */
export interface ProjectVendorComponentInput {
  sourcePath: string;
  localPath?: string | null;
  cloneUrl?: string | null;
  revision?: string | null;
  origin: VendorComponentOrigin;
}

export type ReviewAssignmentMode = "manual" | "automatic";
export type ReviewTriggerCause = "revision" | "reviewer-assigned" | "reviewer-change" | "backfill" | "manual";

export const DEFAULT_REVIEW_ASSIGNMENT_MODE: ReviewAssignmentMode = "manual";

export function isReviewAssignmentMode(value: unknown): value is ReviewAssignmentMode {
  return value === "manual" || value === "automatic";
}

/** Review-project configuration: integration, covered repos, and assignment policy. */
export interface ProjectReviewConfig {
  integrationId: string;
  /** Inclusion list — all repos selected at project-creation time. */
  repos: string[];
  /** Missing legacy values are normalized to `manual` by the state store. */
  assignmentMode?: ReviewAssignmentMode | undefined;
  /** Exact target branch names to review; an empty or absent list selects every branch. */
  branches?: string[] | undefined;
  /** Review with read-only clones of the other repositories of the reviewed repository's system. */
  systemContext?: ReviewSystemContextConfig | undefined;
}

export interface ReviewSystemContextConfig {
  enabled: boolean;
  /** Repositories added to the discovered system, e.g. ones outside the reviewed repository's namespace. */
  include: string[];
  /** Discovered repositories left out of the system. */
  exclude: string[];
}

// ─── Admin RBAC / audit types ─────────────────────────────────────────────────

/** Role of an admin dashboard user account (admin > operator > viewer). */
export type UserRole = "admin" | "operator" | "viewer";

/** An admin dashboard user account. */
export interface AdminUser {
  id: string;
  username: string;
  /** Encoded password hash (never the plaintext password). */
  passwordHash: string;
  role: UserRole;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** A DB-backed admin session. `tokenHash` is a hash of the opaque bearer token. */
export interface UserSession {
  id: number;
  tokenHash: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
  lastSeenAt: Date;
  /** Last directory confirmation of the account; null for local-password sessions. */
  validatedAt: Date | null;
}

/** One append-only audit-trail entry recording an admin mutation. */
export interface AuditEntry {
  id: number;
  /** User id of the actor, or null for non-user actors (e.g. bootstrap). */
  actorUserId: string | null;
  actorName: string;
  /** Dotted action key, e.g. "integration.create", "task.pause". */
  action: string;
  targetType: string | null;
  targetId: string | null;
  /** Parsed details payload (secrets must be masked before append). */
  details: Record<string, unknown>;
  createdAt: Date;
}

// ─── PBAC (policy-based access control) ───────────────────────────────────────

/**
 * Resource types targeted by policy rules. Projects, integrations, agents,
 * prompts and OAuth apps accept concrete resource ids; task rules use the
 * owning project's id. System, user, audit, overview and policy capabilities
 * remain global.
 */
export type ResourceType =
  | "project"
  | "task"
  | "integration"
  | "agent"
  | "prompt"
  | "system"
  | "user"
  | "audit"
  | "policy"
  | "overview"
  | "concurrency"
  | "oauth";

/**
 * A permission is a `"<resourceType>.<action>"` string (e.g. `"project.read"`).
 * The concrete catalog of valid permissions lives in
 * `src/admin/authorization/permissions.ts`.
 */
export type Permission = string;

/** A principal that a policy can be bound to. */
export type PrincipalType = "user" | "group" | "system";

/** A named collection of users; policies bound to a group apply to all members. */
export interface Group {
  id: string;
  name: string;
  description: string;
  createdAt: Date;
  updatedAt: Date;
}

/** A named, reusable set of grant rules. `builtin` policies are seeded and protected. */
export interface Policy {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * A single grant inside a policy. Grant-only (there are no deny rules).
 * `resourceId` null grants the permission on **all** resources of the
 * permission's type; a concrete id scopes the grant to that resource.
 */
export interface PolicyRule {
  id: string;
  policyId: string;
  permission: Permission;
  resourceId: string | null;
  createdAt: Date;
}

/** A policy rule annotated with the binding that made it effective. */
export interface EffectivePolicyRule extends PolicyRule {
  principalType: PrincipalType;
  principalId: string;
}

/** Attaches a policy to a principal (a user or a group). */
export interface PolicyBinding {
  id: string;
  policyId: string;
  principalType: PrincipalType;
  principalId: string;
  createdAt: Date;
}

/** A single PR/MR discovered for review. */
export interface ReviewAssignmentDiscovery {
  /** Provider-specific change ID, e.g. `"owner/repo#42"` for GitHub. */
  changeId: string;
  /** Repository key, e.g. `"owner/repo"`. */
  project: string;
  subject?: string | undefined;
  /** Provider revision identity, when available, for avoiding repeated polling triggers. */
  revision?: string | undefined;
  /** Provider last-update time, used to advance automatic discovery watermarks. */
  updatedAt?: Date | undefined;
}

/** Result of an automatic review discovery scan. */
export interface ReviewChangeDiscoveryResult {
  changes: ReviewAssignmentDiscovery[];
  /** False when any repository or page failed, so callers must not advance their watermark. */
  complete: boolean;
}

/**
 * Optional capability exposed by review connectors that support polling for
 * manual reviewer assignments or new/updated open changes.
 *
 * The polling loop checks for this interface on the unbound integration
 * connector at each tick and fires a review trigger for every discovered
 * assignment that does not yet have an active review task.
 */
export interface ReviewDiscoveryConnector {
  getOpenReviewAssignments(repos: string[]): Promise<ReviewAssignmentDiscovery[]>;
  /** Discover open changes created or updated after automatic polling began. */
  getOpenReviewChanges?(repos: string[], since: Date): Promise<ReviewChangeDiscoveryResult>;
  /** Return true when VE is still requested as a reviewer for one change. */
  hasReviewAssignment?(changeId: ExternalChangeId): Promise<boolean>;
}

/** Optional VE project-owned binding data used to specialize integration connectors at runtime. */
export interface IntegrationBindingContext {
  /** Ticket-system project selector owned by the VE project configuration. */
  ticketProjectKey?: string | undefined;
  /** Repository key owned by the VE project configuration. */
  repoKey?: string | undefined;
  /** Target branch for PR/MR creation, taken from the project push-target config. */
  targetBranch?: string | undefined;
}

/** Resolved agent config after merging project override on top of agent defaults. */
export interface ResolvedAgentConfig {
  model: string | undefined;
  apiKey: string | undefined;
  /** Encrypted Copilot session token from OAuth device flow. */
  encryptedSessionToken: string | undefined;
  systemPromptId: string;
  instructionsPromptId: string;
  /** Optional override used on retry (feedback) cycles. Falls back to instructionsPromptId when null. */
  feedbackInstructionsPromptId: string | null;
  /** Any other model-related fields preserved from agent + override (override wins). */
  extra: Record<string, unknown>;
}

// ─── Task state machine ───────────────────────────────────────────────────────

// ─── Agent interfaces ─────────────────────────────────────────────────────────

export type ReviewSystem = "gerrit" | "gitlab" | "github";

export interface FeedbackItem {
  source: "review_comment" | "test_failure" | "lint_failure" | "ci_failure";
  content: string;
  filePath?: string | undefined;
  line?: number | undefined;
  reviewSystem?: ReviewSystem | undefined;
  _gerritCommentId?: string | undefined;
}

/** Describes one repository entry in a multi-repo workspace layout. */
export interface RepositoryMapEntry {
  repoKey: string;
  localPath: string;
  commitIdentity?: GitCommitIdentity | undefined;
}

/** Multi-repo workspace layout passed to the agent container via REPOSITORY_MAP_JSON. */
export interface RepositoryMap {
  superproject: RepositoryMapEntry;
  submodules: RepositoryMapEntry[];
}

/** Human-validated vendored component surfaced to the agent. Carries the real editable path only. */
export interface VendorComponentPromptEntry {
  sourcePath: string;
  localPath: string | null;
  origin: VendorComponentOrigin;
}

export interface AgentSession {
  /** Container image used for the ephemeral Git/GH agent session */
  agentContainerImage: string;
  /** Repository clone URL the agent must use inside the ephemeral container */
  repoCloneUrl: string;

  // ── Review-system push config ───────────────────────────────────────────────
  /** Ref to push to. For Gerrit: refs/for/<branch>. For GitLab: the feature branch name. */
  pushRef: string;
  /** Existing external change ID to reuse (Gerrit: reuses the patchset; GitLab: reuses the MR branch). */
  existingChangeId?: ExternalChangeId | undefined;
  /**
   * Per-repo change IDs for retry cycles.
   * When value is a string, it is the Change-Id for commitIndex 0 (legacy/single-commit).
   * When value is a Record<string, string>, keys are string commit indices ("0", "1", …)
   * mapped to their respective Change-Ids.
   */
  perRepoChangeIds?: Record<string, string | Record<string, string>> | undefined;

  /** Git identity configured inside the agent session */
  gitAuthorName: string;
  gitAuthorEmail: string;
  /** GitHub token used for Copilot */
  githubToken?: string | undefined;
  /** Encrypted Copilot session token from OAuth device flow. */
  encryptedSessionToken?: string | undefined;
  /** Optional per-task Copilot model override resolved from agent/project config. */
  copilotModel?: string | undefined;
  /** Opaque provider-owned execution settings validated by the selected adapter. */
  providerOptions?: Record<string, unknown> | undefined;
  /** Multi-repo workspace layout — when set, agent-worker uses it to group files/commits by repo. */
  repositoryMap?: RepositoryMap | undefined;
  /** Vendored components the agent must patch rather than edit upstream. Empty lists are omitted. */
  vendorComponents?: VendorComponentPromptEntry[] | undefined;
  /** Remote skills fetched by the worker before opening the agent session. */
  skillSourcesJson?: string | undefined;
  /** Pre-formatted ticket-footer trailer line (e.g. "GitLab: https://…/issues/123") injected into every agent commit alongside its Change-Id. Sourced from the project's "full ticket URL in commits" setting. */
  ticketFooterLine?: string | undefined;

  // ── Aider (agent_execution) ────────────────────────────────────────────────
  /** Aider LLM backend selector (openai | anthropic | ollama | openrouter | deepseek | openai_compat). */
  aiderBackend?: string | undefined;
  /** Decrypted runtime API key for the selected Aider backend. */
  aiderApiKey?: string | undefined;
  /** Custom API base URL (required for `openai_compat`; optional override for `ollama`). */
  aiderApiBase?: string | undefined;

  // ── Goose (agent_execution) ────────────────────────────────────────────────
  /** Goose LLM provider selector (anthropic | openai | openrouter | ollama | deepseek | groq | gemini | azure_openai | bedrock | perplexity | mistral | xai | cerebras | openai_compat). */
  gooseProvider?: string | undefined;
  /** Decrypted runtime API key for the selected Goose provider. */
  gooseApiKey?: string | undefined;
  /** Custom API base URL (required for `openai_compat`; optional override for `ollama`). */
  gooseApiBase?: string | undefined;

  // ── Gemini CLI (agent_execution) ───────────────────────────────────────────
  /** Gemini CLI auth mode selector (api_key | vertex_ai); defaults to api_key when absent. */
  geminiAuthMode?: string | undefined;
  /** Google Cloud project id for Vertex AI mode. */
  geminiGoogleCloudProject?: string | undefined;
  /** Google Cloud location/region for Vertex AI mode. */
  geminiGoogleCloudLocation?: string | undefined;

  // ── OpenCode (agent_execution) ─────────────────────────────────────────────
  /** OpenCode LLM provider selector (same set as Goose's, e.g. anthropic | openai | openrouter | ollama | deepseek | groq | gemini | azure_openai | bedrock | perplexity | mistral | xai | cerebras | openai_compat). */
  openCodeProvider?: string | undefined;
  /** API key for the selected OpenCode provider (plaintext at rest, like `githubToken`). */
  openCodeApiKey?: string | undefined;
  /** Custom API base URL (required for `openai_compat`; optional override for `ollama`). */
  openCodeApiBase?: string | undefined;
  /** Admin-registered MCP servers this run may call, limited to their allowed tools. */
  mcpServers?: ResolvedMcpServer[] | undefined;
}

export interface TaskContext {
  taskId: TaskId;
  /** Owning VE project, used to attribute runtime audit events. */
  projectId?: ProjectId | undefined;
  ticketTitle: string;
  ticketDescription: string;
  acceptanceCriteria: string[];
  baseBranch: string;
  /** Absolute path to the ephemeral workspace directory */
  workspacePath: string;
  /** Constraints e.g. "do not add new dependencies" */
  constraints: string[];
  priorFeedback: FeedbackItem[];
  cycleNumber: number;
  /**
   * True if a prior patchset was successfully checked out into the workspace
   * volume before this cycle started. When true the agent should amend/extend
   * existing commits rather than start from scratch.
   */
  hasPriorPatchset?: boolean;
  /** Commit message the agent must use for direct Gerrit submission */
  commitMessage: string;
  /** Optional link back to the originating ticket for traceability */
  ticketUrl?: string | undefined;
  /** Optional prompt ids resolved from the linked agent/project. */
  systemPromptId?: string | null | undefined;
  instructionsPromptId?: string | null | undefined;
  /** Connection/session material the agent uses directly */
  agentSession: AgentSession;
  /** Cancels the in-flight sandbox lifecycle when the orchestrator deadline expires. */
  abortSignal?: AbortSignal | undefined;
  /** Immutable workspace-attempt identity used to route sandbox operations. */
  runtimeHandleId?: string | undefined;
}

export interface AgentLogEvent {
  type: string;
  timestamp: string;   // ISO 8601
  data: unknown;
  taskId: string;
  cycleNumber: number;
}

export type AgentResultStatus = "success" | "no_change" | "failed";

/** A single commit created by the agent inside the container. */
export interface CommitDescriptor {
  /** Repository key this commit belongs to (e.g., "superproject", "core-lib") */
  repoKey: string;
  /** Full commit SHA */
  sha: string;
  /** First line of the commit message (Conventional Commits subject) */
  subject: string;
  /** Remainder of the commit message body (after blank line) */
  body: string;
  /** Gerrit Change-Id from the commit footer, if present */
  changeId: string;
  /** Relative file paths touched by this commit */
  files: string[];
}

export interface AgentResult {
  status: AgentResultStatus;
  /** List of relative paths that were modified (single-repo: string[], multi-repo: Record<repoKey, string[]>) */
  modifiedFiles: string[] | Record<string, string[]>;
  /** Commits created by the agent. When non-empty, host skips its own commit step. */
  commits?: CommitDescriptor[] | undefined;
  /** Human-readable summary of changes (LLM prose output, audit trail) */
  summary: string;
  /** Raw agent output for audit trail */
  agentLogs: string;
  /** Structured agent log events captured from the agent worker */
  agentEvents?: AgentLogEvent[] | undefined;
  /** Gerrit Change-Id used by the agent when it pushed the change */
  externalChangeId?: ExternalChangeId | undefined;
  /** Commit SHA produced by the agent for the submitted patchset */
  commitSha?: string | undefined;
  metadata: Record<string, unknown>;
}

export interface AgentCycleResult extends Omit<AgentResult, "status"> {
  status: AgentResultStatus | "running";
}

export interface AdapterContainerSpec {
  /** Container image used to run the adapter workload */
  image: string;
  /** Environment variables to inject into the container */
  env: Record<string, string>;
  /** Command executed in the container */
  command: string[];
  /** Written to home volume as `user-prompt.txt`; sets `USER_PROMPT_FILE` in container env. */
  userPromptContent?: string | undefined;
  /**
   * Network egress the agent requires (inference / auth). The OpenShell runtime
   * is deny-by-default; the runner opens these hosts (port 443) scoped to the
   * listed binaries after the sandbox starts, so the agent's CLI can reach the
   * model API. Omitted for runtimes that do not enforce egress policy.
   */
  egress?: AgentEgressSpec | undefined;
}

/** Network egress an agent needs: allowed hosts + the executables permitted to use them. */
export interface AgentEgressSpec {
  /** Hostnames the agent must reach on port 443 (e.g. `api.githubcopilot.com`). */
  hosts: string[];
  /** Absolute paths of the executables permitted to use the egress. */
  binaries: string[];
}

/** AI engine adapter interface. Host owns clone, commit, and push. */
export interface AgentAdapter {
  readonly name: string;
  buildContainerSpec(context: TaskContext, authEnv?: Record<string, string>): AdapterContainerSpec;
  execute(context: TaskContext): Promise<AgentResult>;
}

/**
 * Optional interface for adapters that need post-construction wiring.
 * Implementing `configure` moves adapter-specific setup out of the bootstrap
 * and into the adapter itself; `index.ts` only needs to duck-check for it.
 */
export interface ConfigurableAdapter extends AgentAdapter {
  configure(deps: { store: PromptStore; runner: WorkspaceRunner }): void;
}

// ─── Workspace interfaces ─────────────────────────────────────────────────────

export interface WorkspaceHandle {
  taskId: TaskId;
  containerId: string;
  /** In-container path (always /sandbox for the OpenShell sandbox) */
  hostWorkspacePath: string;
}

export type ValidationStatus = "passed" | "failed" | "skipped";

export interface ValidationResult {
  status: ValidationStatus;
  testOutput: string;
  lintOutput: string;
  durationMs: number;
}

export interface CloneResult {
  success: boolean;
  localPath: string;
  error?: string;
}

/**
 * Repository-relative directory receiving review attachments. It sits inside
 * `.git` so it stays out of the working tree while remaining readable by review
 * agents restricted to the repository directory.
 */
export const REVIEW_ATTACHMENT_DIR = ".git/ve-review";

/** File written to {@link REVIEW_ATTACHMENT_DIR} before the review agent runs. */
export interface ReviewAttachment {
  /** Plain file name (no directory separators). */
  fileName: string;
  content: string;
}

/** Input for running the review agent container. Workspace must be pre-cloned and patched. */
export interface ReviewWorkspaceInput {
  /** Owning VE project, used to attribute runtime audit events. */
  projectId?: ProjectId | undefined;
  /** Agent-owned review execution strategy. */
  reviewStrategy: ReviewStrategy;
  /** Change-Id (opaque string, e.g. "Iabc123..." for Gerrit, PR node id for GitHub) */
  changeId: ExternalChangeId;
  /** Provider-specific numeric change identifier (e.g. Gerrit change number, PR number) */
  revisionNumber: number;
  /** Provider-specific patchset/revision version number (e.g. Gerrit patchset, GitHub review round) */
  patchset: number;
  /** Trusted target branch from the review provider, required by Git history tools. */
  targetBranch?: string | undefined;
  /** Repository name as understood by the review provider (e.g. Gerrit project, GitHub repo) */
  repositoryName: string;
  /** The user prompt (diff + instructions) to send to the agent */
  prompt: string;
  /** Files the prompt references, written to {@link REVIEW_ATTACHMENT_DIR} in the repository. */
  attachments?: ReviewAttachment[] | undefined;
  /** System prompt passed as SYSTEM_PROMPT env var to the review container */
  systemPrompt: string;
  /** Immutable integration-owned JSON Schema for the structured review result. */
  reviewOutputSchema?: Record<string, unknown> | undefined;
  /** Authentication token for the agent integration (e.g. GitHub token for Copilot) */
  agentToken: string;
  /** Model override for the agent */
  model?: string | undefined;
  /** Opaque provider-owned execution settings validated by the selected adapter. */
  providerOptions?: Record<string, unknown> | undefined;
  /** Container image (defaults to agentContainerImage from codegen config) */
  containerImage?: string | undefined;
  /** Remote skills fetched by the worker before opening the agent session. */
  skillSourcesJson?: string | undefined;
  /** Cancels the in-flight sandbox lifecycle when the review deadline expires. */
  abortSignal?: AbortSignal | undefined;
  /** Admin-registered MCP servers this run may call, limited to their allowed tools. */
  mcpServers?: ResolvedMcpServer[] | undefined;
  /** Agent-owned code-intelligence tools prepared in the sandbox before the session. */
  reviewCodeTools?: readonly ReviewCodeTool[] | undefined;
  /** The host wrote `ve-review-context/system.json`; enables the agent's system evidence tools. */
  systemContext?: boolean | undefined;

  // ── Aider (agent_execution) ────────────────────────────────────────────────
  /** Aider LLM backend selector (openai | anthropic | ollama | openrouter | deepseek | openai_compat). */
  aiderBackend?: string | undefined;
  /** Decrypted runtime API key for the selected Aider backend. */
  aiderApiKey?: string | undefined;
  /** Custom API base URL (required for `openai_compat`; optional override for `ollama`). */
  aiderApiBase?: string | undefined;

  // ── Goose (agent_execution) ────────────────────────────────────────────────
  /** Goose LLM provider selector (anthropic | openai | openrouter | ollama | deepseek | groq | gemini | azure_openai | bedrock | perplexity | mistral | xai | cerebras | openai_compat). */
  gooseProvider?: string | undefined;
  /** Decrypted runtime API key for the selected Goose provider. */
  gooseApiKey?: string | undefined;
  /** Custom API base URL (required for `openai_compat`; optional override for `ollama`). */
  gooseApiBase?: string | undefined;

  // ── OpenCode (agent_execution) ─────────────────────────────────────────────
  /** OpenCode LLM provider selector (same set as Goose's). */
  openCodeProvider?: string | undefined;
  /** API key for the selected OpenCode provider (plaintext at rest, like `agentToken`). */
  openCodeApiKey?: string | undefined;
  /** Custom API base URL (required for `openai_compat`; optional override for `ollama`). */
  openCodeApiBase?: string | undefined;
}
export interface WorkspaceFetchOptions {
  remoteUrl: string;
  ref: string;
  subPath: string;
  /** Shallow fetch depth; omit for a full fetch. */
  depth?: number | undefined;
  sshKeyPath?: string | null | undefined;
  sshKnownHostsPath?: string | null | undefined;
  signal?: AbortSignal | undefined;
}

export interface PatchsetCheckoutOptions {
  /** VCS base URL (used to build the remote fetch URL) */
  vcsBaseUrl: string;
  /** Provider-specific numeric change identifier (e.g. Gerrit change number, PR number) */
  revisionNumber: number;
  /** Patchset/revision number to check out */
  patchset: number;
  /** Optional SSH key path; uses default git credential chain if absent */
  sshKeyPath?: string | undefined;
  /** Path to an agent identity `.pub` file for identity pinning. Only used when sshKeyPath is absent. */
  sshAgentPubKeyPath?: string | undefined;
  /** Path to a known_hosts file. When set, SSH uses strict host key verification. */
  sshKnownHostsPath?: string | undefined;
  /** Gerrit SSH host (for SSH fetch; falls back to HTTP if absent) */
  sshHost?: string | undefined;
  /** Gerrit SSH port (default 29418) */
  sshPort?: number | undefined;
  /** Gerrit SSH user */
  sshUser?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface WorkspaceRunner {
  /** Create a fresh ephemeral workspace directory/container for the agent */
  createWorkspace(taskId: TaskId, signal?: AbortSignal): Promise<WorkspaceHandle>;
  /** Clone repository into the workspace — runs inside a helper container */
  cloneRepo(
    handle: WorkspaceHandle,
    repoUrl: string,
    branch: string,
    sshKeyPath?: string,
    sshKnownHostsPath?: string
  ): Promise<CloneResult>;
  /**
   * Clone every push target sorted by `commitOrder`, then run `postCloneScript`.
   * Per-target failures are logged but non-fatal; only root clone failure is hard.
   */
  prepareProjectWorkspace?(
    handle: WorkspaceHandle,
    pushTargets: ProjectPushTargetRecord[],
    postCloneScript?: string,
    sshKnownHostsPath?: string,
    signal?: AbortSignal,
    /** `historyDepth`: commits of history to clone for the root target (default 1). */
    options?: { historyDepth?: number | undefined },
  ): Promise<CloneResult>;
  /** Fetch and checkout a prior patchset ref as detached HEAD. */
  applyPriorPatchset?(
    handle: WorkspaceHandle,
    opts: PatchsetCheckoutOptions
  ): Promise<void>;
  /** Fetch a prior patchset ref and cherry-pick it on top of the current HEAD. */
  cherryPickPriorPatchset?(
    handle: WorkspaceHandle,
    opts: PatchsetCheckoutOptions
  ): Promise<void>;
  /** Run the review agent container against the cloned+patched workspace. */
  runReviewInDocker?(
    handle: WorkspaceHandle,
    input: ReviewWorkspaceInput & { agentAdapter: AgentAdapter },
    callbacks?: { onStderrChunk?: ((chunk: string) => void) | undefined },
  ): Promise<{ rawOutput: string }>;
  /**
   * Copy a prepared review workspace into a new workspace with its own
   * sandbox, without contacting any remote. Review attachments are not
   * copied. Used by deep review to run several stages from one checkout.
   */
  forkReviewWorkspace?(seed: WorkspaceHandle, signal?: AbortSignal): Promise<WorkspaceHandle>;
  /** Spawn the adapter container and return raw stdout/stderr. Used by ConfigurableAdapter.configure. */
  runAgentInDocker?(
    adapter: AgentAdapter,
    context: TaskContext,
    authEnv?: Record<string, string>,
    callbacks?: { onStdoutChunk?: ((chunk: string) => void) | undefined; onStderrChunk?: ((chunk: string) => void) | undefined }
  ): Promise<{ stdout: string; stderr: string }>;
  /** Run agent adapter inside the ephemeral execution context. */
  runAgent(handle: WorkspaceHandle, context: TaskContext, adapter?: AgentAdapter): Promise<AgentResult>;
  /**
   * Repository sub-paths the runner cloned itself and whose Git metadata it
   * rebuilt from host-trusted data. Callers that run host-side Git with push
   * credentials must restrict themselves to these paths.
   */
  listTrustedRepoPaths?(handle: WorkspaceHandle): string[];
  /** Run a git command in the workspace volume; returns stdout or throws. */
  execGitInVolume?(
    handle: WorkspaceHandle,
    args: string[],
    subPath?: string,
    signal?: AbortSignal,
  ): Promise<string>;
  /**
   * Fetch `ref` from `remoteUrl` into `FETCH_HEAD` of the clone at `subPath`, with the clone
   * credentials (the clone's `origin` carries none).
   */
  fetchRefInVolume?(handle: WorkspaceHandle, options: WorkspaceFetchOptions): Promise<void>;
  /** Destroy workspace/container — always call in finally block */
  destroyWorkspace(handle: WorkspaceHandle): Promise<void>;
}

// ─── Review system interfaces (system-agnostic) ─────────────────────────────

export type ReviewChangeStatus = "OPEN" | "MERGED" | "ABANDONED";

export interface ReviewChangeRef {
  changeId: ExternalChangeId;
  changeNumber: number;
  patchsetNumber: number;
  url: string;
}

export interface ReviewComment {
  id: string;
  author: string;
  message: string;
  reviewSystem?: ReviewSystem | undefined;
  filePath?: string | undefined;
  line?: number | undefined;
  unresolved: boolean;
  patchset: number;
  updatedAt: Date;
}

/** System-agnostic interface for interacting with a code review system. */
export interface ReviewConnector {
  /**
   * Optional: fetch failed CI check runs (e.g. GitHub Actions) for a change and return them
   * as ReviewComment objects for deduplication and agent feedback. Implementations should
   * return comments with `id` prefixed `"ci-run-{runId}"` for stable deduplication.
   */
  getCICheckFailures?(changeId: ExternalChangeId): Promise<ReviewComment[]>;
  /** Resolve a change reference from a known Change-Id or MR IID */
  getChange(changeId: ExternalChangeId): Promise<ReviewChangeRef>;

  getChangeStatus(changeId: ExternalChangeId): Promise<ReviewChangeStatus>;

  getUnresolvedComments(
    changeId: ExternalChangeId,
    sincePatchset?: number
  ): Promise<ReviewComment[]>;

  addChangeComment(changeId: ExternalChangeId, message: string): Promise<void>;

  /** Resolve comment threads that have been addressed */
  resolveComments(changeId: ExternalChangeId, comments: ReviewComment[]): Promise<void>;
}

/**
 * Union of all runtime plugin instance types stored in `PluginManager`.
 * Excludes `ReviewProvider` (created per-cycle) and `VcsConnector` (managed by `VcsFactory`).
 */
export type PluginInstance = TicketConnector | ReviewConnector | AgentAdapter;

// ─── Code Review (Reviewer-side) interfaces ───────────────────────────────────

/** Severity from the review agent, normalized by the provider output contract. */
export type ReviewSeverity = string;

/** A single inline comment to post on a specific file/line of a change. */
export interface InlineReviewComment {
  /** Path of the file relative to the repository root */
  file: string;
  /** 1-based line number in the patchset (target line). 0 means file-level comment. */
  line: number;
  /** Comment body */
  message: string;
  /** Severity used to compute the overall vote */
  severity: ReviewSeverity;
}

/** Status of a single file in a change diff. */
export type ReviewFileStatus = "added" | "modified" | "deleted" | "renamed";

export interface ReviewDiffFile {
  /** Path of the file in the new revision (or old path for deletes) */
  path: string;
  /** Status of this file in the change */
  status: ReviewFileStatus;
  /** Unified diff hunk text for this file (may be empty for binary files) */
  patch: string;
}

export interface ReviewChangeDiff {
  changeId: ExternalChangeId;
  patchset: number;
  files: ReviewDiffFile[];
  /** Set when `files` is a two-parent merge diffed against the automatic merge of its parents. */
  merge?: ReviewMergeContext | undefined;
}

export interface ReviewMergeContext {
  /** First parent (target-branch side), then the merged parent. */
  parents: [string, string];
  /** Commits brought in by the merged parent, oldest first; reviewed in their own changes. */
  mergedCommits: ReviewMergedCommit[];
  /** Provider-authoritative paths that accept inline comments; empty means none. */
  commentableFiles: string[];
}

export interface ReviewMergedCommit {
  sha: string;
  subject: string;
}

export interface ReviewChangeDetails {
  changeId: ExternalChangeId;
  changeNumber: number;
  subject: string;
  description: string;
  ownerAccountId: string;
  /** Provider-native owner username when available (used by Gerrit self-review guards). */
  ownerUsername?: string | undefined;
  currentPatchset: number;
  /** Actual head revision when the provider exposes it (patchset numbers are not commit SHAs). */
  headSha?: string | undefined;
  status: ReviewChangeStatus;
  project: string;
  targetBranch: string;
  url: string;
}

/** Structured result returned by the review agent. */
export interface ReviewAgentResult {
  comments: InlineReviewComment[];
  /** High-level summary posted alongside the inline comments */
  summary: string;
  /** Concise description of the change, required by hosted GitHub/GitLab reviews. */
  changeOverview?: string | undefined;
  /** One actionable next step for a negative hosted review; empty for other decisions. */
  requiredAction?: string | undefined;
  /** Explicit reassessment of previous findings on the current revision. */
  priorFindingAssessments?: PriorFindingAssessment[] | undefined;
  /** Existing external threads independently confirmed by deep-review consolidation. */
  existingThreadFindings?: Array<{ threadId: string; severity: "error" | "warning" | "info" }> | undefined;
  /** Provider-neutral review decision: negative, neutral, or positive. */
  score: -1 | 0 | 1;
  /** Replies to existing human discussion threads (empty when none). */
  replies: ThreadReply[];
}

export interface PriorFindingAssessment {
  findingId: number;
  status: "still_present" | "fixed" | "uncertain";
  evidence: string;
}

/** A single comment inside a discussion thread on a change. */
export interface ReviewDiscussionComment {
  /** Display name or username of the comment author. */
  author: string;
  /** Comment body. */
  message: string;
  /** Provider permalink, when available. */
  url?: string;
  /** True when authored by VE itself (the reviewing account). */
  isOwn: boolean;
}

/**
 * A human discussion thread on a change, surfaced to the review agent so it can
 * reply. Integration-agnostic: `threadId` is whatever opaque token the provider
 * needs to post a reply (Gerrit comment id, GitLab discussion id, GitHub review
 * thread node id).
 */
export interface ReviewDiscussionThread {
  /** Opaque provider token used to post a reply to this thread. */
  threadId: string;
  /** File path the thread is anchored to, or null for change-level discussion. */
  file: string | null;
  /** 1-based line number, or null when not line-anchored. */
  line: number | null;
  /** Whether the thread is marked resolved on the provider. */
  resolved: boolean;
  /** Ordered comments in the thread (oldest first). */
  comments: ReviewDiscussionComment[];
}

/** A reply the agent wants to post to an existing discussion thread. */
export interface ThreadReply {
  /** The `threadId` of the thread being replied to. */
  threadId: string;
  /** Reply body. */
  message: string;
}

/** A persisted record of an inline review comment VE has already posted on a change. */
/** A finding VE posted on one of a project's reviews, with what later reviews made of it. */
export interface ReviewFindingOutcome {
  message: string;
  /** A later review cycle ran on the change after the finding was posted. */
  assessed: boolean;
  /** VE verified the finding fixed. */
  fixed: boolean;
}

export interface PostedReviewComment {
  id: number;
  taskId: TaskId;
  changeId: ExternalChangeId;
  /** Stable content hash (see review/commentHash.ts). */
  commentHash: string;
  file: string;
  line: number;
  message: string;
  severity: string;
  /** Provider-side thread/comment id captured for later resolution. */
  providerThreadId: string | null;
  providerCommentUrl: string | null;
  disposition: "unknown" | "inline" | "folded";
  resolved: boolean;
  createdAt: Date;
}

/** Input shape for recording a freshly-posted review comment. */
export interface PostedReviewCommentInput {
  commentHash: string;
  file: string;
  line: number;
  message: string;
  severity: string;
  providerThreadId?: string | null | undefined;
  providerCommentUrl?: string | null | undefined;
  disposition?: "inline" | "folded" | undefined;
}

export interface PublishedReviewFinding {
  comment: InlineReviewComment;
  /** Link to the posted inline comment; null for a finding folded into the overview. */
  url: string | null;
  providerThreadId: string | null;
  disposition: "inline" | "folded";
}

export interface ReviewOverviewPublication {
  details: ReviewChangeDetails;
  summary: string;
  changeOverview: string;
  requiredAction: string;
  score: -1 | 0 | 1;
  /** New findings eligible for inline publication on this pass. */
  comments: InlineReviewComment[];
  /** Findings deliberately folded by the orchestrator's volume/severity gate. */
  folded: InlineReviewComment[];
  /** Old findings explicitly verified as still present on this revision. */
  previous: Array<{ comment: InlineReviewComment; url: string | null }>;
  reReview: boolean;
  fixedCount?: number | undefined;
  /** Persist a remote publication identity as soon as it is allocated. */
  onPublicationCreated?: ((remoteId: string) => Promise<void>) | undefined;
  /** Persist each successfully published finding before moving to the next effect. */
  onFindingPosted?: ((finding: PublishedReviewFinding) => Promise<void>) | undefined;
}

export interface ReviewOverviewPublicationResult {
  findings: PublishedReviewFinding[];
  remoteId: string | null;
  /** True when a negative GitLab verdict did not create a native merge block. */
  advisoryOnly: boolean;
}

/** Input shape for recording a reply VE posted to a human discussion thread. */
export interface ThreadReplyRecordInput {
  /** Opaque provider thread token the reply was posted to. */
  threadId: string;
  /** Dedup hash of thread id + answered human message (see computeThreadReplyHash). */
  handledCommentHash: string;
  /** The reply body VE posted. */
  replyMessage: string;
}

/**
 * System-agnostic interface for VE acting as a code reviewer.
 * Counterpart to ReviewConnector (used when VE is the change author).
 */
export interface ReviewProvider {
  /** Stable label identifying the underlying system (e.g. "gerrit"). */
  readonly kind: string;

  /** Fetch full details for one change (current patchset, owner, status). */
  getChangeDetails(changeId: ExternalChangeId, signal?: AbortSignal): Promise<ReviewChangeDetails>;

  /** Fetch the diff for a specific patchset (defaults to current). */
  getChangeDiff(changeId: ExternalChangeId, patchset?: number, signal?: AbortSignal): Promise<ReviewChangeDiff>;

  /**
   * Fetch the diff between two patchsets of the same change (`fromPatchset` →
   * `toPatchset`). Used on a re-review to surface "what changed since my last
   * review". Optional — providers that cannot compute an inter-patchset diff
   * omit it and the orchestrator falls back to the full diff only.
   */
  getInterPatchsetDiff?(
    details: ReviewChangeDetails,
    fromPatchset: number,
    toPatchset: number,
    signal?: AbortSignal,
  ): Promise<ReviewChangeDiff>;

  /**
   * Post inline comments and a summary on the given revision.
   *
   * `allowedFiles`, when provided, restricts the comments actually submitted to
   * files present in the patchset diff. Comments referencing files outside this
   * set are dropped and logged. This guards against the underlying API (e.g.
   * Gerrit `review --json`) rejecting the whole batch on a single unknown path.
   */
  postReviewComments(
    changeId: ExternalChangeId,
    revision: number,
    comments: InlineReviewComment[],
    summary: string,
    allowedFiles?: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<void>;

  /**
  * Post inline comments + a normalized review decision atomically. Providers
  * translate -1/0/+1 to their native review action.
   *
   * `allowedFiles` semantics are the same as on `postReviewComments`. If all
   * comments are filtered out, the vote and summary are still submitted.
   */
  postReviewWithComments?(
    changeId: ExternalChangeId,
    revision: number,
    comments: InlineReviewComment[],
    summary: string,
    score: -1 | 0 | 1,
    allowedFiles?: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<void>;

  /** Post a linked GitHub/GitLab overview; Gerrit keeps its original posting contract. */
  postReviewOverview?(
    changeId: ExternalChangeId,
    revision: number,
    publication: ReviewOverviewPublication,
    signal?: AbortSignal,
  ): Promise<ReviewOverviewPublicationResult>;

  /** Apply a normalized review decision (-1, 0, or +1). */
  vote(
    changeId: ExternalChangeId,
    revision: number,
    score: number,
    message?: string,
    signal?: AbortSignal,
  ): Promise<void>;

  /**
   * Returns true if VE is an active reviewer on an OPEN change (self-review guard included).
   * Optional — omitting falls back to unconditional review creation.
   */
  isReviewer?(changeId: ExternalChangeId, signal?: AbortSignal): Promise<boolean>;

  /** Ensure VE is present as a reviewer without removing existing reviewers. */
  ensureReviewerAssignment?(changeId: ExternalChangeId, signal?: AbortSignal): Promise<boolean>;

  /**
   * Returns true when the VE reviewer account has already posted a review
   * (vote and/or summary/comments) against the CURRENT patchset/revision of
   * this change on the review server.
   *
   * This is the authoritative *cross-instance* duplicate-review signal: VE's
   * local dedup state (task rows, posted_review_comments) is empty on a fresh
   * instance, so this lets an automatic trigger (stream backfill, polling-loop
   * discovery, webhook re-delivery) skip a change a previous instance already
   * reviewed. Only the current patchset counts — a newer patchset returns false
   * so it is still reviewed. Manual triggers (`StartReviewInput.force`) bypass
   * this guard.
   *
   * Optional — providers that cannot determine this reliably omit it, in which
   * case the review proceeds (no skip).
   */
  hasReviewedCurrentPatchset?(changeId: ExternalChangeId): Promise<boolean>;

  /**
   * Fetch open discussion threads on the change so the review agent can reply.
   * Optional — providers that do not support thread fetching omit it, and the
   * orchestrator simply skips the reply flow.
   */
  getDiscussionThreads?(changeId: ExternalChangeId, signal?: AbortSignal): Promise<ReviewDiscussionThread[]>;

  /**
   * Post a reply to an existing discussion thread identified by `threadId`.
   * Optional — paired with `getDiscussionThreads`.
   */
  postThreadReply?(
    changeId: ExternalChangeId,
    revision: number,
    threadId: string,
    message: string,
    signal?: AbortSignal,
  ): Promise<void>;
}

// ─── Ticket interfaces ─────────────────────────────────────────────────────────

export interface Ticket {
  id: TicketId;
  subject: string;
  description: string;
  status: string;
  assigneeId: number;
  projectId: number;
  customFields: Record<string, string>;
  /** Web URL to the ticket (populated by connectors that know the URL, e.g. GitLab) */
  webUrl?: string;
}

export interface AssignedTicketQueryOptions {
  /** Project key (Redmine identifier or GitLab project path) to filter assigned tickets. */
  projectKey?: string | undefined;
}

export interface TicketConnector {
  /** Poll for tickets assigned to the virtual-engineer user */
  getAssignedTickets(opts?: AssignedTicketQueryOptions): Promise<Ticket[]>;
  getTicket(ticketId: TicketId): Promise<Ticket>;
  addNote(ticketId: TicketId, note: string, isPrivate?: boolean): Promise<void>;
  transitionStatus(ticketId: TicketId, targetStatusId: number): Promise<void>;
  /** Transition to the "in progress" workflow state (semantics owned by the connector). */
  transitionToInProgress(ticketId: TicketId): Promise<void>;
  /** Transition to the "in review" workflow state (semantics owned by the connector). */
  transitionToInReview(ticketId: TicketId): Promise<void>;
  closeTicket(ticketId: TicketId, closingNote: string): Promise<void>;
  /** Return the source label for this connector (e.g., 'redmine', 'gitlab') */
  getSourceLabel(): string;
}

// ─── HTTP connector base error ───────────────────────────────────────────────

/** Shared base for HTTP-based connector failures (ticket and review systems). */
export class ApiHttpError extends Error {
  public readonly url: string;
  public readonly body: string;

  constructor(
    public readonly statusCode: number,
    url: string,
    body: string
  ) {
    const safeUrl = sanitizeErrorDetail(url, 1000);
    const safeBody = sanitizeErrorDetail(body, 500, "");
    super(`API error ${statusCode} on ${safeUrl}: ${safeBody}`);
    this.url = safeUrl;
    this.body = safeBody;
    this.name = "ApiHttpError";
  }
}

// ─── Ticket connector error types ────────────────────────────────────────────

/** Base error for ticket-connector HTTP failures. */
export class TicketApiError extends ApiHttpError {
  constructor(
    statusCode: number,
    url: string,
    body: string
  ) {
    super(statusCode, url, body);
    this.message = `Ticket API error ${statusCode} on ${this.url}: ${this.body}`;
    this.name = "TicketApiError";
  }
}

/** Raised when a ticket resource returns HTTP 404. */
export class TicketNotFoundError extends TicketApiError {
  constructor(statusCode: number, url: string, body: string) {
    super(statusCode, url, body);
    this.name = "TicketNotFoundError";
  }
}

// ─── Review connector error types ────────────────────────────────────────────

/** Base error for review-connector HTTP failures. */
export class ReviewApiError extends ApiHttpError {
  constructor(
    statusCode: number,
    url: string,
    body: string
  ) {
    super(statusCode, url, body);
    this.message = `Review API error ${statusCode} on ${this.url}: ${this.body}`;
    this.name = "ReviewApiError";
  }
}

/** Raised when a review resource returns HTTP 404. */
export class ReviewNotFoundError extends ReviewApiError {
  constructor(statusCode: number, url: string, body: string) {
    super(statusCode, url, body);
    this.name = "ReviewNotFoundError";
  }
}

// ─── State Store interfaces ───────────────────────────────────────────────────

export interface AgentCycle {
  id: number;
  taskId: TaskId;
  cycleNumber: number;
  result: AgentCycleResult;
  validationResult: ValidationResult | null;
  createdAt: Date;
  /** Provider token usage and, when available, GitHub-computed execution cost. */
  cost?: CycleCost;
}

export interface ReviewVoteCounts {
  plus2: number;
  plus1: number;
  minus1: number;
  minus2: number;
}

export interface ReviewVoteOptions {
  before?: Date | undefined;
  inclusiveSince?: boolean | undefined;
}

/** Aggregated token usage across a single agent cycle. */
export interface CycleCostTokens {
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
}

export interface CycleSummaryOptions {
  since?: Date | undefined;
  before?: Date | undefined;
  projectId?: ProjectId | undefined;
  projectIds?: readonly ProjectId[] | undefined;
}

/**
 * Per-cycle provider usage derived from normalized `assistant.usage` events.
 * Copilot additionally reports cost per LLM request via
 * `copilotUsage.totalNanoAiu`; `computeCycleCost` deduplicates repeated
 * emissions of a request and sums distinct requests.
 */
export interface CycleCost {
  /** True when GitHub-computed cost (nano-AIU) was present in the usage events. */
  priced: boolean;
  /** Total cost in GitHub AI credits (1 credit = $0.01 USD). */
  aiCredits: number;
  /** Total cost in USD. */
  usd: number;
  /** Summed premium-request cost (model multiplier) across distinct requests; 0 when unavailable. */
  premiumRequests: number;
  /** Aggregated token usage across the cycle. */
  tokens: CycleCostTokens;
  /** Model id resolved from the usage events, or null. */
  modelId: string | null;
}

/** Per-project (or unassigned) slice of an aggregated cost summary. */
export interface CostSummaryProject {
  /** Project id, or null for cycles whose task has no project (orphaned/legacy). */
  projectId: string | null;
  /** Project name, or null when the project no longer exists or is unassigned. */
  projectName: string | null;
  /** Workflow outcome bucket for the task owning these cycles. */
  workflowBucket: TaskWorkflowBucket;
  /** Total USD across the project's agent cycles in the period. */
  usd: number;
  /** Total GitHub AI credits across the project's agent cycles in the period. */
  aiCredits: number;
  /** Total premium-request multiplier across the period. */
  premiumRequests: number;
  /** Number of agent cycles (runs) counted for the project in the period. */
  runCount: number;
  /** Summed token usage across the project's agent cycles in the period. */
  tokens: CycleCostTokens;
  /**
   * Cycles whose provider reported any token usage. Always `<= runCount`; the
   * difference is cycles whose engine reports no usage at all (e.g. Cursor), so
   * a zero token total can be told apart from an unmeasured one.
   */
  runCountWithTokens: number;
}

/**
 * Aggregated execution cost across all agent cycles, broken down per project and
 * totalled instance-wide. Cycles without a recorded cost snapshot are recomputed
 * from their captured event log so historical runs are still accounted for.
 */
export interface CostSummary {
  /** Instance-wide total USD over the period. */
  totalUsd: number;
  /** Instance-wide total GitHub AI credits over the period. */
  totalAiCredits: number;
  /** Instance-wide total premium-request multiplier over the period. */
  totalPremiumRequests: number;
  /** Instance-wide total number of agent cycles (runs) over the period. */
  totalRuns: number;
  /** Instance-wide summed token usage over the period. */
  totalTokens: CycleCostTokens;
  /** Instance-wide count of cycles whose provider reported any token usage. */
  totalRunsWithTokens: number;
  /** Per-project breakdown, sorted by descending USD. */
  perProject: CostSummaryProject[];
  /** Inclusive lower bound of the period in epoch seconds, or null for all-time. */
  sinceEpochSeconds: number | null;
}

export interface ProjectStatisticsBucketCounts {
  active: number;
  watching: number;
  done: number;
  failed: number;
}

export interface ProjectStatisticsCurrent {
  taskCount: number;
  byState: Record<TaskState, number>;
  byBucket: ProjectStatisticsBucketCounts;
}

export interface ProjectStatisticsPeriod {
  tasksCreated: number;
  terminalTasks: number;
  terminalByState: Record<TaskState, number>;
  terminalByBucket: ProjectStatisticsBucketCounts;
}

export interface ProjectStatisticsValidation {
  samples: number;
  passed: number;
  failed: number;
  skipped: number;
}

export interface ProjectStatisticsExecution {
  cycles: number;
  tasksWithCycles: number;
  retryTasks: number;
  averageCyclesPerTask: number | null;
  validation: ProjectStatisticsValidation;
}

export type ProjectStatisticsCostBucket = Omit<CostSummaryProject, "projectId" | "projectName">;

export interface ProjectStatisticsCost {
  totalUsd: number;
  totalAiCredits: number;
  totalPremiumRequests: number;
  totalRuns: number;
  totalTokens: CycleCostTokens;
  totalRunsWithTokens: number;
  byBucket: ProjectStatisticsCostBucket[];
}

export interface ProjectStatisticsTiming {
  samples: number;
  averageSeconds: number | null;
  medianSeconds: number | null;
}

export interface ProjectStatistics {
  projectId: ProjectId;
  sinceEpochSeconds: number | null;
  current: ProjectStatisticsCurrent;
  period: ProjectStatisticsPeriod;
  execution: ProjectStatisticsExecution;
  cost: ProjectStatisticsCost;
  models: ModelUsageEntry[];
  timing: ProjectStatisticsTiming;
  liveConcurrency: { active: number } | null;
}

/** Run-count and cost for a single model. */
export interface ModelUsageEntry {
  /** Model id, or null when the model could not be resolved from the cycle. */
  modelId: string | null;
  /** Workflow outcome bucket for the task owning these cycles. */
  workflowBucket: TaskWorkflowBucket;
  /** Number of agent cycles (runs) executed with this model in the period. */
  runCount: number;
  /** Total USD attributed to this model in the period. */
  usd: number;
  /** Summed token usage attributed to this model in the period. */
  tokens: CycleCostTokens;
  /** Cycles on this model whose provider reported any token usage. */
  runCountWithTokens: number;
}

/** Per-project model distribution slice. */
export interface ModelUsageProject {
  /** Project id, or null for cycles whose task has no project. */
  projectId: string | null;
  /** Project name, or null when unassigned / deleted. */
  projectName: string | null;
  /** Workflow outcome bucket for the task owning these cycles. */
  workflowBucket: TaskWorkflowBucket;
  /** Models used by the project, sorted by descending run count. */
  models: ModelUsageEntry[];
}

/**
 * Distribution of AI models across agent cycles, both globally and per project,
 * by run count and by cost. Cycles whose model was not recorded in a snapshot
 * are recomputed from their captured event log so historical runs are included.
 */
export interface ModelUsageSummary {
  /** Global model distribution, sorted by descending run count. */
  byModel: ModelUsageEntry[];
  /** Per-project model distribution. */
  perProject: ModelUsageProject[];
  /** Instance-wide total number of agent cycles (runs) over the period. */
  totalRuns: number;
  /** Instance-wide total USD over the period. */
  totalUsd: number;
  /** Instance-wide summed token usage over the period. */
  totalTokens: CycleCostTokens;
  /** Inclusive lower bound of the period in epoch seconds, or null for all-time. */
  sinceEpochSeconds: number | null;
}

export type PromptType = "system" | "instructions";

export interface Prompt {
  id: string;
  label: string;
  content: string;
  /** Role in the agent session. The user prompt is built dynamically from the ticket or review. */
  promptType: PromptType;
  ownerUserId?: string | null;
  updatedAt: Date;
}

export interface PromptStore {
  getPrompts(): Promise<Prompt[]>;
  getPrompt(id: string): Promise<Prompt | null>;
  upsertPrompt(id: string, content: string): Promise<Prompt>;
  /** Create a prompt with an opaque id. Labels may be reused; empty labels are rejected. */
  createPrompt(label: string, content: string, promptType: PromptType, ownerUserId?: string | null): Promise<Prompt>;
  /** Delete a prompt. Rejects if not found (404) or if it is built in (403). */
  deletePrompt(id: string): Promise<void>;
}

export interface StateStore {
  // Task management
  createTask(
    taskId: TaskId,
    ticketId: TicketId,
    ticketTitle?: string,
    ticketDescription?: string,
    ticketSourceLabel?: string,
    ticketUrl?: string,
    displayId?: string,
    ticketSource?: { integrationId: string; ticketProjectKey: string },
    projectId?: ProjectId
  ): Promise<Task>;

  /** Create a code-review task (taskType="code-review", initial state=REVIEW_PENDING). */
  createReviewTask(input: {
    taskId: TaskId;
    ticketId: TicketId;
    subject: string;
    description?: string;
    sourceLabel?: string;
    changeId: ExternalChangeId;
    patchset: number;
    reviewUrl?: string;
    displayId?: string;
    projectId?: ProjectId;
  }): Promise<Task>;

  /** Record the patchset just reviewed by VE (used by re-review polling). */
  setReviewedPatchset(taskId: TaskId, patchset: number): Promise<void>;
  getTask(taskId: TaskId): Promise<Task | null>;
  getTaskByTicketId(ticketId: TicketId, projectId?: ProjectId): Promise<Task | null>;

  /** Return the single active (non-terminal) task for a ticket, optionally scoped to a project. */
  getActiveTaskByTicketId(ticketId: TicketId, projectId?: ProjectId): Promise<Task | null>;

  /**
   * Return the newest task for a ticket matching a ticket-source snapshot
   * (`ticket_source_integration_id` + `ticket_source_project_key`), regardless
   * of `project_id`. Used to catch orphaned tasks whose owning project was
   * deleted (project_id set NULL) and never re-adopted.
   */
  getLatestTaskByTicketSource(
    ticketId: TicketId,
    integrationId: string,
    ticketProjectKey: string
  ): Promise<Task | null>;
  getActiveTasks(): Promise<Task[]>;
  getAllTasks(): Promise<Task[]>;

  /** Count FAILED/ABANDONED tasks for a ticket; scoped by sourceLabel and/or project when provided. */
  getFailedAttemptCount(ticketId: TicketId, ticketSourceLabel?: string, projectId?: ProjectId): Promise<number>;

  /** Atomically transition to a new state. Idempotent if already in toState. */
  transition(
    taskId: TaskId,
    toState: TaskState,
    metadata?: Record<string, unknown>,
    expectedFromState?: TaskState,
  ): Promise<Task>;

  updateExternalChangeId(
    taskId: TaskId,
    changeId: ExternalChangeId,
    patchset: number,
    reviewUrl?: string
  ): Promise<void>;

  incrementCycle(taskId: TaskId): Promise<number>;

  /** Atomically allocate a cycle number and persist its initial result. */
  startAgentCycle(taskId: TaskId, result: AgentCycleResult): Promise<number>;

  setFailureReason(taskId: TaskId, reason: string): Promise<void>;

  /** Pause a task (writes a state_transitions row with action="pause"). */
  pauseTask(taskId: TaskId): Promise<Task>;

  /** Resume a paused task. */
  resumeTask(taskId: TaskId): Promise<Task>;

  /** Returns true if the latest state_transition has metadata.action === "pause". */
  isTaskPaused(taskId: TaskId): Promise<boolean>;

  /** Reset cycle count and transition a failed/abandoned task back to DETECTED. */
  retryTask(taskId: TaskId): Promise<Task>;

  /** Manually transition a task to ABANDONED. */
  abandonTask(taskId: TaskId): Promise<Task>;

  /**
   * Hide a terminal task from operational reads while preserving immutable
   * history (cycle costs and state transitions).
   */
  deleteTask(taskId: TaskId): Promise<void>;

  /**
   * Soft-delete a task and all siblings sharing the same ticketId or gerritChangeId.
   * Terminal siblings are hidden from operational reads while immutable history is preserved.
   */
  deleteTaskGroup(taskId: TaskId): Promise<void>;

  // Cycle audit trail
  saveAgentCycle(
    taskId: TaskId,
    cycleNumber: number,
    result: AgentCycleResult,
    validationResult?: ValidationResult
  ): Promise<void>;

  /** Update per-repo commit messages on a saved cycle (after multi-repo push). */


  getAgentCycles(taskId: TaskId): Promise<AgentCycle[]>;
  getAgentCycleEvents(taskId: TaskId, cycleNumber: number): Promise<AgentLogEvent[]>;
  /** Count numeric scores for the specified readable review task IDs. */
  getReviewVoteCounts(taskIds: TaskId[], since?: Date, options?: ReviewVoteOptions): Promise<ReviewVoteCounts>;

  /** Aggregate agent-cycle execution cost per project and instance-wide. */
  getCostSummary(options?: CycleSummaryOptions): Promise<CostSummary>;

  /** Aggregate AI-model usage distribution by run count and cost. */
  getModelUsageSummary(options?: CycleSummaryOptions): Promise<ModelUsageSummary>;

  getProjectStatistics(
    projectId: ProjectId,
    options?: { since?: Date; liveConcurrency?: number | null },
  ): Promise<ProjectStatistics>;

  getStateTransitions(taskId: TaskId): Promise<StateTransition[]>;
  /** Latest entry time into each task's current state (pause/resume rows ignored). */
  getCurrentStateEnteredAt(taskIds: TaskId[]): Promise<Map<TaskId, Date>>;

  // Comment deduplication
  getProcessedCommentIds(taskId: TaskId): Promise<Set<string>>;
  markCommentProcessed(taskId: TaskId, gerritCommentId: string): Promise<void>;

  // Posted-review-comment deduplication (VE-as-reviewer side; integration-agnostic)
  /** Hashes of every inline comment VE has already posted on this review task. */
  getPostedReviewCommentHashes(taskId: TaskId): Promise<Set<string>>;
  /** Full records of comments VE has already posted (for prompt memory + resolution). */
  getPostedReviewComments(taskId: TaskId): Promise<PostedReviewComment[]>;
  /** Record freshly-posted comments. Duplicate hashes for the task are ignored. */
  markReviewCommentsPosted(
    taskId: TaskId,
    changeId: ExternalChangeId,
    comments: PostedReviewCommentInput[]
  ): Promise<void>;
  /** Mark a previously-posted comment thread as resolved. */
  markReviewCommentResolved(id: number): Promise<void>;
  /** Outcomes of the findings VE posted on a project's reviews, newest first. */
  getReviewFindingOutcomes(projectId: string, limit?: number): Promise<ReviewFindingOutcome[]>;

  // Thread-reply deduplication (VE-as-reviewer side; integration-agnostic)
  /** Handled-message hashes for every reply VE has already posted on this task. */
  getHandledThreadReplyHashes(taskId: TaskId): Promise<Set<string>>;
  /** Record freshly-posted thread replies. Duplicate hashes for the task are ignored. */
  markThreadReplyPosted(
    taskId: TaskId,
    changeId: ExternalChangeId,
    replies: ThreadReplyRecordInput[]
  ): Promise<void>;

  // Per-repository change tracking (multi-repo tasks)
  /** Upsert a per-repo change record (Gerrit Change-Id or GitLab MR IID). */
  saveChangePerRepository(
    taskId: TaskId,
    repoKey: string,
    changeId: string,
    reviewUrl: string | null,
    status: string,
    integrationId?: string,
    reviewSystem?: string,
    commitIndex?: number,
    subjectHash?: string | null
  ): Promise<void>;

  /** Get all per-repo change records for a task. */
  getChangesForTask(taskId: TaskId): Promise<ChangePerRepository[]>;

  /** Get all per-repo change records for a batch of tasks in one query. */
  getChangesForTasks(taskIds: TaskId[]): Promise<ChangePerRepository[]>;

  /**
   * Resolve a task by gerritChangeId or change_per_repository.changeId. With
   * `repository`, an integration-scoped lookup only matches change rows (or a
   * legacy task's single push target) for that repository, case-insensitively,
   * and skips bare review-task ids, which cannot prove their repository.
   */
  findTaskByExternalChangeId(
    integrationId: string | null,
    externalChangeId: string,
    repository?: string
  ): Promise<Task | null>;

  /**
   * List all non-deleted code-review tasks with this exact change id and
   * integration in ticketSourceLabel, across every project. Terminal tasks are
   * included; lifecycle callers decide whether each task can handle the event.
   */
  findReviewTasksByExternalChangeId(integrationId: string, externalChangeId: string): Promise<Task[]>;

  /**
   * Find the most recent code-review task for a given change+project that has
   * already completed a review pass (reviewed_patchset IS NOT NULL). Used to
   * prevent duplicate reviews when an integration is deleted and recreated with
   * a new ID — the ticketId changes but the underlying change is the same.
   */
  findReviewedCodeReviewTask(changeId: string, projectId: ProjectId): Promise<Task | null>;

  /** Update status of a per-repo change record; changeId disambiguates multi-commit rows. */
  updateChangePerRepositoryStatus(
    taskId: TaskId,
    repoKey: string,
    status: string,
    changeId?: string
  ): Promise<void>;

  updateChangePerRepositoryStatusById(
    taskId: TaskId,
    changeRowId: string,
    status: string
  ): Promise<void>;

  /**
   * Mark change_per_repository rows as ORPHANED when a retry push produces
   * fewer commits than the previous cycle (commitIndex > maxCommitIndex).
   * Returns the number of rows updated.
   */
  orphanExcessChanges(
    taskId: TaskId,
    repoKey: string,
    maxCommitIndex: number
  ): Promise<number>;

  /** Phase 4: link a task to a project (for project-mode iteration). */
  setTaskProjectId(taskId: TaskId, projectId: ProjectId): Promise<void>;

  /**
   * Re-attach orphaned tasks (project_id IS NULL) whose snapshotted ticket source
   * matches (integrationId, ticketProjectKey) to `projectId`. Returns the number
   * of tasks adopted.
   */
  adoptOrphanedTasksForProject(
    projectId: ProjectId,
    integrationId: string,
    ticketProjectKey: string
  ): number;

  /** Persist the feature branch ref chosen for a task's first push. Read on resume to keep the same branch across retries. */
  setTaskPushRef(taskId: TaskId, pushRef: string): Promise<void>;

  /** Look up a project by its ID. */
  getProjectById(id: ProjectId): Promise<ProjectRecord | null>;

  /** Return whether an enabled coding project has active ticket and push integrations. */
  hasEnabledCodingProjectWithActiveIntegrations(activeIntegrationIds: readonly string[]): Promise<boolean>;

  /** Return active integrations currently required by stream-backed projects or tasks. */
  getEventStreamDemand(): Promise<EventStreamDemand>;

  /** Look up ALL VE projects whose repo inclusion list contains this repoKey for the given integration. */
  findProjectsByReviewTarget(integrationId: string, repoKey: string): Promise<ProjectRecord[]>;

  /** List all push targets for a project, sorted by commitOrder. */
  listProjectPushTargets(projectId: ProjectId): Promise<ProjectPushTargetRecord[]>;

  /** List agent records, optionally filtered by type and/or enabled status. */
  listAgents(filter?: { type?: AgentType; enabled?: boolean }): Promise<AgentRecord[]>;
}

// ─── Resource discovery types ──────────────────────────────────────

/** A ticket project discovered on a ticketing integration. */
export interface DiscoveredTicketProject {
  /** Canonical ID used by the integration (e.g. Redmine project identifier, GitLab path_with_namespace). */
  key: string;
  /** Human-readable label. */
  name: string;
  url?: string;
}

/** A repository discovered on a code-hosting integration. */
export interface DiscoveredRepository {
  /** Canonical ID (Gerrit project name, GitLab path_with_namespace). */
  key: string;
  name: string;
  cloneUrlSsh?: string;
  cloneUrlHttp?: string;
  defaultBranch?: string;
  /** Optional; populated when cheaply available. */
  branches?: string[];
  webUrl?: string;
}

/** Snapshot of resources discovered for a single integration. */
export interface DiscoveredResources {
  ticketProjects?: DiscoveredTicketProject[];
  repositories?: DiscoveredRepository[];
  /** AI model list (used by agent integrations such as Copilot). */
  models?: Array<{ id: string; name: string }> | undefined;
  /** ISO timestamp when the snapshot was produced. */
  discoveredAt: string;
}

// ─── Plugin / Integration types ───────────────────────────────────────────────

/** Identifiers for the external systems Virtual Engineer can connect to. */
export const PROVIDER_IDS = [
  "github",
  "gitlab",
  "gerrit",
  "redmine",
  "copilot",
  "claude",
  "aider",
  "goose",
  "codex",
  "gemini",
  "opencode",
  "cursor",
] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/**
 * Domain capabilities an integration can expose. A project binds an integration
 * for a specific capability via `project_integration_bindings`.
 */
export const DOMAIN_CAPABILITIES = ["issue_tracking", "code_review", "source_control", "agent_execution"] as const;
export type DomainCapability = (typeof DOMAIN_CAPABILITIES)[number];

export interface Integration {
  id: string;
  provider: ProviderId;
  name: string;
  configJson: string;
  enabled: boolean;
  ownerUserId?: string | null;
  createdAt: Date;
  updatedAt: Date;
  /** JSON snapshot of resources discovered on this integration. NULL = never discovered. */
  discoveredResourcesJson?: string | null | undefined;
  /** When the discovery snapshot was last refreshed. NULL = never. */
  discoveredAt?: Date | null | undefined;
}

export interface IntegrationReferenceDetails {
  agents: Array<{ id: string; name: string }>;
  projectBindings: Array<{ projectId: string; projectName: string; capability: DomainCapability }>;
  projectPushTargets: Array<{ projectId: string; projectName: string; repoKey: string }>;
}

export interface OAuthApp {
  provider: string;
  baseUrl: string;
  clientId: string;
  ownerUserId?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type OAuthAppInput = Omit<OAuthApp, "createdAt" | "updatedAt" | "ownerUserId"> & {
  ownerUserId?: string | null;
};

export interface OAuthAppStore {
  listOAuthApps(provider?: string): Promise<OAuthApp[]>;
  getOAuthApp(provider: string, baseUrl: string): Promise<OAuthApp | null>;
  upsertOAuthApp(app: OAuthAppInput): Promise<OAuthApp>;
  deleteOAuthApp(provider: string, baseUrl: string): Promise<void>;
}

export type IntegrationInput = Omit<Integration, "createdAt" | "updatedAt" | "ownerUserId"> & {
  ownerUserId?: string | null;
};

export interface IntegrationStore {
  getIntegrations(): Promise<Integration[]>;
  getIntegration(id: string): Promise<Integration | null>;
  upsertIntegration(integration: IntegrationInput): Promise<Integration>;
  deleteIntegration(id: string): Promise<void>;
  setIntegrationEnabled(id: string, enabled: boolean): Promise<Integration>;
  /** Count FK references across agents/projects tables; used to guard deletes with 409. */
  countIntegrationReferences(id: string): Promise<number>;
  /** List the named agents and projects that prevent an integration delete. */
  getIntegrationReferenceDetails?(id: string): Promise<IntegrationReferenceDetails>;
  /** persist a fresh resource-discovery snapshot for an integration. */
  setIntegrationDiscoveredResources?(id: string, json: string): Promise<void>;
  /** load the latest persisted snapshot (raw JSON + when). */
  getIntegrationDiscoveredResources?(id: string): Promise<{ json: string | null; at: Date | null }>;
  /** drop the persisted snapshot so a stale config no longer surfaces old resources. */
  clearIntegrationDiscoveredResources?(id: string): Promise<void>;
}
