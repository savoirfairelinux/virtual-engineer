/**
 * Runtime dependency construction.
 *
 * Assembles the agent adapter and builds the orchestrator configuration
 * from the current plugin manager state. Also exports shared low-level
 * helpers used by the review and admin bootstrap modules.
 */
import { PluginManager } from "../plugins/pluginManager.js";
import { DEFAULT_GIT_COMMIT_IDENTITY } from "../vcs/vcsConnector.js";
import type {
  WorkspaceRunner, AgentAdapter, ConfigurableAdapter, Integration, PromptStore } from "../interfaces.js";
import type { AppConfig } from "../config.js";

// ─── Shared low-level helpers ────────────────────────────────────────────────

/** Return `value` as a string if it is a non-empty string, otherwise undefined. */
export function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Parse an integration's `configJson` into a plain-object record; returns null on error or non-object. */
export function parseIntegrationConfig(integration: Integration | null): Record<string, unknown> | null {
  if (!integration) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(integration.configJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

// ─── Agent adapter ───────────────────────────────────────────────────────────

/** Return every active agent-adapter connector, preserving plugin-manager order. */
function getDatabaseAgentAdapters(pluginManager: PluginManager): AgentAdapter[] {
  const adapters: AgentAdapter[] = [];
  const seen = new Set<AgentAdapter>();
  // Any provider that declares agent_execution qualifies, so future AI
  // providers are picked up automatically.
  for (const integration of pluginManager.getActiveIntegrationsByCapability("agent_execution")) {
    const connector = pluginManager.getConnectorForCapability<AgentAdapter>(integration.id, "agent_execution");
    if (connector && !seen.has(connector)) {
      seen.add(connector);
      adapters.push(connector);
    }
  }
  return adapters;
}

export interface RuntimeDependencies {
  agentAdapter: AgentAdapter | undefined;
  agentAdapters: readonly AgentAdapter[];
}

/** Assemble the mutable runtime dependencies (agent adapter) from the current plugin state. */
export function buildRuntimeDependencies(pluginManager: PluginManager): RuntimeDependencies {
  const agentAdapters = getDatabaseAgentAdapters(pluginManager);
  return {
    agentAdapter: agentAdapters[0],
    agentAdapters,
  };
}

// ─── Orchestrator config ─────────────────────────────────────────────────────

/** Build the process defaults; coding cycles resolve identity from their push targets. */
export function buildOrchestratorConfig(
  config: AppConfig,
): import("../orchestrator/orchestrator.js").OrchestratorConfig {
  return {
    maxAgentCycles: config.maxAgentCycles,
    maxRetryAttempts: config.maxRetryAttempts,
    agentTimeoutMs: config.agentTimeoutMs,
    ticketCloseMaxRetries: config.ticketCloseMaxRetries,
    ticketCloseRetryMinTimeoutMs: config.ticketCloseRetryMinTimeoutMs,
    gitAuthorName: DEFAULT_GIT_COMMIT_IDENTITY.name,
    gitAuthorEmail: DEFAULT_GIT_COMMIT_IDENTITY.email,
    agentContainerImage: config.agentContainerImage,
    ...(config.adminAuthSecret !== undefined ? { adminAuthSecret: config.adminAuthSecret } : {}),
  };
}

// ─── Adapter wiring ──────────────────────────────────────────────────────────

/** Wire the adapter to its runtime dependencies if it implements ConfigurableAdapter. */
export function configureAgentAdapter(
  agentAdapter: AgentAdapter,
  promptStore: PromptStore,
  workspaceRunner: WorkspaceRunner
): void {
  if ("configure" in agentAdapter && typeof (agentAdapter as ConfigurableAdapter).configure === "function") {
    (agentAdapter as ConfigurableAdapter).configure({ store: promptStore, runner: workspaceRunner });
  }
}

/** Wire every active agent adapter to the shared prompt store and workspace runner. */
export function configureAgentAdapters(
  agentAdapters: readonly AgentAdapter[],
  promptStore: PromptStore,
  workspaceRunner: WorkspaceRunner,
): void {
  const configured = new Set<AgentAdapter>();
  for (const agentAdapter of agentAdapters) {
    if (configured.has(agentAdapter)) continue;
    configured.add(agentAdapter);
    configureAgentAdapter(agentAdapter, promptStore, workspaceRunner);
  }
}
