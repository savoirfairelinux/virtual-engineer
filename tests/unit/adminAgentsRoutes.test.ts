import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Server } from "node:http";
import { SqliteStateStore } from "../../src/state/stateStore.js";
import { createAdminServer, type AdminServerDependencies } from "../../src/admin/adminServer.js";
import { fetchAvailableModelsWithPat } from "../../src/agents/copilotModelsService.js";
import { tempDatabasePath } from "./helpers/tempDatabase.js";
import { PluginManager } from "../../src/plugins/pluginManager.js";
import { registerBuiltinPlugins } from "../../src/plugins/init.js";
import { encryptToken } from "../../src/utils/encryption.js";

const ADMIN_SECRET = "agent-routes-admin-secret";

registerBuiltinPlugins();

// Partially mock copilotModelsService: replace the SDK-based PAT function with
// a vi.fn() to avoid spawning the copilot CLI process in unit tests.
vi.mock("../../src/agents/copilotModelsService.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/agents/copilotModelsService.js")>();
  return { ...actual, fetchAvailableModelsWithPat: vi.fn() };
});

function tempDbPath(): string {
  return tempDatabasePath("ve-admin-agents");
}

interface FetchResult {
  status: number;
  body: Record<string, unknown> | null;
}

async function rest(server: Server, path: string, opts: { method?: string; body?: unknown } = {}): Promise<FetchResult> {
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Server not bound");
  const url = `http://127.0.0.1:${addr.port}${path}`;
  const init: RequestInit = { method: opts.method ?? "GET" };
  if (opts.body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let parsed: Record<string, unknown> | null = null;
  if (text) {
    try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* leave null */ }
  }
  return { status: res.status, body: parsed };
}

function makeDeps(store: SqliteStateStore): AdminServerDependencies {
  const pluginManager = new PluginManager(store, { adminAuthSecret: ADMIN_SECRET });
  return {
    stateStore: {
      getActiveTasks: vi.fn(async () => []),
      getAllTasks: vi.fn(async () => []),
      getTask: vi.fn(async () => null),
      getAgentCycles: vi.fn(async () => []),
      getAgentCycleEvents: vi.fn(async () => []),
      getStateTransitions: vi.fn(async () => []),
      pauseTask: vi.fn(async () => { throw new Error("not impl"); }),
      resumeTask: vi.fn(async () => { throw new Error("not impl"); }),
      retryTask: vi.fn(async () => { throw new Error("not impl"); }),
      abandonTask: vi.fn(async () => { throw new Error("not impl"); }),
      deleteTask: vi.fn(async () => {}),
      getChangesForTask: vi.fn(async () => []),
      getChangesForTasks: vi.fn(async () => []),
      deleteTaskGroup: vi.fn(async () => {}),
      getCostSummary: vi.fn(async () => ({ totalUsd: 0, totalAiCredits: 0, totalPremiumRequests: 0, totalRuns: 0, totalTokens: { input: 0, output: 0, cached: 0, cacheWrite: 0 }, totalRunsWithTokens: 0, perProject: [], sinceEpochSeconds: null })),
      getModelUsageSummary: vi.fn(async () => ({ byModel: [], perProject: [], totalRuns: 0, totalUsd: 0, totalTokens: { input: 0, output: 0, cached: 0, cacheWrite: 0 }, sinceEpochSeconds: null })),
    },
    allowUnauthenticatedAdmin: true,
    agentStore: store,
    promptStore: store,
    projectStore: store,
    integrationStore: store,
    mcpServerStore: store,
    pluginManager,
    config: {
      nodeEnv: "test",
      logLevel: "error",
      maxAgentCycles: 3,
      maxRetryAttempts: 5,
      pollingIntervalMs: 30000,
      adminAuthSecret: ADMIN_SECRET,
    },
    polling: { isRunning: () => false, getIntervals: () => ({ intervalMs: 30000 }) },
    providers: [],
  };
}

