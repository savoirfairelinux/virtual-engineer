import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createAdminServer } from "../../src/admin/adminServer.js";
import type { AdminServerDependencies } from "../../src/admin/adminServer.js";
import type { Server } from "node:http";
import type { AgentAdapter, AgentResult, IntegrationStore, Integration, TaskContext } from "../../src/interfaces.js";
import { registerBuiltinPlugins } from "../../src/plugins/init.js";
import { PluginManager } from "../../src/plugins/pluginManager.js";
import { decryptToken } from "../../src/utils/encryption.js";

const SECRET_MASK = "********";
const TEST_ADMIN_AUTH_SECRET = "integration-route-test-secret";

function makeIntegrationStore(initial: Integration[] = []): IntegrationStore {
  const data = new Map<string, Integration>();
  for (const i of initial) data.set(i.id, { ...i });

  return {
    getIntegrations: vi.fn(async () => [...data.values()]),
    getIntegration: vi.fn(async (id: string) => data.get(id) ?? null),
    upsertIntegration: vi.fn(async (inp: Omit<Integration, "createdAt" | "updatedAt">) => {
      const now = new Date();
      const existing = data.get(inp.id);
      const result: Integration = { ...inp, createdAt: existing?.createdAt ?? now, updatedAt: now };
      data.set(inp.id, result);
      return result;
    }),
    deleteIntegration: vi.fn(async (id: string) => { data.delete(id); }),
    countIntegrationReferences: vi.fn(async (_id: string) => 0),
    setIntegrationEnabled: vi.fn(async (id: string, enabled: boolean) => {
      const existing = data.get(id);
      if (!existing) throw new Error(`Integration not found: ${id}`);
      existing.enabled = enabled;
      existing.updatedAt = new Date();
      return existing;
    }),
  };
}

function makeBaseDeps(overrides: Partial<AdminServerDependencies> = {}): AdminServerDependencies {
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
    config: {
      nodeEnv: "test",
      logLevel: "error",
      adminAuthSecret: TEST_ADMIN_AUTH_SECRET,
      maxAgentCycles: 3,
      maxRetryAttempts: 5,
      pollingIntervalMs: 30000,
    },
    polling: {
      isRunning: () => false,
      getIntervals: () => ({ intervalMs: 30000 }),
    },
    providers: [],
    ...overrides,
  };
}

async function fetchFromServer(server: Server, path: string, options: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Server not bound");
  const url = `http://127.0.0.1:${addr.port}${path}`;
  const requestInit: RequestInit = {
    method: options.method ?? "GET",
  };
  if (options.body) {
    requestInit.headers = { "content-type": "application/json" };
    requestInit.body = JSON.stringify(options.body);
  }
  const res = await fetch(url, requestInit);
  const body = await res.json() as Record<string, unknown>;
  return { status: res.status, body };
}

function makeMockAgentInstance(name: string): AgentAdapter {
  return {
    name,
    buildContainerSpec: vi.fn(() => ({
      image: "virtual-engineer-workspace:latest",
      env: {},
      command: ["node", "/agent-worker/dist/index.js"],
    })),
    execute: vi.fn(async (_context: TaskContext): Promise<AgentResult> => ({
      status: "success",
      modifiedFiles: [],
      summary: `${name} executed`,
      agentLogs: "",
      metadata: {},
    })),
  };
}

