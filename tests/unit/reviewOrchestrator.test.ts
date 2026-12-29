import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  ReviewOrchestrator,
  buildReviewSystemPrompt,
} from "../../src/review/reviewOrchestrator.js";
import { TaskLifecycleCoordinator } from "../../src/orchestrator/taskLifecycleCoordinator.js";
import { ConcurrencyDrainError } from "../../src/orchestrator/concurrencyTracker.js";
import { AgentWorkerProtocolError } from "../../src/workspace/agentWorkerProtocol.js";
import { computeCommentHash, computeThreadReplyHash } from "../../src/review/commentHash.js";
import { computeCycleCost } from "../../src/agents/cycleCost.js";
import { renderReviewOverview } from "../../src/review/reviewOverview.js";
import {
  makeExternalChangeId,
  makeProjectId,
  makeTaskId,
  makeTicketId,
  type AgentAdapter,
  type AgentResult,
  type ProjectRecord,
  type ReviewChangeDetails,
  type ReviewChangeDiff,
  type ReviewDiscussionThread,
  type ReviewOverviewPublication,
  type ReviewProvider,
  type Task,
  type TaskState,
  type WorkspaceRunner,
  type PatchsetCheckoutOptions,
} from "../../src/interfaces.js";

const CHANGE_ID = makeExternalChangeId("p~master~Iabc");
type ReviewOrchestratorDepsOverride = Partial<import("../../src/review/reviewOrchestrator.js").ReviewOrchestratorDeps>;

describe("buildReviewSystemPrompt", () => {
  it("keeps the output contract out of MCP-native agent prompts", () => {
    expect(buildReviewSystemPrompt("Review policy", "gerrit", "copilot")).toBe("Review policy");
    expect(buildReviewSystemPrompt("Review policy", "gerrit", "claude")).toBe("Review policy");
    expect(buildReviewSystemPrompt("Review policy", "gerrit", "codex")).toBe("Review policy");
    expect(buildReviewSystemPrompt("Review policy", "gerrit", "gemini")).toBe("Review policy");
  });

  it("retains the text contract for Aider", () => {
    expect(buildReviewSystemPrompt("Review policy", "gerrit", "aider"))
      .toContain("REVIEW_RESULT_START");
  });
});

const PATCHSET_OPTIONS: Omit<PatchsetCheckoutOptions, "revisionNumber" | "patchset"> = {
  vcsBaseUrl: "ssh://admin@gerrit.test:29418",
  sshHost: "gerrit.test",
  sshPort: 29418,
  sshUser: "admin",
  sshKeyPath: "/path/to/key",
};

const GERRIT_SSH_BASE = "ssh://admin@gerrit.test:29418";

function makeDetails(overrides: Partial<ReviewChangeDetails> = {}): ReviewChangeDetails {
  return {
    changeId: CHANGE_ID,
    changeNumber: 42,
    subject: "Add foo",
    description: "details",
    ownerAccountId: "100",
    currentPatchset: 2,
    status: "OPEN",
    project: "p",
    targetBranch: "main",
    url: "http://gerrit.test/c/42",
    ...overrides,
  };
}

function makeDiff(overrides: Partial<ReviewChangeDiff> = {}): ReviewChangeDiff {
  return {
    changeId: CHANGE_ID,
    patchset: 2,
    files: [{ path: "src/a.ts", status: "modified", patch: "+x" }],
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    taskId: makeTaskId("review-42-abcd"),
    ticketId: makeTicketId("gerrit:42"),
    ticketSourceLabel: "gerrit",
    ticketTitle: "Add foo",
    ticketDescription: "",
    state: "REVIEW_PENDING",
    taskType: "code-review",
    externalChangeId: CHANGE_ID,
    currentPatchset: 2,
    reviewedPatchset: null,
    cycleCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    failureReason: null,
    ticketUrl: null,
    reviewUrl: "http://gerrit.test/c/42",
    projectId: makeProjectId("proj-1"),
    displayId: null,
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: makeProjectId("proj-1"),
    name: "Test Project",
    type: "coding" as import("../../src/interfaces.js").ProjectType,
    agentId: "agent-1" as import("../../src/interfaces.js").AgentId,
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
    ...overrides,
  };
}

const GOOD_RAW_OUTPUT = [
  "REVIEW_RESULT_START",
  JSON.stringify({
    comments: [{ file: "src/a.ts", line: 1, message: "Bug", severity: "error" }],
    summary: "blocking",
    vote: -1,
    replies: [],
  }),
  "REVIEW_RESULT_END",
].join("\n");

function hostedOutput(
  comments: Array<{ file: string; line: number; message: string; severity: string }>,
  assessments: Array<{ findingId: number; status: string; evidence: string }> = [],
): string {
  return [
    "REVIEW_RESULT_START",
    JSON.stringify({
      comments,
      summary: "Review summary",
      changeOverview: "Adds validation to the request path.",
      requiredAction: "Guard missing input.",
      priorFindingAssessments: assessments,
      reviewAction: "REQUEST_CHANGES",
      replies: [],
    }),
    "REVIEW_RESULT_END",
  ].join("\n");
}

function makeWorkspaceRunner(rawOutput = GOOD_RAW_OUTPUT) {
  const handle = {
    taskId: makeTaskId("review-42-abcd"),
    containerId: "",
    hostWorkspacePath: "/workspaces/review-42",
  };
  const runner = {
    createWorkspace: vi.fn(async () => handle),
    prepareProjectWorkspace: vi.fn(async () => ({
      success: true as const,
      localPath: handle.hostWorkspacePath,
    })),
    applyPriorPatchset: vi.fn(async () => undefined),
    runReviewInDocker: vi.fn(async () => ({ rawOutput })),
    destroyWorkspace: vi.fn(async () => undefined),
    cloneRepo: vi.fn(),
    runAgent: vi.fn(),
  } as unknown as WorkspaceRunner & {
    createWorkspace: ReturnType<typeof vi.fn>;
    prepareProjectWorkspace: ReturnType<typeof vi.fn>;
    applyPriorPatchset: ReturnType<typeof vi.fn>;
    runReviewInDocker: ReturnType<typeof vi.fn>;
    destroyWorkspace: ReturnType<typeof vi.fn>;
  };
  return { runner, handle };
}

function makeMocks(initialTask?: Task) {
  const task: Task | undefined = initialTask ? { ...initialTask } : undefined;
  const store: any = {
    task,
    createReviewTask: vi.fn(async (input: { taskId: ReturnType<typeof makeTaskId> }) => {
      const created = makeTask({ taskId: input.taskId });
      store.task = created;
      return created;
    }),
    getTask: vi.fn(async () => store.task ?? null),
    getTaskByTicketId: vi.fn(async () => store.task ?? null),
    transition: vi.fn(async (_id: unknown, to: TaskState) => {
      if (store.task) {
        store.task = { ...store.task, state: to };
      }
      return store.task as Task;
    }),
    setReviewedPatchset: vi.fn(async (_id: unknown, ps: number) => {
      if (store.task) {
        store.task = { ...store.task, reviewedPatchset: ps };
      }
    }),
    setFailureReason: vi.fn(async () => undefined),
    startAgentCycle: vi.fn(async (_id: unknown, result: unknown) => {
      if (store.task) {
        const next = store.task.cycleCount + 1;
        store.task = { ...store.task, cycleCount: next };
        await store.saveAgentCycle(store.task.taskId, next, result);
        return next;
      }
      return 1;
    }),
    getAgentCycles: vi.fn(async () => []),
    saveAgentCycle: vi.fn(async () => undefined),
    getPostedReviewCommentHashes: vi.fn(async () => new Set<string>()),
    getPostedReviewComments: vi.fn(async () => []),
    markReviewCommentsPosted: vi.fn(async () => undefined),
    getHandledThreadReplyHashes: vi.fn(async () => new Set<string>()),
    markThreadReplyPosted: vi.fn(async () => undefined),
    findProjectsByReviewTarget: vi.fn(async () => [makeProject()]),
    getProjectReviewConfig: vi.fn(async () => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "manual" as const,
    })),
    getProjectById: vi.fn(async () => makeProject()),
    setTaskProjectId: vi.fn(async () => undefined),
    findReviewedCodeReviewTask: vi.fn(async () => null),
    updateExternalChangeId: vi.fn(async (_id: unknown, _changeId: unknown, patchset: number) => {
      if (store.task) {
        store.task = { ...store.task, currentPatchset: patchset };
      }
    }),
  };

  const provider: ReviewProvider = {
    kind: "gerrit",
    getChangeDetails: vi.fn(async () => makeDetails()) as ReviewProvider["getChangeDetails"],
    getChangeDiff: vi.fn(async () => makeDiff()) as ReviewProvider["getChangeDiff"],
    isReviewer: vi.fn(async () => true),
    postReviewComments: vi.fn(async () => undefined),
    vote: vi.fn(async () => undefined),
  };

  return {
    provider,
    store,
    storeAsDep: store as import("../../src/review/reviewOrchestrator.js").ReviewOrchestratorDeps["stateStore"],
  };
}

function makeDeps(
  mocks: ReturnType<typeof makeMocks>,
  runner: ReturnType<typeof makeWorkspaceRunner>["runner"],
  overrides: Partial<import("../../src/review/reviewOrchestrator.js").ReviewOrchestratorDeps> = {}
): import("../../src/review/reviewOrchestrator.js").ReviewOrchestratorDeps {
  return {
    stateStore: mocks.storeAsDep,
    reviewProvider: mocks.provider,
    integrationId: "gerrit-1",
    workspaceRunner: runner,
    resolveAgentForProject: vi.fn(async () => ({
      adapter: { name: "copilot" } as AgentAdapter,
      concurrency: { integrationKey: "copilot-1", perIntegration: 1 },
      reviewStrategy: "ve_direct" as const,
      model: "test-model",
      token: "gh_test_token",
      systemPrompt: "You are a code reviewer.",
      instructionsPrompt: "Review the code changes.",
    })),
    buildCloneTarget: (details) => ({
      cloneUrl: `${GERRIT_SSH_BASE}/${details.project}`,
      sshKeyPath: "/path/to/key",
      sshKnownHostsPath: null,
    }),
    applyPatchset: async (handle, details) => {
      await runner.applyPriorPatchset(handle, {
        ...PATCHSET_OPTIONS,
        revisionNumber: details.changeNumber,
        patchset: details.currentPatchset,
      });
    },
    ...overrides,
  };
}

