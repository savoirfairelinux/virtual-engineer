/** Drizzle ORM table definitions for the Virtual Engineer SQLite database. All timestamps are seconds since epoch (`mode: "timestamp"`). */
import { sqliteTable, text, integer, real, index, uniqueIndex, unique, check, primaryKey } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import type { McpServerAccess, McpServerRecord } from "../domain/mcpServers.js";
import type { TaskState, ProviderId, TaskType, AgentType, ProjectType, PushTargetRole, DomainCapability, UserRole, PrincipalType, VendorComponentOrigin } from "../interfaces.js";

export const tasks = sqliteTable(
  "tasks",
  {
    taskId: text("task_id").primaryKey(),
    ticketId: text("ticket_id").notNull(),
    ticketSourceLabel: text("ticket_source_label").notNull().default("redmine"),
    ticketTitle: text("ticket_title").notNull().default(""),
    ticketDescription: text("ticket_description").notNull().default(""),
    state: text("state").$type<TaskState>().notNull().default("DETECTED"),
  /**
   * Discriminator for the task lifecycle.
   * - "code-gen": legacy ticket-driven code generation flow
   * - "code-review": VE acts as a reviewer on a change in an external review system
   */
    taskType: text("task_type").$type<TaskType>().notNull().default("code-gen"),
    gerritChangeId: text("gerrit_change_id"),
    currentPatchset: integer("current_patchset").notNull().default(0),
  /**
   * For code-review tasks: the patchset number that was last reviewed by VE.
   * Used to detect newly-uploaded patchsets and trigger re-reviews.
   */
    reviewedPatchset: integer("reviewed_patchset"),
    cycleCount: integer("cycle_count").notNull().default(0),
    failureReason: text("failure_reason"),
    ticketUrl: text("ticket_url"),
    reviewUrl: text("review_url"),
    /** Project ID — binds the task to a Project record. */
    projectId: text("project_id"),
  /**
   * Integration ID of the ticket source that produced this task (snapshot
   * taken at creation time, or backfilled before owning project deletion).
   * Used to re-attach orphaned tasks when a new project takes over the same
   * (integrationId, ticketProjectKey) ticket source.
   */
    ticketSourceIntegrationId: text("ticket_source_integration_id"),
    /** Ticket project key (provider-side identifier) of the originating ticket source. */
    ticketSourceProjectKey: text("ticket_source_project_key"),
    /** Human-readable identifier for the UI (e.g. ticket number, Gerrit change number). */
    displayId: text("display_id"),
    /** Persisted feature branch ref used for the first push; reused on subsequent pushes for idempotence and backward-compat with branches created under the legacy naming scheme. */
    pushRef: text("push_ref"),
    /** Soft-deletion marker: set once the task is hidden from operational reads. */
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxTasksTicketId: index("idx_tasks_ticket_id").on(table.ticketId),
    idxTasksActiveTicketId: uniqueIndex("idx_tasks_active_ticket_id")
      .on(table.projectId, table.ticketId)
      .where(sql`${table.state} NOT IN ('DONE', 'FAILED', 'ABANDONED', 'REVIEW_DONE', 'REVIEW_FAILED')`),
    idxTasksActiveTicketIdNoProject: uniqueIndex("idx_tasks_active_ticket_id_noproject")
      .on(table.ticketId)
      .where(sql`${table.projectId} IS NULL AND ${table.state} NOT IN ('DONE', 'FAILED', 'ABANDONED', 'REVIEW_DONE', 'REVIEW_FAILED')`),
  })
);

export const stateTransitions = sqliteTable(
  "state_transitions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.taskId),
    fromState: text("from_state").$type<TaskState>().notNull(),
    toState: text("to_state").$type<TaskState>().notNull(),
    // JSON-serialised metadata
    metadata: text("metadata").notNull().default("{}"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxStateTransitionsTaskId: index("idx_state_transitions_task_id").on(table.taskId),
  })
);

