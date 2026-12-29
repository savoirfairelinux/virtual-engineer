import { describe, expect, it, vi } from "vitest";
import { makeProjectId, makeTaskId } from "../../src/interfaces.js";
import { TaskLifecycleCoordinator } from "../../src/orchestrator/taskLifecycleCoordinator.js";

describe("TaskLifecycleCoordinator", () => {
  it("marks a project deleting before waiting for an existing start lease", async () => {
    const coordinator = new TaskLifecycleCoordinator();
    const projectId = makeProjectId("project-1");
    const lease = await coordinator.acquireProjectStart(projectId);
    expect(lease).not.toBeNull();
    const deletion = vi.fn(async () => undefined);

    const deleting = coordinator.deleteProject(projectId, async () => [], deletion);
    await Promise.resolve();

    await expect(coordinator.acquireProjectStart(projectId)).resolves.toBeNull();
    expect(deletion).not.toHaveBeenCalled();
    lease?.release();
    await deleting;
    expect(deletion).toHaveBeenCalledOnce();
  });

  it("aborts and awaits an active task before applying a terminal mutation", async () => {
    const coordinator = new TaskLifecycleCoordinator();
    const taskId = makeTaskId("task-1");
    let operationFinished = false;
    const active = coordinator.runTask(taskId, async (signal) => {
      if (!signal.aborted) {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      operationFinished = true;
    });
    await Promise.resolve();
    const mutation = vi.fn(async () => {
      expect(operationFinished).toBe(true);
    });

    await coordinator.cancelTaskAndRun(taskId, mutation);
    await active;

    expect(mutation).toHaveBeenCalledOnce();
  });

  it("waits for every running task operation, including ones started while waiting", async () => {
    const coordinator = new TaskLifecycleCoordinator();
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    void coordinator.runTask(makeTaskId("task-1"), () => new Promise<void>((resolve) => { finishFirst = resolve; }));
    let idle: boolean | undefined;
    const waiting = coordinator.waitForIdle(60_000).then((value) => { idle = value; });

    void coordinator.runTask(makeTaskId("task-2"), () => new Promise<void>((resolve) => { finishSecond = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    finishFirst();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(idle).toBeUndefined();
    expect(coordinator.activeTaskCount()).toBe(1);
    finishSecond();
    await waiting;

    expect(idle).toBe(true);
    await expect(coordinator.waitForIdle(60_000)).resolves.toBe(true);
  });

  it("stops waiting for task operations on timeout or abort", async () => {
    vi.useFakeTimers();
    try {
      const coordinator = new TaskLifecycleCoordinator();
      void coordinator.runTask(makeTaskId("task-1"), () => new Promise<void>(() => undefined));
      const timedOut = coordinator.waitForIdle(1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(timedOut).resolves.toBe(false);

      const controller = new AbortController();
      const aborted = coordinator.waitForIdle(60_000, controller.signal);
      controller.abort();
      await expect(aborted).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
