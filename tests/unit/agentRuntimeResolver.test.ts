import { describe, expect, it, vi } from "vitest";
import type {
  AgentAdapter,
  AgentRecord,
  Integration,
  ProjectRecord,
} from "../../src/interfaces.js";
import { makeAgentId, makeProjectId } from "../../src/interfaces.js";
import type { ProjectModeDeps } from "../../src/orchestrator/projectMode.js";
import {
  AgentRuntimeResolver,
  type AgentRuntimeResolverDependencies,
} from "../../src/orchestrator/agentRuntimeResolver.js";

function makeAgent(): AgentRecord {
  return {
    id: makeAgentId("agent-1"),
    name: "Aider agent",
    type: "coding",
    modelConfigJson: JSON.stringify({ model: "agent-model" }),
    integrationId: "aider-integration",
    systemPromptId: "system-generic",
    instructionsPromptId: "instructions-generic",
    feedbackInstructionsPromptId: null,
    maxConcurrent: 1,
    enabled: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function makeProject(): ProjectRecord {
  return {
    id: makeProjectId("project-1"),
    name: "Project",
    type: "coding",
    agentId: makeAgent().id,
    agentOverrideJson: null,
    postCloneScript: "",
    skillSourcesJson: "[]",
    gerritTopicOverride: null,
    useFullTicketUrlInCommits: false,
    postReviewLinkToTicket: false,
    reactToCiFailures: false,
    enabled: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function makeProjectMode(
  adapter: AgentAdapter,
  integration: Integration,
  integrationConfig: Record<string, unknown> = {
    aiderBackend: "openai",
    aiderApiKey: "integration-key",
    aiderApiBase: "https://llm.example.test/v1",
  },
): ProjectModeDeps {
  return {
    projectStore: {
      getProjectById: vi.fn(),
      listProjectPushTargets: vi.fn().mockResolvedValue([]),
      getProjectTicketSource: vi.fn().mockResolvedValue(null),
      getProjectReviewConfig: vi.fn().mockResolvedValue(null),
      getAgentById: vi.fn().mockResolvedValue(makeAgent()),
    },
    pluginManager: {
      getConnectorForIntegration: vi.fn(() => adapter),
      getActiveIntegrationById: vi.fn(() => integration),
      decryptIntegrationConfig: vi.fn(() => integrationConfig),
    },
  } as unknown as ProjectModeDeps;
}

describe("AgentRuntimeResolver", () => {
  it("merges the project agent and active integration configuration", async () => {
    const adapter = { name: "aider" } as AgentAdapter;
    const integration = {
      id: "aider-integration",
      provider: "aider",
      name: "Aider",
      configJson: "{}",
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as Integration;
    const projectMode = makeProjectMode(adapter, integration);
    const dependencies: AgentRuntimeResolverDependencies = {
      getProjectMode: () => projectMode,
    };
    const resolver = new AgentRuntimeResolver(dependencies);

    const runtime = await resolver.resolve(makeProject());

    expect(runtime.adapter).toBe(adapter);
    expect(runtime.config.model).toBe("agent-model");
    expect(runtime.config.extra).toEqual({
      aiderBackend: "openai",
      aiderApiKey: "integration-key",
      aiderApiBase: "https://llm.example.test/v1",
    });
  });

  it("resolves the coding agent's MCP servers for the run", async () => {
    const adapter = { name: "copilot" } as AgentAdapter;
    const integration = { id: "aider-integration", provider: "copilot", name: "Copilot", configJson: "{}", enabled: true } as Integration;
    const projectMode = makeProjectMode(adapter, integration);
    const getAgentMcpServers = vi.fn(async () => [{
      binding: { mcpServerId: "s1", allowWrite: false },
      server: {
        id: "s1", name: "tracker", description: "", transport: "http" as const, url: "https://tracker.example.com/mcp",
        headers: {}, tools: [{ name: "search", access: "read" as const, enabled: true }],
        codingAccess: "read" as const, reviewAccess: "none" as const, enabled: true, createdAt: new Date(), updatedAt: new Date(),
      },
    }]);
    (projectMode.projectStore as { getAgentMcpServers?: unknown }).getAgentMcpServers = getAgentMcpServers;

    const runtime = await new AgentRuntimeResolver({ getProjectMode: () => projectMode }).resolve(makeProject());

    expect(getAgentMcpServers).toHaveBeenCalledWith("agent-1");
    expect(runtime.mcpServers).toEqual([
      { name: "tracker", description: "", url: "https://tracker.example.com/mcp", headers: {}, tools: ["search"] },
    ]);
  });

  it("keeps stored OAuth session envelopes encrypted for the adapter", async () => {
    const adapter = { name: "copilot" } as AgentAdapter;
    const storedSessionToken = "veenc:v1:stored-ciphertext";
    const integration = {
      id: "copilot-integration",
      provider: "copilot",
      name: "Copilot",
      configJson: JSON.stringify({ authMode: "oauth", sessionToken: storedSessionToken }),
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as Integration;
    const projectMode = makeProjectMode(adapter, integration, {
      authMode: "oauth",
      sessionToken: "ghu_decrypted_token",
    });
    const resolver = new AgentRuntimeResolver({
      getProjectMode: () => projectMode,
    });

    const runtime = await resolver.resolve(makeProject());

    expect(runtime.config.encryptedSessionToken).toBe(storedSessionToken);
  });
});
