import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminServer } from "../../src/admin/adminServer.js";
import { SECRET_MASK } from "../../src/admin/adminRouteUtils.js";
import { SqliteStateStore } from "../../src/state/stateStore.js";
import { decryptToken } from "../../src/utils/encryption.js";
import { tempDatabasePath } from "./helpers/tempDatabase.js";

const ADMIN_SECRET = "mcp-routes-test-secret-0123456789abcdef";

async function rest(server: Server, path: string, opts: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Server not bound");
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: opts.method ?? "GET",
    ...(opts.body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) as Record<string, unknown> : null };
}

describe("Admin API — MCP servers", () => {
  let store: SqliteStateStore;
  let server: Server;

  beforeEach(async () => {
    store = await SqliteStateStore.create(tempDatabasePath("mcp-routes"));
    server = createAdminServer({
      stateStore: store,
      integrationStore: store,
      promptStore: store,
      projectStore: store,
      agentStore: store,
      mcpServerStore: store,
      allowUnauthenticatedAdmin: true,
      config: { nodeEnv: "test", logLevel: "error", maxAgentCycles: 3, maxRetryAttempts: 5, pollingIntervalMs: 30_000, adminAuthSecret: ADMIN_SECRET },
      polling: { isRunning: () => true, getIntervals: () => ({ intervalMs: 30_000 }) },
      providers: [],
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  });

  const create = (body: Record<string, unknown>): ReturnType<typeof rest> => rest(server, "/api/admin/mcp-servers", {
    method: "POST",
    body: { name: "tracker", url: "https://tracker.example.com/mcp", ...body },
  });

  it("encrypts header values, returns them masked, and keeps them when the mask is sent back", async () => {
    const created = await create({
      headers: { Authorization: "Bearer secret-1" },
      tools: [{ name: "search", access: "read" }, { name: "create_issue", access: "write" }],
      codingAccess: "write",
    });
    expect(created.status).toBe(201);
    const api = created.body?.["server"] as Record<string, unknown>;
    expect(api).toMatchObject({
      headers: { Authorization: SECRET_MASK },
      codingAccess: "write",
      reviewAccess: "read",
      tools: [
        { name: "search", access: "read", enabled: true },
        { name: "create_issue", access: "write", enabled: true },
      ],
    });
    const id = api["id"] as string;
    const stored = await store.getMcpServerById(id);
    expect(stored?.headers["Authorization"]).not.toContain("secret-1");
    expect(decryptToken(stored?.headers["Authorization"] ?? "", ADMIN_SECRET)).toBe("Bearer secret-1");

    const kept = await rest(server, `/api/admin/mcp-servers/${id}`, {
      method: "PUT",
      body: { headers: { Authorization: SECRET_MASK, "X-Team": "core" }, description: "Issue tracker" },
    });
    expect(kept.status).toBe(200);
    const updated = await store.getMcpServerById(id);
    expect(updated?.headers["Authorization"]).toBe(stored?.headers["Authorization"]);
    expect(decryptToken(updated?.headers["X-Team"] ?? "", ADMIN_SECRET)).toBe("core");

    const options = await rest(server, "/api/admin/mcp-servers/options");
    const option = (options.body?.["servers"] as Array<Record<string, unknown>>)[0];
    expect(option).toMatchObject({ id, name: "tracker", description: "Issue tracker" });
    expect(option).not.toHaveProperty("url");
    expect(option).not.toHaveProperty("headers");
  });

  it("drops stored headers when the URL changes, unless new values are entered", async () => {
    const created = await create({ headers: { Authorization: "Bearer secret-1" } });
    const id = (created.body?.["server"] as Record<string, string>)["id"];

    const masked = await rest(server, `/api/admin/mcp-servers/${id}`, {
      method: "PUT",
      body: { url: "https://other.example.com/mcp", headers: { Authorization: SECRET_MASK } },
    });
    expect(masked.status).toBe(400);
    expect(masked.body?.["error"]).toMatch(/re-enter the header values/i);

    const moved = await rest(server, `/api/admin/mcp-servers/${id}`, { method: "PUT", body: { url: "https://other.example.com/mcp" } });
    expect(moved.status).toBe(200);
    expect((await store.getMcpServerById(id ?? ""))?.headers).toEqual({});
  });

  it("rejects a masked-header update when the URL and credentials changed concurrently", async () => {
    const created = await create({ headers: { Authorization: "Bearer secret-1" } });
    const id = (created.body?.["server"] as Record<string, string>)["id"] ?? "";
    const applyConditionalUpdate = store.updateMcpServerIfUnchanged.bind(store);
    const conditionalUpdate = vi.spyOn(store, "updateMcpServerIfUnchanged").mockImplementation(
      async (serverId, expected, partial) => {
        await store.updateMcpServer(serverId, { url: "https://other.example.com/mcp", headers: {} });
        return applyConditionalUpdate(serverId, expected, partial);
      },
    );

    const response = await rest(server, `/api/admin/mcp-servers/${id}`, {
      method: "PUT",
      body: { headers: { Authorization: SECRET_MASK } },
    });

    expect(response.status).toBe(409);
    expect(response.body?.["error"]).toMatch(/changed during update/i);
    expect(conditionalUpdate).toHaveBeenCalledOnce();
    expect(await store.getMcpServerById(id)).toMatchObject({
      url: "https://other.example.com/mcp",
      headers: {},
    });
  });

  it.each([
    [{ url: "http://tracker.example.com/mcp" }, 400, /https/],
    [{ name: "ve-code-graph" }, 400, /ve-/],
    [{ tools: [{ name: "x", access: "admin" }] }, 400, /read or write/],
    [{ reviewAccess: "full" }, 400, /none, read or write/],
  ])("rejects %j", async (body, status, message) => {
    const response = await create(body);
    expect(response.status).toBe(status);
    expect(JSON.stringify(response.body)).toMatch(message);
  });

  it("rejects a duplicate name and removes agent selections on delete", async () => {
    const created = await create({});
    expect((await create({})).status).toBe(409);
    const id = (created.body?.["server"] as Record<string, string>)["id"] ?? "";
    const agent = await store.createAgent({ name: "coder", type: "coding", modelConfigJson: "{}", systemPromptId: "system_generic_code", instructionsPromptId: "instructions_generic_code" });
    await store.setAgentMcpServers(agent.id, [{ mcpServerId: id, allowWrite: false }]);

    const listed = await rest(server, "/api/admin/mcp-servers");
    expect((listed.body?.["servers"] as Array<Record<string, unknown>>)[0]?.["agentCount"]).toBe(1);
    expect((await rest(server, `/api/admin/mcp-servers/${id}`, { method: "DELETE" })).status).toBe(204);
    expect(await store.getAgentMcpServers(agent.id)).toEqual([]);
  });
});
