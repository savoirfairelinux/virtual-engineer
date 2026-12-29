import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  ConcurrencyDrainError,
  createConcurrencyTracker,
  type ConcurrencyTrackerDeps,
} from "../../src/orchestrator/concurrencyTracker.js";
import { makeTaskId, type AgentId, type AgentRecord, type ProjectId } from "../../src/interfaces.js";

function pid(s: string): ProjectId {
  return s as ProjectId;
}
function aid(s: string): AgentId {
  return s as AgentId;
}

interface Stubs {
  agents: Map<string, Partial<AgentRecord>>;
  global: number | null;
  deps: ConcurrencyTrackerDeps;
}

function makeStubs(opts: {
  perAgent?: number;
  integrationId?: string;
  cacheTtlMs?: number;
} = {}): Stubs {
  const agents = new Map<string, Partial<AgentRecord>>();
  const stub: Stubs = {
    agents,
    global: null,
    deps: {
      agentStore: {
        async getAgentById(id) {
          const a = agents.get(id) ?? { id, maxConcurrent: opts.perAgent ?? 1, integrationId: opts.integrationId ?? null };
          return a as AgentRecord;
        },
      },
      ...(opts.cacheTtlMs !== undefined ? { cacheTtlMs: opts.cacheTtlMs } : {}),
    },
  };
  return stub;
}

