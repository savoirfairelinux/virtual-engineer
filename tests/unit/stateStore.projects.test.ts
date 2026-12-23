import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "crypto";
import Database from "better-sqlite3";
import { SqliteStateStore, resolveAgentConfig } from "../../src/state/stateStore.js";
import { tempDatabasePath } from "./helpers/tempDatabase.js";
import {
  makeExternalChangeId,
  makeAgentId,
  makeProjectId,
  makeTaskId,
  makeTicketId,
  type AgentRecord,
  type ProjectRecord,
} from "../../src/interfaces.js";

function tempDbPath(): string {
  return tempDatabasePath("ve-projects");
}

async function makeAgent(store: SqliteStateStore, overrides: Partial<Parameters<SqliteStateStore["createAgent"]>[0]> = {}) {
  return store.createAgent({
    name: "Default Coding Agent",
    type: "coding",
    modelConfigJson: JSON.stringify({ model: "gpt-4.1", apiKey: "tok" }),
    systemPromptId: "system_generic_code",
    instructionsPromptId: "instructions_generic_code",
    enabled: true,
    ...overrides,
  });
}

async function makeIntegration(store: SqliteStateStore, id: string, provider: "redmine" | "gerrit" = "redmine") {
  await store.upsertIntegration({ id, provider, name: id, configJson: "{}", enabled: true });
}

describe("SqliteStateStore — Phase 2: agents", () => {
  let store: SqliteStateStore;

  beforeEach(async () => {
    store = await SqliteStateStore.create(tempDbPath());
  });

  afterEach(() => {
    store.close();
  });

  it("creates and retrieves an agent", async () => {
    const a = await makeAgent(store);
    expect(a.name).toBe("Default Coding Agent");
    expect(a.type).toBe("coding");
    expect(a.enabled).toBe(true);
    expect(a.maxConcurrent).toBe(1);
    const fetched = await store.getAgentById(a.id);
    expect(fetched?.id).toBe(a.id);
  });

  it("persists the creating user as the agent owner", async () => {
    await store.createUser({
      id: "agent-owner",
      username: "agent-owner",
      passwordHash: "scrypt:16384:8:1:salt:hash",
      role: "operator",
    });

    const agent = await makeAgent(store, { ownerUserId: "agent-owner" });

    expect(agent.ownerUserId).toBe("agent-owner");
    await expect(store.getAgentById(agent.id)).resolves.toMatchObject({
      ownerUserId: "agent-owner",
    });
  });

  it("rejects creating an agent with an empty required prompt id", async () => {
    await expect(store.createAgent({
      name: "Invalid",
      type: "coding",
      modelConfigJson: "{}",
      systemPromptId: "",
      instructionsPromptId: "instructions_generic_code",
    })).rejects.toThrow(/system prompt is required/i);
  });

  it("listAgents filters by type and enabled", async () => {
    await makeAgent(store, { name: "C1", type: "coding", enabled: true });
    await makeAgent(store, { name: "C2", type: "coding", enabled: false });
    await makeAgent(store, { name: "R1", type: "review", enabled: true });
    expect((await store.listAgents()).length).toBe(3);
    expect((await store.listAgents({ type: "coding" })).length).toBe(2);
    expect((await store.listAgents({ enabled: true })).length).toBe(2);
    expect((await store.listAgents({ type: "review", enabled: true })).length).toBe(1);
  });

  it("updates and toggles agent enabled state", async () => {
    const a = await makeAgent(store, { enabled: false });
    const updated = await store.updateAgent(a.id, { name: "Renamed", maxConcurrent: 5 });
    expect(updated.name).toBe("Renamed");
    expect(updated.maxConcurrent).toBe(5);
    await store.setAgentEnabled(a.id, true);
    const after = await store.getAgentById(a.id);
    expect(after?.enabled).toBe(true);
  });

  it("rejects clearing a required prompt during a direct update", async () => {
    const agent = await makeAgent(store);

    await expect(store.updateAgent(agent.id, { systemPromptId: null }))
      .rejects.toThrow(/system prompt is required/i);
  });

  it("deleteAgent throws if a project still references it", async () => {
    const a = await makeAgent(store);
    await store.createProject({ name: "P1", type: "coding", agentId: a.id });
    await expect(store.deleteAgent(a.id)).rejects.toThrow(/still referenced/);
  });

  it("deleteAgent succeeds when no project references it", async () => {
    const a = await makeAgent(store);
    await store.deleteAgent(a.id);
    expect(await store.getAgentById(a.id)).toBeNull();
  });
});

