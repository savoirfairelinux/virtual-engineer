import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Server } from "node:http";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SqliteStateStore } from "../../src/state/stateStore.js";
import { createAdminServer, type AdminServerDependencies } from "../../src/admin/adminServer.js";
import { Router } from "../../src/admin/router.js";
import { registerProjectRoutes, type SkillSource } from "../../src/admin/adminProjectsRoutes.js";
import { validateProjectAgent } from "../../src/admin/adminProjectsShared.js";
import { makeProjectId, makeTaskId, makeTicketId, type AgentRecord, type AgentType } from "../../src/interfaces.js";
import { registerBuiltinPlugins } from "../../src/plugins/init.js";
import { tempDatabasePath } from "./helpers/tempDatabase.js";

function tempDbPath(): string {
  return tempDatabasePath("ve-admin-projects");
}

const TEST_SECRETS_DIR = join(process.cwd(), "secrets");
const TEST_KNOWN_HOSTS_PATH = join(TEST_SECRETS_DIR, "ve-admin-projects-known_hosts");

interface FetchResult { status: number; body: Record<string, unknown> | null; }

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

function makeDeps(
  store: SqliteStateStore,
  validateSkillSourcesConnection: (sources: SkillSource[]) => Promise<void> = async () => {}
): AdminServerDependencies {
  return {
    stateStore: {
      getActiveTasks: vi.fn(() => store.getActiveTasks()),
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
    config: {
      nodeEnv: "test",
      logLevel: "error",
      maxAgentCycles: 3,
      maxRetryAttempts: 5,
      pollingIntervalMs: 30000,
    },
    polling: { isRunning: () => false, getIntervals: () => ({ intervalMs: 30000 }) },
    providers: [],
    projectRoutes: { validateSkillSourcesConnection },
  };
}

function makeDepsWithoutIntegrationStore(store: SqliteStateStore): AdminServerDependencies {
  const deps = makeDeps(store);
  delete deps.integrationStore;
  return deps;
}

async function makeAgent(store: SqliteStateStore, type: AgentType = "coding"): Promise<AgentRecord> {
  await seedIntegration(store, "agent-copilot", "copilot");
  return store.createAgent({
    name: `${type}-bot`, type, modelConfigJson: "{}", enabled: true,
    integrationId: "agent-copilot",
    systemPromptId: "system_generic_code", instructionsPromptId: "instructions_generic_code",
  });
}

async function seedIntegration(store: SqliteStateStore, id: string, provider: "redmine" | "gerrit" | "github" | "copilot" = "redmine", enabled = true): Promise<void> {
  await store.upsertIntegration({ id, provider, name: id, configJson: "{}", enabled });
}

describe("Admin API — Project routes (/api/admin/projects)", () => {
  let store: SqliteStateStore;
  let server: Server;
  let dbPath: string;

  beforeEach(async () => {
    registerBuiltinPlugins();
    mkdirSync(TEST_SECRETS_DIR, { recursive: true });
    writeFileSync(TEST_KNOWN_HOSTS_PATH, "skills.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKey\n", "utf8");
    dbPath = tempDbPath();
    store = await SqliteStateStore.create(dbPath);
    const deps = makeDeps(store);
    server = createAdminServer(deps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    rmSync(TEST_KNOWN_HOSTS_PATH, { force: true });
    store.close();
  });

  it("shows effective coding selections and retry fallback without serializing secrets or prompt content", async () => {
    const standing = await store.createPrompt("Project rules", "private-standing-body", "system");
    const instructions = await store.createPrompt("Agent tasks", "private-instructions-body", "instructions");
    const agent = await makeAgent(store);
    await store.updateAgent(agent.id, {
      modelConfigJson: JSON.stringify({ model: "agent-model", apiKey: "private-agent-key" }),
      instructionsPromptId: instructions.id,
    });
    const project = await store.createProject({
      name: "Coding project", type: "coding", agentId: agent.id, reactToCiFailures: true,
      agentOverrideJson: JSON.stringify({
        model: " project-model ", systemPromptId: standing.id, instructionsPromptId: null,
        sessionToken: "private-project-token", providerOptions: { unknown: "private-option" },
      }),
    });
    await seedIntegration(store, "tickets");
    await seedIntegration(store, "source", "gerrit");
    await store.setProjectTicketSource(project.id, { integrationId: "tickets", ticketProjectKey: "engineering" });
    await store.replaceProjectPushTargets(project.id, [
      { integrationId: "source", cloneUrl: "ssh://example.test/code", repoKey: "code", targetBranch: "main",
        commitOrder: 0, localPath: ".", role: "primary" },
    ]);
    const path = `/api/admin/projects/${project.id}/effective-configuration`;
    const result = await rest(server, path);
    const instructionSelection = {
      status: "resolved", source: "agent", value: { id: instructions.id, label: instructions.label },
    };
    expect(result).toEqual({
      status: 200,
      body: {
        diagnostics: [],
        effectiveConfiguration: {
          projectId: project.id, projectType: "coding",
          agent: { status: "resolved", source: "project", value: { id: agent.id, name: agent.name } },
          provider: {
            status: "resolved", source: "integration",
            value: { id: "agent-copilot", name: "agent-copilot", provider: "copilot" },
          },
          model: { status: "resolved", source: "project_override", value: "project-model" },
          standingRules: {
            status: "resolved", source: "project_override", value: { id: standing.id, label: standing.label },
          },
          taskInstructions: instructionSelection,
          retry: {
            instructions: instructionSelection,
            limits: { status: "resolved", source: "workflow_settings", value: { maxAgentCycles: 3, maxRetryAttempts: 5 } },
            reactToCiFailures: { status: "resolved", source: "project", value: true },
          },
          review: null,
        },
      },
    });

    const feedback = await store.createPrompt("Feedback", "private-feedback-body", "instructions");
    await store.updateProject(project.id, {
      agentOverrideJson: JSON.stringify({ model: " ", feedbackInstructionsPromptId: feedback.id }),
    });
    expect((await rest(server, path)).body).toMatchObject({
      effectiveConfiguration: {
        model: { status: "default", source: "provider_default" },
        retry: {
          instructions: { status: "resolved", source: "project_override", value: { id: feedback.id, label: feedback.label } },
        },
      },
    });

    await store.updateProject(project.id, {
      agentOverrideJson: JSON.stringify({ model: null, feedbackInstructionsPromptId: standing.id }),
    });
    expect((await rest(server, path)).body).toMatchObject({
      diagnostics: [{ target: "retry-instructions", issue: "wrong-type", source: "project_override" }],
      effectiveConfiguration: {
        model: { status: "resolved", source: "agent", value: "agent-model" },
        retry: { instructions: { status: "unavailable" } },
      },
    });
  });

  it("diagnoses saved bindings for the applicable workflow even if execution is blocked", async () => {
    const agent = await makeAgent(store);
    const coding = await store.createProject({ name: "Incomplete coding", type: "coding", agentId: agent.id });
    const read = async (id: string): Promise<unknown> =>
      (await rest(server, `/api/admin/projects/${id}/effective-configuration`)).body?.["diagnostics"];
    await store.updateAgent(agent.id, { enabled: false });
    expect(await read(coding.id)).toEqual([
      { target: "agent", issue: "disabled" },
      { target: "ticket-source", issue: "missing" },
      { target: "push-targets", issue: "missing" },
    ]);

    await seedIntegration(store, "paused-tracker", "redmine", false);
    await store.setProjectTicketSource(coding.id, { integrationId: "paused-tracker", ticketProjectKey: "internal" });
    await store.updateAgent(agent.id, { enabled: true, integrationId: null });
    expect(await read(coding.id)).toEqual([
      { target: "execution-integration", issue: "unlinked" },
      { target: "ticket-source", issue: "integration-disabled" },
      { target: "push-targets", issue: "missing" },
    ]);

    const reviewer = await makeAgent(store, "review");
    const review = await store.createProject({ name: "Incomplete review", type: "review", agentId: reviewer.id });
    await store.setIntegrationEnabled("agent-copilot", false);
    expect(await read(review.id)).toEqual([
      { target: "execution-integration", issue: "disabled" },
      { target: "review-source", issue: "missing" },
    ]);
    await seedIntegration(store, "reviews", "gerrit");
    await store.setProjectReviewConfig(review.id, "reviews", [], "manual");
    expect(await read(review.id)).toEqual([
      { target: "execution-integration", issue: "disabled" },
      { target: "review-source", issue: "missing-repositories" },
    ]);
  });

  it("distinguishes absent persisted references from failed reads without returning their details", async () => {
    const agent = await makeAgent(store);
    const project = await store.createProject({
      name: "Unresolved references", type: "coding", agentId: agent.id,
      agentOverrideJson: JSON.stringify({ systemPromptId: "private-missing-prompt", instructionsPromptId: "" }),
    });
    const read = () => rest(server, `/api/admin/projects/${project.id}/effective-configuration`);
    expect((await read()).body).toMatchObject({
      diagnostics: expect.arrayContaining([
        { target: "standing-rules", issue: "missing", source: "project_override" },
        { target: "task-instructions", issue: "unlinked", source: "project_override" },
      ]),
    });
    const integration = vi.spyOn(store, "getIntegration");
    integration.mockResolvedValueOnce(null);
    expect((await read()).body).toMatchObject({
      diagnostics: expect.arrayContaining([{ target: "execution-integration", issue: "missing" }]),
    });
    integration.mockRejectedValueOnce(new Error("private storage failure"));
    const unavailable = await read();
    integration.mockRestore();
    expect(unavailable).toMatchObject({
      status: 200, body: { diagnostics: expect.arrayContaining([{ target: "execution-integration", issue: "unavailable" }]) },
    });
    expect(JSON.stringify(unavailable)).not.toMatch(/private storage failure|private-missing-prompt/);

    const getAgent = vi.spyOn(store, "getAgentById").mockResolvedValueOnce(null);
    const missing = await read();
    getAgent.mockRestore();
    expect(missing.body).toMatchObject({
      diagnostics: expect.arrayContaining([{ target: "agent", issue: "missing" }]),
    });
  });

  it.each([
    ["copilot", "copilot_native"],
    ["goose", "goose_native"],
    ["codex", "codex_native"],
    ["opencode", "opencode_native"],
  ] as const)("shows provider-managed %s native review and ignores legacy overrides", async (provider, strategy) => {
    const standing = await store.createPrompt("Native standing rules", "native", "system");
    const ignored = await store.createPrompt("Ignored legacy rules", "ignored", "system");
    const workflow = await store.createPrompt("Project review workflow", "workflow", "instructions");
    await store.upsertIntegration({ id: "review-provider", name: "Review provider", provider, enabled: true, configJson: "{}" });
    const agent = await store.createAgent({
      name: "Reviewer", type: "review", integrationId: "review-provider", enabled: true,
      modelConfigJson: JSON.stringify({ providerOptions: { reviewStrategy: strategy } }),
      systemPromptId: standing.id, instructionsPromptId: "instructions_review",
    });
    const project = await store.createProject({
      name: "Review project", type: "review", agentId: agent.id,
      agentOverrideJson: JSON.stringify({
        model: "legacy-model", systemPromptId: ignored.id, instructionsPromptId: workflow.id,
        providerOptions: { reviewStrategy: "ve_direct", reviewDepth: "deep" },
      }),
    });
    const path = `/api/admin/projects/${project.id}/effective-configuration`;
    const result = await rest(server, path);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      effectiveConfiguration: {
        model: { status: "default", source: "native_review" },
        standingRules: { status: "resolved", source: "agent", value: { id: standing.id, label: standing.label } },
        taskInstructions: { status: "resolved", source: "project_override", value: { id: workflow.id, label: workflow.label } },
        retry: null,
        review: {
          strategy: { status: "resolved", source: "agent", value: strategy },
          depth: { status: "default", source: "built_in", value: "standard" },
        },
      },
    });
    expect(JSON.stringify(result.body)).not.toMatch(/legacy-model|Ignored legacy rules/);

    await store.updateAgent(agent.id, { modelConfigJson: "broken-json" });
    expect((await rest(server, path)).body).toMatchObject({
      effectiveConfiguration: {
        model: { status: "unavailable" },
        review: { strategy: { status: "unavailable" }, depth: { status: "unavailable" } },
      },
    });
  });

  describe("project task instructions", () => {
    it("copies effective instructions to one project and resets only the binding", async () => {
      const source = await store.createPrompt("Shared task prompt", "Shared text\n", "instructions");
      const agent = await makeAgent(store);
      await store.updateAgent(agent.id, { instructionsPromptId: source.id });
      const otherOverrides = { model: "my-model", providerOptions: { custom: true }, feedbackInstructionsPromptId: source.id };
      const project = await store.createProject({
        name: "Customize me", type: "coding", agentId: agent.id,
        agentOverrideJson: JSON.stringify(otherOverrides),
      });
      const other = await store.createProject({ name: "Do not change me", type: "coding", agentId: agent.id });
      const path = `/api/admin/projects/${project.id}/effective-configuration/task-instructions`;
      const before = await rest(server, path);
      expect(before).toMatchObject({ status: 200, body: {
        instructions: { id: source.id, content: "Shared text\n", source: "agent" },
        canCustomize: true, canReset: false, revision: expect.any(String),
      } });
      const save = await rest(server, path, {
        method: "PUT", body: { action: "save", revision: before.body?.["revision"], content: "Project text\n" },
      });
      expect(save.status).toBe(204);
      const customized = await rest(server, path);
      expect(customized).toMatchObject({ status: 200, body: {
        instructions: { content: "Project text\n", source: "project_override" }, canReset: true,
      } });
      const id = (customized.body?.["instructions"] as { id: string }).id;
      expect(id).not.toBe(source.id);
      expect(await rest(server, `/api/admin/prompts/${id}/versions/1`)).toMatchObject({
        status: 200, body: { version: { source: "create", content: "Project text\n" } },
      });
      expect(await store.getProjectById(project.id)).toMatchObject({
        agentOverrideJson: JSON.stringify({ ...otherOverrides, instructionsPromptId: id }),
      });
      expect(await store.getProjectById(other.id)).toMatchObject({ agentOverrideJson: null });
      expect(await store.getPrompt(source.id)).toMatchObject({ content: "Shared text\n" });
      expect(await store.getAgentById(agent.id)).toMatchObject({ instructionsPromptId: source.id });
      expect((await rest(server, path, {
        method: "PUT", body: { action: "reset", revision: customized.body?.["revision"] },
      })).status).toBe(204);
      expect(await store.getProjectById(project.id)).toMatchObject({ agentOverrideJson: JSON.stringify(otherOverrides) });
      expect(await store.getPrompt(id)).toMatchObject({ content: "Project text\n" });
    });

    it("rolls back the new prompt and access grants when binding fails", async () => {
      const agent = await makeAgent(store);
      const project = await store.createProject({ name: "Atomic", type: "coding", agentId: agent.id });
      const policy = await store.createPolicy({ id: `project-access:${project.id}:group:test`, name: "Test group" });
      const db = new Database(dbPath);
      try {
        db.exec(`
          CREATE TRIGGER fail_instructions_binding BEFORE UPDATE OF agent_override_json ON projects
          BEGIN SELECT RAISE(ABORT, 'test bind failure'); END
        `);
      } finally {
        db.close();
      }
      const path = `/api/admin/projects/${project.id}/effective-configuration/task-instructions`;
      const draft = await rest(server, path);
      const before = await store.getPrompts();
      expect((await rest(server, path, {
        method: "PUT", body: { action: "save", revision: draft.body?.["revision"], content: "Never applied" },
      })).status).toBe(500);
      expect(await store.getPrompts()).toEqual(before);
      expect(await store.listPolicyRules(policy.id)).toEqual([]);
      expect((await store.getProjectById(project.id))?.agentOverrideJson).toBeNull();
    });

    it("rejects stale editor revisions and confirms the current active tasks before inserting a prompt", async () => {
      const source = await store.createPrompt("Shared task prompt", "Original", "instructions");
      const agent = await makeAgent(store);
      await store.updateAgent(agent.id, { instructionsPromptId: source.id });
      const project = await store.createProject({ name: "Active project", type: "coding", agentId: agent.id });
      const path = `/api/admin/projects/${project.id}/effective-configuration/task-instructions`;
      const revision = async () => (await rest(server, path)).body?.["revision"];
      const save = (rev: unknown, ids?: string[]) => rest(server, path, {
        method: "PUT", body: { action: "save", revision: rev, content: "New", confirmedActiveTaskIds: ids },
      });
      const original = await revision();
      await store.upsertPrompt(source.id, "Changed in the prompt library");
      const count = (await store.getPrompts()).length;
      expect(await save(original)).toMatchObject({ status: 409, body: { code: "TASK_INSTRUCTIONS_STALE" } });

      const beforeOverrideEdit = await revision();
      await store.updateProject(project.id, { agentOverrideJson: '{"model":"other editor"}' });
      expect(await save(beforeOverrideEdit)).toMatchObject({ status: 409, body: { code: "TASK_INSTRUCTIONS_STALE" } });
      const current = await revision();
      const createTask = (id: string) => store.createTask(
        makeTaskId(id), makeTicketId(id), undefined, undefined, undefined, undefined, undefined, undefined, project.id,
      );
      await createTask("first");
      expect(await save(current)).toMatchObject({ status: 409, body: {
        code: "ACTIVE_TASKS_CONFIRMATION_REQUIRED", activeTasks: [expect.objectContaining({ taskId: "first" })],
      } });
      await createTask("second");
      expect((await save(current, ["first"])).status).toBe(409);
      expect((await store.getPrompts()).length).toBe(count);
      expect((await store.getProjectById(project.id))?.agentOverrideJson).toBe('{"model":"other editor"}');

      const results = await Promise.all([save(current, ["first", "second"]), save(current, ["first", "second"])]);
      expect(results.map(({ status }) => status).sort()).toEqual([204, 409]);
      expect((await store.getPrompts()).length).toBe(count + 1);
      expect(await store.getTask(makeTaskId("first"))).toMatchObject({ state: "DETECTED" });
    });

    it("changes only task instructions for native review, preserving legacy ignored overrides", async () => {
      const agent = await makeAgent(store, "review");
      await store.updateAgent(agent.id, {
        instructionsPromptId: "instructions_review",
        modelConfigJson: JSON.stringify({ providerOptions: { reviewStrategy: "copilot_native" } }),
      });
      const raw = { model: "legacy", systemPromptId: "system_review", providerOptions: { reasoningEffort: "legacy" } };
      const project = await store.createProject({
        name: "Native", type: "review", agentId: agent.id, agentOverrideJson: JSON.stringify(raw),
      });
      const path = `/api/admin/projects/${project.id}/effective-configuration/task-instructions`;
      const draft = await rest(server, path);
      expect((await rest(server, path, {
        method: "PUT", body: { action: "save", revision: draft.body?.["revision"], content: "Native workflow" },
      })).status).toBe(204);
      const override = JSON.parse((await store.getProjectById(project.id))?.agentOverrideJson ?? "{}") as unknown;
      expect(override).toEqual({ ...raw, instructionsPromptId: expect.any(String) });
    });
  });

  it("uses agent-level direct review defaults and does not fall back from a missing selected prompt", async () => {
    const agent = await makeAgent(store, "review");
    const project = await store.createProject({
      name: "Direct review", type: "review", agentId: agent.id,
      agentOverrideJson: JSON.stringify({
        model: "review-model", systemPromptId: "missing-system-prompt",
        providerOptions: { reviewStrategy: "copilot_native", reviewDepth: "deep" },
      }),
    });
    const path = `/api/admin/projects/${project.id}/effective-configuration`;
    expect((await rest(server, path)).body).toMatchObject({
      effectiveConfiguration: {
        model: { status: "resolved", source: "project_override", value: "review-model" },
        standingRules: { status: "unavailable" },
        review: {
          strategy: { status: "default", source: "built_in", value: "ve_direct" },
          depth: { status: "default", source: "built_in", value: "standard" },
        },
      },
    });
    await store.upsertIntegration({ id: "agent-copilot", provider: "copilot", name: "agent-copilot", enabled: false, configJson: "{}" });
    expect((await rest(server, path)).body).toMatchObject({
      effectiveConfiguration: {
        agent: { status: "resolved", value: { id: agent.id } },
        provider: { status: "unavailable" },
        model: { status: "unavailable" },
      },
    });
  });

  it("rejects an enabled agent whose linked integration no longer exists", async () => {
    const agent = await makeAgent(store);
    vi.spyOn(store, "getIntegration").mockResolvedValue(null);

    await expect(validateProjectAgent(agent, "coding", store, agent.id))
      .resolves.toBe("Agent integration 'agent-copilot' not found");
  });

  it("registers project-scoped skill source listing for edits", () => {
    const router = new Router();
    registerProjectRoutes(router, {});

    const scoped = router.match("POST", "/api/admin/projects/project-1/skill-sources/list");
    const global = router.match("POST", "/api/admin/projects/skill-sources/list");
    const resolver = router.match("POST", "/api/admin/projects/resolve-repositories");
    const scanner = router.match("POST", "/api/admin/projects/scan-push-targets");

    expect(scoped?.meta).toMatchObject({ permission: "project.write", resourceParam: "id" });
    expect(scoped?.params["id"]).toBe("project-1");
    expect(global?.meta).toMatchObject({ permission: "project.create" });
    expect(global?.meta.resourceParam).toBeUndefined();
    expect(resolver?.meta).toMatchObject({ permission: "integration.read", collection: true });
    expect(scanner?.meta).toMatchObject({ permission: "integration.read", collection: true });
  });

  it("POST /scan-push-targets reads manifests and resolves detected repositories", async () => {
    await store.upsertIntegration({
      id: "gitlab-1",
      provider: "gitlab",
      name: "Primary GitLab",
      configJson: JSON.stringify({
        baseUrl: "https://gitlab.test",
        gitlabMode: "self-hosted",
        authMode: "pat",
        token: "test-token",
      }),
      enabled: true,
    });
    await store.setIntegrationDiscoveredResources("gitlab-1", JSON.stringify({
      discoveredAt: new Date().toISOString(),
      repositories: [
        { key: "platform/root", name: "root", cloneUrlHttp: "https://gitlab.test/platform/root.git", defaultBranch: "main" },
        { key: "platform/runtime", name: "runtime", cloneUrlHttp: "https://gitlab.test/platform/runtime.git", defaultBranch: "stable" },
      ],
    }));
    const realFetch = globalThis.fetch.bind(globalThis);
    const providerFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { path: ".gitmodules", type: "blob" },
        { path: "README.md", type: "blob" },
      ]), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(`
[submodule "runtime"]
  path = libs/runtime
  url = ../runtime.git
  branch = stable
`, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return url.startsWith("http://127.0.0.1:")
        ? realFetch(input as Parameters<typeof fetch>[0], init)
        : providerFetch(input, init);
    });

    try {
      const result = await rest(server, "/api/admin/projects/scan-push-targets", {
        method: "POST",
        body: {
          integrationId: "gitlab-1",
          repoKey: "platform/root",
          cloneUrl: "https://gitlab.test/platform/root.git",
          revision: "main",
        },
      });

      expect(result.status).toBe(200);
      expect(result.body?.["manifestFiles"]).toEqual([".gitmodules"]);
      expect(result.body?.["repositories"]).toEqual([{
        cloneUrl: "https://gitlab.test/platform/runtime.git",
        localPath: "libs/runtime",
        revision: "stable",
        relation: "gitlink",
        sourcePath: ".gitmodules",
        origin: "fork_pushable",
        resolution: {
          cloneUrl: "https://gitlab.test/platform/runtime.git",
          localPath: "libs/runtime",
          status: "matched",
          match: {
            integrationId: "gitlab-1",
            integrationName: "Primary GitLab",
            provider: "gitlab",
            repoKey: "platform/runtime",
            enabled: true,
          },
          candidates: [],
        },
      }]);
      expect(providerFetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("POST /scan-push-targets follows matched gitlinks to discover Jami contrib dependencies", async () => {
    await store.upsertIntegration({
      id: "gitlab-1",
      provider: "gitlab",
      name: "Jami GitLab",
      configJson: JSON.stringify({ baseUrl: "https://git.jami.net", gitlabMode: "self-hosted", authMode: "pat", token: "test-token" }),
      enabled: true,
    });
    await store.upsertIntegration({
      id: "github-1",
      provider: "github",
      name: "GitHub",
      configJson: JSON.stringify({ mode: "github.com", token: "test-token" }),
      enabled: true,
    });
    await store.setIntegrationDiscoveredResources("gitlab-1", JSON.stringify({
      discoveredAt: new Date().toISOString(),
      repositories: [
        { key: "savoirfairelinux/jami-client-qt", name: "jami-client-qt", cloneUrlHttp: "https://git.jami.net/savoirfairelinux/jami-client-qt.git" },
        { key: "savoirfairelinux/jami-daemon", name: "jami-daemon", cloneUrlHttp: "https://git.jami.net/savoirfairelinux/jami-daemon.git" },
      ],
    }));
    await store.setIntegrationDiscoveredResources("github-1", JSON.stringify({
      discoveredAt: new Date().toISOString(),
      repositories: [
        { key: "savoirfairelinux/opendht", name: "opendht", cloneUrlHttp: "https://github.com/savoirfairelinux/opendht.git" },
        { key: "google/googletest", name: "googletest", cloneUrlHttp: "https://github.com/google/googletest.git" },
      ],
    }));
    const realFetch = globalThis.fetch.bind(globalThis);
    const providerFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([{ path: ".gitmodules", type: "blob" }]), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(`
[submodule "daemon"]
  path = daemon
  url = ../jami-daemon.git
`, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { path: "contrib/src/opendht/package.json", type: "blob" },
        { path: "tests/CMakeLists.txt", type: "blob" },
      ]), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        name: "opendht",
        version: "4.2.0",
        url: "https://github.com/savoirfairelinux/opendht/archive/v__VERSION__.tar.gz",
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(`
FetchContent_Declare(googletest
  URL https://github.com/google/googletest/archive/refs/tags/release-1.11.0.zip
)
`, { status: 200 }));
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return url.startsWith("http://127.0.0.1:")
        ? realFetch(input as Parameters<typeof fetch>[0], init)
        : providerFetch(input, init);
    });

    try {
      const result = await rest(server, "/api/admin/projects/scan-push-targets", {
        method: "POST",
        body: {
          integrationId: "gitlab-1",
          repoKey: "savoirfairelinux/jami-client-qt",
          cloneUrl: "https://git.jami.net/savoirfairelinux/jami-client-qt.git",
          revision: "main",
        },
      });

      expect(result.status).toBe(200);
      expect(result.body?.["manifestFiles"]).toEqual([
        ".gitmodules",
        "daemon/contrib/src/opendht/package.json",
        "daemon/tests/CMakeLists.txt",
      ]);
      expect(result.body?.["repositories"]).toEqual(expect.arrayContaining([
        expect.objectContaining({ localPath: "daemon", sourcePath: ".gitmodules" }),
        expect.objectContaining({
          cloneUrl: "https://github.com/savoirfairelinux/opendht.git",
          localPath: "daemon/opendht",
          sourcePath: "daemon/contrib/src/opendht/package.json",
          resolution: expect.objectContaining({ status: "matched" }),
        }),
        expect.objectContaining({
          cloneUrl: "https://github.com/google/googletest.git",
          localPath: "daemon/googletest",
          sourcePath: "daemon/tests/CMakeLists.txt",
          resolution: expect.objectContaining({ status: "matched" }),
        }),
      ]));
      expect(providerFetch).toHaveBeenCalledTimes(5);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stores and reads back project vendor components", async () => {
    const agent = await makeAgent(store);
    const project = await store.createProject({ name: "P", type: "coding", agentId: agent.id });

    const saved = await rest(server, `/api/admin/projects/${project.id}/vendor-components`, {
      method: "PUT",
      body: {
        components: [
          { sourcePath: "kas/config.yaml", localPath: "layers/poky", cloneUrl: "https://git.yoctoproject.org/git/poky", origin: "patch_required" },
          { sourcePath: "daemon/contrib/src/fmt/package.json", origin: "internal" },
        ],
      },
    });

    expect(saved.status).toBe(200);
    const read = await rest(server, `/api/admin/projects/${project.id}/vendor-components`);
    expect(read.status).toBe(200);
    expect((read.body?.["components"] as Array<Record<string, unknown>>).map((c) => [c["sourcePath"], c["origin"]])).toEqual([
      ["daemon/contrib/src/fmt/package.json", "internal"],
      ["kas/config.yaml", "patch_required"],
    ]);
  });

  it("stores blank vendor component metadata as absent rather than empty", async () => {
    const agent = await makeAgent(store);
    const project = await store.createProject({ name: "P", type: "coding", agentId: agent.id });

    const saved = await rest(server, `/api/admin/projects/${project.id}/vendor-components`, {
      method: "PUT",
      body: { components: [{ sourcePath: "kas/config.yaml", localPath: "  ", cloneUrl: "", revision: "", origin: "patch_required" }] },
    });

    expect(saved.status).toBe(200);
    const read = await rest(server, `/api/admin/projects/${project.id}/vendor-components`);
    expect((read.body?.["components"] as Array<Record<string, unknown>>)[0]).toMatchObject({
      localPath: null,
      cloneUrl: null,
      revision: null,
    });
  });

  it("rejects duplicate vendor component source paths", async () => {
    const agent = await makeAgent(store);
    const project = await store.createProject({ name: "P", type: "coding", agentId: agent.id });

    const result = await rest(server, `/api/admin/projects/${project.id}/vendor-components`, {
      method: "PUT",
      body: { components: [{ sourcePath: "a.yaml", origin: "internal" }, { sourcePath: "a.yaml", origin: "internal" }] },
    });

    expect(result.status).toBe(400);
  });

  it("POST /resolve-repositories matches an existing integration by canonical clone URL", async () => {
    await seedIntegration(store, "gerrit-1", "gerrit");
    await store.setIntegrationDiscoveredResources("gerrit-1", JSON.stringify({
      discoveredAt: new Date().toISOString(),
      repositories: [{
        key: "platform/runtime",
        name: "runtime",
        cloneUrlSsh: "ssh://git@gerrit.example.com:29418/platform/runtime.git",
      }],
    }));

    const result = await rest(server, "/api/admin/projects/resolve-repositories", {
      method: "POST",
      body: {
        repositories: [{
          cloneUrl: "https://gerrit.example.com/platform/runtime",
          localPath: "runtime",
        }],
      },
    });

    expect(result.status).toBe(200);
    expect(result.body?.["repositories"]).toEqual([{
      cloneUrl: "https://gerrit.example.com/platform/runtime",
      localPath: "runtime",
      status: "matched",
      match: {
        integrationId: "gerrit-1",
        integrationName: "gerrit-1",
        provider: "gerrit",
        repoKey: "platform/runtime",
        enabled: true,
      },
      candidates: [],
    }]);
  });

  it("POST /resolve-repositories reports ambiguous matches without choosing an integration", async () => {
    for (const integrationId of ["gerrit-a", "gerrit-b"]) {
      await seedIntegration(store, integrationId, "gerrit");
      await store.setIntegrationDiscoveredResources(integrationId, JSON.stringify({
        discoveredAt: new Date().toISOString(),
        repositories: [{
          key: "platform/runtime",
          name: "runtime",
          cloneUrlSsh: "git@gerrit.example.com:platform/runtime.git",
        }],
      }));
    }

    const result = await rest(server, "/api/admin/projects/resolve-repositories", {
      method: "POST",
      body: { repositories: [{ cloneUrl: "https://gerrit.example.com/platform/runtime.git" }] },
    });

    expect(result.status).toBe(200);
    const repositories = result.body?.["repositories"] as Array<Record<string, unknown>>;
    expect(repositories[0]?.["status"]).toBe("ambiguous");
    expect(repositories[0]?.["match"]).toBeNull();
    expect(repositories[0]?.["candidates"]).toEqual([
      expect.objectContaining({ integrationId: "gerrit-a", repoKey: "platform/runtime" }),
      expect.objectContaining({ integrationId: "gerrit-b", repoKey: "platform/runtime" }),
    ]);
  });

  it("POST /resolve-repositories preserves repositories without a known integration", async () => {
    await seedIntegration(store, "gerrit-1", "gerrit");

    const result = await rest(server, "/api/admin/projects/resolve-repositories", {
      method: "POST",
      body: { repositories: [{ cloneUrl: "https://unknown.example.com/team/api", localPath: "api" }] },
    });

    expect(result.status).toBe(200);
    expect(result.body?.["repositories"]).toEqual([{
      cloneUrl: "https://unknown.example.com/team/api",
      localPath: "api",
      status: "unmatched",
      match: null,
      candidates: [],
    }]);
  });

  it("POST /skill-sources/list rejects SSH sources without SSH auth", async () => {
    const originalSshAuthSock = process.env["SSH_AUTH_SOCK"];
    delete process.env["SSH_AUTH_SOCK"];
    try {
      const r = await rest(server, "/api/admin/projects/skill-sources/list", {
        method: "POST",
        body: { source: "ssh://skills.example.com/org/agent-skills" },
      });

      expect(r.status).toBe(400);
      expect(r.body?.["error"]).toMatch(/SSH_AUTH_SOCK/);
    } finally {
      if (originalSshAuthSock === undefined) delete process.env["SSH_AUTH_SOCK"];
      else process.env["SSH_AUTH_SOCK"] = originalSshAuthSock;
    }
  });

  it("POST /skill-sources/list treats unreadable known_hosts as a client error", async () => {
    const originalSshAuthSock = process.env["SSH_AUTH_SOCK"];
    process.env["SSH_AUTH_SOCK"] = "/tmp/ve-test-ssh.sock";
    try {
      const r = await rest(server, "/api/admin/projects/skill-sources/list", {
        method: "POST",
        body: {
          source: "ssh://skills.example.com/org/agent-skills",
          sshKnownHostsPath: "/app/secrets/virtual-engineer-missing-known-hosts",
        },
      });

      expect(r.status).toBe(400);
      expect(r.body?.["error"]).toMatch(/known_hosts path is not readable/);
    } finally {
      if (originalSshAuthSock === undefined) delete process.env["SSH_AUTH_SOCK"];
      else process.env["SSH_AUTH_SOCK"] = originalSshAuthSock;
    }
  });

  it("POST /skill-sources/list rejects empty SSH option strings", async () => {
    const r = await rest(server, "/api/admin/projects/skill-sources/list", {
      method: "POST",
      body: { source: "ssh://skills.example.com/org/agent-skills", sshUser: "  " },
    });

    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/SSH user must not be empty/);
  });

  it("POST /skill-sources/list rejects SSH ports outside the TCP range", async () => {
    const r = await rest(server, "/api/admin/projects/skill-sources/list", {
      method: "POST",
      body: { source: "ssh://skills.example.com/org/agent-skills", sshPort: 294193 },
    });

    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/SSH port must be between 1 and 65535/);
  });

  it("POST /skill-sources/list treats malformed SSH URLs as client errors", async () => {
    const originalSshAuthSock = process.env["SSH_AUTH_SOCK"];
    process.env["SSH_AUTH_SOCK"] = "/tmp/ve-test-ssh.sock";
    try {
      const r = await rest(server, "/api/admin/projects/skill-sources/list", {
        method: "POST",
        body: { source: "ssh://", sshPort: 29418, sshKnownHostsPath: TEST_KNOWN_HOSTS_PATH },
      });

      expect(r.status).toBe(400);
      expect(r.body?.["error"]).toMatch(/Invalid SSH skill source URL/);
    } finally {
      if (originalSshAuthSock === undefined) delete process.env["SSH_AUTH_SOCK"];
      else process.env["SSH_AUTH_SOCK"] = originalSshAuthSock;
    }
  });

  it("POST /skill-sources/list treats conflicting SSH ports as client errors", async () => {
    const originalSshAuthSock = process.env["SSH_AUTH_SOCK"];
    process.env["SSH_AUTH_SOCK"] = "/tmp/ve-test-ssh.sock";
    try {
      const r = await rest(server, "/api/admin/projects/skill-sources/list", {
        method: "POST",
        body: {
          source: "ssh://skills.example.com:2222/org/agent-skills",
          sshPort: 29418,
          sshKnownHostsPath: TEST_KNOWN_HOSTS_PATH,
        },
      });

      expect(r.status).toBe(400);
      expect(r.body?.["error"]).toMatch(/Conflicting SSH ports/);
    } finally {
      if (originalSshAuthSock === undefined) delete process.env["SSH_AUTH_SOCK"];
      else process.env["SSH_AUTH_SOCK"] = originalSshAuthSock;
    }
  });

  it("GET / returns empty initially", async () => {
    const r = await rest(server, "/api/admin/projects");
    expect(r.status).toBe(200);
    expect(r.body?.["projects"]).toEqual([]);
  });

  it("POST / returns 501 (not 400) when the integration store is not wired", async () => {
    const agent = await makeAgent(store, "review");
    const serverWithout = createAdminServer(makeDepsWithoutIntegrationStore(store));
    await new Promise<void>((resolve) => serverWithout.listen(0, "127.0.0.1", resolve));
    try {
      const r = await rest(serverWithout, "/api/admin/projects", {
        method: "POST",
        body: {
          type: "review",
          name: "App",
          agentId: agent.id,
          reviewConfig: { integrationId: "gerrit-1", repoKeys: ["superproject"] },
        },
      });
      expect(r.status).toBe(501);
      expect(r.body?.["error"]).toMatch(/Integration store not available/);
    } finally {
      await new Promise<void>((resolve, reject) =>
        serverWithout.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("PUT /:id returns 501 (not 400) when reassigning agentId without a wired integration store", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1", "redmine");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const created = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding",
        name: "App",
        agentId: agent.id,
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "PLATFORM" },
        pushTargets: [
          { integrationId: "gerrit-1", repoKey: "superproject", cloneUrl: "ssh://g/super", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
        ],
      },
    });
    expect(created.status).toBe(201);
    const projectId = (created.body?.["project"] as Record<string, unknown>)["id"] as string;
    const otherAgent = await makeAgent(store, "coding");

    const serverWithout = createAdminServer(makeDepsWithoutIntegrationStore(store));
    await new Promise<void>((resolve) => serverWithout.listen(0, "127.0.0.1", resolve));
    try {
      const r = await rest(serverWithout, `/api/admin/projects/${projectId}`, {
        method: "PUT",
        body: { agentId: otherAgent.id },
      });
      expect(r.status).toBe(501);
      expect(r.body?.["error"]).toMatch(/Integration store not available/);
    } finally {
      await new Promise<void>((resolve, reject) =>
        serverWithout.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("POST / creates a coding project with ticket source and 2 push targets", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1", "redmine");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding",
        name: "App",
        agentId: agent.id,
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "PLATFORM" },
        pushTargets: [
          { integrationId: "gerrit-1", repoKey: "superproject", cloneUrl: "ssh://g/super", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
          { integrationId: "gerrit-1", repoKey: "core-lib", cloneUrl: "ssh://g/core", targetBranch: "main", role: "submodule", commitOrder: 2, localPath: "libs/core" },
        ],
      },
    });
    expect(r.status).toBe(201);
    const project = r.body?.["project"] as Record<string, unknown>;
    expect(project["name"]).toBe("App");
    expect(project["type"]).toBe("coding");
    expect(project["pushTargetCount"]).toBe(2);
    const pts = project["pushTargets"] as Array<Record<string, unknown>>;
    expect(pts).toHaveLength(2);
    expect(pts[0]?.["commitOrder"]).toBe(1);
    expect(pts[1]?.["commitOrder"]).toBe(2);
    const ts = project["ticketSource"] as Record<string, unknown>;
    expect((ts["integration"] as Record<string, unknown>)["id"]).toBe("redmine-1");
  });

  it("POST / persists vendor components together with the project", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1", "redmine");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding",
        name: "Yocto",
        agentId: agent.id,
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "PLATFORM" },
        pushTargets: [
          { integrationId: "gerrit-1", repoKey: "superproject", cloneUrl: "ssh://g/super", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
        ],
        vendorComponents: [
          { sourcePath: "kas/config.yaml", localPath: "layers/poky", cloneUrl: "https://git.yoctoproject.org/git/poky", origin: "patch_required" },
        ],
      },
    });

    expect(r.status).toBe(201);
    const projectId = (r.body?.["project"] as Record<string, unknown>)["id"] as string;
    const stored = await store.listProjectVendorComponents(makeProjectId(projectId));
    expect(stored.map((c) => [c.sourcePath, c.origin])).toEqual([
      ["kas/config.yaml", "patch_required"],
    ]);
  });

  it("POST / accepts several components declared by one manifest", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1", "redmine");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding",
        name: "Yocto",
        agentId: agent.id,
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "PLATFORM" },
        pushTargets: [
          { integrationId: "gerrit-1", repoKey: "superproject", cloneUrl: "ssh://g/super", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
        ],
        vendorComponents: [
          { sourcePath: ".config.yaml", localPath: "sources/meta-phytec", origin: "patch_required" },
          { sourcePath: ".config.yaml", localPath: "sources/meta-freescale", origin: "patch_required" },
        ],
      },
    });

    expect(r.status).toBe(201);
    const projectId = (r.body?.["project"] as Record<string, unknown>)["id"] as string;
    const stored = await store.listProjectVendorComponents(makeProjectId(projectId));
    expect(stored.map((c) => c.localPath)).toEqual(["sources/meta-freescale", "sources/meta-phytec"]);
  });

  it("POST / rolls back the project when vendor components are invalid", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1", "redmine");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding",
        name: "Yocto",
        agentId: agent.id,
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "PLATFORM" },
        pushTargets: [
          { integrationId: "gerrit-1", repoKey: "superproject", cloneUrl: "ssh://g/super", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
        ],
        vendorComponents: [
          { sourcePath: "dup.yaml", origin: "internal" },
          { sourcePath: "dup.yaml", origin: "patch_required" },
        ],
      },
    });

    expect(r.status).toBe(400);
    expect(await store.listProjects()).toEqual([]);
  });

  it("POST / normalizes and deduplicates reviewer emails", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1", "redmine");
    await seedIntegration(store, "gerrit-1", "gerrit");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding",
        name: "Reviewers",
        agentId: agent.id,
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "REVIEWERS" },
        pushTargets: [{
          integrationId: "gerrit-1",
          repoKey: "app",
          cloneUrl: "ssh://g/app",
          targetBranch: "main",
          role: "primary",
          commitOrder: 1,
          localPath: ".",
          reviewerEmails: [" Alice@Example.com ", "alice@example.com", "BOB@example.com"],
        }],
      },
    });

    expect(r.status).toBe(201);
    const project = r.body?.["project"] as Record<string, unknown>;
    const targets = project["pushTargets"] as Array<Record<string, unknown>>;
    expect(targets[0]?.["reviewerEmails"]).toEqual(["alice@example.com", "bob@example.com"]);
  });

  it("POST / rejects more than 20 reviewer emails per push target", async () => {
    const agent = await makeAgent(store, "coding");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding",
        name: "TooManyReviewers",
        agentId: agent.id,
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "TOO-MANY" },
        pushTargets: [{
          integrationId: "gerrit-1",
          repoKey: "app",
          cloneUrl: "ssh://g/app",
          targetBranch: "main",
          role: "primary",
          commitOrder: 1,
          localPath: ".",
          reviewerEmails: Array.from({ length: 21 }, (_, index) => `reviewer${index}@example.com`),
        }],
      },
    });

    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/20/);
  });

  it("POST / rejects reviewer emails for GitHub push targets", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1", "redmine");
    await seedIntegration(store, "github-1", "github");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding",
        name: "GitHubReviewers",
        agentId: agent.id,
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "GITHUB" },
        pushTargets: [{
          integrationId: "github-1",
          repoKey: "org/app",
          cloneUrl: "https://github.com/org/app.git",
          targetBranch: "main",
          role: "primary",
          commitOrder: 1,
          localPath: ".",
          reviewerEmails: ["alice@example.com"],
        }],
      },
    });

    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/not supported for github/i);
  });

  it("POST / rejects push-target SSH key paths outside approved secret directories", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1", "redmine");
    await seedIntegration(store, "gerrit-1", "gerrit");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding",
        name: "UnsafeKeyPath",
        agentId: agent.id,
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "UNSAFE" },
        pushTargets: [
          { integrationId: "gerrit-1", repoKey: "superproject", cloneUrl: "ssh://g/super", targetBranch: "main", role: "primary", commitOrder: 1, localPath: ".", sshKeyPath: "/etc/passwd" },
        ],
      },
    });

    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/SSH key path must be inside an approved secrets directory/);
  });

  it("POST / omits the removed skillDiscoveryEnabled field", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1", "redmine");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const response = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding",
        name: "WithSkills",
        agentId: agent.id,
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "A" },
        pushTargets: [
          { integrationId: "gerrit-1", repoKey: "superproject", cloneUrl: "ssh://g/super", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
        ],
      },
    });

    expect(response.status).toBe(201);
    const project = response.body?.["project"] as Record<string, unknown>;
    expect(project).not.toHaveProperty("skillDiscoveryEnabled");
    expect(project).not.toHaveProperty("localSkillsPath");
  });

  it("POST / rejects the removed skillDiscoveryEnabled field", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1", "redmine");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const response = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding",
        name: "LegacySkillsFlag",
        agentId: agent.id,
        skillDiscoveryEnabled: false,
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "B" },
        pushTargets: [
          { integrationId: "gerrit-1", repoKey: "superproject", cloneUrl: "ssh://g/super", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
        ],
      },
    });

    expect(response.status).toBe(400);
    expect(response.body?.["error"]).toBe(
      "skillDiscoveryEnabled has been removed; omit it from project payloads"
    );
  });

  it("POST / rejects the removed localSkillsPath field", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1", "redmine");
    await seedIntegration(store, "gerrit-1", "gerrit");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding",
        name: "LegacyLocalSkillsPath",
        agentId: agent.id,
        localSkillsPath: "team/skills",
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "LOCALSKILLS" },
        pushTargets: [
          { integrationId: "gerrit-1", repoKey: "superproject", cloneUrl: "ssh://g/super", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
        ],
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toBe(
      "localSkillsPath has been removed; omit it from project payloads"
    );
  });

  it("POST / persists normalized remote skill sources", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1", "redmine");
    await seedIntegration(store, "gerrit-1", "gerrit");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding",
        name: "WithRemoteSkills",
        agentId: agent.id,
        skillSources: [{ source: "ssh://skills.example.com/org/agent-skills", skills: ["skill-a", "skill-b", "skill-a"], sshUser: "git-user", sshPort: 29418, sshKeyPath: "/app/secrets/id_ed25519", sshKnownHostsPath: "/app/secrets/known_hosts" }],
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "SKILLS" },
        pushTargets: [
          { integrationId: "gerrit-1", repoKey: "superproject", cloneUrl: "ssh://g/super", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
        ],
      },
    });

    expect(r.status).toBe(201);
    const project = r.body?.["project"] as Record<string, unknown>;
    expect(project["skillSources"]).toEqual([
      { source: "ssh://skills.example.com/org/agent-skills", skills: ["skill-a", "skill-b"], sshUser: "git-user", sshPort: 29418, sshKeyPath: "/app/secrets/id_ed25519", sshKnownHostsPath: "/app/secrets/known_hosts" },
    ]);
    const stored = await store.getProjectById(makeProjectId(String(project["id"])));
    expect(stored?.skillSourcesJson).toBe(JSON.stringify(project["skillSources"]));
  });

  it("POST / defaults omitted remote skill sources to empty", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "DefaultEmptySkills",
        agentId: agent.id,
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["platform/api"] },
      },
    });

    expect(r.status).toBe(201);
    const project = r.body?.["project"] as Record<string, unknown>;
    expect(project["skillSources"]).toEqual([]);
    const stored = await store.getProjectById(makeProjectId(String(project["id"])));
    expect(stored?.skillSourcesJson).toBe(JSON.stringify(project["skillSources"]));
  });

  it("POST / preserves an explicit empty remote skill source list", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "NoPreloadedSkills",
        agentId: agent.id,
        skillSources: [],
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["platform/api"] },
      },
    });

    expect(r.status).toBe(201);
    const project = r.body?.["project"] as Record<string, unknown>;
    expect(project["skillSources"]).toEqual([]);
    const stored = await store.getProjectById(makeProjectId(String(project["id"])));
    expect(stored?.skillSourcesJson).toBe("[]");
  });

  it("POST / rejects remote skill sources without skills or installAll", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "BadSkills",
        agentId: agent.id,
        skillSources: [{ source: "ssh://skills.example.com/org/agent-skills", skills: [] }],
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["platform/api"] },
      },
    });

    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/Select at least one skill/);
  });

  it("POST / rejects empty SSH option strings in remote skill sources", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "BadSshOptions",
        agentId: agent.id,
        skillSources: [{ source: "ssh://skills.example.com/org/agent-skills", skills: ["skill-a"], sshKeyPath: " " }],
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["platform/api"] },
      },
    });

    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/SSH key path must not be empty/);
  });

  it("POST / rejects traversal in remote skill source SSH paths", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "UnsafeKnownHostsPath",
        agentId: agent.id,
        skillSources: [{ source: "ssh://skills.example.com/org/agent-skills", skills: ["skill-a"], sshKnownHostsPath: "/app/secrets/../../etc/passwd" }],
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["platform/api"] },
      },
    });

    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/SSH known_hosts path must be inside an approved secrets directory/);
  });

  it("POST / rejects remote skill source ports outside the TCP range", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "BadSshPort",
        agentId: agent.id,
        skillSources: [{ source: "ssh://skills.example.com/org/agent-skills", skills: ["skill-a"], sshPort: 294193 }],
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["platform/api"] },
      },
    });

    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/SSH port must be between 1 and 65535/);
  });

  it("POST / validates remote skill source connectivity before saving", async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    const validateSkillSourcesConnection = vi.fn(async () => {});
    server = createAdminServer(makeDeps(store, validateSkillSourcesConnection));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "ValidateRemoteSkills",
        agentId: agent.id,
        skillSources: [{ source: "ssh://skills.example.com/org/agent-skills", skills: ["skill-a"], sshUser: "git-user", sshPort: 29418, sshKnownHostsPath: TEST_KNOWN_HOSTS_PATH }],
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["platform/api"] },
      },
    });

    expect(r.status).toBe(201);
    expect(validateSkillSourcesConnection).toHaveBeenCalledWith([
      { source: "ssh://skills.example.com/org/agent-skills", skills: ["skill-a"], sshUser: "git-user", sshPort: 29418, sshKnownHostsPath: TEST_KNOWN_HOSTS_PATH },
    ]);
  });

  it("POST / reports the failing remote skill source when connectivity validation fails", async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    const validateSkillSourcesConnection = vi.fn(async () => {
      throw new Error('Skill source #1 "ssh://skills.example.com/org/agent-skills": SSH connection check failed for skill source "ssh://skills.example.com/org/agent-skills": exit code 255; stderr: Permission denied (publickey).');
    });
    server = createAdminServer(makeDeps(store, validateSkillSourcesConnection));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "BadRemoteSkills",
        agentId: agent.id,
        skillSources: [{ source: "ssh://skills.example.com/org/agent-skills", skills: ["skill-a"], sshKnownHostsPath: TEST_KNOWN_HOSTS_PATH }],
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["platform/api"] },
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/Failed to validate skill sources before saving/);
    expect(r.body?.["error"]).toMatch(/Skill source #1 "ssh:\/\/skills\.example\.com\/org\/agent-skills"/);
    expect(r.body?.["error"]).toMatch(/Permission denied/);
    expect(await store.listProjects()).toHaveLength(0);
  });

  it("POST / creates a review project with reviewConfig", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "ReviewProj",
        agentId: agent.id,
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["platform/api"], assignmentMode: "automatic" },
      },
    });
    expect(r.status).toBe(201);
    const project = r.body?.["project"] as Record<string, unknown>;
    expect(project["type"]).toBe("review");
    const rc = project["reviewConfig"] as Record<string, unknown>;
    expect((rc["repos"] as string[])).toContain("platform/api");
    expect(rc["assignmentMode"]).toBe("automatic");
  });

  it("POST / and PUT /:id persist an optional normalized review branch list", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const created = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "BranchReview",
        agentId: agent.id,
        reviewConfig: {
          integrationId: "gerrit-1",
          repoKeys: ["platform/api"],
          branches: [" python ", "refs/heads/main", "python"],
        },
      },
    });
    expect(created.status).toBe(201);
    const project = created.body?.["project"] as { id: string; reviewConfig: { branches: string[] } };
    expect(project.reviewConfig.branches).toEqual(["python", "main"]);

    const listed = await rest(server, "/api/admin/projects");
    const summary = (listed.body?.["projects"] as Array<{ id: string; reviewConfig: { branches: string[] } }>)
      .find((entry) => entry.id === project.id);
    expect(summary?.reviewConfig.branches).toEqual(["python", "main"]);

    const updated = await rest(server, `/api/admin/projects/${project.id}`, {
      method: "PUT",
      body: { reviewConfig: { integrationId: "gerrit-1", repoKeys: ["platform/api"] } },
    });
    expect(updated.status).toBe(200);
    expect((updated.body?.["project"] as { reviewConfig: { branches: string[] } }).reviewConfig.branches).toEqual([]);
  });

  it("POST / rejects review branch names that cannot select a branch", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const cases: Array<{ branches: string[]; expected: RegExp }> = [
      { branches: ["main, python"], expected: /Branches #1: Branch names must not contain spaces or commas/ },
      // Stripping the prefix would leave an empty list, which silently means "every branch".
      { branches: ["main", "refs/heads/"], expected: /Branches #2: Branch name must include a name after refs\/heads\// },
    ];

    for (const [index, testCase] of cases.entries()) {
      const r = await rest(server, "/api/admin/projects", {
        method: "POST",
        body: {
          type: "review",
          name: `BadBranches${index}`,
          agentId: agent.id,
          reviewConfig: { integrationId: "gerrit-1", repoKeys: ["platform/api"], branches: testCase.branches },
        },
      });

      expect(r.status).toBe(400);
      expect(r.body?.["error"]).toMatch(testCase.expected);
    }
    expect(await store.listProjects()).toHaveLength(0);
  });

  it("POST / rejects a review integration without code review capability", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "redmine-review", "redmine");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "InvalidReviewProvider",
        agentId: agent.id,
        reviewConfig: { integrationId: "redmine-review", repoKeys: ["platform/api"] },
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/code review/i);
  });

  it("POST / returns 409 when ticket source is already claimed by another project", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const body1 = {
      type: "coding", name: "First", agentId: agent.id,
      ticketSource: { integrationId: "redmine-1", ticketProjectKey: "PROJ" },
      pushTargets: [{ integrationId: "gerrit-1", repoKey: "r1", cloneUrl: "ssh://x", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." }],
    };
    const r1 = await rest(server, "/api/admin/projects", { method: "POST", body: body1 });
    expect(r1.status).toBe(201);
    const body2 = { ...body1, name: "Second" };
    const r2 = await rest(server, "/api/admin/projects", { method: "POST", body: body2 });
    expect(r2.status).toBe(409);
    expect((r2.body?.["message"] as string)).toMatch(/First/);
    expect(r2.body?.["conflictingProjectName"]).toBe("First");
  });

  it("POST / allows multiple review projects to cover the same repo", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const body1 = {
      type: "review", name: "R1", agentId: agent.id,
      reviewConfig: { integrationId: "gerrit-1", repoKeys: ["platform/api"] },
    };
    expect((await rest(server, "/api/admin/projects", { method: "POST", body: body1 })).status).toBe(201);
    const r = await rest(server, "/api/admin/projects", { method: "POST", body: { ...body1, name: "R2" } });
    expect(r.status).toBe(201);
  });

  it("POST / returns 400 when agent.type mismatches project.type", async () => {
    const codingAgent = await makeAgent(store, "coding");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review", name: "Mismatch", agentId: codingAgent.id,
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["x"] },
      },
    });
    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/mismatch/i);
  });

  it("POST / requires an enabled agent with an active agent-execution integration", async () => {
    await seedIntegration(store, "agent-copilot", "copilot");
    await seedIntegration(store, "disabled-agent-integration", "copilot", false);
    await seedIntegration(store, "redmine-agent-integration", "redmine");

    const cases: Array<{
      name: string;
      enabled: boolean;
      integrationId: string | null;
      expected: RegExp;
    }> = [
      { name: "DisabledAgent", enabled: false, integrationId: "agent-copilot", expected: /disabled/i },
      { name: "UnlinkedAgent", enabled: true, integrationId: null, expected: /linked integration/i },
      { name: "DisabledIntegration", enabled: true, integrationId: "disabled-agent-integration", expected: /disabled/i },
      { name: "NonAgentIntegration", enabled: true, integrationId: "redmine-agent-integration", expected: /agent.execution|agent execution/i },
    ];

    for (const testCase of cases) {
      const agent = await store.createAgent({
        name: testCase.name,
        type: "review",
        modelConfigJson: "{}",
        enabled: testCase.enabled,
        integrationId: testCase.integrationId,
        systemPromptId: "system_review",
        instructionsPromptId: "instructions_review",
      });
      const response = await rest(server, "/api/admin/projects", {
        method: "POST",
        body: {
          type: "review",
          name: testCase.name,
          agentId: agent.id,
          reviewConfig: { integrationId: "gerrit-1", repoKeys: ["x"] },
        },
      });

      expect(response.status).toBe(400);
      expect(response.body?.["error"]).toMatch(testCase.expected);
    }
  });

  it("PUT /:id rejects reassignment to an agent without an active agent integration", async () => {
    const originalAgent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const created = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "Reassignment",
        agentId: originalAgent.id,
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["x"] },
      },
    });
    expect(created.status).toBe(201);
    const projectId = (created.body?.["project"] as { id: string }).id;
    const disabledAgent = await store.createAgent({
      name: "disabled-replacement",
      type: "review",
      modelConfigJson: "{}",
      enabled: false,
      integrationId: "agent-copilot",
      systemPromptId: "system_review",
      instructionsPromptId: "instructions_review",
    });

    const response = await rest(server, `/api/admin/projects/${projectId}`, {
      method: "PUT",
      body: { agentId: disabledAgent.id },
    });

    expect(response.status).toBe(400);
    expect(response.body?.["error"]).toMatch(/disabled/i);
  });

  it("POST / rejects malformed agent override JSON", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "MalformedOverride",
        agentId: agent.id,
        agentOverrideJson: "{not-json",
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["x"] },
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/override.*JSON/i);
  });

  it("POST / returns 400 when the agent has an unknown review strategy", async () => {
    await seedIntegration(store, "agent-copilot", "copilot");
    const agent = await store.createAgent({
      name: "invalid-review-bot",
      type: "review",
      modelConfigJson: JSON.stringify({ providerOptions: { reviewStrategy: "unknown" } }),
      enabled: true,
      integrationId: "agent-copilot",
      systemPromptId: "system_review",
      instructionsPromptId: "instructions_review",
    });
    await seedIntegration(store, "gerrit-1", "gerrit");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "InvalidAgentStrategy",
        agentId: agent.id,
        agentOverrideJson: "{}",
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["x"] },
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toBe("Unknown review strategy 'unknown'");
  });

  it("PUT /:id returns 400 when the agent has an unknown review strategy", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const created = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "ExistingReviewProject",
        agentId: agent.id,
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["x"] },
      },
    });
    const projectId = (created.body?.["project"] as { id: string }).id;
    await store.updateAgent(agent.id, {
      modelConfigJson: JSON.stringify({ providerOptions: { reviewStrategy: "unknown" } }),
    });

    const r = await rest(server, `/api/admin/projects/${projectId}`, {
      method: "PUT",
      body: { agentOverrideJson: "{}" },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toBe("Unknown review strategy 'unknown'");
  });

  it("POST / rejects project prompt overrides with crossed roles", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "CrossedPrompts",
        agentId: agent.id,
        agentOverrideJson: JSON.stringify({
          systemPromptId: "instructions_generic_code",
          instructionsPromptId: "system_generic_code",
        }),
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["x"] },
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/not (?:a )?System Prompt/i);
  });

  it("rejects a project override that sets the review depth", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "DepthOverride",
        agentId: agent.id,
        agentOverrideJson: JSON.stringify({ providerOptions: { reviewDepth: "deep" } }),
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["x"] },
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/review depth.*cannot be overridden/i);
  });

  it("rejects a project override that sets the review code tools", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");

    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "ToolsOverride",
        agentId: agent.id,
        agentOverrideJson: JSON.stringify({ providerOptions: { reviewCodeTools: ["git_history"] } }),
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["x"] },
      },
    });

    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toMatch(/review code tools.*cannot be overridden/i);
  });

  it("rejects conflicting project overrides for native review agents", async () => {
    await seedIntegration(store, "agent-copilot", "copilot");
    const agent = await store.createAgent({
      name: "native-review-bot",
      type: "review",
      modelConfigJson: JSON.stringify({ providerOptions: { reviewStrategy: "copilot_native" } }),
      enabled: true,
      integrationId: "agent-copilot",
      systemPromptId: "system_review",
      instructionsPromptId: "instructions_review",
    });
    await seedIntegration(store, "gerrit-1", "gerrit");
    const createResponse = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "NativeOverride",
        agentId: agent.id,
        agentOverrideJson: JSON.stringify({ model: "project-model" }),
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["x"] },
      },
    });

    expect(createResponse.status).toBe(400);
    expect(createResponse.body?.["error"]).toMatch(/native review.*model/i);

    const validCreate = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "review",
        name: "NativeWorkflowOverride",
        agentId: agent.id,
        agentOverrideJson: JSON.stringify({ instructionsPromptId: "instructions_generic_code" }),
        reviewConfig: { integrationId: "gerrit-1", repoKeys: ["x"] },
      },
    });
    expect(validCreate.status).toBe(201);

    const projectId = (validCreate.body?.["project"] as { id: string }).id;
    const updateResponse = await rest(server, `/api/admin/projects/${projectId}`, {
      method: "PUT",
      body: {
        agentOverrideJson: JSON.stringify({
          systemPromptId: "system_generic_code",
          providerOptions: { reviewStrategy: "ve_direct", reasoningEffort: "high" },
        }),
      },
    });
    expect(updateResponse.status).toBe(400);
    expect(updateResponse.body?.["error"]).toMatch(/native review.*systemPromptId/i);
  });

  it("POST / coding requires ticketSource and at least one pushTarget", async () => {
    const agent = await makeAgent(store, "coding");
    const noPush = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: { type: "coding", name: "NoPush", agentId: agent.id, ticketSource: { integrationId: "x", ticketProjectKey: "k" }, pushTargets: [] },
    });
    expect(noPush.status).toBe(400);
    const noTicket = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: { type: "coding", name: "NoTicket", agentId: agent.id, pushTargets: [{ integrationId: "g", repoKey: "r", cloneUrl: "u", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." }] },
    });
    expect(noTicket.status).toBe(400);
  });

  it.each(["../outside", "/absolute/path", "libs/../../outside"])(
    "POST / rejects push-target paths outside the workspace: %s",
    async (localPath) => {
      const agent = await makeAgent(store, "coding");
      const r = await rest(server, "/api/admin/projects", {
        method: "POST",
        body: {
          type: "coding",
          name: "Unsafe path",
          agentId: agent.id,
          ticketSource: { integrationId: "tickets", ticketProjectKey: "P" },
          pushTargets: [{
            integrationId: "git",
            repoKey: "repo",
            cloneUrl: "https://host/repo.git",
            targetBranch: "main",
            role: "primary",
            commitOrder: 1,
            localPath,
          }],
        },
      });
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).toMatch(/localPath|workspace/i);
    },
  );

  it("POST / rejects push targets that normalize to the same workspace path", async () => {
    const agent = await makeAgent(store, "coding");
    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding", name: "Duplicate paths", agentId: agent.id,
        ticketSource: { integrationId: "tickets", ticketProjectKey: "P" },
        pushTargets: [
          { integrationId: "git", repoKey: "one", cloneUrl: "https://host/one.git", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "repo" },
          { integrationId: "git", repoKey: "two", cloneUrl: "https://host/two.git", targetBranch: "main", role: "related", commitOrder: 2, localPath: "libs/../repo" },
        ],
      },
    });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/duplicate localPath/i);
  });

  it("POST / rejects ssh protocol URLs for HTTPS-only integrations", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "github-1", "github");
    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding", name: "SSH GitHub", agentId: agent.id,
        ticketSource: { integrationId: "tickets", ticketProjectKey: "P" },
        pushTargets: [{
          integrationId: "github-1", repoKey: "owner/repo",
          cloneUrl: "ssh://git@github.com/owner/repo.git", targetBranch: "main",
          role: "primary", commitOrder: 1, localPath: ".",
        }],
      },
    });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/trusted HTTPS origin/i);
  });

  it("POST / review requires reviewConfig", async () => {
    const agent = await makeAgent(store, "review");
    const r = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: { type: "review", name: "Bad", agentId: agent.id },
    });
    expect(r.status).toBe(400);
  });

  it("PUT /:id replaces push targets atomically", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const created = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding", name: "P", agentId: agent.id,
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "K" },
        pushTargets: [
          { integrationId: "gerrit-1", repoKey: "old1", cloneUrl: "u", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
          { integrationId: "gerrit-1", repoKey: "old2", cloneUrl: "u", targetBranch: "main", role: "submodule", commitOrder: 2, localPath: "x" },
        ],
      },
    });
    const id = (created.body?.["project"] as Record<string, unknown>)["id"] as string;
    const r = await rest(server, `/api/admin/projects/${id}`, {
      method: "PUT",
      body: {
        pushTargets: [
          { integrationId: "gerrit-1", repoKey: "new", cloneUrl: "u", targetBranch: "develop", role: "primary", commitOrder: 1, localPath: "." },
        ],
      },
    });
    expect(r.status).toBe(200);
    const project = r.body?.["project"] as Record<string, unknown>;
    const pts = project["pushTargets"] as Array<Record<string, unknown>>;
    expect(pts).toHaveLength(1);
    expect(pts[0]?.["repoKey"]).toBe("new");
  });

  it("PUT /:id rejects the removed skillDiscoveryEnabled field", async () => {
    const agent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const created = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding", name: "Toggle", agentId: agent.id,
        skillSources: [],
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "K" },
        pushTargets: [{ integrationId: "gerrit-1", repoKey: "r", cloneUrl: "u", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." }],
      },
    });
    const id = (created.body?.["project"] as Record<string, unknown>)["id"] as string;
    const r = await rest(server, `/api/admin/projects/${id}`, {
      method: "PUT",
      body: { skillDiscoveryEnabled: false },
    });
    expect(r.status).toBe(400);
    expect(r.body?.["error"]).toBe(
      "skillDiscoveryEnabled has been removed; omit it from project payloads"
    );
  });

  it("PUT /:id allows agent reassignment while the project has active tasks", async () => {
    const originalAgent = await makeAgent(store, "coding");
    const replacementAgent = await makeAgent(store, "coding");
    await seedIntegration(store, "redmine-1");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const created = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding", name: "Active", agentId: originalAgent.id,
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "K" },
        pushTargets: [{ integrationId: "gerrit-1", repoKey: "r", cloneUrl: "u", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." }],
      },
    });
    const id = (created.body?.["project"] as Record<string, unknown>)["id"] as string;
    await store.createTask(makeTaskId("active-agent-change"), makeTicketId("42"), undefined, undefined, undefined, undefined, undefined, undefined, id as import("../../src/interfaces.js").ProjectId);

    const response = await rest(server, `/api/admin/projects/${id}`, {
      method: "PUT",
      body: { agentId: replacementAgent.id },
    });

    expect(response.status).toBe(200);
    expect((await store.getProjectById(id as import("../../src/interfaces.js").ProjectId))?.agentId).toBe(replacementAgent.id);
  });

  it("PUT /:id preserves local skill loading when remote skill sources are configured", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const created = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: { type: "review", name: "EnableViaSources", agentId: agent.id, skillSources: [], reviewConfig: { integrationId: "gerrit-1", repoKeys: ["x"] } },
    });
    const id = (created.body?.["project"] as Record<string, unknown>)["id"] as string;

    const r = await rest(server, `/api/admin/projects/${id}`, {
      method: "PUT",
      body: {
        type: "review",
        skillSources: [{ source: "ssh://skills.example.com/org/agent-skills", skills: ["skill-a"], sshKnownHostsPath: TEST_KNOWN_HOSTS_PATH }],
      },
    });

    expect(r.status).toBe(200);
    const project = r.body?.["project"] as Record<string, unknown>;
    expect(project).not.toHaveProperty("skillDiscoveryEnabled");
    expect(project["skillSources"]).toEqual([{ source: "ssh://skills.example.com/org/agent-skills", skills: ["skill-a"], sshKnownHostsPath: TEST_KNOWN_HOSTS_PATH }]);
  });

  it("DELETE /:id removes the project (idempotent: 404 second time)", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const created = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: { type: "review", name: "D", agentId: agent.id, reviewConfig: { integrationId: "gerrit-1", repoKeys: ["x"] } },
    });
    const id = (created.body?.["project"] as Record<string, unknown>)["id"] as string;
    const d1 = await rest(server, `/api/admin/projects/${id}`, { method: "DELETE" });
    expect(d1.status).toBe(204);
    const d2 = await rest(server, `/api/admin/projects/${id}`, { method: "DELETE" });
    expect(d2.status).toBe(404);
  });

  it("GET / returns ticketSource and reviewConfig resolved with integration name", async () => {
    const codingAgent = await makeAgent(store, "coding");
    const reviewAgent = await makeAgent(store, "review");
    await seedIntegration(store, "redmine-1");
    await seedIntegration(store, "gerrit-1", "gerrit");
    await rest(server, "/api/admin/projects", {
      method: "POST",
      body: {
        type: "coding", name: "C", agentId: codingAgent.id,
        ticketSource: { integrationId: "redmine-1", ticketProjectKey: "K" },
        pushTargets: [{ integrationId: "gerrit-1", repoKey: "r", cloneUrl: "u", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." }],
      },
    });
    await rest(server, "/api/admin/projects", {
      method: "POST",
      body: { type: "review", name: "R", agentId: reviewAgent.id, reviewConfig: { integrationId: "gerrit-1", repoKeys: ["r2"] } },
    });
    const r = await rest(server, "/api/admin/projects");
    const projects = r.body?.["projects"] as Array<Record<string, unknown>>;
    expect(projects).toHaveLength(2);
    const coding = projects.find((p) => p["type"] === "coding")!;
    const codingTs = coding["ticketSource"] as Record<string, unknown>;
    const codingInteg = codingTs["integration"] as Record<string, unknown>;
    expect(codingInteg["name"]).toBe("redmine-1");
    expect(coding["agentName"]).toBe("coding-bot");
    const review = projects.find((p) => p["type"] === "review")!;
    const reviewRc = review["reviewConfig"] as Record<string, unknown>;
    const reviewInteg = reviewRc["integration"] as Record<string, unknown>;
    expect(reviewInteg["provider"]).toBe("gerrit");
  });

  it("PATCH /:id/enable and /disable toggle the flag", async () => {
    const agent = await makeAgent(store, "review");
    await seedIntegration(store, "gerrit-1", "gerrit");
    const created = await rest(server, "/api/admin/projects", {
      method: "POST",
      body: { type: "review", name: "E", agentId: agent.id, reviewConfig: { integrationId: "gerrit-1", repoKeys: ["x"] } },
    });
    const id = (created.body?.["project"] as Record<string, unknown>)["id"] as string;
    expect((await rest(server, `/api/admin/projects/${id}/enable`, { method: "PATCH" })).status).toBe(204);
    expect((await rest(server, `/api/admin/projects/${id}/disable`, { method: "PATCH" })).status).toBe(204);
  });
});
