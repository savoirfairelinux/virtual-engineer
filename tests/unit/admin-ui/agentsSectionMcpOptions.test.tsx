/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CurrentUserProvider, makeCan } from "../../../src/admin/ui/authContext.js";
import { AgentsSection } from "../../../src/admin/ui/views/ConfigView/AgentsSection.js";
import { EMPTY_LIST_FILTER } from "../../../src/admin/ui/views/ConfigView/listFilters.js";
import { ConfigView, type ConfigSectionProps } from "../../../src/admin/ui/views/ConfigView/index.js";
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

describe("AgentsSection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("Agents library", () => {
    it("displays permission-scoped project counts from the agents collection", () => {
      const props = sectionProps("agent-1");
      const agents = [
        { ...agent("agent-1", "Agent One", "old-server"), projectCount: 0 },
        { ...agent("agent-2", "Agent Two", "new-server"), projectCount: 1 },
        { ...agent("agent-3", "Agent Three", "new-server"), projectCount: 2 },
        agent("agent-4", "Agent Four", "new-server"),
      ];
      render(<AgentsSection {...props} agents={agents} route={{ section: "agents", mode: "list" }} />);
      expect(screen.getByText("Used by 0 visible projects")).toBeDefined();
      expect(screen.getByText("Used by 1 visible project")).toBeDefined();
      expect(screen.getByText("Used by 2 visible projects")).toBeDefined();
      expect(screen.getAllByText(/Used by/)).toHaveLength(3);
    });

    it.each([true, false])("confirms an agent is saved without attaching it (project access: %s)", async (projectAccess) => {
      const user: ApiMe = {
        ...admin,
        capabilities: { superuser: false, grants: {
          "agent.read": "*", "agent.create": "*",
          ...(projectAccess ? { "project.read": "*", "project.create": "*" } : {}),
        } },
      };
      const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
        if (String(input) === "/api/admin/agents" && init?.method === "POST") {
          return Promise.resolve(json({ agent: agent("new", "New agent", "new-server") }));
        }
        return Promise.resolve(json({ servers: [], models: [] }));
      });
      vi.stubGlobal("fetch", fetchMock);
      const props = sectionProps("new");
      window.history.replaceState({}, "", "#config/agents/new");
      render(
        <CurrentUserProvider value={{ user, isAdmin: false, canOperate: true, can: makeCan(user) }}>
          <ConfigView {...props} />
        </CurrentUserProvider>,
      );
      fireEvent.change(screen.getByRole("textbox", { name: /Name/ }), { target: { value: "New agent" } });
      fireEvent.change(screen.getByRole("combobox", { name: /Agent Integration/ }), { target: { value: integration.id } });
      fireEvent.click(screen.getByRole("button", { name: "Advanced settings" }));
      fireEvent.change(screen.getByRole("combobox", { name: /^System Prompt/ }), { target: { value: "system" } });
      fireEvent.change(screen.getByRole("combobox", { name: /^Instructions Prompt/ }), { target: { value: "instructions" } });
      fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
      await waitFor(() => expect(window.location.hash).toBe("#config/agents"));
      expect((await screen.findByText("Agent saved to the library. No projects were changed.")).getAttribute("role")).toBe("status");
      if (projectAccess) {
        fireEvent.click(screen.getByRole("button", { name: "Go to projects" }));
        expect(window.location.hash).toBe("#config/projects");
      } else {
        expect(screen.queryByRole("button", { name: "Go to projects" })).toBeNull();
      }
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST").map(([path]) => path)).toEqual(["/api/admin/agents"]);
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT" || init?.method === "PATCH")).toBe(false);
    });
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