describe("SqliteStateStore — Phase 2: projects", () => {
  let store: SqliteStateStore;

  beforeEach(async () => {
    store = await SqliteStateStore.create(tempDbPath());
  });

  afterEach(() => {
    store.close();
  });

  it("creates a project linked to an existing agent", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({
      name: "Coding-1",
      type: "coding",
      agentId: a.id,
      postCloneScript: "echo hi",
    });
    expect(p.agentId).toBe(a.id);
    expect(p.postCloneScript).toBe("echo hi");
    expect(p.enabled).toBe(true);
  });

  it("deletes project access policies with the project", async () => {
    const agent = await makeAgent(store);
    const project = await store.createProject({
      id: "acl-cleanup-project",
      name: "ACL cleanup",
      type: "coding",
      agentId: agent.id,
    });
    const group = await store.createGroup({ name: "ACL cleanup group" });
    const policy = await store.createPolicy({
      id: `project-access:${project.id}:group:${group.id}`,
      name: "ACL cleanup policy",
    });
    await store.setPolicyRules(policy.id, [{ permission: "project.read", resourceId: project.id }]);
    await store.createBinding({ policyId: policy.id, principalType: "group", principalId: group.id });

    await store.deleteProject(project.id);

    await expect(store.getPolicyById(policy.id)).resolves.toBeNull();
    await expect(store.listPolicyRules(policy.id)).resolves.toEqual([]);
    await expect(store.listBindingsForPolicy(policy.id)).resolves.toEqual([]);
  });

  it("persists the creating user as the project owner", async () => {
    await store.createUser({
      id: "project-owner",
      username: "project-owner",
      passwordHash: "scrypt:16384:8:1:salt:hash",
      role: "operator",
    });
    const agent = await makeAgent(store);

    const project = await store.createProject({
      name: "Owned project",
      type: "coding",
      agentId: agent.id,
      ownerUserId: "project-owner",
    });

    expect(project.ownerUserId).toBe("project-owner");
    await expect(store.getProjectById(project.id)).resolves.toMatchObject({
      ownerUserId: "project-owner",
    });
  });

  it("persists and updates skillSourcesJson (defaults to empty array)", async () => {
    const a = await makeAgent(store);
    const off = await store.createProject({ name: "Off", type: "coding", agentId: a.id });
    expect(off.skillSourcesJson).toBe("[]");

    const sources = JSON.stringify([{ source: "ssh://skills.example.com/org/agent-skills", skills: ["skill-a", "skill-b"] }]);
    const on = await store.createProject({
      name: "On",
      type: "coding",
      agentId: a.id,
      skillSourcesJson: sources,
    });
    expect(on.skillSourcesJson).toBe(sources);
    expect((await store.getProjectById(on.id))?.skillSourcesJson).toBe(sources);

    const updated = await store.updateProject(on.id, { skillSourcesJson: "[]" });
    expect(updated.skillSourcesJson).toBe("[]");
    expect((await store.getProjectById(on.id))?.skillSourcesJson).toBe("[]");
  });

  it("allows direct agent updates while the active task continues", async () => {
    const originalAgent = await makeAgent(store, { name: "Original" });
    const replacementAgent = await makeAgent(store, { name: "Replacement" });
    const project = await store.createProject({ name: "Before", type: "coding", agentId: originalAgent.id });
    const task = await store.createTask(
      makeTaskId("active-project-agent"),
      makeTicketId("42"),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      project.id,
    );

    await expect(store.updateProject(project.id, {
      agentId: replacementAgent.id,
      name: "After",
    })).resolves.toMatchObject({ agentId: replacementAgent.id, name: "After" });
    expect(await store.getTask(task.taskId)).toMatchObject({ state: "DETECTED" });

    await store.transition(task.taskId, "FAILED");
    await expect(store.updateProject(project.id, { agentId: originalAgent.id })).resolves.toMatchObject({
      agentId: originalAgent.id,
    });
  });

  it("rolls back parent updates when a child configuration conflicts", async () => {
    const agent = await makeAgent(store);
    await makeIntegration(store, "redmine-atomic", "redmine");
    const owner = await store.createProject({ name: "Owner", type: "coding", agentId: agent.id });
    const candidate = await store.createProject({ name: "Before", type: "coding", agentId: agent.id });
    await store.setProjectTicketSource(owner.id, {
      integrationId: "redmine-atomic",
      ticketProjectKey: "SHARED",
    });

    await expect(store.updateProjectConfiguration(candidate.id, {
      project: { name: "Must roll back" },
      ticketSource: { integrationId: "redmine-atomic", ticketProjectKey: "SHARED" },
    })).rejects.toThrow("already claimed");

    expect((await store.getProjectById(candidate.id))?.name).toBe("Before");
    expect(await store.getProjectTicketSource(candidate.id)).toBeNull();
  });

  it("updates a ticket source while tasks are active", async () => {
    const agent = await makeAgent(store);
    await makeIntegration(store, "redmine-before", "redmine");
    await makeIntegration(store, "redmine-after", "redmine");
    const project = await store.createProject({ name: "Before", type: "coding", agentId: agent.id });
    await store.setProjectTicketSource(project.id, {
      integrationId: "redmine-before",
      ticketProjectKey: "BEFORE",
    });
    await store.createTask(
      makeTaskId("active-ticket-source"),
      makeTicketId("43"),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      project.id,
    );

    await expect(store.updateProjectConfiguration(project.id, {
      project: { name: "After" },
      ticketSource: { integrationId: "redmine-after", ticketProjectKey: "AFTER" },
    })).resolves.toMatchObject({ project: { name: "After" }, executionChanged: true });
    expect(await store.getTask(makeTaskId("active-ticket-source"))).toMatchObject({ state: "DETECTED" });
  });

  it("updates an active project's execution configuration without confirmation", async () => {
    const agent = await makeAgent(store);
    await makeIntegration(store, "redmine-confirm-before", "redmine");
    await makeIntegration(store, "redmine-confirm-after", "redmine");
    const project = await store.createProject({ name: "Before", type: "coding", agentId: agent.id });
    await store.setProjectTicketSource(project.id, {
      integrationId: "redmine-confirm-before",
      ticketProjectKey: "BEFORE",
    });
    const task = await store.createTask(
      makeTaskId("active-project-confirmation"),
      makeTicketId("43-confirmation"),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { integrationId: "redmine-confirm-before", ticketProjectKey: "BEFORE" },
      project.id,
    );
    const input = {
      project: { name: "After" },
      ticketSource: { integrationId: "redmine-confirm-after", ticketProjectKey: "AFTER" },
    };

    await expect(store.updateProjectConfiguration(project.id, {
      ...input,
    })).resolves.toMatchObject({ project: { name: "After" }, executionChanged: true });
    expect(await store.getTask(task.taskId)).toMatchObject({ state: "DETECTED" });
  });

  it("allows a name edit with an idempotent full execution payload while tasks are active", async () => {
    const agent = await makeAgent(store);
    await makeIntegration(store, "redmine-idempotent", "redmine");
    const project = await store.createProject({
      name: "Before",
      type: "coding",
      agentId: agent.id,
      postCloneScript: "npm ci",
    });
    await store.setProjectTicketSource(project.id, {
      integrationId: "redmine-idempotent",
      ticketProjectKey: "SAME",
    });
    await store.createTask(
      makeTaskId("active-idempotent-project"),
      makeTicketId("44"),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      project.id,
    );

    const result = await store.updateProjectConfiguration(project.id, {
      project: {
        name: "After",
        agentId: agent.id,
        agentOverrideJson: null,
        postCloneScript: "npm ci",
      },
      ticketSource: { integrationId: "redmine-idempotent", ticketProjectKey: "SAME" },
      pushTargets: [],
    });
    expect(result).toMatchObject({ project: { name: "After" }, executionChanged: false });
  });

  it("reports execution-affecting configuration changes", async () => {
    const agent = await makeAgent(store);
    await makeIntegration(store, "redmine-change-detected", "redmine");
    const project = await store.createProject({ name: "Before", type: "coding", agentId: agent.id });
    await store.setProjectTicketSource(project.id, {
      integrationId: "redmine-change-detected",
      ticketProjectKey: "BEFORE",
    });

    const result = await store.updateProjectConfiguration(project.id, {
      project: { name: "After" },
      ticketSource: { integrationId: "redmine-change-detected", ticketProjectKey: "AFTER" },
    });

    expect(result).toMatchObject({ project: { name: "After" }, executionChanged: true });
  });

  it("createProject throws when agent does not exist", async () => {
    await expect(
      store.createProject({ name: "Bad", type: "coding", agentId: makeAgentId("missing") })
    ).rejects.toThrow(/agent not found/);
  });

  it("deleteProject cascades child rows", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    await makeIntegration(store, "redmine-1", "redmine");
    await makeIntegration(store, "gerrit-1", "gerrit");
    await store.setProjectTicketSource(p.id, { integrationId: "redmine-1", ticketProjectKey: "PLAT" });
    await store.replaceProjectPushTargets(p.id, [
      { integrationId: "gerrit-1", repoKey: "main", cloneUrl: "ssh://x/main", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
    ]);
    await store.deleteProject(p.id);
    expect(await store.getProjectById(p.id)).toBeNull();
    expect(await store.getProjectTicketSource(p.id)).toBeNull();
    expect((await store.listProjectPushTargets(p.id)).length).toBe(0);
  });

  it("deleteProject abandons non-terminal tasks belonging to the project", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    const activeId = makeTaskId(randomUUID());
    const failedId = makeTaskId(randomUUID());
    await store.createTask(activeId, makeTicketId("100"));
    await store.createTask(failedId, makeTicketId("101"));
    await store.setTaskProjectId(activeId, p.id);
    await store.setTaskProjectId(failedId, p.id);
    await store.transition(failedId, "FAILED");

    await store.deleteProject(p.id);

    const active = await store.getTask(activeId);
    const failed = await store.getTask(failedId);
    expect(active?.state).toBe("ABANDONED");
    expect(active?.failureReason).toMatch(/project .* deleted/i);
    expect(failed?.state).toBe("FAILED");
    // project_id is cleared so it doesn't point at a deleted project.
    expect(active?.projectId ?? null).toBeNull();
    expect(failed?.projectId ?? null).toBeNull();
  });

  it("creates a project that adopts orphaned tasks from a previously deleted project with the same ticket source", async () => {
    const a = await makeAgent(store);
    await makeIntegration(store, "redmine-1", "redmine");

    // Project A: created, ticket source set, task created and bound.
    const oldProject = await store.createProject({ name: "Old", type: "coding", agentId: a.id });
    await store.setProjectTicketSource(oldProject.id, {
      integrationId: "redmine-1",
      ticketProjectKey: "PLAT",
    });
    const taskId = makeTaskId(randomUUID());
    await store.createTask(
      taskId,
      makeTicketId("42"),
      "title",
      "desc",
      "redmine",
      undefined,
      undefined,
      { integrationId: "redmine-1", ticketProjectKey: "PLAT" }
    );
    await store.setTaskProjectId(taskId, oldProject.id);

    // Delete project A: task is orphaned (project_id NULL) but ticket source preserved.
    await store.deleteProject(oldProject.id);
    const afterDelete = await store.getTask(taskId);
    expect(afterDelete?.projectId ?? null).toBeNull();
    expect(afterDelete?.state).toBe("ABANDONED");

    // Project B: created with the same ticket source. It should adopt the task.
    const newProject = await store.createProject({ name: "New", type: "coding", agentId: a.id });
    await store.setProjectTicketSource(newProject.id, {
      integrationId: "redmine-1",
      ticketProjectKey: "PLAT",
    });

    const adopted = await store.getTask(taskId);
    expect(adopted?.projectId).toBe(newProject.id);
  });

  it("recovers the project-less active task (not a cross-project one) on duplicate project-less create", async () => {
    const a = await makeAgent(store);
    const otherProject = await store.createProject({ name: "Other", type: "coding", agentId: a.id });
    const ticketId = makeTicketId("dup-noproject");

    // A project-less active task for the ticket — held by idx_tasks_active_ticket_id_noproject.
    const projectlessId = makeTaskId(randomUUID());
    await store.createTask(projectlessId, ticketId);

    // A DIFFERENT project's active task for the SAME ticket. Allowed because the
    // composite (project_id, ticket_id) index treats NULL project_id as distinct.
    const projectBoundId = makeTaskId(randomUUID());
    await store.createTask(projectBoundId, ticketId);
    await store.setTaskProjectId(projectBoundId, otherProject.id);

    // Make the cross-project task strictly newer so the old recovery (newest
    // active task across ALL projects) would wrongly return it.
    const raw = (store as unknown as { raw: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).raw;
    raw.prepare("UPDATE tasks SET created_at = ? WHERE task_id = ?").run(1000, projectlessId);
    raw.prepare("UPDATE tasks SET created_at = ? WHERE task_id = ?").run(2000, projectBoundId);

    // A second project-less create conflicts on the no-project unique index and
    // must recover the project-less task, never the cross-project one.
    const recovered = await store.createTask(makeTaskId(randomUUID()), ticketId);
    expect(recovered.taskId).toBe(projectlessId);
    expect(recovered.projectId ?? null).toBeNull();
  });

  it("deleteProject snapshots the ticket source onto tasks that lack one (backfill)", async () => {
    const a = await makeAgent(store);
    await makeIntegration(store, "redmine-1", "redmine");
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    await store.setProjectTicketSource(p.id, {
      integrationId: "redmine-1",
      ticketProjectKey: "PLAT",
    });

    const taskId = makeTaskId(randomUUID());
    // Task created WITHOUT ticket-source snapshot (simulates legacy data).
    await store.createTask(taskId, makeTicketId("99"));
    await store.setTaskProjectId(taskId, p.id);

    await store.deleteProject(p.id);

    // A new project with the same ticket source should still be able to adopt it.
    const p2 = await store.createProject({ name: "P2", type: "coding", agentId: a.id });
    await store.setProjectTicketSource(p2.id, {
      integrationId: "redmine-1",
      ticketProjectKey: "PLAT",
    });

    const adopted = await store.getTask(taskId);
    expect(adopted?.projectId).toBe(p2.id);
  });

  it("deleteProject does not mutate soft-deleted task bindings", async () => {
    const a = await makeAgent(store);
    await makeIntegration(store, "redmine-soft-delete", "redmine");
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    await store.setProjectTicketSource(p.id, {
      integrationId: "redmine-soft-delete",
      ticketProjectKey: "PLAT",
    });

    const taskId = makeTaskId(randomUUID());
    await store.createTask(taskId, makeTicketId("soft-1"));
    await store.setTaskProjectId(taskId, p.id);
    await store.transition(taskId, "FAILED");
    await store.deleteTask(taskId);

    const raw = (store as unknown as {
      raw: { prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> | undefined } };
    }).raw;
    const beforeDelete = raw.prepare(
      "SELECT project_id, ticket_source_integration_id, ticket_source_project_key, deleted_at FROM tasks WHERE task_id = ?"
    ).get(taskId);
    expect(beforeDelete).toEqual({
      project_id: p.id,
      ticket_source_integration_id: null,
      ticket_source_project_key: null,
      deleted_at: expect.any(Number),
    });

    await store.deleteProject(p.id);

    const afterDelete = raw.prepare(
      "SELECT project_id, ticket_source_integration_id, ticket_source_project_key, deleted_at FROM tasks WHERE task_id = ?"
    ).get(taskId);
    expect(afterDelete).toEqual(beforeDelete);
  });

  it("setProjectEnabled toggles and listProjects filters work", async () => {
    const a = await makeAgent(store);
    const p1 = await store.createProject({ name: "A", type: "coding", agentId: a.id, enabled: true });
    await store.createProject({ name: "B", type: "review", agentId: a.id, enabled: false });
    expect((await store.listProjects({ type: "coding" })).length).toBe(1);
    expect((await store.listProjects({ enabled: false })).length).toBe(1);
    await store.setProjectEnabled(p1.id, false);
    expect((await store.listProjects({ enabled: true })).length).toBe(0);
  });
});

