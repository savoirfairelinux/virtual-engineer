/**
 * Multi-level concurrency tracker.
 *
 * In-memory, single-process counters that gate active agent runs at one level:
 *   1. Per AI adapter integration (`agents.integrationId`) using
 *      `agents.maxConcurrent` (default 1, floor = 1)
 *
 * Project counters are tracked for diagnostics only.
 *
 * Single-process model: this lives entirely in the orchestrator process.
 * No cross-process / distributed coordination. After a process restart all
 * counters reset to 0; in-flight tasks resume their cycles via state recovery,
 * and `runWorkflow` re-acquires their slot lazily.
 *
 * Limits are read from agent records on every call (with a tiny TTL
 * cache to avoid hammering SQLite). Edits via the admin UI take
 * effect within the cache TTL.
 */
import type { AgentId, AgentRecord, ProjectId, TaskId } from "../interfaces.js";
import { toRejectionError } from "../utils/rejection.js";
import { getLogger } from "../logger.js";

const log = getLogger("concurrency-tracker");

/** TTL for the per-deps limit cache, in milliseconds. */
const DEFAULT_CACHE_TTL_MS = 5_000;

export interface ConcurrencyLimits {
  /** Per-integration ceiling. Always `>= 1`. */
  perIntegration: number;
  /** Adapter/integration key used for shared counting across agents. */
  integrationKey: string;
}

export interface ConcurrencySnapshot {
  global: number;
  perProject: Record<string, number>;
  perAgent: Record<string, number>;
}

declare const concurrencyLeaseBrand: unique symbol;

/**
 * Rejects queued and new {@link ConcurrencyTracker.acquireWhenAvailable} calls
 * once a graceful shutdown has begun. Callers must leave their task in a state
 * that startup recovery resumes instead of failing it.
 */
export class ConcurrencyDrainError extends Error {
  constructor() {
    super("Orchestrator is shutting down; no new agent runs start");
    this.name = "ConcurrencyDrainError";
  }
}

export interface ConcurrencyLease {
  readonly [concurrencyLeaseBrand]: true;
}

export interface ConcurrencyTracker {
  /**
    * Returns true if a new task can start (all gating limits would still be
   * respected). Does NOT mutate counters — call {@link acquire} to actually
   * claim a slot.
   */
  canStart(projectId: ProjectId, agentId: AgentId): Promise<boolean>;

  /**
   * Reserve a slot. Returns false if the call would breach any limit; in that
   * case no counters are mutated. Atomic in the single-threaded Node sense:
   * the caller must not `await` between {@link canStart} and {@link acquire}
   * if it relies on the prior decision.
   */
  acquire(projectId: ProjectId, agentId: AgentId): Promise<ConcurrencyLease | null>;

  /** Wait until a slot is available, then reserve and return it. */
  acquireWhenAvailable(
    projectId: ProjectId,
    agentId: AgentId,
    signal?: AbortSignal,
    taskId?: TaskId,
    priority?: number,
    pinnedLimits?: ConcurrencyLimits,
  ): Promise<ConcurrencyLease>;

  isWaiting(taskId: TaskId): boolean;

  /**
   * Release a slot when a task reaches a terminal state. Idempotent: releasing
   * a never-acquired or already-released slot is a no-op (counters never go
   * negative).
   */
  release(lease: ConcurrencyLease): void;

  /** Diagnostic snapshot of the live counters. */
  snapshot(): ConcurrencySnapshot;

  /**
   * Stop granting slots before a graceful shutdown. Running agents keep their
   * slots; queued and new {@link acquireWhenAvailable} calls reject with
   * {@link ConcurrencyDrainError} so their workflows end without running an
   * agent. Irreversible.
   */
  beginDrain(): void;
}

export interface ConcurrencyTrackerDeps {
  agentStore: { getAgentById(id: AgentId): Promise<AgentRecord | null> };
  /** Override the cache TTL (ms). Defaults to 5000. Tests use this with fake timers. */
  cacheTtlMs?: number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface ActiveLease {
  projectId: ProjectId;
  agentId: AgentId;
  integrationKey: string;
}

interface PendingAcquisition {
  projectId: ProjectId;
  agentId: AgentId;
  pinnedLimits: ConcurrencyLimits | undefined;
  taskId: TaskId | undefined;
  /**
   * Creation-order priority for the wait queue. Lower values are served first,
   * so an older task (smaller `createdAt`) is granted a slot before a newer
   * task even if the newer task called `acquireWhenAvailable` first. Defaults
   * to `Infinity` when no priority is supplied, preserving FIFO-by-call-order
   * for callers that do not pass one.
   */
  priority: number;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
  settled: boolean;
  resolve: (lease: ConcurrencyLease) => void;
  reject: (error: unknown) => void;
}

/**
 * Tiny per-key TTL cache used to debounce SQLite reads of the project / agent
 * / global limits. Keyed by id (or "global"). Single-flight is unnecessary
 * here because the loader functions are cheap and idempotent.
 */
function cachedLimitsLookup<K extends string, V>(
  loader: (key: K) => Promise<V>,
  ttlMs: number
): (key: K) => Promise<V> {
  const cache = new Map<K, CacheEntry<V>>();
  return async (key: K): Promise<V> => {
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now) {
      return hit.value;
    }
    const value = await loader(key);
    cache.set(key, { value, expiresAt: now + ttlMs });
    return value;
  };
}

