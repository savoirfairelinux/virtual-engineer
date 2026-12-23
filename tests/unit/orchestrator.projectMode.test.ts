import { describe, it, expect, vi, beforeEach } from "vitest";

const orchestratorLog = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("../../src/logger.js", () => ({
  getLogger: vi.fn(() => orchestratorLog),
}));

vi.mock("child_process", () => ({
  execFileSync: vi.fn(),
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

import { Orchestrator } from "../../src/orchestrator/orchestrator.js";
import type { ProjectModeDeps } from "../../src/orchestrator/orchestrator.js";
import {
  makeTaskId,
  makeTicketId,
  makeProjectId,
  makeAgentId,
  makeExternalChangeId,
  type AgentAdapter,
  type AgentCycle,
  type AgentResult,
  type StateStore,
  type WorkspaceRunner,
  type TicketConnector,
  type AgentRecord,
  type Integration,
  type IntegrationStore,
  type ProjectRecord,
  type ProjectPushTargetRecord,
  type ResolvedAgentConfig,
  type StateTransition,
  type Task,
  type TaskState,
} from "../../src/interfaces.js";
import type { VcsConnector } from "../../src/vcs/vcsConnector.js";
import { createConcurrencyTracker, type ConcurrencyTracker } from "../../src/orchestrator/concurrencyTracker.js";
import { PluginManager } from "../../src/plugins/pluginManager.js";
import { registerBuiltinPlugins } from "../../src/plugins/init.js";
import { decryptToken, encryptToken } from "../../src/utils/encryption.js";
import { validateTransition } from "../../src/state/stateMachine.js";

registerBuiltinPlugins();

function makeTask(over: Partial<Task> = {}): Task {
  return {
    taskId: makeTaskId("t-1"),
    ticketId: makeTicketId("42"),
    ticketSourceLabel: "redmine:int-1",
    ticketTitle: "Add X",
    ticketDescription: "do stuff",
    state: "AGENT_RUNNING",
    taskType: "code-gen",
    externalChangeId: null,
    currentPatchset: 0,
    reviewedPatchset: null,
    cycleCount: 0,
    failureReason: null,
    ticketUrl: null,
    reviewUrl: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    projectId: makeProjectId("p-1"),
    repoSetId: null,
    ...over,
  } as Task;
}

function makeProject(over: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: makeProjectId("p-1"),
    name: "P1",
    type: "coding",
    agentId: makeAgentId("a-1"),
    agentOverrideJson: null,
    postCloneScript: "",
    enabled: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  } as ProjectRecord;
}

function makePushTarget(over: Partial<ProjectPushTargetRecord> & { id: number; commitOrder: number; localPath: string; integrationId: string; repoKey: string }): ProjectPushTargetRecord {
  return {
    id: over.id,
    projectId: makeProjectId("p-1"),
    integrationId: over.integrationId,
    repoKey: over.repoKey,
    cloneUrl: over.cloneUrl ?? `git@host:${over.repoKey}.git`,
    targetBranch: over.targetBranch ?? "main",
    role: over.role ?? "primary",
    commitOrder: over.commitOrder,
    localPath: over.localPath,
    sshKeyPath: over.sshKeyPath ?? null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as ProjectPushTargetRecord;
}

function makeStateStore(over: Partial<StateStore & Pick<IntegrationStore, "getIntegration">> = {}): StateStore {
  return {
    createTask: vi.fn(async (taskId, ticketId, title, desc, label) =>
      makeTask({
        taskId,
        ticketId,
        ticketTitle: title ?? "",
        ticketDescription: desc ?? "",
        ticketSourceLabel: label ?? "redmine",
        state: "DETECTED",
        projectId: null,
      })
    ),
    getTask: vi.fn().mockResolvedValue(makeTask()),
    getTaskByTicketId: vi.fn().mockResolvedValue(null),
    getActiveTaskByTicketId: vi.fn().mockResolvedValue(null),
    getActiveTasks: vi.fn().mockResolvedValue([]),
    getFailedAttemptCount: vi.fn().mockResolvedValue(0),
    transition: vi.fn(async (taskId, to) => makeTask({ taskId, state: to })),
    startAgentCycle: vi.fn().mockResolvedValue(1),
    setFailureReason: vi.fn(),
    saveAgentCycle: vi.fn().mockResolvedValue(undefined),
    updateAgentCycleCommitMessages: vi.fn(),
    getProcessedCommentIds: vi.fn().mockResolvedValue(new Set()),
    markCommentProcessed: vi.fn(),
    getAgentCycles: vi.fn().mockResolvedValue([]),
    getStateTransitions: vi.fn().mockResolvedValue([]),
    getChangesForTask: vi.fn().mockResolvedValue([]),
    saveChangePerRepository: vi.fn(),
    updateChangePerRepositoryStatus: vi.fn(),
    orphanExcessChanges: vi.fn().mockResolvedValue(0),
    getActiveRepoSetLock: vi.fn().mockResolvedValue(null),
    setTaskProjectId: vi.fn(),
    setTaskPushRef: vi.fn(),
    setTaskRepoSetId: vi.fn(),
    updateGerritChangeId: vi.fn(),
    getRepositorySet: vi.fn().mockResolvedValue(null),
    findRepositorySetByTicketSourceId: vi.fn().mockResolvedValue(null),
    getTaskRepositoryContext: vi.fn().mockResolvedValue(undefined),
    getIntegration: vi.fn(async (id: string) => ({
      id, provider: "gerrit", name: id, configJson: "{}", enabled: true,
      createdAt: new Date(), updatedAt: new Date(),
    })),
    ...over,
  } as unknown as StateStore;
}

function makeWorkspaceRunner(over: Partial<WorkspaceRunner> = {}): WorkspaceRunner {
  return {
    createWorkspace: vi.fn().mockResolvedValue({
      taskId: makeTaskId("t-1"),
      containerId: "c1",
      hostWorkspacePath: "/workspace",
    }),
    cloneRepo: vi.fn().mockResolvedValue({ success: true, localPath: "/workspace" }),
    prepareProjectWorkspace: vi.fn().mockResolvedValue({ success: true, localPath: "/workspace" }),
    execGitInVolume: vi.fn().mockResolvedValue("1\n"),
    runAgent: vi.fn().mockResolvedValue({
      status: "success",
      modifiedFiles: ["src/a.ts"],
      summary: "ok",
      agentLogs: "",
      commits: [{ subject: "feat: x", repoKey: "root", changeId: "Iabc", body: "" }],
      gerritChangeId: makeExternalChangeId("Iabc"),
      metadata: {},
    }),
    destroyWorkspace: vi.fn(),
    ...over,
  } as unknown as WorkspaceRunner;
}

function makeRedmine(): TicketConnector {
  return {
    getAssignedTickets: vi.fn().mockResolvedValue([]),
    getTicket: vi.fn().mockResolvedValue({
      id: makeTicketId("42"),
      subject: "Add X",
      description: "do stuff",
      status: "Open",
      assigneeId: 1,
      projectId: 1,
      customFields: {},
    }),
    addNote: vi.fn(),
    transitionStatus: vi.fn(),
    transitionToInProgress: vi.fn(),
    transitionToInReview: vi.fn(),
    closeTicket: vi.fn(),
    getSourceLabel: vi.fn().mockReturnValue("redmine"),
  } as unknown as TicketConnector;
}

function makeAgentRecord(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: makeAgentId("a-1"),
    name: "Copilot A",
    type: "coding",
    modelConfigJson: JSON.stringify({ model: "gpt-5.4" }),
    integrationId: "copilot-a",
    systemPromptId: "system_generic_code",
    instructionsPromptId: "instructions_generic_code",
    feedbackInstructionsPromptId: null,
    maxConcurrent: 1,
    enabled: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeProjectAgentLookup() {
  return vi.fn(async () => makeAgentRecord({ integrationId: "redmine-int" }));
}

/** Worker output that must survive in the cycle record when its commits are discarded. */
const workerAudit: Pick<AgentResult, "agentLogs" | "agentEvents"> = {
  agentLogs: "worker transcript",
  agentEvents: [{
    type: "assistant.usage", timestamp: "2026-01-01T00:00:00.000Z",
    data: { model: "gpt-5.4", inputTokens: 100, outputTokens: 20 },
    taskId: "t-1", cycleNumber: 1,
  }],
};

/** Reads back saved cycles so a retry sees what the previous cycle persisted. */
function makeSavedCycles(): Pick<StateStore, "saveAgentCycle" | "getAgentCycles"> {
  const cycles = new Map<number, AgentCycle>();
  return {
    saveAgentCycle: vi.fn<StateStore["saveAgentCycle"]>(async (taskId, cycleNumber, result) => {
      cycles.set(cycleNumber, { id: cycleNumber, taskId, cycleNumber, result, validationResult: null, createdAt: new Date() });
    }),
    getAgentCycles: vi.fn<StateStore["getAgentCycles"]>(async () => [...cycles.values()]),
  };
}

function baseConfig() {
  return {
    maxAgentCycles: 3,
    maxRetryAttempts: 5,
    agentTimeoutMs: 5000,
    gitAuthorName: "VE",
    gitAuthorEmail: "ve@x.com",
    agentContainerImage: "img:latest",
  };
}

describe("Orchestrator — Phase 4 project mode", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("startTaskForProject creates a task tagged with projectId atomically", async () => {
    const stateStore = makeStateStore();
    const ws = makeWorkspaceRunner();
    const project = makeProject();
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-1", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn(),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: vi.fn(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn() },
    };
    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    // Make runWorkflow short-circuit so we don't need to mock the entire pipeline.
    // createTask is awaited BEFORE runWorkflow, so make transition throw to bail.
    (stateStore.transition as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("__stop__"));

    await orch
      .startTaskForProject({ id: "42", subject: "Add X", description: "do stuff" }, project, "redmine:int-1")
      .catch(() => undefined);

    expect(stateStore.createTask).toHaveBeenCalled();
    // project_id is written atomically as the final createTask argument so the
    // (project_id, ticket_id) active-uniqueness index applies at insert time.
    const createArgs = (stateStore.createTask as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(createArgs?.[createArgs.length - 1]).toBe(project.id);
    expect(stateStore.setTaskProjectId).not.toHaveBeenCalled();
  });

  it("startTaskForProject reuses existing in-progress task and skips creation", async () => {
    const existing = makeTask({ state: "AGENT_RUNNING" });
    const stateStore = makeStateStore({
      getActiveTaskByTicketId: vi.fn().mockResolvedValue(existing),
    });
    const project = makeProject();
    const orch = new Orchestrator(baseConfig(), stateStore, makeWorkspaceRunner());

    await orch.startTaskForProject({ id: "42" }, project, "redmine:int-1");

    expect(stateStore.createTask).not.toHaveBeenCalled();
    expect(stateStore.setTaskProjectId).not.toHaveBeenCalled();
  });
  it("fails a retry before agent execution when an existing change target was reassigned", async () => {
    const task = makeTask({
      state: "RETRY_CYCLE",
      ticketSourceIntegrationId: "redmine-int",
      ticketSourceProjectKey: "PLATFORM",
    });
    const stateStore = makeStateStore({
      getTask: vi.fn().mockResolvedValue(task),
      getChangesForTask: vi.fn().mockResolvedValue([{
        id: "change-row-1",
        taskId: task.taskId,
        repoKey: "root",
        changeId: "Iprevious",
        reviewUrl: "https://review.example.test/Iprevious",
        status: "OPEN",
        integrationId: "vcs-old",
        reviewSystem: "gerrit",
        commitIndex: 0,
        subjectHash: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }]),
    });
    const ws = makeWorkspaceRunner();
    const redmine = makeRedmine();
    const vcs = {
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task" }),
      reviewSystemLabel: "gerrit",
      useChangeIdContinuity: true,
    } as unknown as VcsConnector;
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-new", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn().mockResolvedValue({
          integrationId: "redmine-int",
          ticketProjectKey: "PLATFORM",
        }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: {
        getConnectorForIntegration: vi.fn((integrationId: string) =>
          integrationId === "redmine-int" ? redmine : null
        ),
      } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn(async () => vcs),
    };
    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    await (orch as unknown as { runWorkflow(current: Task): Promise<void> }).runWorkflow(task);

    expect(ws.runAgent).not.toHaveBeenCalled();
    expect(stateStore.setFailureReason).toHaveBeenCalledWith(
      task.taskId,
      expect.stringContaining("repository \"root\""),
    );
    expect(stateStore.transition).toHaveBeenCalledWith(
      task.taskId,
      "FAILED",
      expect.objectContaining({ error: expect.stringContaining("Manual retry is required") }),
    );
    expect(redmine.addNote).not.toHaveBeenCalled();
  });

  it("resolves a project-bound ticket connector with the VE ticket project binding", async () => {
    const boundConnector = makeRedmine();
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => []),
        getProjectTicketSource: vi.fn(async () => ({
          id: 1,
          projectId: makeProjectId("p-1"),
          integrationId: "gitlab-int",
          ticketProjectKey: "group/platform",
          createdAt: new Date(),
        })),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: {
        getConnectorForIntegration: vi.fn(() => null),
        createConnectorForIntegration: vi.fn(async () => boundConnector),
      } as unknown as ProjectModeDeps["pluginManager"],
    };

    const orch = new Orchestrator(baseConfig(), makeStateStore(), makeWorkspaceRunner(), undefined, undefined, projectMode);

    const connector = await (orch as unknown as { resolveTicketConnector: (task: Pick<Task, "taskId" | "projectId"> & { ticketId?: Task["ticketId"] }) => Promise<TicketConnector> }).resolveTicketConnector(
      makeTask({ projectId: makeProjectId("p-1") })
    );

    expect((projectMode.pluginManager as unknown as { createConnectorForIntegration: ReturnType<typeof vi.fn> }).createConnectorForIntegration).toHaveBeenCalledWith("gitlab-int", {
      ticketProjectKey: "group/platform",
    });
    expect(connector).toBe(boundConnector);
  });

  it("project-mode runAgentCycle calls prepareProjectWorkspace and pushes per-target via resolveVcsForIntegration", async () => {
    const stateStore = makeStateStore();
    const ws = makeWorkspaceRunner();
    const project = makeProject();
    const targets = [
      makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
      makePushTarget({ id: 2, commitOrder: 2, localPath: "libs/core", integrationId: "vcs-core", repoKey: "core", targetBranch: "release/next" }),
    ];
    const vcsRoot: VcsConnector = {
      resolveCommitIdentity: vi.fn().mockResolvedValue({ name: "Root Bot", email: "root@example.com" }),
      clone: vi.fn(),
      push: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
      sshKnownHostsPath: "/secrets/root_known_hosts",
    } as unknown as VcsConnector;
    const vcsCore: VcsConnector = {
      resolveCommitIdentity: vi.fn().mockResolvedValue({ name: "Core Bot", email: "core@example.com" }),
      clone: vi.fn(),
      push: vi.fn().mockResolvedValue({ changeId: "Icore", url: "u-core", status: "OPEN" }),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Icore", url: "u-core", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
      sshKnownHostsPath: "/secrets/core_known_hosts",
    } as unknown as VcsConnector;

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => targets),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
        if (id === "redmine-int") return makeRedmine();
        return null;
      }) },
      resolveVcsForIntegration: vi.fn(async (id: string) => {
        if (id === "vcs-root") return vcsRoot;
        if (id === "vcs-core") return vcsCore;
        return null;
      }),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    const task = makeTask({ state: "AGENT_RUNNING" });
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    expect(ws.runAgent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        agentSession: expect.objectContaining({
          gitAuthorName: "Root Bot",
          gitAuthorEmail: "root@example.com",
          repositoryMap: {
            superproject: {
              repoKey: "root", localPath: ".",
              commitIdentity: { name: "Root Bot", email: "root@example.com" },
            },
            submodules: [{
              repoKey: "core", localPath: "libs/core",
              commitIdentity: { name: "Core Bot", email: "core@example.com" },
            }],
          },
        }),
      }),
      expect.anything(),
    );
    expect(vcsRoot.resolveCommitIdentity).toHaveBeenCalledTimes(1);
    expect(vcsCore.resolveCommitIdentity).toHaveBeenCalledTimes(1);

    expect(stateStore.startAgentCycle).toHaveBeenCalledWith(
      task.taskId,
      expect.objectContaining({ status: "running" }),
    );
    expect(stateStore.saveAgentCycle).toHaveBeenCalledWith(
      task.taskId,
      1,
      expect.objectContaining({ status: "success" }),
    );
    const prepareProjectWorkspace = ws.prepareProjectWorkspace as ReturnType<typeof vi.fn>;
    const preparedTargets = prepareProjectWorkspace.mock.calls[0]?.[1] as Array<ProjectPushTargetRecord & { sshKnownHostsPath?: string }> | undefined;
    expect(preparedTargets?.map(({ repoKey, sshKnownHostsPath }) => ({ repoKey, sshKnownHostsPath }))).toEqual([
      { repoKey: "root", sshKnownHostsPath: "/secrets/root_known_hosts" },
      { repoKey: "core", sshKnownHostsPath: "/secrets/core_known_hosts" },
    ]);
    expect(prepareProjectWorkspace).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Array),
      "",
      "/secrets/root_known_hosts",
    );
    expect(projectMode.resolveVcsForIntegration).toHaveBeenCalledWith("vcs-root", {
      repoKey: "root",
      targetBranch: "main",
    });
    expect(projectMode.resolveVcsForIntegration).toHaveBeenCalledWith("vcs-core", {
      repoKey: "core",
      targetBranch: "release/next",
    });
    // root: Change-Id comes from agentResult.commits[0] ("Iabc"), commitIndex fixed to 0
    expect(stateStore.saveChangePerRepository).toHaveBeenCalledWith(
      task.taskId,
      "root",
      "Iabc",
      "u-root",
      "OPEN",
      "vcs-root",
      "gerrit",
      0,
      expect.any(String)
    );
    // core: no agent commits for this repo — falls back to pushResult.changeId, commitIndex=0
    expect(stateStore.saveChangePerRepository).toHaveBeenCalledWith(
      task.taskId,
      "core",
      "Icore",
      "u-core",
      "OPEN",
      "vcs-core",
      "gerrit",
      0,
      expect.any(String)
    );
  });

  describe("push-target trust", () => {
    function makeTrustFixture(trustedRepoPaths?: string[]) {
      const stateStore = makeStateStore();
      const ws = makeWorkspaceRunner(
        trustedRepoPaths === undefined ? {} : { listTrustedRepoPaths: () => trustedRepoPaths }
      );
      const targets = [
        makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
        makePushTarget({ id: 2, commitOrder: 2, localPath: "libs/core", integrationId: "vcs-core", repoKey: "core" }),
      ];
      const makeVcs = (changeId: string): VcsConnector => ({
        clone: vi.fn(),
        push: vi.fn().mockResolvedValue({ changeId, url: `u-${changeId}`, status: "OPEN" }),
        pushDirect: vi.fn().mockResolvedValue({ changeId, url: `u-${changeId}`, status: "OPEN" }),
        getChangeStatus: vi.fn(),
        buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
        useChangeIdContinuity: true,
        reviewSystemLabel: "gerrit",
      } as unknown as VcsConnector);
      const vcsRoot = makeVcs("Iroot");
      const vcsCore = makeVcs("Icore");
      const projectMode: ProjectModeDeps = {
        projectStore: {
          getProjectById: vi.fn(async () => makeProject()),
          listProjectPushTargets: vi.fn(async () => targets),
          getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
          getProjectReviewConfig: vi.fn().mockResolvedValue(null),
          getAgentById: makeProjectAgentLookup(),
        },
        pluginManager: {
          getConnectorForIntegration: vi.fn().mockImplementation((id: string) =>
            id === "redmine-int" ? makeRedmine() : null),
        },
        resolveVcsForIntegration: vi.fn(async (id: string) => {
          if (id === "vcs-root") return vcsRoot;
          if (id === "vcs-core") return vcsCore;
          return null;
        }),
      };
      const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);
      return { orch, stateStore, ws, vcsRoot, vcsCore };
    }

    it("never pushes when the coding run rejects returned Git metadata", async () => {
      const { orch, ws, vcsRoot, vcsCore } = makeTrustFixture([".", "libs/core"]);
      vi.mocked(ws.runAgent).mockRejectedValue(new Error("Untrusted Git metadata contains commondir"));
      const task = makeTask({ state: "AGENT_RUNNING" });

      await expect(
        (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task),
      ).rejects.toThrow(/commondir/i);

      expect(vcsRoot.pushDirect).not.toHaveBeenCalled();
      expect(vcsCore.pushDirect).not.toHaveBeenCalled();
    });

    it("refuses to push a target the workspace runner did not clone", async () => {
      // Only "." was cloned by VE; "libs/core" is an agent-authored directory.
      const { orch, stateStore, vcsRoot, vcsCore } = makeTrustFixture(["."]);
      const task = makeTask({ state: "AGENT_RUNNING" });

      await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

      expect(vcsRoot.pushDirect).toHaveBeenCalledTimes(1);
      expect(vcsCore.pushDirect).not.toHaveBeenCalled();
      // The untrusted target never reaches connector resolution either.
      expect(stateStore.saveChangePerRepository).not.toHaveBeenCalledWith(
        task.taskId, "core", expect.anything(), expect.anything(), "OPEN",
        expect.anything(), expect.anything(), expect.anything(), expect.anything()
      );
      expect(orchestratorLog.warn).toHaveBeenCalledWith(
        expect.objectContaining({ repoKey: "core", localPath: "libs/core" }),
        expect.stringContaining("was not cloned by Virtual Engineer")
      );
    });

    it("fails the cycle when no push target is trusted", async () => {
      const { orch, vcsRoot, vcsCore } = makeTrustFixture([]);
      const task = makeTask({ state: "AGENT_RUNNING" });

      await expect(
        (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task)
      ).rejects.toThrow(/All push targets failed/);

      expect(vcsRoot.pushDirect).not.toHaveBeenCalled();
      expect(vcsCore.pushDirect).not.toHaveBeenCalled();
    });

    it("pushes every target when the runner does not report trusted repo paths", async () => {
      const { orch, vcsRoot, vcsCore } = makeTrustFixture();
      const task = makeTask({ state: "AGENT_RUNNING" });

      await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

      expect(vcsRoot.pushDirect).toHaveBeenCalledTimes(1);
      expect(vcsCore.pushDirect).toHaveBeenCalledTimes(1);
    });
  });

  it("reuses the interrupted running cycle and supplies the single target's identity", async () => {
    const task = makeTask({ state: "AGENT_RUNNING", cycleCount: 1 });
    const stateStore = makeStateStore({
      getAgentCycles: vi.fn().mockResolvedValue([{
        id: 9,
        taskId: task.taskId,
        cycleNumber: 1,
        result: { status: "running", modifiedFiles: [], summary: "", agentLogs: "", metadata: {} },
        validationResult: null,
        createdAt: new Date(),
        cost: null,
      }]),
    });
    const project = makeProject();
    const target = makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" });
    const vcsRoot = {
      clone: vi.fn(), push: vi.fn(), pushDirect: vi.fn().mockResolvedValue({ changeId: "Iabc", url: "u", status: "OPEN" }),
      getChangeStatus: vi.fn(), buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-t-1" }),
      useChangeIdContinuity: true, reviewSystemLabel: "gerrit",
      resolveCommitIdentity: vi.fn().mockResolvedValue({ name: "Repository Bot", email: "repo@example.com" }),
    } as unknown as VcsConnector;
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => [target]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockReturnValue(makeRedmine()) },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };
    const ws = makeWorkspaceRunner();
    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    await (orch as unknown as { runAgentCycle: (current: Task) => Promise<void> }).runAgentCycle(task);

    expect(stateStore.startAgentCycle).not.toHaveBeenCalled();
    expect(ws.runAgent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        agentSession: expect.objectContaining({
          gitAuthorName: "Repository Bot",
          gitAuthorEmail: "repo@example.com",
          repositoryMap: {
            superproject: {
              repoKey: "root", localPath: ".", commitIdentity: { name: "Repository Bot", email: "repo@example.com" },
            },
            submodules: [],
          },
        }),
      }),
      expect.anything(),
    );
    expect(stateStore.saveAgentCycle).toHaveBeenCalledWith(
      task.taskId,
      1,
      expect.objectContaining({ status: "success" }),
    );
  });

  it("shares an identity lookup without sharing per-target connector settings", async () => {
    const identity = { name: "Account Bot", email: "bot@example.com" };
    const lookup = vi.fn().mockResolvedValue(identity);
    const targets = [
      makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "shared", repoKey: "root" }),
      makePushTarget({ id: 2, commitOrder: 2, localPath: "child", integrationId: "shared", repoKey: "child", targetBranch: "stable" }),
    ];
    const connector = {
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Iabc", url: "u", status: "OPEN" }),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main" }),
      useChangeIdContinuity: true, reviewSystemLabel: "gerrit",
      resolveCommitIdentity: lookup,
    } as unknown as VcsConnector;
    const otherLookup = vi.fn().mockResolvedValue({ name: "Unexpected", email: "unexpected@example.com" });
    const secondary = { ...connector, useChangeIdContinuity: false, resolveCommitIdentity: otherLookup };
    const stateStore = makeStateStore({
      getChangesForTask: vi.fn().mockResolvedValue([
        { integrationId: "shared", repoKey: "child", changeId: "Ichild", commitIndex: 0, status: "OPEN" },
      ]),
    });
    const ws = makeWorkspaceRunner();
    const resolveVcs = vi.fn<NonNullable<ProjectModeDeps["resolveVcsForIntegration"]>>()
      .mockImplementation(async (_id, context) => context?.repoKey === "child" ? secondary : connector);
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => targets),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockReturnValue(makeRedmine()) },
      resolveVcsForIntegration: resolveVcs,
    };
    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(makeTask());

    expect(lookup).toHaveBeenCalledOnce();
    expect(otherLookup).not.toHaveBeenCalled();
    expect(resolveVcs).toHaveBeenCalledWith("shared", { repoKey: "child", targetBranch: "stable" });
    const session = vi.mocked(ws.runAgent).mock.calls[0]?.[1].agentSession;
    expect(session?.repositoryMap?.submodules[0]?.commitIdentity).toEqual(identity);
    expect(session?.perRepoChangeIds).toBeUndefined();
  });

  it.each(["token", "gitAuthorEmail"] as const)("restarts before pushing when %s changes during the worker run", async (field) => {
    const initial = { token: "initial-secret", gitAuthorEmail: "first@example.com" };
    const updated = { ...initial, [field]: "changed-sensitive-value" };
    let activeConfig = initial;
    const stateStore = makeStateStore({
      getIntegration: vi.fn<IntegrationStore["getIntegration"]>(async (id) => ({
        id, provider: "gerrit", name: id, configJson: JSON.stringify(activeConfig), enabled: true,
        createdAt: new Date(), updatedAt: new Date(),
      })),
      startAgentCycle: vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2),
      ...makeSavedCycles(),
    });
    const ws = makeWorkspaceRunner();
    const runAgent = vi.mocked(ws.runAgent);
    const result = runAgent.getMockImplementation()!;
    runAgent.mockImplementationOnce(async (...args) => {
      activeConfig = updated;
      return { ...await result(...args), ...workerAudit };
    });
    const pushOld = vi.fn().mockResolvedValue({ changeId: "Iold", url: "old", status: "OPEN" });
    const pushNew = vi.fn().mockResolvedValue({ changeId: "Inew", url: "new", status: "OPEN" });
    const target = makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs", repoKey: "root" });
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [target]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockReturnValue(makeRedmine()) },
      resolveVcsForIntegration: vi.fn(async () => {
        const config = activeConfig;
        return {
          pushDirect: config === initial ? pushOld : pushNew,
          buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main" }),
          useChangeIdContinuity: true, reviewSystemLabel: "gerrit",
          resolveCommitIdentity: async () => ({ name: "Bot", email: config.gitAuthorEmail }),
        } as unknown as VcsConnector;
      }),
    };
    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(makeTask());

    expect(pushOld).not.toHaveBeenCalled();
    expect(pushNew).toHaveBeenCalledOnce();
    expect(runAgent).toHaveBeenCalledTimes(2);
    expect(runAgent.mock.invocationCallOrder[1]).toBeGreaterThan(vi.mocked(ws.destroyWorkspace).mock.invocationCallOrder[0]!);
    expect(stateStore.saveAgentCycle).toHaveBeenCalledWith(
      makeTaskId("t-1"), 1, expect.objectContaining({ status: "failed", modifiedFiles: [], ...workerAudit }),
    );
    expect(runAgent.mock.calls[1]?.[1].priorFeedback).toEqual([]);
    expect(JSON.stringify([...vi.mocked(stateStore.saveAgentCycle).mock.calls, ...orchestratorLog.warn.mock.calls]))
      .not.toMatch(/initial-secret|changed-sensitive-value/);
  });

  it("retries the cycle when credentials rotate after the worker run but before the first push", async () => {
    let activeConfig: Record<string, unknown> = { token: "initial-secret" };
    const stateStore = makeStateStore({
      getIntegration: vi.fn<IntegrationStore["getIntegration"]>(async (id) => ({
        id, provider: "gerrit", name: id, configJson: JSON.stringify(activeConfig), enabled: true,
        createdAt: new Date(), updatedAt: new Date(),
      })),
      startAgentCycle: vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2),
    });
    const ws = makeWorkspaceRunner();
    const result = vi.mocked(ws.runAgent).getMockImplementation()!;
    vi.mocked(ws.runAgent).mockImplementationOnce(async (...args) => ({ ...await result(...args), ...workerAudit }));
    vi.mocked(ws.execGitInVolume!).mockImplementationOnce(async () => {
      activeConfig = { token: "rotated-secret" };
      return "1\n";
    });
    const pushDirect = vi.fn().mockResolvedValue({ changeId: "I1", url: "u", status: "OPEN" });
    const target = makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs", repoKey: "root" });
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [target]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockReturnValue(makeRedmine()) },
      resolveVcsForIntegration: vi.fn(async () => ({
        pushDirect,
        buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main" }),
        useChangeIdContinuity: true, reviewSystemLabel: "gerrit",
      } as unknown as VcsConnector)),
    };
    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(makeTask());

    expect(ws.runAgent).toHaveBeenCalledTimes(2);
    expect(pushDirect).toHaveBeenCalledOnce();
    expect(stateStore.saveAgentCycle).toHaveBeenLastCalledWith(makeTaskId("t-1"), 2, expect.objectContaining({ status: "success" }));
    expect(stateStore.saveAgentCycle).toHaveBeenCalledWith(
      makeTaskId("t-1"), 1, expect.objectContaining({ status: "failed", modifiedFiles: [], ...workerAudit }),
    );
    expect(stateStore.transition).not.toHaveBeenCalledWith(makeTaskId("t-1"), "FAILED", expect.anything());
  });

  it.each([
    { maxAgentCycles: 3, runs: 2, abandoned: 0 },
    { maxAgentCycles: 1, runs: 1, abandoned: 1 },
  ])("spends the $maxAgentCycles-cycle budget when push settings are unreadable after the worker run", async ({ maxAgentCycles, runs, abandoned }) => {
    let unreadable = false;
    const stateStore = makeStateStore({
      getIntegration: vi.fn<IntegrationStore["getIntegration"]>(async (id) => {
        if (unreadable) {
          unreadable = false;
          throw new Error("database is locked");
        }
        return {
          id, provider: "gerrit", name: id, configJson: "{}", enabled: true,
          createdAt: new Date(), updatedAt: new Date(),
        };
      }),
      startAgentCycle: vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2),
      abandonTask: vi.fn(),
    });
    const ws = makeWorkspaceRunner();
    const runAgent = vi.mocked(ws.runAgent);
    const result = runAgent.getMockImplementation()!;
    runAgent.mockImplementationOnce(async (...args) => {
      unreadable = true;
      return result(...args);
    });
    const pushDirect = vi.fn().mockResolvedValue({ changeId: "I1", url: "u", status: "OPEN" });
    const target = makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs", repoKey: "root" });
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [target]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockReturnValue(makeRedmine()) },
      resolveVcsForIntegration: vi.fn(async () => ({
        pushDirect,
        buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main" }),
        useChangeIdContinuity: true, reviewSystemLabel: "gerrit",
      } as unknown as VcsConnector)),
    };
    const orch = new Orchestrator({ ...baseConfig(), maxAgentCycles }, stateStore, ws, undefined, undefined, projectMode);

    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(makeTask());

    expect(runAgent).toHaveBeenCalledTimes(runs);
    expect(pushDirect).toHaveBeenCalledTimes(runs - 1);
    expect(stateStore.abandonTask).toHaveBeenCalledTimes(abandoned);
  });

  it.each<{
    setting: string;
    provider: Integration["provider"];
    cloneUrl?: string;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
  }>([
    {
      setting: "webhook intake settings", provider: "gerrit",
      before: { token: "initial-secret", webhookSecret: "old" },
      after: { webhookAllowedIps: ["10.0.0.1"], token: "initial-secret", webhookSecret: "rotated" },
    },
    {
      setting: "Gerrit's review-only account", provider: "gerrit",
      before: { token: "initial-secret", reviewerAccountId: "1000" },
      after: { token: "initial-secret", reviewerAccountId: "1001" },
    },
    {
      setting: "legacy GitHub author placeholders", provider: "github", cloneUrl: "https://github.com/acme/app.git",
      before: { token: "initial-secret", gitAuthorName: "Virtual Engineer", gitAuthorEmail: "ve@virtual-engineer.local" },
      after: { token: "initial-secret" },
    },
    {
      setting: "blank author fields", provider: "gitlab", cloneUrl: "https://gitlab.example.com/acme/app.git",
      before: { baseUrl: "https://gitlab.example.com", token: "initial-secret", gitAuthorName: "Bot" },
      after: { baseUrl: "https://gitlab.example.com", token: "initial-secret", gitAuthorName: " Bot ", gitAuthorEmail: "" },
    },
  ])("keeps the agent result when only $setting changed during the worker run", async ({ provider, cloneUrl, before, after }) => {
    let activeConfig = before;
    const stateStore = makeStateStore({
      getIntegration: vi.fn<IntegrationStore["getIntegration"]>(async (id) => ({
        id, provider, name: id, configJson: JSON.stringify(activeConfig), enabled: true,
        createdAt: new Date(), updatedAt: new Date(),
      })),
    });
    const ws = makeWorkspaceRunner();
    const runAgent = vi.mocked(ws.runAgent);
    const result = runAgent.getMockImplementation()!;
    runAgent.mockImplementationOnce(async (...args) => {
      activeConfig = after;
      return result(...args);
    });
    const pushDirect = vi.fn().mockResolvedValue({ changeId: "I1", url: "u", status: "OPEN" });
    const target = makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs", repoKey: "root", ...(cloneUrl === undefined ? {} : { cloneUrl }) });
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [target]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockReturnValue(makeRedmine()) },
      resolveVcsForIntegration: vi.fn(async () => ({
        pushDirect,
        buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main" }),
        useChangeIdContinuity: true, reviewSystemLabel: "gerrit",
      } as unknown as VcsConnector)),
    };
    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(makeTask());

    expect(runAgent).toHaveBeenCalledOnce();
    expect(pushDirect).toHaveBeenCalledOnce();
    expect(stateStore.saveAgentCycle).not.toHaveBeenCalledWith(
      expect.anything(), expect.anything(), expect.objectContaining({ status: "failed" }),
    );
  });

  it.each([
    ["github", "https://github.com/acme/app.git", "x-access-token"],
    ["gitlab", "https://gitlab.example.com/acme/app.git", "oauth2"],
    ["github", "git@github.com:acme/app.git", undefined],
    ["gitlab", "git@gitlab.example.com:acme/app.git", undefined],
    ["github", "ssh://git@github.com/acme/app.git", undefined],
    ["gitlab", "ssh://git@gitlab.example.com/acme/app.git", undefined],
    ["github", "https://mirror.example/acme/app.git", undefined],
    ["gitlab", "https://gitlab.example.com:8443/acme/app.git", undefined],
    ["github", "http://github.com/acme/app.git", undefined],
  ] as const)("checks the saved %s clone URL %s before authentication", async (provider, cloneUrl, username) => {
    const adminSecret = "authenticated-clone-test-secret";
    const token = `${provider}-token`;
    const integration = {
      id: `${provider}-vcs`,
      provider,
      name: provider,
      configJson: JSON.stringify({
        ...(provider === "gitlab" ? { baseUrl: "https://gitlab.example.com" } : { mode: "github.com" }),
        ...(username === undefined ? {} : { token: encryptToken(token, adminSecret) }),
      }),
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const integrationStore = {
      getIntegrations: vi.fn(async () => [integration]),
      getIntegration: vi.fn(async () => integration),
      upsertIntegration: vi.fn(),
      deleteIntegration: vi.fn(),
      countIntegrationReferences: vi.fn(async () => 0),
      setIntegrationEnabled: vi.fn(),
    };
    const pluginManager = new PluginManager(integrationStore, { adminAuthSecret: adminSecret });
    const decryptIntegrationConfig = vi.fn((value: Parameters<PluginManager["decryptIntegrationConfig"]>[0]) =>
      pluginManager.decryptIntegrationConfig(value)
    );
    const stateStore = makeStateStore();
    const ws = makeWorkspaceRunner();
    const target = makePushTarget({
      id: 1,
      commitOrder: 1,
      localPath: ".",
      integrationId: integration.id,
      repoKey: "app",
      cloneUrl,
    });
    const savedTargets = username === undefined ? [
      makePushTarget({
        id: 2, commitOrder: 1, localPath: ".", integrationId: integration.id, repoKey: "trusted",
        cloneUrl: provider === "github"
          ? "https://github.com/acme/trusted.git" : "https://gitlab.example.com/acme/trusted.git",
      }),
      { ...target, localPath: "secondary", commitOrder: 2 },
    ] : [target];
    const vcs = {
      clone: vi.fn(),
      push: vi.fn(),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "change-1", url: "review-url", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/heads/main" }),
      useChangeIdContinuity: false,
      reviewSystemLabel: provider,
    } as unknown as VcsConnector;
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => savedTargets),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: {
        getConnectorForIntegration: vi.fn((id: string) => id === "redmine-int" ? makeRedmine() : null),
        decryptIntegrationConfig,
      } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn(async () => vcs),
    };
    const orchestrator = new Orchestrator(
      { ...baseConfig(), adminAuthSecret: adminSecret },
      stateStore,
      ws,
      undefined,
      integrationStore,
      projectMode,
    );

    const cycle = (orchestrator as unknown as { runAgentCycle(task: Task): Promise<void> }).runAgentCycle(makeTask());
    if (username === undefined) {
      await expect(cycle).rejects.toThrow(/trusted HTTPS origin/);
      expect(decryptIntegrationConfig).not.toHaveBeenCalled();
      expect(projectMode.resolveVcsForIntegration).not.toHaveBeenCalled();
      expect(ws.createWorkspace).not.toHaveBeenCalled();
      expect(ws.prepareProjectWorkspace).not.toHaveBeenCalled();
      expect(ws.cloneRepo).not.toHaveBeenCalled();
      return;
    }
    await cycle;

    const prepareProjectWorkspace = ws.prepareProjectWorkspace as ReturnType<typeof vi.fn>;
    const preparedTargets = prepareProjectWorkspace.mock.calls[0]?.[1] as ProjectPushTargetRecord[] | undefined;
    const preparedCloneUrl = preparedTargets?.[0]?.cloneUrl;
    const authenticatedUrl = new URL(preparedCloneUrl ?? "");
    expect(authenticatedUrl.username === username && authenticatedUrl.password === token).toBe(true);
    expect(orchestratorLog.warn).not.toHaveBeenCalled();
  });

  it("posts review URLs as a ticket note on cycle 1 (cross-project safe, no #-shorthand)", async () => {
    const redmine = makeRedmine();
    const stateStore = makeStateStore({
      getChangesForTask: vi.fn().mockResolvedValue([
        { integrationId: "vcs-root", repoKey: "root", reviewUrl: "u-root", status: "OPEN" },
        { integrationId: "vcs-core", repoKey: "core", reviewUrl: "u-core", status: "OPEN" },
        { integrationId: "vcs-root", repoKey: "skipped", reviewUrl: "", status: "NO_CHANGE" },
      ]),
    });
    const ws = makeWorkspaceRunner();
    const project = makeProject({ postReviewLinkToTicket: true });
    const targets = [
      makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
      makePushTarget({ id: 2, commitOrder: 2, localPath: "libs/core", integrationId: "vcs-core", repoKey: "core" }),
    ];
    const vcsRoot: VcsConnector = {
      clone: vi.fn(),
      push: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
    } as unknown as VcsConnector;
    const vcsCore: VcsConnector = {
      clone: vi.fn(),
      push: vi.fn().mockResolvedValue({ changeId: "Icore", url: "u-core", status: "OPEN" }),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Icore", url: "u-core", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
    } as unknown as VcsConnector;

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => targets),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
        if (id === "redmine-int") return redmine;
        return null;
      }) },
      resolveVcsForIntegration: vi.fn(async (id: string) => {
        if (id === "vcs-root") return vcsRoot;
        if (id === "vcs-core") return vcsCore;
        return null;
      }),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    const task = makeTask({ state: "AGENT_RUNNING" });
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    expect(redmine.addNote).toHaveBeenCalledWith(
      task.ticketId,
      expect.stringContaining("root: u-root"),
      false
    );
    expect(redmine.addNote).toHaveBeenCalledWith(
      task.ticketId,
      expect.stringContaining("core: u-core"),
      false
    );
    expect(redmine.addNote).toHaveBeenCalledWith(
      task.ticketId,
      expect.not.stringContaining("skipped"),
      false
    );
  });

  it("does NOT post a ticket note when postReviewLinkToTicket is off (default)", async () => {
    const redmine = makeRedmine();
    const stateStore = makeStateStore({
      getChangesForTask: vi.fn().mockResolvedValue([
        { integrationId: "vcs-root", repoKey: "root", reviewUrl: "u-root", status: "OPEN" },
      ]),
    });
    const ws = makeWorkspaceRunner();
    const project = makeProject(); // postReviewLinkToTicket left unset -> falsy
    const targets = [
      makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
    ];
    const vcsRoot: VcsConnector = {
      clone: vi.fn(),
      push: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
    } as unknown as VcsConnector;

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => targets),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
        if (id === "redmine-int") return redmine;
        return null;
      }) },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    const task = makeTask({ state: "AGENT_RUNNING" });
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    expect(redmine.addNote).not.toHaveBeenCalled();
  });

  it("project-mode runAgentCycle passes the project-linked agent adapter to the workspace runner", async () => {
    const stateStore = makeStateStore();
    const ws = makeWorkspaceRunner();
    const project = makeProject();
    const projectAgent = {
      name: "project-agent",
      buildContainerSpec: vi.fn(() => ({ image: "x:latest", env: {}, command: [] })),
      execute: vi.fn(),
    } as unknown as AgentAdapter;

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-1", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: vi.fn(async () => makeAgentRecord({ integrationId: "copilot-project" })),
      },
      pluginManager: {
        getConnectorForIntegration: vi.fn((integrationId: string) => {
          if (integrationId === "copilot-project") return projectAgent;
          if (integrationId === "redmine-int") return makeRedmine();
          return null;
        }),
      } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn(async () => ({
        clone: vi.fn(),
        push: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
        pushDirect: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
        getChangeStatus: vi.fn(),
        buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
        useChangeIdContinuity: true,
        reviewSystemLabel: "gerrit",
      }) as unknown as VcsConnector),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    const task = makeTask({ state: "AGENT_RUNNING" });
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    expect(ws.runAgent).toHaveBeenCalledWith(expect.any(Object), expect.any(Object), projectAgent);
  });

  it("starts a failed-cycle retry only after workspace cleanup", async () => {
    const task = makeTask({ cycleCount: 0 });
    const stateStore = makeStateStore({
      startAgentCycle: vi.fn().mockResolvedValue(1),
      transition: vi.fn().mockResolvedValue(makeTask({ state: "RETRY_CYCLE", cycleCount: 1 })),
      getTask: vi.fn().mockResolvedValue(task),
    });
    let workspaceDestroyed = false;
    const workspace = makeWorkspaceRunner({
      runAgent: vi.fn().mockResolvedValue({
        status: "failed",
        modifiedFiles: [],
        summary: "failed",
        agentLogs: "",
        metadata: {},
      }),
      destroyWorkspace: vi.fn().mockImplementation(async () => {
        workspaceDestroyed = true;
      }),
    });
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: vi.fn().mockResolvedValue(
          makeAgentRecord({ integrationId: "agent-int", modelConfigJson: "{}" })
        ),
      },
      pluginManager: {
        getConnectorForIntegration: vi.fn((id: string) => {
          if (id === "redmine-int") return makeRedmine();
          if (id === "agent-int") return { name: "agent", execute: vi.fn() } as unknown as AgentAdapter;
          return null;
        }),
      } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn().mockResolvedValue({
        clone: vi.fn(),
        push: vi.fn(),
        getChangeStatus: vi.fn(),
        buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main" }),
        useChangeIdContinuity: false,
        reviewSystemLabel: "gitlab",
      } as unknown as VcsConnector),
    };
    const orch = new Orchestrator(baseConfig(), stateStore, workspace, undefined, undefined, projectMode);
    const originalRunAgentCycle = (orch as unknown as { runAgentCycle: (current: Task) => Promise<void> }).runAgentCycle.bind(orch);
    const runSpy = vi.spyOn(orch as unknown as { runAgentCycle: (current: Task) => Promise<void> }, "runAgentCycle");
    runSpy.mockImplementationOnce(originalRunAgentCycle).mockImplementationOnce(async () => {
      expect(workspaceDestroyed).toBe(true);
    });

    await runSpy(task);

    expect(workspace.destroyWorkspace).toHaveBeenCalledTimes(1);
    expect(runSpy).toHaveBeenCalledTimes(2);
  });

  it("abandons without retrying or a ticket note when the prompt exceeds the model context window", async () => {
    const task = makeTask({ cycleCount: 0 });
    const abandonTask = vi.fn().mockResolvedValue(makeTask({ state: "ABANDONED" }));
    const stateStore = makeStateStore({
      startAgentCycle: vi.fn().mockResolvedValue(1),
      getTask: vi.fn().mockResolvedValue(task),
      abandonTask,
    });
    const workspace = makeWorkspaceRunner({
      runAgent: vi.fn().mockResolvedValue({
        status: "failed",
        modifiedFiles: [],
        summary: "Agent worker error: CAPIError: 400 prompt token count of 1107212 exceeds the limit of 872000",
        agentLogs: "",
        metadata: {},
      }),
    });
    const redmine = makeRedmine();
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: vi.fn().mockResolvedValue(
          makeAgentRecord({ integrationId: "agent-int", modelConfigJson: "{}" })
        ),
      },
      pluginManager: {
        getConnectorForIntegration: vi.fn((id: string) => {
          if (id === "redmine-int") return redmine;
          if (id === "agent-int") return { name: "agent", execute: vi.fn() } as unknown as AgentAdapter;
          return null;
        }),
      } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn().mockResolvedValue({
        clone: vi.fn(),
        push: vi.fn(),
        getChangeStatus: vi.fn(),
        buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main" }),
        useChangeIdContinuity: false,
        reviewSystemLabel: "gitlab",
      } as unknown as VcsConnector),
    };
    const orch = new Orchestrator(baseConfig(), stateStore, workspace, undefined, undefined, projectMode);

    await (orch as unknown as { runAgentCycle: (current: Task) => Promise<void> }).runAgentCycle(task);

    expect(vi.mocked(stateStore.transition).mock.calls.map(([, state]) => state)).not.toContain("RETRY_CYCLE");
    expect(stateStore.setFailureReason).toHaveBeenCalledWith(
      task.taskId,
      "Prompt exceeds the model context window (1,107,212 > 872,000 tokens). " +
        "The input is too large for this model; retrying will not help.",
    );
    expect(abandonTask).toHaveBeenCalledWith(task.taskId);
    expect(redmine.addNote).not.toHaveBeenCalled();
    expect(workspace.destroyWorkspace).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "agent record is missing",
      agent: null,
      expectedReason: "was not found",
    },
    {
      label: "agent is disabled",
      agent: makeAgentRecord({ enabled: false }),
      expectedReason: "is not an enabled coding agent",
    },
    {
      label: "agent adapter is unavailable",
      agent: makeAgentRecord({ integrationId: "copilot-unavailable" }),
      expectedReason: "Project agent adapter is unavailable",
    },
  ] satisfies Array<{ label: string; agent: AgentRecord | null; expectedReason: string }>)(
    "fails the task without running an agent when $label",
    async ({ agent, expectedReason }) => {
    const task = makeTask({ state: "AGENT_RUNNING" });
    const stateStore = makeStateStore({
      getTask: vi.fn().mockResolvedValue(task),
    });
    const ws = makeWorkspaceRunner();
    const project = makeProject();
    const redmine = makeRedmine();
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-1", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: vi.fn(async () => agent),
      },
      pluginManager: {
        getConnectorForIntegration: vi.fn((integrationId: string) =>
          integrationId === "redmine-int" ? redmine : null
        ),
      } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn(async () => ({
        clone: vi.fn(),
        push: vi.fn(),
        getChangeStatus: vi.fn(),
        buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
        useChangeIdContinuity: true,
        reviewSystemLabel: "gerrit",
      }) as unknown as VcsConnector),
    };
    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    await (orch as unknown as { runAgentCycle(input: Task): Promise<void> }).runAgentCycle(task);

    expect(stateStore.setFailureReason).toHaveBeenCalledWith(
      task.taskId,
      expect.stringContaining(expectedReason)
    );
    expect(stateStore.transition).toHaveBeenCalledWith(
      task.taskId,
      "FAILED",
      expect.objectContaining({ error: expect.stringContaining(expectedReason) })
    );
    expect(ws.runAgent).not.toHaveBeenCalled();
    }
  );

  it("project-mode runAgentCycle applies resolved agent overrides to task context", async () => {
    const stateStore = makeStateStore();
    const ws = makeWorkspaceRunner();
    const project = {
      ...makeProject(),
      agentOverrideJson: JSON.stringify({
        model: "gpt-4o",
        apiKey: "project-gh",
        systemPromptId: "project-system",
        instructionsPromptId: "project-instructions",
      }),
    } satisfies ProjectRecord;
    const projectAgent = {
      name: "project-agent",
      buildContainerSpec: vi.fn(() => ({ image: "x:latest", env: {}, command: [] })),
      execute: vi.fn(),
    } as unknown as AgentAdapter;

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-1", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: vi.fn(async () => makeAgentRecord({
          integrationId: "copilot-project",
          systemPromptId: "agent-system",
          instructionsPromptId: "agent-instructions",
          modelConfigJson: JSON.stringify({
            model: "gpt-5.4",
            apiKey: "agent-gh",
          }),
        })),
      },
      pluginManager: {
        getConnectorForIntegration: vi.fn((integrationId: string) => {
          if (integrationId === "copilot-project") return projectAgent;
          if (integrationId === "redmine-int") return makeRedmine();
          return null;
        }),
      } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn(async () => ({
        clone: vi.fn(),
        push: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
        pushDirect: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
        getChangeStatus: vi.fn(),
        buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
        useChangeIdContinuity: true,
        reviewSystemLabel: "gerrit",
      }) as unknown as VcsConnector),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    const task = makeTask({ state: "AGENT_RUNNING" });
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    const context = vi.mocked(ws.runAgent).mock.calls[0]?.[1] as import("../../src/interfaces.js").TaskContext;
    expect(context.agentSession.githubToken).toBe("project-gh");
    expect(context.agentSession.copilotModel).toBe("gpt-4o");
    expect(context.systemPromptId).toBe("project-system");
    expect(context.instructionsPromptId).toBe("project-instructions");
  });

  it("project-mode runAgentCycle forwards vendor components with their local path", async () => {
    const stateStore = makeStateStore();
    const ws = makeWorkspaceRunner();
    const projectAgent = {
      name: "project-agent",
      buildContainerSpec: vi.fn(() => ({ image: "x:latest", env: {}, command: [] })),
      execute: vi.fn(),
    } as unknown as AgentAdapter;

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-1", repoKey: "root" }),
        ]),
        listProjectVendorComponents: vi.fn(async () => [{
          id: 1,
          projectId: makeProjectId("p-1"),
          sourcePath: "daemon/contrib/src/fmt/package.json",
          localPath: "fmt",
          cloneUrl: "https://github.com/fmtlib/fmt.git",
          revision: "10.2.1",
          origin: "patch_required" as const,
          createdAt: new Date(),
          updatedAt: new Date(),
        }]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: vi.fn(async () => makeAgentRecord({ integrationId: "copilot-project" })),
      },
      pluginManager: {
        getConnectorForIntegration: vi.fn((integrationId: string) => {
          if (integrationId === "copilot-project") return projectAgent;
          if (integrationId === "redmine-int") return makeRedmine();
          return null;
        }),
      } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn(async () => ({
        clone: vi.fn(),
        push: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
        pushDirect: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
        getChangeStatus: vi.fn(),
        buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
        useChangeIdContinuity: true,
        reviewSystemLabel: "gerrit",
      }) as unknown as VcsConnector),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(makeTask({ state: "AGENT_RUNNING" }));

    const context = vi.mocked(ws.runAgent).mock.calls[0]?.[1] as import("../../src/interfaces.js").TaskContext;
    expect(context.agentSession.vendorComponents).toEqual([{
      sourcePath: "daemon/contrib/src/fmt/package.json",
      localPath: "fmt",
      origin: "patch_required",
    }]);
  });

  it.each([
    {
      provider: "copilot" as const,
      config: { authMode: "pat", token: "copilot-pat" },
      assertResolved: (resolved: ResolvedAgentConfig) => {
          expect(resolved.apiKey).toBe("copilot-pat");
          expect(resolved.encryptedSessionToken).toBeUndefined();
      },
    },
    {
      provider: "claude" as const,
      config: { authMode: "api_key", apiKey: "claude-key" },
      assertResolved: (resolved: ResolvedAgentConfig) => {
        expect(resolved.apiKey).toBe("claude-key");
      },
    },
    {
      provider: "codex" as const,
      config: { authMode: "subscription", accessToken: "codex-token" },
      assertResolved: (resolved: ResolvedAgentConfig) => {
        // Codex stores its subscription credential under `accessToken`, not
        // `sessionToken`; preserve the managed envelope until the adapter
        // decrypts it at the execution boundary.
        const encryptedToken = resolved.encryptedSessionToken;
        expect(encryptedToken).toBeDefined();
        if (encryptedToken === undefined) throw new Error("Codex token was not resolved");
        expect(decryptToken(encryptedToken, "orchestrator-runtime-admin-secret")).toBe("codex-token");
      },
    },
    {
      provider: "aider" as const,
      config: { aiderBackend: "openai", aiderApiKey: "aider-key" },
      assertResolved: (resolved: ResolvedAgentConfig) => {
        expect(resolved.extra["aiderApiKey"]).toBe("aider-key");
      },
    },
    {
      provider: "gemini" as const,
      config: {
        authMode: "vertex_ai",
        apiKey: "gemini-key",
        googleCloudProject: "proj-1",
        googleCloudLocation: "us-central1",
      },
      assertResolved: (resolved: ResolvedAgentConfig) => {
        expect(resolved.apiKey).toBe("gemini-key");
        expect(resolved.extra["geminiAuthMode"]).toBe("vertex_ai");
        expect(resolved.extra["geminiGoogleCloudProject"]).toBe("proj-1");
        expect(resolved.extra["geminiGoogleCloudLocation"]).toBe("us-central1");
      },
    },
  ])("resolves encrypted $provider integration credentials for agent runtime", async ({ provider, config, assertResolved }) => {
    const adminSecret = "orchestrator-runtime-admin-secret";
    const credentialKey = provider === "copilot" ? "token" : provider === "claude" ? "apiKey" : provider === "codex" ? "accessToken" : provider === "gemini" ? "apiKey" : "aiderApiKey";
    const encryptedConfig = { ...config, [credentialKey]: encryptToken(String(config[credentialKey]), adminSecret) };
    const integration = {
      id: `${provider}-integration`,
      provider,
      name: provider,
      configJson: JSON.stringify(encryptedConfig),
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const integrationStore = {
      getIntegrations: vi.fn(async () => [integration]),
      getIntegration: vi.fn(async () => integration),
      upsertIntegration: vi.fn(),
      deleteIntegration: vi.fn(),
      countIntegrationReferences: vi.fn(async () => 0),
      setIntegrationEnabled: vi.fn(),
    };
    const pluginManager = new PluginManager(integrationStore, { adminAuthSecret: adminSecret });
    const adapter = { name: provider, buildContainerSpec: vi.fn(), execute: vi.fn() } as unknown as AgentAdapter;
    pluginManager.registerFactory(provider, () => adapter);
    await pluginManager.loadFromDatabase();
    const agent = makeAgentRecord({ integrationId: integration.id, modelConfigJson: "{}" });
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => []),
        getProjectTicketSource: vi.fn(async () => null),
        getProjectReviewConfig: vi.fn(async () => null),
        getAgentById: vi.fn(async () => agent),
      },
      pluginManager,
    };
    const orchestrator = new Orchestrator(
      { ...baseConfig(), adminAuthSecret: adminSecret },
      makeStateStore(),
      makeWorkspaceRunner(),
      undefined,
      integrationStore,
      projectMode,
    );

    const runtime = await (orchestrator as unknown as {
      resolveProjectAgentRuntime(project: ProjectRecord): Promise<{ config: ResolvedAgentConfig }>;
    }).resolveProjectAgentRuntime(makeProject());

    assertResolved(runtime.config);
  });

  it("project-mode runAgentCycle swaps in feedbackInstructionsPromptId on retry cycles", async () => {
    const stateStore = makeStateStore();
    const ws = makeWorkspaceRunner();
    const project = makeProject();
    const projectAgent = {
      name: "project-agent",
      buildContainerSpec: vi.fn(() => ({ image: "x:latest", env: {}, command: [] })),
      execute: vi.fn(),
    } as unknown as AgentAdapter;
    const agentRecord = makeAgentRecord({
      integrationId: "copilot-project",
      systemPromptId: "agent-system",
      instructionsPromptId: "instructions-default",
      feedbackInstructionsPromptId: "instructions-feedback",
    });

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-1", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: vi.fn(async () => agentRecord),
      },
      pluginManager: {
        getConnectorForIntegration: vi.fn((integrationId: string) => {
          if (integrationId === "copilot-project") return projectAgent;
          if (integrationId === "redmine-int") return makeRedmine();
          return null;
        }),
      } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn(async () => ({
        clone: vi.fn(),
        push: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
        pushDirect: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
        getChangeStatus: vi.fn(),
        buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
        useChangeIdContinuity: true,
        reviewSystemLabel: "gerrit",
      }) as unknown as VcsConnector),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    // First cycle (cycleCount=0 → cycleNumber=1): default instructions prompt.
    const firstTask = makeTask({ state: "AGENT_RUNNING", cycleCount: 0 });
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(firstTask);
    const firstContext = vi.mocked(ws.runAgent).mock.calls[0]?.[1] as import("../../src/interfaces.js").TaskContext;
    expect(firstContext.instructionsPromptId).toBe("instructions-default");

    vi.mocked(ws.runAgent).mockClear();

    // Retry cycle (cycleNumber=2): feedback instructions prompt swapped in.
    vi.mocked(stateStore.startAgentCycle).mockResolvedValueOnce(2);
    const retryTask = makeTask({ state: "AGENT_RUNNING", cycleCount: 1 });
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(retryTask);
    const retryContext = vi.mocked(ws.runAgent).mock.calls[0]?.[1] as import("../../src/interfaces.js").TaskContext;
    expect(retryContext.instructionsPromptId).toBe("instructions-feedback");
  });

  it.each(["success", "failed", "automatic retry"] as const)("restores feedback after shutdown and only resolves its original threads on success (%s)", async (result) => {
    let state: TaskState = "IN_REVIEW";
    const transitions: StateTransition[] = [];
    const stateStore = makeStateStore({
      getTask: vi.fn(async () => makeTask({ state, cycleCount: 1 })),
      transition: vi.fn(async (taskId, to, metadata = {}) => {
        const persistedMetadata: StateTransition["metadata"] = JSON.parse(JSON.stringify(metadata));
        transitions.push({ id: transitions.length + 1, taskId, fromState: state, toState: to, metadata: persistedMetadata, createdAt: new Date() });
        state = to;
        return makeTask({ taskId, state: to, cycleCount: 1 });
      }),
      getStateTransitions: vi.fn(async () => [...transitions]),
      getChangesForTask: vi.fn().mockResolvedValue([
        {
          id: "chg-1",
          taskId: makeTaskId("t-1"),
          repoKey: "root",
          changeId: "17",
          reviewUrl: "u-root",
          status: "OPEN",
          integrationId: "vcs-1",
          reviewSystem: "gerrit",
          commitIndex: 1,
          subjectHash: "abc",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]),
    });
    const ws = makeWorkspaceRunner();
    if (result === "failed") vi.mocked(ws.runAgent).mockRejectedValue(new Error("Agent failed"));
    const agentRecord = makeAgentRecord({ integrationId: "copilot-project" });
    const projectAgent = {
      name: "project-agent",
      buildContainerSpec: vi.fn(() => ({ image: "x:latest", env: {}, command: [] })),
      execute: vi.fn(),
    } as unknown as AgentAdapter;
    const connector = {
      clone: vi.fn(),
      push: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
      getChangeStatus: vi.fn().mockResolvedValue("OPEN"),
      getUnresolvedComments: vi.fn().mockResolvedValue([
        { id: "c-1", author: "reviewer", message: "Rename foo to bar", filePath: "src/a.ts", line: 12, unresolved: true, patchset: 1, updatedAt: new Date() },
      ]),
      resolveComments: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
    } as unknown as VcsConnector;
    const projectModeWith = (concurrencyTracker?: ConcurrencyTracker): ProjectModeDeps => ({
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-1", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: vi.fn(async () => agentRecord),
      },
      pluginManager: {
        getConnectorForIntegration: vi.fn((integrationId: string) => {
          if (integrationId === "copilot-project") return projectAgent;
          if (integrationId === "redmine-int") return makeRedmine();
          return null;
        }),
      } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn(async () => connector),
      ...(concurrencyTracker !== undefined ? { concurrencyTracker } : {}),
    });

    const drainingTracker = createConcurrencyTracker({ agentStore: { getAgentById: async () => agentRecord } });
    if (result === "automatic retry") {
      vi.mocked(ws.runAgent).mockImplementationOnce(async () => {
        drainingTracker.beginDrain();
        return { status: "failed", modifiedFiles: [], summary: "Agent failed", agentLogs: "", metadata: {} };
      });
    } else {
      drainingTracker.beginDrain();
    }
    const beforeShutdown = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectModeWith(drainingTracker));
    await beforeShutdown.handleReviewEvent(makeExternalChangeId("17"), makeTaskId("t-1"));

    expect(state).toBe("RETRY_CYCLE");
    expect(ws.runAgent).toHaveBeenCalledTimes(result === "automatic retry" ? 1 : 0);
    expect(connector.resolveComments).not.toHaveBeenCalled();

    const afterRestart = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectModeWith());
    await afterRestart.resumeStalledCodeGenTask(makeTaskId("t-1"));

    const context = vi.mocked(ws.runAgent).mock.calls.at(-1)?.[1];
    expect(ws.runAgent).toHaveBeenCalledTimes(result === "automatic retry" ? 2 : 1);
    if (!context) throw new Error("Missing resumed agent context");
    expect(context.priorFeedback).toEqual([
      expect.objectContaining({ source: "review_comment", content: "[root] Rename foo to bar" }),
    ]);
    if (result !== "failed") {
      expect(state).toBe("IN_REVIEW");
      expect(connector.resolveComments).toHaveBeenCalledExactlyOnceWith("17", [
        expect.objectContaining({ id: "c-1", filePath: "src/a.ts", line: 12, updatedAt: expect.any(Date) }),
      ]);
    } else {
      expect(connector.resolveComments).not.toHaveBeenCalled();
    }
  });

  it("project-mode runAgentCycle records NO_CHANGE for a clean repo (best-effort)", async () => {
    const stateStore = makeStateStore();
    const ws = makeWorkspaceRunner();
    const project = makeProject();
    const targets = [
      makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
      makePushTarget({ id: 2, commitOrder: 2, localPath: "libs/core", integrationId: "vcs-core", repoKey: "core" }),
    ];
    const vcsRoot: VcsConnector = {
      clone: vi.fn(),
      push: vi.fn(),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
    } as unknown as VcsConnector;

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => targets),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
        if (id === "redmine-int") return makeRedmine();
        return null;
      }) },
      resolveVcsForIntegration: vi.fn(async (id: string) => (id === "vcs-root" ? vcsRoot : null)),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    // First target has 1 commit ahead of origin (push needed), second has 0 (NO_CHANGE).
    let call = 0;
    (ws.execGitInVolume as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      call++;
      return call === 1 ? "1\n" : "0\n";
    });

    const task = makeTask({ state: "AGENT_RUNNING" });
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    expect(stateStore.saveChangePerRepository).toHaveBeenCalledWith(
      task.taskId,
      "core",
      "",
      "",
      "NO_CHANGE",
      "vcs-core",
      "none",
      0,
      ""
    );
  });

  it("project-mode runAgentCycle pushes a repo whose working tree is clean but has commits ahead of origin", async () => {
    // Regression: git status --porcelain returns "" after the agent commits its work,
    // but there are local commits ahead of origin that must still be pushed.
    const stateStore = makeStateStore();
    const ws = makeWorkspaceRunner();
    const project = makeProject();
    const targets = [
      makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
    ];
    const vcsRoot: VcsConnector = {
      clone: vi.fn(),
      push: vi.fn(),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Iroot", url: "u-root", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
    } as unknown as VcsConnector;

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => targets),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
        if (id === "redmine-int") return makeRedmine();
        return null;
      }) },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    // Agent committed its work: 1 commit ahead of origin, working tree clean.
    (ws.execGitInVolume as ReturnType<typeof vi.fn>).mockResolvedValue("1\n");

    const task = makeTask({ state: "AGENT_RUNNING" });
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    // Must have pushed, not recorded NO_CHANGE
    expect(vcsRoot.pushDirect).toHaveBeenCalled();
    // Change-Id comes from agentResult.commits[0] ("Iabc"), commitIndex fixed to 0
    expect(stateStore.saveChangePerRepository).toHaveBeenCalledWith(
      task.taskId,
      "root",
      "Iabc",
      "u-root",
      "OPEN",
      "vcs-root",
      "gerrit",
      0,
      expect.any(String)
    );
  });

  it("project-mode runAgentCycle transitions to FAILED when all push targets fail (email auth error)", async () => {
    const stateStore = makeStateStore();
    const ws = makeWorkspaceRunner();
    const project = makeProject();
    const targets = [
      makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
    ];
    const pushError = new Error(
      "remote: ERROR: commit abc123: email address ve@local is not registered"
    );
    const vcsRoot: VcsConnector = {
      clone: vi.fn(),
      push: vi.fn(),
      pushDirect: vi.fn().mockRejectedValue(pushError),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-task-id" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
    } as unknown as VcsConnector;

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => targets),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: {
        getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
          if (id === "redmine-int") return makeRedmine();
          return null;
        }),
      },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);
    (ws.execGitInVolume as ReturnType<typeof vi.fn>).mockResolvedValue("1\n");

    const task = makeTask({ state: "AGENT_RUNNING" });
    // Call runWorkflow so the full error-handling path (handleFatalError) is exercised.
    await (orch as unknown as { runWorkflow: (t: Task) => Promise<void> }).runWorkflow(task);

    // Task must have been transitioned to FAILED, not IN_REVIEW.
    const transitionCalls = vi.mocked(stateStore.transition).mock.calls.map((c) => c[1]);
    expect(transitionCalls).toContain("FAILED");
    expect(transitionCalls).not.toContain("IN_REVIEW");
    expect(stateStore.saveAgentCycle).toHaveBeenLastCalledWith(
      task.taskId,
      1,
      expect.objectContaining({
        status: "failed",
        summary: expect.stringContaining("email address ve@local is not registered"),
      }),
    );
  });

  it("project-mode review polling resolves per-repo change connectors with the repo binding", async () => {
    const task = makeTask({ state: "IN_REVIEW" });
    const stateStore = makeStateStore({
      getChangesForTask: vi.fn().mockResolvedValue([
        {
          id: "chg-1",
          taskId: task.taskId,
          repoKey: "group/platform",
          changeId: "17",
          reviewUrl: "https://gitlab.local/group/platform/-/merge_requests/17",
          status: "OPEN",
          integrationId: "gitlab-int",
          reviewSystem: "gitlab",
          commitIndex: 1,
          subjectHash: "abc",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]),
      transition: vi.fn()
        .mockResolvedValueOnce(makeTask({ state: "FEEDBACK_PROCESSING" }))
        .mockResolvedValueOnce(makeTask({ state: "IN_REVIEW" })),
    });
    const reviewConnector = {
      clone: vi.fn(),
      push: vi.fn(),
      getChangeStatus: vi.fn().mockResolvedValue("OPEN"),
      getUnresolvedComments: vi.fn().mockResolvedValue([]),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "feature-task", topic: undefined }),
      useChangeIdContinuity: false,
      reviewSystemLabel: "gitlab",
    } as unknown as VcsConnector;

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => []),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn(() => null) } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn(async () => reviewConnector),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, makeWorkspaceRunner(), undefined, undefined, projectMode);

    await (orch as unknown as { checkReviewProgress: (task: Task) => Promise<void> }).checkReviewProgress(task);

    expect(projectMode.resolveVcsForIntegration).toHaveBeenCalledWith("gitlab-int", {
      repoKey: "group/platform",
    });
    expect(reviewConnector.getChangeStatus).toHaveBeenCalledWith("17");
  });

  it("resolves a REVIEW_WATCHING review connector for the repository in the change id", async () => {
    const task = makeTask({
      state: "REVIEW_WATCHING",
      taskType: "code-review",
      ticketSourceLabel: "github:github-int",
      externalChangeId: makeExternalChangeId("octocat/hello-world#42"),
    });
    const stateStore = makeStateStore({
      getTask: vi.fn().mockResolvedValue(task),
      transition: vi.fn().mockResolvedValue(makeTask({ ...task, state: "REVIEW_DONE" })),
    });
    const reviewConnector = {
      getChangeStatus: vi.fn().mockResolvedValue("MERGED"),
    } as unknown as import("../../src/interfaces.js").ReviewConnector;
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject({ type: "review" })),
        listProjectPushTargets: vi.fn(async () => []),
        getProjectTicketSource: vi.fn().mockResolvedValue(null),
        getProjectReviewConfig: vi.fn().mockResolvedValue({
          integrationId: "github-int",
          repos: ["octocat/other-repo", "octocat/hello-world"],
        }),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: {
        getConnectorForCapability: vi.fn().mockReturnValue(null),
        getConnectorForIntegration: vi.fn().mockReturnValue(null),
        createConnectorForCapability: vi.fn().mockImplementation(
          async (_integrationId: string, _capability: string, context?: { repoKey?: string }) =>
            context?.repoKey === "octocat/hello-world" ? reviewConnector : null
        ),
      },
    };

    const orch = new Orchestrator(baseConfig(), stateStore, makeWorkspaceRunner(), undefined, undefined, projectMode);

    await orch.checkReviewWatchingTask(task.taskId);

    expect(projectMode.pluginManager.createConnectorForCapability).toHaveBeenCalledWith(
      "github-int",
      "code_review",
      { repoKey: "octocat/hello-world" }
    );
    expect(reviewConnector.getChangeStatus).toHaveBeenCalledWith("octocat/hello-world#42");
    expect(stateStore.transition).toHaveBeenCalledWith(task.taskId, "REVIEW_DONE");
  });

  it("keeps REVIEW_WATCHING polling active when project reconfiguration replaces its review integration", async () => {
    const task = makeTask({
      state: "REVIEW_WATCHING",
      taskType: "code-review",
      ticketSourceLabel: "github:github-old",
      externalChangeId: makeExternalChangeId("octocat/hello-world#42"),
    });
    const stateStore = makeStateStore({ getTask: vi.fn().mockResolvedValue(task) });
    const createConnectorForCapability = vi.fn().mockResolvedValue({
      getChangeStatus: vi.fn().mockResolvedValue("OPEN"),
    });
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject({ type: "review" })),
        listProjectPushTargets: vi.fn(async () => []),
        getProjectTicketSource: vi.fn().mockResolvedValue(null),
        getProjectReviewConfig: vi.fn().mockResolvedValue({
          integrationId: "github-new",
          repos: ["octocat/hello-world"],
        }),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: {
        getConnectorForCapability: vi.fn().mockReturnValue(null),
        getConnectorForIntegration: vi.fn().mockReturnValue(null),
        createConnectorForCapability,
      },
    };
    const orch = new Orchestrator(baseConfig(), stateStore, makeWorkspaceRunner(), undefined, undefined, projectMode);

    await orch.checkReviewWatchingTask(task.taskId);

    expect(projectMode.pluginManager.createConnectorForCapability).toHaveBeenCalledWith(
      "github-new",
      "code_review",
      { repoKey: "octocat/hello-world" },
    );
    expect(createConnectorForCapability).toHaveBeenCalledOnce();
    expect(stateStore.setFailureReason).not.toHaveBeenCalled();
    expect(stateStore.transition).not.toHaveBeenCalledWith(
      task.taskId,
      "REVIEW_FAILED",
      expect.anything(),
      "REVIEW_WATCHING",
    );
  });

  it("abandons a REVIEW_WATCHING task when the bound change is closed without merging", async () => {
    const task = makeTask({
      state: "REVIEW_WATCHING",
      taskType: "code-review",
      ticketSourceLabel: "github:github-int",
      externalChangeId: makeExternalChangeId("octocat/hello-world#42"),
    });
    const setFailureReason = vi.fn();
    const abandonTask = vi.fn().mockResolvedValue(makeTask({ ...task, state: "ABANDONED" }));
    const stateStore = makeStateStore({
      getTask: vi.fn().mockResolvedValue(task),
      setFailureReason,
      transition: vi.fn(async (taskId, state) => {
        validateTransition(task.state, state);
        return makeTask({ taskId, state });
      }),
      abandonTask,
    });
    const reviewConnector = {
      getChangeStatus: vi.fn().mockResolvedValue("ABANDONED"),
    } as unknown as import("../../src/interfaces.js").ReviewConnector;
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject({ type: "review" })),
        listProjectPushTargets: vi.fn(async () => []),
        getProjectTicketSource: vi.fn().mockResolvedValue(null),
        getProjectReviewConfig: vi.fn().mockResolvedValue({
          integrationId: "github-int",
          repos: ["octocat/hello-world"],
        }),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: {
        getConnectorForCapability: vi.fn().mockReturnValue(null),
        getConnectorForIntegration: vi.fn().mockReturnValue(null),
        createConnectorForCapability: vi.fn().mockResolvedValue(reviewConnector),
      },
    };

    const orch = new Orchestrator(baseConfig(), stateStore, makeWorkspaceRunner(), undefined, undefined, projectMode);

    await orch.checkReviewWatchingTask(task.taskId);

    expect(setFailureReason).toHaveBeenCalledWith(
      task.taskId,
      "change was abandoned externally (poll)"
    );
    expect(abandonTask).toHaveBeenCalledWith(task.taskId);
    expect(stateStore.transition).not.toHaveBeenCalledWith(task.taskId, "ABANDONED");
  });

  it("ignores a CI build-failure comment when reactToCiFailures is off (default) — no retry cycle", async () => {
    const task = makeTask({ state: "IN_REVIEW" });
    const stateStore = makeStateStore({
      getChangesForTask: vi.fn().mockResolvedValue([
        {
          id: "chg-1",
          taskId: task.taskId,
          repoKey: "group/platform",
          changeId: "17",
          reviewUrl: "https://gitlab.local/group/platform/-/merge_requests/17",
          status: "OPEN",
          integrationId: "gitlab-int",
          reviewSystem: "gitlab",
          commitIndex: 1,
          subjectHash: "abc",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]),
      transition: vi.fn()
        .mockResolvedValueOnce(makeTask({ state: "FEEDBACK_PROCESSING" }))
        .mockResolvedValueOnce(makeTask({ state: "IN_REVIEW" })),
    });
    const reviewConnector = {
      clone: vi.fn(),
      push: vi.fn(),
      getChangeStatus: vi.fn().mockResolvedValue("OPEN"),
      getUnresolvedComments: vi.fn().mockResolvedValue([
        { id: "ci-failure-1710000000", author: "jenkins", message: "Build Failed", unresolved: true, patchset: 0, updatedAt: new Date() },
      ]),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "feature-task", topic: undefined }),
      useChangeIdContinuity: false,
      reviewSystemLabel: "gitlab",
    } as unknown as VcsConnector;

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject({ reactToCiFailures: false })),
        listProjectPushTargets: vi.fn(async () => []),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn(() => null) } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn(async () => reviewConnector),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, makeWorkspaceRunner(), undefined, undefined, projectMode);
    const runAgentCycle = vi.spyOn(orch as unknown as { runAgentCycle: (task: Task) => Promise<void> }, "runAgentCycle").mockResolvedValue(undefined);

    await (orch as unknown as { checkReviewProgress: (task: Task) => Promise<void> }).checkReviewProgress(task);

    expect(stateStore.transition).toHaveBeenCalledWith(task.taskId, "IN_REVIEW");
    expect(vi.mocked(stateStore.transition).mock.calls.map(([, state]) => state)).not.toContain("RETRY_CYCLE");
    expect(runAgentCycle).not.toHaveBeenCalled();
  });

  it("triggers a retry cycle from a CI build-failure comment when reactToCiFailures is on", async () => {
    const task = makeTask({ state: "IN_REVIEW" });
    const stateStore = makeStateStore({
      getChangesForTask: vi.fn().mockResolvedValue([
        {
          id: "chg-1",
          taskId: task.taskId,
          repoKey: "group/platform",
          changeId: "17",
          reviewUrl: "https://gitlab.local/group/platform/-/merge_requests/17",
          status: "OPEN",
          integrationId: "gitlab-int",
          reviewSystem: "gitlab",
          commitIndex: 1,
          subjectHash: "abc",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]),
      transition: vi.fn()
        .mockResolvedValueOnce(makeTask({ state: "FEEDBACK_PROCESSING" }))
        .mockResolvedValueOnce(makeTask({ state: "RETRY_CYCLE" })),
      getTask: vi.fn().mockResolvedValue(makeTask({ state: "IN_REVIEW" })),
    });
    const reviewConnector = {
      clone: vi.fn(),
      push: vi.fn(),
      getChangeStatus: vi.fn().mockResolvedValue("OPEN"),
      getUnresolvedComments: vi.fn().mockResolvedValue([
        { id: "ci-failure-1710000000", author: "jenkins", message: "Build Failed", unresolved: true, patchset: 0, updatedAt: new Date() },
      ]),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "feature-task", topic: undefined }),
      useChangeIdContinuity: false,
      reviewSystemLabel: "gitlab",
    } as unknown as VcsConnector;

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject({ reactToCiFailures: true })),
        listProjectPushTargets: vi.fn(async () => []),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn(() => null) } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn(async () => reviewConnector),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, makeWorkspaceRunner(), undefined, undefined, projectMode);
    const runAgentCycle = vi.spyOn(orch as unknown as { runAgentCycle: (task: Task) => Promise<void> }, "runAgentCycle").mockResolvedValue(undefined);

    await (orch as unknown as { checkReviewProgress: (task: Task) => Promise<void> }).checkReviewProgress(task);

    expect(stateStore.transition).toHaveBeenCalledWith(task.taskId, "RETRY_CYCLE", expect.objectContaining({
      feedback: [expect.objectContaining({ source: "ci_failure", content: expect.stringContaining("Build Failed") })],
    }));
    expect(runAgentCycle).toHaveBeenCalled();
  });

  it("project-mode review polling skips a repo when repo-bound connector resolution fails", async () => {
    const task = makeTask({ state: "IN_REVIEW" });
    const stateStore = makeStateStore({
      getChangesForTask: vi.fn().mockResolvedValue([
        {
          id: "chg-1",
          taskId: task.taskId,
          repoKey: "group/platform",
          changeId: "17",
          reviewUrl: "https://gitlab.local/group/platform/-/merge_requests/17",
          status: "OPEN",
          integrationId: "gitlab-int",
          reviewSystem: "gitlab",
          commitIndex: 1,
          subjectHash: "abc",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]),
      transition: vi.fn()
        .mockResolvedValueOnce(makeTask({ state: "FEEDBACK_PROCESSING" }))
        .mockResolvedValueOnce(makeTask({ state: "IN_REVIEW" })),
    });

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => []),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn(() => null) } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn(async () => {
        throw new Error("factory unavailable");
      }),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, makeWorkspaceRunner(), undefined, undefined, projectMode);

    await expect((orch as unknown as { checkReviewProgress: (task: Task) => Promise<void> }).checkReviewProgress(task)).resolves.toBeUndefined();

    expect(projectMode.resolveVcsForIntegration).toHaveBeenCalledWith("gitlab-int", {
      repoKey: "group/platform",
    });
    expect(stateStore.transition).toHaveBeenCalledWith(task.taskId, "FEEDBACK_PROCESSING");
    expect(stateStore.transition).toHaveBeenCalledWith(task.taskId, "IN_REVIEW");
  });

  it("project-mode review polling keeps comment resolution non-fatal when repo-bound connector resolution fails", async () => {
    const task = makeTask({ state: "IN_REVIEW" });
    const processedComment = {
      id: "note-1",
      author: "reviewer",
      content: "Please fix this",
      createdAt: new Date().toISOString(),
      filePath: "group/platform/src/app.ts",
    };
    const stateStore = makeStateStore({
      getChangesForTask: vi.fn().mockResolvedValue([
        {
          id: "chg-1",
          taskId: task.taskId,
          repoKey: "group/platform",
          changeId: "17",
          reviewUrl: "https://gitlab.local/group/platform/-/merge_requests/17",
          status: "OPEN",
          integrationId: "gitlab-int",
          reviewSystem: "gitlab",
          commitIndex: 1,
          subjectHash: "abc",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]),
      transition: vi.fn()
        .mockResolvedValueOnce(makeTask({ state: "FEEDBACK_PROCESSING" }))
        .mockResolvedValueOnce(makeTask({ state: "RETRY_CYCLE" })),
      getTask: vi.fn().mockResolvedValue(makeTask({ state: "IN_REVIEW" })),
    });
    const reviewConnector = {
      clone: vi.fn(),
      push: vi.fn(),
      getChangeStatus: vi.fn().mockResolvedValue("OPEN"),
      getUnresolvedComments: vi.fn().mockResolvedValue([processedComment]),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "feature-task", topic: undefined }),
      useChangeIdContinuity: false,
      reviewSystemLabel: "gitlab",
    } as unknown as VcsConnector;

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => []),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn(() => null) } as unknown as ProjectModeDeps["pluginManager"],
      resolveVcsForIntegration: vi.fn()
        .mockResolvedValueOnce(reviewConnector)
        .mockRejectedValueOnce(new Error("factory unavailable")),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, makeWorkspaceRunner(), undefined, undefined, projectMode);
    vi.spyOn(orch as unknown as { runAgentCycle: (task: Task) => Promise<void> }, "runAgentCycle").mockResolvedValue(undefined);
    vi.spyOn(
      (orch as unknown as { feedbackProcessor: { extractNewFeedback: (taskId: Task["taskId"], changeId: string, comments: unknown[]) => Promise<[unknown[], typeof processedComment[]]> } }).feedbackProcessor,
      "extractNewFeedback"
    ).mockResolvedValue([
      [{ id: "feedback-1", source: "review", content: "Please fix this" }],
      [processedComment],
    ]);

    await expect((orch as unknown as { checkReviewProgress: (task: Task) => Promise<void> }).checkReviewProgress(task)).resolves.toBeUndefined();

    expect(reviewConnector.getChangeStatus).toHaveBeenCalledWith("17");
    expect(stateStore.transition).toHaveBeenCalledWith(task.taskId, "RETRY_CYCLE", expect.objectContaining({
      feedback: [expect.objectContaining({ content: expect.stringContaining("Please fix this") })],
    }));
  });

  it("project-mode multi-commit push stores each commit at its correct index with its own Change-Id", async () => {
    const stateStore = makeStateStore();
    const project = makeProject();
    const targets = [
      makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
    ];
    const vcsRoot: VcsConnector = {
      clone: vi.fn(),
      push: vi.fn(),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Ilast", url: "http://gerrit/c/Ilast", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-t-1" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
    } as unknown as VcsConnector;

    // Agent created 2 commits for "root": commit[0] = Ifirst, commit[1] = Ilast (HEAD)
    const ws = makeWorkspaceRunner({
      runAgent: vi.fn().mockResolvedValue({
        status: "success",
        modifiedFiles: ["src/a.ts", "src/b.ts"],
        summary: "ok",
        agentLogs: "",
        commits: [
          { subject: "feat: first", repoKey: "root", changeId: "Ifirst", body: "", sha: "aaa", files: ["src/a.ts"] },
          { subject: "feat: second", repoKey: "root", changeId: "Ilast", body: "", sha: "bbb", files: ["src/b.ts"] },
        ],
        metadata: {},
      }),
    });

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => targets),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
        if (id === "redmine-int") return makeRedmine();
        return null;
      }) },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);
    (ws.execGitInVolume as ReturnType<typeof vi.fn>).mockResolvedValue("2\n");

    const task = makeTask({ state: "AGENT_RUNNING" });
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    // commit[0]: stored at commitIndex=0 with Ifirst (NOT the HEAD Change-Id Ilast)
    expect(stateStore.saveChangePerRepository).toHaveBeenCalledWith(
      task.taskId, "root", "Ifirst",
      expect.any(String), "OPEN", "vcs-root", "gerrit", 0, expect.any(String)
    );
    // commit[1]: stored at commitIndex=1 with Ilast
    expect(stateStore.saveChangePerRepository).toHaveBeenCalledWith(
      task.taskId, "root", "Ilast",
      "", "OPEN", "vcs-root", "gerrit", 1, expect.any(String)
    );
  });

  it("uses the project's gerritTopicOverride instead of the ticket-derived topic when set", async () => {
    const stateStore = makeStateStore();
    const project = makeProject({ gerritTopicOverride: "ve-crashfix" });
    const targets = [
      makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
    ];
    const vcsRoot: VcsConnector = {
      clone: vi.fn(),
      push: vi.fn(),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Ilast", url: "http://gerrit/c/Ilast", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-derived-topic" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
    } as unknown as VcsConnector;

    const ws = makeWorkspaceRunner({
      runAgent: vi.fn().mockResolvedValue({
        status: "success",
        modifiedFiles: ["src/a.ts"],
        summary: "ok",
        agentLogs: "",
        commits: [
          { subject: "feat: fix crash", repoKey: "root", changeId: "Ilast", body: "", sha: "aaa", files: ["src/a.ts"] },
        ],
        metadata: {},
      }),
    });

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => targets),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
        if (id === "redmine-int") return makeRedmine();
        return null;
      }) },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);
    (ws.execGitInVolume as ReturnType<typeof vi.fn>).mockResolvedValue("1\n");

    const task = makeTask({ state: "AGENT_RUNNING" });
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    expect(vcsRoot.pushDirect).toHaveBeenCalledWith(
      expect.any(String),
      "refs/for/main",
      "ve-crashfix",
      undefined
    );
  });

  it("falls back to the ticket-derived topic when gerritTopicOverride is not set", async () => {
    const stateStore = makeStateStore();
    const project = makeProject({ gerritTopicOverride: null });
    const targets = [
      makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
    ];
    const vcsRoot: VcsConnector = {
      clone: vi.fn(),
      push: vi.fn(),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Ilast", url: "http://gerrit/c/Ilast", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-derived-topic" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
    } as unknown as VcsConnector;

    const ws = makeWorkspaceRunner({
      runAgent: vi.fn().mockResolvedValue({
        status: "success",
        modifiedFiles: ["src/a.ts"],
        summary: "ok",
        agentLogs: "",
        commits: [
          { subject: "feat: fix crash", repoKey: "root", changeId: "Ilast", body: "", sha: "aaa", files: ["src/a.ts"] },
        ],
        metadata: {},
      }),
    });

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => targets),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
        if (id === "redmine-int") return makeRedmine();
        return null;
      }) },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);
    (ws.execGitInVolume as ReturnType<typeof vi.fn>).mockResolvedValue("1\n");

    const task = makeTask({ state: "AGENT_RUNNING" });
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    expect(vcsRoot.pushDirect).toHaveBeenCalledWith(
      expect.any(String),
      "refs/for/main",
      "VE-derived-topic",
      undefined
    );
  });

  it("project-mode retry cycle passes all commit Change-Ids per repo to the agent", async () => {
    // Simulate a retry: two rows stored for "root" (commitIndex 0 and 1).
    // The agent must receive both Change-Ids so it can reuse them for all commits.
    const task = makeTask({ state: "RETRY_CYCLE" });
    const stateStore = makeStateStore({
      getChangesForTask: vi.fn().mockResolvedValue([
        { repoKey: "root", changeId: "Ifirst", commitIndex: 0, status: "OPEN", integrationId: "vcs-root" },
        { repoKey: "root", changeId: "Ilast",  commitIndex: 1, status: "OPEN", integrationId: "vcs-root" },
      ]),
      transition: vi.fn(async (_id, to) => makeTask({ taskId: task.taskId, state: to })),
    });
    const vcsRoot: VcsConnector = {
      clone: vi.fn(),
      push: vi.fn(),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Inew", url: "", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
    } as unknown as VcsConnector;

    const ws = makeWorkspaceRunner();
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
        if (id === "redmine-int") return makeRedmine();
        return null;
      }) },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);
    (ws.execGitInVolume as ReturnType<typeof vi.fn>).mockResolvedValue("1\n");

    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    const context = vi.mocked(ws.runAgent).mock.calls[0]?.[1] as import("../../src/interfaces.js").TaskContext;
    // Both indices' Change-Ids must be passed as an indexed map
    expect(context.agentSession.perRepoChangeIds).toEqual({ root: { "0": "Ifirst", "1": "Ilast" } });
  });

  describe("Change-Id continuity per push target", () => {
    function connectorFor(useChangeIdContinuity: boolean): VcsConnector {
      return {
        clone: vi.fn(),
        pushDirect: vi.fn().mockResolvedValue({ changeId: "Inew", url: "", status: "OPEN" }),
        getChangeStatus: vi.fn(),
        buildPushSpec: vi.fn().mockReturnValue({ ref: useChangeIdContinuity ? "refs/for/main" : "feature/task" }),
        useChangeIdContinuity,
        reviewSystemLabel: useChangeIdContinuity ? "gerrit" : "github",
      } as unknown as VcsConnector;
    }

    async function runRetry(rootUsesContinuity: boolean): Promise<import("../../src/interfaces.js").TaskContext> {
      const task = makeTask({ state: "RETRY_CYCLE", externalChangeId: null });
      const hostedKey = rootUsesContinuity ? "owner/sub" : "owner/root";
      const gerritKey = rootUsesContinuity ? "gerrit/root" : "gerrit/sub";
      const stateStore = makeStateStore({
        getChangesForTask: vi.fn().mockResolvedValue([
          { repoKey: gerritKey, changeId: "Igerrit", commitIndex: 0, status: "OPEN", integrationId: "gerrit-int" },
          { repoKey: hostedKey, changeId: "42", commitIndex: 0, status: "OPEN", integrationId: "github-int" },
        ]),
        transition: vi.fn(async (_id, to) => makeTask({ taskId: task.taskId, state: to })),
      });
      const ws = makeWorkspaceRunner();
      const projectMode: ProjectModeDeps = {
        projectStore: {
          getProjectById: vi.fn(async () => makeProject()),
          listProjectPushTargets: vi.fn(async () => [
            makePushTarget({
              id: 1, commitOrder: 1, localPath: ".",
              integrationId: rootUsesContinuity ? "gerrit-int" : "github-int",
              repoKey: rootUsesContinuity ? gerritKey : hostedKey,
            }),
            makePushTarget({
              id: 2, commitOrder: 2, localPath: "sub",
              integrationId: rootUsesContinuity ? "github-int" : "gerrit-int",
              repoKey: rootUsesContinuity ? hostedKey : gerritKey,
            }),
          ]),
          getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
          getProjectReviewConfig: vi.fn().mockResolvedValue(null),
          getAgentById: makeProjectAgentLookup(),
        },
        pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) =>
          id === "redmine-int" ? makeRedmine() : null) },
        resolveVcsForIntegration: vi.fn(async (integrationId: string) => connectorFor(integrationId === "gerrit-int")),
      };
      const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);
      (ws.execGitInVolume as ReturnType<typeof vi.fn>).mockResolvedValue("1\n");

      await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

      return vi.mocked(ws.runAgent).mock.calls[0]?.[1] as import("../../src/interfaces.js").TaskContext;
    }

    it("never offers a hosted sub-repository's native PR/MR number as a Gerrit trailer", async () => {
      const context = await runRetry(true);

      expect(context.agentSession.perRepoChangeIds).toEqual({ "gerrit/root": "Igerrit" });
    });

    it("keeps a Gerrit sub-repository's Change-Id under a hosted root", async () => {
      const context = await runRetry(false);

      expect(context.agentSession.perRepoChangeIds).toEqual({ "gerrit/sub": "Igerrit" });
      expect(context.agentSession.existingChangeId).toBeUndefined();
    });
  });

  it("retry cycle checks out existing patchset via applyPriorPatchset", async () => {
    const task = makeTask({
      state: "AGENT_RUNNING",
      cycleCount: 1, // second cycle
      projectId: makeProjectId("p-1"),
    });

    const stateStore = makeStateStore({
      getChangesForTask: vi.fn().mockResolvedValue([
        { id: "t-1:root:0", taskId: "t-1", repoKey: "root", changeId: "Iabc123", reviewUrl: "", status: "OPEN", integrationId: "vcs-root", reviewSystem: "gerrit", commitIndex: 0, subjectHash: "", createdAt: new Date(), updatedAt: new Date() },
      ]),
      startAgentCycle: vi.fn().mockResolvedValue(2),
    });

    const resolvePatchsetOptions = vi.fn().mockResolvedValue({
      vcsBaseUrl: "",
      revisionNumber: 12345,
      patchset: 2,
      sshKeyPath: "/keys/id",
      sshHost: "gerrit.example.com",
      sshPort: 29418,
      sshUser: "ve",
    });

    const vcsRoot = {
      clone: vi.fn(),
      push: vi.fn(),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Iabc123", url: "", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
      resolvePatchsetOptions,
    } as unknown as VcsConnector;

    const applyPriorPatchset = vi.fn().mockResolvedValue(undefined);
    const ws = makeWorkspaceRunner({
      applyPriorPatchset,
    });

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
        if (id === "redmine-int") return makeRedmine();
        return null;
      }) },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    // Should have resolved the patchset options from the stored Change-Id
    expect(resolvePatchsetOptions).toHaveBeenCalledWith("Iabc123");
    // Should have applied the patchset
    expect(applyPriorPatchset).toHaveBeenCalledWith(
      expect.objectContaining({ containerId: "c1" }),
      expect.objectContaining({ revisionNumber: 12345, patchset: 2 }),
    );
  });

  it("patchset checkout failure falls back gracefully", async () => {
    const task = makeTask({
      state: "AGENT_RUNNING",
      cycleCount: 1,
      projectId: makeProjectId("p-1"),
    });

    const stateStore = makeStateStore({
      getChangesForTask: vi.fn().mockResolvedValue([
        { id: "t-1:root:0", taskId: "t-1", repoKey: "root", changeId: "Iabc123", reviewUrl: "", status: "OPEN", integrationId: "vcs-root", reviewSystem: "gerrit", commitIndex: 0, subjectHash: "", createdAt: new Date(), updatedAt: new Date() },
      ]),
      startAgentCycle: vi.fn().mockResolvedValue(2),
    });

    const resolvePatchsetOptions = vi.fn().mockRejectedValue(new Error("SSH connection failed"));

    const vcsRoot = {
      clone: vi.fn(),
      push: vi.fn(),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Iabc123", url: "", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
      resolvePatchsetOptions,
    } as unknown as VcsConnector;

    const ws = makeWorkspaceRunner({
      applyPriorPatchset: vi.fn(),
    });

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
        if (id === "redmine-int") return makeRedmine();
        return null;
      }) },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    // Agent should still run (graceful fallback)
    expect(ws.runAgent).toHaveBeenCalled();
  });

  it("first cycle (cycleNumber=1) does not attempt patchset checkout", async () => {
    const task = makeTask({
      state: "AGENT_RUNNING",
      cycleCount: 0, // first cycle
      projectId: makeProjectId("p-1"),
    });

    const stateStore = makeStateStore();

    const resolvePatchsetOptions = vi.fn();

    const vcsRoot = {
      clone: vi.fn(),
      push: vi.fn(),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Inew", url: "", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
      resolvePatchsetOptions,
    } as unknown as VcsConnector;

    const ws = makeWorkspaceRunner();

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
        if (id === "redmine-int") return makeRedmine();
        return null;
      }) },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    // resolvePatchsetOptions should NOT be called on first cycle
    expect(resolvePatchsetOptions).not.toHaveBeenCalled();
    // hasPriorPatchset must be false on first cycle
    const ctx = vi.mocked(ws.runAgent).mock.calls[0]?.[1] as import("../../src/interfaces.js").TaskContext;
    expect(ctx.hasPriorPatchset).toBeFalsy();
  });

  it("hasPriorPatchset is true in context when patchset was applied", async () => {
    const task = makeTask({
      state: "AGENT_RUNNING",
      cycleCount: 1, // second cycle → cycleNumber = 2
      projectId: makeProjectId("p-1"),
    });

    const stateStore = makeStateStore({
      getChangesForTask: vi.fn().mockResolvedValue([
        { id: "t-1:root:0", taskId: "t-1", repoKey: "root", changeId: "Iabc123", reviewUrl: "", status: "OPEN", integrationId: "vcs-root", reviewSystem: "gerrit", commitIndex: 0, subjectHash: "", createdAt: new Date(), updatedAt: new Date() },
      ]),
      startAgentCycle: vi.fn().mockResolvedValue(2),
    });

    const resolvePatchsetOptions = vi.fn().mockResolvedValue({
      vcsBaseUrl: "",
      revisionNumber: 5,
      patchset: 1,
      sshKeyPath: "/keys/id",
      sshHost: "gerrit.example.com",
      sshPort: 29418,
      sshUser: "ve",
    });

    const vcsRoot = {
      clone: vi.fn(),
      push: vi.fn(),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Iabc123", url: "", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
      resolvePatchsetOptions,
    } as unknown as VcsConnector;

    const ws = makeWorkspaceRunner({ applyPriorPatchset: vi.fn().mockResolvedValue(undefined) });

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
        if (id === "redmine-int") return makeRedmine();
        return null;
      }) },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    const ctx = vi.mocked(ws.runAgent).mock.calls[0]?.[1] as import("../../src/interfaces.js").TaskContext;
    expect(ctx.hasPriorPatchset).toBe(true);
  });

  it("hasPriorPatchset is false when patchset checkout fails", async () => {
    const task = makeTask({
      state: "AGENT_RUNNING",
      cycleCount: 1,
      projectId: makeProjectId("p-1"),
    });

    const stateStore = makeStateStore({
      getChangesForTask: vi.fn().mockResolvedValue([
        { id: "t-1:root:0", taskId: "t-1", repoKey: "root", changeId: "Iabc123", reviewUrl: "", status: "OPEN", integrationId: "vcs-root", reviewSystem: "gerrit", commitIndex: 0, subjectHash: "", createdAt: new Date(), updatedAt: new Date() },
      ]),
      startAgentCycle: vi.fn().mockResolvedValue(2),
    });

    const vcsRoot = {
      clone: vi.fn(),
      push: vi.fn(),
      pushDirect: vi.fn().mockResolvedValue({ changeId: "Iabc123", url: "", status: "OPEN" }),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
      resolvePatchsetOptions: vi.fn().mockRejectedValue(new Error("network error")),
    } as unknown as VcsConnector;

    const ws = makeWorkspaceRunner({ applyPriorPatchset: vi.fn() });

    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => makeProject()),
        listProjectPushTargets: vi.fn(async () => [
          makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
        ]),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockImplementation((id: string) => {
        if (id === "redmine-int") return makeRedmine();
        return null;
      }) },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    const ctx = vi.mocked(ws.runAgent).mock.calls[0]?.[1] as import("../../src/interfaces.js").TaskContext;
    expect(ctx.hasPriorPatchset).toBe(false);
  });

  it("runAgentCycle discards result when task is deleted while agent is running", async () => {
    // Regression: if the task is abandoned via webhook and then hard-deleted
    // while the agent container is still running, saveAgentCycle would hit an
    // FK constraint error.  The guard re-reads the task from the DB and bails.
    const task = makeTask({ state: "AGENT_RUNNING" });
    const stateStore = makeStateStore({
      // Post-agent guard: task was deleted.
      getTask: vi.fn().mockResolvedValue(null),
    });
    const ws = makeWorkspaceRunner();
    const project = makeProject();
    const targets = [
      makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
    ];
    const vcsRoot: VcsConnector = {
      clone: vi.fn(),
      push: vi.fn().mockResolvedValue({ changeId: "Iabc", url: "u", status: "OPEN" }),
      pushDirect: vi.fn(),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-t-1" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
    } as unknown as VcsConnector;
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => targets),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockReturnValue(makeRedmine()) },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    // Should not throw — the guard catches the deleted-task scenario
    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    // The running row was published before execution; deleting the task removes
    // it through the database cascade, so no final write is attempted.
    expect(stateStore.startAgentCycle).toHaveBeenCalledOnce();
    expect(stateStore.startAgentCycle).toHaveBeenCalledWith(
      task.taskId,
      expect.objectContaining({ status: "running" }),
    );
    expect(stateStore.saveAgentCycle).not.toHaveBeenCalled();
    // Only the initial AGENT_RUNNING transition should have been called, not IN_REVIEW
    const transitionArgs = vi.mocked(stateStore.transition).mock.calls.map((c) => c[1]);
    expect(transitionArgs).toContain("AGENT_RUNNING");
    expect(transitionArgs).not.toContain("IN_REVIEW");
  });

  it("runAgentCycle discards result when task reached terminal state while agent is running", async () => {
    const task = makeTask({ state: "AGENT_RUNNING" });
    const stateStore = makeStateStore({
      // Post-agent guard: task now in ABANDONED terminal state.
      getTask: vi.fn().mockResolvedValue(makeTask({ state: "ABANDONED" })),
    });
    const ws = makeWorkspaceRunner();
    const project = makeProject();
    const targets = [
      makePushTarget({ id: 1, commitOrder: 1, localPath: ".", integrationId: "vcs-root", repoKey: "root" }),
    ];
    const vcsRoot: VcsConnector = {
      clone: vi.fn(),
      push: vi.fn().mockResolvedValue({ changeId: "Iabc", url: "u", status: "OPEN" }),
      pushDirect: vi.fn(),
      getChangeStatus: vi.fn(),
      buildPushSpec: vi.fn().mockReturnValue({ ref: "refs/for/main", topic: "VE-t-1" }),
      useChangeIdContinuity: true,
      reviewSystemLabel: "gerrit",
    } as unknown as VcsConnector;
    const projectMode: ProjectModeDeps = {
      projectStore: {
        getProjectById: vi.fn(async () => project),
        listProjectPushTargets: vi.fn(async () => targets),
        getProjectTicketSource: vi.fn().mockResolvedValue({ integrationId: "redmine-int" }),
        getProjectReviewConfig: vi.fn().mockResolvedValue(null),
        getAgentById: makeProjectAgentLookup(),
      },
      pluginManager: { getConnectorForIntegration: vi.fn().mockReturnValue(makeRedmine()) },
      resolveVcsForIntegration: vi.fn(async () => vcsRoot),
    };

    const orch = new Orchestrator(baseConfig(), stateStore, ws, undefined, undefined, projectMode);

    await (orch as unknown as { runAgentCycle: (t: Task) => Promise<void> }).runAgentCycle(task);

    expect(stateStore.saveAgentCycle).toHaveBeenLastCalledWith(
      task.taskId,
      1,
      expect.objectContaining({
        status: "failed",
        summary: "Agent result discarded because task reached ABANDONED",
      }),
    );
    const transitionArgs2 = vi.mocked(stateStore.transition).mock.calls.map((c) => c[1]);
    expect(transitionArgs2).toContain("AGENT_RUNNING");
    expect(transitionArgs2).not.toContain("IN_REVIEW");
  });
});