describe("ConcurrencyTracker", () => {
  it("keeps a review stage on its resolved integration after the agent is rebound", async () => {
    const stubs = makeStubs({ cacheTtlMs: 0 });
    stubs.agents.set("a1", { id: aid("a1"), integrationId: "copilot-b", maxConcurrent: 1 });
    stubs.agents.set("a2", { id: aid("a2"), integrationId: "copilot-a", maxConcurrent: 1 });
    const tracker = createConcurrencyTracker(stubs.deps);
    const lease = await tracker.acquireWhenAvailable(
      pid("p1"), aid("a1"), undefined, undefined, undefined,
      { integrationKey: "copilot-a", perIntegration: 1 },
    );
    expect(tracker.snapshot().perAgent).toEqual({ "copilot-a": 1 });
    expect(await tracker.canStart(pid("p2"), aid("a2"))).toBe(false);
    tracker.release(lease);
  });

  it("keeps rebound stages queued behind the original integration's active run", async () => {
    const stubs = makeStubs({ cacheTtlMs: 0 });
    stubs.agents.set("a1", { id: aid("a1"), integrationId: "copilot-b", maxConcurrent: 1 });
    stubs.agents.set("a2", { id: aid("a2"), integrationId: "copilot-a", maxConcurrent: 1 });
    const tracker = createConcurrencyTracker(stubs.deps);
    const active = await tracker.acquire(pid("p2"), aid("a2"));
    const task = makeTaskId("review");
    const queued = tracker.acquireWhenAvailable(pid("p1"), aid("a1"), undefined, task, 1, {
      integrationKey: "copilot-a", perIntegration: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(tracker.isWaiting(task)).toBe(true);
    tracker.release(active!);
    const lease = await queued;
    expect(tracker.snapshot().perAgent).toEqual({ "copilot-a": 1 });
    tracker.release(lease);
  });

  it("queues an acquisition until the integration slot is released", async () => {
    const stubs = makeStubs({ perAgent: 1 });
    const tracker = createConcurrencyTracker(stubs.deps);
    const first = await tracker.acquire(pid("p1"), aid("a1"));
    expect(first).not.toBeNull();

    let resolved = false;
    const queued = tracker.acquireWhenAvailable(pid("p1"), aid("a1")).then((lease) => {
      resolved = true;
      return lease;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    tracker.release(first!);
    const second = await queued;
    expect(tracker.snapshot().global).toBe(1);
    tracker.release(second);
    expect(tracker.snapshot().global).toBe(0);
  });

  it("reports a task as queued until its slot is granted or its wait is cancelled", async () => {
    const tracker = createConcurrencyTracker(makeStubs({ perAgent: 1 }).deps);
    const first = await tracker.acquire(pid("p1"), aid("a1"));
    const nextId = makeTaskId("next");
    const cancelledId = makeTaskId("cancelled");
    const controller = new AbortController();
    const next = tracker.acquireWhenAvailable(pid("p1"), aid("a1"), undefined, nextId);
    const cancelled = tracker.acquireWhenAvailable(pid("p1"), aid("a1"), controller.signal, cancelledId);

    expect(tracker.isWaiting(nextId)).toBe(true);
    expect(tracker.isWaiting(cancelledId)).toBe(true);
    controller.abort(new Error("cancelled"));
    await expect(cancelled).rejects.toThrow("cancelled");
    expect(tracker.isWaiting(cancelledId)).toBe(false);

    tracker.release(first!);
    const nextLease = await next;
    expect(tracker.isWaiting(nextId)).toBe(false);
    tracker.release(nextLease);
  });

  it("does not let a direct acquisition bypass an earlier waiter on the same integration", async () => {
    const agent = { id: aid("a1"), integrationId: "copilot-1", maxConcurrent: 2 } as AgentRecord;
    let lookupCount = 0;
    let resolveQueuedLookup: ((record: AgentRecord) => void) | undefined;
    const tracker = createConcurrencyTracker({
      cacheTtlMs: 0,
      agentStore: {
        async getAgentById() {
          lookupCount += 1;
          if (lookupCount === 2) {
            return new Promise<AgentRecord>((resolve) => { resolveQueuedLookup = resolve; });
          }
          return agent;
        },
      },
    });
    const active = await tracker.acquire(pid("p1"), aid("a1"));
    const queued = tracker.acquireWhenAvailable(pid("p2"), aid("a1"));
    const bypass = await tracker.acquire(pid("p3"), aid("a1"));
    resolveQueuedLookup?.(agent);
    if (bypass !== null) tracker.release(bypass);
    const next = await queued;

    expect(bypass).toBeNull();
    tracker.release(active!);
    tracker.release(next);
  });

  it("grants the next slot to the older task even when a newer task enqueues first", async () => {
    const tracker = createConcurrencyTracker(makeStubs({ perAgent: 1 }).deps);
    const active = await tracker.acquire(pid("p1"), aid("a1"));
    // Newer task (higher createdAt) enqueues first, then older task (lower createdAt).
    const newer = tracker.acquireWhenAvailable(
      pid("p2"), aid("a1"), undefined, makeTaskId("newer"), 200,
    );
    const older = tracker.acquireWhenAvailable(
      pid("p3"), aid("a1"), undefined, makeTaskId("older"), 100,
    );

    tracker.release(active!);
    // Older task (lower priority) must win the first freed slot.
    const olderLease = await older;
    expect(tracker.snapshot().global).toBe(1);
    tracker.release(olderLease);
    // Only after the older task releases does the newer task acquire.
    const newerLease = await newer;
    expect(tracker.snapshot().global).toBe(1);
    tracker.release(newerLease);
    expect(tracker.snapshot().global).toBe(0);
  });

  it("rejects a queued acquisition when its limit lookup fails", async () => {
    const tracker = createConcurrencyTracker({
      agentStore: {
        getAgentById: vi.fn().mockRejectedValue(new Error("database unavailable")),
      },
    });

    await expect(tracker.acquireWhenAvailable(pid("p1"), aid("a1"))).rejects.toThrow(
      "database unavailable",
    );
  });

  it("removes an aborted waiter without consuming the next released slot", async () => {
    const stubs = makeStubs({ perAgent: 1 });
    const tracker = createConcurrencyTracker(stubs.deps);
    const first = await tracker.acquire(pid("p1"), aid("a1"));
    const controller = new AbortController();
    const aborted = tracker.acquireWhenAvailable(pid("p1"), aid("a1"), controller.signal);
    const next = tracker.acquireWhenAvailable(pid("p2"), aid("a1"));

    controller.abort(new Error("review cancelled"));
    await expect(aborted).rejects.toThrow("review cancelled");
    tracker.release(first!);

    const nextLease = await next;
    expect(tracker.snapshot()).toEqual({ global: 1, perProject: { p2: 1 }, perAgent: { "agent:a1": 1 } });
    tracker.release(nextLease);
  });

  it("does not strand the next waiter when the first aborts during release draining", async () => {
    const stubs = makeStubs({ perAgent: 1 });
    const tracker = createConcurrencyTracker(stubs.deps);
    const first = await tracker.acquire(pid("p1"), aid("a1"));
    const controller = new AbortController();
    const aborted = tracker.acquireWhenAvailable(pid("p1"), aid("a1"), controller.signal);
    const next = tracker.acquireWhenAvailable(pid("p2"), aid("a1"));

    tracker.release(first!);
    controller.abort(new Error("cancelled during drain"));

    await expect(aborted).rejects.toThrow("cancelled during drain");
    const nextLease = await next;
    expect(tracker.snapshot().perProject).toEqual({ p2: 1 });
    tracker.release(nextLease);
  });

  it("acquire increments all 3 counters and release decrements", async () => {
    const stubs = makeStubs({ perAgent: 5, integrationId: "copilot-1" });
    const t = createConcurrencyTracker(stubs.deps);
    const lease = await t.acquire(pid("p1"), aid("a1"));
    expect(lease).not.toBeNull();
    expect(t.snapshot()).toEqual({ global: 1, perProject: { p1: 1 }, perAgent: { "copilot-1": 1 } });
    t.release(lease!);
    expect(t.snapshot()).toEqual({ global: 0, perProject: {}, perAgent: {} });
  });

  it("project ownership does not gate starts", async () => {
    const stubs = makeStubs({ perAgent: 5 });
    const t = createConcurrencyTracker(stubs.deps);
    expect(await t.acquire(pid("p1"), aid("a1"))).not.toBeNull();
    expect(await t.acquire(pid("p1"), aid("a2"))).not.toBeNull();
  });

  it("acquire returns false when per-agent limit reached and does not mutate", async () => {
    const stubs = makeStubs({ perAgent: 1 });
    const t = createConcurrencyTracker(stubs.deps);
    expect(await t.acquire(pid("p1"), aid("a1"))).not.toBeNull();
    const before = t.snapshot();
    expect(await t.acquire(pid("p2"), aid("a1"))).toBeNull();
    expect(t.snapshot()).toEqual(before);
  });

  it("acquire returns false when integration limit reached", async () => {
    const stubs = makeStubs({ perAgent: 2, integrationId: "copilot-1" });
    stubs.agents.set("a1", { id: aid("a1"), maxConcurrent: 2, integrationId: "copilot-1" });
    stubs.agents.set("a2", { id: aid("a2"), maxConcurrent: 2, integrationId: "copilot-1" });
    stubs.agents.set("a3", { id: aid("a3"), maxConcurrent: 2, integrationId: "copilot-1" });
    const t = createConcurrencyTracker(stubs.deps);
    expect(await t.acquire(pid("p1"), aid("a1"))).not.toBeNull();
    expect(await t.acquire(pid("p2"), aid("a2"))).not.toBeNull();
    expect(await t.acquire(pid("p3"), aid("a3"))).toBeNull();
  });

  it("canStart is non-mutating", async () => {
    const stubs = makeStubs({ perAgent: 5 });
    const t = createConcurrencyTracker(stubs.deps);
    expect(await t.canStart(pid("p1"), aid("a1"))).toBe(true);
    expect(await t.canStart(pid("p1"), aid("a1"))).toBe(true);
    expect(t.snapshot().global).toBe(0);
  });

  it("counts multiple projects and agents for diagnostics", async () => {
    const stubs = makeStubs({ perAgent: 5 });
    const t = createConcurrencyTracker(stubs.deps);
    expect(await t.acquire(pid("p1"), aid("a1"))).not.toBeNull();
    expect(await t.acquire(pid("p1"), aid("a2"))).not.toBeNull();
    expect(await t.acquire(pid("p1"), aid("a3"))).not.toBeNull();
    expect(await t.acquire(pid("p2"), aid("a3"))).not.toBeNull(); // p2 still empty
    const s = t.snapshot();
    expect(s.perProject).toEqual({ p1: 3, p2: 1 });
  });

  it("treats agent maxConcurrent <= 0 as 1", async () => {
    const stubs = makeStubs();
    stubs.agents.set("a1", { id: aid("a1"), maxConcurrent: -3 });
    const t = createConcurrencyTracker(stubs.deps);
    expect(await t.acquire(pid("p1"), aid("a1"))).not.toBeNull();
    expect(await t.acquire(pid("p1"), aid("a1"))).toBeNull(); // floor=1 enforced
  });

  it("distinct integrations do not share the same gate", async () => {
    const stubs = makeStubs();
    stubs.agents.set("a1", { id: aid("a1"), maxConcurrent: 1, integrationId: "copilot-1" });
    stubs.agents.set("a2", { id: aid("a2"), maxConcurrent: 1, integrationId: "copilot-2" });
    const t = createConcurrencyTracker(stubs.deps);
    expect(await t.acquire(pid("p1"), aid("a1"))).not.toBeNull();
    expect(await t.acquire(pid("p2"), aid("a2"))).not.toBeNull();
  });

  it("releases the exact acquired integration after agent configuration changes", async () => {
    const stubs = makeStubs({ cacheTtlMs: 0 });
    const t = createConcurrencyTracker(stubs.deps);
    stubs.agents.set("a1", { id: aid("a1"), maxConcurrent: 2, integrationId: "copilot-old" });
    const oldLease = await t.acquire(pid("p1"), aid("a1"));
    stubs.agents.set("a1", { id: aid("a1"), maxConcurrent: 2, integrationId: "copilot-new" });
    const newLease = await t.acquire(pid("p1"), aid("a1"));

    expect(t.snapshot().perAgent).toEqual({ "copilot-old": 1, "copilot-new": 1 });
    t.release(oldLease!);
    expect(t.snapshot().perAgent).toEqual({ "copilot-new": 1 });
    t.release(newLease!);
    expect(t.snapshot()).toEqual({ global: 0, perProject: {}, perAgent: {} });
  });

  it("consumes a lease only once", async () => {
    const t = createConcurrencyTracker(makeStubs({ perAgent: 2 }).deps);
    const lease = await t.acquire(pid("p1"), aid("a1"));
    t.release(lease!);
    t.release(lease!);
    expect(t.snapshot()).toEqual({ global: 0, perProject: {}, perAgent: {} });
  });

  describe("shutdown drain", () => {
    it("grants no new slots once draining and rejects queued acquisitions", async () => {
      const t = createConcurrencyTracker(makeStubs({ perAgent: 1 }).deps);
      const running = await t.acquire(pid("p1"), aid("a1"));
      const queued = t.acquireWhenAvailable(pid("p1"), aid("a1"), undefined, makeTaskId("queued"));
      await vi.waitFor(() => expect(t.isWaiting(makeTaskId("queued"))).toBe(true));

      t.beginDrain();

      await expect(queued).rejects.toBeInstanceOf(ConcurrencyDrainError);
      expect(t.isWaiting(makeTaskId("queued"))).toBe(false);
      await expect(t.acquireWhenAvailable(pid("p2"), aid("a2"))).rejects.toBeInstanceOf(ConcurrencyDrainError);
      expect(await t.canStart(pid("p2"), aid("a2"))).toBe(false);
      expect(await t.acquire(pid("p2"), aid("a2"))).toBeNull();
      t.release(running!);
      expect(t.snapshot().global).toBe(0);
    });

    it("grants no slot when draining begins while earlier waiters are checked", async () => {
      let gate: Promise<void> | undefined;
      let openGate!: () => void;
      const t = createConcurrencyTracker({
        cacheTtlMs: 0,
        agentStore: {
          async getAgentById(id) {
            if (id === aid("a1") && gate !== undefined) await gate;
            return { id, maxConcurrent: 1, integrationId: id === aid("a1") ? "int-a" : "int-b" } as AgentRecord;
          },
        },
      });
      const running = await t.acquire(pid("p1"), aid("a1"));
      const queued = t.acquireWhenAvailable(pid("p1"), aid("a1"), undefined, makeTaskId("queued"));
      const queuedRejected = expect(queued).rejects.toBeInstanceOf(ConcurrencyDrainError);
      await vi.waitFor(() => expect(t.isWaiting(makeTaskId("queued"))).toBe(true));
      gate = new Promise((resolve) => { openGate = resolve; });

      const other = t.acquire(pid("p2"), aid("b1"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      t.beginDrain();
      openGate();

      expect(await other).toBeNull();
      await queuedRejected;
      expect(t.snapshot().global).toBe(1);
      t.release(running!);
    });
  });

  describe("cache TTL", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("agent limit change is reflected on next acquire after TTL elapses", async () => {
      const stubs = makeStubs({ perAgent: 1, cacheTtlMs: 1000 });
      const t = createConcurrencyTracker(stubs.deps);
      const firstLease = await t.acquire(pid("p1"), aid("a1"));
      expect(firstLease).not.toBeNull();
      // Even after release, cache still says perAgent=1
      t.release(firstLease!);
      // Bump the limit at the source
      stubs.agents.set("a1", { id: aid("a1"), maxConcurrent: 2 });
      // Within TTL: new value not yet visible.
      expect(await t.acquire(pid("p1"), aid("a1"))).not.toBeNull();
      expect(await t.acquire(pid("p2"), aid("a1"))).toBeNull(); // cache still says 1
      vi.setSystemTime(new Date(Date.now() + 2000));
      expect(await t.acquire(pid("p2"), aid("a1"))).not.toBeNull(); // cache refreshed → limit=2
    });
  });
});