describe("SqliteStateStore — Phase 2: project ticket source", () => {
  let store: SqliteStateStore;

  beforeEach(async () => {
    store = await SqliteStateStore.create(tempDbPath());
  });

  afterEach(() => {
    store.close();
  });

  it("globally unique on (integrationId, ticketProjectKey)", async () => {
    const a = await makeAgent(store);
    const p1 = await store.createProject({ name: "P1", type: "coding", agentId: a.id });
    const p2 = await store.createProject({ name: "P2", type: "coding", agentId: a.id });
    await makeIntegration(store, "redmine-1");
    await store.setProjectTicketSource(p1.id, { integrationId: "redmine-1", ticketProjectKey: "PLAT" });
    await expect(
      store.setProjectTicketSource(p2.id, { integrationId: "redmine-1", ticketProjectKey: "PLAT" })
    ).rejects.toThrow(/already claimed/);
  });

  it("same project may update its own ticket source freely", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    await makeIntegration(store, "redmine-1");
    await store.setProjectTicketSource(p.id, { integrationId: "redmine-1", ticketProjectKey: "PLAT" });
    const updated = await store.setProjectTicketSource(p.id, { integrationId: "redmine-1", ticketProjectKey: "OTHER" });
    expect(updated.ticketProjectKey).toBe("OTHER");
    const fetched = await store.getProjectTicketSource(p.id);
    expect(fetched?.ticketProjectKey).toBe("OTHER");
  });

  it("findProjectByTicketSource returns the right project", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    await makeIntegration(store, "redmine-1");
    await store.setProjectTicketSource(p.id, { integrationId: "redmine-1", ticketProjectKey: "PLAT" });
    const found = await store.findProjectByTicketSource("redmine-1", "PLAT");
    expect(found?.id).toBe(p.id);
    expect(await store.findProjectByTicketSource("redmine-1", "NOPE")).toBeNull();
  });
});