describe("ReviewOrchestrator.startReviewTask", () => {
  let mocks: ReturnType<typeof makeMocks>;
  let runner: ReturnType<typeof makeWorkspaceRunner>["runner"];

  beforeEach(() => {
    mocks = makeMocks();
    ({ runner } = makeWorkspaceRunner());
  });

  it("creates a code-review task for an OPEN change", async () => {
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(1);
    expect(mocks.store.createReviewTask).toHaveBeenCalledTimes(1);
    const arg = mocks.store.createReviewTask.mock.calls[0]?.[0] as { sourceLabel?: string; subject: string };
    expect(arg.sourceLabel).toBe("gerrit");
    expect(arg.subject).toBe("Add foo");
  });

  it("skips a configured manual project when VE is not assigned", async () => {
    mocks.store.getProjectReviewConfig = vi.fn(async () => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "manual" as const,
    }));
    mocks.provider.isReviewer = vi.fn(async () => false);

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });

    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("assigns VE before reviewing an automatic project", async () => {
    mocks.store.getProjectReviewConfig = vi.fn(async () => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "automatic" as const,
    }));
    mocks.provider.ensureReviewerAssignment = vi.fn(async () => true);
    mocks.provider.isReviewer = vi.fn(async () => false);

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });

    expect(tasks).toHaveLength(1);
    expect(mocks.provider.ensureReviewerAssignment).toHaveBeenCalledWith(CHANGE_ID);
    expect(mocks.provider.isReviewer).not.toHaveBeenCalled();
  });

  describe("non-forced reviewer-assigned trigger after VE assigned itself", () => {
    it.each([
      ["REVIEW_WATCHING", 2],
      ["REVIEW_RUNNING", null],
    ] as const)("does not re-review an existing %s task on the same patchset", async (state, reviewedPatchset) => {
      mocks = makeMocks(makeTask({ state, currentPatchset: 2, reviewedPatchset }));
      mocks.store.getProjectReviewConfig = vi.fn(async () => ({
        integrationId: "gerrit-1",
        repos: ["p"],
        assignmentMode: "automatic" as const,
      }));
      mocks.provider.ensureReviewerAssignment = vi.fn(async () => true);

      const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
      const tasks = await orch.startReviewTask({ changeId: CHANGE_ID, triggerCause: "reviewer-assigned" });

      expect(tasks).toHaveLength(0);
      expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
    });
  });

  it("skips automatic review when the provider cannot ensure assignment", async () => {
    mocks.store.getProjectReviewConfig = vi.fn(async () => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "automatic" as const,
    }));
    mocks.provider.ensureReviewerAssignment = vi.fn(async () => false);

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });

    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("allows manual review when the provider has no assignment probe", async () => {
    mocks.store.getProjectReviewConfig = vi.fn(async () => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "manual" as const,
    }));
    delete mocks.provider.isReviewer;

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });

    expect(tasks).toHaveLength(1);
  });

  it("trusts a reviewer-assigned event for a manual project", async () => {
    mocks.store.getProjectReviewConfig = vi.fn(async () => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "manual" as const,
    }));
    mocks.provider.isReviewer = vi.fn(async () => false);

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({
      changeId: CHANGE_ID,
      triggerCause: "reviewer-assigned",
    });

    expect(tasks).toHaveLength(1);
    expect(mocks.provider.isReviewer).not.toHaveBeenCalled();
  });

  it("checks each manual project independently", async () => {
    const first = makeProject({ id: makeProjectId("manual-first") });
    const second = makeProject({ id: makeProjectId("manual-second") });
    mocks.store.findProjectsByReviewTarget.mockResolvedValue([first, second]);
    mocks.store.getTaskByTicketId = vi.fn(async () => null);
    mocks.store.getProjectReviewConfig = vi.fn(async () => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "manual" as const,
    }));
    mocks.provider.isReviewer = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });

    expect(tasks).toHaveLength(1);
    expect(mocks.provider.isReviewer).toHaveBeenCalledTimes(2);
  });

  it("limits a project-scoped trigger to the originating project", async () => {
    const first = makeProject({ id: makeProjectId("scoped-first") });
    const second = makeProject({ id: makeProjectId("scoped-second") });
    mocks.store.findProjectsByReviewTarget.mockResolvedValue([first, second]);
    mocks.store.getTaskByTicketId = vi.fn(async () => null);
    mocks.store.getProjectReviewConfig = vi.fn(async () => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "automatic" as const,
    }));
    mocks.provider.ensureReviewerAssignment = vi.fn(async () => true);

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({
      changeId: CHANGE_ID,
      triggerCause: "revision",
      projectIds: [second.id],
    });

    expect(tasks).toHaveLength(1);
    const arg = mocks.store.createReviewTask.mock.calls[0]?.[0] as { projectId?: string };
    expect(arg.projectId).toBe(second.id);
    expect(mocks.store.getProjectReviewConfig).toHaveBeenCalledTimes(1);
  });

  it("does not backfill an automatic project from an assignment discovery event", async () => {
    mocks.store.getProjectReviewConfig = vi.fn(async () => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "automatic" as const,
    }));
    mocks.provider.isReviewer = vi.fn(async () => false);
    mocks.provider.ensureReviewerAssignment = vi.fn(async () => true);

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID, triggerCause: "backfill" });

    expect(tasks).toHaveLength(0);
    expect(mocks.provider.ensureReviewerAssignment).not.toHaveBeenCalled();
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("evaluates manual and automatic projects independently on one repository", async () => {
    const manual = makeProject({ id: makeProjectId("manual-project") });
    const automatic = makeProject({ id: makeProjectId("automatic-project") });
    mocks.store.findProjectsByReviewTarget.mockResolvedValue([automatic, manual]);
    mocks.store.getTaskByTicketId = vi.fn(async () => null);
    mocks.store.getProjectReviewConfig = vi.fn(async (projectId: string) => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: projectId === manual.id ? "manual" as const : "automatic" as const,
    }));
    mocks.provider.ensureReviewerAssignment = vi.fn(async () => true);
    mocks.provider.isReviewer = vi.fn(async () => false);

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });

    expect(tasks).toHaveLength(1);
    expect(mocks.provider.ensureReviewerAssignment).toHaveBeenCalledTimes(1);
    expect(mocks.provider.isReviewer).toHaveBeenCalledTimes(1);
  });

  it("reviews a change on a non-default branch when the project selects no branches", async () => {
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ targetBranch: "python" })
    );
    mocks.store.getProjectReviewConfig = vi.fn(async () => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "manual" as const,
      branches: [],
    }));

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });

    expect(tasks).toHaveLength(1);
  });

  it("skips an automatic project whose branch list excludes the target branch without assigning VE", async () => {
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ targetBranch: "python" })
    );
    mocks.store.getProjectReviewConfig = vi.fn(async () => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "automatic" as const,
      branches: ["main"],
    }));
    mocks.provider.ensureReviewerAssignment = vi.fn(async () => true);

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID, triggerCause: "revision" });

    expect(tasks).toHaveLength(0);
    expect(mocks.provider.ensureReviewerAssignment).not.toHaveBeenCalled();
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("applies the branch list to an explicit reviewer assignment", async () => {
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ targetBranch: "python" })
    );
    mocks.store.getProjectReviewConfig = vi.fn(async () => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "manual" as const,
      branches: ["main"],
    }));

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID, force: true, triggerCause: "reviewer-assigned" });

    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("starts reviews only for projects whose branch list selects the target branch", async () => {
    const pythonProject = makeProject({ id: makeProjectId("python-project") });
    const mainProject = makeProject({ id: makeProjectId("main-project") });
    mocks.store.findProjectsByReviewTarget.mockResolvedValue([mainProject, pythonProject]);
    mocks.store.getTaskByTicketId = vi.fn(async () => null);
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ targetBranch: "python" })
    );
    mocks.store.getProjectReviewConfig = vi.fn(async (projectId: string) => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "manual" as const,
      branches: projectId === pythonProject.id ? ["python"] : ["main"],
    }));
    mocks.provider.isReviewer = vi.fn(async () => true);

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });

    expect(tasks).toHaveLength(1);
    expect(mocks.provider.isReviewer).toHaveBeenCalledTimes(1);
    const arg = mocks.store.createReviewTask.mock.calls[0]?.[0] as { projectId?: string };
    expect(arg.projectId).toBe(pythonProject.id);
  });

  it("returns empty array and creates nothing when the change is not OPEN", async () => {
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      makeDetails({ status: "MERGED" })
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("does NOT re-queue REVIEW_WATCHING task when patchset has not changed (prevents spurious re-reviews)", async () => {
    const existing = makeTask({ state: "REVIEW_WATCHING", currentPatchset: 2 });
    mocks = makeMocks(existing);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    // Same patchset + REVIEW_WATCHING means we already reviewed it — no second pass.
    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("does NOT re-queue REVIEW_RUNNING task when patchset has not changed (review in flight)", async () => {
    const existing = makeTask({ state: "REVIEW_RUNNING", currentPatchset: 2 });
    mocks = makeMocks(existing);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("does NOT re-queue REVIEW_COMMENTING task when patchset has not changed (review in flight)", async () => {
    const existing = makeTask({ state: "REVIEW_COMMENTING", currentPatchset: 2 });
    mocks = makeMocks(existing);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("re-queues REVIEW_PENDING task when patchset has not changed (review not yet started)", async () => {
    const existing = makeTask({ state: "REVIEW_PENDING", currentPatchset: 2 });
    mocks = makeMocks(existing);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    // REVIEW_PENDING with same patchset means runReview hasn't run yet — push it.
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.taskId).toBe(existing.taskId);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it.each(["REVIEW_RUNNING", "REVIEW_COMMENTING"] as const)(
    "does NOT return task when a run is already in flight (%s)",
    async (state) => {
      const existing = makeTask({ state, currentPatchset: 2 });
      mocks = makeMocks(existing);
      const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
      const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
      expect(tasks).toHaveLength(0);
      expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
    }
  );

  it("re-queues REVIEW_WATCHING task and updates patchset when a new patchset arrives", async () => {
    const existing = makeTask({ state: "REVIEW_WATCHING", currentPatchset: 1 });
    mocks = makeMocks(existing);
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ currentPatchset: 2 })
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.taskId).toBe(existing.taskId);
    expect(tasks[0]?.currentPatchset).toBe(2);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
    expect(mocks.store.updateExternalChangeId).toHaveBeenCalledWith(
      existing.taskId,
      existing.externalChangeId,
      2,
      "http://gerrit.test/c/42"
    );
  });

  it("updates patchset but does NOT re-queue REVIEW_RUNNING task when a new patchset arrives", async () => {
    const existing = makeTask({ state: "REVIEW_RUNNING", currentPatchset: 1 });
    mocks = makeMocks(existing);
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ currentPatchset: 2 })
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
    expect(mocks.store.updateExternalChangeId).toHaveBeenCalledWith(
      existing.taskId,
      existing.externalChangeId,
      2,
      "http://gerrit.test/c/42"
    );
  });

  it("updates patchset but does NOT re-queue REVIEW_PENDING task when a new patchset arrives", async () => {
    const existing = makeTask({ state: "REVIEW_PENDING", currentPatchset: 1 });
    mocks = makeMocks(existing);
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ currentPatchset: 2 })
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
    expect(mocks.store.updateExternalChangeId).toHaveBeenCalledWith(
      existing.taskId,
      existing.externalChangeId,
      2,
      "http://gerrit.test/c/42"
    );
  });

  it("returns empty array when no project covers this repo", async () => {
    mocks.store.findProjectsByReviewTarget.mockResolvedValue([]);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("creates one task per matching project", async () => {
    const p1 = makeProject({ id: makeProjectId("proj-1") });
    const p2 = makeProject({ id: makeProjectId("proj-2") });
    mocks.store.findProjectsByReviewTarget.mockResolvedValue([p1, p2]);
    mocks.store.getTaskByTicketId.mockResolvedValue(null);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(2);
    expect(mocks.store.createReviewTask).toHaveBeenCalledTimes(2);
    const projectIds = mocks.store.createReviewTask.mock.calls.map(
      (c: unknown[]) => (c[0] as { projectId?: string }).projectId
    );
    expect(projectIds).toEqual(["proj-1", "proj-2"]);
  });

  it("skips an automatic trigger when the review server reports VE already reviewed the current patchset (fresh instance)", async () => {
    // Fresh instance: no local task row exists, so the per-task dedup guards
    // cannot help. The provider's server-side check is the authoritative
    // cross-instance signal that VE already reviewed this patchset.
    mocks = makeMocks();
    (mocks.provider as { hasReviewedCurrentPatchset?: unknown }).hasReviewedCurrentPatchset = vi.fn(
      async () => true
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
    expect(mocks.store.findProjectsByReviewTarget).not.toHaveBeenCalled();
  });

  it("proceeds when the review server reports VE has NOT reviewed the current patchset", async () => {
    mocks = makeMocks();
    (mocks.provider as { hasReviewedCurrentPatchset?: unknown }).hasReviewedCurrentPatchset = vi.fn(
      async () => false
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(1);
    expect(mocks.store.createReviewTask).toHaveBeenCalledTimes(1);
  });

  it("bypasses the server-side already-reviewed guard when force is set (manual re-add)", async () => {
    mocks = makeMocks();
    const spy = vi.fn(async () => true);
    (mocks.provider as { hasReviewedCurrentPatchset?: unknown }).hasReviewedCurrentPatchset = spy;
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID, force: true });
    expect(tasks).toHaveLength(1);
    expect(mocks.store.createReviewTask).toHaveBeenCalledTimes(1);
    // Force path must not even consult the server-side guard.
    expect(spy).not.toHaveBeenCalled();
  });

  it("proceeds (fail-open) when the server-side already-reviewed check throws", async () => {
    mocks = makeMocks();
    (mocks.provider as { hasReviewedCurrentPatchset?: unknown }).hasReviewedCurrentPatchset = vi.fn(
      async () => {
        throw new Error("ssh timeout");
      }
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(1);
    expect(mocks.store.createReviewTask).toHaveBeenCalledTimes(1);
  });

  it("does NOT re-trigger when the current patchset was already reviewed (automatic resync)", async () => {
    // Resting state after a completed review: REVIEW_WATCHING with reviewedPatchset
    // == currentPatchset. An automatic resync (backfill / polling / webhook
    // re-delivery) must not launch a second review on the same patchset.
    const existing = makeTask({ state: "REVIEW_WATCHING", currentPatchset: 2, reviewedPatchset: 2 });
    mocks = makeMocks(existing);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("does NOT create a duplicate task when a terminal REVIEW_DONE row already reviewed this patchset", async () => {
    // The double-review bug: a terminal row used to fall through and spawn a new
    // task. The reviewedPatchset guard now skips it for automatic triggers.
    const existing = makeTask({ state: "REVIEW_DONE", currentPatchset: 2, reviewedPatchset: 2 });
    mocks = makeMocks(existing);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("does NOT create a duplicate task for a REVIEW_DONE row with an unrecorded (null) reviewedPatchset", async () => {
    // Legacy / interrupted completed review: state is REVIEW_DONE but
    // reviewedPatchset was never persisted. A startup backfill must still skip
    // it rather than re-review a change VE already finished.
    const existing = makeTask({ state: "REVIEW_DONE", currentPatchset: 2, reviewedPatchset: null });
    mocks = makeMocks(existing);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("re-triggers a REVIEW_DONE row with a null reviewedPatchset when force is set (manual re-trigger)", async () => {
    const existing = makeTask({ state: "REVIEW_DONE", currentPatchset: 2, reviewedPatchset: null });
    mocks = makeMocks(existing);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID, force: true });
    expect(tasks).toHaveLength(1);
    expect(mocks.store.createReviewTask).toHaveBeenCalledTimes(1);
  });

  it("creates a new review task for a REVIEW_DONE row with a null reviewedPatchset when the patchset advanced", async () => {
    // Completed review with an unrecorded patchset, but Gerrit has since moved
    // to a newer patchset — this is NOT a duplicate and must still be reviewed.
    const existing = makeTask({ state: "REVIEW_DONE", currentPatchset: 2, reviewedPatchset: null });
    mocks = makeMocks(existing);
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ currentPatchset: 3 })
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(1);
    expect(mocks.store.createReviewTask).toHaveBeenCalledTimes(1);
  });

  it("re-queues an already-reviewed REVIEW_WATCHING task when force is set (manual re-trigger)", async () => {
    const existing = makeTask({ state: "REVIEW_WATCHING", currentPatchset: 2, reviewedPatchset: 2 });
    mocks = makeMocks(existing);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID, force: true });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.taskId).toBe(existing.taskId);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("re-queues REVIEW_WATCHING with a null reviewedPatchset when force is set", async () => {
    const existing = makeTask({ state: "REVIEW_WATCHING", currentPatchset: 2, reviewedPatchset: null });
    mocks = makeMocks(existing);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID, force: true });

    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.taskId).toBe(existing.taskId);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("creates a fresh review task when force is set and the prior review is terminal", async () => {
    const existing = makeTask({ state: "REVIEW_DONE", currentPatchset: 2, reviewedPatchset: 2 });
    mocks = makeMocks(existing);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID, force: true });
    expect(tasks).toHaveLength(1);
    expect(mocks.store.createReviewTask).toHaveBeenCalledTimes(1);
  });

  it("does NOT create a new task when a prior integration already reviewed this patchset (integration delete+recreate)", async () => {
    // Simulates: integration deleted+recreated with new UUID → getTaskByTicketId returns
    // null (ticketId changed), but findReviewedCodeReviewTask finds the prior reviewed task.
    mocks = makeMocks(undefined);
    mocks.store.getTaskByTicketId = vi.fn(async () => null);
    const priorTask = makeTask({ state: "REVIEW_DONE", currentPatchset: 2, reviewedPatchset: 2 });
    mocks.store.findReviewedCodeReviewTask = vi.fn(async () => priorTask);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(0);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });

  it("creates a new task with force=true even when a prior integration already reviewed this patchset", async () => {
    mocks = makeMocks(undefined);
    mocks.store.getTaskByTicketId = vi.fn(async () => null);
    const priorTask = makeTask({ state: "REVIEW_DONE", currentPatchset: 2, reviewedPatchset: 2 });
    mocks.store.findReviewedCodeReviewTask = vi.fn(async () => priorTask);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID, force: true });
    expect(tasks).toHaveLength(1);
    expect(mocks.store.createReviewTask).toHaveBeenCalledTimes(1);
  });

  it("re-triggers a watched change on a genuinely new patchset even when the old one was reviewed", async () => {
    const existing = makeTask({ state: "REVIEW_WATCHING", currentPatchset: 1, reviewedPatchset: 1 });
    mocks = makeMocks(existing);
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ currentPatchset: 2 })
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const tasks = await orch.startReviewTask({ changeId: CHANGE_ID });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.currentPatchset).toBe(2);
    expect(mocks.store.createReviewTask).not.toHaveBeenCalled();
  });
});