describe("Admin API — Agent routes (/api/admin/agents)", () => {
  let store: SqliteStateStore;
  let server: Server;

  beforeEach(async () => {
    store = await SqliteStateStore.create(tempDbPath());
    const deps = makeDeps(store);
    server = createAdminServer(deps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    store.close();
  });

  it("GET / returns empty list initially", async () => {
    const r = await rest(server, "/api/admin/agents");
    expect(r.status).toBe(200);
    expect(r.body?.["agents"]).toEqual([]);
  });

  it("POST / creates an agent and masks secret fields on response", async () => {
    const r = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Coding Bot",
        type: "coding",
        modelConfig: { model: "gpt-4.1", githubToken: "ghp_secret", apiKey: "sk-1" },
        systemPromptId: "system_generic_code",
        instructionsPromptId: "instructions_generic_code",
        maxConcurrent: 2,
        enabled: true,
      },
    });
    expect(r.status).toBe(201);
    const agent = r.body?.["agent"] as Record<string, unknown>;
    expect(agent["name"]).toBe("Coding Bot");
    expect(agent["maxConcurrent"]).toBe(2);
    const cfg = agent["modelConfig"] as Record<string, unknown>;
    expect(cfg["model"]).toBe("gpt-4.1");
    expect(cfg["githubToken"]).toBe("********");
    expect(cfg["apiKey"]).toBe("********");
  });

  it("POST / returns 400 for invalid type", async () => {
    const r = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: { name: "Bad", type: "wrong", modelConfig: {} },
    });
    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toContain("Agent type must be either 'coding' or 'review'");
  });

  it.each([
    ["many", "Max concurrent must be a number"],
    [1.5, "Max concurrent must be an integer"],
    [0, "Max concurrent must be at least 1"],
  ])("preserves actionable concurrency validation for %s", async (value, message) => {
    const response = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Invalid concurrency", type: "coding", maxConcurrent: value,
        systemPromptId: "system_generic_code", instructionsPromptId: "instructions_generic_code",
      },
    });
    expect(response.status).toBe(400);
    expect(response.body?.["error"]).toContain(message);
  });

  it("POST / returns 400 when name missing", async () => {
    const r = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: { type: "coding", modelConfig: {} },
    });
    expect(r.status).toBe(400);
  });

  it("POST / returns 400 when either required prompt is missing", async () => {
    const withoutSystem = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Missing system prompt",
        type: "coding",
        modelConfig: {},
        instructionsPromptId: "instructions_generic_code",
      },
    });
    const withoutInstructions = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Missing instructions prompt",
        type: "review",
        modelConfig: {},
        systemPromptId: "system_review",
      },
    });

    expect(withoutSystem.status).toBe(400);
    expect(withoutInstructions.status).toBe(400);
  });

  it("POST / returns 400 when a selected prompt does not exist", async () => {
    const r = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Unknown prompt",
        type: "coding",
        modelConfig: {},
        systemPromptId: "missing-system",
        instructionsPromptId: "instructions_generic_code",
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/missing-system.*not found/i);
  });

  it("POST / returns 400 when selected prompts have the wrong roles", async () => {
    const r = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Swapped prompts",
        type: "coding",
        modelConfig: {},
        systemPromptId: "instructions_generic_code",
        instructionsPromptId: "system_generic_code",
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/not a System Prompt/i);
  });

  it("POST / returns 400 when the feedback prompt has the wrong role", async () => {
    const r = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Wrong feedback prompt",
        type: "coding",
        modelConfig: {},
        systemPromptId: "system_generic_code",
        instructionsPromptId: "instructions_generic_code",
        feedbackInstructionsPromptId: "system_generic_code",
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/feedback.*not an Instructions Prompt/i);
  });

  it("GET /:id returns 404 for unknown agent", async () => {
    const r = await rest(server, "/api/admin/agents/nope");
    expect(r.status).toBe(404);
  });

  it("GET /:id returns the agent with masked secrets", async () => {
    const created = await store.createAgent({
      name: "Bot",
      type: "coding",
      modelConfigJson: JSON.stringify({ model: "gpt-4.1", githubToken: "tok" }),
      systemPromptId: "system_generic_code",
      instructionsPromptId: "instructions_generic_code",
    });
    const r = await rest(server, `/api/admin/agents/${created.id}`);
    expect(r.status).toBe(200);
    const agent = r.body?.["agent"] as Record<string, unknown>;
    const cfg = agent["modelConfig"] as Record<string, unknown>;
    expect(cfg["githubToken"]).toBe("********");
  });

  it("PUT /:id preserves secret when masked sentinel is sent", async () => {
    const created = await store.createAgent({
      name: "Bot",
      type: "coding",
      modelConfigJson: JSON.stringify({ model: "gpt-4.1", githubToken: "real-token" }),
      systemPromptId: "system_generic_code",
      instructionsPromptId: "instructions_generic_code",
    });
    const r = await rest(server, `/api/admin/agents/${created.id}`, {
      method: "PUT",
      body: { modelConfig: { model: "gpt-4o", githubToken: "********" } },
    });
    expect(r.status).toBe(200);
    const stored = await store.getAgentById(created.id);
    const cfg = JSON.parse(stored!.modelConfigJson) as Record<string, unknown>;
    expect(cfg["model"]).toBe("gpt-4o");
    expect(cfg["githubToken"]).toBe("real-token");
  });

  it("PUT /:id overwrites secret when a new value is sent", async () => {
    const created = await store.createAgent({
      name: "Bot",
      type: "coding",
      modelConfigJson: JSON.stringify({ githubToken: "old" }),
      systemPromptId: "system_generic_code",
      instructionsPromptId: "instructions_generic_code",
    });
    await rest(server, `/api/admin/agents/${created.id}`, {
      method: "PUT",
      body: { modelConfig: { githubToken: "new-token" } },
    });
    const stored = await store.getAgentById(created.id);
    const cfg = JSON.parse(stored!.modelConfigJson) as Record<string, unknown>;
    expect(cfg["githubToken"]).toBe("new-token");
  });

  it("PUT /:id rejects clearing either required prompt", async () => {
    const created = await store.createAgent({
      name: "Bot",
      type: "coding",
      modelConfigJson: "{}",
      systemPromptId: "system_generic_code",
      instructionsPromptId: "instructions_generic_code",
    });

    const systemResult = await rest(server, `/api/admin/agents/${created.id}`, {
      method: "PUT",
      body: { systemPromptId: null },
    });
    const instructionsResult = await rest(server, `/api/admin/agents/${created.id}`, {
      method: "PUT",
      body: { instructionsPromptId: null },
    });

    expect(systemResult.status).toBe(400);
    expect(instructionsResult.status).toBe(400);
  });

  it("PUT /:id returns 400 when the feedback prompt does not exist", async () => {
    const created = await store.createAgent({
      name: "Bot",
      type: "coding",
      modelConfigJson: "{}",
      systemPromptId: "system_generic_code",
      instructionsPromptId: "instructions_generic_code",
    });

    const r = await rest(server, `/api/admin/agents/${created.id}`, {
      method: "PUT",
      body: { feedbackInstructionsPromptId: "missing-feedback" },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/missing-feedback.*not found/i);
  });

  it("DELETE /:id returns 204 on success", async () => {
    const a = await store.createAgent({
      name: "X", type: "coding", modelConfigJson: "{}",
      systemPromptId: "system_generic_code", instructionsPromptId: "instructions_generic_code",
    });
    const r = await rest(server, `/api/admin/agents/${a.id}`, { method: "DELETE" });
    expect(r.status).toBe(204);
    expect(await store.getAgentById(a.id)).toBeNull();
  });

  it("DELETE /:id returns 409 when a project still references the agent", async () => {
    const a = await store.createAgent({
      name: "X", type: "coding", modelConfigJson: "{}",
      systemPromptId: "system_generic_code", instructionsPromptId: "instructions_generic_code",
    });
    await store.createProject({ name: "P", type: "coding", agentId: a.id });
    const r = await rest(server, `/api/admin/agents/${a.id}`, { method: "DELETE" });
    expect(r.status).toBe(409);
    expect((r.body?.["message"] as string)).toMatch(/referenced/);
  });

  it("PATCH /:id/enable and /disable toggle the flag", async () => {
    const a = await store.createAgent({
      name: "X", type: "coding", modelConfigJson: "{}", enabled: false,
      systemPromptId: "system_generic_code", instructionsPromptId: "instructions_generic_code",
    });
    const r1 = await rest(server, `/api/admin/agents/${a.id}/enable`, { method: "PATCH" });
    expect(r1.status).toBe(204);
    expect((await store.getAgentById(a.id))?.enabled).toBe(true);
    const r2 = await rest(server, `/api/admin/agents/${a.id}/disable`, { method: "PATCH" });
    expect(r2.status).toBe(204);
    expect((await store.getAgentById(a.id))?.enabled).toBe(false);
  });

  it("GET / includes projectCount per agent", async () => {
    const a = await store.createAgent({
      name: "X", type: "coding", modelConfigJson: "{}",
      systemPromptId: "system_generic_code", instructionsPromptId: "instructions_generic_code",
    });
    await store.createProject({ name: "P1", type: "coding", agentId: a.id });
    await store.createProject({ name: "P2", type: "coding", agentId: a.id });
    const r = await rest(server, "/api/admin/agents");
    const agents = r.body?.["agents"] as Array<Record<string, unknown>>;
    expect(agents[0]?.["projectCount"]).toBe(2);
  });

  it("POST / accepts integrationId and returns it in the response", async () => {
    // Create a copilot integration first
    await store.upsertIntegration({
      id: "copilot-1",
      provider: "copilot",
      name: "Copilot",
      configJson: JSON.stringify({ apiKey: "ghp_test" }),
      enabled: true,
    });
    const r = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Linked Bot",
        type: "coding",
        modelConfig: {},
        integrationId: "copilot-1",
        systemPromptId: "system_generic_code",
        instructionsPromptId: "instructions_generic_code",
      },
    });
    expect(r.status).toBe(201);
    const agent = r.body?.["agent"] as Record<string, unknown>;
    expect(agent["integrationId"]).toBe("copilot-1");
  });

  it("POST / canonicalizes a Copilot native review agent", async () => {
    await store.upsertIntegration({
      id: "copilot-native",
      provider: "copilot",
      name: "Copilot Native",
      configJson: "{}",
      enabled: true,
    });

    const r = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Native Reviewer",
        type: "review",
        integrationId: "copilot-native",
        modelConfig: {
          model: "gpt-4.1",
          providerOptions: {
            reviewStrategy: "copilot_native",
            reasoningEffort: "high",
            keepMe: true,
          },
        },
        systemPromptId: "system_review",
        instructionsPromptId: "instructions_review",
        feedbackInstructionsPromptId: "instructions_feedback_code",
      },
    });

    expect(r.status).toBe(201);
    const agent = r.body?.["agent"] as Record<string, unknown>;
    expect(agent["reviewStrategy"]).toBe("copilot_native");
    expect(agent["model"]).toBeNull();
    expect(agent["feedbackInstructionsPromptId"]).toBeNull();
    expect(agent["modelConfig"]).toEqual({
      providerOptions: {
        reviewStrategy: "copilot_native",
        keepMe: true,
      },
    });
  });

  it("POST / round-trips deep review and rejects invalid review depths", async () => {
    await store.upsertIntegration({ id: "copilot-deep", provider: "copilot", name: "Copilot", configJson: "{}", enabled: true });
    const post = (body: Record<string, unknown>): ReturnType<typeof rest> => rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Deep Reviewer",
        type: "review",
        integrationId: "copilot-deep",
        systemPromptId: "system_review",
        instructionsPromptId: "instructions_review",
        ...body,
      },
    });

    const created = await post({ modelConfig: { providerOptions: { reviewDepth: "deep" } } });
    expect(created.status).toBe(201);
    expect((created.body?.["agent"] as Record<string, unknown>)["reviewDepth"]).toBe("deep");

    const native = await post({ modelConfig: { providerOptions: { reviewStrategy: "copilot_native", reviewDepth: "deep" } } });
    expect(native.status).toBe(400);
    expect(native.body?.["error"]).toMatch(/deep review requires the VE direct/i);

    const coding = await post({
      type: "coding",
      systemPromptId: "system_generic_code",
      instructionsPromptId: "instructions_generic_code",
      modelConfig: { providerOptions: { reviewDepth: "deep" } },
    });
    expect(coding.status).toBe(400);
    expect(coding.body?.["error"]).toMatch(/only available for review agents/i);

    const unknown = await post({ modelConfig: { providerOptions: { reviewDepth: "deepest" } } });
    expect(unknown.status).toBe(400);
    expect(unknown.body?.["error"]).toMatch(/unknown review depth 'deepest'/i);
  });

  it("stores MCP server selections and enforces the server ceilings and the agent provider", async () => {
    await store.upsertIntegration({ id: "copilot-mcp", provider: "copilot", name: "Copilot", configJson: "{}", enabled: true });
    await store.upsertIntegration({ id: "aider-mcp", provider: "aider", name: "Aider", configJson: "{}", enabled: true });
    const tracker = await store.createMcpServer({
      name: "tracker",
      url: "https://tracker.example.com/mcp",
      tools: [{ name: "create_issue", access: "write", enabled: true }],
      codingAccess: "write",
      reviewAccess: "none",
    });
    const post = (body: Record<string, unknown>): ReturnType<typeof rest> => rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "MCP coder",
        type: "coding",
        integrationId: "copilot-mcp",
        systemPromptId: "system_generic_code",
        instructionsPromptId: "instructions_generic_code",
        ...body,
      },
    });

    const created = await post({ mcpServers: [{ id: tracker.id, allowWrite: true }] });
    expect(created.status).toBe(201);
    const agent = created.body?.["agent"] as Record<string, unknown>;
    expect(agent["mcpServers"]).toEqual([{ id: tracker.id, allowWrite: true }]);
    const detail = await rest(server, `/api/admin/agents/${agent["id"] as string}`);
    expect((detail.body?.["agent"] as Record<string, unknown>)["mcpServers"]).toEqual([{ id: tracker.id, allowWrite: true }]);

    await store.updateMcpServer(tracker.id, { codingAccess: "read" });
    const unrelatedUpdate = await rest(server, `/api/admin/agents/${agent["id"] as string}`, {
      method: "PUT",
      body: { name: "MCP coder renamed" },
    });
    expect(unrelatedUpdate.status).toBe(200);
    expect((unrelatedUpdate.body?.["agent"] as Record<string, unknown>)["mcpServers"])
      .toEqual([{ id: tracker.id, allowWrite: true }]);

    const asReview = await rest(server, `/api/admin/agents/${agent["id"] as string}`, {
      method: "PUT",
      body: { type: "review", systemPromptId: "system_review", instructionsPromptId: "instructions_review" },
    });
    expect(asReview.status).toBe(400);
    expect(asReview.body?.["error"]).toMatch(/not available to review agents/i);

    const aider = await post({ integrationId: "aider-mcp", mcpServers: [{ id: tracker.id }] });
    expect(aider.status).toBe(400);
    expect(aider.body?.["error"]).toMatch(/require a copilot or claude agent integration/i);

    await store.updateMcpServer(tracker.id, { codingAccess: "read" });
    const write = await post({ mcpServers: [{ id: tracker.id, allowWrite: true }] });
    expect(write.status).toBe(400);
    expect(write.body?.["error"]).toMatch(/does not allow write tools for coding agents/i);

    const disabled = await store.createMcpServer({
      name: "disabled", url: "https://disabled.example.com/mcp",
      codingAccess: "read", reviewAccess: "none", enabled: false,
    });
    const newBinding = await post({ mcpServers: [{ id: disabled.id }] });
    expect(newBinding.status).toBe(400);
    expect(newBinding.body?.["error"]).toMatch(/disabled/i);

    await store.setAgentMcpServers(agent["id"] as string, [
      { mcpServerId: tracker.id, allowWrite: true }, { mcpServerId: disabled.id, allowWrite: false },
    ]);
    await store.updateMcpServer(tracker.id, { codingAccess: "none" });
    const removed = await rest(server, `/api/admin/agents/${agent["id"] as string}`, {
      method: "PUT",
      body: { mcpServers: [{ id: tracker.id, allowWrite: true }] },
    });
    expect(removed.status).toBe(200);
    expect((removed.body?.["agent"] as Record<string, unknown>)["mcpServers"])
      .toEqual([{ id: tracker.id, allowWrite: true }]);

    const missing = await post({ mcpServers: [{ id: "missing" }] });
    expect(missing.status).toBe(400);
    expect(missing.body?.["error"]).toMatch(/not found/i);
  });

  it("POST / round-trips review code tools and rejects unsupported configurations", async () => {
    await store.upsertIntegration({ id: "copilot-tools", provider: "copilot", name: "Copilot", configJson: "{}", enabled: true });
    await store.upsertIntegration({ id: "aider-tools", provider: "aider", name: "Aider", configJson: "{}", enabled: true });
    const post = (body: Record<string, unknown>): ReturnType<typeof rest> => rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Tool Reviewer",
        type: "review",
        integrationId: "copilot-tools",
        systemPromptId: "system_review",
        instructionsPromptId: "instructions_review",
        ...body,
      },
    });

    const created = await post({ modelConfig: { providerOptions: { reviewCodeTools: ["code_graph", "git_history"] } } });
    expect(created.status).toBe(201);
    expect((created.body?.["agent"] as Record<string, unknown>)["reviewCodeTools"]).toEqual(["code_graph", "git_history"]);

    const aider = await post({ integrationId: "aider-tools", modelConfig: { providerOptions: { reviewCodeTools: ["git_history"] } } });
    expect(aider.status).toBe(400);
    expect(aider.body?.["error"]).toMatch(/require a copilot or claude agent integration/i);

    const native = await post({ modelConfig: { providerOptions: { reviewStrategy: "copilot_native", reviewCodeTools: ["git_history"] } } });
    expect(native.status).toBe(400);
    expect(native.body?.["error"]).toMatch(/code tools require the VE direct/i);

    const unknown = await post({ modelConfig: { providerOptions: { reviewCodeTools: ["shell"] } } });
    expect(unknown.status).toBe(400);
    expect(unknown.body?.["error"]).toMatch(/unknown review code tool 'shell'/i);
  });

  it("POST / rejects Copilot native review for coding agents", async () => {
    await store.upsertIntegration({
      id: "copilot-coding",
      provider: "copilot",
      name: "Copilot",
      configJson: "{}",
      enabled: true,
    });

    const r = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Invalid Native Agent",
        type: "coding",
        integrationId: "copilot-coding",
        modelConfig: { providerOptions: { reviewStrategy: "copilot_native" } },
        systemPromptId: "system_generic_code",
        instructionsPromptId: "instructions_generic_code",
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/only available for review agents/i);
  });

  it("POST / rejects native review when the linked provider does not support it", async () => {
    await store.upsertIntegration({
      id: "claude-native",
      provider: "claude",
      name: "Claude",
      configJson: "{}",
      enabled: true,
    });

    const r = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Wrong Provider",
        type: "review",
        integrationId: "claude-native",
        modelConfig: { providerOptions: { reviewStrategy: "copilot_native" } },
        systemPromptId: "system_review",
        instructionsPromptId: "instructions_review",
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/does not support.*copilot_native/i);
  });

  it("POST / accepts a valid Claude toolAuthorization", async () => {
    await store.upsertIntegration({
      id: "claude-toolauth",
      provider: "claude",
      name: "Claude",
      configJson: "{}",
      enabled: true,
    });

    const r = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Locked-down Claude",
        type: "coding",
        integrationId: "claude-toolauth",
        modelConfig: {
          providerOptions: {
            toolAuthorization: { blockedTools: ["Bash"] },
          },
        },
        systemPromptId: "system_generic_code",
        instructionsPromptId: "instructions_generic_code",
      },
    });

    expect(r.status).toBe(201);
    const agent = r.body?.["agent"] as Record<string, unknown>;
    expect(agent["modelConfig"]).toEqual({
      providerOptions: {
        toolAuthorization: { blockedTools: ["Bash"] },
      },
    });
  });

  it("POST / rejects allowedTools (no longer supported)", async () => {
    await store.upsertIntegration({
      id: "claude-floor",
      provider: "claude",
      name: "Claude",
      configJson: "{}",
      enabled: true,
    });

    const r = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Bad Floor",
        type: "coding",
        integrationId: "claude-floor",
        modelConfig: {
          providerOptions: {
            toolAuthorization: { allowedTools: ["WebFetch"] },
          },
        },
        systemPromptId: "system_generic_code",
        instructionsPromptId: "instructions_generic_code",
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/allowedTools is not supported/i);
  });

  it("POST / rejects blocking a review-floor tool for a review agent", async () => {
    await store.upsertIntegration({
      id: "claude-review-floor",
      provider: "claude",
      name: "Claude",
      configJson: "{}",
      enabled: true,
    });

    const r = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Bad Review Floor",
        type: "review",
        integrationId: "claude-review-floor",
        modelConfig: {
          providerOptions: {
            toolAuthorization: { blockedTools: ["Read"] },
          },
        },
        systemPromptId: "system_review",
        instructionsPromptId: "instructions_review",
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/required for review/i);
  });

  it("POST / rejects toolAuthorization for an unsupported provider", async () => {
    await store.upsertIntegration({
      id: "redmine-unsupported",
      provider: "redmine",
      name: "Redmine",
      configJson: "{}",
      enabled: true,
    });

    const r = await rest(server, "/api/admin/agents", {
      method: "POST",
      body: {
        name: "Mock Toolauth",
        type: "coding",
        integrationId: "redmine-unsupported",
        modelConfig: {
          providerOptions: {
            toolAuthorization: { blockedTools: ["Read"] },
          },
        },
        systemPromptId: "system_generic_code",
        instructionsPromptId: "instructions_generic_code",
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/not supported by provider 'redmine'/i);
  });

  it("PUT /:id updates integrationId", async () => {
    await store.upsertIntegration({
      id: "copilot-2",
      provider: "copilot",
      name: "Copilot 2",
      configJson: JSON.stringify({ apiKey: "ghp_test" }),
      enabled: true,
    });
    const a = await store.createAgent({
      name: "Bot",
      type: "coding",
      modelConfigJson: "{}",
      systemPromptId: "system_generic_code",
      instructionsPromptId: "instructions_generic_code",
    });
    const r = await rest(server, `/api/admin/agents/${a.id}`, {
      method: "PUT",
      body: { integrationId: "copilot-2" },
    });
    expect(r.status).toBe(200);
    const stored = await store.getAgentById(a.id);
    expect(stored?.integrationId).toBe("copilot-2");
  });

  it("PUT /:id canonicalizes the complete agent state when enabling native review", async () => {
    await store.upsertIntegration({
      id: "copilot-edit-native",
      provider: "copilot",
      name: "Copilot",
      configJson: "{}",
      enabled: true,
    });
    const agent = await store.createAgent({
      name: "Direct Reviewer",
      type: "review",
      integrationId: "copilot-edit-native",
      modelConfigJson: JSON.stringify({
        model: "gpt-4.1",
        providerOptions: { reasoningEffort: "high", keepMe: true },
      }),
      systemPromptId: "system_review",
      instructionsPromptId: "instructions_review",
      feedbackInstructionsPromptId: "instructions_feedback_code",
    });

    const r = await rest(server, `/api/admin/agents/${agent.id}`, {
      method: "PUT",
      body: {
        modelConfig: {
          providerOptions: {
            reviewStrategy: "copilot_native",
            reasoningEffort: "low",
            keepMe: true,
          },
        },
      },
    });

    expect(r.status).toBe(200);
    const updated = r.body?.["agent"] as Record<string, unknown>;
    expect(updated["reviewStrategy"]).toBe("copilot_native");
    expect(updated["model"]).toBeNull();
    expect(updated["feedbackInstructionsPromptId"]).toBeNull();
    expect(updated["modelConfig"]).toEqual({
      providerOptions: { reviewStrategy: "copilot_native", keepMe: true },
    });
  });

  it("GET /:id/available-models returns models for PAT-mode linked integration", async () => {
    await store.upsertIntegration({
      id: "copilot-pat",
      provider: "copilot",
      name: "Copilot PAT",
      configJson: JSON.stringify({ authMode: "pat", token: "github_pat_test123" }),
      enabled: true,
    });
    const agent = await store.createAgent({
      name: "PAT Bot",
      type: "coding",
      modelConfigJson: "{}",
      integrationId: "copilot-pat",
      systemPromptId: "system_generic_code",
      instructionsPromptId: "instructions_generic_code",
    });

    try {
      // PAT mode uses SDK (CLI subprocess) — mock it to avoid spawning copilot CLI
      vi.mocked(fetchAvailableModelsWithPat).mockResolvedValueOnce([
        { id: "gpt-4o", name: "GPT-4o", vendor: "Microsoft", version: "gpt-4o", category: "versatile" },
      ]);

      const r = await rest(server, `/api/admin/agents/${agent.id}/available-models`);
      expect(r.status).toBe(200);
      const models = r.body?.["models"] as Array<Record<string, unknown>>;
      expect(models).toHaveLength(1);
      expect(models[0]?.["id"]).toBe("gpt-4o");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("GET /:id/available-models decrypts a PAT from the linked integration", async () => {
    const encryptedPat = encryptToken("github_pat_encrypted123", ADMIN_SECRET);
    await store.upsertIntegration({
      id: "copilot-encrypted-pat",
      provider: "copilot",
      name: "Copilot encrypted PAT",
      configJson: JSON.stringify({ authMode: "pat", token: encryptedPat }),
      enabled: true,
    });
    const agent = await store.createAgent({
      name: "Encrypted PAT Bot",
      type: "coding",
      modelConfigJson: "{}",
      integrationId: "copilot-encrypted-pat",
      systemPromptId: "system_generic_code",
      instructionsPromptId: "instructions_generic_code",
    });
    vi.mocked(fetchAvailableModelsWithPat).mockResolvedValueOnce([]);

    const response = await rest(server, `/api/admin/agents/${agent.id}/available-models`);

    expect(response.status).toBe(200);
    expect(fetchAvailableModelsWithPat).toHaveBeenCalledWith("github_pat_encrypted123");
  });

  it("GET /:id/available-models returns a controlled error for an undecryptable token", async () => {
    vi.mocked(fetchAvailableModelsWithPat).mockClear();
    await store.upsertIntegration({
      id: "copilot-invalid-token",
      provider: "copilot",
      name: "Copilot invalid token",
      configJson: JSON.stringify({ authMode: "pat", token: "veenc:v1:not-valid-ciphertext" }),
      enabled: true,
    });
    const agent = await store.createAgent({
      name: "Invalid token bot",
      type: "coding",
      modelConfigJson: "{}",
      integrationId: "copilot-invalid-token",
      systemPromptId: "system_generic_code",
      instructionsPromptId: "instructions_generic_code",
    });

    const response = await rest(server, `/api/admin/agents/${agent.id}/available-models`);

    expect(response.status).toBe(400);
    expect(response.body?.["error"]).toBe("Stored token cannot be decrypted; reconnect OAuth.");
    expect(fetchAvailableModelsWithPat).not.toHaveBeenCalled();
  });

  it("GET /:id/available-models fails closed when the plugin manager is unavailable", async () => {
    vi.mocked(fetchAvailableModelsWithPat).mockClear();
    await store.upsertIntegration({
      id: "copilot-no-plugin-manager",
      provider: "copilot",
      name: "Copilot without plugin manager",
      configJson: JSON.stringify({ authMode: "pat", token: "veenc:v1:not-valid-ciphertext" }),
      enabled: true,
    });
    const agent = await store.createAgent({
      name: "No plugin manager bot",
      type: "coding",
      modelConfigJson: "{}",
      integrationId: "copilot-no-plugin-manager",
      systemPromptId: "system_generic_code",
      instructionsPromptId: "instructions_generic_code",
    });
    const depsWithoutPluginManager = makeDeps(store);
    delete depsWithoutPluginManager.pluginManager;
    const noPluginManagerServer = createAdminServer(depsWithoutPluginManager);
    await new Promise<void>((resolve) => noPluginManagerServer.listen(0, "127.0.0.1", resolve));

    try {
      const response = await rest(noPluginManagerServer, `/api/admin/agents/${agent.id}/available-models`);

      expect(response.status).toBe(501);
      expect(response.body?.["error"]).toBe("Plugin manager not available");
      expect(fetchAvailableModelsWithPat).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve, reject) => noPluginManagerServer.close((err) => err ? reject(err) : resolve()));
    }
  });
});