describe("SqliteStateStore — project vendor components", () => {
  let store: SqliteStateStore;

  beforeEach(async () => {
    store = await SqliteStateStore.create(tempDbPath());
  });

  afterEach(() => {
    store.close();
  });

  it("replaces and lists vendor components ordered by source path", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    await store.replaceProjectVendorComponents(p.id, [
      { sourcePath: "daemon/contrib/src/gmp/package.json", localPath: "gmp", cloneUrl: "https://example.com/gmp.git", revision: "6.2.1", origin: "patch_required" },
      { sourcePath: "daemon/contrib/src/fmt/package.json", origin: "patch_required" },
    ]);

    const components = await store.listProjectVendorComponents(p.id);
    expect(components.map((component) => component.sourcePath)).toEqual([
      "daemon/contrib/src/fmt/package.json",
      "daemon/contrib/src/gmp/package.json",
    ]);
    expect(components[0]).toMatchObject({ localPath: null, cloneUrl: null, revision: null });
    expect(components[1]).toMatchObject({ localPath: "gmp", origin: "patch_required" });
  });

  it("keeps two components declared by one manifest apart", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    await store.replaceProjectVendorComponents(p.id, [
      { sourcePath: ".config.yaml", localPath: "sources/meta-phytec", origin: "patch_required" },
      { sourcePath: ".config.yaml", localPath: "sources/meta-freescale", origin: "patch_required" },
    ]);

    const components = await store.listProjectVendorComponents(p.id);
    expect(components.map((component) => component.localPath)).toEqual([
      "sources/meta-freescale",
      "sources/meta-phytec",
    ]);
  });

  it("replaceProjectVendorComponents is atomic — rolls back on duplicate source paths", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    await store.replaceProjectVendorComponents(p.id, [
      { sourcePath: "kas/config.yaml", origin: "internal" },
    ]);

    await expect(store.replaceProjectVendorComponents(p.id, [
      { sourcePath: "dup.yaml", origin: "internal" },
      { sourcePath: "dup.yaml", origin: "patch_required" },
    ])).rejects.toThrow();

    const after = await store.listProjectVendorComponents(p.id);
    expect(after.map((component) => component.sourcePath)).toEqual(["kas/config.yaml"]);
  });

  it("keeps the original createdAt when a component is replaced", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    try {
      await store.replaceProjectVendorComponents(p.id, [
        { sourcePath: "kas/config.yaml", origin: "patch_required" },
      ]);
      const [initial] = await store.listProjectVendorComponents(p.id);
      const firstTracked = initial?.createdAt.getTime();

      vi.setSystemTime(new Date("2026-01-01T00:05:00Z"));
      await store.replaceProjectVendorComponents(p.id, [
        { sourcePath: "kas/config.yaml", origin: "patch_required" },
        { sourcePath: "kas/extra.yaml", origin: "internal" },
      ]);

      const [config, extra] = await store.listProjectVendorComponents(p.id);
      expect(config?.createdAt.getTime()).toBe(firstTracked);
      expect(extra?.createdAt.getTime()).toBeGreaterThan(firstTracked ?? 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes vendor components when the project is deleted", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    await store.replaceProjectVendorComponents(p.id, [{ sourcePath: "kas/config.yaml", origin: "internal" }]);

    await store.deleteProject(p.id);

    expect(await store.listProjectVendorComponents(p.id)).toEqual([]);
  });
});

describe("SqliteStateStore — Phase 2: project push targets", () => {
  let store: SqliteStateStore;

  beforeEach(async () => {
    store = await SqliteStateStore.create(tempDbPath());
  });

  afterEach(() => {
    store.close();
  });

  it("listProjectPushTargets returns rows ordered by commitOrder", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    await makeIntegration(store, "g1", "gerrit");
    await store.replaceProjectPushTargets(p.id, [
      { integrationId: "g1", repoKey: "core", cloneUrl: "ssh://x/core", targetBranch: "main", role: "submodule", commitOrder: 2, localPath: "libs/core" },
      { integrationId: "g1", repoKey: "main", cloneUrl: "ssh://x/main", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
    ]);
    const targets = await store.listProjectPushTargets(p.id);
    expect(targets.map((t) => t.repoKey)).toEqual(["main", "core"]);
  });

  it("detects enabled coding projects with active ticket and push integrations", async () => {
    const a = await makeAgent(store);
    const coding = await store.createProject({ name: "Coding", type: "coding", agentId: a.id, enabled: true });
    const disabled = await store.createProject({ name: "Disabled", type: "coding", agentId: a.id, enabled: false });
    const review = await store.createProject({ name: "Review", type: "review", agentId: a.id, enabled: true });
    await makeIntegration(store, "ticket-active", "redmine");
    await makeIntegration(store, "push-active", "gerrit");
    await makeIntegration(store, "push-inactive", "gerrit");
    await store.setProjectTicketSource(coding.id, {
      integrationId: "ticket-active",
      ticketProjectKey: "PROJECT",
    });
    await store.replaceProjectPushTargets(coding.id, [
      { integrationId: "push-inactive", repoKey: "inactive", cloneUrl: "ssh://x/inactive", targetBranch: "main", role: "submodule", commitOrder: 1, localPath: "libs/inactive" },
      { integrationId: "push-active", repoKey: "active", cloneUrl: "ssh://x/active", targetBranch: "main", role: "primary", commitOrder: 2, localPath: "." },
    ]);
    await store.setProjectTicketSource(disabled.id, {
      integrationId: "ticket-active",
      ticketProjectKey: "DISABLED",
    });
    await store.replaceProjectPushTargets(disabled.id, [
      { integrationId: "push-active", repoKey: "disabled", cloneUrl: "ssh://x/disabled", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
    ]);
    await store.setProjectReviewConfig(review.id, "ticket-active", ["review"]);

    await expect(store.hasEnabledCodingProjectWithActiveIntegrations(["ticket-active", "push-active"])).resolves.toBe(true);
    await expect(store.hasEnabledCodingProjectWithActiveIntegrations(["ticket-active", "unrelated"])).resolves.toBe(false);
    await expect(store.hasEnabledCodingProjectWithActiveIntegrations(["push-active"])).resolves.toBe(false);
    await expect(store.hasEnabledCodingProjectWithActiveIntegrations([])).resolves.toBe(false);
  });

  it("derives event-stream demand from review projects and active changes", async () => {
    const codingAgent = await makeAgent(store);
    const reviewAgent = await makeAgent(store, { name: "Review Agent", type: "review" });
    const coding = await store.createProject({ name: "Coding", type: "coding", agentId: codingAgent.id, enabled: true });
    const review = await store.createProject({ name: "Review", type: "review", agentId: reviewAgent.id, enabled: true });
    const disabledReview = await store.createProject({ name: "Disabled Review", type: "review", agentId: reviewAgent.id, enabled: false });
    await makeIntegration(store, "gerrit-coding", "gerrit");
    await makeIntegration(store, "gerrit-review", "gerrit");
    await makeIntegration(store, "gerrit-disabled-review", "gerrit");
    await store.replaceProjectPushTargets(coding.id, [
      { integrationId: "gerrit-coding", repoKey: "main", cloneUrl: "ssh://x/main", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
    ]);
    await store.setProjectReviewConfig(review.id, "gerrit-review", ["repo/review"]);
    await store.setProjectReviewConfig(disabledReview.id, "gerrit-disabled-review", ["repo/disabled"]);

    await expect(store.getEventStreamDemand()).resolves.toEqual({
      requiredIntegrationIds: ["gerrit-review"],
      reviewIntegrationIds: ["gerrit-review"],
    });

    const codingTaskId = makeTaskId("coding-stream-task");
    await store.createTask(codingTaskId, makeTicketId("coding-stream-ticket"), undefined, undefined, undefined, undefined, undefined, undefined, coding.id);
    await expect(store.getEventStreamDemand()).resolves.toEqual({
      requiredIntegrationIds: ["gerrit-review"],
      reviewIntegrationIds: ["gerrit-review"],
    });

    await store.updateExternalChangeId(codingTaskId, makeExternalChangeId("Ilegacy"), 1);
    await expect(store.getEventStreamDemand()).resolves.toEqual({
      requiredIntegrationIds: ["gerrit-coding", "gerrit-review"],
      reviewIntegrationIds: ["gerrit-review"],
    });

    await store.saveChangePerRepository(
      codingTaskId,
      "main",
      "",
      null,
      "NO_CHANGE",
      "gerrit-coding",
      "gerrit",
    );
    await expect(store.getEventStreamDemand()).resolves.toEqual({
      requiredIntegrationIds: ["gerrit-review"],
      reviewIntegrationIds: ["gerrit-review"],
    });

    await store.saveChangePerRepository(
      codingTaskId,
      "main",
      "Iorphaned",
      null,
      "ORPHANED",
      "gerrit-coding",
      "gerrit",
    );
    await expect(store.getEventStreamDemand()).resolves.toEqual({
      requiredIntegrationIds: ["gerrit-review"],
      reviewIntegrationIds: ["gerrit-review"],
    });

    await store.saveChangePerRepository(
      codingTaskId,
      "main",
      "Icoding",
      null,
      "OPEN",
      "gerrit-coding",
      "gerrit",
    );
    const reviewTaskId = makeTaskId("review-stream-task");
    await store.createReviewTask({
      taskId: reviewTaskId,
      ticketId: makeTicketId("review-stream-ticket"),
      subject: "Review subject",
      changeId: makeExternalChangeId("Ireview"),
      patchset: 1,
      projectId: disabledReview.id,
    });

    await expect(store.getEventStreamDemand()).resolves.toEqual({
      requiredIntegrationIds: ["gerrit-coding", "gerrit-disabled-review", "gerrit-review"],
      reviewIntegrationIds: ["gerrit-review"],
    });

    await store.abandonTask(codingTaskId);
    await store.abandonTask(reviewTaskId);

    await expect(store.getEventStreamDemand()).resolves.toEqual({
      requiredIntegrationIds: ["gerrit-review"],
      reviewIntegrationIds: ["gerrit-review"],
    });
  });

  it("round-trips reviewer emails", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    await makeIntegration(store, "g1", "gerrit");
    await store.replaceProjectPushTargets(p.id, [{
      integrationId: "g1",
      repoKey: "main",
      cloneUrl: "ssh://x/main",
      targetBranch: "main",
      role: "primary",
      commitOrder: 1,
      localPath: ".",
      reviewerEmails: ["alice@example.com", "bob@example.com"],
    }]);

    const targets = await store.listProjectPushTargets(p.id);
    expect(targets[0]?.reviewerEmails).toEqual(["alice@example.com", "bob@example.com"]);
  });

  it("replaceProjectPushTargets is atomic — rolls back on commit_order conflict", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    await makeIntegration(store, "g1", "gerrit");
    await store.replaceProjectPushTargets(p.id, [
      { integrationId: "g1", repoKey: "main", cloneUrl: "ssh://x/main", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
    ]);
    await expect(
      store.replaceProjectPushTargets(p.id, [
        { integrationId: "g1", repoKey: "a", cloneUrl: "u", targetBranch: "main", role: "primary", commitOrder: 1, localPath: "." },
        { integrationId: "g1", repoKey: "b", cloneUrl: "u", targetBranch: "main", role: "submodule", commitOrder: 1, localPath: "libs/b" },
      ])
    ).rejects.toThrow();
    // Original row preserved due to rollback.
    const after = await store.listProjectPushTargets(p.id);
    expect(after.map((t) => t.repoKey)).toEqual(["main"]);
  });

  it("removeProjectPushTarget removes a single row", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    await makeIntegration(store, "g1", "gerrit");
    const t = await store.addProjectPushTarget(p.id, {
      integrationId: "g1", repoKey: "main", cloneUrl: "u", targetBranch: "main", role: "primary", commitOrder: 1, localPath: ".",
    });
    await store.removeProjectPushTarget(t.id);
    expect((await store.listProjectPushTargets(p.id)).length).toBe(0);
  });
});