describe("ReviewOrchestrator.runReview â happy path", () => {
  it("clones review history and passes the target branch log in the prompt", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner, handle } = makeWorkspaceRunner();
    const execGitInVolume = vi.fn(async (_handle: unknown, args: string[]) =>
      args.at(-1) === "--" ? "\x1eabc1234\x1f2026-11-20\x1fnet: fix timeout\n" : "");
    (runner as unknown as { execGitInVolume: typeof execGitInVolume }).execGitInVolume = execGitInVolume;

    await new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId);

    expect(runner.prepareProjectWorkspace).toHaveBeenCalledWith(
      handle, expect.any(Array), undefined, undefined, expect.any(AbortSignal), { historyDepth: 50 },
    );
    expect(execGitInVolume).toHaveBeenCalledWith(handle, expect.arrayContaining(["refs/heads/main"]), undefined, expect.any(AbortSignal));
    const prompt = (runner.runReviewInDocker.mock.calls[0]?.[1] as { prompt: string }).prompt;
    expect(prompt).toContain("## Repository history");
    expect(prompt).toContain("commit abc1234 (2026-11-20)\nnet: fix timeout");
  });

  it("reviews without history when reading it fails", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    (runner as unknown as { execGitInVolume: () => Promise<string> }).execGitInVolume = vi.fn(async () => {
      throw new Error("shallow file missing");
    });

    await new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId);

    const prompt = (runner.runReviewInDocker.mock.calls[0]?.[1] as { prompt: string }).prompt;
    expect(prompt).not.toContain("## Repository history");
    expect(mocks.provider.postReviewComments).toHaveBeenCalledOnce();
  });

  it("runs the full Docker path: PENDING â RUNNING â COMMENTING â WATCHING", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    (mocks.provider.postReviewComments as ReturnType<typeof vi.fn>).mockImplementation(
      async () => {
        expect(mocks.store.task.state).toBe("REVIEW_COMMENTING");
      }
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(mocks.store.startAgentCycle).toHaveBeenCalledWith(
      initial.taskId,
      expect.objectContaining({ status: "running" }),
    );
    const transitions = mocks.store.transition.mock.calls.map((c: [unknown, unknown]) => c[1]);
    expect(transitions).toEqual(["REVIEW_RUNNING", "REVIEW_COMMENTING", "REVIEW_WATCHING"]);

    expect(mocks.provider.postReviewComments).toHaveBeenCalledWith(
      CHANGE_ID,
      2,
      [{ file: "src/a.ts", line: 1, message: "Bug", severity: "error" }],
      "blocking",
      undefined,
      expect.any(AbortSignal),
    );
    expect(mocks.provider.vote).toHaveBeenCalledWith(CHANGE_ID, 2, -1, "blocking", expect.any(AbortSignal));
    expect(mocks.store.setReviewedPatchset).toHaveBeenCalledWith(initial.taskId, 2);
  });

  it("discards a stale result and reviews the newest patchset before posting", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", currentPatchset: 2 });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(makeDetails({ currentPatchset: 2 }))
      .mockResolvedValueOnce(makeDetails({ currentPatchset: 3 }))
      .mockResolvedValue(makeDetails({ currentPatchset: 3 }));
    (mocks.provider.getChangeDiff as ReturnType<typeof vi.fn>).mockImplementation(
      async (_changeId: unknown, patchset: number) => makeDiff({ patchset })
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(mocks.provider.getChangeDiff).toHaveBeenNthCalledWith(1, CHANGE_ID, 2, expect.any(AbortSignal));
    expect(mocks.provider.getChangeDiff).toHaveBeenNthCalledWith(2, CHANGE_ID, 3, expect.any(AbortSignal));
    expect(runner.runReviewInDocker).toHaveBeenCalledTimes(2);
    expect(mocks.provider.postReviewComments).toHaveBeenCalledTimes(1);
    expect(mocks.provider.postReviewComments).toHaveBeenCalledWith(
      CHANGE_ID,
      3,
      [{ file: "src/a.ts", line: 1, message: "Bug", severity: "error" }],
      "blocking",
      undefined,
      expect.any(AbortSignal),
    );
    expect(mocks.provider.vote).toHaveBeenCalledOnce();
    expect(mocks.store.setReviewedPatchset).toHaveBeenCalledTimes(1);
    expect(mocks.store.setReviewedPatchset).toHaveBeenCalledWith(expect.any(String), 3);
  });

  it.each(["MERGED", "ABANDONED"] as const)(
    "does not post when the change becomes %s during agent execution",
    async (status) => {
      const initial = makeTask({ state: "REVIEW_PENDING", currentPatchset: 2 });
      const mocks = makeMocks(initial);
      const { runner } = makeWorkspaceRunner();
      (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(makeDetails({ currentPatchset: 2 }))
        .mockResolvedValue(makeDetails({ currentPatchset: 2, status }));
      const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

      await orch.runReview(initial.taskId);

      expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
      expect(mocks.provider.vote).not.toHaveBeenCalled();
      expect(mocks.store.markReviewCommentsPosted).not.toHaveBeenCalled();
      expect(mocks.store.markThreadReplyPosted).not.toHaveBeenCalled();
      expect(mocks.store.setReviewedPatchset).not.toHaveBeenCalled();
      expect(mocks.store.transition).toHaveBeenLastCalledWith(initial.taskId, "REVIEW_DONE");
    }
  );

  it("fails without posting when supersession retries are exhausted", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", currentPatchset: 1 });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    let patchset = 0;
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockImplementation(
      async () => makeDetails({ currentPatchset: ++patchset })
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await expect(orch.runReview(initial.taskId)).rejects.toThrow(
      "Review superseded more than 3 times"
    );

    expect(runner.runReviewInDocker).toHaveBeenCalledTimes(4);
    expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
    expect(mocks.provider.vote).not.toHaveBeenCalled();
    expect(mocks.store.setReviewedPatchset).not.toHaveBeenCalled();
    expect(mocks.store.transition).toHaveBeenLastCalledWith(initial.taskId, "REVIEW_FAILED");
  });

  it("stops a superseded rerun when the task is abandoned between passes", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", currentPatchset: 2 });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(makeDetails({ currentPatchset: 2 }))
      .mockResolvedValue(makeDetails({ currentPatchset: 3 }));
    mocks.store.updateExternalChangeId.mockImplementation(async () => {
      mocks.store.task = { ...mocks.store.task, state: "ABANDONED", currentPatchset: 3 };
    });
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await expect(orch.runReview(initial.taskId)).resolves.toBeUndefined();

    expect(runner.runReviewInDocker).toHaveBeenCalledOnce();
    expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
    expect(mocks.provider.vote).not.toHaveBeenCalled();
    expect(mocks.store.setFailureReason).not.toHaveBeenCalled();
    expect(mocks.store.transition).not.toHaveBeenCalledWith(initial.taskId, "REVIEW_FAILED");
  });

  it("does not post review side effects after the task is abandoned", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const originalGetTask = mocks.store.getTask.getMockImplementation();
    mocks.store.getTask.mockImplementation(async (...args: unknown[]) => {
      const task = await originalGetTask?.(...args);
      if (mocks.store.transition.mock.calls.some((call: [unknown, TaskState]) => call[1] === "REVIEW_RUNNING")) {
        return task ? { ...task, state: "ABANDONED" } : null;
      }
      return task;
    });
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await expect(orch.runReview(initial.taskId)).resolves.toBeUndefined();

    expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
    expect(mocks.provider.vote).not.toHaveBeenCalled();
    expect(mocks.store.markReviewCommentsPosted).not.toHaveBeenCalled();
    expect(mocks.store.setFailureReason).not.toHaveBeenCalled();
    expect(mocks.store.transition).not.toHaveBeenCalledWith(initial.taskId, "REVIEW_FAILED");
  });

  it("does not vote when abandoned after fallback comments are posted", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const fallbackProvider = { ...mocks.provider };
    delete fallbackProvider.postReviewWithComments;
    const postReviewComments = vi.fn(async () => {
      mocks.store.task = { ...mocks.store.task, state: "ABANDONED" };
    });
    mocks.provider = { ...fallbackProvider, postReviewComments };
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await expect(orch.runReview(initial.taskId)).resolves.toBeUndefined();

    expect(postReviewComments).toHaveBeenCalledOnce();
    expect(mocks.provider.vote).not.toHaveBeenCalled();
    expect(mocks.store.setFailureReason).not.toHaveBeenCalled();
  });

  it("does not re-post inline comments already posted on the change", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();

    // Stateful posted-comment store shared across both review passes.
    const posted = new Set<string>();
    (mocks.store.getPostedReviewCommentHashes as ReturnType<typeof vi.fn>).mockImplementation(
      async () => new Set(posted)
    );
    (mocks.store.markReviewCommentsPosted as ReturnType<typeof vi.fn>).mockImplementation(
      async (_taskId: unknown, _changeId: unknown, comments: { commentHash: string }[]) => {
        for (const c of comments) posted.add(c.commentHash);
      }
    );

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    // First pass: the single comment is new and gets posted + recorded.
    await orch.runReview(initial.taskId);
    expect(
      (mocks.provider.postReviewComments as ReturnType<typeof vi.fn>).mock.calls[0]?.[2]
    ).toHaveLength(1);
    expect(posted.size).toBe(1);

    // Second pass on the same diff (task is now REVIEW_WATCHING, a valid entry).
    (mocks.provider.postReviewComments as ReturnType<typeof vi.fn>).mockClear();
    await orch.runReview(initial.taskId);

    // The identical comment is recognised as already posted → no inline comments.
    const secondPosted = (mocks.provider.postReviewComments as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[2] as unknown[];
    expect(secondPosted).toEqual([]);
    expect(posted.size).toBe(1);
  });

  it("publishes a hosted overview with linked findings and records only submitted comments", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner(hostedOutput([
      { file: "src/a.ts", line: 1, message: "Bug", severity: "error" },
      { file: "src/a.ts", line: 0, message: "File-level note", severity: "info" },
    ]));
    const postReviewOverview = vi.fn(async (_id, _revision, publication) => {
      await publication.onPublicationCreated?.("review-123");
      await publication.onFindingPosted?.({
        comment: publication.comments[0],
        url: "https://github.com/org/repo/pull/2#discussion_r42",
        providerThreadId: "42",
        disposition: "inline",
      });
      return {
        remoteId: "review-123",
        advisoryOnly: false,
        findings: [{
          comment: publication.comments[0],
          url: "https://github.com/org/repo/pull/2#discussion_r42",
          providerThreadId: "42",
          disposition: "inline" as const,
        }],
      };
    });
    mocks.provider = { ...mocks.provider, kind: "github", postReviewOverview };

    await new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId);

    expect(postReviewOverview).toHaveBeenCalledWith(CHANGE_ID, 2, expect.objectContaining({
      changeOverview: "Adds validation to the request path.",
      requiredAction: "Guard missing input.",
      comments: expect.arrayContaining([expect.objectContaining({ message: "Bug" })]),
      folded: expect.arrayContaining([expect.objectContaining({ message: "File-level note" })]),
    }), expect.any(AbortSignal));
    expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
    expect(mocks.store.markReviewCommentsPosted).toHaveBeenCalledWith(
      initial.taskId, CHANGE_ID, [expect.objectContaining({
        providerCommentUrl: "https://github.com/org/repo/pull/2#discussion_r42",
        providerThreadId: "42",
        disposition: "inline",
      })],
    );
    expect(mocks.store.markReviewCommentsPosted).toHaveBeenCalledTimes(2);
    expect(mocks.store.saveAgentCycle).toHaveBeenCalledWith(
      initial.taskId, 1, expect.objectContaining({
        status: "running",
        metadata: expect.objectContaining({ reviewPublicationId: "review-123" }),
      }),
    );
  });

  it("reassesses only active hosted findings and verifies every assessment before posting", async () => {
    const initial = makeTask({ state: "REVIEW_WATCHING", cycleCount: 1, reviewedPatchset: 1 });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner(hostedOutput([], [
      { findingId: 17, status: "still_present", evidence: "The guard is still absent." },
      { findingId: 18, status: "fixed", evidence: "A guard was added." },
      { findingId: 19, status: "uncertain", evidence: "The behavior is unclear." },
    ]));
    const previous = [17, 18, 19].map((id) => ({
      id, resolved: false, file: "src/a.ts", line: 1,
      message: `Prior ${id}`, severity: "error", providerCommentUrl: `https://example.test/${id}`,
    }));
    mocks.store.getPostedReviewComments.mockResolvedValue(previous);
    mocks.store.markReviewCommentResolved = vi.fn(async () => undefined);
    const postReviewOverview = vi.fn(async () => ({
      findings: [], remoteId: "123", advisoryOnly: false,
    }));
    mocks.provider = { ...mocks.provider, kind: "github", postReviewOverview };

    await new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId);

    const prompt = runner.runReviewInDocker.mock.calls[0]?.[1].prompt as string;
    expect(prompt).toContain("findingId: 17");
    expect(prompt).toContain("findingId: 19");
    expect(postReviewOverview).toHaveBeenCalledWith(CHANGE_ID, 2, expect.objectContaining({
      previous: [expect.objectContaining({ comment: expect.objectContaining({ message: "Prior 17" }) })],
      fixedCount: 1,
    }), expect.any(AbortSignal));
    expect(mocks.store.markReviewCommentResolved).toHaveBeenCalledWith(18);
    expect(mocks.store.markReviewCommentResolved).not.toHaveBeenCalledWith(19);
  });

  it("rejects missing or invented hosted finding assessments before posting or resolving", async () => {
    const initial = makeTask({ state: "REVIEW_WATCHING", cycleCount: 1 });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner(hostedOutput([], [
      { findingId: 999, status: "fixed", evidence: "Claimed fixed." },
    ]));
    mocks.store.getPostedReviewComments.mockResolvedValue([{
      id: 17, resolved: false, file: "src/a.ts", line: 1,
      message: "Prior", severity: "error", providerCommentUrl: null,
    }]);
    mocks.store.markReviewCommentResolved = vi.fn(async () => undefined);
    const postReviewOverview = vi.fn();
    mocks.provider = { ...mocks.provider, kind: "github", postReviewOverview };

    await expect(new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId))
      .rejects.toThrow(/finding assessment/i);
    expect(postReviewOverview).not.toHaveBeenCalled();
    expect(mocks.store.markReviewCommentResolved).not.toHaveBeenCalled();
  });

  it("retains remote publication identity and already posted findings when hosting fails midway", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner(hostedOutput([
      { file: "src/a.ts", line: 1, message: "Bug", severity: "error" },
    ]));
    const failure = new Error("submission failed");
    mocks.provider = {
      ...mocks.provider,
      kind: "github",
      postReviewOverview: vi.fn(async (_id, _revision, publication) => {
        await publication.onPublicationCreated?.("pending-review-456");
        await publication.onFindingPosted?.({
          comment: publication.comments[0],
          url: "https://example.test/discussion/1",
          providerThreadId: "1",
          disposition: "inline",
        });
        throw failure;
      }),
    };

    await expect(new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId))
      .rejects.toThrow("submission failed");
    expect(mocks.store.markReviewCommentsPosted).toHaveBeenCalledOnce();
    expect(mocks.store.saveAgentCycle).toHaveBeenLastCalledWith(initial.taskId, 1, expect.objectContaining({
      status: "failed",
      metadata: expect.objectContaining({ reviewPublicationId: "pending-review-456" }),
    }));
    expect(mocks.store.setReviewedPatchset).not.toHaveBeenCalled();
  });

  it("does not silently treat omitted inline findings as published", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner(hostedOutput([
      { file: "src/a.ts", line: 1, message: "Bug", severity: "error" },
    ]));
    mocks.provider = {
      ...mocks.provider,
      kind: "github",
      postReviewOverview: vi.fn(async () => ({
        findings: [], remoteId: "submitted-9", advisoryOnly: false,
      })),
    };

    await expect(new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId))
      .rejects.toThrow(/published finding/i);
    expect(mocks.store.markReviewCommentsPosted).not.toHaveBeenCalled();
    expect(mocks.store.setReviewedPatchset).not.toHaveBeenCalled();
  });

  it("rejects a provider claiming inline publication without a comment link", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner(hostedOutput([
      { file: "src/a.ts", line: 1, message: "Bug", severity: "error" },
    ]));
    const postReviewOverview = vi.fn(async (_id, _revision, publication) => ({
      findings: [{
        comment: publication.comments[0], url: null,
        providerThreadId: "123", disposition: "inline" as const,
      }],
      remoteId: "123",
      advisoryOnly: false,
    }));
    mocks.provider = { ...mocks.provider, kind: "github", postReviewOverview };

    await expect(new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId))
      .rejects.toThrow(/inline.*link/i);
    expect(mocks.store.markReviewCommentsPosted).not.toHaveBeenCalled();
  });

  it("rejects a negative hosted verdict without an actionable before-approval step", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner(hostedOutput([]).replace(
      '"requiredAction":"Guard missing input."', '"requiredAction":"   "',
    ));
    const postReviewOverview = vi.fn();
    mocks.provider = { ...mocks.provider, kind: "github", postReviewOverview };

    await expect(new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId))
      .rejects.toThrow(/before approval/i);
    expect(postReviewOverview).not.toHaveBeenCalled();
  });

  it("permits a previously fixed finding to be published again when it regresses", async () => {
    const initial = makeTask({ state: "REVIEW_WATCHING", cycleCount: 1, reviewedPatchset: 1 });
    const mocks = makeMocks(initial);
    const recurring = { file: "src/a.ts", line: 1, message: "Bug", severity: "error" };
    const { runner } = makeWorkspaceRunner(hostedOutput([recurring], [
      { findingId: 23, status: "fixed", evidence: "Original path now validates input." },
    ]));
    mocks.store.getPostedReviewComments.mockResolvedValue([{
      id: 23, resolved: false, ...recurring,
      providerCommentUrl: "https://example.test/old",
      commentHash: computeCommentHash(recurring),
    }]);
    mocks.store.getPostedReviewCommentHashes.mockResolvedValue(new Set([computeCommentHash(recurring)]));
    mocks.store.markReviewCommentResolved = vi.fn(async () => undefined);
    const postReviewOverview = vi.fn(async (_id, _revision, publication) => ({
      findings: [{
        comment: publication.comments[0],
        url: "https://example.test/new",
        providerThreadId: "new",
        disposition: "inline" as const,
      }],
      remoteId: "new",
      advisoryOnly: false,
    }));
    mocks.provider = { ...mocks.provider, kind: "github", postReviewOverview };

    await new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId);

    expect(postReviewOverview).toHaveBeenCalledWith(CHANGE_ID, 2,
      expect.objectContaining({ comments: [expect.objectContaining(recurring)] }),
      expect.any(AbortSignal));
    const resolvedOrder = mocks.store.markReviewCommentResolved.mock.invocationCallOrder[0] as number;
    const publishOrder = postReviewOverview.mock.invocationCallOrder[0] as number;
    const persistedOrder = mocks.store.markReviewCommentsPosted.mock.invocationCallOrder[0] as number;
    expect(publishOrder).toBeLessThan(resolvedOrder);
    expect(resolvedOrder).toBeLessThan(persistedOrder);
  });

  it("retires a fixed finding before persisting its regression reported mid-publication", async () => {
    const initial = makeTask({ state: "REVIEW_WATCHING", cycleCount: 1, reviewedPatchset: 1 });
    const mocks = makeMocks(initial);
    const recurring = { file: "src/a.ts", line: 1, message: "Bug", severity: "error" };
    const { runner } = makeWorkspaceRunner(hostedOutput([recurring], [
      { findingId: 24, status: "fixed", evidence: "Original path now validates input." },
    ]));
    mocks.store.getPostedReviewComments.mockResolvedValue([{
      id: 24, resolved: false, ...recurring, providerCommentUrl: null,
      commentHash: computeCommentHash(recurring),
    }]);
    mocks.store.getPostedReviewCommentHashes.mockResolvedValue(new Set([computeCommentHash(recurring)]));
    mocks.store.markReviewCommentResolved = vi.fn(async () => undefined);
    const postReviewOverview = vi.fn(async (_id, _revision, publication) => {
      const finding = {
        comment: publication.comments[0],
        url: "https://example.test/new",
        providerThreadId: "new",
        disposition: "inline" as const,
      };
      await publication.onFindingPosted?.(finding);
      expect(mocks.store.markReviewCommentResolved).toHaveBeenCalledWith(24);
      return { findings: [finding], remoteId: "note-1", advisoryOnly: false };
    });
    mocks.provider = { ...mocks.provider, kind: "github", postReviewOverview };

    await new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId);

    expect(mocks.store.markReviewCommentResolved).toHaveBeenCalledOnce();
    const resolvedOrder = mocks.store.markReviewCommentResolved.mock.invocationCallOrder[0] as number;
    const persistedOrder = mocks.store.markReviewCommentsPosted.mock.invocationCallOrder[0] as number;
    expect(resolvedOrder).toBeLessThan(persistedOrder);
  });

  it("keeps fixed findings active when the hosted overview fails to publish", async () => {
    const initial = makeTask({ state: "REVIEW_WATCHING", cycleCount: 1, reviewedPatchset: 1 });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner(hostedOutput([], [
      { findingId: 31, status: "fixed", evidence: "The guard was added." },
    ]));
    mocks.store.getPostedReviewComments.mockResolvedValue([{
      id: 31, resolved: false, file: "src/a.ts", line: 1,
      message: "Prior", severity: "error", providerCommentUrl: null,
    }]);
    mocks.store.markReviewCommentResolved = vi.fn(async () => undefined);
    mocks.provider = {
      ...mocks.provider,
      kind: "github",
      postReviewOverview: vi.fn(async () => { throw new Error("overview failed"); }),
    };

    await expect(new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId))
      .rejects.toThrow("overview failed");
    expect(mocks.store.markReviewCommentResolved).not.toHaveBeenCalled();
  });

  it("publishes an unchanged hosted verdict on re-review, linking still-open findings without re-posting them inline", async () => {
    const initial = makeTask({ state: "REVIEW_WATCHING", cycleCount: 1, reviewedPatchset: 1 });
    const mocks = makeMocks(initial);
    const recurring = { file: "src/a.ts", line: 1, message: "Bug", severity: "error" };
    const { runner } = makeWorkspaceRunner(hostedOutput([recurring], [
      { findingId: 23, status: "still_present", evidence: "The bad path is unchanged." },
    ]));
    mocks.store.getPostedReviewComments.mockResolvedValue([{
      id: 23, resolved: false, ...recurring,
      providerCommentUrl: "https://example.test/old",
      commentHash: computeCommentHash(recurring),
    }]);
    mocks.store.getPostedReviewCommentHashes.mockResolvedValue(new Set([computeCommentHash(recurring)]));
    const postReviewOverview = vi.fn(async () => ({
      findings: [], remoteId: "456", advisoryOnly: false,
    }));
    mocks.provider = { ...mocks.provider, kind: "github", postReviewOverview };
    mocks.store.getAgentCycles.mockResolvedValue([
      { result: { metadata: { vote: -1 } } },
    ]);

    await new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId);

    expect(postReviewOverview).toHaveBeenCalledWith(CHANGE_ID, 2, expect.objectContaining({
      comments: [],
      folded: [],
      reReview: true,
      previous: [{
        comment: expect.objectContaining({ message: "Bug" }),
        url: "https://example.test/old",
      }],
    }), expect.any(AbortSignal));
    expect(mocks.store.markReviewCommentsPosted).not.toHaveBeenCalled();
  });

  it("approves a hosted re-review with nothing new instead of staying silent", async () => {
    const initial = makeTask({ state: "REVIEW_WATCHING", cycleCount: 1, reviewedPatchset: 1 });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner(hostedOutput([]).replace('"REQUEST_CHANGES"', '"APPROVE"'));
    const postReviewOverview = vi.fn(async () => ({
      findings: [], remoteId: "789", advisoryOnly: false,
    }));
    mocks.provider = { ...mocks.provider, kind: "github", postReviewOverview };
    mocks.store.getAgentCycles.mockResolvedValue([
      { result: { metadata: { vote: 1 } } },
    ]);

    await new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId);

    expect(postReviewOverview).toHaveBeenCalledWith(CHANGE_ID, 2, expect.objectContaining({
      score: 1, comments: [], previous: [], reReview: true,
    }), expect.any(AbortSignal));
  });

  it("does not re-post summary or vote on a re-review when nothing is new and the verdict is unchanged", async () => {
    const initial = makeTask({ state: "REVIEW_WATCHING", cycleCount: 1 });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();

    // The single comment from GOOD_RAW_OUTPUT is already on record.
    const knownHash = computeCommentHash({ file: "src/a.ts", message: "Bug" });
    (mocks.store.getPostedReviewCommentHashes as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Set([knownHash])
    );
    // The previous cycle recorded a blocking (-1) vote — same as this pass.
    (mocks.store.getAgentCycles as ReturnType<typeof vi.fn>).mockResolvedValue([
      { result: { metadata: { vote: -1 } } },
    ]);

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await orch.runReview(initial.taskId);

    // Nothing new to say and the verdict is unchanged → stay silent.
    expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
    expect(mocks.provider.vote).not.toHaveBeenCalled();
    // The lifecycle still advances internally (no external notification).
    const transitions = mocks.store.transition.mock.calls.map((c: [unknown, unknown]) => c[1]);
    expect(transitions).toContain("REVIEW_COMMENTING");
  });

  it("re-posts summary + vote on a forced re-review even when nothing is new and the verdict is unchanged", async () => {
    const initial = makeTask({ state: "REVIEW_WATCHING", cycleCount: 1, reviewedPatchset: 2 });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();

    // Same conditions as the silent re-review above: known comment, unchanged vote.
    const knownHash = computeCommentHash({ file: "src/a.ts", message: "Bug" });
    (mocks.store.getPostedReviewCommentHashes as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Set([knownHash])
    );
    (mocks.store.getAgentCycles as ReturnType<typeof vi.fn>).mockResolvedValue([
      { result: { metadata: { vote: -1 } } },
    ]);

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await orch.runReview(initial.taskId, { force: true });

    // Force bypasses the skip gate: the vote + summary are re-posted even though
    // nothing changed. Inline comments stay deduped (no duplicate comments).
    expect(mocks.provider.vote).toHaveBeenCalledWith(CHANGE_ID, 2, -1, "blocking", expect.any(AbortSignal));
    const postedComments = (mocks.provider.postReviewComments as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[2] as unknown[];
    expect(postedComments).toEqual([]);
  });

  it("strips hallucinated comments before calling the provider (only in-diff paths sent)", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const hallucinated = [
      "REVIEW_RESULT_START",
      JSON.stringify({
        comments: [
          { file: "src/a.ts", line: 1, message: "Real", severity: "error" },
          { file: "src/ghost.ts", line: 9, message: "Hallucinated", severity: "error" },
        ],
        summary: "blocking",
        vote: -1,
        replies: [],
      }),
      "REVIEW_RESULT_END",
    ].join("\n");
    const { runner } = makeWorkspaceRunner(hallucinated);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    const postedComments = (mocks.provider.postReviewComments as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[2] as unknown[];
    expect(postedComments).toHaveLength(1);
    expect((postedComments[0] as { file: string }).file).toBe("src/a.ts");
    expect(mocks.provider.postReviewComments).not.toHaveBeenCalledWith(
      expect.anything(), expect.anything(),
      expect.arrayContaining([expect.objectContaining({ file: "src/ghost.ts" })]),
      expect.anything()
    );
  });

  it("does not record or fold out-of-diff comments (only addressable paths persisted)", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const recorded: Array<{ file: string }> = [];
    (mocks.store.markReviewCommentsPosted as ReturnType<typeof vi.fn>).mockImplementation(
      async (_taskId: unknown, _changeId: unknown, comments: Array<{ file: string }>) => {
        recorded.push(...comments);
      }
    );
    // The hallucinated comment is below the inline-severity threshold, so before
    // the fix it would be folded into the summary AND recorded in
    // posted_review_comments even though postReview drops it before posting.
    const hallucinated = [
      "REVIEW_RESULT_START",
      JSON.stringify({
        comments: [
          { file: "src/a.ts", line: 1, message: "Real", severity: "error" },
          { file: "src/ghost.ts", line: 9, message: "Hallucinated", severity: "nit" },
        ],
        summary: "blocking",
        vote: -1,
        replies: [],
      }),
      "REVIEW_RESULT_END",
    ].join("\n");
    const { runner } = makeWorkspaceRunner(hallucinated);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    // Only the in-diff comment is recorded into posted_review_comments.
    expect(recorded.map((c) => c.file)).toEqual(["src/a.ts"]);
    // The folded-summary appendix never mentions the out-of-diff path.
    const summaryArg = (mocks.provider.vote as ReturnType<typeof vi.fn>).mock.calls[0]?.[3] as string;
    expect(summaryArg).not.toContain("src/ghost.ts");
  });

  it("checks out and analyzes the latest patchset before posting a superseded review", async () => {
    // The first pass uses patchset 2, but patchset 3 arrives while the agent
    // runs. Patchset 3 must be checked out and analyzed by a second pass before
    // any provider side effect is posted.
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(makeDetails({ currentPatchset: 2 })) // clone/apply: reviewed patchset
      .mockResolvedValueOnce(makeDetails({ currentPatchset: 3 })) // fresh fetch before posting
      .mockResolvedValue(makeDetails({ currentPatchset: 3 })); // rerun + post-check: still OPEN
    (mocks.provider.getChangeDiff as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(makeDiff({ patchset: 2 }))
      .mockResolvedValueOnce(makeDiff({ patchset: 3 }));

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await orch.runReview(initial.taskId);

    expect(runner.applyPriorPatchset).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({ patchset: 2 })
    );
    expect(runner.applyPriorPatchset).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({ patchset: 3 })
    );
    expect(mocks.provider.getChangeDiff).toHaveBeenNthCalledWith(1, CHANGE_ID, 2, expect.any(AbortSignal));
    expect(mocks.provider.getChangeDiff).toHaveBeenNthCalledWith(2, CHANGE_ID, 3, expect.any(AbortSignal));
    expect(runner.runReviewInDocker).toHaveBeenCalledTimes(2);
    expect(mocks.provider.postReviewComments).toHaveBeenCalledWith(
      CHANGE_ID,
      3,
      [{ file: "src/a.ts", line: 1, message: "Bug", severity: "error" }],
      "blocking",
      undefined,
      expect.any(AbortSignal),
    );
    expect(mocks.provider.vote).toHaveBeenCalledWith(CHANGE_ID, 3, -1, "blocking", expect.any(AbortSignal));
    expect(mocks.store.setReviewedPatchset).toHaveBeenCalledWith(initial.taskId, 3);
    expect(mocks.provider.postReviewComments).toHaveBeenCalledTimes(1);
    expect(mocks.provider.vote).toHaveBeenCalledTimes(1);
  });

  it("discards output when the change closes before posting", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(makeDetails({ currentPatchset: 2, status: "OPEN" }))
      .mockResolvedValueOnce(makeDetails({ currentPatchset: 2, status: "MERGED" }));

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await orch.runReview(initial.taskId);

    expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
    expect(mocks.provider.vote).not.toHaveBeenCalled();
    expect(mocks.store.markReviewCommentsPosted).not.toHaveBeenCalled();
    expect(mocks.store.setReviewedPatchset).not.toHaveBeenCalled();
    expect(mocks.store.task?.state).toBe("REVIEW_DONE");
  });

  it("skips postReviewComments when all comments are outside the diff and summary is empty", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const allFiltered = [
      "REVIEW_RESULT_START",
      JSON.stringify({
        comments: [{ file: "src/ghost.ts", line: 9, message: "Hallucinated", severity: "error" }],
        summary: "",
        vote: -1,
        replies: [],
      }),
      "REVIEW_RESULT_END",
    ].join("\n");
    const { runner } = makeWorkspaceRunner(allFiltered);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
    expect(mocks.provider.vote).toHaveBeenCalledWith(
      CHANGE_ID,
      2,
      expect.any(Number),
      "",
      expect.any(AbortSignal),
    );
  });

  it("passes all comments through when diff has no files (no filtering applied)", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    (mocks.provider.getChangeDiff as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDiff({ files: [] })
    );
    const { runner } = makeWorkspaceRunner();
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(mocks.provider.postReviewComments).toHaveBeenCalledWith(
      CHANGE_ID,
      2,
      [{ file: "src/a.ts", line: 1, message: "Bug", severity: "error" }],
      "blocking",
      undefined,
      expect.any(AbortSignal),
    );
  });

  it("transitions to REVIEW_DONE when the change is no longer OPEN after commenting", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(makeDetails({ status: "OPEN" }))
      .mockResolvedValueOnce(makeDetails({ status: "OPEN" }))
      .mockResolvedValueOnce(makeDetails({ status: "MERGED" }));

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await orch.runReview(initial.taskId);
    const transitions = mocks.store.transition.mock.calls.map((c: [unknown, unknown]) => c[1]);
    expect(transitions[transitions.length - 1]).toBe("REVIEW_DONE");
  });

  it("clones repository from Gerrit SSH config and applies the patchset", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", projectId: makeProjectId("proj-1") });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(mocks.store.getProjectById).toHaveBeenCalledWith(makeProjectId("proj-1"));
    expect(runner.prepareProjectWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining([
        expect.objectContaining({
          repoKey: "p",
          cloneUrl: `${GERRIT_SSH_BASE}/p`,
          targetBranch: "main",
          sshKeyPath: "/path/to/key",
        }),
      ]),
      undefined,
      undefined,
      expect.any(AbortSignal),
      { historyDepth: 50 },
    );
    expect(runner.applyPriorPatchset).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ revisionNumber: 42, patchset: 2, ...PATCHSET_OPTIONS })
    );
    expect(runner.runReviewInDocker).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        projectId: makeProjectId("proj-1"),
        changeId: CHANGE_ID,
        revisionNumber: 42,
        patchset: 2,
        agentToken: "gh_test_token",
        prompt: expect.any(String),
        systemPrompt: expect.stringContaining("You are a code reviewer."),
        reviewOutputSchema: expect.objectContaining({
          required: expect.arrayContaining(["vote"]),
        }),
        agentAdapter: expect.anything(),
      }),
      expect.objectContaining({ onStderrChunk: expect.any(Function) }),
    );
    expect(runner.destroyWorkspace).toHaveBeenCalledOnce();
  });

  it("uses the current MCP servers after a queued review acquires its slot", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", projectId: makeProjectId("proj-1") });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const mcpServers = [{ name: "tracker", description: "", url: "https://tracker.example.com/mcp", headers: {}, tools: ["search"] }];
    const resolveMcpServers = vi.fn(async () => mcpServers);
    const resolveAgentForProject = vi.fn(async () => ({
      adapter: { name: "copilot" } as AgentAdapter,
      concurrency: { integrationKey: "copilot-1", perIntegration: 1 },
      reviewStrategy: "ve_direct" as const,
      resolveMcpServers,
      model: undefined,
      token: "gh_test_token",
      systemPrompt: "You are a code reviewer.",
      instructionsPrompt: "Review the code changes.",
    }));

    const concurrencyTracker = {
      acquireWhenAvailable: vi.fn(async () => {
        expect(resolveMcpServers).not.toHaveBeenCalled();
        resolveMcpServers.mockResolvedValue([]);
        return {} as import("../../src/orchestrator/concurrencyTracker.js").ConcurrencyLease;
      }),
      release: vi.fn(),
    };
    await new ReviewOrchestrator(makeDeps(mocks, runner, { resolveAgentForProject, concurrencyTracker })).runReview(initial.taskId);

    expect(resolveMcpServers).toHaveBeenCalledOnce();
    expect(runner.runReviewInDocker).toHaveBeenCalledOnce();
    expect(runner.runReviewInDocker.mock.calls[0]?.[1]).not.toHaveProperty("mcpServers");
  });

  it("clones the discovered system next to the reviewed repository and maps it in the prompt", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", projectId: makeProjectId("proj-1") });
    const mocks = makeMocks(initial);
    mocks.store.getProjectReviewConfig = vi.fn(async () => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "manual" as const,
      systemContext: { enabled: true, include: ["team/inc"], exclude: ["other"] },
    }));
    const { runner, handle } = makeWorkspaceRunner();
    handle.hostWorkspacePath = await mkdtemp(join(tmpdir(), "ve-review-system-"));
    await mkdir(join(handle.hostWorkspacePath, "ve-review-context/team/inc"), { recursive: true });
    const execGitInVolume = vi.fn(async (_handle: unknown, _args: string[], subPath?: string) => {
      if (subPath === "ve-review-context/team/inc") return "true\n\n0123456789abcdef0123456789abcdef01234567\n";
      throw new Error("not a directory");
    });
    (runner as unknown as Record<string, unknown>)["execGitInVolume"] = execGitInVolume;
    const listSystemRepositories = vi.fn(async () => ["p", "other", "cli-tools", "team/elsewhere"]);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, { listSystemRepositories }));

    await orch.runReview(initial.taskId);

    const targets = runner.prepareProjectWorkspace.mock.calls[0]?.[1] as Array<Record<string, unknown>>;
    expect(targets.map((target) => [target["repoKey"], target["localPath"], target["targetBranch"]])).toEqual([
      ["p", ".", "main"],
      ["team/inc", "ve-review-context/team/inc", ""],
      ["cli-tools", "ve-review-context/cli-tools", ""],
    ]);
    expect(targets[1]).toMatchObject({ cloneUrl: `${GERRIT_SSH_BASE}/team/inc`, sshKeyPath: "/path/to/key", role: "related" });
    const prompt = (runner.runReviewInDocker.mock.calls[0]?.[1] as { prompt: string }).prompt;
    expect(prompt).toContain("## System context");
    expect(prompt).toContain("`ve-review-context/SYSTEM.md`");
    expect(prompt).toContain("never comment on files under `ve-review-context/`");
    expect(runner.runReviewInDocker.mock.calls[0]?.[1]).toMatchObject({ systemContext: true });
    await rm(handle.hostWorkspacePath, { recursive: true, force: true });
    const savedCycle = (mocks.store.saveAgentCycle as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[2] as { agentEvents: Array<{ type: string; data: unknown }> };
    const prepared = savedCycle.agentEvents.find((event) => event.type === "review.context_prepared");
    expect(prepared?.data).toMatchObject({
      selected: 2,
      cloned: [{ repo: "team/inc", commit: "0123456789abcdef0123456789abcdef01234567" }],
      missing: ["cli-tools"],
    });
  });

  it.each(["aider", "goose"] as const)("rejects system context on %s before cloning", async (name) => {
    const initial = makeTask({ state: "REVIEW_PENDING", projectId: makeProjectId("proj-1") });
    const mocks = makeMocks(initial);
    mocks.store.getProjectReviewConfig = vi.fn(async () => ({
      integrationId: "gerrit-1",
      repos: ["p"],
      assignmentMode: "manual" as const,
      systemContext: { enabled: true, include: [], exclude: [] },
    }));
    const { runner } = makeWorkspaceRunner();
    const deps = makeDeps(mocks, runner);
    const orch = new ReviewOrchestrator({
      ...deps,
      resolveAgentForProject: async (project) => {
        const runtime = await deps.resolveAgentForProject(project);
        if (runtime === null) throw new Error("Missing test agent");
        return { ...runtime, adapter: { ...runtime.adapter, name } };
      },
    });

    await expect(orch.runReview(initial.taskId)).rejects.toThrow(`${name} cannot read system context files`);
    expect(runner.prepareProjectWorkspace).not.toHaveBeenCalled();
    expect(runner.runReviewInDocker).not.toHaveBeenCalled();
    expect(mocks.store.transition).toHaveBeenCalledWith(initial.taskId, "REVIEW_FAILED");
  });

  it("weights hosted system context by the outcomes of earlier findings, never Gerrit's", async () => {
    const outcomes = [1, 2, 3].map((n) => ({ message: `Breaks cli-tools/run.sh:${n}`, assessed: true, fixed: n !== 3 }));
    const run = async (kind: "github" | "gerrit") => {
      const initial = makeTask({ state: "REVIEW_PENDING", projectId: makeProjectId("proj-1") });
      const mocks = makeMocks(initial);
      mocks.store.getProjectReviewConfig = vi.fn(async () => ({
        integrationId: "gerrit-1",
        repos: ["p"],
        assignmentMode: "manual" as const,
        systemContext: { enabled: true, include: [], exclude: [] },
      }));
      const getReviewFindingOutcomes = vi.fn(async () => outcomes);
      (mocks.store as unknown as Record<string, unknown>)["getReviewFindingOutcomes"] = getReviewFindingOutcomes;
      const { runner } = makeWorkspaceRunner(kind === "github" ? hostedOutput([]) : undefined);
      if (kind === "github") {
        const postReviewOverview = vi.fn(async () => ({ findings: [], remoteId: "1", advisoryOnly: false }));
        mocks.provider = { ...mocks.provider, kind: "github", postReviewOverview };
      }
      await new ReviewOrchestrator(makeDeps(mocks, runner, { listSystemRepositories: vi.fn(async () => ["p", "cli-tools"]) }))
        .runReview(initial.taskId);
      const savedCycle = (mocks.store.saveAgentCycle as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[2] as { agentEvents: Array<{ type: string; data: unknown }> };
      return { getReviewFindingOutcomes, prepared: savedCycle.agentEvents.find((event) => event.type === "review.context_prepared") };
    };

    const hosted = await run("github");
    expect(hosted.getReviewFindingOutcomes).toHaveBeenCalledWith("proj-1");
    expect(hosted.prepared?.data).toMatchObject({ feedback: [{ repo: "cli-tools", assessed: 3, fixed: 2, weight: 1.1 }] });
    const gerrit = await run("gerrit");
    expect(gerrit.getReviewFindingOutcomes).not.toHaveBeenCalled();
    expect(gerrit.prepared?.data).not.toHaveProperty("feedback");
  });

  it("leaves the workspace and prompt unchanged when system context is off", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", projectId: makeProjectId("proj-1") });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const listSystemRepositories = vi.fn(async () => ["p", "cli-tools"]);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, { listSystemRepositories }));

    await orch.runReview(initial.taskId);

    expect(listSystemRepositories).not.toHaveBeenCalled();
    expect(runner.prepareProjectWorkspace.mock.calls[0]?.[1]).toHaveLength(1);
    expect((runner.runReviewInDocker.mock.calls[0]?.[1] as { prompt: string }).prompt).not.toContain("## System context");
  });

  it("propagates native review strategy to the Docker workspace input", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", projectId: makeProjectId("proj-1") });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const resolveAgentForProject = vi.fn(async () => ({
      adapter: { name: "copilot" } as AgentAdapter,
      concurrency: { integrationKey: "copilot-1", perIntegration: 1 },
      reviewStrategy: "copilot_native" as const,
      model: undefined,
      token: "gh_test_token",
      systemPrompt: "You are a code reviewer.",
      instructionsPrompt: "Review the code changes.",
    }));
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, { resolveAgentForProject }));

    await orch.runReview(initial.taskId);

    expect(runner.runReviewInDocker).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reviewStrategy: "copilot_native", model: undefined }),
      expect.anything(),
    );
  });

  it("passes postCloneScript to prepareProjectWorkspace when non-empty", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", projectId: makeProjectId("proj-1") });
    const mocks = makeMocks(initial);
    mocks.store.getProjectById.mockResolvedValue(
      makeProject({ postCloneScript: "npm ci" })
    );
    const { runner } = makeWorkspaceRunner();
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(runner.prepareProjectWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Array),
      "npm ci",
      undefined,
      expect.any(AbortSignal),
      { historyDepth: 50 },
    );
  });

  it("uses the project-resolved adapter/model/token when it resolves", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", projectId: makeProjectId("proj-1") });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const projectAdapter = { name: "copilot" } as AgentAdapter;
    const resolveAgentForProject = vi.fn(async () => ({
      adapter: projectAdapter,
      concurrency: { integrationKey: "copilot-1", perIntegration: 1 },
      reviewStrategy: "ve_direct" as const,
      model: "gpt-5",
      token: "project-specific-token",
      systemPrompt: "You are the project reviewer.",
      instructionsPrompt: "Review this project.",
    }));
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, { resolveAgentForProject }));

    await orch.runReview(initial.taskId);

    expect(resolveAgentForProject).toHaveBeenCalledWith(expect.objectContaining({ id: makeProjectId("proj-1") }));
    expect(runner.runReviewInDocker).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        agentAdapter: projectAdapter,
        agentToken: "project-specific-token",
        model: "gpt-5",
      }),
      expect.anything()
    );
  });

  it("uses project-resolved prompts and passes the immutable integration schema", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", projectId: makeProjectId("proj-1") });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const resolveAgentForProject = vi.fn(async () => ({
      adapter: { name: "copilot" } as AgentAdapter,
      concurrency: { integrationKey: "copilot-1", perIntegration: 1 },
      reviewStrategy: "ve_direct" as const,
      model: "gpt-5",
      token: "project-specific-token",
      systemPrompt: "Custom review role.",
      instructionsPrompt: "Focus on authorization boundaries.",
    }));
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, { resolveAgentForProject }));

    await orch.runReview(initial.taskId);

    expect(runner.runReviewInDocker).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        prompt: expect.stringContaining("Focus on authorization boundaries."),
        systemPrompt: "Custom review role.",
        reviewOutputSchema: expect.objectContaining({
          required: expect.arrayContaining(["vote"]),
        }),
      }),
      expect.anything()
    );
  });

  it("fails the review when resolveAgentForProject returns null", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", projectId: makeProjectId("proj-1") });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const resolveAgentForProject = vi.fn(async () => null);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, { resolveAgentForProject }));

    await expect(orch.runReview(initial.taskId)).rejects.toThrow("No runnable review agent configured");

    expect(mocks.store.setFailureReason).toHaveBeenCalledWith(
      initial.taskId,
      "No runnable review agent configured for project proj-1"
    );
    expect(mocks.store.transition).toHaveBeenCalledWith(initial.taskId, "REVIEW_FAILED");
    expect(runner.runReviewInDocker).not.toHaveBeenCalled();
  });

  it("fails the review when resolveAgentForProject throws", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", projectId: makeProjectId("proj-1") });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const resolveAgentForProject = vi.fn(async () => { throw new Error("boom"); });
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, { resolveAgentForProject }));

    await expect(orch.runReview(initial.taskId)).rejects.toThrow("boom");

    expect(mocks.store.setFailureReason).toHaveBeenCalledWith(initial.taskId, "boom");
    expect(mocks.store.transition).toHaveBeenCalledWith(initial.taskId, "REVIEW_FAILED");
    expect(runner.runReviewInDocker).not.toHaveBeenCalled();
  });

  it("passes every large diff file to the agent without posting a partial review", async () => {
    const initial = makeTask();
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const largePatch = "+large\n".repeat(10_000);
    mocks.provider.getChangeDiff = vi.fn(async () => makeDiff({
      files: [
        { path: "src/first.ts", status: "modified", patch: largePatch },
        { path: "src/last.ts", status: "modified", patch: "+last file" },
      ],
    }));
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    const prompt = (runner.runReviewInDocker.mock.calls[0]?.[1] as { prompt: string }).prompt;
    expect(prompt).toContain(largePatch);
    expect(prompt).toContain("### src/last.ts (modified)");
    expect(prompt).toContain("+last file");
    expect(prompt).not.toContain("diff truncated");
  });

  it("attaches the complete diff when it exceeds the inline budget", async () => {
    const initial = makeTask();
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const hugePatch = "+generated\n".repeat(50_000);
    mocks.provider.getChangeDiff = vi.fn(async () => makeDiff({
      files: [
        { path: "src/generated.ts", status: "modified", patch: hugePatch },
        { path: "src/last.ts", status: "modified", patch: "+last file" },
      ],
    }));
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    const input = runner.runReviewInDocker.mock.calls[0]?.[1] as {
      prompt: string;
      attachments?: Array<{ fileName: string; content: string }>;
    };
    expect(input.prompt).not.toContain(hugePatch);
    expect(input.prompt).toContain("+last file");
    expect(input.prompt).toContain("`.git/ve-review/change.diff`");
    expect(input.attachments).toHaveLength(1);
    expect(input.attachments?.[0]?.content).toContain(hugePatch);
  });

  it("fails without posting when the provider reports an incomplete diff", async () => {
    const initial = makeTask();
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    mocks.provider.getChangeDiff = vi.fn(async () => {
      throw new Error("diff overflow; cannot review an incomplete diff");
    });
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await expect(orch.runReview(initial.taskId)).rejects.toThrow("diff overflow");
    expect(mocks.store.transition).toHaveBeenCalledWith(initial.taskId, "REVIEW_FAILED");
    expect(runner.runReviewInDocker).not.toHaveBeenCalled();
    expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
    expect(mocks.provider.vote).not.toHaveBeenCalled();
  });

  it("resolves a distinct adapter/model/token per task when projects share an orchestrator", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", projectId: makeProjectId("proj-1") });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const adapterA = { name: "agent-a" } as AgentAdapter;
    const adapterB = { name: "agent-b" } as AgentAdapter;
    const resolveAgentForProject = vi.fn(async (project: ProjectRecord) =>
      project.id === makeProjectId("proj-1")
        ? {
            adapter: adapterA,
            concurrency: { integrationKey: "copilot-a", perIntegration: 1 },
          reviewStrategy: "ve_direct" as const,
            model: "model-a",
            token: "token-a",
            systemPrompt: "System A",
            instructionsPrompt: "Instructions A",
          }
        : {
            adapter: adapterB,
            concurrency: { integrationKey: "copilot-b", perIntegration: 1 },
          reviewStrategy: "ve_direct" as const,
            model: "model-b",
            token: "token-b",
            systemPrompt: "System B",
            instructionsPrompt: "Instructions B",
          }
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, { resolveAgentForProject }));

    await orch.runReview(initial.taskId);
    expect(runner.runReviewInDocker).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ agentAdapter: adapterA, agentToken: "token-a", model: "model-a" }),
      expect.anything()
    );

    const secondTask = makeTask({
      taskId: makeTaskId("review-43-efgh"),
      projectId: makeProjectId("proj-2"),
      state: "REVIEW_PENDING",
    });
    mocks.store.task = secondTask;
    mocks.store.getProjectById.mockResolvedValue(makeProject({ id: makeProjectId("proj-2") }));

    await orch.runReview(secondTask.taskId);
    expect(runner.runReviewInDocker).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ agentAdapter: adapterB, agentToken: "token-b", model: "model-b" }),
      expect.anything()
    );
  });

  it("passes remote skill sources independently of mandatory local skills", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", projectId: makeProjectId("proj-1") });
    const sources = JSON.stringify([{ source: "ssh://skills.example.com/org/agent-skills", skills: ["skill-a"] }]);
    const mocks = makeMocks(initial);
    mocks.store.getProjectById.mockResolvedValue(
      makeProject({ skillSourcesJson: sources })
    );
    const { runner } = makeWorkspaceRunner();
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(runner.runReviewInDocker).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ skillSourcesJson: sources }),
      expect.anything()
    );
  });
});