export const agentCycles = sqliteTable("agent_cycles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.taskId),
  cycleNumber: integer("cycle_number").notNull(),
  // JSON-serialised AgentResult
  agentResult: text("agent_result").notNull(),
  // JSON-serialised ValidationResult | null
  validationResult: text("validation_result"),
  // JSON-serialised AgentLogEvent[]
  agentEvents: text("agent_events"),
  /** GitHub-computed cost in AI credits (1 credit = $0.01); null when unpriced. */
  costAiCredits: real("cost_ai_credits"),
  /**
   * Cost in USD: GitHub-computed (authoritative) when nano-AIU is present,
   * otherwise estimated from the premium-request multiplier. Null only when no
   * cost signal is available.
   */
  costUsd: real("cost_usd"),
  /** Summed premium-request multiplier across the cycle's distinct requests; null when unavailable. */
  premiumRequests: real("premium_requests"),
  /** Summed input tokens across the cycle's distinct requests. */
  costInputTokens: integer("cost_input_tokens"),
  /** Summed output tokens across the cycle's distinct requests. */
  costOutputTokens: integer("cost_output_tokens"),
  /** Summed cache-read tokens across the cycle's distinct requests. */
  costCachedTokens: integer("cost_cached_tokens"),
  /** Summed cache-write tokens across the cycle's distinct requests. */
  costCacheWriteTokens: integer("cost_cache_write_tokens"),
  /** Model id resolved from the usage events. */
  costModelId: text("cost_model_id"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
}, (table) => ({
  idxAgentCyclesTaskId: index("idx_agent_cycles_task_id").on(table.taskId),
  idxAgentCyclesCreatedAt: index("idx_agent_cycles_created_at").on(table.createdAt),
  uqAgentCyclesTaskCycle: unique("uq_agent_cycles_task_cycle").on(table.taskId, table.cycleNumber),
}));

export const processedComments = sqliteTable(
  "processed_comments",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.taskId),
    gerritCommentId: text("gerrit_comment_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxProcessedCommentsTaskId: index("idx_processed_comments_task_id").on(table.taskId),
  })
);

/**
 * Records handled review findings, including those folded into a summary.
 * An active content hash is deduplicated across re-reviews; a verified fixed
 * finding can be reported again if the same issue is reintroduced.
 * Integration-agnostic:
 * populated by the ReviewOrchestrator regardless of the review backend.
 */
export const postedReviewComments = sqliteTable(
  "posted_review_comments",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.taskId),
    /** External change identifier (Gerrit change id, GitHub `owner/repo#n`, GitLab `project#iid`). */
    changeId: text("change_id").notNull(),
    /** Stable hash of file + normalized message (see review/commentHash.ts). */
    commentHash: text("comment_hash").notNull(),
    file: text("file").notNull(),
    line: integer("line").notNull().default(0),
    /** Original comment body — kept so prior comments can be injected into re-review prompts. */
    message: text("message").notNull().default(""),
    severity: text("severity").notNull().default(""),
    /** Provider-side thread/comment id, captured for later resolution. NULL when unknown. */
    providerThreadId: text("provider_thread_id"),
    providerCommentUrl: text("provider_comment_url"),
    disposition: text("disposition", { enum: ["unknown", "inline", "folded"] }).notNull().default("unknown"),
    /** 1 once VE has verified the finding fixed; provider thread resolution is independent. */
    resolved: integer("resolved").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxPostedReviewCommentsTaskId: index("idx_posted_review_comments_task_id").on(table.taskId),
    uqPostedReviewCommentsTaskActiveHash: uniqueIndex("uq_posted_review_comments_task_active_hash").on(
      table.taskId,
      table.commentHash
    ).where(sql`${table.resolved} = 0`),
  })
);

/**
 * Records every reply VE has posted to a human discussion thread on a change,
 * keyed by a stable hash of the thread id and the human message being answered
 * (see review/commentHash.ts `computeThreadReplyHash`). Used to deduplicate
 * replies across re-reviews so VE answers each human message at most once.
 * Integration-agnostic: populated by the ReviewOrchestrator regardless of the
 * review backend.
 */