describe("SqliteStateStore — Phase 2: project review config", () => {
  let store: SqliteStateStore;
  let dbPath: string;

  beforeEach(async () => {
    dbPath = tempDbPath();
    store = await SqliteStateStore.create(dbPath);
  });

  afterEach(() => {
    store.close();
  });

  it("setProjectReviewConfig + getProjectReviewConfig round-trips integration, repos, and assignment mode", async () => {
    const a = await makeAgent(store, { type: "review" });
    const p = await store.createProject({ name: "R", type: "review", agentId: a.id, enabled: true });
    await makeIntegration(store, "g1", "gerrit");
    await store.setProjectReviewConfig(p.id, "g1", ["repo/a", "repo/b"]);
    const rc = await store.getProjectReviewConfig(p.id);
    expect(rc).not.toBeNull();
    expect(rc!.integrationId).toBe("g1");
    expect(rc!.repos).toEqual(expect.arrayContaining(["repo/a", "repo/b"]));
    expect(rc!.assignmentMode).toBe("manual");

    await store.setProjectReviewConfig(p.id, "g1", ["repo/a"], "automatic");
    const automatic = await store.getProjectReviewConfig(p.id);
    expect(automatic?.assignmentMode).toBe("automatic");
  });

  it("persists an optional normalized review branch list, where an empty list selects every branch", async () => {
    const a = await makeAgent(store, { type: "review" });
    const p = await store.createProject({ name: "R", type: "review", agentId: a.id, enabled: true });
    await makeIntegration(store, "g1", "gerrit");

    await store.setProjectReviewConfig(p.id, "g1", ["repo/a"]);
    expect((await store.getProjectReviewConfig(p.id))?.branches).toEqual([]);

    await store.setProjectReviewConfig(p.id, "g1", ["repo/a"], "manual", [" python ", "refs/heads/main", "python"]);
    expect((await store.getProjectReviewConfig(p.id))?.branches).toEqual(["python", "main"]);

    // Branch selection only gates future triggers, so it does not count as an execution change.
    await expect(store.updateProjectConfiguration(p.id, {
      project: {},
      reviewConfig: { integrationId: "g1", repoKeys: ["repo/a"], assignmentMode: "manual", branches: ["release"] },
    })).resolves.toMatchObject({ executionChanged: false });
    expect((await store.getProjectReviewConfig(p.id))?.branches).toEqual(["release"]);

    await store.updateProjectConfiguration(p.id, {
      project: {},
      reviewConfig: { integrationId: "g1", repoKeys: ["repo/a"], assignmentMode: "manual" },
    });
    expect((await store.getProjectReviewConfig(p.id))?.branches).toEqual([]);
    expect((await store.findProjectsByReviewTarget("g1", "repo/a")).map((project) => project.id)).toEqual([p.id]);
  });

  it("persists the normalized system context without counting it as an execution change", async () => {
    const a = await makeAgent(store, { type: "review" });
    const p = await store.createProject({ name: "R", type: "review", agentId: a.id, enabled: true });
    await makeIntegration(store, "g1", "gerrit");

    await store.setProjectReviewConfig(p.id, "g1", ["repo/a"]);
    expect((await store.getProjectReviewConfig(p.id))?.systemContext).toBeUndefined();

    await store.setProjectReviewConfig(p.id, "g1", ["repo/a"], "manual", [], { enabled: true, include: [" x/b ", "x/b", "../c"], exclude: [] });
    expect((await store.getProjectReviewConfig(p.id))?.systemContext).toEqual({ enabled: true, include: ["x/b"], exclude: [] });

    await expect(store.updateProjectConfiguration(p.id, {
      project: {},
      reviewConfig: { integrationId: "g1", repoKeys: ["repo/a"], assignmentMode: "manual", systemContext: { enabled: false, include: [], exclude: ["repo/d"] } },
    })).resolves.toMatchObject({ executionChanged: false });
    expect((await store.getProjectReviewConfig(p.id))?.systemContext).toEqual({ enabled: false, include: [], exclude: ["repo/d"] });

    await store.updateProjectConfiguration(p.id, {
      project: {},
      reviewConfig: { integrationId: "g1", repoKeys: ["repo/a"], assignmentMode: "manual" },
    });
    expect((await store.getProjectReviewConfig(p.id))?.systemContext).toBeUndefined();
  });

  it("persists automatic review polling activation across configuration saves and restarts", async () => {
    const agent = await makeAgent(store, { type: "review" });
    const project = await store.createProject({ name: "R", type: "review", agentId: agent.id });
    await makeIntegration(store, "g1", "gerrit");
    await store.setProjectReviewConfig(project.id, "g1", ["repo/a"], "automatic");

    const since = await store.initializeAutomaticReviewPollingSince(project.id);
    expect(since.getTime()).toBeGreaterThan(0);
    await store.updateProjectConfiguration(project.id, {
      project: { name: "Renamed" },
      reviewConfig: { integrationId: "g1", repoKeys: ["repo/a"], assignmentMode: "automatic" },
    });
    expect(await store.initializeAutomaticReviewPollingSince(project.id)).toEqual(since);

    store.close();
    store = await SqliteStateStore.create(dbPath);
    expect(await store.initializeAutomaticReviewPollingSince(project.id)).toEqual(since);

    await store.setProjectReviewConfig(project.id, "g1", ["repo/a"], "manual");
    await store.setProjectReviewConfig(project.id, "g1", ["repo/a"], "automatic");
    expect(await store.initializeAutomaticReviewPollingSince(project.id)).toBeInstanceOf(Date);
  });

  it("initializes old automatic projects at first poll without backfilling old PRs", async () => {
    const agent = await makeAgent(store, { type: "review" });
    const project = await store.createProject({ name: "Legacy", type: "review", agentId: agent.id });
    await makeIntegration(store, "g1", "gerrit");
    await store.setProjectReviewConfig(project.id, "g1", ["repo/a"], "automatic");

    const db = new Database(dbPath);
    db.prepare(
      "UPDATE project_integration_bindings " +
      "SET config_json = json_remove(config_json, '$.automaticPollingSince') " +
      "WHERE project_id = ? AND capability = 'code_review'"
    ).run(project.id);
    db.close();

    const before = Math.floor(Date.now() / 1000);
    const since = await store.initializeAutomaticReviewPollingSince(project.id);
    expect(since.getTime() / 1000).toBeGreaterThanOrEqual(before);
    expect(await store.initializeAutomaticReviewPollingSince(project.id)).toEqual(since);
  });

  it("advances the automatic review discovery watermark only from the observed value", async () => {
    const agent = await makeAgent(store, { type: "review" });
    const project = await store.createProject({ name: "Cursor", type: "review", agentId: agent.id });
    await makeIntegration(store, "g1", "gerrit");
    await store.setProjectReviewConfig(project.id, "g1", ["repo/a"], "automatic");
    const since = await store.initializeAutomaticReviewPollingSince(project.id);
    const next = new Date(since.getTime() + 60_000);

    expect(await store.advanceAutomaticReviewPollingSince(project.id, since, next)).toBe(true);
    expect(await store.initializeAutomaticReviewPollingSince(project.id)).toEqual(next);

    expect(await store.advanceAutomaticReviewPollingSince(project.id, since, new Date(next.getTime() + 60_000)))
      .toBe(false);
    expect(await store.advanceAutomaticReviewPollingSince(project.id, next, since)).toBe(false);
    expect(await store.initializeAutomaticReviewPollingSince(project.id)).toEqual(next);

    await store.updateProjectConfiguration(project.id, {
      project: { name: "Renamed" },
      reviewConfig: { integrationId: "g1", repoKeys: ["repo/a"], assignmentMode: "automatic" },
    });
    expect(await store.initializeAutomaticReviewPollingSince(project.id)).toEqual(next);
  });

  it("saves review configuration over a malformed legacy binding", async () => {
    const agent = await makeAgent(store, { type: "review" });
    const project = await store.createProject({ name: "Broken", type: "review", agentId: agent.id });
    await makeIntegration(store, "g1", "gerrit");
    await store.setProjectReviewConfig(project.id, "g1", ["repo/a"], "automatic");

    const db = new Database(dbPath);
    db.prepare(
      "UPDATE project_integration_bindings SET config_json = '{not json' " +
      "WHERE project_id = ? AND capability = 'code_review'"
    ).run(project.id);
    db.close();

    await store.setProjectReviewConfig(project.id, "g1", ["repo/a"], "automatic");
    expect(await store.initializeAutomaticReviewPollingSince(project.id)).toBeInstanceOf(Date);
    await store.updateProjectConfiguration(project.id, {
      project: { name: "Fixed" },
      reviewConfig: { integrationId: "g1", repoKeys: ["repo/a"], assignmentMode: "automatic" },
    });
    expect((await store.getProjectReviewConfig(project.id))?.assignmentMode).toBe("automatic");
  });

  it("changes review assignment mode while a project task is active", async () => {
    const a = await makeAgent(store, { type: "review" });
    const p = await store.createProject({ name: "R", type: "review", agentId: a.id, enabled: true });
    await makeIntegration(store, "g1", "gerrit");
    await store.setProjectReviewConfig(p.id, "g1", ["repo/a"], "manual");
    await store.createTask(
      makeTaskId("active-review-mode"),
      makeTicketId("review-1"),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      p.id,
    );

    await expect(store.updateProjectConfiguration(p.id, {
      project: {},
      reviewConfig: { integrationId: "g1", repoKeys: ["repo/a"], assignmentMode: "automatic" },
    })).resolves.toMatchObject({ executionChanged: true });
    expect((await store.getProjectReviewConfig(p.id))?.assignmentMode).toBe("automatic");
  });

  it("multiple projects can share the same (integrationId, repoKey)", async () => {
    const a = await makeAgent(store, { type: "review" });
    const p1 = await store.createProject({ name: "R1", type: "review", agentId: a.id, enabled: true });
    const p2 = await store.createProject({ name: "R2", type: "review", agentId: a.id, enabled: true });
    await makeIntegration(store, "g1", "gerrit");
    await store.setProjectReviewConfig(p1.id, "g1", ["my/repo"]);
    await store.setProjectReviewConfig(p2.id, "g1", ["my/repo"]);
    const found = await store.findProjectsByReviewTarget("g1", "my/repo");
    expect(found.map((p) => p.id)).toEqual(expect.arrayContaining([p1.id, p2.id]));
  });

  it("findProjectsByReviewTarget returns only projects covering this repoKey", async () => {
    const a = await makeAgent(store, { type: "review" });
    const p = await store.createProject({ name: "R", type: "review", agentId: a.id, enabled: true });
    await makeIntegration(store, "g1", "gerrit");
    await store.setProjectReviewConfig(p.id, "g1", ["my/repo"]);
    const found = await store.findProjectsByReviewTarget("g1", "my/repo");
    expect(found.length).toBe(1);
    expect(found[0]!.id).toBe(p.id);
    const notFound = await store.findProjectsByReviewTarget("g1", "other/repo");
    expect(notFound.length).toBe(0);
  });

  it("findProjectsByReviewTarget excludes disabled projects", async () => {
    const a = await makeAgent(store, { type: "review" });
    const p = await store.createProject({ name: "R", type: "review", agentId: a.id, enabled: false });
    await makeIntegration(store, "g1", "gerrit");
    await store.setProjectReviewConfig(p.id, "g1", ["my/repo"]);
    const found = await store.findProjectsByReviewTarget("g1", "my/repo");
    expect(found.length).toBe(0);
  });
});