describe("Admin API — Plugin & Integration routes", () => {
  let server: Server;
  let integrationStore: IntegrationStore;
  let pluginManager: PluginManager;

  beforeEach(async () => {
    registerBuiltinPlugins();
    integrationStore = makeIntegrationStore();
    pluginManager = new PluginManager(integrationStore, { adminAuthSecret: TEST_ADMIN_AUTH_SECRET });
    pluginManager.registerFactory("redmine", vi.fn(() => makeMockAgentInstance("redmine-mock")));
    pluginManager.registerFactory("gerrit", vi.fn(() => makeMockAgentInstance("gerrit-mock")));
    pluginManager.registerFactory("copilot", vi.fn(() => makeMockAgentInstance("copilot-mock")));
    pluginManager.registerFactory("claude", vi.fn(() => makeMockAgentInstance("claude-mock")));

    const deps = makeBaseDeps({ integrationStore, pluginManager });
    server = createAdminServer(deps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  async function restartWithoutAdminAuthSecret(): Promise<void> {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    integrationStore = makeIntegrationStore();
    pluginManager = new PluginManager(integrationStore);
    server = createAdminServer(makeBaseDeps({
      integrationStore,
      pluginManager,
      config: {
        nodeEnv: "test",
        logLevel: "error",
        adminAuthSecret: undefined,
        maxAgentCycles: 3,
        maxRetryAttempts: 5,
        pollingIntervalMs: 30000,
      },
    }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  }

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  });

  describe("GET /api/admin/plugins", () => {
    it("returns all registered plugin types", async () => {
      const { status, body } = await fetchFromServer(server, "/api/admin/plugins");
      expect(status).toBe(200);
      const plugins = body["plugins"] as Array<{ provider: string }>;
      expect(plugins.length).toBeGreaterThanOrEqual(6);
      const providers = plugins.map((p) => p.provider);
      expect(providers).toContain("redmine");
      expect(providers).toContain("gerrit");
      expect(providers).toContain("gitlab");
      expect(providers).toContain("github");
      expect(providers).toContain("copilot");
      expect(providers).not.toContain("mock");
    });

    it("serializes provider icon metadata", async () => {
      const { status, body } = await fetchFromServer(server, "/api/admin/plugins");
      expect(status).toBe(200);
      const plugins = body["plugins"] as Array<Record<string, unknown>>;
      const github = plugins.find((p) => p["provider"] === "github");
      const redmine = plugins.find((p) => p["provider"] === "redmine");
      expect(github?.["icon"]).toEqual({ slug: "github", hex: "181717" });
      expect(redmine?.["icon"]).toEqual({ slug: "redmine", hex: "B32024" });
    });

    it("exposes OAuth metadata for providers that support dashboard auth flows", async () => {
      const { status, body } = await fetchFromServer(server, "/api/admin/plugins");
      expect(status).toBe(200);

      const plugins = body["plugins"] as Array<Record<string, unknown>>;
      const copilot = plugins.find((plugin) => plugin["provider"] === "copilot");
      const redmine = plugins.find((plugin) => plugin["provider"] === "redmine");

      expect(copilot).toMatchObject({
        provider: "copilot",
        capabilities: expect.arrayContaining(["agent_execution", "oauth"]),
        oauth: {
          mode: "device",
          tokenField: "sessionToken",
          providerName: "GitHub",
          startPath: "/api/admin/plugins/copilot/oauth/device-code",
          completePath: "/api/admin/plugins/copilot/oauth/token",
        },
      });
      const gitlab = plugins.find((plugin) => plugin["provider"] === "gitlab");
      expect(gitlab).toMatchObject({
        provider: "gitlab",
        capabilities: expect.arrayContaining(["code_review", "source_control", "discovery"]),
      });
      expect(redmine?.["oauth"]).toBeUndefined();
    });

    it("exposes provider-owned agent configuration fields", async () => {
      const { status, body } = await fetchFromServer(server, "/api/admin/plugins");
      expect(status).toBe(200);
      const plugins = body["plugins"] as Array<Record<string, unknown>>;
      const claude = plugins.find((plugin) => plugin["provider"] === "claude");
      const redmine = plugins.find((plugin) => plugin["provider"] === "redmine");

      expect(claude?.["agentConfigFields"]).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: "effort", type: "select" }),
        expect.objectContaining({ key: "maxTurns", type: "number", valueType: "number" }),
      ]));
      expect(redmine?.["agentConfigFields"]).toEqual([]);
    });

    it("exposes Copilot native review as an experimental provider strategy", async () => {
      const { status, body } = await fetchFromServer(server, "/api/admin/plugins");
      expect(status).toBe(200);
      const plugins = body["plugins"] as Array<Record<string, unknown>>;
      const copilot = plugins.find((plugin) => plugin["provider"] === "copilot");

      expect(copilot?.["reviewStrategies"]).toEqual([
        {
          id: "copilot_native",
          label: "Copilot native review",
          description: "Use Copilot CLI's built-in code-review subagent.",
          experimental: true,
          modelSelection: "provider",
          requiredSystemPromptId: "system_review",
        },
      ]);
    });
  });

  describe("POST /api/admin/integrations", () => {
    it("creates a new integration", async () => {
      const { status, body } = await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: {
          provider: "redmine",
          name: "My Redmine",
          config: { baseUrl: "http://redmine:3000", apiKey: "key1", virtualEngineerUserLogin: "ve" },
        },
      });
      expect(status).toBe(201);
      const integration = body["integration"] as Record<string, unknown>;
      expect(integration["provider"]).toBe("redmine");
      expect(integration["name"]).toBe("My Redmine");
      expect(integration["enabled"]).toBe(true);
    });

    it("encrypts internal webhook secrets before storage", async () => {
      await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: {
          provider: "redmine",
          name: "Webhook Redmine",
          config: {
            baseUrl: "http://redmine:3000",
            apiKey: "key1",
            virtualEngineerUserLogin: "ve",
            webhookSecret: "webhook-secret",
          },
        },
      });

      const stored = (await integrationStore.getIntegrations())[0];
      const storedConfig = JSON.parse(stored?.configJson ?? "{}") as Record<string, unknown>;
      expect(storedConfig["webhookSecret"]).not.toBe("webhook-secret");
      expect(decryptToken(String(storedConfig["webhookSecret"]), TEST_ADMIN_AUTH_SECRET)).toBe("webhook-secret");
    });

    it("does not preserve legacy plaintext credential envelopes on new writes", async () => {
      const legacyPlain = `plain:${Buffer.from("legacy-secret", "utf8").toString("base64")}`;

      await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: {
          provider: "redmine",
          name: "Legacy Envelope Redmine",
          config: { apiKey: legacyPlain },
        },
      });

      const stored = (await integrationStore.getIntegrations())[0];
      const storedConfig = JSON.parse(stored?.configJson ?? "{}") as Record<string, unknown>;
      expect(storedConfig["apiKey"]).toMatch(/^veenc:v1:/);
      expect(decryptToken(String(storedConfig["apiKey"]), TEST_ADMIN_AUTH_SECRET)).toBe(legacyPlain);
    });

    it("returns 400 when credentials cannot be encrypted", async () => {
      await restartWithoutAdminAuthSecret();

      const { status, body } = await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: {
          provider: "redmine",
          name: "Unencrypted Redmine",
          config: { apiKey: "key1" },
        },
      });

      expect(status).toBe(400);
      expect(body["error"]).toMatch(/ADMIN_AUTH_SECRET.*encrypt credentials/i);
      expect(integrationStore.upsertIntegration).not.toHaveBeenCalled();
    });

    it("rejects unknown config fields instead of storing them", async () => {
      const { status } = await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: {
          provider: "redmine",
          name: "My Redmine",
          config: {
            baseUrl: "http://redmine:3000",
            apiKey: "key1",
            virtualEngineerUserLogin: "ve",
            unexpectedSecret: "should-not-store",
          },
        },
      });

      expect(status).toBe(400);
    });

    it("rejects request without type", async () => {
      const { status } = await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: { name: "Missing type" },
      });
      expect(status).toBe(400);
    });

    it("accepts copilot integration with no sessionToken (optional)", async () => {
      const { status, body } = await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: {
          provider: "copilot",
          name: "Copilot No Token",
          config: {},
        },
      });

      expect(status).toBe(201);
      expect(body["integration"]).toBeDefined();
    });
  });

  describe("GET /api/admin/integrations", () => {
    it("lists all integrations", async () => {
      await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: { provider: "redmine", name: "R1", config: {} },
      });
      await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: { provider: "gerrit", name: "G1", config: {} },
      });

      const { status, body } = await fetchFromServer(server, "/api/admin/integrations");
      expect(status).toBe(200);
      const list = body["integrations"] as Array<Record<string, unknown>>;
      expect(list).toHaveLength(2);
    });

    it("returns category-aware integrations with masked secret fields", async () => {
      await integrationStore.upsertIntegration({
        id: "redmine-prod",
        provider: "redmine",
        name: "Redmine Prod",
        configJson: JSON.stringify({
          baseUrl: "http://redmine:3000",
          apiKey: "redmine-secret",
          virtualEngineerUserLogin: "ve",
        }),
        enabled: true,
      });

      const { status, body } = await fetchFromServer(server, "/api/admin/integrations");
      expect(status).toBe(200);

      const list = body["integrations"] as Array<Record<string, unknown>>;
      const integration = list.find((entry) => entry["id"] === "redmine-prod");

      expect(integration).toMatchObject({
        id: "redmine-prod",
        provider: "redmine",
        domainCapabilities: expect.arrayContaining(["issue_tracking"]),
        capabilities: expect.arrayContaining(["issue_tracking", "discovery"]),
        config: {
          baseUrl: "http://redmine:3000",
          apiKey: SECRET_MASK,
          virtualEngineerUserLogin: "ve",
        },
      });
    });

    it("includes descriptor capabilities on persisted integrations for capability-driven UI selectors", async () => {
      await integrationStore.upsertIntegration({
        id: "gitlab-review",
        provider: "gitlab",
        name: "GitLab Review",
        configJson: JSON.stringify({
          baseUrl: "https://gitlab.example.com",
          projectId: "group/project",
          authMode: "pat",
          token: "glpat-secret",
        }),
        enabled: true,
      });

      const { status, body } = await fetchFromServer(server, "/api/admin/integrations");
      expect(status).toBe(200);

      const list = body["integrations"] as Array<Record<string, unknown>>;
      const integration = list.find((entry) => entry["id"] === "gitlab-review");

      expect(integration).toMatchObject({
        id: "gitlab-review",
        capabilities: expect.arrayContaining(["code_review", "source_control", "discovery", "oauth"]),
      });
    });
  });

  describe("PATCH /api/admin/integrations/:id/enable", () => {
    it("enables a plugin", async () => {
      const { body: createBody } = await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: {
          provider: "copilot",
          name: "Copilot Dev",
          config: {},
        },
      });
      const id = (createBody["integration"] as Record<string, unknown>)["id"] as string;

      const { status, body } = await fetchFromServer(server, `/api/admin/integrations/${id}/enable`, {
        method: "PATCH",
      });
      expect(status).toBe(200);
      const integration = body["integration"] as Record<string, unknown>;
      expect(integration["enabled"]).toBe(true);
    });

    it("keeps both providers in the same category active (Phase 4 multi-instance)", async () => {
      const { body: claudeBody } = await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: {
          provider: "claude",
          name: "Claude Agent",
          config: {},
        },
      });
      const claudeId = (claudeBody["integration"] as Record<string, unknown>)["id"] as string;

      const { body: copilotBody } = await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: {
          provider: "copilot",
          name: "Copilot Agent",
          config: { sessionToken: "enc_tok" },
        },
      });
      const copilotId = (copilotBody["integration"] as Record<string, unknown>)["id"] as string;

      await fetchFromServer(server, `/api/admin/integrations/${claudeId}/enable`, {
        method: "PATCH",
      });

      const { status } = await fetchFromServer(server, `/api/admin/integrations/${copilotId}/enable`, {
        method: "PATCH",
      });

      expect(status).toBe(200);
      // Multiple integrations may be enabled simultaneously
      // and the orchestrator routes by project via getConnectorForIntegration(id).
      await expect(integrationStore.getIntegration(claudeId)).resolves.toMatchObject({ enabled: true });
      await expect(integrationStore.getIntegration(copilotId)).resolves.toMatchObject({ enabled: true });
    });
  });

  describe("PATCH /api/admin/integrations/:id/disable", () => {
    it("disables a plugin", async () => {
      const { body: createBody } = await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: { provider: "copilot", name: "Copilot Dev", config: {} },
      });
      const id = (createBody["integration"] as Record<string, unknown>)["id"] as string;

      await fetchFromServer(server, `/api/admin/integrations/${id}/enable`, { method: "PATCH" });
      const { status, body } = await fetchFromServer(server, `/api/admin/integrations/${id}/disable`, {
        method: "PATCH",
      });
      expect(status).toBe(200);
      const integration = body["integration"] as Record<string, unknown>;
      expect(integration["enabled"]).toBe(false);
    });
  });

  describe("POST /api/admin/integrations/:id/test", () => {
    it("returns structured test details for a persisted Copilot integration", async () => {
      pluginManager.registerConnectionTester("copilot", vi.fn(async () => ({
        success: true,
        error: null,
        models: [
          { id: "gpt-4o", name: "GPT-4o" },
          { id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" },
        ],
      })));

      const { body: createBody } = await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: { provider: "copilot", name: "Copilot Test", config: { sessionToken: "enc_test" } },
      });
      const id = (createBody["integration"] as Record<string, unknown>)["id"] as string;

      const { status, body } = await fetchFromServer(server, `/api/admin/integrations/${id}/test`, {
        method: "POST",
      });
      expect(status).toBe(200);
      expect(body["success"]).toBe(true);
      expect(body["models"]).toEqual([
        { id: "gpt-4o", name: "GPT-4o" },
        { id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" },
      ]);
    });
  });

  describe("POST /api/admin/integrations/test", () => {
    it("tests unsaved Copilot config without persisting a temporary integration", async () => {
      pluginManager.registerConnectionTester("copilot", vi.fn(async () => ({
        success: true,
        error: null,
        models: [
          { id: "gpt-4o", name: "GPT-4o" },
          { id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" },
        ],
      })));

      const { status, body } = await fetchFromServer(server, "/api/admin/integrations/test", {
        method: "POST",
        body: {
          provider: "copilot",
          config: { sessionToken: "enc_test_token" },
        },
      });

      expect(status).toBe(200);
      expect(body).toEqual({
        success: true,
        error: null,
        models: [
          { id: "gpt-4o", name: "GPT-4o" },
          { id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" },
        ],
      });
      expect(vi.mocked(integrationStore.upsertIntegration)).not.toHaveBeenCalled();
    });

    it("merges persisted secret fields for edit-mode tests without saving changes", async () => {
      await integrationStore.upsertIntegration({
        id: "copilot-edit",
        provider: "copilot",
        name: "Copilot Edit",
        configJson: JSON.stringify({
          sessionToken: "secret-token",
        }),
        enabled: false,
      });

      const tester = vi.fn(async (config: unknown) => {
        expect(config).toEqual({
          authMode: "oauth",
          sessionToken: "secret-token",
        });

        return {
          success: true,
          error: null,
          models: [{ id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" }],
        };
      });
      pluginManager.registerConnectionTester("copilot", tester);

      const { status, body } = await fetchFromServer(server, "/api/admin/integrations/test", {
        method: "POST",
        body: {
          integrationId: "copilot-edit",
          provider: "copilot",
          config: {
            sessionToken: SECRET_MASK,
          },
        },
      });

      expect(status).toBe(200);
      expect(body).toEqual({
        success: true,
        error: null,
        models: [{ id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" }],
      });
      expect(tester).toHaveBeenCalledTimes(1);

      const stored = await integrationStore.getIntegration("copilot-edit");
      expect(JSON.parse(stored?.configJson ?? "{}")).toEqual({
        sessionToken: "secret-token",
      });
    });
  });

  describe("DELETE /api/admin/integrations/:id", () => {
    it("deletes an integration", async () => {
      const { body: createBody } = await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: { provider: "copilot", name: "To Delete", config: {} },
      });
      const id = (createBody["integration"] as Record<string, unknown>)["id"] as string;

      const { status, body } = await fetchFromServer(server, `/api/admin/integrations/${id}`, {
        method: "DELETE",
      });
      expect(status).toBe(200);
      expect(body["deleted"]).toBe(true);

      // Verify it's gone
      const { status: getStatus } = await fetchFromServer(server, `/api/admin/integrations/${id}`);
      expect(getStatus).toBe(404);
    });

    it("returns 409 when the integration is still referenced by agents or project relations", async () => {
      vi.mocked(integrationStore.countIntegrationReferences).mockResolvedValueOnce(2);

      const { body: createBody } = await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: { provider: "copilot", name: "In Use", config: {} },
      });
      const id = (createBody["integration"] as Record<string, unknown>)["id"] as string;

      const { status, body } = await fetchFromServer(server, `/api/admin/integrations/${id}`, {
        method: "DELETE",
      });
      expect(status).toBe(409);
      expect(body["error"]).toBe("Conflict");
      expect(body["referenceCount"]).toBe(2);
      // integration should still exist
      const { status: getStatus } = await fetchFromServer(server, `/api/admin/integrations/${id}`);
      expect(getStatus).toBe(200);
    });

    it("returns detailed integration dependent references", async () => {
      const references = {
        agents: [{ id: "agent-1", name: "Build Agent" }],
        projectBindings: [{ projectId: "project-1", projectName: "Platform", capability: "issue_tracking" }],
        projectPushTargets: [{ projectId: "project-1", projectName: "Platform", repoKey: "platform/app" }],
      };
      Object.assign(integrationStore, {
        getIntegrationReferenceDetails: vi.fn(async () => references),
      });

      const { body: createBody } = await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: { provider: "copilot", name: "In Use", config: {} },
      });
      const id = (createBody["integration"] as Record<string, unknown>)["id"] as string;

      const { status, body } = await fetchFromServer(server, `/api/admin/integrations/${id}`, {
        method: "DELETE",
      });

      expect(status).toBe(409);
      expect(body["error"]).toBe("Conflict");
      expect(body["message"]).toBe(
        'Integration "In Use" is still in use by:\n' +
        '- agent "Build Agent"\n' +
        '- project "Platform" (issue_tracking)\n' +
        '- project "Platform" push target "platform/app"\n' +
        "Remove these dependencies before deleting it.",
      );
      expect(body["references"]).toEqual(references);
      expect(body["referenceCount"]).toBe(3);
    });
  });

  describe("PUT /api/admin/integrations/:id", () => {
    it("hides legacy GitHub author defaults and clears them when editing only the author name", async () => {
      await integrationStore.upsertIntegration({
        id: "github-legacy-author",
        provider: "github",
        name: "GitHub",
        enabled: false,
        configJson: JSON.stringify({
          gitAuthorName: "Virtual Engineer",
          gitAuthorEmail: "ve@virtual-engineer.local",
        }),
      });

      const { body: listing } = await fetchFromServer(server, "/api/admin/integrations");
      expect(listing["integrations"]).toContainEqual(expect.objectContaining({
        id: "github-legacy-author",
        config: {},
      }));

      const { status } = await fetchFromServer(server, "/api/admin/integrations/github-legacy-author", {
        method: "PUT",
        body: { config: { gitAuthorName: "Custom Bot" } },
      });

      expect(status).toBe(200);
      const stored = await integrationStore.getIntegration("github-legacy-author");
      expect(JSON.parse(stored!.configJson)).toEqual({ gitAuthorName: "Custom Bot" });
    });

    it("updates an integration", async () => {
      const { body: createBody } = await fetchFromServer(server, "/api/admin/integrations", {
        method: "POST",
        body: { provider: "redmine", name: "Old Name", config: {} },
      });
      const id = (createBody["integration"] as Record<string, unknown>)["id"] as string;

      const { status, body } = await fetchFromServer(server, `/api/admin/integrations/${id}`, {
        method: "PUT",
        body: { name: "New Name", config: { baseUrl: "http://new:3000" } },
      });
      expect(status).toBe(200);
      const integration = body["integration"] as Record<string, unknown>;
      expect(integration["name"]).toBe("New Name");
    });

    it("returns 400 when updated credentials cannot be encrypted", async () => {
      await restartWithoutAdminAuthSecret();
      await integrationStore.upsertIntegration({
        id: "copilot-no-secret",
        provider: "copilot",
        name: "Copilot No Secret",
        configJson: "{}",
        enabled: false,
      });
      vi.mocked(integrationStore.upsertIntegration).mockClear();

      const { status, body } = await fetchFromServer(server, "/api/admin/integrations/copilot-no-secret", {
        method: "PUT",
        body: { config: { sessionToken: "new-token" } },
      });

      expect(status).toBe(400);
      expect(body["error"]).toMatch(/ADMIN_AUTH_SECRET.*encrypt credentials/i);
      expect(integrationStore.upsertIntegration).not.toHaveBeenCalled();
    });

    it("returns 404 for unknown id", async () => {
      const { status } = await fetchFromServer(server, "/api/admin/integrations/nonexistent", {
        method: "PUT",
        body: { name: "X" },
      });
      expect(status).toBe(404);
    });

    it("rejects changing the integration type during update", async () => {
      await integrationStore.upsertIntegration({
        id: "redmine-no-retype",
        provider: "redmine",
        name: "Redmine No Retype",
        configJson: JSON.stringify({
          baseUrl: "http://redmine:3000",
          apiKey: "existing-api-key",
          virtualEngineerUserLogin: "ve",
        }),
        enabled: false,
      });

      const { status } = await fetchFromServer(server, "/api/admin/integrations/redmine-no-retype", {
        method: "PUT",
        body: {
          provider: "gerrit",
        },
      });

      expect(status).toBe(400);

      const stored = await integrationStore.getIntegration("redmine-no-retype");
      expect(stored?.provider).toBe("redmine");
    });

    it("rejects invalid merged config and leaves the stored integration unchanged", async () => {
      await integrationStore.upsertIntegration({
        id: "redmine-invalid",
        provider: "redmine",
        name: "Redmine Invalid",
        configJson: JSON.stringify({
          baseUrl: "http://redmine:3000",
          apiKey: "existing-api-key",
          virtualEngineerUserLogin: "ve",
        }),
        enabled: false,
      });

      const { status } = await fetchFromServer(server, "/api/admin/integrations/redmine-invalid", {
        method: "PUT",
        body: {
          config: {
            baseUrl: "not-a-url",
          },
        },
      });

      expect(status).toBe(400);

      const stored = await integrationStore.getIntegration("redmine-invalid");
      expect(JSON.parse(stored?.configJson ?? "{}") as Record<string, unknown>).toMatchObject({
        baseUrl: "http://redmine:3000",
        apiKey: "existing-api-key",
        virtualEngineerUserLogin: "ve",
      });
    });

    it("preserves stored secrets when updating non-secret fields", async () => {
      await integrationStore.upsertIntegration({
        id: "redmine-edit",
        provider: "redmine",
        name: "Redmine Editable",
        configJson: JSON.stringify({
          baseUrl: "http://redmine:3000",
          apiKey: "existing-api-key",
          virtualEngineerUserLogin: "ve",
        }),
        enabled: false,
      });

      const { status, body } = await fetchFromServer(server, "/api/admin/integrations/redmine-edit", {
        method: "PUT",
        body: {
          name: "Redmine Updated",
          config: {
            baseUrl: "http://redmine.internal:3000",
            virtualEngineerUserLogin: "ve",
          },
        },
      });

      expect(status).toBe(200);
      expect(body["integration"]).toMatchObject({
        id: "redmine-edit",
        domainCapabilities: expect.arrayContaining(["issue_tracking"]),
        config: {
          baseUrl: "http://redmine.internal:3000",
          apiKey: SECRET_MASK,
          virtualEngineerUserLogin: "ve",
        },
      });

      const stored = await integrationStore.getIntegration("redmine-edit");
      const storedConfig = JSON.parse(stored?.configJson ?? "{}") as Record<string, unknown>;
      expect(storedConfig["baseUrl"]).toBe("http://redmine.internal:3000");
      expect(storedConfig["virtualEngineerUserLogin"]).toBe("ve");
      // apiKey must be stored encrypted; decrypting it must yield the original value
      expect(decryptToken(storedConfig["apiKey"] as string, TEST_ADMIN_AUTH_SECRET)).toBe("existing-api-key");
    });

    it("preserves stored secrets when the UI echoes the secret mask or sends an empty secret", async () => {
      await integrationStore.upsertIntegration({
        id: "redmine-secret-mask",
        provider: "redmine",
        name: "Redmine Secret Mask",
        configJson: JSON.stringify({
          baseUrl: "http://redmine:3000",
          apiKey: "existing-api-key",
          virtualEngineerUserLogin: "ve",
        }),
        enabled: false,
      });

      const { status } = await fetchFromServer(server, "/api/admin/integrations/redmine-secret-mask", {
        method: "PUT",
        body: {
          config: {
            apiKey: SECRET_MASK,
            virtualEngineerUserLogin: "ve",
          },
        },
      });

      expect(status).toBe(200);

      const stored = await integrationStore.getIntegration("redmine-secret-mask");
      const storedConfig2 = JSON.parse(stored?.configJson ?? "{}") as Record<string, unknown>;
      expect(storedConfig2["baseUrl"]).toBe("http://redmine:3000");
      expect(storedConfig2["virtualEngineerUserLogin"]).toBe("ve");
      expect(decryptToken(storedConfig2["apiKey"] as string, TEST_ADMIN_AUTH_SECRET)).toBe("existing-api-key");
    });

    it("reloads the provider when updating an enabled integration", async () => {
      await integrationStore.upsertIntegration({
        id: "redmine-enabled",
        provider: "redmine",
        name: "Redmine Enabled",
        configJson: JSON.stringify({
          baseUrl: "http://redmine:3000",
          apiKey: "existing-api-key",
          virtualEngineerUserLogin: "ve",
        }),
        enabled: true,
      });
      await pluginManager.loadFromDatabase();

      const reloadIntegration = vi.fn(async () => undefined);
      Object.assign(pluginManager as object, { reloadIntegration });

      const { status } = await fetchFromServer(server, "/api/admin/integrations/redmine-enabled", {
        method: "PUT",
        body: {
          config: {
            baseUrl: "http://redmine.internal:3000",
            virtualEngineerUserLogin: "ve",
          },
        },
      });

      expect(status).toBe(200);
      expect(reloadIntegration).toHaveBeenCalledWith("redmine-enabled");
    });

    it("updates a secret only when a new value is explicitly provided", async () => {
      await integrationStore.upsertIntegration({
        id: "copilot-edit",
        provider: "copilot",
        name: "Copilot Editable",
        configJson: JSON.stringify({
          sessionToken: "old-token",
        }),
        enabled: false,
      });

      const { status, body } = await fetchFromServer(server, "/api/admin/integrations/copilot-edit", {
        method: "PUT",
        body: {
          config: {
            sessionToken: "new-token",
          },
        },
      });

      expect(status).toBe(200);
      expect(body["integration"]).toMatchObject({
        id: "copilot-edit",
        domainCapabilities: expect.arrayContaining(["agent_execution"]),
        config: {
          sessionToken: SECRET_MASK,
        },
      });

      const stored = await integrationStore.getIntegration("copilot-edit");
      const storedConfig3 = JSON.parse(stored?.configJson ?? "{}") as Record<string, unknown>;
      // sessionToken must be stored encrypted; decrypting it must yield the new value
      expect(decryptToken(storedConfig3["sessionToken"] as string, TEST_ADMIN_AUTH_SECRET)).toBe("new-token");
    });
  });
});