export const reviewThreadReplies = sqliteTable(
  "review_thread_replies",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.taskId),
    /** External change identifier (Gerrit change id, GitHub `owner/repo#n`, GitLab `project#iid`). */
    changeId: text("change_id").notNull(),
    /** Opaque provider thread token the reply was posted to. */
    threadId: text("thread_id").notNull(),
    /** Hash of thread id + the human message answered (see computeThreadReplyHash). */
    handledCommentHash: text("handled_comment_hash").notNull(),
    /** The reply body VE posted — kept for audit/debugging. */
    replyMessage: text("reply_message").notNull().default(""),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxReviewThreadRepliesTaskId: index("idx_review_thread_replies_task_id").on(table.taskId),
    uqReviewThreadRepliesTaskThreadHash: unique("uq_review_thread_replies_task_thread_hash").on(
      table.taskId,
      table.threadId,
      table.handledCommentHash
    ),
  })
);

export const integrations = sqliteTable(
  "integrations",
  {
    id: text("id").primaryKey(),
    provider: text("provider").$type<ProviderId>().notNull(),
    name: text("name").notNull(),
    configJson: text("config_json").notNull(),
    enabled: integer("enabled").notNull().default(1),
    /** JSON snapshot of resources discovered on this integration. NULL = never discovered. */
    discoveredResourcesJson: text("discovered_resources_json"),
    /** When the discovery snapshot was last refreshed. NULL = never. */
    discoveredAt: integer("discovered_at", { mode: "timestamp" }),
    ownerUserId: text("owner_user_id").references(() => users.id),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxIntegrationsOwnerUserId: index("idx_integrations_owner_user_id").on(table.ownerUserId),
  })
);

export const gitLabOAuthApps = sqliteTable("gitlab_oauth_apps", {
  baseUrl: text("base_url").primaryKey(),
  clientId: text("client_id").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const oauthApps = sqliteTable("oauth_apps", {
  provider: text("provider").notNull(),
  baseUrl: text("base_url").notNull(),
  clientId: text("client_id").notNull(),
  ownerUserId: text("owner_user_id").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.provider, table.baseUrl] }),
  idxOAuthAppsOwnerUserId: index("idx_oauth_apps_owner_user_id").on(table.ownerUserId),
}));

export const prompts = sqliteTable(
  "prompts",
  {
    id: text("id").primaryKey(),
    label: text("label").notNull(),
    content: text("content").notNull(),
    /** Role in the agent session; the user prompt is generated from the ticket or review. */
    promptType: text("prompt_type").$type<"system" | "instructions">().notNull().default("instructions"),
    ownerUserId: text("owner_user_id").references(() => users.id),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxPromptsOwnerUserId: index("idx_prompts_owner_user_id").on(table.ownerUserId),
  })
);

export const promptVersions = sqliteTable("prompt_versions", {
  // Kept after prompt deletion; never cascade deletion of immutable snapshots.
  promptId: text("prompt_id").notNull(),
  version: integer("version").notNull(),
  content: text("content").notNull(),
  source: text("source", { enum: ["baseline", "create", "update", "rollback"] }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  restoredFromVersion: integer("restored_from_version"),
}, (table) => ({
  pk: primaryKey({ columns: [table.promptId, table.version] }),
}));

/**
 * Per-repository change tracking. Tracks Gerrit Change-Ids or GitLab MR IDs per
 * repository for multi-repo tasks with independent review/merge tracking.
 */
export const changePerRepository = sqliteTable(
  "change_per_repository",
  {
    id: text("id").primaryKey(),
    /** Foreign key to tasks */
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.taskId),
    /** Repository key (links to repositories.repoKey) */
    repoKey: text("repo_key").notNull(),
    /** Gerrit Change-Id or GitLab merge request identifier */
    changeId: text("change_id").notNull(),
    /** Review URL pointing to Gerrit change or GitLab MR */
    reviewUrl: text("review_url"),
    /** Change status: "OPEN", "MERGED", "ABANDONED" (for Gerrit) or "opened", "merged", "closed" (for GitLab) */
    status: text("status").notNull().default("OPEN"),
    /** Integration ID of the VCS connector used for this repo */
    integrationId: text("integration_id").notNull().default(""),
    /** Review system type: "gerrit" or "gitlab" */
    reviewSystem: text("review_system").notNull().default(""),
    /** Position in the commit chain (0 = legacy single-commit, 1..N for multi-commit) */
    commitIndex: integer("commit_index").notNull().default(0),
    /** SHA-1 hash of the normalized commit subject — used for deterministic Change-Id mapping on retries */
    subjectHash: text("subject_hash"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxChangePerRepoTaskId: index("idx_change_per_repo_task_id").on(table.taskId),
    idxChangePerRepoTaskRepo: index("idx_change_per_repo_task_repo").on(table.taskId, table.repoKey),
  })
);