describe("ReviewOrchestrator.runReview project reconfiguration", () => {
  it("continues review execution when the project now selects another review integration", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    mocks.store.getProjectReviewConfig = vi.fn(async () => ({
      integrationId: "gerrit-replacement",
      repos: ["p"],
      assignmentMode: "manual" as const,
    }));
    const { runner } = makeWorkspaceRunner();
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await expect(orch.runReview(initial.taskId)).resolves.toBeUndefined();
    expect(mocks.store.task?.state).toBe("REVIEW_WATCHING");
    expect(runner.runReviewInDocker).toHaveBeenCalledTimes(1);
    expect(mocks.provider.postReviewComments).toHaveBeenCalledTimes(1);
  });
});

describe("ReviewOrchestrator.runReview - inter-patchset delta", () => {
  it("fetches the delta and injects it into the prompt on a re-review", async () => {
    const initial = makeTask({
      state: "REVIEW_WATCHING",
      cycleCount: 1,
      reviewedPatchset: 2,
      currentPatchset: 3,
    });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();

    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ currentPatchset: 3 })
    );
    const getInterPatchsetDiff = vi.fn(async () =>
      makeDiff({
        patchset: 3,
        files: [{ path: "src/a.ts", status: "modified", patch: "+delta-line" }],
      })
    );
    mocks.provider.getInterPatchsetDiff =
      getInterPatchsetDiff as NonNullable<ReviewProvider["getInterPatchsetDiff"]>;

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await orch.runReview(initial.taskId);

    expect(getInterPatchsetDiff).toHaveBeenCalledWith(
      expect.objectContaining({ changeId: CHANGE_ID, currentPatchset: 3 }),
      2,
      3,
      expect.any(AbortSignal),
    );
    const prompt = runner.runReviewInDocker.mock.calls[0]?.[1]?.prompt as string;
    expect(prompt).toContain("## Changes since last reviewed patchset (PS 2 \u2192 3)");
    expect(prompt).toContain("+delta-line");
  });

  it("fetches a delta when a provider patchset identifier decreases", async () => {
    const initial = makeTask({
      state: "REVIEW_WATCHING",
      cycleCount: 1,
      reviewedPatchset: 9,
      currentPatchset: 8,
    });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();

    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ currentPatchset: 8 })
    );
    const getInterPatchsetDiff = vi.fn(async () =>
      makeDiff({
        patchset: 8,
        files: [{ path: "src/a.ts", status: "modified", patch: "+delta-line" }],
      })
    );
    mocks.provider.getInterPatchsetDiff =
      getInterPatchsetDiff as NonNullable<ReviewProvider["getInterPatchsetDiff"]>;

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await orch.runReview(initial.taskId);

    expect(getInterPatchsetDiff).toHaveBeenCalledWith(
      expect.objectContaining({ changeId: CHANGE_ID, currentPatchset: 8 }),
      9,
      8,
      expect.any(AbortSignal),
    );
    const prompt = runner.runReviewInDocker.mock.calls[0]?.[1]?.prompt as string;
    expect(prompt).toContain("## Changes since last reviewed patchset (PS 9 \u2192 8)");
    expect(prompt).toContain("+delta-line");
  });

  it("does not fetch a delta on the first review (no prior reviewed patchset)", async () => {
    const initial = makeTask({
      state: "REVIEW_PENDING",
      reviewedPatchset: null,
      currentPatchset: 2,
    });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const getInterPatchsetDiff = vi.fn(async () => makeDiff());
    mocks.provider.getInterPatchsetDiff =
      getInterPatchsetDiff as NonNullable<ReviewProvider["getInterPatchsetDiff"]>;

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await orch.runReview(initial.taskId);

    expect(getInterPatchsetDiff).not.toHaveBeenCalled();
    const prompt = runner.runReviewInDocker.mock.calls[0]?.[1]?.prompt as string;
    expect(prompt).not.toContain("## Changes since last reviewed patchset");
  });

  it("does not fetch a delta when the provider lacks getInterPatchsetDiff", async () => {
    const initial = makeTask({
      state: "REVIEW_WATCHING",
      cycleCount: 1,
      reviewedPatchset: 2,
      currentPatchset: 3,
    });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ currentPatchset: 3 })
    );
    // Provider has no getInterPatchsetDiff (default mock omits it).
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await orch.runReview(initial.taskId);

    const prompt = runner.runReviewInDocker.mock.calls[0]?.[1]?.prompt as string;
    expect(prompt).not.toContain("## Changes since last reviewed patchset");
  });

  it("degrades gracefully when the delta fetch fails", async () => {
    const initial = makeTask({
      state: "REVIEW_WATCHING",
      cycleCount: 1,
      reviewedPatchset: 2,
      currentPatchset: 3,
    });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ currentPatchset: 3 })
    );
    mocks.provider.getInterPatchsetDiff = vi.fn(async () => {
      throw new Error("fetch failed");
    }) as NonNullable<ReviewProvider["getInterPatchsetDiff"]>;

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await expect(orch.runReview(initial.taskId)).resolves.toBeUndefined();
    const prompt = runner.runReviewInDocker.mock.calls[0]?.[1]?.prompt as string;
    expect(prompt).not.toContain("## Changes since last reviewed patchset");
  });

  it("does not fetch a delta when reviewedPatchset equals currentPatchset", async () => {
    const initial = makeTask({
      state: "REVIEW_WATCHING",
      cycleCount: 1,
      reviewedPatchset: 3,
      currentPatchset: 3,
    });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ currentPatchset: 3 })
    );
    const getInterPatchsetDiff = vi.fn(async () => makeDiff());
    mocks.provider.getInterPatchsetDiff =
      getInterPatchsetDiff as NonNullable<ReviewProvider["getInterPatchsetDiff"]>;

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await orch.runReview(initial.taskId);

    expect(getInterPatchsetDiff).not.toHaveBeenCalled();
    const prompt = runner.runReviewInDocker.mock.calls[0]?.[1]?.prompt as string;
    expect(prompt).not.toContain("## Changes since last reviewed patchset");
  });

  it("omits the delta section in the prompt when the delta contains no files", async () => {
    const initial = makeTask({
      state: "REVIEW_WATCHING",
      cycleCount: 1,
      reviewedPatchset: 2,
      currentPatchset: 3,
    });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    (mocks.provider.getChangeDetails as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeDetails({ currentPatchset: 3 })
    );
    mocks.provider.getInterPatchsetDiff = vi.fn(async () =>
      makeDiff({ patchset: 3, files: [] })
    ) as NonNullable<ReviewProvider["getInterPatchsetDiff"]>;

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await orch.runReview(initial.taskId);

    const prompt = runner.runReviewInDocker.mock.calls[0]?.[1]?.prompt as string;
    expect(prompt).not.toContain("## Changes since last reviewed patchset");
  });
});

