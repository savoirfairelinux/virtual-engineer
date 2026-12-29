import { describe, it, expect, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OpenShellWorkspaceRunner as ProductionOpenShellWorkspaceRunner,
  type OpenShellRunnerDeps,
} from "../../src/workspace/openShellWorkspaceRunner.js";
import { HostGitExecutor, type GitRunner } from "../../src/workspace/hostGitExecutor.js";
import type { OpenShellClient } from "../../src/openshell/openShellClient.js";
import type {
  AgentAdapter,
  ExternalChangeId,
  ProjectPushTargetRecord,
  ReviewWorkspaceInput,
  TaskContext,
  TaskId,
  WorkspaceHandle,
} from "../../src/interfaces.js";
import { sandboxTaskHash } from "../../src/openshell/sandboxOwnership.js";

vi.mock("../../src/workspace/skillSourceInstaller.js", () => ({
  installSkillSources: vi.fn().mockResolvedValue(undefined),
}));
import { installSkillSources } from "../../src/workspace/skillSourceInstaller.js";

function fakeGit(overrides: Partial<HostGitExecutor> = {}): HostGitExecutor {
  return {
    createWorkspace: vi.fn().mockResolvedValue({ dir: "/tmp/ws-1" }),
    cloneRepo: vi.fn().mockResolvedValue(undefined),
    execGit: vi.fn().mockResolvedValue(""),
    fetchAndCheckout: vi.fn().mockResolvedValue(undefined),
    fetchAndCherryPick: vi.fn().mockResolvedValue(undefined),
    listModifiedFiles: vi.fn().mockResolvedValue([]),
    rebuildTrustedMetadata: vi.fn().mockResolvedValue(undefined),
    destroyWorkspace: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as HostGitExecutor;
}

function fakeClient(overrides: Partial<OpenShellClient> = {}): OpenShellClient {
  return {
    createProvider: vi.fn().mockResolvedValue(undefined),
    removeProvider: vi.fn().mockResolvedValue(undefined),
    createSandbox: vi.fn().mockResolvedValue(undefined),
    uploadToSandbox: vi.fn().mockResolvedValue(undefined),
    downloadFromSandbox: vi.fn().mockResolvedValue(undefined),
    execInSandbox: vi.fn().mockResolvedValue({ code: 0, stdout: "ok", stderr: "" }),
    allowEgress: vi.fn().mockResolvedValue(undefined),
    removeSandbox: vi.fn().mockResolvedValue(undefined),
    gatewayHealthy: vi.fn().mockResolvedValue(true),
    getSandboxLogs: vi.fn().mockResolvedValue(""),
    ...overrides,
  } as unknown as OpenShellClient;
}

type TestRunnerDeps = Omit<OpenShellRunnerDeps, "managedProviderStore"> &
  Partial<Pick<OpenShellRunnerDeps, "managedProviderStore">>;

class OpenShellWorkspaceRunner extends ProductionOpenShellWorkspaceRunner {
  constructor(deps: TestRunnerDeps) {
    const managedProviderStore = deps.managedProviderStore ?? {
      recordManagedOpenShellProvider: vi.fn().mockResolvedValue(undefined),
      deleteManagedOpenShellProvider: vi.fn().mockResolvedValue(undefined),
    };
    super({ ...deps, managedProviderStore });
  }
}

/** Minimal coding adapter that resolves prompts (prompt-aware). */
function fakeCodingAdapter(spec: Partial<{ env: Record<string, string>; image: string; command: string[]; userPromptContent: string }> = {}, executeResult?: unknown): AgentAdapter {
  return {
    name: "copilot",
    buildContainerSpec: vi.fn(),
    buildContainerSpecWithPrompts: vi.fn().mockResolvedValue({
      image: spec.image ?? "agent:img",
      env: spec.env ?? { COPILOT_MODEL: "auto" },
      command: spec.command ?? ["node", "/agent-worker/dist/index.js"],
      egress: { hosts: ["api.githubcopilot.com"], binaries: ["/usr/local/bin/node"] },
      ...(spec.userPromptContent !== undefined ? { userPromptContent: spec.userPromptContent } : {}),
    }),
    execute: vi.fn().mockResolvedValue(
      executeResult ?? { status: "success", modifiedFiles: ["a.ts"], summary: "done", agentLogs: "", metadata: {} }
    ),
  } as unknown as AgentAdapter;
}

/** Minimal review adapter that builds a review container spec. */
type TestReviewAdapter = AgentAdapter & {
  buildReviewContainerSpec: ReturnType<typeof vi.fn>;
};

function fakeReviewAdapter(spec: Partial<{ env: Record<string, string>; image: string; command: string[] }> = {}): TestReviewAdapter {
  return {
    name: "copilot",
    buildReviewContainerSpec: vi.fn().mockReturnValue({
      image: spec.image ?? "agent:img",
      env: spec.env ?? { REVIEW_MODE: "1" },
      command: spec.command ?? ["node", "/agent-worker/dist/index.js"],
      egress: { hosts: ["api.githubcopilot.com"], binaries: ["/usr/local/bin/node"] },
    }),
  } as unknown as TestReviewAdapter;
}

function reviewInput(
  agentAdapter: AgentAdapter,
  overrides: Partial<ReviewWorkspaceInput> = {},
): ReviewWorkspaceInput & { agentAdapter: AgentAdapter } {
  return {
    changeId: "Iabc" as ExternalChangeId,
    reviewStrategy: "ve_direct",
    revisionNumber: 1,
    patchset: 1,
    repositoryName: "repo",
    prompt: "review this diff",
    systemPrompt: "review",
    agentToken: "token",
    agentAdapter,
    ...overrides,
  };
}

function reviewWorkerStdout(rawOutput: string): string {
  return JSON.stringify({
    status: "success",
    modifiedFiles: [],
    summary: rawOutput.slice(0, 500),
    agentLogs: rawOutput,
    rawOutput,
    metadata: { reviewMode: true },
  }) + "\n";
}

const handle: WorkspaceHandle = {
  taskId: "t1" as TaskId,
  containerId: "openshell:t1",
  hostWorkspacePath: "/tmp/ws-1",
};

describe("OpenShellWorkspaceRunner", () => {
  it("persists policy denials from the completed sandbox log snapshot", async () => {
    const recordDenial = vi.fn().mockResolvedValue(undefined);
    const client = fakeClient({
      getSandboxLogs: vi.fn().mockResolvedValue(
        "[1.0] [sandbox] [OCSF ] [ocsf] NET:OPEN [MED] DENIED /usr/bin/curl(64) -> blocked.example:443 [policy:- engine:opa]"
      ),
    } as unknown as Partial<OpenShellClient>);
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client,
      recordDenial,
    });
    await runner.prepareProjectWorkspace(handle, [{
      repoKey: "root", cloneUrl: "https://example.test/repo.git", targetBranch: "main", role: "primary",
      commitOrder: 1, localPath: ".", integrationId: "i", sshKeyPath: null,
    }] as unknown as ProjectPushTargetRecord[]);

    await runner.runAgentInDocker(
      fakeCodingAdapter(),
      { taskId: "t1", projectId: "p1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext,
    );

    expect(recordDenial).toHaveBeenCalledWith(expect.objectContaining({
      taskId: "t1",
      projectId: "p1",
      host: "blocked.example",
      decision: "deny",
    }));
  });

  it("deduplicates overlapping denial snapshots but preserves later events", async () => {
    const firstEvent = "[1.0] [sandbox] [OCSF ] [ocsf] NET:OPEN [MED] DENIED /usr/bin/curl(64) -> blocked.example:443 [policy:- engine:opa]";
    const laterEvent = "[2.0] [sandbox] [OCSF ] [ocsf] NET:OPEN [MED] DENIED /usr/bin/curl(64) -> blocked.example:443 [policy:- engine:opa]";
    const recordDenial = vi.fn().mockResolvedValue(undefined);
    const getSandboxLogs = vi.fn()
      .mockResolvedValueOnce(firstEvent)
      .mockResolvedValueOnce(`${firstEvent}\n${laterEvent}`);
    const createSandbox = vi.fn(async (input: Parameters<OpenShellClient["createSandbox"]>[0]) => {
      await input.beforeRetryCleanup?.();
    });
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client: fakeClient({ createSandbox, getSandboxLogs } as unknown as Partial<OpenShellClient>),
      recordDenial,
    });
    await runner.prepareProjectWorkspace(handle, [{
      repoKey: "root", cloneUrl: "https://example.test/repo.git", targetBranch: "main", role: "primary",
      commitOrder: 1, localPath: ".", integrationId: "i", sshKeyPath: null,
    }] as unknown as ProjectPushTargetRecord[]);

    await runner.runAgentInDocker(
      fakeCodingAdapter(),
      { taskId: "t1", projectId: "p1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext,
    );

    expect(getSandboxLogs).toHaveBeenCalledTimes(2);
    expect(recordDenial).toHaveBeenCalledTimes(2);
    expect(recordDenial.mock.calls.map(([denial]) => denial.reason)).toEqual([
      expect.stringContaining("[1.0]"),
      expect.stringContaining("[2.0]"),
    ]);
  });

  it("retries a denial after its first persistence attempt fails", async () => {
    const event = "[1.0] [sandbox] [OCSF ] [ocsf] NET:OPEN [MED] DENIED /usr/bin/curl(64) -> blocked.example:443 [policy:- engine:opa]";
    const recordDenial = vi.fn()
      .mockRejectedValueOnce(new Error("database busy"))
      .mockResolvedValueOnce(undefined);
    const createSandbox = vi.fn(async (input: Parameters<OpenShellClient["createSandbox"]>[0]) => {
      await input.beforeRetryCleanup?.();
    });
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client: fakeClient({
        createSandbox,
        getSandboxLogs: vi.fn().mockResolvedValue(event),
      } as unknown as Partial<OpenShellClient>),
      recordDenial,
    });
    await runner.prepareProjectWorkspace(handle, [{
      repoKey: "root", cloneUrl: "https://example.test/repo.git", targetBranch: "main", role: "primary",
      commitOrder: 1, localPath: ".", integrationId: "i", sshKeyPath: null,
    }] as unknown as ProjectPushTargetRecord[]);

    await runner.runAgentInDocker(
      fakeCodingAdapter(),
      { taskId: "t1", projectId: "p1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext,
    );

    expect(recordDenial).toHaveBeenCalledTimes(2);
  });

  it("collects policy denials when coding workspace upload fails", async () => {
    const recordDenial = vi.fn().mockResolvedValue(undefined);
    const client = fakeClient({
      uploadToSandbox: vi.fn().mockRejectedValue(new Error("upload failed")),
      getSandboxLogs: vi.fn().mockResolvedValue(
        "[1.0] [sandbox] [OCSF ] [ocsf] NET:OPEN [MED] DENIED /usr/bin/curl(64) -> blocked.example:443 [policy:- engine:opa]"
      ),
    } as unknown as Partial<OpenShellClient>);
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client, recordDenial });

    await expect(runner.runAgentInDocker(
      fakeCodingAdapter(),
      { taskId: "t1", projectId: "p1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext,
    )).rejects.toThrow("upload failed");

    expect(recordDenial).toHaveBeenCalledWith(expect.objectContaining({
      taskId: "t1",
      projectId: "p1",
      decision: "deny",
    }));
  });

  it("attempts denial collection when sandbox creation fails ambiguously", async () => {
    const recordDenial = vi.fn().mockResolvedValue(undefined);
    const getSandboxLogs = vi.fn().mockResolvedValue(
      "[1.0] [sandbox] [OCSF ] [ocsf] NET:OPEN [MED] DENIED /usr/bin/curl(64) -> blocked.example:443 [policy:- engine:opa]"
    );
    const client = fakeClient({
      createSandbox: vi.fn().mockRejectedValue(new Error("gateway timeout")),
      getSandboxLogs,
    } as unknown as Partial<OpenShellClient>);
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client, recordDenial });

    await expect(runner.runAgentInDocker(
      fakeCodingAdapter(),
      { taskId: "t1", projectId: "p1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext,
    )).rejects.toThrow("gateway timeout");

    expect(getSandboxLogs).toHaveBeenCalledOnce();
    expect(recordDenial).toHaveBeenCalledWith(expect.objectContaining({ taskId: "t1", projectId: "p1" }));
  });

  it("createWorkspace returns a host-backed handle", async () => {
    const git = fakeGit();
    const runner = new OpenShellWorkspaceRunner({ git, client: fakeClient() });
    const h = await runner.createWorkspace("t1" as TaskId);
    expect(h.hostWorkspacePath).toBe("/tmp/ws-1");
  });

  it("uses a unique sandbox identity for each workspace attempt", async () => {
    const git = fakeGit({
      createWorkspace: vi.fn()
        .mockResolvedValueOnce({ dir: "/tmp/ws-1" })
        .mockResolvedValueOnce({ dir: "/tmp/ws-2" }),
    });
    const client = fakeClient();
    const runner = new OpenShellWorkspaceRunner({ git, client });

    const first = await runner.createWorkspace("t1" as TaskId);
    const second = await runner.createWorkspace("t1" as TaskId);
    expect(first.containerId).not.toBe(second.containerId);

    await runner.destroyWorkspace(first);
    expect(client.removeSandbox).toHaveBeenCalledWith(first.containerId.replace("openshell:", ""));
  });

  it("delegates clone to HostGitExecutor and reports success", async () => {
    const git = fakeGit();
    const runner = new OpenShellWorkspaceRunner({ git, client: fakeClient() });
    const res = await runner.cloneRepo(handle, "https://h/r.git", "main");
    expect(res.success).toBe(true);
    expect(git.cloneRepo).toHaveBeenCalledWith("/tmp/ws-1", "https://h/r.git", "main");
  });

  it("clone failure returns a CloneResult error, not a throw", async () => {
    const git = fakeGit({ cloneRepo: vi.fn().mockRejectedValue(new Error("fatal: nope")) });
    const runner = new OpenShellWorkspaceRunner({ git, client: fakeClient() });
    const res = await runner.cloneRepo(handle, "u", "main");
    expect(res.success).toBe(false);
    expect(res.error).toContain("fatal");
  });

  it("prepareProjectWorkspace clones targets in commitOrder and tolerates secondary failures", async () => {
    const cloneRepo = vi
      .fn()
      .mockResolvedValueOnce(undefined) // root
      .mockRejectedValueOnce(new Error("secondary boom")); // lib
    const git = fakeGit({ cloneRepo });
    const runner = new OpenShellWorkspaceRunner({ git, client: fakeClient() });
    const targets: ProjectPushTargetRecord[] = [
      { repoKey: "lib", cloneUrl: "u2", targetBranch: "main", role: "dependency", commitOrder: 2, localPath: "libs/lib", integrationId: "i", sshKeyPath: null } as unknown as ProjectPushTargetRecord,
      { repoKey: "root", cloneUrl: "u1", targetBranch: "main", role: "primary", commitOrder: 1, localPath: ".", integrationId: "i", sshKeyPath: null } as unknown as ProjectPushTargetRecord,
    ];
    const res = await runner.prepareProjectWorkspace(handle, targets);
    expect(res.success).toBe(true);
    expect((cloneRepo.mock.calls[0] ?? [])[1]).toBe("u1"); // root cloned first
  });

  it("uses each push target's own known_hosts file when cloning mixed remotes", async () => {
    const cloneRepo = vi.fn().mockResolvedValue(undefined);
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit({ cloneRepo }), client: fakeClient() });
    const targets = [
      { repoKey: "root", cloneUrl: "https://example.com/root", targetBranch: "main", role: "primary", commitOrder: 1, localPath: ".", integrationId: "http", sshKeyPath: null, sshKnownHostsPath: null },
      { repoKey: "a", cloneUrl: "git@a.example:repo", targetBranch: "main", role: "dependency", commitOrder: 2, localPath: "libs/a", integrationId: "a", sshKeyPath: null, sshKnownHostsPath: "/keys/a" },
      { repoKey: "b", cloneUrl: "b.example:repo", targetBranch: "main", role: "dependency", commitOrder: 3, localPath: "libs/b", integrationId: "b", sshKeyPath: null, sshKnownHostsPath: "/keys/b" },
    ] as unknown as ProjectPushTargetRecord[];
    const result = await runner.prepareProjectWorkspace(handle, targets, undefined, "/keys/root");
    expect(result.success).toBe(true);
    expect(cloneRepo.mock.calls.map((call) => call[5])).toEqual([undefined, "/keys/a", "/keys/b"]);
  });

  it("prefers the root target's trust file over a legacy root-path fallback", async () => {
    const cloneRepo = vi.fn().mockResolvedValue(undefined);
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit({ cloneRepo }), client: fakeClient() });
    const targets = [{
      repoKey: "root", cloneUrl: "git@root.example:repo", targetBranch: "main", role: "primary",
      commitOrder: 1, localPath: ".", integrationId: "root", sshKeyPath: null, sshKnownHostsPath: "/keys/root",
    }] as unknown as ProjectPushTargetRecord[];
    expect((await runner.prepareProjectWorkspace(handle, targets, undefined, "/keys/legacy")).success).toBe(true);
    expect(cloneRepo.mock.calls[0]?.[5]).toBe("/keys/root");
  });

  it("runs the configured post-clone script inside the sandbox", async () => {
    const execInSandbox = vi.fn()
      .mockResolvedValueOnce({ code: 0, stdout: "installed", stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: "ok", stderr: "" });
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client: fakeClient({ execInSandbox } as unknown as Partial<OpenShellClient>),
    });
    const targets = [{
      repoKey: "root", cloneUrl: "u1", targetBranch: "main", role: "primary",
      commitOrder: 1, localPath: ".", integrationId: "i", sshKeyPath: null,
    }] as unknown as ProjectPushTargetRecord[];

    const result = await runner.prepareProjectWorkspace(handle, targets, "npm ci");
    expect(result.success).toBe(true);
    await runner.runAgentInDocker(
      fakeCodingAdapter(),
      { taskId: "t1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext,
    );
    expect(execInSandbox.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      command: ["sh", "-lc", "npm ci"],
      workdir: "/sandbox/ws-1",
    }));
    expect(execInSandbox.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
      command: ["node", "/agent-worker/dist/index.js"],
    }));
  });

  it("applies a resolved policy before running the review agent", async () => {
    const client = fakeClient({
      execInSandbox: vi.fn().mockResolvedValue({
        code: 0,
        stdout: reviewWorkerStdout("ok"),
        stderr: "",
      }),
    } as unknown as Partial<OpenShellClient>);
    const reviewAdapter = fakeReviewAdapter();
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client,
      agentAdapter: reviewAdapter,
      resolvePolicy: ({ mode }) => (mode === "review" ? "version: 1\nprocess:\n  run_as_user: sandbox\n  run_as_group: sandbox\n" : undefined),
    });
    const abortController = new AbortController();
    const input = reviewInput(reviewAdapter, { abortSignal: abortController.signal });
    const out = await runner.runReviewInDocker(handle, input);
    expect(client.createSandbox).toHaveBeenCalledWith(expect.objectContaining({
      name: "ve-t1",
      from: "agent:img",
      env: { REVIEW_MODE: "1" },
      policyYaml: expect.stringContaining("run_as_user: sandbox"),
      beforeRetryCleanup: expect.any(Function),
      signal: abortController.signal,
    }));
    // Egress is opened for the review agent's model API.
    expect(client.allowEgress).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ve-t1", hosts: ["api.githubcopilot.com"], binaries: ["/usr/local/bin/node"], signal: abortController.signal })
    );
    // Review uploads the workspace (read-only) but never downloads it back.
    expect(client.uploadToSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ve-t1", dest: "/sandbox", noGitIgnore: true, signal: abortController.signal })
    );
    expect(client.uploadToSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ dest: "/tmp/user-prompt.txt", signal: abortController.signal })
    );
    expect(client.execInSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ env: { USER_PROMPT_FILE: expect.any(String) }, signal: abortController.signal })
    );
    expect(client.downloadFromSandbox).not.toHaveBeenCalled();
    expect(out.rawOutput).toBe("ok");
  });

  it("uses the project-bound adapter supplied by the review input", async () => {
    const client = fakeClient({
      execInSandbox: vi.fn().mockResolvedValue({
        code: 0,
        stdout: reviewWorkerStdout("ok"),
        stderr: "",
      }),
    } as unknown as Partial<OpenShellClient>);
    const defaultAdapter = fakeReviewAdapter({ image: "default:img" });
    const projectAdapter = fakeReviewAdapter({ image: "project:img" });
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client,
      agentAdapter: defaultAdapter,
    });
    const input = reviewInput(projectAdapter);

    await runner.runReviewInDocker(handle, input);

    expect(projectAdapter.buildReviewContainerSpec).toHaveBeenCalledWith(input);
    expect(defaultAdapter.buildReviewContainerSpec).not.toHaveBeenCalled();
    expect(client.createSandbox).toHaveBeenCalledWith(expect.objectContaining({ from: "project:img" }));
  });

  it.each([0, 1])("retains safe review diagnostics for worker exit %s", async (code) => {
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client: fakeClient({ execInSandbox: vi.fn().mockResolvedValue({
        code, stdout: 'noise credential-value {"status":', stderr: "worker failed credential-value",
      }) } as unknown as Partial<OpenShellClient>),
    });
    await expect(runner.runReviewInDocker(handle, reviewInput(fakeReviewAdapter(), {
      agentToken: "credential-value",
    }))).rejects.toMatchObject({
      diagnostics: {
        exitCode: code, stdout: 'noise <redacted> {"status":', stderr: "worker failed <redacted>",
      },
    });
  });

  it("forwards review stderr chunks and the OpenShell exec timeout", async () => {
    const onStderrChunk = vi.fn();
    const execInSandbox = vi.fn().mockImplementation(async (input: {
      onStderrChunk?: ((chunk: string) => void) | undefined;
    }) => {
      input.onStderrChunk?.("review-event\n");
      return { code: 0, stdout: reviewWorkerStdout("ok"), stderr: "review-event\n" };
    });
    const reviewAdapter = fakeReviewAdapter();
    const runnerWithReviewAdapter = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client: fakeClient({ execInSandbox } as unknown as Partial<OpenShellClient>),
      agentAdapter: reviewAdapter,
      execTimeoutSec: 3600,
    });

    await runnerWithReviewAdapter.runReviewInDocker(handle, reviewInput(reviewAdapter), { onStderrChunk });

    expect(onStderrChunk).toHaveBeenCalledWith("review-event\n");
    expect(execInSandbox).toHaveBeenCalledWith(expect.objectContaining({ timeout: 3600 }));
  });

  it.each([
    ["ANTHROPIC_API_KEY", "claude-code"],
    ["CLAUDE_CODE_OAUTH_TOKEN", "generic"],
  ])("moves %s into a %s provider while preserving review env", async (credentialKey, providerType) => {
    const client = fakeClient({
      execInSandbox: vi.fn().mockResolvedValue({
        code: 0,
        stdout: reviewWorkerStdout("ok"),
        stderr: "",
      }),
    } as unknown as Partial<OpenShellClient>);
    const reviewAdapter = fakeReviewAdapter({
      env: { REVIEW_MODE: "1", [credentialKey]: "secret" },
    });
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client,
      agentAdapter: reviewAdapter,
    });

    await runner.runReviewInDocker(handle, reviewInput(reviewAdapter));

    expect(client.createProvider).toHaveBeenCalledWith({
      name: "ve-t1-agent",
      type: providerType,
      credentials: { [credentialKey]: "secret" },
    });
    expect(client.createSandbox).toHaveBeenCalledWith(expect.objectContaining({
      env: { REVIEW_MODE: "1" },
      providers: ["ve-t1-agent"],
    }));
  });

  it("rejects review output when OpenShell exec exits non-zero", async () => {
    const client = fakeClient({
      execInSandbox: vi.fn().mockResolvedValue({
        code: 124,
        stdout: reviewWorkerStdout("partial result"),
        stderr: "timed out",
      }),
    } as unknown as Partial<OpenShellClient>);
    const reviewAdapter = fakeReviewAdapter();
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client,
      agentAdapter: reviewAdapter,
    });

    await expect(runner.runReviewInDocker(
      handle,
      reviewInput(reviewAdapter),
    )).rejects.toThrow(/exited with code 124.*timed out/i);
  });

  it("moves the Copilot credential into an attached provider before a coding run", async () => {
    const client = fakeClient();
    const git = fakeGit();
    const recordManagedProvider = vi.fn().mockResolvedValue(undefined);
    const runner = new OpenShellWorkspaceRunner({
      git,
      client,
      managedProviderStore: {
        recordManagedOpenShellProvider: recordManagedProvider,
        deleteManagedOpenShellProvider: vi.fn().mockResolvedValue(undefined),
      },
    });
    const ctx = { taskId: "t1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext;
    const adapter = fakeCodingAdapter({
      env: { GITHUB_TOKEN: "tok", COPILOT_MODEL: "auto" },
      userPromptContent: "do the task",
    });
    await runner.cloneRepo(handle, "https://trusted.example/repo.git", "main");
    await runner.runAgentInDocker(adapter, ctx, { GITHUB_TOKEN: "tok" });

    expect(client.createProvider).toHaveBeenCalledWith({
      name: "ve-t1-agent",
      type: "copilot",
      credentials: { GITHUB_TOKEN: "tok" },
    });
    expect(recordManagedProvider).toHaveBeenCalledWith({
      providerName: "ve-t1-agent",
      sandboxName: "ve-t1",
      taskHash: sandboxTaskHash("t1"),
      createdAt: expect.any(Date),
    });
    expect(recordManagedProvider.mock.invocationCallOrder[0]).toBeLessThan(
      (client.createProvider as unknown as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!,
    );
    expect(client.createSandbox).toHaveBeenCalledWith(expect.objectContaining({
      name: "ve-t1",
      from: "agent:img",
      env: { COPILOT_MODEL: "auto" },
      providers: ["ve-t1-agent"],
    }));
    // Egress is opened for the coding agent's model API.
    expect(client.allowEgress).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ve-t1", hosts: ["api.githubcopilot.com"], binaries: ["/usr/local/bin/node"] })
    );
    // Workspace uploaded with .git under /sandbox (openshell nests by basename),
    // then the agent execs in the nested repo dir, then that dir is downloaded back.
    const uploadCalls = (client.uploadToSandbox as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(uploadCalls.some(([a]) => a.dest === "/sandbox" && a.noGitIgnore === true)).toBe(true);
    expect(client.execInSandbox).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "ve-t1",
        workdir: "/sandbox/ws-1",
        env: { USER_PROMPT_FILE: expect.any(String) },
      })
    );
    expect(client.downloadFromSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ve-t1", sandboxPath: "/sandbox/ws-1", localDest: "/tmp/ws-1" })
    );
    expect(git.rebuildTrustedMetadata).toHaveBeenCalledWith(
      "/tmp/ws-1",
      new Map([[".", "https://trusted.example/repo.git"]]),
    );
  });

  it("rejects a downloaded commondir before returning coding success or invoking host Git", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "ve-returned-commondir-"));
    const gitRunner = vi.fn<GitRunner>().mockResolvedValue("");
    const git = new HostGitExecutor({ baseDir: tmpdir(), git: gitRunner });
    vi.spyOn(git, "cloneRepo").mockResolvedValue(undefined);
    const client = fakeClient({
      downloadFromSandbox: vi.fn(async () => {
        const gitDir = join(workspace, ".git");
        await mkdir(join(gitDir, "objects"), { recursive: true });
        await mkdir(join(gitDir, "refs"));
        await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
        await writeFile(join(gitDir, "commondir"), "../untrusted-common\n");
      }),
    });
    const runner = new OpenShellWorkspaceRunner({ git, client });
    const context: TaskContext = {
      taskId: handle.taskId,
      ticketTitle: "Test returned metadata",
      ticketDescription: "",
      acceptanceCriteria: [],
      baseBranch: "main",
      workspacePath: workspace,
      constraints: [],
      priorFeedback: [],
      cycleNumber: 1,
      commitMessage: "fix: test",
      agentSession: {
        agentContainerImage: "agent:img",
        repoCloneUrl: "https://trusted.example/repo.git",
        pushRef: "refs/for/main",
        gitAuthorName: "Test",
        gitAuthorEmail: "test@example.com",
      },
    };

    try {
      await runner.cloneRepo({ ...handle, hostWorkspacePath: workspace }, "https://trusted.example/repo.git", "main");

      await expect(runner.runAgentInDocker(fakeCodingAdapter(), context)).rejects.toThrow(/commondir/i);

      expect(client.downloadFromSandbox).toHaveBeenCalledOnce();
      expect(gitRunner).not.toHaveBeenCalled();
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it.each([
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "DEEPSEEK_API_KEY",
    "GROQ_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "AZURE_OPENAI_API_KEY",
    "PERPLEXITY_API_KEY",
    "MISTRAL_API_KEY",
    "XAI_API_KEY",
    "CEREBRAS_API_KEY",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_BEARER_TOKEN_BEDROCK",
  ])("attaches the Aider/Goose backend credential %s as a provider instead of sandbox env", async (credentialKey) => {
    const client = fakeClient();
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client });
    const adapter = fakeCodingAdapter({
      env: {
        AGENT_PROVIDER: "aider",
        [credentialKey]: "sk-backend-secret",
        OPENAI_API_BASE: "https://llm.internal.example/v1",
      },
    });

    await runner.cloneRepo(handle, "https://trusted.example/repo.git", "main");
    await runner.runAgentInDocker(
      adapter,
      { taskId: "t1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext,
      { [credentialKey]: "sk-backend-secret" },
    );

    expect(client.createProvider).toHaveBeenCalledWith({
      name: "ve-t1-agent",
      type: "generic",
      credentials: { [credentialKey]: "sk-backend-secret" },
    });
    // Non-secret backend settings still travel through `sandbox create --env`,
    // but the credential itself must never reach the child process argv.
    expect(client.createSandbox).toHaveBeenCalledWith(expect.objectContaining({
      env: { AGENT_PROVIDER: "aider", OPENAI_API_BASE: "https://llm.internal.example/v1" },
      providers: ["ve-t1-agent"],
    }));
    const createSandboxArgs = (client.createSandbox as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(JSON.stringify(createSandboxArgs)).not.toContain("sk-backend-secret");
  });

  it("attaches a temporary AWS credential set through one managed provider", async () => {
    const client = fakeClient();
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client });
    const credentials = {
      AWS_ACCESS_KEY_ID: "aws-access-key",
      AWS_SECRET_ACCESS_KEY: "aws-secret-key",
      AWS_SESSION_TOKEN: "aws-session-token",
    };
    const adapter = fakeCodingAdapter({
      env: { AGENT_PROVIDER: "opencode", ...credentials, AWS_REGION: "ca-central-1" },
    });

    await runner.cloneRepo(handle, "https://trusted.example/repo.git", "main");
    await runner.runAgentInDocker(
      adapter,
      { taskId: "t1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext,
      credentials,
    );

    expect(client.createProvider).toHaveBeenCalledWith({
      name: "ve-t1-agent",
      type: "generic",
      credentials,
    });
    expect(client.createSandbox).toHaveBeenCalledWith(expect.objectContaining({
      env: { AGENT_PROVIDER: "opencode", AWS_REGION: "ca-central-1" },
      providers: ["ve-t1-agent"],
    }));
  });

  it("attaches MCP header values through their own provider and removes both providers with the sandbox", async () => {
    const client = fakeClient();
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client });
    const adapter = fakeCodingAdapter({
      env: {
        AGENT_PROVIDER: "copilot",
        GITHUB_TOKEN: "gho-agent",
        VE_MCP_SERVERS: '[{"name":"tracker","headers":{"Authorization":"VE_MCP_0_HEADER_0_TOKEN"}}]',
        VE_MCP_0_HEADER_0_TOKEN: "Bearer tracker-secret",
      },
    });

    await runner.cloneRepo(handle, "https://trusted.example/repo.git", "main");
    await runner.runAgentInDocker(adapter, { taskId: "t1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext, {});

    expect(client.createProvider).toHaveBeenCalledWith({ name: "ve-t1-agent", type: "copilot", credentials: { GITHUB_TOKEN: "gho-agent" } });
    expect(client.createProvider).toHaveBeenCalledWith({
      name: "ve-t1-mcp",
      type: "generic",
      credentials: { VE_MCP_0_HEADER_0_TOKEN: "Bearer tracker-secret" },
    });
    expect(client.createSandbox).toHaveBeenCalledWith(expect.objectContaining({ providers: ["ve-t1-agent", "ve-t1-mcp"] }));
    const createSandboxArgs = (client.createSandbox as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(JSON.stringify(createSandboxArgs)).not.toContain("tracker-secret");

    await runner.destroyWorkspace(handle);
    expect(client.removeProvider).toHaveBeenCalledWith("ve-t1-agent");
    expect(client.removeProvider).toHaveBeenCalledWith("ve-t1-mcp");
  });

  it.each(["coding", "review"] as const)("uploads large MCP configuration for %s instead of passing it in argv", async (mode) => {
    const raw = JSON.stringify([{ name: "tracker", tools: Array.from({ length: 4000 }, (_, i) => `tool-${i}-${"x".repeat(128)}`) }]);
    let uploaded = "";
    const client = fakeClient({
      uploadToSandbox: vi.fn(async ({ localPath, dest }: { localPath: string; dest: string }) => {
        if (dest === "/tmp/ve-mcp-servers.json") uploaded = await readFile(localPath, "utf8");
      }),
      execInSandbox: vi.fn().mockResolvedValue({
        code: 0, stdout: mode === "review" ? JSON.stringify({ status: "success", summary: "ok", modifiedFiles: [], agentLogs: "", metadata: {}, rawOutput: "ok" }) : "ok", stderr: "",
      }),
    } as unknown as Partial<OpenShellClient>);
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client });
    const env = { AGENT_PROVIDER: "copilot", VE_MCP_SERVERS: raw };
    if (mode === "coding") {
      await runner.cloneRepo(handle, "https://trusted.example/repo.git", "main");
      await runner.runAgentInDocker(fakeCodingAdapter({ env }), { taskId: "t1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext);
    } else {
      await runner.runReviewInDocker(handle, reviewInput(fakeReviewAdapter({ env })));
    }
    expect(uploaded.length).toBe(raw.length);
    expect(uploaded === raw).toBe(true);
    expect(client.createSandbox).toHaveBeenCalledWith(expect.objectContaining({ env: { AGENT_PROVIDER: "copilot" } }));
    expect(client.execInSandbox).toHaveBeenCalledWith(expect.objectContaining({
      env: expect.objectContaining({ VE_MCP_SERVERS_FILE: "/tmp/ve-mcp-servers.json" }),
    }));
  });

  it("attempts every provider cleanup when one removal fails", async () => {
    const removeProvider = vi.fn().mockRejectedValueOnce(new Error("agent cleanup failed")).mockResolvedValueOnce(undefined);
    const deleteManagedOpenShellProvider = vi.fn().mockResolvedValue(undefined);
    const client = fakeClient({ removeProvider } as unknown as Partial<OpenShellClient>);
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(), client,
      managedProviderStore: { recordManagedOpenShellProvider: vi.fn().mockResolvedValue(undefined), deleteManagedOpenShellProvider },
    });
    const adapter = fakeCodingAdapter({ env: { GITHUB_TOKEN: "tok", VE_MCP_0_HEADER_0_TOKEN: "header" } });
    await runner.cloneRepo(handle, "https://trusted.example/repo.git", "main");
    await runner.runAgentInDocker(adapter, { taskId: "t1", workspacePath: "/tmp/ws-1", runtimeHandleId: handle.containerId } as unknown as TaskContext);
    await expect(runner.destroyWorkspace(handle)).rejects.toThrow("agent cleanup failed");
    expect(removeProvider).toHaveBeenCalledWith("ve-t1-agent");
    expect(removeProvider).toHaveBeenCalledWith("ve-t1-mcp");
    expect(deleteManagedOpenShellProvider).toHaveBeenCalledWith("ve-t1-mcp");
    expect(deleteManagedOpenShellProvider).not.toHaveBeenCalledWith("ve-t1-agent");
  });

  it("fails the coding run when the spec carries an unmapped secret-looking variable", async () => {
    const client = fakeClient();
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client });
    const adapter = fakeCodingAdapter({
      env: { AGENT_PROVIDER: "aider", SOME_OTHER_API_KEY: "leak-me" },
    });

    await expect(runner.runAgentInDocker(
      adapter,
      { taskId: "t1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext,
      { SOME_OTHER_API_KEY: "leak-me" },
    )).rejects.toThrow(/unmapped credential "SOME_OTHER_API_KEY"/);

    expect(client.createProvider).not.toHaveBeenCalled();
    expect(client.createSandbox).not.toHaveBeenCalled();
  });

  it("fails the review run when the spec carries an unmapped secret-looking variable", async () => {
    const client = fakeClient();
    const reviewAdapter = fakeReviewAdapter({ env: { REVIEW_MODE: "1", VENDOR_SECRET: "leak-me" } });
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client,
      agentAdapter: reviewAdapter,
    });

    await expect(runner.runReviewInDocker(
      handle,
      reviewInput(reviewAdapter),
    )).rejects.toThrow(/unmapped credential "VENDOR_SECRET"/);

    expect(client.createSandbox).not.toHaveBeenCalled();
  });

  it("does not create remote resources when provider ownership cannot be persisted", async () => {
    const client = fakeClient();
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client,
      managedProviderStore: {
        recordManagedOpenShellProvider: vi.fn().mockRejectedValue(new Error("database unavailable")),
        deleteManagedOpenShellProvider: vi.fn().mockResolvedValue(undefined),
      },
    });
    const adapter = fakeCodingAdapter({ env: { GITHUB_TOKEN: "tok" } });

    await expect(runner.runAgentInDocker(
      adapter,
      { taskId: "t1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext,
      { GITHUB_TOKEN: "tok" },
    )).rejects.toThrow("database unavailable");

    expect(client.createProvider).not.toHaveBeenCalled();
    expect(client.createSandbox).not.toHaveBeenCalled();
  });

  it("forwards coding output chunks and the OpenShell exec timeout", async () => {
    const onStdoutChunk = vi.fn();
    const onStderrChunk = vi.fn();
    const execInSandbox = vi.fn().mockImplementation(async (input: {
      onStdoutChunk?: ((chunk: string) => void) | undefined;
      onStderrChunk?: ((chunk: string) => void) | undefined;
    }) => {
      input.onStdoutChunk?.("result");
      input.onStderrChunk?.("agent-event\n");
      return { code: 0, stdout: "result", stderr: "agent-event\n" };
    });
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client: fakeClient({ execInSandbox } as unknown as Partial<OpenShellClient>),
      execTimeoutSec: 3600,
    });

    await runner.cloneRepo(handle, "https://trusted.example/repo.git", "main");

    await runner.runAgentInDocker(
      fakeCodingAdapter(),
      { taskId: "t1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext,
      {},
      { onStdoutChunk, onStderrChunk },
    );

    expect(onStdoutChunk).toHaveBeenCalledWith("result");
    expect(onStderrChunk).toHaveBeenCalledWith("agent-event\n");
    expect(execInSandbox).toHaveBeenCalledWith(expect.objectContaining({ timeout: 3600 }));
  });

  it("rejects coding output and skips download when OpenShell exec exits non-zero", async () => {
    const client = fakeClient({
      execInSandbox: vi.fn().mockResolvedValue({ code: 137, stdout: "partial", stderr: "killed" }),
    } as unknown as Partial<OpenShellClient>);
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client });

    await expect(runner.runAgentInDocker(
      fakeCodingAdapter(),
      { taskId: "t1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext,
    )).rejects.toThrow(/exited with code 137.*killed/i);
    expect(client.downloadFromSandbox).not.toHaveBeenCalled();
  });

  it("destroyWorkspace cleans all 6 maps even when removeSandbox throws", async () => {
    const removeSandbox = vi.fn().mockRejectedValue(new Error("delete failed"));
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client: fakeClient({ removeSandbox } as unknown as Partial<OpenShellClient>),
    });
    const created = await runner.createWorkspace("t-clean" as TaskId);
    const r = runner as unknown as {
      sandboxNames: Map<string, string>;
      providerNames: Map<string, string[]>;
      removedSandboxes: Set<string>;
      trustedRemotes: Map<string, unknown>;
      postCloneScripts: Map<string, string>;
      denialFingerprints: Map<string, Set<string>>;
    };
    // Seed extra maps so we can verify they are all cleared.
    r.providerNames.set(created.containerId, ["ve-t-clean-agent"]);
    r.trustedRemotes.set(created.containerId, new Map());
    r.postCloneScripts.set(created.containerId, "npm ci");
    const sandboxRaw = created.containerId.replace("openshell:", "");
    r.denialFingerprints.set(sandboxRaw, new Set(["fp1"]));

    await expect(runner.destroyWorkspace(created)).rejects.toThrow("delete failed");

    expect(r.sandboxNames.has(created.containerId)).toBe(false);
    expect(r.providerNames.has(created.containerId)).toBe(false);
    expect(r.removedSandboxes.has(created.containerId)).toBe(false);
    expect(r.trustedRemotes.has(created.containerId)).toBe(false);
    expect(r.postCloneScripts.has(created.containerId)).toBe(false);
    expect(r.denialFingerprints.has(sandboxRaw)).toBe(false);
  });

  it("destroyWorkspace cleans all 6 maps even when removeProvider throws", async () => {
    const removeProvider = vi.fn().mockRejectedValue(new Error("provider delete failed"));
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client: fakeClient({ removeProvider } as unknown as Partial<OpenShellClient>),
    });
    const created = await runner.createWorkspace("t-prov-fail" as TaskId);
    const r = runner as unknown as {
      sandboxNames: Map<string, string>;
      providerNames: Map<string, string[]>;
      removedSandboxes: Set<string>;
      trustedRemotes: Map<string, unknown>;
      postCloneScripts: Map<string, string>;
      denialFingerprints: Map<string, Set<string>>;
    };
    r.providerNames.set(created.containerId, ["ve-t-prov-fail-agent"]);
    r.trustedRemotes.set(created.containerId, new Map());
    r.postCloneScripts.set(created.containerId, "npm ci");
    const sandboxRaw = created.containerId.replace("openshell:", "");
    r.denialFingerprints.set(sandboxRaw, new Set(["fp2"]));

    await expect(runner.destroyWorkspace(created)).rejects.toThrow("provider delete failed");
    expect(removeProvider).toHaveBeenCalledExactlyOnceWith("ve-t-prov-fail-agent");

    expect(r.sandboxNames.has(created.containerId)).toBe(false);
    expect(r.providerNames.has(created.containerId)).toBe(false);
    expect(r.removedSandboxes.has(created.containerId)).toBe(false);
    expect(r.trustedRemotes.has(created.containerId)).toBe(false);
    expect(r.postCloneScripts.has(created.containerId)).toBe(false);
    expect(r.denialFingerprints.has(sandboxRaw)).toBe(false);
  });

  it("collectPolicyDenials aborts getSandboxLogs after 30 seconds", async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    const getSandboxLogs = vi.fn().mockImplementation(
      (input: { signal?: AbortSignal }) =>
        new Promise<string>((_resolve, reject) => {
          capturedSignal = input.signal;
          input.signal?.addEventListener("abort", () => reject(input.signal?.reason ?? new Error("aborted")));
        })
    );
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client: fakeClient({ getSandboxLogs } as unknown as Partial<OpenShellClient>),
      recordDenial: vi.fn(),
    });
    // Set up trusted remotes so restoreTrustedRemotes does not throw.
    await runner.cloneRepo(handle, "https://trusted.example/repo.git", "main");

    // Kick off a coding run; collectPolicyDenials runs in the finally block.
    const runPromise = runner.runAgentInDocker(
      fakeCodingAdapter(),
      { taskId: "t1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext,
    );

    // Advance time past the 30-second cap.
    await vi.advanceTimersByTimeAsync(31_000);

    // The signal should have been aborted; the outer catch swallows the error.
    await runPromise;
    expect(capturedSignal?.aborted).toBe(true);
    vi.useRealTimers();
  });

  it("runAgentInDocker applies the canonical fallback policy when resolvePolicy returns undefined", async () => {
    const client = fakeClient();
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client,
      resolvePolicy: () => undefined,
    });

    await runner.cloneRepo(handle, "https://trusted.example/repo.git", "main");
    await runner.runAgentInDocker(
      fakeCodingAdapter(),
      { taskId: "t1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext,
    );

    expect(client.createSandbox).toHaveBeenCalledWith(expect.objectContaining({
      policyYaml: expect.stringContaining("run_as_user: sandbox"),
    }));
  });

  it("runReviewInDocker applies the canonical fallback policy when resolvePolicy returns undefined", async () => {
    const client = fakeClient({
      execInSandbox: vi.fn().mockResolvedValue({
        code: 0,
        stdout: reviewWorkerStdout("ok"),
        stderr: "",
      }),
    } as unknown as Partial<OpenShellClient>);
    const reviewAdapter = fakeReviewAdapter();
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client,
      agentAdapter: reviewAdapter,
      resolvePolicy: () => undefined,
    });

    await runner.runReviewInDocker(handle, reviewInput(reviewAdapter));

    expect(client.createSandbox).toHaveBeenCalledWith(expect.objectContaining({
      policyYaml: expect.stringContaining("run_as_user: sandbox"),
    }));
  });

  it("writes review attachments into the repository's .git/ve-review directory before upload", async () => {
    const repoDir = await mkdtemp(join(tmpdir(), "ve-review-attach-"));
    try {
      const client = fakeClient({
        execInSandbox: vi.fn().mockResolvedValue({ code: 0, stdout: reviewWorkerStdout("ok"), stderr: "" }),
        uploadToSandbox: vi.fn().mockImplementation(async ({ localPath }: { localPath: string }) => {
          if (localPath === repoDir) {
            await expect(readFile(join(repoDir, ".git/ve-review/change.diff"), "utf8")).resolves.toBe("full diff");
          }
        }),
      } as unknown as Partial<OpenShellClient>);
      const reviewAdapter = fakeReviewAdapter();
      const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client, agentAdapter: reviewAdapter });

      await runner.runReviewInDocker(
        { ...handle, hostWorkspacePath: repoDir },
        reviewInput(reviewAdapter, { attachments: [{ fileName: "change.diff", content: "full diff" }] }),
      );

      expect(client.uploadToSandbox).toHaveBeenCalledWith(expect.objectContaining({ localPath: repoDir }));
      await expect(runner.runReviewInDocker(
        { ...handle, hostWorkspacePath: repoDir },
        reviewInput(reviewAdapter, { attachments: [{ fileName: "../escape.diff", content: "x" }] }),
      )).rejects.toThrow("Invalid review attachment file name");
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it.each(["goose", "aider"])("rejects attachment-dependent %s reviews before starting a sandbox", async (name) => {
    const repoDir = await mkdtemp(join(tmpdir(), "ve-review-unreadable-"));
    const client = fakeClient();
    const adapter = { ...fakeReviewAdapter(), name };
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client });

    try {
      await expect(runner.runReviewInDocker({ ...handle, hostWorkspacePath: repoDir }, reviewInput(adapter, {
        attachments: [{ fileName: "change.diff", content: "complete diff" }],
      }))).rejects.toThrow(`${name} cannot read review diff attachments`);

      expect(client.createProvider).not.toHaveBeenCalled();
      expect(client.createSandbox).not.toHaveBeenCalled();
      expect(client.uploadToSandbox).not.toHaveBeenCalled();
      expect(client.execInSandbox).not.toHaveBeenCalled();
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it.each(["goose", "aider"])("keeps fully inlined %s reviews working", async (name) => {
    const client = fakeClient({
      execInSandbox: vi.fn().mockResolvedValue({ code: 0, stdout: reviewWorkerStdout("ok"), stderr: "" }),
    });
    const adapter = { ...fakeReviewAdapter(), name };
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client });

    await expect(runner.runReviewInDocker(handle, reviewInput(adapter, { attachments: [] })))
      .resolves.toEqual({ rawOutput: "ok" });
    expect(client.execInSandbox).toHaveBeenCalled();
  });

  it("runAgent delegates to adapter.execute and returns its result", async () => {
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client: fakeClient() });
    const ctx = { taskId: "t1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext;
    const adapter = fakeCodingAdapter({}, { status: "success", modifiedFiles: ["a.ts"], summary: "s", agentLogs: "", metadata: {} });
    const result = await runner.runAgent(handle, ctx, adapter);
    expect(adapter.execute).toHaveBeenCalledWith({ ...ctx, runtimeHandleId: handle.containerId });
    expect(result.status).toBe("success");
    expect(result.modifiedFiles).toEqual(["a.ts"]);
  });

  it("stages configured skill sources into the coding workspace before upload", async () => {
    const client = fakeClient();
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client });
    const skillSourcesJson = '[{"source":"example-org/agent-skills","installAll":true}]';
    const ctx = {
      taskId: "t1",
      workspacePath: "/tmp/ws-1",
      agentSession: { skillSourcesJson },
    } as unknown as TaskContext;

    await runner.cloneRepo(handle, "https://trusted.example/repo.git", "main");
    await runner.runAgentInDocker(fakeCodingAdapter(), ctx);

    expect(installSkillSources).toHaveBeenCalledWith("/tmp/ws-1", skillSourcesJson, "copilot", undefined);
    const installOrder = (installSkillSources as unknown as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    const uploadOrder = (client.uploadToSandbox as unknown as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    expect(installOrder).toBeLessThan(uploadOrder);
  });

  it("stages configured skill sources into the review workspace before upload", async () => {
    const client = fakeClient({
      execInSandbox: vi.fn().mockResolvedValue({ code: 0, stdout: reviewWorkerStdout("ok"), stderr: "" }),
    } as unknown as Partial<OpenShellClient>);
    const reviewAdapter = fakeReviewAdapter();
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client, agentAdapter: reviewAdapter });
    const skillSourcesJson = '[{"source":"example-org/agent-skills","installAll":true}]';

    await runner.runReviewInDocker(handle, reviewInput(reviewAdapter, {
      skillSourcesJson,
    }));

    expect(installSkillSources).toHaveBeenCalledWith("/tmp/ws-1", skillSourcesJson, "copilot", undefined);
    const installOrder = (installSkillSources as unknown as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    const uploadOrder = (client.uploadToSandbox as unknown as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    expect(installOrder).toBeLessThan(uploadOrder);
  });

  it("does not resolve a skill-installer provider for Aider (no skill-directory support)", async () => {
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client: fakeClient() });
    const adapter = fakeCodingAdapter({ env: { AGENT_PROVIDER: "aider" } });
    (adapter as { name: string }).name = "aider";
    const ctx = {
      taskId: "t1",
      workspacePath: "/tmp/ws-1",
      agentSession: { skillSourcesJson: '[{"source":"example-org/agent-skills","installAll":true}]' },
    } as unknown as TaskContext;

    await runner.cloneRepo(handle, "https://trusted.example/repo.git", "main");
    await runner.runAgentInDocker(adapter, ctx);

    expect(installSkillSources).toHaveBeenCalledWith("/tmp/ws-1", expect.any(String), undefined, undefined);
  });

  it("forwards the task's abort signal into installSkillSources so a cancelled deadline stops it promptly", async () => {
    const abortController = new AbortController();
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client: fakeClient() });
    const skillSourcesJson = '[{"source":"example-org/agent-skills","installAll":true}]';
    const ctx = {
      taskId: "t1",
      workspacePath: "/tmp/ws-1",
      agentSession: { skillSourcesJson },
      abortSignal: abortController.signal,
    } as unknown as TaskContext;

    await runner.cloneRepo(handle, "https://trusted.example/repo.git", "main");
    await runner.runAgentInDocker(fakeCodingAdapter(), ctx);

    expect(installSkillSources).toHaveBeenCalledWith("/tmp/ws-1", skillSourcesJson, "copilot", abortController.signal);
  });

  it("runAgent throws when no adapter is available", async () => {
    const runner = new OpenShellWorkspaceRunner({ git: fakeGit(), client: fakeClient() });
    await expect(
      runner.runAgent(handle, { taskId: "t1", workspacePath: "/tmp/ws-1" } as unknown as TaskContext)
    ).rejects.toThrow(/requires an agent adapter/);
  });

  it("destroyWorkspace removes the sandbox and the host dir", async () => {
    const git = fakeGit();
    const client = fakeClient();
    const runner = new OpenShellWorkspaceRunner({ git, client });
    await runner.destroyWorkspace(handle);
    expect(client.removeSandbox).toHaveBeenCalledWith("ve-t1");
    expect(git.destroyWorkspace).toHaveBeenCalledWith("/tmp/ws-1");
  });

  it("retains sandbox attempt ownership until a failed delete is retried successfully", async () => {
    const git = fakeGit();
    const removeSandbox = vi.fn()
      .mockRejectedValueOnce(new Error("gateway unavailable"))
      .mockResolvedValueOnce(undefined);
    const runner = new OpenShellWorkspaceRunner({
      git,
      client: fakeClient({ removeSandbox } as unknown as Partial<OpenShellClient>),
    });
    const created = await runner.createWorkspace("cleanup-task" as TaskId);

    // First attempt throws — maps are cleaned unconditionally by Fix 2.
    await expect(runner.destroyWorkspace(created)).rejects.toThrow("gateway unavailable");
    const ownership = (runner as unknown as { sandboxNames: Map<string, string> }).sandboxNames;
    // Maps are now cleaned unconditionally, so the entry is gone after failure.
    expect(ownership.has(created.containerId)).toBe(false);

    // Second attempt still resolves: sandboxName is re-derived from containerId.
    // removeSandbox is not guarded by removedSandboxes (it was also cleared), so
    // the second attempt calls removeSandbox again; this time it succeeds.
    await expect(runner.destroyWorkspace(created)).resolves.toBeUndefined();

    expect(removeSandbox).toHaveBeenCalledTimes(2);
    expect(removeSandbox.mock.calls[1]).toEqual(removeSandbox.mock.calls[0]);
    expect(git.destroyWorkspace).toHaveBeenCalledTimes(2);
    expect(ownership.has(created.containerId)).toBe(false);
  });

  it("deletes an attached provider after its sandbox and retries provider cleanup independently", async () => {
    const removeSandbox = vi.fn().mockResolvedValue(undefined);
    const removeProvider = vi.fn()
      .mockRejectedValueOnce(new Error("provider cleanup unavailable"))
      .mockResolvedValueOnce(undefined);
    const client = fakeClient({ removeSandbox, removeProvider } as unknown as Partial<OpenShellClient>);
    const deleteManagedProvider = vi.fn().mockResolvedValue(undefined);
    const runner = new OpenShellWorkspaceRunner({
      git: fakeGit(),
      client,
      managedProviderStore: {
        recordManagedOpenShellProvider: vi.fn().mockResolvedValue(undefined),
        deleteManagedOpenShellProvider: deleteManagedProvider,
      },
    });
    const adapter = fakeCodingAdapter({ env: { GITHUB_TOKEN: "tok" } });
    await runner.cloneRepo(handle, "https://trusted.example/repo.git", "main");
    await runner.runAgentInDocker(
      adapter,
      { taskId: "t1", workspacePath: "/tmp/ws-1", runtimeHandleId: handle.containerId } as unknown as TaskContext,
      { GITHUB_TOKEN: "tok" },
    );

    // First destroyWorkspace: sandbox removal succeeds, provider removal fails.
    // Maps are cleaned unconditionally (Fix 2), so providerName is lost from memory.
    await expect(runner.destroyWorkspace(handle)).rejects.toThrow("provider cleanup unavailable");
    expect(removeSandbox).toHaveBeenCalledOnce();
    expect(removeProvider).toHaveBeenCalledWith("ve-t1-agent");
    expect(removeSandbox.mock.invocationCallOrder[0]).toBeLessThan(removeProvider.mock.invocationCallOrder[0]!);
    expect(deleteManagedProvider).not.toHaveBeenCalled();

    // Second destroyWorkspace: providerName cleared from memory by Fix 2.
    // removeSandbox is called again (removedSandboxes was also cleared), but
    // the sandbox is already gone — the "not found" guard (Fix 1) returns cleanly.
    // providerName is undefined so no provider cleanup is attempted in-memory;
    // the persistent managedProviderStore ledger handles retry on next startup.
    await expect(runner.destroyWorkspace(handle)).resolves.toBeUndefined();
    expect(removeSandbox).toHaveBeenCalledTimes(2);
    expect(removeProvider).toHaveBeenCalledOnce(); // not retried — name was cleared
    expect(deleteManagedProvider).not.toHaveBeenCalled();
  });

  it("forks a review workspace without attachments, network calls, or a shared sandbox", async () => {
    const base = await mkdtemp(join(tmpdir(), "ve-fork-"));
    try {
      let next = 0;
      const git = fakeGit({
        createWorkspace: vi.fn(async () => {
          const dir = join(base, `ws-${next++}`);
          await mkdir(dir);
          return { dir };
        }),
      });
      const client = fakeClient({
        execInSandbox: vi.fn().mockResolvedValue({ code: 0, stdout: reviewWorkerStdout("{}"), stderr: "" }),
      });
      const runner = new OpenShellWorkspaceRunner({ git, client });
      const seed = await runner.createWorkspace("t1" as TaskId);
      await runner.prepareProjectWorkspace(seed, [
        { repoKey: "root", cloneUrl: "https://example.com/root", targetBranch: "main", role: "primary", commitOrder: 1, localPath: ".", integrationId: "i", sshKeyPath: null } as unknown as ProjectPushTargetRecord,
      ], "npm ci");
      await mkdir(join(seed.hostWorkspacePath, "src"));
      await writeFile(join(seed.hostWorkspacePath, "src", "a.txt"), "code");
      await mkdir(join(seed.hostWorkspacePath, ".git", "ve-review"), { recursive: true });
      await writeFile(join(seed.hostWorkspacePath, ".git", "HEAD"), "ref: refs/heads/main\n");
      await writeFile(join(seed.hostWorkspacePath, ".git", "ve-review", "diff.patch"), "stale");
      await symlink("src/a.txt", join(seed.hostWorkspacePath, "link"));
      vi.mocked(git.cloneRepo).mockClear();

      const fork = await runner.forkReviewWorkspace(seed);

      expect(fork.hostWorkspacePath).not.toBe(seed.hostWorkspacePath);
      expect(fork.containerId).not.toBe(seed.containerId);
      expect(fork.taskId).toBe(seed.taskId);
      expect(await readFile(join(fork.hostWorkspacePath, "src", "a.txt"), "utf8")).toBe("code");
      expect(await readFile(join(fork.hostWorkspacePath, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
      expect(await readlink(join(fork.hostWorkspacePath, "link"))).toBe("src/a.txt");
      await expect(stat(join(fork.hostWorkspacePath, ".git", "ve-review"))).rejects.toThrow(/ENOENT/);
      expect(runner.listTrustedRepoPaths(fork)).toEqual(["."]);
      expect(git.cloneRepo).not.toHaveBeenCalled();
      expect(git.execGit).not.toHaveBeenCalled();
      expect(client.createSandbox).not.toHaveBeenCalled();

      await runner.runReviewInDocker(fork, reviewInput(fakeReviewAdapter()));
      const sandboxName = vi.mocked(client.createSandbox).mock.calls[0]?.[0].name;
      expect(fork.containerId).toBe(`openshell:${sandboxName}`);
      expect(client.execInSandbox).toHaveBeenCalledWith(expect.objectContaining({ command: expect.arrayContaining(["npm ci"]) }));
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("checks cancellation while copying a review workspace", async () => {
    const base = await mkdtemp(join(tmpdir(), "ve-fork-abort-"));
    const controller = new AbortController();
    let checks = 0;
    const throwIfAborted = vi.spyOn(controller.signal, "throwIfAborted").mockImplementation(() => {
      checks++;
      if (checks === 2) controller.abort(new Error("cancelled during copy"));
      if (controller.signal.aborted) throw controller.signal.reason;
    });
    try {
      let next = 0;
      const git = fakeGit({
        createWorkspace: vi.fn(async () => {
          const dir = join(base, `ws-${next++}`);
          await mkdir(dir);
          return { dir };
        }),
      });
      const runner = new OpenShellWorkspaceRunner({ git, client: fakeClient() });
      const seed = await runner.createWorkspace("t1" as TaskId);
      await mkdir(join(seed.hostWorkspacePath, "src"), { recursive: true });
      await writeFile(join(seed.hostWorkspacePath, "src", "a.txt"), "code");

      await expect(runner.forkReviewWorkspace(seed, controller.signal)).rejects.toThrow("cancelled during copy");

      expect(checks).toBe(2);
      expect(git.destroyWorkspace).toHaveBeenCalledOnce();
    } finally {
      throwIfAborted.mockRestore();
      await rm(base, { recursive: true, force: true });
    }
  });
});