// ─── Agents / Projects / Concurrency ─────────────────────────────────────────

/**
 * Reusable agent definitions (library). One agent can back many projects.
 * `modelConfigJson` carries the model + credentials; prompts are referenced by FK.
 */
export const agents = sqliteTable(
  "agents",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    type: text("type").$type<AgentType>().notNull(),
    modelConfigJson: text("model_config_json").notNull().default("{}"),
    integrationId: text("integration_id").references(() => integrations.id, { onDelete: "set null" }),
    systemPromptId: text("system_prompt_id").references(() => prompts.id),
    instructionsPromptId: text("instructions_prompt_id").references(() => prompts.id),
    /** Optional instructions prompt used on retry (feedback) cycles. Falls back to instructionsPromptId when null. */
    feedbackInstructionsPromptId: text("feedback_instructions_prompt_id").references(() => prompts.id, { onDelete: "set null" }),
    maxConcurrent: integer("max_concurrent").notNull().default(1),
    enabled: integer("enabled").notNull().default(0),
    ownerUserId: text("owner_user_id").references(() => users.id),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxAgentsName: index("idx_agents_name").on(table.name),
    idxAgentsEnabled: index("idx_agents_enabled").on(table.enabled),
    idxAgentsOwnerUserId: index("idx_agents_owner_user_id").on(table.ownerUserId),
  })
);

/**
 * Projects bind a ticket source and push targets to an Agent.
 * Type: `"coding"` (ticket-driven) or `"review"` (VE acts as reviewer).
 */
export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    type: text("type").$type<ProjectType>().notNull(),
    agentId: text("agent_id").notNull().references(() => agents.id),
    /** Partial-merge override over the agent's modelConfigJson + prompts. NULL = no override. */
    agentOverrideJson: text("agent_override_json"),
    /** Bash script run on the host after cloning. Empty string means "no script". */
    postCloneScript: text("post_clone_script").notNull().default(""),
    /** JSON array of external skill sources installed before the agent starts. */
    skillSourcesJson: text("skill_sources_json").notNull().default("[]"),
    /** Optional literal Gerrit topic that overrides the ticket-derived topic (buildGerritTopic) for all pushes from this project. NULL = use the ticket-derived topic. */
    gerritTopicOverride: text("gerrit_topic_override"),
    /** When 1, agent commit messages use the full ticket URL in the footer instead of the short "#id" form. */
    useFullTicketUrlInCommits: integer("use_full_ticket_url_in_commits").notNull().default(0),
    /** When 1, VE posts a note on the source ticket with the review URL(s) once the first cycle opens a review. Default off — most teams already surface this via standard VCS/ticket integrations. */
    postReviewLinkToTicket: integer("post_review_link_to_ticket").notNull().default(0),
    /** When 1, CI build-failure notifications (e.g. Jenkins "Build Failed") count as actionable review feedback and trigger a retry cycle. Default off — some teams don't want VE auto-retrying on broken CI. Coding projects only. */
    reactToCiFailures: integer("react_to_ci_failures").notNull().default(0),
    enabled: integer("enabled").notNull().default(0),
    ownerUserId: text("owner_user_id").references(() => users.id),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxProjectsName: index("idx_projects_name").on(table.name),
    idxProjectsEnabled: index("idx_projects_enabled").on(table.enabled),
    idxProjectsOwnerUserId: index("idx_projects_owner_user_id").on(table.ownerUserId),
  })
);