describe("ReviewOrchestrator.runReview - merge commits", () => {
  const MERGE = {
    parents: ["p1", "p2"] as [string, string],
    mergedCommits: [{ sha: "s1", subject: "Port the device server to Python" }],
  };

  function reviewOutput(comments: Array<{ file: string; line: number; message: string; severity: string }>): string {
    return [
      "REVIEW_RESULT_START",
      JSON.stringify({ comments, summary: "merge review", vote: -1, replies: [] }),
      "REVIEW_RESULT_END",
    ].join("\n");
  }

  function makeConcurrencyTracker() {
    const lease = {} as import("../../src/orchestrator/concurrencyTracker.js").ConcurrencyLease;
    return { lease, tracker: { acquireWhenAvailable: vi.fn().mockResolvedValue(lease), release: vi.fn() } };
  }

  it("posts inline comments only on files the provider accepts for the merge", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    vi.mocked(mocks.provider.getChangeDiff).mockResolvedValue(makeDiff({
      files: [
        { path: "src/a.ts", status: "modified", patch: "+resolution" },
        { path: "src/b.ts", status: "modified", patch: "+edit" },
      ],
      merge: { ...MERGE, commentableFiles: ["src/a.ts"] },
    }));
    const { runner } = makeWorkspaceRunner(reviewOutput([
      { file: "src/a.ts", line: 1, message: "Resolution drops a guard", severity: "error" },
      { file: "src/b.ts", line: 1, message: "Not commentable", severity: "error" },
    ]));

    await new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId);

    expect(mocks.provider.postReviewComments).toHaveBeenCalledWith(
      CHANGE_ID,
      2,
      [{ file: "src/a.ts", line: 1, message: "Resolution drops a guard", severity: "error" }],
      "merge review",
      undefined,
      expect.any(AbortSignal),
    );
    const prompt = runner.runReviewInDocker.mock.calls[0]?.[1]?.prompt as string;
    expect(prompt).toContain("## Merge commit");
  });

  it("drops every inline comment when no merge file accepts comments", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    vi.mocked(mocks.provider.getChangeDiff).mockResolvedValue(makeDiff({
      merge: { ...MERGE, commentableFiles: [] },
    }));
    const { runner } = makeWorkspaceRunner();

    await new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId);

    expect(mocks.provider.postReviewComments).toHaveBeenCalledWith(
      CHANGE_ID, 2, [], "blocking", undefined, expect.any(AbortSignal),
    );
    expect(mocks.store.markReviewCommentsPosted).not.toHaveBeenCalled();
  });

  it.each([{ commentableFiles: [] }, { commentableFiles: ["src/a.ts"] }])("publishes summary-only merge findings despite an unchanged vote ($commentableFiles)", async ({ commentableFiles }) => {
    const initial = makeTask({ state: "REVIEW_WATCHING", cycleCount: 1, reviewedPatchset: 1 });
    const mocks = makeMocks(initial);
    vi.mocked(mocks.provider.getChangeDiff).mockResolvedValue(makeDiff({
      merge: { ...MERGE, commentableFiles },
    }));
    vi.mocked(mocks.store.getAgentCycles).mockResolvedValue([
      { result: { summary: "Earlier finding", metadata: { vote: -1 } } },
    ]);
    const { runner } = makeWorkspaceRunner(reviewOutput([]));

    await new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId);

    expect(runner.runReviewInDocker).toHaveBeenCalledOnce();
    expect(mocks.provider.postReviewComments).toHaveBeenCalledWith(
      CHANGE_ID, 2, [], "merge review", undefined, expect.any(AbortSignal),
    );
    expect(mocks.provider.vote).toHaveBeenCalledWith(
      CHANGE_ID, 2, -1, "merge review", expect.any(AbortSignal),
    );
    expect(mocks.store.setReviewedPatchset).toHaveBeenCalledWith(initial.taskId, 2);
  });

  it("skips the agent for a clean merge and posts a neutral message", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    vi.mocked(mocks.provider.getChangeDiff).mockResolvedValue(makeDiff({
      files: [],
      merge: { ...MERGE, commentableFiles: [] },
    }));
    const { runner } = makeWorkspaceRunner();
    const { lease, tracker } = makeConcurrencyTracker();

    await new ReviewOrchestrator(makeDeps(mocks, runner, { concurrencyTracker: tracker as never }))
      .runReview(initial.taskId);

    expect(runner.createWorkspace).not.toHaveBeenCalled();
    expect(runner.runReviewInDocker).not.toHaveBeenCalled();
    expect(tracker.release).toHaveBeenCalledExactlyOnceWith(lease);
    expect(mocks.provider.postReviewComments).toHaveBeenCalledWith(
      CHANGE_ID, 2, [], expect.stringContaining("no review needs to be run"), undefined, expect.any(AbortSignal),
    );
    expect(mocks.provider.vote).toHaveBeenCalledWith(
      CHANGE_ID, 2, 0, expect.stringContaining("Clean merge"), expect.any(AbortSignal),
    );
    expect(mocks.store.setReviewedPatchset).toHaveBeenCalledWith(initial.taskId, 2);
    expect(mocks.store.saveAgentCycle).toHaveBeenLastCalledWith(initial.taskId, 1, expect.objectContaining({
      status: "success",
      metadata: expect.objectContaining({ vote: 0, agentSkipped: "clean_merge" }),
    }));
    expect(mocks.store.task?.state).toBe("REVIEW_WATCHING");
  });

  it("stays silent on a clean-merge re-review with an unchanged neutral verdict", async () => {
    const initial = makeTask({ state: "REVIEW_WATCHING", cycleCount: 1, reviewedPatchset: 1 });
    const mocks = makeMocks(initial);
    vi.mocked(mocks.provider.getChangeDiff).mockResolvedValue(makeDiff({
      files: [],
      merge: { ...MERGE, commentableFiles: [] },
    }));
    vi.mocked(mocks.store.getAgentCycles).mockResolvedValue([{ result: { metadata: { vote: 0 } } }]);
    const { runner } = makeWorkspaceRunner();

    await new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId);

    expect(runner.runReviewInDocker).not.toHaveBeenCalled();
    expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
    expect(mocks.provider.vote).not.toHaveBeenCalled();
    expect(mocks.store.setReviewedPatchset).toHaveBeenCalledWith(initial.taskId, 2);
  });

  it("does not fetch an inter-patchset delta for a merge", async () => {
    const initial = makeTask({
      state: "REVIEW_WATCHING",
      cycleCount: 1,
      reviewedPatchset: 2,
      currentPatchset: 3,
    });
    const mocks = makeMocks(initial);
    vi.mocked(mocks.provider.getChangeDetails).mockResolvedValue(makeDetails({ currentPatchset: 3 }));
    vi.mocked(mocks.provider.getChangeDiff).mockResolvedValue(makeDiff({
      patchset: 3,
      merge: { ...MERGE, commentableFiles: ["src/a.ts"] },
    }));
    const getInterPatchsetDiff = vi.fn(async () => makeDiff({ patchset: 3 }));
    mocks.provider.getInterPatchsetDiff =
      getInterPatchsetDiff as NonNullable<ReviewProvider["getInterPatchsetDiff"]>;
    const { runner } = makeWorkspaceRunner();

    await new ReviewOrchestrator(makeDeps(mocks, runner)).runReview(initial.taskId);

    expect(getInterPatchsetDiff).not.toHaveBeenCalled();
    expect(runner.runReviewInDocker).toHaveBeenCalledOnce();
  });
});

