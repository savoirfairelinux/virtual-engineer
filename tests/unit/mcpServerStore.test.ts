import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { effectiveMcpTools, mcpServerEgressHost, normalizeMcpServerUrl, parseMcpToolRules } from "../../src/domain/mcpServers.js";
import type { AgentId } from "../../src/domain/identifiers.js";
import { SqliteStateStore } from "../../src/state/stateStore.js";
import { cleanupTempDatabase, tempDatabasePath } from "./helpers/tempDatabase.js";

describe("SqliteStateStore — MCP servers", () => {
  let store: SqliteStateStore;
  let dbPath: string;

  beforeEach(async () => {
    dbPath = tempDatabasePath("ve-mcp");
    store = await SqliteStateStore.create(dbPath);
  });

  afterEach(() => {
    store.close();
    cleanupTempDatabase(dbPath);
  });

  async function makeAgent(name: string): Promise<AgentId> {
    const agent = await store.createAgent({
      name,
      type: "coding",
      modelConfigJson: "{}",
      systemPromptId: "system_generic_code",
      instructionsPromptId: "instructions_generic_code",
    });
    return agent.id;
  }

  it("stores servers and the agents that select them", async () => {
    const docs = await store.createMcpServer({
      name: "docs",
      url: "https://docs.example.com/mcp",
      headers: { Authorization: "v1:encrypted" },
      tools: [{ name: "search", access: "read", enabled: true }],
    });
    const tracker = await store.createMcpServer({ name: "tracker", url: "https://tracker.example.com/mcp", codingAccess: "write" });
    expect(docs).toMatchObject({ codingAccess: "read", reviewAccess: "read", enabled: true, headers: { Authorization: "v1:encrypted" } });

    const updated = await store.updateMcpServer(docs.id, { enabled: false, tools: [] });
    expect(updated).toMatchObject({ enabled: false, tools: [], url: "https://docs.example.com/mcp" });
    expect((await store.listMcpServers()).map((server) => server.name)).toEqual(["docs", "tracker"]);

    const agentId = await makeAgent("coder");
    await store.setAgentMcpServers(agentId, [
      { mcpServerId: tracker.id, allowWrite: true },
      { mcpServerId: docs.id, allowWrite: false },
    ]);
    expect((await store.getAgentMcpServers(agentId)).map(({ binding, server }) => [server.name, binding.allowWrite]))
      .toEqual([["docs", false], ["tracker", true]]);
    expect(await store.countAgentsByMcpServer()).toEqual(new Map([[docs.id, 1], [tracker.id, 1]]));

    await store.setAgentMcpServers(agentId, [{ mcpServerId: docs.id, allowWrite: false }]);
    await store.deleteMcpServer(docs.id);
    expect(await store.getAgentMcpServers(agentId)).toEqual([]);
    expect(await store.getMcpServerById(docs.id)).toBeNull();
  });

  it("drops an agent's selections when the agent is deleted", async () => {
    const server = await store.createMcpServer({ name: "docs", url: "https://docs.example.com/mcp" });
    const agentId = await makeAgent("coder");
    await store.setAgentMcpServers(agentId, [{ mcpServerId: server.id, allowWrite: false }]);

    await store.deleteAgent(agentId);

    expect(await store.countAgentsByMcpServer()).toEqual(new Map());
  });

  it("rejects a second server with the same name", async () => {
    await store.createMcpServer({ name: "docs", url: "https://a.example.com/mcp" });
    await expect(store.createMcpServer({ name: "docs", url: "https://b.example.com/mcp" })).rejects.toThrow();
  });
});

describe("MCP server rules", () => {
  const server = {
    tools: parseMcpToolRules([
      { name: "search", access: "read" },
      { name: "create_issue", access: "write" },
      { name: "delete_issue", access: "write", enabled: false },
    ]),
    codingAccess: "write" as const,
    reviewAccess: "read" as const,
  };

  it("unlocks enabled write tools only when the server ceiling and the agent allow writes", () => {
    expect(effectiveMcpTools(server, "coding", true)).toEqual(["search", "create_issue"]);
    expect(effectiveMcpTools(server, "coding", false)).toEqual(["search"]);
    expect(effectiveMcpTools(server, "review", true)).toEqual(["search"]);
    expect(effectiveMcpTools({ ...server, reviewAccess: "none" }, "review", false)).toEqual([]);
  });

  it.each([
    ["http://docs.example.com/mcp", /https/],
    ["https://user:pw@docs.example.com/mcp", /credentials/],
    ["not a url", /absolute URL/],
  ])("rejects the URL %s", (url, message) => {
    expect(() => normalizeMcpServerUrl(url)).toThrow(message);
  });

  it("derives the egress endpoint from the URL", () => {
    expect(mcpServerEgressHost(normalizeMcpServerUrl("https://docs.example.com/mcp"))).toBe("docs.example.com:443");
    expect(mcpServerEgressHost("https://mcp.internal:8443/v1")).toBe("mcp.internal:8443");
  });

  it("rejects duplicate tools and unknown access levels", () => {
    expect(() => parseMcpToolRules([{ name: "a", access: "read" }, { name: "a", access: "write" }])).toThrow(/listed twice/);
    expect(() => parseMcpToolRules([{ name: "a", access: "admin" }])).toThrow(/read or write/);
  });
});
