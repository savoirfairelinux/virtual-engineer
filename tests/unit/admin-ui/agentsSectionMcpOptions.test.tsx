/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CurrentUserProvider, makeCan } from "../../../src/admin/ui/authContext.js";
import { AgentsSection } from "../../../src/admin/ui/views/ConfigView/AgentsSection.js";
import { EMPTY_LIST_FILTER } from "../../../src/admin/ui/views/ConfigView/listFilters.js";
import type { ConfigSectionProps } from "../../../src/admin/ui/views/ConfigView/index.js";
import type { ApiAgent, ApiIntegration, ApiMe, ApiMcpServerOption, ApiPlugin, ApiPrompt } from "../../../src/admin/ui/types.js";

const admin: ApiMe = {
  id: "admin-1",
  username: "admin",
  role: "admin",
  capabilities: { superuser: true, grants: {} },
};

const agent = (id: string, name: string, mcpServerId: string): ApiAgent => ({
  id,
  name,
  type: "coding",
  integrationId: "copilot-1",
  enabled: true,
  maxConcurrent: 1,
  model: "model-a",
  reviewStrategy: "ve_direct",
  mcpServers: [{ id: mcpServerId, allowWrite: false }],
  systemPromptId: "system",
  instructionsPromptId: "instructions",
  feedbackInstructionsPromptId: null,
  modelConfig: { model: "model-a" },
  createdAt: "",
  updatedAt: "",
});

const integration: ApiIntegration = {
  id: "copilot-1",
  provider: "copilot",
  name: "Copilot",
  enabled: true,
  capabilities: ["agent_execution"],
  domainCapabilities: ["agent_execution"],
  discoveredResources: { models: [{ id: "model-a", name: "Model A" }] },
};

const plugin: ApiPlugin = {
  provider: "copilot",
  name: "Copilot",
  capabilities: ["agent_execution"],
  domainCapabilities: ["agent_execution"],
  requiredFields: [],
  agentConfigFields: [],
};

const prompts: ApiPrompt[] = [
  { id: "system", label: "System", content: "", promptType: "system", updatedAt: "" },
  { id: "instructions", label: "Instructions", content: "", promptType: "instructions", updatedAt: "" },
];

const oldServer: ApiMcpServerOption = {
  id: "old-server", name: "old", description: "", tools: [],
  codingAccess: "read", reviewAccess: "read", enabled: true,
};
const newServer: ApiMcpServerOption = {
  id: "new-server", name: "new", description: "", tools: [],
  codingAccess: "read", reviewAccess: "read", enabled: true,
};

function sectionProps(id: string): ConfigSectionProps {
  return {
    integrations: [integration],
    plugins: [plugin],
    agents: [agent("agent-1", "Agent One", "old-server"), agent("agent-2", "Agent Two", "new-server")],
    projects: [],
    prompts,
    oauthApps: [],
    config: null,
    status: null,
    onRefresh: vi.fn(),
    route: { section: "agents", mode: "edit", id },
    navigate: vi.fn(),
    markClean: vi.fn(),
    setDirty: vi.fn(),
    listFilter: EMPTY_LIST_FILTER,
    onListFilterChange: vi.fn(),
  };
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

describe("AgentsSection MCP options", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("omits stale MCP options while a switched edit form reloads them", async () => {
    let resolveSecondOptions: ((response: Response) => void) | undefined;
    let optionRequests = 0;
    const updates: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/admin/mcp-servers/options") {
        optionRequests++;
        if (optionRequests === 1) return json({ servers: [oldServer] });
        return new Promise<Response>((resolve) => { resolveSecondOptions = resolve; });
      }
      if (path === "/api/admin/agents/agent-1") return json({ agent: agent("agent-1", "Agent One", "old-server") });
      if (path === "/api/admin/agents/agent-2" && (init?.method ?? "GET") === "GET") {
        return json({ agent: agent("agent-2", "Agent Two", "new-server") });
      }
      if (path === "/api/admin/agents/agent-2" && init?.method === "PUT") {
        updates.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return json({ agent: agent("agent-2", "Agent Two", "new-server") });
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
    }));

    const { rerender } = render(
      <CurrentUserProvider value={{ user: admin, isAdmin: true, canOperate: true, can: makeCan(admin) }}>
        <AgentsSection {...sectionProps("agent-1")} />
      </CurrentUserProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Advanced settings" }));
    expect(await screen.findByRole("checkbox", { name: "Use MCP server old" })).toBeTruthy();

    rerender(
      <CurrentUserProvider value={{ user: admin, isAdmin: true, canOperate: true, can: makeCan(admin) }}>
        <AgentsSection {...sectionProps("agent-2")} />
      </CurrentUserProvider>,
    );
    await screen.findByText("Edit Agent — Agent Two");
    fireEvent.click(screen.getByRole("button", { name: "Advanced settings" }));
    expect(screen.queryByRole("checkbox", { name: "Use MCP server old" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(updates).toHaveLength(1));

    expect(updates[0]).not.toHaveProperty("mcpServers");
    expect(optionRequests).toBe(2);
    resolveSecondOptions?.(json({ servers: [newServer] }));
    expect(await screen.findByRole("checkbox", { name: "Use MCP server new" })).toBeTruthy();
  });
});