describe("ReviewOrchestrator.runReview â failure paths", () => {
  it("times out while loading change details before creating a workspace", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    vi.spyOn(mocks.provider, "getChangeDetails").mockReturnValue(new Promise(() => undefined));
    const { runner } = makeWorkspaceRunner();
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, { agentTimeoutMs: 1 }));

    await expect(orch.runReview(initial.taskId)).rejects.toThrow("Review timed out after 1ms");

    expect(runner.createWorkspace).not.toHaveBeenCalled();
    expect(mocks.store.transition).toHaveBeenCalledWith(initial.taskId, "REVIEW_FAILED");
  });

  it("aborts a stalled workspace clone and still destroys the workspace", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    let cloneSignal: AbortSignal | undefined;
    runner.prepareProjectWorkspace.mockImplementation((_handle, _targets, _script, _knownHosts, signal) => {
      cloneSignal = signal;
      return new Promise<import("../../src/interfaces.js").CloneResult>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, { agentTimeoutMs: 1 }));

    await expect(orch.runReview(initial.taskId)).rejects.toThrow("Review timed out after 1ms");

    expect(cloneSignal?.aborted).toBe(true);
    expect(runner.destroyWorkspace).toHaveBeenCalledOnce();
    expect(runner.runReviewInDocker).not.toHaveBeenCalled();
  });

  it("marks a claimed review failed when cycle allocation fails", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    mocks.store.startAgentCycle.mockRejectedValue(new Error("disk full"));
    const { runner } = makeWorkspaceRunner();
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await expect(orch.runReview(initial.taskId)).rejects.toThrow("disk full");

    expect(mocks.store.setFailureReason).toHaveBeenCalledWith(initial.taskId, "disk full");
    expect(mocks.store.transition).toHaveBeenCalledWith(initial.taskId, "REVIEW_FAILED");
    expect(runner.createWorkspace).not.toHaveBeenCalled();
  });

  it("holds review agent capacity from the start of a pass until workspace cleanup", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const lease = {} as import("../../src/orchestrator/concurrencyTracker.js").ConcurrencyLease;
    const concurrencyTracker = {
      acquireWhenAvailable: vi.fn().mockResolvedValue(lease),
      release: vi.fn(),
    };
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, {
      concurrencyTracker: concurrencyTracker as never,
    }));

    await orch.runReview(initial.taskId);

    expect(concurrencyTracker.acquireWhenAvailable).toHaveBeenCalledWith(
      makeProjectId("proj-1"),
      "agent-1",
      expect.any(AbortSignal),
      initial.taskId,
      expect.any(Number),
      { integrationKey: "copilot-1", perIntegration: 1 },
    );
    expect(concurrencyTracker.release).toHaveBeenCalledOnce();
    expect(concurrencyTracker.release).toHaveBeenCalledWith(lease);
  });

  it("waits for an agent slot before fetching review details or diffs", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const lease = {} as import("../../src/orchestrator/concurrencyTracker.js").ConcurrencyLease;
    let grantLease: ((value: typeof lease) => void) | undefined;
    const concurrencyTracker = {
      acquireWhenAvailable: vi.fn(() => new Promise<typeof lease>((resolve) => {
        grantLease = resolve;
      })),
      release: vi.fn(),
    };
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, {
      concurrencyTracker: concurrencyTracker as never,
    }));

    const review = orch.runReview(initial.taskId);
    await vi.waitFor(() => expect(concurrencyTracker.acquireWhenAvailable).toHaveBeenCalledOnce());
    const detailsBeforeSlot = vi.mocked(mocks.provider.getChangeDetails).mock.calls.length;
    const diffsBeforeSlot = vi.mocked(mocks.provider.getChangeDiff).mock.calls.length;
    grantLease?.(lease);
    await review;

    expect(detailsBeforeSlot).toBe(0);
    expect(diffsBeforeSlot).toBe(0);
    expect(mocks.provider.getChangeDiff).toHaveBeenCalledOnce();
    expect(concurrencyTracker.release).toHaveBeenCalledWith(lease);
  });

  it("releases the review slot if fetching the diff fails", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    vi.mocked(mocks.provider.getChangeDiff).mockRejectedValue(new Error("No space left on device"));
    const { runner } = makeWorkspaceRunner();
    const lease = {} as import("../../src/orchestrator/concurrencyTracker.js").ConcurrencyLease;
    const concurrencyTracker = {
      acquireWhenAvailable: vi.fn().mockResolvedValue(lease),
      release: vi.fn(),
    };
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, {
      concurrencyTracker: concurrencyTracker as never,
    }));

    await expect(orch.runReview(initial.taskId)).rejects.toThrow("No space left on device");

    expect(concurrencyTracker.release).toHaveBeenCalledExactlyOnceWith(lease);
    expect(runner.createWorkspace).not.toHaveBeenCalled();
  });

  it("releases the review slot if fetching review details fails after queueing", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    vi.mocked(mocks.provider.getChangeDetails).mockRejectedValue(new Error("upstream unavailable"));
    const { runner } = makeWorkspaceRunner();
    const lease = {} as import("../../src/orchestrator/concurrencyTracker.js").ConcurrencyLease;
    const concurrencyTracker = {
      acquireWhenAvailable: vi.fn().mockResolvedValue(lease),
      release: vi.fn(),
    };
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, {
      concurrencyTracker: concurrencyTracker as never,
    }));

    await expect(orch.runReview(initial.taskId)).rejects.toThrow("upstream unavailable");

    expect(concurrencyTracker.acquireWhenAvailable).toHaveBeenCalledOnce();
    expect(concurrencyTracker.release).toHaveBeenCalledExactlyOnceWith(lease);
    expect(mocks.provider.getChangeDiff).not.toHaveBeenCalled();
    expect(runner.createWorkspace).not.toHaveBeenCalled();
  });

  it("does not consume the review execution timeout while waiting for agent capacity", async () => {
    vi.useFakeTimers();
    try {
      const initial = makeTask({ state: "REVIEW_PENDING" });
      const mocks = makeMocks(initial);
      const { runner } = makeWorkspaceRunner();
      const lease = {} as import("../../src/orchestrator/concurrencyTracker.js").ConcurrencyLease;
      let grantLease: ((value: typeof lease) => void) | undefined;
      let queueSignal: AbortSignal | undefined;
      const lifecycleCoordinator = new TaskLifecycleCoordinator();
      const concurrencyTracker = {
        acquireWhenAvailable: vi.fn((_projectId, _agentId, signal: AbortSignal) => {
          queueSignal = signal;
          return new Promise<typeof lease>((resolve) => {
            grantLease = resolve;
          });
        }),
        release: vi.fn(),
      };
      const orch = new ReviewOrchestrator(makeDeps(mocks, runner, {
        concurrencyTracker: concurrencyTracker as never,
        lifecycleCoordinator,
        agentTimeoutMs: 100,
      }));
      let outcome: "pending" | "resolved" | "rejected" = "pending";
      const reviewPromise = orch.runReview(initial.taskId).then(
        () => { outcome = "resolved"; },
        () => { outcome = "rejected"; },
      );

      await vi.advanceTimersByTimeAsync(1_000);

      expect(concurrencyTracker.acquireWhenAvailable).toHaveBeenCalledOnce();
      expect(outcome).toBe("pending");
      expect(queueSignal?.aborted).toBe(false);
      expect(runner.createWorkspace).not.toHaveBeenCalled();

      grantLease?.(lease);
      await reviewPromise;

      expect(outcome).toBe("resolved");
      expect(runner.runReviewInDocker).toHaveBeenCalledOnce();
      expect(concurrencyTracker.release).toHaveBeenCalledWith(lease);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a queued review when no lifecycle coordinator is available", async () => {
    vi.useFakeTimers();
    try {
      const initial = makeTask({ state: "REVIEW_PENDING" });
      const mocks = makeMocks(initial);
      const { runner } = makeWorkspaceRunner();
      type TestLease = import("../../src/orchestrator/concurrencyTracker.js").ConcurrencyLease;
      let queueSignal: AbortSignal | undefined;
      const concurrencyTracker = {
        acquireWhenAvailable: vi.fn((_projectId, _agentId, signal: AbortSignal) => {
          queueSignal = signal;
          return new Promise<TestLease>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }),
        release: vi.fn(),
      };
      const orch = new ReviewOrchestrator(makeDeps(mocks, runner, {
        concurrencyTracker: concurrencyTracker as never,
        agentTimeoutMs: 100,
      }));
      let outcome: "pending" | "resolved" | "rejected" = "pending";
      const reviewPromise = orch.runReview(initial.taskId).then(
        () => { outcome = "resolved"; },
        () => { outcome = "rejected"; },
      );

      await vi.waitFor(() => expect(concurrencyTracker.acquireWhenAvailable).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(100);
      await reviewPromise;

      expect(outcome).toBe("rejected");
      expect(queueSignal?.aborted).toBe(true);
      expect(runner.createWorkspace).not.toHaveBeenCalled();
      expect(concurrencyTracker.release).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("requeues a review whose slot was still queued when shutdown began", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const concurrencyTracker = {
      acquireWhenAvailable: vi.fn().mockRejectedValue(new ConcurrencyDrainError()),
      release: vi.fn(),
    };
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, {
      concurrencyTracker: concurrencyTracker as never,
      lifecycleCoordinator: new TaskLifecycleCoordinator(),
    }));

    await expect(orch.runReview(initial.taskId)).resolves.toBeUndefined();

    expect(mocks.store.transition).toHaveBeenCalledWith(
      initial.taskId, "REVIEW_PENDING", { reason: "shutdown-before-agent-start" }, "REVIEW_RUNNING",
    );
    expect(mocks.store.transition).not.toHaveBeenCalledWith(initial.taskId, "REVIEW_FAILED");
    expect(mocks.store.saveAgentCycle).toHaveBeenCalledWith(initial.taskId, expect.any(Number), expect.objectContaining({
      metadata: expect.objectContaining({ deferredByShutdown: true }),
    }));
    expect(runner.createWorkspace).not.toHaveBeenCalled();
    expect(concurrencyTracker.release).not.toHaveBeenCalled();
  });

  it("cancels a queued review through the shared lifecycle coordinator", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const lifecycleCoordinator = new TaskLifecycleCoordinator();
    let queueSignal: AbortSignal | undefined;
    const concurrencyTracker = {
      acquireWhenAvailable: vi.fn((_projectId, _agentId, signal: AbortSignal) => {
        queueSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }),
      release: vi.fn(),
    };
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, {
      concurrencyTracker: concurrencyTracker as never,
      lifecycleCoordinator,
      agentTimeoutMs: 100,
    }));

    const review = orch.runReview(initial.taskId);
    await vi.waitFor(() => expect(concurrencyTracker.acquireWhenAvailable).toHaveBeenCalledOnce());
    const mutate = lifecycleCoordinator.cancelTaskAndRun(initial.taskId, async () => {
      expect(queueSignal?.aborted).toBe(true);
      mocks.store.task = makeTask({ ...mocks.store.task, state: "ABANDONED" });
    });

    await Promise.all([review, mutate]);
    expect(runner.createWorkspace).not.toHaveBeenCalled();
    expect(concurrencyTracker.release).not.toHaveBeenCalled();
    expect(mocks.store.task?.state).toBe("ABANDONED");
  });

  it("starts a fresh review execution timeout after agent capacity is acquired", async () => {
    vi.useFakeTimers();
    try {
      const initial = makeTask({ state: "REVIEW_PENDING" });
      const mocks = makeMocks(initial);
      const { runner } = makeWorkspaceRunner();
      const lease = {} as import("../../src/orchestrator/concurrencyTracker.js").ConcurrencyLease;
      let grantLease: ((value: typeof lease) => void) | undefined;
      let agentSignal: AbortSignal | undefined;
      const lifecycleCoordinator = new TaskLifecycleCoordinator();
      const concurrencyTracker = {
        acquireWhenAvailable: vi.fn(() => new Promise<typeof lease>((resolve) => {
          grantLease = resolve;
        })),
        release: vi.fn(),
      };
      runner.runReviewInDocker.mockImplementation(
        async (_handle: unknown, input: { abortSignal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            agentSignal = input.abortSignal;
            input.abortSignal?.addEventListener("abort", () => reject(input.abortSignal?.reason), {
              once: true,
            });
          }),
      );
      const orch = new ReviewOrchestrator(makeDeps(mocks, runner, {
        concurrencyTracker: concurrencyTracker as never,
        lifecycleCoordinator,
        agentTimeoutMs: 100,
      }));

      const review = orch.runReview(initial.taskId);
      const rejected = expect(review).rejects.toThrow("Review timed out after 100ms");
      await vi.advanceTimersByTimeAsync(1_000);
      grantLease?.(lease);
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.runReviewInDocker).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(99);
      expect(agentSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await rejected;

      expect(agentSignal?.aborted).toBe(true);
      expect(runner.destroyWorkspace).toHaveBeenCalledOnce();
      expect(concurrencyTracker.release).toHaveBeenCalledWith(lease);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats a lost concurrent review claim as a benign duplicate invocation", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    mocks.store.getTask
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(initial)
      .mockImplementation(async () => mocks.store.task ?? null);
    mocks.store.transition.mockImplementation(async (
      _id: unknown,
      to: TaskState,
      _metadata?: Record<string, unknown>,
      expectedFromState?: TaskState,
    ) => {
      const current = mocks.store.task as Task;
      if (expectedFromState !== undefined && current.state !== expectedFromState) {
        throw new Error(`Task state changed concurrently: ${initial.taskId}`);
      }
      if (current.state !== to) mocks.store.task = { ...current, state: to };
      return mocks.store.task as Task;
    });
    const { runner } = makeWorkspaceRunner();
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await expect(Promise.all([
      orch.runReview(initial.taskId),
      orch.runReview(initial.taskId),
    ])).resolves.toEqual([undefined, undefined]);

    expect(runner.runReviewInDocker).toHaveBeenCalledOnce();
    expect(mocks.store.startAgentCycle).toHaveBeenCalledOnce();
    expect(mocks.store.transition).not.toHaveBeenCalledWith(initial.taskId, "REVIEW_FAILED");
  });

  it("reuses the interrupted running cycle during recovery", async () => {
    const initial = makeTask({ state: "REVIEW_RUNNING", cycleCount: 1 });
    const mocks = makeMocks(initial);
    mocks.store.getAgentCycles.mockResolvedValue([{
      id: 7,
      taskId: initial.taskId,
      cycleNumber: 1,
      result: { status: "running", modifiedFiles: [], summary: "", agentLogs: "", metadata: { reviewMode: true } },
      validationResult: null,
      createdAt: new Date(),
      cost: null,
    }]);
    const { runner } = makeWorkspaceRunner();
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.recoverReview(initial.taskId);

    expect(mocks.store.startAgentCycle).not.toHaveBeenCalled();
    expect(mocks.store.saveAgentCycle).toHaveBeenLastCalledWith(
      initial.taskId,
      1,
      expect.objectContaining({ status: "success" }),
    );
  });

  it("publishes the running cycle before the review container completes", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    let completeReview: ((value: { rawOutput: string }) => void) | undefined;
    runner.runReviewInDocker.mockImplementationOnce(
      async () => new Promise<{ rawOutput: string }>((resolve) => {
        completeReview = resolve;
      }),
    );

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    const run = orch.runReview(initial.taskId);

    await vi.waitFor(() => {
      expect(mocks.store.saveAgentCycle).toHaveBeenCalledWith(
        initial.taskId,
        1,
        expect.objectContaining({ status: "running" }),
      );
    });

    completeReview?.({ rawOutput: GOOD_RAW_OUTPUT });
    await run;
    expect(mocks.store.saveAgentCycle).toHaveBeenLastCalledWith(
      initial.taskId,
      1,
      expect.objectContaining({ status: "success" }),
    );
  });

  it("finalizes the running cycle when the review becomes inactive", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    mocks.store.getTask
      .mockResolvedValueOnce(initial)
      .mockResolvedValue(makeTask({ state: "REVIEW_DONE" }));
    const { runner } = makeWorkspaceRunner();
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(mocks.store.saveAgentCycle).toHaveBeenLastCalledWith(
      initial.taskId,
      1,
      expect.objectContaining({
        status: "failed",
        summary: "Review stopped because task is no longer active",
      }),
    );
  });

  it("marks task REVIEW_FAILED and rethrows on runReviewInDocker failure", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    runner.runReviewInDocker.mockRejectedValueOnce(new Error("container crashed"));

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await expect(orch.runReview(initial.taskId)).rejects.toThrow("container crashed");
    expect(mocks.store.setFailureReason).toHaveBeenCalledWith(initial.taskId, "container crashed");
    const transitions = mocks.store.transition.mock.calls.map((c: [unknown, unknown]) => c[1]);
    expect(transitions).toContain("REVIEW_FAILED");
  });

  it("persists worker output diagnostics in the failed cycle without posting a review", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const error = new AgentWorkerProtocolError("Agent worker returned invalid JSON", "partial result", {
      code: 0, stderr: "review timed out",
    });
    runner.runReviewInDocker.mockRejectedValueOnce(error);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await expect(orch.runReview(initial.taskId)).rejects.toThrow(error.message);
    expect(mocks.store.saveAgentCycle).toHaveBeenLastCalledWith(initial.taskId, 1, expect.objectContaining({
      status: "failed", agentLogs: "partial result",
      metadata: expect.objectContaining({ workerOutput: error.diagnostics }),
    }));
    expect(runner.destroyWorkspace).toHaveBeenCalledOnce();
    expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
    expect(mocks.provider.vote).not.toHaveBeenCalled();
  });

  it("aborts a timed-out review before cleanup or provider effects", async () => {
    vi.useFakeTimers();
    try {
      const initial = makeTask({ state: "REVIEW_PENDING" });
      const mocks = makeMocks(initial);
      const { runner } = makeWorkspaceRunner();
      runner.runReviewInDocker.mockImplementation(
        async (_handle: unknown, input: { abortSignal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            expect(input.abortSignal).toBeDefined();
            input.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          })
      );
      const orch = new ReviewOrchestrator(
        makeDeps(mocks, runner, { agentTimeoutMs: 100 })
      );

      const run = orch.runReview(initial.taskId);
      const rejected = expect(run).rejects.toThrow("Review timed out after 100ms");
      await vi.advanceTimersByTimeAsync(100);
      await rejected;

      expect(runner.destroyWorkspace).toHaveBeenCalledOnce();
      expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
      expect(mocks.provider.vote).not.toHaveBeenCalled();
      expect(mocks.store.transition).toHaveBeenLastCalledWith(initial.taskId, "REVIEW_FAILED");
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies the review deadline to the post-agent freshness check", async () => {
    vi.useFakeTimers();
    try {
      const initial = makeTask({ state: "REVIEW_PENDING" });
      const mocks = makeMocks(initial);
      const { runner } = makeWorkspaceRunner();
      let detailsCalls = 0;
      vi.mocked(mocks.provider.getChangeDetails).mockImplementation(async (_changeId, signal) => {
        detailsCalls += 1;
        if (detailsCalls === 1) return makeDetails();
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      });
      const orch = new ReviewOrchestrator(makeDeps(mocks, runner, { agentTimeoutMs: 100 }));

      const run = orch.runReview(initial.taskId);
      const rejected = expect(run).rejects.toThrow("Review timed out after 100ms");
      await vi.advanceTimersByTimeAsync(100);
      await rejected;

      expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
      expect(mocks.store.transition).toHaveBeenLastCalledWith(initial.taskId, "REVIEW_FAILED");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps REVIEW_COMMENTING ambiguous when provider posting times out", async () => {
    vi.useFakeTimers();
    try {
      const initial = makeTask({ state: "REVIEW_PENDING" });
      const mocks = makeMocks(initial);
      const { runner } = makeWorkspaceRunner();
      vi.mocked(mocks.provider.postReviewComments).mockImplementation(async (
        _changeId,
        _revision,
        _comments,
        _summary,
        _allowedFiles,
        signal,
      ) => new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));
      const orch = new ReviewOrchestrator(makeDeps(mocks, runner, { agentTimeoutMs: 100 }));

      const run = orch.runReview(initial.taskId);
      const rejected = expect(run).rejects.toThrow("Review timed out after 100ms");
      await vi.advanceTimersByTimeAsync(100);
      await rejected;

      expect(mocks.store.task?.state).toBe("REVIEW_COMMENTING");
      expect(mocks.store.transition).not.toHaveBeenCalledWith(initial.taskId, "REVIEW_FAILED");
      expect(mocks.store.setReviewedPatchset).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts and awaits provider posting before a shared lifecycle mutation", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const lifecycleCoordinator = new TaskLifecycleCoordinator();
    let postingFinished = false;
    vi.mocked(mocks.provider.postReviewComments).mockImplementation(async (
      _changeId,
      _revision,
      _comments,
      _summary,
      _allowedFiles,
      signal,
    ) => new Promise<void>((resolve) => {
      signal?.addEventListener("abort", () => {
        postingFinished = true;
        resolve();
      }, { once: true });
    }));
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, { lifecycleCoordinator }));

    const review = orch.runReview(initial.taskId);
    await vi.waitFor(() => expect(mocks.provider.postReviewComments).toHaveBeenCalledOnce());
    const mutate = lifecycleCoordinator.cancelTaskAndRun(initial.taskId, async () => {
      expect(postingFinished).toBe(true);
      mocks.store.task = makeTask({ ...mocks.store.task, state: "ABANDONED" });
    });

    await Promise.all([review, mutate]);
    expect(mocks.store.task?.state).toBe("ABANDONED");
    expect(mocks.store.setReviewedPatchset).not.toHaveBeenCalled();
  });

  it("destroys workspace even when runReviewInDocker throws", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    runner.runReviewInDocker.mockRejectedValueOnce(new Error("container crashed"));

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await expect(orch.runReview(initial.taskId)).rejects.toThrow("container crashed");
    expect(runner.destroyWorkspace).toHaveBeenCalledOnce();
  });

  it("destroys workspace even when applyPatchset throws", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    runner.applyPriorPatchset.mockRejectedValueOnce(new Error("git fetch failed"));

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await expect(orch.runReview(initial.taskId)).rejects.toThrow("git fetch failed");
    expect(runner.destroyWorkspace).toHaveBeenCalledOnce();
  });

  it("marks REVIEW_FAILED when no project is configured for the Gerrit change", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING", projectId: null });
    const mocks = makeMocks(initial);
    mocks.store.getProjectById.mockResolvedValue(null);
    const { runner } = makeWorkspaceRunner();

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await expect(orch.runReview(initial.taskId)).rejects.toThrow(/No VE project linked/);
    const transitions = mocks.store.transition.mock.calls.map((c: [unknown, unknown]) => c[1]);
    expect(transitions).toContain("REVIEW_FAILED");
    expect(runner.createWorkspace).not.toHaveBeenCalled();
  });

  it("marks REVIEW_FAILED when prepareProjectWorkspace reports failure", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    runner.prepareProjectWorkspace.mockResolvedValue({
      success: false,
      localPath: "/workspaces/review-42",
      error: "clone error",
    });

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await expect(orch.runReview(initial.taskId)).rejects.toThrow(/clone error/);
    const transitions = mocks.store.transition.mock.calls.map((c: [unknown, unknown]) => c[1]);
    expect(transitions).toContain("REVIEW_FAILED");
    expect(runner.destroyWorkspace).toHaveBeenCalledOnce();
  });

  it("marks REVIEW_FAILED when workspaceRunner lacks prepareProjectWorkspace", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    (runner as unknown as Record<string, unknown>)["prepareProjectWorkspace"] = undefined;

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await expect(orch.runReview(initial.taskId)).rejects.toThrow(/prepareProjectWorkspace/);
    const transitions = mocks.store.transition.mock.calls.map((c: [unknown, unknown]) => c[1]);
    expect(transitions).toContain("REVIEW_FAILED");
  });

  it("marks REVIEW_FAILED when workspaceRunner lacks runReviewInDocker", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    (runner as unknown as Record<string, unknown>)["runReviewInDocker"] = undefined;

    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));
    await expect(orch.runReview(initial.taskId)).rejects.toThrow(/runReviewInDocker/);
    const transitions = mocks.store.transition.mock.calls.map((c: [unknown, unknown]) => c[1]);
    expect(transitions).toContain("REVIEW_FAILED");
  });
});