describe("SqliteStateStore — Phase 2: integration discovery + concurrency", () => {
  let store: SqliteStateStore;

  beforeEach(async () => {
    store = await SqliteStateStore.create(tempDbPath());
  });

  afterEach(() => {
    store.close();
  });

  it("setIntegrationDiscoveredResources round-trips JSON and timestamp", async () => {
    await makeIntegration(store, "redmine-1");
    const before = await store.getIntegrationDiscoveredResources("redmine-1");
    expect(before).toEqual({ json: null, at: null });

    const payload = JSON.stringify({ ticketProjects: [{ id: 1, name: "Plat" }] });
    await store.setIntegrationDiscoveredResources("redmine-1", payload);
    const after = await store.getIntegrationDiscoveredResources("redmine-1");
    expect(after.json).toBe(payload);
    expect(after.at).toBeInstanceOf(Date);
  });

  it("clearIntegrationDiscoveredResources resets snapshot to null", async () => {
    await makeIntegration(store, "redmine-1");
    await store.setIntegrationDiscoveredResources("redmine-1", JSON.stringify({ ticketProjects: [] }));
    expect((await store.getIntegrationDiscoveredResources("redmine-1")).json).not.toBeNull();

    await store.clearIntegrationDiscoveredResources("redmine-1");

    expect(await store.getIntegrationDiscoveredResources("redmine-1")).toEqual({ json: null, at: null });
  });

  it("getGlobalConcurrencyLimit defaults to null", async () => {
    expect(await store.getGlobalConcurrencyLimit()).toBeNull();
  });

  it("setGlobalConcurrencyLimit upserts the singleton", async () => {
    await store.setGlobalConcurrencyLimit(8);
    expect(await store.getGlobalConcurrencyLimit()).toBe(8);
    await store.setGlobalConcurrencyLimit(null);
    expect(await store.getGlobalConcurrencyLimit()).toBeNull();
    await store.setGlobalConcurrencyLimit(3);
    expect(await store.getGlobalConcurrencyLimit()).toBe(3);
  });
});