/**
 * A project's binding of an integration to a domain capability. Replaces the
 * former `project_ticket_source` / `project_review_integration` /
 * `project_review_repos` tables. One row per `(project_id, capability)`.
 * `config_json` carries capability-specific config (e.g. `{ ticketProjectKey }`
 * for `issue_tracking`, `{ repos: [...] }` for `code_review`).
 */
export const projectIntegrationBindings = sqliteTable(
  "project_integration_bindings",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull().references(() => projects.id),
    integrationId: text("integration_id").notNull().references(() => integrations.id),
    capability: text("capability").$type<DomainCapability>().notNull(),
    configJson: text("config_json").notNull().default("{}"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    uqPibProjectCapability: unique("uq_pib_project_capability").on(table.projectId, table.capability),
    idxPibProjectId: index("idx_pib_project_id").on(table.projectId),
    idxPibCapability: index("idx_pib_capability").on(table.capability),
  })
);

/**
 * Coding-project push targets (1..N repos). Pushes are emitted in `commitOrder`.
 * `(project_id, repo_key)` and `(project_id, commit_order)` are both unique.
 */
export const projectPushTargets = sqliteTable(
  "project_push_targets",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: text("project_id").notNull().references(() => projects.id),
    integrationId: text("integration_id").notNull().references(() => integrations.id),
    repoKey: text("repo_key").notNull(),
    cloneUrl: text("clone_url").notNull(),
    targetBranch: text("target_branch").notNull(),
    role: text("role").$type<PushTargetRole>().notNull(),
    commitOrder: integer("commit_order").notNull(),
    localPath: text("local_path").notNull(),
    sshKeyPath: text("ssh_key_path"),
    /** JSON array of reviewer email addresses to attach to every change pushed for this target. */
    reviewerEmails: text("reviewer_emails").notNull().default("[]"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    uqPptProjectRepo: unique("uq_ppt_project_repo").on(table.projectId, table.repoKey),
    uqPptProjectOrder: unique("uq_ppt_project_order").on(table.projectId, table.commitOrder),
    idxPptProjectId: index("idx_ppt_project_id").on(table.projectId),
  })
);

// (review-project bindings now live in project_integration_bindings above)

/**
 * Workspace-scanned third-party / vendored components of a coding project,
 * classified by whether VE can push to them (`fork_pushable`) or must patch
 * them locally (`patch_required` / `internal`). Keyed by the *real* manifest
 * path so it stays meaningful to an agent working in the checkout.
 */
export const projectVendorComponents = sqliteTable(
  "project_vendor_components",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: text("project_id").notNull().references(() => projects.id),
    sourcePath: text("source_path").notNull(),
    localPath: text("local_path"),
    cloneUrl: text("clone_url"),
    revision: text("revision"),
    origin: text("origin").$type<VendorComponentOrigin>().notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    uqPvcProjectSourceLocal: uniqueIndex("uq_pvc_project_source_local")
      .on(
        table.projectId,
        table.sourcePath,
        sql`case when ${table.localPath} is null then '' else ${table.localPath} end`
      ),
    idxPvcProjectId: index("idx_pvc_project_id").on(table.projectId),
  })
);

/**
 * Singleton table holding the global concurrency limit. `id` is constrained to
 * the literal `'global'`. `max_concurrent` NULL = unlimited.
 */
export const appConcurrency = sqliteTable(
  "app_concurrency",
  {
    id: text("id").primaryKey(),
    maxConcurrent: integer("max_concurrent"),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    chkSingleton: check("chk_app_concurrency_singleton", sql`${table.id} = 'global'`),
  })
);

/**
 * Singleton table holding editable workflow settings that override the env/config
 * defaults at runtime. `id` is constrained to the literal `'global'`. Each column is
 * nullable — NULL means "fall back to the `config.ts` default".
 */
export const appSettings = sqliteTable(
  "app_settings",
  {
    id: text("id").primaryKey(),
    pollingIntervalMs: integer("polling_interval_ms"),
    maxAgentCycles: integer("max_agent_cycles"),
    maxRetryAttempts: integer("max_retry_attempts"),
    agentTimeoutMs: integer("agent_timeout_ms"),
    ticketCloseMaxRetries: integer("ticket_close_max_retries"),
    ticketCloseRetryMinTimeoutMs: integer("ticket_close_retry_min_timeout_ms"),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    chkSingleton: check("chk_app_settings_singleton", sql`${table.id} = 'global'`),
  })
);