describe("ReviewOrchestrator.runReview â terminal state guard", () => {
  const terminalStates: TaskState[] = ["REVIEW_DONE", "REVIEW_FAILED", "FAILED", "DONE", "ABANDONED"];

  for (const state of terminalStates) {
    it(`throws without calling stateStore.transition when task is in ${state}`, async () => {
      const initial = makeTask({ state });
      const mocks = makeMocks(initial);
      const { runner } = makeWorkspaceRunner();
      const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

      await expect(orch.runReview(initial.taskId)).rejects.toThrow(/non-resumable state/);
      expect(mocks.store.transition).not.toHaveBeenCalled();
    });
  }
});

describe("ReviewOrchestrator.recoverReview", () => {
  it.each(["REVIEW_PENDING", "REVIEW_RUNNING"] as const)(
    "replays an interrupted %s review",
    async (state) => {
      const initial = makeTask({ state });
      const mocks = makeMocks(initial);
      const { runner } = makeWorkspaceRunner();
      const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

      await orch.recoverReview(initial.taskId);

      expect(runner.runReviewInDocker).toHaveBeenCalledOnce();
      expect(mocks.store.transition).toHaveBeenLastCalledWith(initial.taskId, "REVIEW_WATCHING");
    }
  );

  it("finalizes a completed COMMENTING review without replaying provider effects", async () => {
    const initial = makeTask({
      state: "REVIEW_COMMENTING",
      cycleCount: 2,
      currentPatchset: 2,
      reviewedPatchset: 2,
    });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    mocks.store.getAgentCycles.mockResolvedValue([
      {
        id: 2,
        taskId: initial.taskId,
        cycleNumber: 2,
        result: {
          status: "success",
          modifiedFiles: [],
          summary: "done",
          agentLogs: "",
          metadata: { reviewMode: true, patchset: 2 },
        },
        validationResult: null,
        createdAt: new Date(),
      },
    ]);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.recoverReview(initial.taskId);

    expect(runner.runReviewInDocker).not.toHaveBeenCalled();
    expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
    expect(mocks.provider.vote).not.toHaveBeenCalled();
    expect(mocks.store.transition).toHaveBeenCalledWith(initial.taskId, "REVIEW_WATCHING");
  });

  it("fails an ambiguous COMMENTING review instead of replaying provider effects", async () => {
    const initial = makeTask({
      state: "REVIEW_COMMENTING",
      cycleCount: 2,
      currentPatchset: 2,
      reviewedPatchset: null,
    });

    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.recoverReview(initial.taskId);

    expect(runner.runReviewInDocker).not.toHaveBeenCalled();
    expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
    expect(mocks.provider.vote).not.toHaveBeenCalled();
    expect(mocks.store.setFailureReason).toHaveBeenCalledWith(
      initial.taskId,
      expect.stringContaining("interrupted during provider posting")
    );
    expect(mocks.store.transition).toHaveBeenCalledWith(initial.taskId, "REVIEW_FAILED");
  });

  it("includes the pending remote review ID when recovery needs a controlled retry", async () => {
    const initial = makeTask({ state: "REVIEW_COMMENTING", cycleCount: 2 });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    mocks.store.getAgentCycles.mockResolvedValue([{
      cycleNumber: 2,
      result: { status: "running", metadata: { reviewMode: true, reviewPublicationId: "456" } },
    }]);

    await new ReviewOrchestrator(makeDeps(mocks, runner)).recoverReview(initial.taskId);

    expect(mocks.store.setFailureReason).toHaveBeenCalledWith(
      initial.taskId, expect.stringContaining("456"),
    );
    expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
  });

  it("finalizes a COMMENTING cycle archived because the change closed", async () => {
    const initial = makeTask({
      state: "REVIEW_COMMENTING",
      cycleCount: 2,
      currentPatchset: 2,
      reviewedPatchset: null,
    });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    mocks.store.getAgentCycles.mockResolvedValue([{
      id: 2,
      taskId: initial.taskId,
      cycleNumber: 2,
      result: {
        status: "success",
        modifiedFiles: [],
        summary: "Review result discarded because the change became MERGED",
        agentLogs: "",
        metadata: {
          reviewMode: true,
          superseded: true,
          analyzedPatchset: 2,
          changeStatus: "MERGED",
        },
      },
      validationResult: null,
      createdAt: new Date(),
    }]);
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.recoverReview(initial.taskId);

    expect(mocks.store.setFailureReason).not.toHaveBeenCalled();
    expect(mocks.provider.getChangeDetails).not.toHaveBeenCalled();
    expect(mocks.store.transition).toHaveBeenCalledWith(initial.taskId, "REVIEW_DONE");
  });

  it("leaves REVIEW_WATCHING to the status poller", async () => {
    const initial = makeTask({ state: "REVIEW_WATCHING", reviewedPatchset: 2 });
    const mocks = makeMocks(initial);
    const { runner } = makeWorkspaceRunner();
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.recoverReview(initial.taskId);

    expect(runner.runReviewInDocker).not.toHaveBeenCalled();
    expect(mocks.store.transition).not.toHaveBeenCalled();
  });
});

describe("ReviewOrchestrator.runReview - discussion replies", () => {
  function makeThread(overrides: Partial<ReviewDiscussionThread> = {}): ReviewDiscussionThread {
    return {
      threadId: "disc-1",
      file: "src/a.ts",
      line: 1,
      resolved: false,
      comments: [{ author: "alice", message: "Why this?", isOwn: false }],
      ...overrides,
    };
  }

  function rawWithReplies(
    replies: Array<{ threadId: string; message: string }>,
    opts: { comments?: unknown[]; summary?: string; vote?: number } = {}
  ): string {
    return [
      "REVIEW_RESULT_START",
      JSON.stringify({
        comments: opts.comments ?? [],
        summary: opts.summary ?? "",
        vote: opts.vote ?? 0,
        replies,
      }),
      "REVIEW_RESULT_END",
    ].join("\n");
  }

  function withThreads(
    mocks: ReturnType<typeof makeMocks>,
    threads: ReviewDiscussionThread[]
  ): ReturnType<typeof vi.fn> {
    mocks.provider.getDiscussionThreads = vi.fn(async () => threads);
    const postThreadReply = vi.fn(async () => undefined);
    mocks.provider.postThreadReply = postThreadReply;
    return postThreadReply;
  }

  it("posts a reply for an eligible thread and records it in the ledger", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const postThreadReply = withThreads(mocks, [makeThread()]);
    const { runner } = makeWorkspaceRunner(
      rawWithReplies([{ threadId: "disc-1", message: "Good catch, fixed." }])
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(postThreadReply).toHaveBeenCalledWith(
      CHANGE_ID,
      2,
      "disc-1",
      "Good catch, fixed.",
      expect.any(AbortSignal),
    );
    const handledHash = computeThreadReplyHash({
      threadId: "disc-1",
      author: "alice",
      message: "Why this?",
    });
    expect(mocks.store.markThreadReplyPosted).toHaveBeenCalledWith(initial.taskId, CHANGE_ID, [
      { threadId: "disc-1", handledCommentHash: handledHash, replyMessage: "Good catch, fixed." },
    ]);
  });

  it("does not reply to a resolved thread", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const postThreadReply = withThreads(mocks, [makeThread({ resolved: true })]);
    const { runner } = makeWorkspaceRunner(rawWithReplies([{ threadId: "disc-1", message: "x" }]));
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(postThreadReply).not.toHaveBeenCalled();
    expect(mocks.store.markThreadReplyPosted).not.toHaveBeenCalled();
  });

  it("does not reply to a thread that has only VE's own comments", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const postThreadReply = withThreads(mocks, [
      makeThread({ comments: [{ author: "ve-bot", message: "mine", isOwn: true }] }),
    ]);
    const { runner } = makeWorkspaceRunner(rawWithReplies([{ threadId: "disc-1", message: "x" }]));
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(postThreadReply).not.toHaveBeenCalled();
  });

  it("does not reply again when the latest human message was already answered", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const handledHash = computeThreadReplyHash({
      threadId: "disc-1",
      author: "alice",
      message: "Why this?",
    });
    (mocks.store.getHandledThreadReplyHashes as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Set([handledHash])
    );
    const postThreadReply = withThreads(mocks, [makeThread()]);
    const { runner } = makeWorkspaceRunner(rawWithReplies([{ threadId: "disc-1", message: "x" }]));
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(postThreadReply).not.toHaveBeenCalled();
  });

  it("drops replies that reference an unknown (hallucinated) threadId", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const postThreadReply = withThreads(mocks, [makeThread()]);
    const { runner } = makeWorkspaceRunner(
      rawWithReplies([{ threadId: "ghost-thread", message: "x" }])
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(postThreadReply).not.toHaveBeenCalled();
  });

  it("drops replies with an empty body", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const postThreadReply = withThreads(mocks, [makeThread()]);
    const { runner } = makeWorkspaceRunner(rawWithReplies([{ threadId: "disc-1", message: "   " }]));
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(postThreadReply).not.toHaveBeenCalled();
  });

  it("caps the number of replies at maxReviewReplies", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const threads: ReviewDiscussionThread[] = [
      makeThread({ threadId: "disc-1", comments: [{ author: "a", message: "q1", isOwn: false }] }),
      makeThread({ threadId: "disc-2", comments: [{ author: "b", message: "q2", isOwn: false }] }),
      makeThread({ threadId: "disc-3", comments: [{ author: "c", message: "q3", isOwn: false }] }),
    ];
    const postThreadReply = withThreads(mocks, threads);
    const { runner } = makeWorkspaceRunner(
      rawWithReplies([
        { threadId: "disc-1", message: "r1" },
        { threadId: "disc-2", message: "r2" },
        { threadId: "disc-3", message: "r3" },
      ])
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner, { maxReviewReplies: 2 }));

    await orch.runReview(initial.taskId);

    expect(postThreadReply).toHaveBeenCalledTimes(2);
  });

  it("posts a pending reply even on a re-review with an unchanged verdict", async () => {
    const initial = makeTask({ state: "REVIEW_WATCHING", cycleCount: 1 });
    const mocks = makeMocks(initial);
    // The lone inline comment is already on record and the prior vote matches,
    // so the summary/vote path would normally be skipped - but a pending reply
    // must still be delivered.
    const knownHash = computeCommentHash({ file: "src/a.ts", message: "Bug" });
    (mocks.store.getPostedReviewCommentHashes as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Set([knownHash])
    );
    (mocks.store.getAgentCycles as ReturnType<typeof vi.fn>).mockResolvedValue([
      { result: { metadata: { vote: -1 } } },
    ]);
    const postThreadReply = withThreads(mocks, [makeThread()]);
    const { runner } = makeWorkspaceRunner(
      rawWithReplies([{ threadId: "disc-1", message: "Replying here." }], {
        comments: [{ file: "src/a.ts", line: 1, message: "Bug", severity: "error" }],
        summary: "blocking",
        vote: -1,
      })
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(postThreadReply).toHaveBeenCalledWith(
      CHANGE_ID,
      2,
      "disc-1",
      "Replying here.",
      expect.any(AbortSignal),
    );
    expect(mocks.store.markThreadReplyPosted).toHaveBeenCalledOnce();
    // The verdict (summary + vote) is unchanged, so it must NOT be re-posted just
    // because a reply was delivered — replies and the verdict are decoupled.
    expect(mocks.provider.postReviewComments).not.toHaveBeenCalled();
    expect(mocks.provider.vote).not.toHaveBeenCalled();
  });

  it("re-posts the verdict alongside a reply when a genuinely new finding exists", async () => {
    const initial = makeTask({ state: "REVIEW_WATCHING", cycleCount: 1 });
    const mocks = makeMocks(initial);
    // Prior vote was 0; this pass surfaces a new blocking comment, so the
    // verdict genuinely changed and must be posted even though a reply also goes out.
    (mocks.store.getAgentCycles as ReturnType<typeof vi.fn>).mockResolvedValue([
      { result: { metadata: { vote: 0 } } },
    ]);
    const postThreadReply = withThreads(mocks, [makeThread()]);
    const { runner } = makeWorkspaceRunner(
      rawWithReplies([{ threadId: "disc-1", message: "Replying here." }], {
        comments: [{ file: "src/a.ts", line: 1, message: "Brand new bug", severity: "error" }],
        summary: "blocking",
        vote: -1,
      })
    );
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(postThreadReply).toHaveBeenCalledOnce();
    // A new finding → the verdict IS posted.
    expect(mocks.provider.vote).toHaveBeenCalledWith(CHANGE_ID, 2, -1, "blocking", expect.any(AbortSignal));
  });

  it("ignores discussion threads when the provider lacks thread support", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    // Provider has no getDiscussionThreads / postThreadReply (the default).
    const { runner } = makeWorkspaceRunner(rawWithReplies([{ threadId: "disc-1", message: "x" }]));
    const orch = new ReviewOrchestrator(makeDeps(mocks, runner));

    await orch.runReview(initial.taskId);

    expect(mocks.store.getHandledThreadReplyHashes).not.toHaveBeenCalled();
    expect(mocks.store.markThreadReplyPosted).not.toHaveBeenCalled();
  });
});