describe("resolveAgentConfig — partial-merge semantics", () => {
  function buildAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
    return {
      id: makeAgentId("a1"),
      name: "A",
      type: "coding",
      modelConfigJson: JSON.stringify({ model: "gpt-4.1", apiKey: "agent-tok", customFlag: true }),
      integrationId: null,
      systemPromptId: "system",
      instructionsPromptId: "instructions",
      feedbackInstructionsPromptId: null,
      maxConcurrent: 1,
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    };
  }

  function buildProject(agentOverrideJson: string | null): ProjectRecord {
    return {
      id: makeProjectId("p1"),
      name: "P",
      type: "coding",
      agentId: makeAgentId("a1"),
      agentOverrideJson,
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

  it("empty override yields agent values", () => {
    const r = resolveAgentConfig(buildAgent(), buildProject(null));
    expect(r.model).toBe("gpt-4.1");
    expect(r.apiKey).toBe("agent-tok");
    expect(r.systemPromptId).toBe("system");
    expect(r.instructionsPromptId).toBe("instructions");
    expect(r.extra["customFlag"]).toBe(true);
  });

  it("rejects an agent without required prompts instead of using generic defaults", () => {
    expect(() => resolveAgentConfig(
      buildAgent({ systemPromptId: null }),
      buildProject(null)
    )).toThrow(/system prompt/i);
    expect(() => resolveAgentConfig(
      buildAgent({ instructionsPromptId: null }),
      buildProject(null)
    )).toThrow(/instructions prompt/i);
  });

  it("override of model only changes model; prompts inherit", () => {
    const r = resolveAgentConfig(buildAgent(), buildProject(JSON.stringify({ model: "claude-3" })));
    expect(r.model).toBe("claude-3");
    expect(r.apiKey).toBe("agent-tok");
    expect(r.systemPromptId).toBe("system");
  });

  it("explicit null in override is treated as 'inherit' (no clear)", () => {
    const r = resolveAgentConfig(
      buildAgent(),
      buildProject(JSON.stringify({ apiKey: null, systemPromptId: null }))
    );
    expect(r.apiKey).toBe("agent-tok");
    expect(r.systemPromptId).toBe("system");
  });

  it("override may set systemPromptId / instructionsPromptId", () => {
    const r = resolveAgentConfig(
      buildAgent(),
      buildProject(JSON.stringify({ systemPromptId: "custom-sys", instructionsPromptId: "custom-ins" }))
    );
    expect(r.systemPromptId).toBe("custom-sys");
    expect(r.instructionsPromptId).toBe("custom-ins");
  });

  it("trims prompt ids and rejects whitespace-only overrides", () => {
    const resolved = resolveAgentConfig(
      buildAgent(),
      buildProject(JSON.stringify({
        systemPromptId: "  custom-sys  ",
        instructionsPromptId: "  custom-ins  ",
      })),
    );
    expect(resolved.systemPromptId).toBe("custom-sys");
    expect(resolved.instructionsPromptId).toBe("custom-ins");

    expect(() => resolveAgentConfig(
      buildAgent(),
      buildProject(JSON.stringify({ systemPromptId: "   " })),
    )).toThrow(/system prompt/i);
  });

  it("preserves apiKey overrides from project config", () => {
    const r = resolveAgentConfig(
      buildAgent({
        modelConfigJson: JSON.stringify({
          model: "gpt-4.1",
          apiKey: "agent-key",
          customFlag: true,
        }),
      }),
      buildProject(JSON.stringify({ apiKey: "project-key" }))
    );
    expect(r.apiKey).toBe("project-key");
    expect(r.extra["customFlag"]).toBe(true);
  });

  it("malformed override JSON falls back to agent values", () => {
    const r = resolveAgentConfig(buildAgent(), buildProject("not json"));
    expect(r.model).toBe("gpt-4.1");
    expect(r.apiKey).toBe("agent-tok");
  });

  it("passes reasoningEffort through to extra (validation is a Copilot concern)", () => {
    const r = resolveAgentConfig(
      buildAgent({ modelConfigJson: JSON.stringify({ model: "o3", reasoningEffort: "high" }) }),
      buildProject(null),
    );
    expect(r.extra["reasoningEffort"]).toBe("high");
  });

  it("passes unrecognised reasoningEffort values through to extra unchanged", () => {
    const r = resolveAgentConfig(
      buildAgent({ modelConfigJson: JSON.stringify({ model: "o3", reasoningEffort: "ultra" }) }),
      buildProject(null),
    );
    expect(r.extra["reasoningEffort"]).toBe("ultra");
  });

  it("project override can set reasoningEffort in extra", () => {
    const r = resolveAgentConfig(
      buildAgent({ modelConfigJson: JSON.stringify({ model: "o3", reasoningEffort: "low" }) }),
      buildProject(JSON.stringify({ reasoningEffort: "xhigh" })),
    );
    expect(r.extra["reasoningEffort"]).toBe("xhigh");
  });
});

describe("getProjectForTask helper", () => {
  let store: SqliteStateStore;

  beforeEach(async () => {
    store = await SqliteStateStore.create(tempDbPath());
  });

  afterEach(() => {
    store.close();
  });

  it("returns null when task has no projectId", async () => {
    const task = { taskId: "t" as never, projectId: null } as never;
    expect(await store.getProjectForTask(task)).toBeNull();
  });

  it("returns the linked project when projectId is set", async () => {
    const a = await makeAgent(store);
    const p = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    const task = { taskId: "t" as never, projectId: p.id } as never;
    const fetched = await store.getProjectForTask(task);
    expect(fetched?.id).toBe(p.id);
  });
});

describe("SqliteStateStore — retryTask re-attaches orphaned tasks", () => {
  let store: SqliteStateStore;

  beforeEach(async () => {
    store = await SqliteStateStore.create(tempDbPath());
  });

  afterEach(() => {
    store.close();
  });

  it("re-attaches an orphaned task to the project that now owns its ticket source", async () => {
    const a = await makeAgent(store);
    await makeIntegration(store, "redmine-1", "redmine");

    const newProject = await store.createProject({ name: "New", type: "coding", agentId: a.id });
    await store.setProjectTicketSource(newProject.id, {
      integrationId: "redmine-1",
      ticketProjectKey: "PLAT",
    });

    const taskId = makeTaskId(randomUUID());
    await store.createTask(
      taskId,
      makeTicketId("42"),
      "title",
      "desc",
      "redmine",
      undefined,
      undefined,
      { integrationId: "redmine-1", ticketProjectKey: "PLAT" }
    );
    await store.transition(taskId, "CONTEXT_BUILDING");
    await store.transition(taskId, "AGENT_RUNNING");
    await store.transition(taskId, "FAILED");

    const beforeRetry = await store.getTask(taskId);
    expect(beforeRetry?.projectId ?? null).toBeNull();

    const retried = await store.retryTask(taskId);

    expect(retried.projectId).toBe(newProject.id);
    expect(retried.state).toBe("DETECTED");
  });

  it("leaves projectId null when no current project matches the task's ticket source", async () => {
    await makeIntegration(store, "redmine-1", "redmine");

    const taskId = makeTaskId(randomUUID());
    await store.createTask(
      taskId,
      makeTicketId("43"),
      "title",
      "desc",
      "redmine",
      undefined,
      undefined,
      { integrationId: "redmine-1", ticketProjectKey: "PLAT" }
    );
    await store.transition(taskId, "CONTEXT_BUILDING");
    await store.transition(taskId, "AGENT_RUNNING");
    await store.transition(taskId, "FAILED");

    const retried = await store.retryTask(taskId);

    expect(retried.projectId).toBeNull();
    expect(retried.state).toBe("DETECTED");
  });

  it("does not change projectId when the task is already attached to a project", async () => {
    const a = await makeAgent(store);
    await makeIntegration(store, "redmine-1", "redmine");

    const project = await store.createProject({ name: "P", type: "coding", agentId: a.id });
    await store.setProjectTicketSource(project.id, {
      integrationId: "redmine-1",
      ticketProjectKey: "PLAT",
    });

    const taskId = makeTaskId(randomUUID());
    await store.createTask(
      taskId,
      makeTicketId("44"),
      "title",
      "desc",
      "redmine",
      undefined,
      undefined,
      { integrationId: "redmine-1", ticketProjectKey: "PLAT" }
    );
    await store.setTaskProjectId(taskId, project.id);
    await store.transition(taskId, "CONTEXT_BUILDING");
    await store.transition(taskId, "AGENT_RUNNING");
    await store.transition(taskId, "FAILED");

    const retried = await store.retryTask(taskId);

    expect(retried.projectId).toBe(project.id);
    expect(retried.state).toBe("DETECTED");
  });

  it("leaves projectId null when the task has no ticket source snapshot", async () => {
    const taskId = makeTaskId(randomUUID());
    await store.createTask(taskId, makeTicketId("45"), "title", "desc", "redmine");
    await store.transition(taskId, "CONTEXT_BUILDING");
    await store.transition(taskId, "AGENT_RUNNING");
    await store.transition(taskId, "FAILED");

    const retried = await store.retryTask(taskId);

    expect(retried.projectId).toBeNull();
    expect(retried.state).toBe("DETECTED");
  });

  it("re-attaches a task whose projectId points to a deleted (ghost) project", async () => {
    const a = await makeAgent(store);
    await makeIntegration(store, "redmine-1", "redmine");

    const project = await store.createProject({ name: "Live", type: "coding", agentId: a.id });
    await store.setProjectTicketSource(project.id, {
      integrationId: "redmine-1",
      ticketProjectKey: "PLAT",
    });

    const taskId = makeTaskId(randomUUID());
    await store.createTask(
      taskId,
      makeTicketId("46"),
      "title",
      "desc",
      "redmine",
      undefined,
      undefined,
      { integrationId: "redmine-1", ticketProjectKey: "PLAT" }
    );
    await store.transition(taskId, "CONTEXT_BUILDING");
    await store.transition(taskId, "AGENT_RUNNING");
    await store.transition(taskId, "FAILED");

    const ghostProjectId = makeProjectId(randomUUID());
    (store as unknown as { raw: { prepare(q: string): { run(...args: unknown[]): unknown } } }).raw
      .prepare("UPDATE tasks SET project_id = ? WHERE task_id = ?")
      .run(ghostProjectId, taskId);

    const retried = await store.retryTask(taskId);

    expect(retried.projectId).toBe(project.id);
    expect(retried.state).toBe("DETECTED");
  });

  it("falls back to ticketSourceLabel when snapshot is missing and a unique integration match exists", async () => {
    const a = await makeAgent(store);
    await makeIntegration(store, "redmine-1", "redmine");

    const project = await store.createProject({ name: "Live", type: "coding", agentId: a.id });
    await store.setProjectTicketSource(project.id, {
      integrationId: "redmine-1",
      ticketProjectKey: "PLAT",
    });

    const taskId = makeTaskId(randomUUID());
    await store.createTask(taskId, makeTicketId("47"), "title", "desc", "redmine:redmine-1");
    await store.transition(taskId, "CONTEXT_BUILDING");
    await store.transition(taskId, "AGENT_RUNNING");
    await store.transition(taskId, "FAILED");

    const retried = await store.retryTask(taskId);

    expect(retried.projectId).toBe(project.id);
    expect(retried.state).toBe("DETECTED");
  });

  it("backfills the ticket source snapshot when adopting via label fallback", async () => {
    const a = await makeAgent(store);
    await makeIntegration(store, "redmine-1", "redmine");

    const project = await store.createProject({ name: "Live", type: "coding", agentId: a.id });
    await store.setProjectTicketSource(project.id, {
      integrationId: "redmine-1",
      ticketProjectKey: "PLAT",
    });

    const taskId = makeTaskId(randomUUID());
    await store.createTask(taskId, makeTicketId("48"), "title", "desc", "redmine:redmine-1");
    await store.transition(taskId, "CONTEXT_BUILDING");
    await store.transition(taskId, "AGENT_RUNNING");
    await store.transition(taskId, "FAILED");

    await store.retryTask(taskId);

    const row = (store as unknown as { raw: { prepare(q: string): { get(...args: unknown[]): unknown } } }).raw
      .prepare("SELECT ticket_source_integration_id AS i, ticket_source_project_key AS k FROM tasks WHERE task_id = ?")
      .get(taskId) as { i: string | null; k: string | null };
    expect(row.i).toBe("redmine-1");
    expect(row.k).toBe("PLAT");
  });

  it("does not adopt when ticketSourceLabel resolves to an integration with multiple ticket sources", async () => {
    const a = await makeAgent(store);
    await makeIntegration(store, "redmine-1", "redmine");

    const projectA = await store.createProject({ name: "A", type: "coding", agentId: a.id });
    await store.setProjectTicketSource(projectA.id, {
      integrationId: "redmine-1",
      ticketProjectKey: "PLAT",
    });
    const projectB = await store.createProject({ name: "B", type: "coding", agentId: a.id });
    await store.setProjectTicketSource(projectB.id, {
      integrationId: "redmine-1",
      ticketProjectKey: "OTHER",
    });

    const taskId = makeTaskId(randomUUID());
    await store.createTask(taskId, makeTicketId("49"), "title", "desc", "redmine:redmine-1");
    await store.transition(taskId, "CONTEXT_BUILDING");
    await store.transition(taskId, "AGENT_RUNNING");
    await store.transition(taskId, "FAILED");

    const retried = await store.retryTask(taskId);

    expect(retried.projectId).toBeNull();
    expect(retried.state).toBe("DETECTED");
  });
});

describe("SqliteStateStore — log entity names", () => {
  let store: SqliteStateStore;

  beforeEach(async () => {
    store = await SqliteStateStore.create(tempDbPath());
  });

  afterEach(() => {
    store.close();
  });

  it("resolves readable log context synchronously by ID", async () => {
    await store.upsertIntegration({ id: "int-1", provider: "redmine", name: "Main Redmine", configJson: "{}", enabled: true });
    const agent = await makeAgent(store, { name: "Coder" });
    const project = await store.createProject({ name: "PLATFORM", type: "coding", agentId: agent.id });
    const taskId = makeTaskId(randomUUID());
    await store.createTask(taskId, makeTicketId("4242"), "x".repeat(200), "", undefined, undefined, undefined, undefined, project.id);

    expect(store.resolveLogContext("integration", "int-1")).toEqual({ integrationName: "Main Redmine" });
    expect(store.resolveLogContext("agent", agent.id)).toEqual({ agentName: "Coder" });
    expect(store.resolveLogContext("project", project.id)).toEqual({ projectName: "PLATFORM" });
    expect(store.resolveLogContext("task", taskId)).toEqual({
      ticketId: "4242", ticketTitle: "x".repeat(80), projectId: project.id, projectName: "PLATFORM",
    });
    expect(store.resolveLogContext("project", "missing")).toBeUndefined();
  });
});