// ─── Runtime policies (agent sandbox governance) ────────────────────────────

export type RuntimePolicyKind = "filesystem" | "network" | "process" | "inference";

export const runtimePolicies = sqliteTable(
  "runtime_policies",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    kind: text("kind").$type<RuntimePolicyKind>().notNull(),
    yaml: text("yaml").notNull().default(""),
    description: text("description").notNull().default(""),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxRuntimePoliciesName: index("idx_runtime_policies_name").on(table.name),
    idxRuntimePoliciesKind: index("idx_runtime_policies_kind").on(table.kind),
  })
);

/** Binds a runtime policy to a project or an agent (exactly one is non-null). */
export const runtimePolicyBindings = sqliteTable(
  "runtime_policy_bindings",
  {
    id: text("id").primaryKey(),
    policyId: text("policy_id").notNull().references(() => runtimePolicies.id, { onDelete: "cascade" }),
    kind: text("kind").notNull().$type<RuntimePolicyKind>(),
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    agentId: text("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxRuntimePolicyBindingsPolicy: index("idx_runtime_policy_bindings_policy").on(table.policyId),
    idxRuntimePolicyBindingsProject: index("idx_runtime_policy_bindings_project").on(table.projectId),
    idxRuntimePolicyBindingsAgent: index("idx_runtime_policy_bindings_agent").on(table.agentId),
    chkRuntimePolicyBindingTarget: check(
      "chk_runtime_policy_binding_target",
      sql`(${table.projectId} IS NOT NULL AND ${table.agentId} IS NULL) OR (${table.projectId} IS NULL AND ${table.agentId} IS NOT NULL)`
    ),
    uqRuntimePolicyBindingProject: unique("uq_runtime_policy_binding_project").on(table.policyId, table.projectId),
    uqRuntimePolicyBindingAgent: unique("uq_runtime_policy_binding_agent").on(table.policyId, table.agentId),
    uqRuntimePolicyBindingProjectKind: unique("uq_runtime_policy_binding_project_kind").on(table.projectId, table.kind),
    uqRuntimePolicyBindingAgentKind: unique("uq_runtime_policy_binding_agent_kind").on(table.agentId, table.kind),
  })
);

/** Audit log of runtime policy denials. */
export const policyDenialEvents = sqliteTable(
  "policy_denial_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: text("task_id").references(() => tasks.taskId),
    projectId: text("project_id"),
    runtime: text("runtime").notNull().default(""),
    category: text("category").notNull().default(""),
    host: text("host").notNull().default(""),
    method: text("method").notNull().default(""),
    path: text("path").notNull().default(""),
    decision: text("decision").notNull().default("deny"),
    reason: text("reason").notNull().default(""),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxPolicyDenialsTask: index("idx_policy_denials_task").on(table.taskId),
    idxPolicyDenialsProject: index("idx_policy_denials_project").on(table.projectId),
    idxPolicyDenialsCreated: index("idx_policy_denials_created").on(table.createdAt),
  })
);

/** Restart-safe ownership ledger for short-lived OpenShell credential providers. */
export const managedOpenShellProviders = sqliteTable(
  "managed_openshell_providers",
  {
    providerName: text("provider_name").primaryKey(),
    sandboxName: text("sandbox_name").notNull(),
    taskHash: text("task_hash").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxManagedOpenShellProvidersCreated: index("idx_managed_openshell_providers_created").on(table.createdAt),
    idxManagedOpenShellProvidersSandbox: index("idx_managed_openshell_providers_sandbox").on(table.sandboxName),
  })
);

// ─── MCP servers (agent tools) ──────────────────────────────────────────────


/**
 * Admin-registered remote MCP servers agents may call from their sandbox.
 * `headersJson` maps header names to encrypted values; `toolsJson` lists every
 * tool the server may expose as `{ name, access: "read" | "write", enabled }`.
 */