/** Coerce a stored maxConcurrent to a positive integer (floor = 1). */
function normalizePerEntityLimit(raw: number | null | undefined): number {
  if (raw === null || raw === undefined) return 1;
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  return Math.floor(raw);
}

/** Create a ConcurrencyTracker backed by in-memory counters and TTL-cached limit lookups. */
export function createConcurrencyTracker(deps: ConcurrencyTrackerDeps): ConcurrencyTracker {
  const ttl = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const agentLookup = cachedLimitsLookup<AgentId, AgentRecord | null>(
    (id) => deps.agentStore.getAgentById(id),
    ttl
  );
  const perProject = new Map<string, number>();
  const perIntegration = new Map<string, number>();
  const activeLeases = new WeakMap<ConcurrencyLease, ActiveLease>();
  const pendingAcquisitions: PendingAcquisition[] = [];
  let activeGlobal = 0;
  let draining = false;
  let drainRequested = false;
  let shutdownDraining = false;

  /** Fetch the current concurrency limits for an agent, using the TTL cache. */
  async function loadLimits(projectId: ProjectId, agentId: AgentId, pinned?: ConcurrencyLimits): Promise<ConcurrencyLimits> {
    const agent = await agentLookup(agentId);
    void projectId;
    const integrationKey = agent?.integrationId ?? `agent:${agentId}`;
    if (pinned !== undefined && integrationKey !== pinned.integrationKey) return pinned;
    return {
      integrationKey,
      perIntegration: normalizePerEntityLimit(agent?.maxConcurrent),
    };
  }

  /** Return true when the integration counter is below its limit. */
  function check(limits: ConcurrencyLimits, projectId: ProjectId, agentId: AgentId): boolean {
    void projectId;
    void agentId;
    if ((perIntegration.get(limits.integrationKey) ?? 0) >= limits.perIntegration) return false;
    return true;
  }

  async function hasEarlierWaiter(limits: ConcurrencyLimits, current?: PendingAcquisition): Promise<boolean> {
    for (const pending of pendingAcquisitions) {
      if (pending === current) break;
      if (pending.settled) continue;
      const pendingLimits = await loadLimits(pending.projectId, pending.agentId, pending.pinnedLimits);
      if (!pending.settled && pendingLimits.integrationKey === limits.integrationKey) return true;
    }
    return false;
  }

  async function acquireSlot(projectId: ProjectId, agentId: AgentId, current?: PendingAcquisition): Promise<ConcurrencyLease | null> {
    if (shutdownDraining) return null;
    const limits = await loadLimits(projectId, agentId, current?.pinnedLimits);
    const blocked = await hasEarlierWaiter(limits, current);
    // Draining may have begun during either await above.
    if (shutdownDraining || blocked || !check(limits, projectId, agentId)) return null;
    activeGlobal += 1;
    perProject.set(projectId, (perProject.get(projectId) ?? 0) + 1);
    perIntegration.set(limits.integrationKey, (perIntegration.get(limits.integrationKey) ?? 0) + 1);
    const lease = Object.freeze({}) as ConcurrencyLease;
    activeLeases.set(lease, { projectId, agentId, integrationKey: limits.integrationKey });
    log.debug({ projectId, agentId, activeGlobal, limits }, "acquired concurrency slot");
    return lease;
  }

  function releaseSlot(lease: ConcurrencyLease): void {
    const active = activeLeases.get(lease);
    if (active === undefined) return;
    activeLeases.delete(lease);
    const projectCount = perProject.get(active.projectId) ?? 0;
    perProject.set(active.projectId, Math.max(0, projectCount - 1));
    const integrationCount = perIntegration.get(active.integrationKey) ?? 0;
    perIntegration.set(active.integrationKey, Math.max(0, integrationCount - 1));
    activeGlobal = Math.max(0, activeGlobal - 1);
    log.debug({ ...active, activeGlobal }, "released concurrency slot");
  }

  function settlePending(pending: PendingAcquisition): void {
    pending.settled = true;
    if (pending.signal !== undefined && pending.onAbort !== undefined) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
  }

  async function drainPendingAcquisitions(): Promise<void> {
    if (draining) {
      drainRequested = true;
      return;
    }
    draining = true;
    try {
      let madeProgress = true;
      while (madeProgress) {
        madeProgress = false;
        for (let index = 0; index < pendingAcquisitions.length; index += 1) {
          const pending = pendingAcquisitions[index]!;
          if (pending.settled) {
            pendingAcquisitions.splice(index, 1);
            index -= 1;
            continue;
          }
          let lease: ConcurrencyLease | null;
          try {
            lease = await acquireSlot(pending.projectId, pending.agentId, pending);
          } catch (err) {
            pendingAcquisitions.splice(index, 1);
            index -= 1;
            settlePending(pending);
            pending.reject(err);
            continue;
          }
          if (pending.settled) {
            if (lease !== null) releaseSlot(lease);
            continue;
          }
          if (lease === null) continue;
          pendingAcquisitions.splice(index, 1);
          index -= 1;
          madeProgress = true;
          settlePending(pending);
          pending.resolve(lease);
        }
      }
    } finally {
      draining = false;
      if (drainRequested) {
        drainRequested = false;
        void drainPendingAcquisitions().catch((err: unknown) => {
          log.error({ err }, "failed to run requested concurrency redrain");
        });
      }
    }
  }

  return {
    /** Check whether a new task can start without mutating counters. */
    async canStart(projectId, agentId): Promise<boolean> {
      if (shutdownDraining) return false;
      const limits = await loadLimits(projectId, agentId);
      return !(await hasEarlierWaiter(limits)) && check(limits, projectId, agentId);
    },

    /** Atomically claim a slot if limits allow, incrementing all three counters. */
    async acquire(projectId, agentId): Promise<ConcurrencyLease | null> {
      return acquireSlot(projectId, agentId);
    },

    async acquireWhenAvailable(projectId, agentId, signal, taskId, priority, pinnedLimits): Promise<ConcurrencyLease> {
      return new Promise<ConcurrencyLease>((resolve, reject) => {
        if (signal?.aborted === true) {
          reject(toRejectionError(signal.reason));
          return;
        }
        if (shutdownDraining) {
          reject(new ConcurrencyDrainError());
          return;
        }
        const pending: PendingAcquisition = {
          projectId,
          agentId,
          pinnedLimits,
          taskId,
          priority: priority ?? Number.POSITIVE_INFINITY,
          signal,
          onAbort: undefined,
          settled: false,
          resolve,
          reject,
        };
        if (signal !== undefined) {
          pending.onAbort = (): void => {
            if (pending.settled) return;
            settlePending(pending);
            reject(toRejectionError(signal.reason));
            void drainPendingAcquisitions().catch((err: unknown) => {
              log.error({ err, projectId, agentId }, "failed to drain concurrency waiters after abort");
            });
          };
          signal.addEventListener("abort", pending.onAbort, { once: true });
        }
        // Insert in ascending priority order so the drain loop and
        // `hasEarlierWaiter` (both array-order scans) serve older tasks first.
        let insertAt = pendingAcquisitions.length;
        for (let i = 0; i < pendingAcquisitions.length; i += 1) {
          if (pendingAcquisitions[i]!.priority > pending.priority) {
            insertAt = i;
            break;
          }
        }
        pendingAcquisitions.splice(insertAt, 0, pending);
        void drainPendingAcquisitions().catch((err: unknown) => {
          log.error({ err, projectId, agentId }, "failed to drain concurrency waiters");
        });
      });
    },

    isWaiting(taskId): boolean {
      return pendingAcquisitions.some((pending) => !pending.settled && pending.taskId === taskId);
    },

    /** Consume a lease once and decrement exactly the counters it acquired. */
    release(lease): void {
      releaseSlot(lease);
      void drainPendingAcquisitions().catch((err: unknown) => {
        log.error({ err }, "failed to drain concurrency waiters after release");
      });
    },

    /** Return a copy of the current counter state for diagnostics. */
    snapshot(): ConcurrencySnapshot {
      const proj: Record<string, number> = {};
      for (const [k, v] of perProject) if (v > 0) proj[k] = v;
      const ag: Record<string, number> = {};
      for (const [k, v] of perIntegration) if (v > 0) ag[k] = v;
      return { global: activeGlobal, perProject: proj, perAgent: ag };
    },

    beginDrain(): void {
      if (shutdownDraining) return;
      shutdownDraining = true;
      const queued = pendingAcquisitions.filter((pending) => !pending.settled);
      log.info({ activeGlobal, queued: queued.length }, "concurrency drain started; no new agent runs will start");
      for (const pending of queued) {
        settlePending(pending);
        pending.reject(new ConcurrencyDrainError());
      }
    },
  };
}