describe("ReviewOrchestrator.runReview - deep review", () => {
  const STAGES = [
    ["intent and scope", "intent"],
    ["control flow and data", "logic"],
    ["state, lifetime, and concurrency", "state"],
    ["contracts and integration", "contracts"],
    ["regression coverage and operational guidance", "maintainability"],
  ] as const;

  function stageOf(prompt: string): string {
    if (prompt.includes("# Consolidation Workflow")) return "rank";
    return STAGES.find(([title]) => prompt.includes(`## Scope of this pass: ${title}`))?.[1] ?? "unknown";
  }

  function rawReview(comments: unknown[], summary = ""): string {
    return ["REVIEW_RESULT_START", JSON.stringify({ comments, summary, vote: -1, replies: [] }), "REVIEW_RESULT_END"].join("\n");
  }

  function deepRunner(stage: (stageId: string, signal: AbortSignal | undefined) => Promise<string>) {
    const { runner, handle } = makeWorkspaceRunner();
    let forks = 0;
    let active = 0;
    const seen = { maxActive: 0, prompts: new Map<string, string>(), handles: [] as unknown[] };
    const forkReviewWorkspace = vi.fn(async () => ({ ...handle, containerId: `fork-${++forks}` }));
    (runner as unknown as { forkReviewWorkspace: typeof forkReviewWorkspace }).forkReviewWorkspace = forkReviewWorkspace;
    (runner as unknown as { execGitInVolume: () => Promise<string> }).execGitInVolume = vi.fn(async () =>
      "\x1eabc1234\x1f2026-11-20\x1fnet: fix timeout\n");
    runner.runReviewInDocker.mockImplementation(async (
      workspace: unknown,
      input: { prompt: string; abortSignal?: AbortSignal },
      callbacks?: { onStderrChunk?: (chunk: string) => void },
    ) => {
      const stageId = stageOf(input.prompt);
      seen.prompts.set(stageId, input.prompt);
      seen.handles.push(workspace);
      active++;
      seen.maxActive = Math.max(seen.maxActive, active);
      try {
        callbacks?.onStderrChunk?.(`${JSON.stringify({ __ve_event: true, type: "assistant.usage", data: { model: "m", inputTokens: 10, outputTokens: 5, cost: 0.01 } })}\n`);
        return { rawOutput: await stage(stageId, input.abortSignal) };
      } finally {
        active--;
      }
    });
    return { runner, handle, forkReviewWorkspace, seen };
  }

  function deepAgent(reviewCodeTools?: Array<"code_graph" | "git_history">): ReviewOrchestratorDepsOverride {
    return {
      resolveAgentForProject: vi.fn(async () => ({
        adapter: { name: "copilot" } as AgentAdapter,
        concurrency: { integrationKey: "copilot-1", perIntegration: 1 },
        reviewStrategy: "ve_direct" as const,
        reviewDepth: "deep" as const,
        ...(reviewCodeTools !== undefined ? { reviewCodeTools } : {}),
        model: "test-model",
        token: "gh_test_token",
        systemPrompt: "You are a code reviewer.",
        instructionsPrompt: "Bound workflow instructions.",
      })),
    };
  }

  it.each(["github", "gitlab"] as const)("links verified external %s threads in the hosted overview", async (kind) => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const changeUrl = kind === "github" ? "https://github.example/org/repo/pull/42" : "https://gitlab.example/org/repo/-/merge_requests/42";
    const threadUrl = kind === "github" ? `${changeUrl}#discussion_r123` : "#note_123";
    mocks.provider.getChangeDetails = vi.fn(async () => makeDetails({ url: changeUrl }));
    let body = "";
    mocks.provider = {
      ...mocks.provider, kind,
      getDiscussionThreads: vi.fn(async () => [
        {
          threadId: "external-1", file: "src/a.ts", line: 1, resolved: false,
          comments: [{ author: "alice", message: "Guard is missing", isOwn: false, url: threadUrl }],
        },
        {
          threadId: "external-2", file: "src/a.ts", line: 2, resolved: false,
          comments: [{ author: "bob", message: "Unsafe URL", isOwn: false, url: "https://evil.example/phishing#note_123" }],
        },
      ]),
      postThreadReply: vi.fn(async () => undefined),
      postReviewOverview: vi.fn(async (_id: unknown, _revision: unknown, publication: ReviewOverviewPublication) => {
        body = renderReviewOverview({
          score: publication.score, summary: publication.summary, changeOverview: publication.changeOverview,
          findings: publication.previous.map(({ comment, url }) => ({ comment, status: "previous", url: url ?? undefined })),
        });
        return { findings: [], remoteId: null, advisoryOnly: false };
      }),
    };
    const { runner } = deepRunner(async (stageId) => JSON.stringify({
      comments: [], summary: stageId === "intent" ? "SPECIALISTS: none" : "Still blocked",
      changeOverview: "Adds a guard.", requiredAction: "Fix the guard.", priorFindingAssessments: [],
      [kind === "github" ? "reviewAction" : "approvalAction"]: kind === "github" ? "REQUEST_CHANGES" : "UNAPPROVE",
      replies: [], ...(stageId === "rank" ? { existingThreadFindings: [
        { threadId: "external-1", severity: "error" }, { threadId: "external-2", severity: "warning" },
      ] } : {}),
    }));

    await new ReviewOrchestrator(makeDeps(mocks, runner, deepAgent())).runReview(initial.taskId);
    expect(body).toContain(`](${new URL(threadUrl, changeUrl).href})`);
    expect(body).toContain("alice: Guard is missing");
    expect(body).toContain("bob: Unsafe URL");
    expect(body).not.toContain("evil.example");
    expect(body).toContain("Previously reported");
  });

  it.each([
    [undefined, /omitted existingThreadFindings/],
    [[{ threadId: "invented", severity: "error" }], /Invalid existing review thread reference/],
  ])("rejects missing or invented external references before publishing", async (references, error) => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const postReviewOverview = vi.fn();
    mocks.provider = {
      ...mocks.provider, kind: "github", postReviewOverview,
      getDiscussionThreads: vi.fn(async () => []),
      postThreadReply: vi.fn(async () => undefined),
    };
    const { runner } = deepRunner(async (stageId) => JSON.stringify({
      comments: [], summary: stageId === "intent" ? "SPECIALISTS: none" : "summary",
      changeOverview: "Adds a guard.", requiredAction: "", priorFindingAssessments: [],
      reviewAction: "COMMENT", replies: [],
      ...(stageId === "rank" && references !== undefined ? { existingThreadFindings: references } : {}),
    }));

    await expect(new ReviewOrchestrator(makeDeps(mocks, runner, deepAgent())).runReview(initial.taskId)).rejects.toThrow(error);
    expect(postReviewOverview).not.toHaveBeenCalled();
    expect(mocks.store.transition).not.toHaveBeenCalledWith(initial.taskId, "REVIEW_COMMENTING");
  });

  it("persists worker diagnostics when every deep-review finding stage fails", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const error = new AgentWorkerProtocolError("Agent worker returned invalid JSON", "partial deep result", {
      code: 1, stderr: "invalid worker envelope",
    });
    const { runner } = deepRunner(async () => { throw error; });

    await expect(new ReviewOrchestrator(makeDeps(mocks, runner, deepAgent())).runReview(initial.taskId))
      .rejects.toThrow(/every finding stage failed/);

    const failedCycle = mocks.store.saveAgentCycle.mock.calls.at(-1)?.[2] as AgentResult;
    expect(failedCycle.agentLogs).toBe("partial deep result");
    expect(failedCycle.metadata["workerOutput"]).toEqual(error.diagnostics);
    expect(runner.runReviewInDocker).toHaveBeenCalledTimes(10);
  });

  it("persists worker diagnostics when the final deep-review stage exhausts retries", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const error = new AgentWorkerProtocolError("Agent worker returned invalid JSON", "partial rank result", {
      code: 1, stderr: "invalid final envelope",
    });
    const { runner } = deepRunner(async (stageId) => {
      if (stageId === "rank") throw error;
      return rawReview([]);
    });

    await expect(new ReviewOrchestrator(makeDeps(mocks, runner, deepAgent())).runReview(initial.taskId))
      .rejects.toThrow(/final stage failed/);

    const failedCycle = mocks.store.saveAgentCycle.mock.calls.at(-1)?.[2] as AgentResult;
    expect(failedCycle.agentLogs).toBe("partial rank result");
    expect(failedCycle.metadata["workerOutput"]).toEqual(error.diagnostics);
    expect(runner.runReviewInDocker).toHaveBeenCalledTimes(7);
  });

  it("prepares the agent's code tools in every stage sandbox", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner } = deepRunner(async () => rawReview([]));

    await new ReviewOrchestrator(makeDeps(mocks, runner, deepAgent(["git_history"]))).runReview(initial.taskId);

    expect(runner.runReviewInDocker).toHaveBeenCalledTimes(6);
    for (const [, input] of runner.runReviewInDocker.mock.calls) {
      expect(input).toEqual(expect.objectContaining({ reviewCodeTools: ["git_history"] }));
    }
  });

  it("runs six stages from one checkout, one slot at a time, and posts the final stage", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    mocks.provider.getDiscussionThreads = vi.fn(async () => [{
      threadId: "disc-1", file: "src/a.ts", line: 1, resolved: false,
      comments: [{ author: "alice", message: "Why this?", isOwn: false }],
    }]);
    mocks.provider.postThreadReply = vi.fn(async () => undefined);
    const { runner, handle, forkReviewWorkspace, seen } = deepRunner(async (stageId) => {
      if (stageId === "intent") return rawReview([{ file: "src/a.ts", line: 1, message: "Does more than it says", severity: "warning" }]);
      if (stageId === "logic") {
        return rawReview([
          { file: "src/elsewhere.ts", line: 4, message: "Outside the diff", severity: "error" },
          { file: "src/a.ts", line: 2, message: "Cosmetic only", severity: "nit" },
        ]);
      }
      if (stageId === "rank") return rawReview([{ file: "src/a.ts", line: 1, message: "Ranked finding", severity: "error" }], "final summary");
      return rawReview([]);
    });
    const queue: Array<() => void> = [];
    const trackerServer = { name: "tracker", description: "", url: "https://tracker.example.com/mcp", headers: {}, tools: ["search", "update"] };
    const resolveMcpServers = vi.fn(async () => [{ ...trackerServer, tools: ["search"] }])
      .mockResolvedValueOnce([trackerServer]);
    let held = 0;
    const concurrencyTracker = {
      acquireWhenAvailable: vi.fn(() => {
        const lease = {} as import("../../src/orchestrator/concurrencyTracker.js").ConcurrencyLease;
        if (held === 0) {
          held = 1;
          return Promise.resolve(lease);
        }
        return new Promise((resolve) => queue.push(() => resolve(lease)));
      }),
      release: vi.fn(() => {
        const next = queue.shift();
        if (next === undefined) held = 0;
        else next();
      }),
    };

    const resolveDeepAgent = deepAgent().resolveAgentForProject!;
    await new ReviewOrchestrator(makeDeps(mocks, runner, {
      resolveAgentForProject: async (project) => {
        const runtime = await resolveDeepAgent(project);
        return runtime === null ? null : { ...runtime, resolveMcpServers };
      },
      concurrencyTracker: concurrencyTracker as never,
    })).runReview(initial.taskId);

    expect(runner.createWorkspace).toHaveBeenCalledOnce();
    expect(runner.prepareProjectWorkspace).toHaveBeenCalledOnce();
    expect(runner.applyPriorPatchset).toHaveBeenCalledOnce();
    expect(forkReviewWorkspace).toHaveBeenCalledTimes(6);
    expect(runner.runReviewInDocker).toHaveBeenCalledTimes(6);
    expect(resolveMcpServers).toHaveBeenCalledTimes(6);
    const [, initialInput] = runner.runReviewInDocker.mock.calls[0]!;
    expect(initialInput).toMatchObject({ mcpServers: [trackerServer] });
    for (const [, input] of runner.runReviewInDocker.mock.calls.slice(1)) {
      expect(input).toMatchObject({ mcpServers: [{ ...trackerServer, tools: ["search"] }] });
    }
    expect(seen.handles).not.toContain(handle);
    expect(runner.destroyWorkspace).toHaveBeenCalledTimes(7);
    expect(seen.maxActive).toBe(1);
    expect(concurrencyTracker.acquireWhenAvailable).toHaveBeenCalledTimes(6);
    for (const call of concurrencyTracker.acquireWhenAvailable.mock.calls as unknown[][]) {
      expect(call[5]).toEqual({ integrationKey: "copilot-1", perIntegration: 1 });
    }
    expect(concurrencyTracker.release).toHaveBeenCalledTimes(6);

    for (const stageId of [...STAGES.map(([, id]) => id), "rank"]) {
      expect(seen.prompts.get(stageId)).toContain("commit abc1234 (2026-11-20)");
    }
    for (const [, stageId] of STAGES) {
      expect(seen.prompts.get(stageId)).not.toContain("Why this?");
      expect(seen.prompts.get(stageId)).not.toContain("Bound workflow instructions.");
    }
    const rankPrompt = seen.prompts.get("rank") ?? "";
    expect(rankPrompt).toContain("Why this?");
    expect(rankPrompt).toContain("[1] src/a.ts:1 (warning) Does more than it says");
    expect(rankPrompt).not.toContain("Outside the diff");
    expect(rankPrompt).not.toContain("Cosmetic only");

    expect(mocks.provider.postReviewComments).toHaveBeenCalledWith(
      CHANGE_ID, 2,
      [expect.objectContaining({ message: "Ranked finding" })],
      expect.stringContaining("final summary"),
      undefined,
      expect.any(AbortSignal),
    );
    const finalCycle = mocks.store.saveAgentCycle.mock.calls.at(-1)?.[2] as AgentResult;
    expect(finalCycle.metadata).toMatchObject({ reviewDepth: "deep" });
    expect((finalCycle.metadata["stages"] as Array<{ id: string; failed: boolean }>).map((stage) => [stage.id, stage.failed]))
      .toEqual([["intent", false], ["logic", false], ["state", false], ["contracts", false], ["maintainability", false], ["rank", false]]);
    const events = finalCycle.agentEvents ?? [];
    expect(events.filter((event) => event.type === "review.agent_started")).toHaveLength(1);
    expect(events.filter((event) => event.type === "review.stage_completed")).toHaveLength(6);
    const usage = events.filter((event) => event.type === "assistant.usage");
    expect(usage.map((event) => (event.data as { stageId: string }).stageId).sort())
      .toEqual(["contracts", "intent", "logic", "maintainability", "rank", "state"]);
    expect(computeCycleCost(events).tokens.input).toBe(60);
  });

  it("keeps stage summaries and below-floor findings through consolidation and counts retry usage", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    let logicAttempts = 0;
    let rankPrompt = "";
    const { runner, seen } = deepRunner(async (stageId) => {
      if (stageId === "intent") {
        return rawReview([], "SPECIALISTS: logic\nIntent summary: this change affects merge behavior.");
      }
      if (stageId === "logic") {
        logicAttempts++;
        if (logicAttempts === 1) throw new Error("transient stage failure");
        return rawReview(
          [{ file: "src/a.ts", line: 2, message: "Warning candidate", severity: "warning" }],
          "A merge-only path has behavior changes that cannot be anchored inline.",
        );
      }
      if (stageId === "rank") {
        rankPrompt = seen.prompts.get("rank") ?? "";
        return rawReview(
          [{ file: "src/a.ts", line: 2, message: "Warning candidate", severity: "warning" }],
          "final summary",
        );
      }
      return rawReview([]);
    });

    await new ReviewOrchestrator(makeDeps(mocks, runner, {
      ...deepAgent(),
      reviewMinSeverity: "error",
    })).runReview(initial.taskId);

    expect(rankPrompt).toContain("Intent summary: this change affects merge behavior.");
    expect(rankPrompt).toContain("A merge-only path has behavior changes that cannot be anchored inline.");
    expect(rankPrompt).toContain("[1] src/a.ts:2 (warning) Warning candidate");
    expect(rankPrompt).not.toContain("SPECIALISTS:");
    expect(mocks.provider.postReviewComments).toHaveBeenCalledWith(
      CHANGE_ID, 2, [], expect.stringContaining("Warning candidate"), undefined, expect.any(AbortSignal),
    );

    const finalCycle = mocks.store.saveAgentCycle.mock.calls.at(-1)?.[2] as AgentResult;
    const usage = (finalCycle.agentEvents ?? []).filter((event) => event.type === "assistant.usage");
    expect(usage.filter((event) => (event.data as { stageId: string }).stageId === "logic")
      .map((event) => (event.data as { attempt: number }).attempt)).toEqual([1, 2]);
    expect(computeCycleCost(finalCycle.agentEvents).tokens.input).toBe(40);
  });

  it("requeues a deep review when shutdown drains a stage slot", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner, seen } = deepRunner(async (stageId) => {
      if (stageId === "intent") return rawReview([], "SPECIALISTS: logic, state");
      if (stageId === "logic") {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return rawReview([]);
    });
    const lease = {} as import("../../src/orchestrator/concurrencyTracker.js").ConcurrencyLease;
    let acquisitions = 0;
    const concurrencyTracker = {
      acquireWhenAvailable: vi.fn(() => {
        acquisitions++;
        return acquisitions <= 2 ? Promise.resolve(lease) : Promise.reject(new ConcurrencyDrainError());
      }),
      release: vi.fn(),
    };

    await expect(new ReviewOrchestrator(makeDeps(mocks, runner, {
      ...deepAgent(),
      concurrencyTracker: concurrencyTracker as never,
    })).runReview(initial.taskId)).resolves.toBeUndefined();

    expect(acquisitions).toBe(3);
    expect(seen.prompts.has("rank")).toBe(false);
    expect(mocks.store.transition).toHaveBeenCalledWith(
      initial.taskId, "REVIEW_PENDING", { reason: "shutdown-before-agent-start" }, "REVIEW_RUNNING",
    );
    expect(mocks.store.transition).not.toHaveBeenCalledWith(initial.taskId, "REVIEW_FAILED");
  });

  it("takes the superseded path without running the final stage when a newer patchset lands", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner, forkReviewWorkspace, seen } = deepRunner(async () => rawReview([], "done"));
    let latestPatchset = 2;
    mocks.provider.getChangeDetails = vi.fn(async () =>
      makeDetails({ currentPatchset: latestPatchset })) as ReviewProvider["getChangeDetails"];
    const lease = {} as import("../../src/orchestrator/concurrencyTracker.js").ConcurrencyLease;
    let acquisitions = 0;
    let releaseRank: ((value: typeof lease) => void) | undefined;
    let notifyRankQueued: (() => void) | undefined;
    const rankQueued = new Promise<void>((resolve) => { notifyRankQueued = resolve; });
    const concurrencyTracker = {
      acquireWhenAvailable: vi.fn(() => {
        acquisitions++;
        if (acquisitions === 6) {
          notifyRankQueued?.();
          return new Promise<typeof lease>((resolve) => { releaseRank = resolve; });
        }
        return Promise.resolve(lease);
      }),
      release: vi.fn(),
    };

    const review = new ReviewOrchestrator(makeDeps(mocks, runner, {
      ...deepAgent(),
      concurrencyTracker: concurrencyTracker as never,
    })).runReview(initial.taskId);
    await rankQueued;
    latestPatchset = 3;
    releaseRank?.(lease);
    await review;

    const superseded = mocks.store.saveAgentCycle.mock.calls
      .map((call: unknown[]) => call[2] as AgentResult)
      .find((cycle: AgentResult) => cycle.metadata["superseded"] === true);
    expect(superseded?.metadata).toMatchObject({ latestPatchset: 3, reviewDepth: "deep" });
    expect(superseded?.metadata["stages"]).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "rank", attempts: 1, durationMs: expect.any(Number), failed: true }),
    ]));
    expect(mocks.store.updateExternalChangeId).toHaveBeenCalledWith(initial.taskId, CHANGE_ID, 3, expect.anything());
    // Five finding stages of the stale pass, then all six stages of the rerun.
    expect(runner.runReviewInDocker).toHaveBeenCalledTimes(11);
    expect(forkReviewWorkspace).toHaveBeenCalledTimes(11);
    expect(seen.prompts.has("rank")).toBe(true);
  });

  it("stops every running stage on timeout and destroys each fork and the seed", async () => {
    const initial = makeTask({ state: "REVIEW_PENDING" });
    const mocks = makeMocks(initial);
    const { runner, forkReviewWorkspace } = deepRunner(async (stageId, signal) => {
      if (stageId === "intent") return rawReview([]);
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });

    await expect(new ReviewOrchestrator(makeDeps(mocks, runner, { ...deepAgent(), agentTimeoutMs: 50 }))
      .runReview(initial.taskId)).rejects.toThrow("Review timed out after 50ms");

    expect(forkReviewWorkspace).toHaveBeenCalledTimes(5);
    expect(runner.runReviewInDocker).toHaveBeenCalledTimes(5);
    expect(runner.destroyWorkspace).toHaveBeenCalledTimes(6);
    expect(mocks.store.transition).toHaveBeenCalledWith(initial.taskId, "REVIEW_FAILED");
    const failedCycle = mocks.store.saveAgentCycle.mock.calls.at(-1)?.[2] as AgentResult;
    expect(failedCycle.metadata["stages"]).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "intent", failed: false }),
      expect.objectContaining({ id: "logic", attempts: 1, durationMs: expect.any(Number), failed: true }),
      expect.objectContaining({ id: "state", attempts: 1, durationMs: expect.any(Number), failed: true }),
      expect.objectContaining({ id: "contracts", attempts: 1, durationMs: expect.any(Number), failed: true }),
      expect.objectContaining({ id: "maintainability", attempts: 1, durationMs: expect.any(Number), failed: true }),
    ]));
    expect(failedCycle.agentEvents?.filter((event) => event.type === "review.stage_failed")).toHaveLength(4);
  });
});

describe("Unused symbols import sanity check", () => {
  it("exposes ReviewOrchestrator type", () => {
    const _orch: ReviewOrchestrator | undefined = undefined;
    expect(_orch).toBeUndefined();
  });
});