export const mcpServers = sqliteTable(
  "mcp_servers",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    transport: text("transport").$type<McpServerRecord["transport"]>().notNull().default("http"),
    url: text("url").notNull(),
    headersJson: text("headers_json").notNull().default("{}"),
    toolsJson: text("tools_json").notNull().default("[]"),
    codingAccess: text("coding_access").$type<McpServerAccess>().notNull().default("read"),
    reviewAccess: text("review_access").$type<McpServerAccess>().notNull().default("read"),
    enabled: integer("enabled").notNull().default(1),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    uqMcpServersName: unique("uq_mcp_servers_name").on(table.name),
  })
);

/** MCP servers selected by an agent; `allowWrite` unlocks write tools up to the server's ceiling. */
export const agentMcpServers = sqliteTable(
  "agent_mcp_servers",
  {
    agentId: text("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    mcpServerId: text("mcp_server_id").notNull().references(() => mcpServers.id, { onDelete: "cascade" }),
    allowWrite: integer("allow_write").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.agentId, table.mcpServerId] }),
    idxAgentMcpServersServer: index("idx_agent_mcp_servers_server").on(table.mcpServerId),
  })
);

// ─── Users / Sessions / Audit (admin accounts) ───────────────────────────────

/**
 * Admin dashboard user accounts. Route access is enforced by PBAC permissions,
 * not by `role`; `role` only selects the default policy bundle at user creation
 * and marks the `admin` superuser (which bypasses the permission gate).
 */
export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  role: text("role").$type<UserRole>().notNull(),
  enabled: integer("enabled").notNull().default(1),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/**
 * DB-backed opaque admin sessions. `token_hash` is a hash of the raw bearer
 * token (the raw token is never stored). Sliding expiry via `touchSession`.
 */
export const userSessions = sqliteTable(
  "user_sessions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    tokenHash: text("token_hash").notNull().unique(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp" }).notNull(),
    /** Last time a directory confirmed the account behind this session; NULL for local sessions. */
    validatedAt: integer("validated_at", { mode: "timestamp" }),
  },
  (table) => ({
    idxUserSessionsUserId: index("idx_user_sessions_user_id").on(table.userId),
  })
);

/**
 * Append-only audit trail of admin mutations. `actor_user_id` is NULL for
 * non-user actors (e.g. bootstrap); `details_json` carries masked context.
 */
export const auditLog = sqliteTable(
  "audit_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    actorUserId: text("actor_user_id"),
    actorName: text("actor_name").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    detailsJson: text("details_json").notNull().default("{}"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxAuditLogCreatedAt: index("idx_audit_log_created_at").on(table.createdAt),
    // Support listAuditEntries filters without full-table scans as the log grows.
    idxAuditLogActionCreatedAt: index("idx_audit_log_action_created_at").on(table.action, table.createdAt),
    idxAuditLogActorCreatedAt: index("idx_audit_log_actor_created_at").on(table.actorName, table.createdAt),
  })
);

// ─── PBAC: groups / policies / rules / bindings ───────────────────────────────

/** A named collection of users. Policies bound to a group apply to every member. */
export const groups = sqliteTable("groups", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  description: text("description").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/** Membership join between users and groups. */
export const groupMembers = sqliteTable(
  "group_members",
  {
    groupId: text("group_id").notNull().references(() => groups.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.groupId, table.userId] }),
    idxGroupMembersUserId: index("idx_group_members_user_id").on(table.userId),
  })
);

/** A named, reusable set of grant rules. `builtin` policies are seeded and protected. */
export const policies = sqliteTable("policies", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  description: text("description").notNull().default(""),
  builtin: integer("builtin").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/**
 * A single grant inside a policy (grant-only; no deny rules). `resource_id` NULL
 * grants the permission on all resources of the permission's type; a concrete id
 * scopes the grant to that resource.
 */
export const policyRules = sqliteTable(
  "policy_rules",
  {
    id: text("id").primaryKey(),
    policyId: text("policy_id").notNull().references(() => policies.id, { onDelete: "cascade" }),
    permission: text("permission").notNull(),
    resourceId: text("resource_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    idxPolicyRulesPolicyId: index("idx_policy_rules_policy_id").on(table.policyId),
    idxPolicyRulesPermission: index("idx_policy_rules_permission").on(table.permission),
  })
);

/** Attaches a policy to a principal (a user or a group). */
export const policyBindings = sqliteTable(
  "policy_bindings",
  {
    id: text("id").primaryKey(),
    policyId: text("policy_id").notNull().references(() => policies.id, { onDelete: "cascade" }),
    principalType: text("principal_type").$type<PrincipalType>().notNull(),
    principalId: text("principal_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    uqBinding: unique("uq_policy_bindings").on(table.policyId, table.principalType, table.principalId),
    idxPolicyBindingsPrincipal: index("idx_policy_bindings_principal").on(table.principalType, table.principalId),
  })
);

// ─── Admin authentication sources ─────────────────────────────────────────────

export type AuthSourceKind = "ldap";

/**
 * External credential authorities for admin login. Kind-specific settings live
 * in `config_json`; credential fields inside it are stored `veenc:v1:` encrypted.
 */
export const authSources = sqliteTable(
  "auth_sources",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull().unique(),
    kind: text("kind").$type<AuthSourceKind>().notNull(),
    enabled: integer("enabled").notNull().default(1),
    /** Lower values are tried first when a username matches no local account. */
    priority: integer("priority").notNull().default(100),
    configJson: text("config_json").notNull().default("{}"),
    /** 1 = an unlinked directory account that authenticates gets a user created on first sign-in. */
    autoProvision: integer("auto_provision").notNull().default(0),
    /** Role given to auto-provisioned users; validated to `viewer` or `operator` (never `admin`). */
    defaultRole: text("default_role").$type<UserRole>().notNull().default("viewer"),
    /** Absolute lifetime of a session signed in through this source, regardless of activity. */
    sessionMaxAgeHours: integer("session_max_age_hours").notNull().default(24),
    /** How often an active session re-checks its directory account; 0 = on every request. */
    revalidateIntervalMinutes: integer("revalidate_interval_minutes").notNull().default(15),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    chkAuthSourceKind: check("chk_auth_sources_kind", sql`${table.kind} IN ('ldap')`),
  })
);

/**
 * Links a local user to one external directory account. Linked users sign in
 * through their source only; the source cannot be deleted while links exist.
 */
export const userIdentities = sqliteTable(
  "user_identities",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().unique().references(() => users.id, { onDelete: "cascade" }),
    authSourceId: text("auth_source_id").notNull().references(() => authSources.id),
    /** Stable directory identifier (e.g. entryUUID); survives renames. */
    externalSubject: text("external_subject").notNull(),
    /** Directory sign-in name used for lookups; refreshed on every login. */
    externalUsername: text("external_username").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    lastLoginAt: integer("last_login_at", { mode: "timestamp" }),
  },
  (table) => ({
    uqSourceSubject: unique("uq_user_identities_source_subject").on(table.authSourceId, table.externalSubject),
  })
);

/**
 * Grants membership in a VE group to every identity of `auth_source_id` whose
 * directory groups include `external_group` (normalized by the source kind).
 */
export const authSourceGroupMappings = sqliteTable(
  "auth_source_group_mappings",
  {
    id: text("id").primaryKey(),
    authSourceId: text("auth_source_id").notNull().references(() => authSources.id, { onDelete: "cascade" }),
    externalGroup: text("external_group").notNull(),
    groupId: text("group_id").notNull().references(() => groups.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    uqMapping: unique("uq_auth_source_group_mappings").on(table.authSourceId, table.externalGroup, table.groupId),
    idxGroupId: index("idx_auth_source_group_mappings_group_id").on(table.groupId),
  })
);

/** Directory groups reported for an identity at its latest sign-in or admin lookup. */
export const userIdentityGroups = sqliteTable(
  "user_identity_groups",
  {
    identityId: text("identity_id").notNull().references(() => userIdentities.id, { onDelete: "cascade" }),
    externalGroup: text("external_group").notNull(),
    syncedAt: integer("synced_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.identityId, table.externalGroup] }),
    idxExternalGroup: index("idx_user_identity_groups_external_group").on(table.externalGroup),
  })
);
