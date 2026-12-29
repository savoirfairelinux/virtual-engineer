import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promisify } from "node:util";
import type { Integration, ReviewComment } from "../interfaces.js";
import { getLogger } from "../logger.js";
import { buildGerritSshArgs, PREAMBLE_RE, COMMENTS_SUMMARY_RE, isNonActionableChangeMessage, isCiFailureMessage, type GerritSshConfig } from "./gerritSshClient.js";
import { sshConnectionConfigSchema } from "../utils/sshConfig.js";
import { SSH_RESOLVED_KEY_PATH, SSH_AGENT_PUBKEY_PATH } from "../utils/sshKeyResolver.js";
import type {
  IntegrationEventStreamDependencies,
  IntegrationEventStreamManager,
  IntegrationEventStreamOrchestrator,
  IntegrationEventStreamReviewTrigger,
  IntegrationEventStreamStatus,
} from "./integrationStreamEvents.js";

const execFileAsync = promisify(execFile);
const SSH_QUERY_TIMEOUT_MS = 30_000;

export const GERRIT_SSH_PORT_DEFAULT = 29418;

type SshQueryFn = (args: string[], config: GerritStreamConfig) => Promise<string>;

const log = getLogger("gerrit-stream-events");
const DEFAULT_RECONNECT_DELAY_MS = 2_000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 5;
const DEFAULT_STOP_DRAIN_TIMEOUT_MS = 1_000;

type GerritEventType =
  | "change-merged"
  | "change-abandoned"
  | "patchset-created"
  | "reviewer-added"
  | "comment-added";

export type GerritStreamStatus = IntegrationEventStreamStatus;

export type GerritStreamOrchestrator = IntegrationEventStreamOrchestrator;

export type GerritStreamReviewTrigger = IntegrationEventStreamReviewTrigger;

interface GerritStreamConfig {
  sshHost: string;
  sshPort: number;
  sshUser: string;
  /** Resolved SSH private-key file path (temp file written by preprocessConfig). Omit to use the system SSH agent. */
  sshKeyPath?: string | undefined;
  /** Path to an agent identity `.pub` file for identity pinning. Only used in agent mode. */
  sshAgentPubKeyPath?: string | undefined;
  sshKnownHostsPath?: string | undefined;
}

interface GerritStreamHandle {
  integration: Integration;
  config: GerritStreamConfig;
  child: ChildProcessWithoutNullStreams;
  stdoutBuffer: string;
  stderrBuffer: string;
  stopRequested: boolean;
  /** True once the first byte of stdout data has been received (SSH handshake complete). */
  hasReceivedData: boolean;
  /** Tail of the event-processing promise chain — serialises events and catches errors. */
  processingChain: Promise<void>;
}

export interface GerritStreamEventsManagerOptions extends IntegrationEventStreamDependencies {
  reconnectDelayMs?: number;
  maxReconnectAttempts?: number;
  stopDrainTimeoutMs?: number;
  spawnProcess?: typeof spawn;
  /** Injectable SSH query function — used by tests to avoid real SSH calls. */
  sshQueryFn?: SshQueryFn;
}

const BACKFILL_MAX_CHANGES = 20;

export class GerritStreamEventsManager implements IntegrationEventStreamManager {
  private readonly handles = new Map<string, GerritStreamHandle>();
  private readonly statuses = new Map<string, GerritStreamStatus>();
  private readonly desiredIntegrations = new Map<string, Integration>();
  private readonly backfilledIntegrations = new Set<string>();
  private readonly pendingBackfillIntegrations = new Set<string>();
  private readonly backfillPromises = new Map<string, Promise<void>>();
  private readonly exhaustedIntegrations = new Map<string, GerritStreamConfig>();
  private readonly pendingReconnects = new Map<string, {
    timer: ReturnType<typeof setTimeout>;
    config: GerritStreamConfig;
  }>();
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly stopDrainTimeoutMs: number;
  private readonly spawnProcess: typeof spawn;
  private readonly sshQueryFn: SshQueryFn;

  constructor(private readonly options: GerritStreamEventsManagerOptions) {
    this.reconnectDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS;
    this.stopDrainTimeoutMs = options.stopDrainTimeoutMs ?? DEFAULT_STOP_DRAIN_TIMEOUT_MS;
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.sshQueryFn = options.sshQueryFn ?? defaultSshQuery;
  }

  /** Sync the set of running stream-events listeners to match the provided integration list. */
  reconcile(integrations: Integration[]): Promise<void> {
    this.desiredIntegrations.clear();
    for (const integration of integrations) {
      this.desiredIntegrations.set(integration.id, integration);
    }

    for (const integrationId of [...this.exhaustedIntegrations.keys()]) {
      if (!this.desiredIntegrations.has(integrationId)) {
        this.exhaustedIntegrations.delete(integrationId);
      }
    }

    for (const integrationId of [...this.pendingReconnects.keys()]) {
      if (!this.desiredIntegrations.has(integrationId)) {
        this.stopHandle(integrationId, { removeStatus: true });
        this.backfilledIntegrations.delete(integrationId);
        this.pendingBackfillIntegrations.delete(integrationId);
      }
    }

    for (const integrationId of [...this.handles.keys()]) {
      if (!this.desiredIntegrations.has(integrationId)) {
        this.stopHandle(integrationId, { removeStatus: true });
        this.backfilledIntegrations.delete(integrationId);
        this.pendingBackfillIntegrations.delete(integrationId);
      }
    }

    for (const integration of integrations) {
      const parsed = parseGerritStreamConfig(integration);
      if (!parsed.success) {
        this.stopHandle(integration.id);
        this.pendingBackfillIntegrations.delete(integration.id);
        this.statuses.set(integration.id, {
          integrationId: integration.id,
          integrationName: integration.name,
          integrationType: integration.provider,
          state: "error",
          reconnectCount: 0,
          lastEventType: null,
          lastEventAt: null,
          lastError: parsed.error,
        });
        log.warn({ integrationId: integration.id, error: parsed.error }, "cannot start Gerrit stream-events listener");
        continue;
      }

      const currentStatus = this.statuses.get(integration.id);
      if (currentStatus) {
        currentStatus.integrationName = integration.name;
        currentStatus.integrationType = integration.provider;
      }

      const exhaustedConfig = this.exhaustedIntegrations.get(integration.id);
      if (exhaustedConfig) {
        if (sameConfig(exhaustedConfig, parsed.config)) continue;
        this.exhaustedIntegrations.delete(integration.id);
        this.backfilledIntegrations.delete(integration.id);
      }

      const pendingReconnect = this.pendingReconnects.get(integration.id);
      if (pendingReconnect) {
        if (sameConfig(pendingReconnect.config, parsed.config)) continue;
        this.cancelReconnect(integration.id);
        this.backfilledIntegrations.delete(integration.id);
      }

      const existing = this.handles.get(integration.id);
      if (!existing) {
        this.safeStartHandle(integration, parsed.config, 0);
        continue;
      }

      if (!sameConfig(existing.config, parsed.config)) {
        this.backfilledIntegrations.delete(integration.id);
        this.stopHandle(integration.id);
        this.safeStartHandle(integration, parsed.config, 0);
        continue;
      }

      existing.integration = integration;
      existing.config = parsed.config;
      const status = this.statuses.get(integration.id);
      if (status) {
        status.integrationName = integration.name;
      }
    }
    return Promise.resolve();
  }

  /** Re-run assignment discovery for selected live integrations without restarting SSH. */
  async requestBackfill(integrationIds: readonly string[]): Promise<void> {
    const requests: Promise<void>[] = [];
    for (const integrationId of new Set(integrationIds)) {
      if (!this.desiredIntegrations.has(integrationId)) continue;
      const handle = this.handles.get(integrationId);
      if (!handle?.hasReceivedData) {
        this.pendingBackfillIntegrations.add(integrationId);
        continue;
      }
      requests.push(this.runBackfillCoalesced(handle));
    }
    await Promise.all(requests);
  }

  /** Return a snapshot of the current stream status for a single integration, or null if unknown. */
  getStatus(integrationId: string): GerritStreamStatus | null {
    const status = this.statuses.get(integrationId);
    return status ? { ...status } : null;
  }

  /** Return a sorted snapshot of all known stream statuses. */
  listStatuses(): GerritStreamStatus[] {
    return [...this.statuses.values()]
      .map((status) => ({ ...status }))
      .sort((left, right) => left.integrationName.localeCompare(right.integrationName));
  }

  /** Terminate all active stream-events SSH processes and clear state. */
  async stopAll(): Promise<void> {
    this.desiredIntegrations.clear();
    this.backfilledIntegrations.clear();
    this.pendingBackfillIntegrations.clear();
    this.exhaustedIntegrations.clear();
    const pendingWork = [
      ...[...this.handles.values()].map((handle) => handle.processingChain),
      ...this.backfillPromises.values(),
    ];
    this.backfillPromises.clear();
    for (const integrationId of [...this.pendingReconnects.keys()]) {
      this.cancelReconnect(integrationId);
    }
    for (const integrationId of [...this.handles.keys()]) {
      this.stopHandle(integrationId, { removeStatus: true });
    }
    if (pendingWork.length === 0) return;

    let timeout: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      Promise.allSettled(pendingWork).then(() => "settled" as const),
      new Promise<"timeout">((resolve) => {
        timeout = setTimeout(() => resolve("timeout"), this.stopDrainTimeoutMs);
      }),
    ]);
    if (timeout !== undefined) clearTimeout(timeout);
    if (result === "timeout") {
      log.warn(
        { pendingWorkCount: pendingWork.length, timeoutMs: this.stopDrainTimeoutMs },
        "Gerrit stream-events shutdown drain timed out"
      );
    }
  }

  /** Spawn a new SSH `gerrit stream-events` process for an integration and register its event handlers. */
  /** Start a listener without letting one integration's synchronous failure block the others. */
  private safeStartHandle(integration: Integration, config: GerritStreamConfig, reconnectCount: number): void {
    try {
      this.startHandle(integration, config, reconnectCount);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.handles.delete(integration.id);
      this.pendingBackfillIntegrations.delete(integration.id);
      this.statuses.set(integration.id, {
        integrationId: integration.id,
        integrationName: integration.name,
        integrationType: integration.provider,
        state: "error",
        reconnectCount,
        lastEventType: null,
        lastEventAt: null,
        lastError: message,
      });
      log.warn({ integrationId: integration.id, error: message }, "cannot start Gerrit stream-events listener");
    }
  }

  private startHandle(integration: Integration, config: GerritStreamConfig, reconnectCount: number): void {
    log.info(
      { integrationId: integration.id, integrationName: integration.name, sshHost: config.sshHost, sshPort: config.sshPort, sshUser: config.sshUser },
      "Gerrit stream-events: opening SSH connection"
    );
    const child = this.spawnProcess(
      "ssh",
      [
        ...buildGerritSshArgs(toGerritSshConfig(config), [
          "-o", "BatchMode=yes",
          "-o", "ConnectTimeout=30",
          "-o", "LogLevel=ERROR",
          "-o", "ServerAliveInterval=30",
          "-o", "ServerAliveCountMax=3",
        ]),
        "gerrit", "stream-events",
      ],
      { stdio: "pipe" }
    );

    const handle: GerritStreamHandle = {
      integration,
      config,
      child,
      stdoutBuffer: "",
      stderrBuffer: "",
      stopRequested: false,
      hasReceivedData: false,
      processingChain: Promise.resolve(),
    };
    this.handles.set(integration.id, handle);
    this.statuses.set(integration.id, {
      integrationId: integration.id,
      integrationName: integration.name,
      integrationType: integration.provider,
      state: "connecting",
      reconnectCount,
      lastEventType: null,
      lastEventAt: null,
      lastError: null,
    });

    child.on("spawn", () => {
      // The SSH process has started but the handshake is not yet complete.
      // State transitions to "connected" on the first stdout byte received.
      log.debug(
        { integrationId: integration.id, sshHost: config.sshHost, sshPort: config.sshPort },
        "Gerrit stream-events: SSH process started — awaiting handshake"
      );
    });

    child.stdout.on("data", (chunk: Buffer | string) => {
      this.consumeStdout(handle, String(chunk));
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      this.consumeStderr(handle, String(chunk));
    });
    child.on("error", (err) => {
      const status = this.statuses.get(integration.id);
      if (status) {
        status.state = "error";
        status.lastError = err instanceof Error ? err.message : String(err);
      }
      log.error({ integrationId: integration.id, err }, "Gerrit stream-events process error");
    });
    child.on("close", (code, signal) => {
      this.onClose(handle, code, signal);
    });
  }

  /** Handle SSH process exit — schedule a reconnect or mark the integration as errored. */
  private onClose(handle: GerritStreamHandle, code: number | null, signal: NodeJS.Signals | null): void {
    const integrationId = handle.integration.id;
    const current = this.handles.get(integrationId);
    if (current !== handle) {
      return;
    }

    this.handles.delete(integrationId);

    const status = this.statuses.get(integrationId);
    if (!status) {
      return;
    }

    if (handle.stopRequested || !this.desiredIntegrations.has(integrationId)) {
      status.state = "stopped";
      status.lastError = null;
      if (!this.desiredIntegrations.has(integrationId)) {
        this.statuses.delete(integrationId);
      }
      return;
    }

    status.reconnectCount += 1;
    status.lastError = code !== null
      ? `stream-events exited with code ${code}`
      : signal !== null
        ? `stream-events exited with signal ${signal}`
        : "stream-events disconnected";

    if (status.reconnectCount >= this.maxReconnectAttempts) {
      status.state = "error";
      this.exhaustedIntegrations.set(integrationId, handle.config);
      this.desiredIntegrations.delete(integrationId);
      log.error(
        { integrationId, reconnectCount: status.reconnectCount, maxReconnectAttempts: this.maxReconnectAttempts },
        "Gerrit stream-events exceeded max reconnect attempts — giving up (disable/enable integration to retry)"
      );
      return;
    }

    status.state = "reconnecting";

    log.warn(
      { integrationId, code, signal, reconnectCount: status.reconnectCount },
      "Gerrit stream-events disconnected; scheduling reconnect"
    );

    const timer = setTimeout(() => {
      const pendingReconnect = this.pendingReconnects.get(integrationId);
      if (pendingReconnect?.timer !== timer) return;
      this.pendingReconnects.delete(integrationId);
      const nextIntegration = this.desiredIntegrations.get(integrationId);
      if (!nextIntegration) {
        return;
      }
      const parsed = parseGerritStreamConfig(nextIntegration);
      if (!parsed.success) {
        const nextStatus = this.statuses.get(integrationId);
        if (nextStatus) {
          nextStatus.state = "error";
          nextStatus.lastError = parsed.error;
        }
        return;
      }
      this.safeStartHandle(nextIntegration, parsed.config, status.reconnectCount);
    }, this.reconnectDelayMs);
    this.pendingReconnects.set(integrationId, { timer, config: handle.config });
  }

  private cancelReconnect(integrationId: string): void {
    const pendingReconnect = this.pendingReconnects.get(integrationId);
    if (!pendingReconnect) return;
    clearTimeout(pendingReconnect.timer);
    this.pendingReconnects.delete(integrationId);
  }

  /** Kill the SSH process for an integration and optionally remove its status entry. */
  private stopHandle(integrationId: string, options?: { removeStatus?: boolean }): void {
    this.cancelReconnect(integrationId);
    const handle = this.handles.get(integrationId);
    if (handle) {
      handle.stopRequested = true;
      this.handles.delete(integrationId);
      handle.child.kill("SIGTERM");
    }

    if (options?.removeStatus) {
      this.statuses.delete(integrationId);
    } else {
      const status = this.statuses.get(integrationId);
      if (status) {
        status.state = "stopped";
        status.lastError = null;
      }
    }
  }

  /**
   * Backfill assigned open reviews on the integration's first successful
   * connect. `stream-events` is real-time only — changes where VE was added
   * as reviewer before the SSH stream connected would otherwise be missed.
   *
   * Capped at BACKFILL_MAX_CHANGES to avoid task-storms on first-config of
   * a long-lived Gerrit account. Idempotent: triggerReviewForChange is
   * gated by isReviewer() + startReviewTask() dedup downstream.
   */
  private async runBackfill(handle: GerritStreamHandle): Promise<void> {
    const reviewTrigger = this.options.getReviewTrigger();
    if (!reviewTrigger) {
      return;
    }
    let changeIds: string[];
    try {
      const out = await this.sshQueryFn(
        ["query", "--format", "JSON", `status:open reviewer:${handle.config.sshUser}`],
        handle.config
      );
      const rows = out
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l) as unknown)
        .filter((o) => (o as Record<string, unknown>)["type"] !== "stats");
      changeIds = rows
        .map((row) => {
          const record = row as Record<string, unknown>;
          const id = record["id"];
          return parseChangeNumber(record["number"]) ?? (typeof id === "string" && id.length > 0 ? id : null);
        })
        .filter((id): id is string => id !== null);
    } catch (err) {
      log.warn(
        { integrationId: handle.integration.id, err },
        "Gerrit stream-events: backfill query failed — skipping initial review backfill"
      );
      return;
    }

    if (this.handles.get(handle.integration.id) !== handle || !this.desiredIntegrations.has(handle.integration.id)) {
      return;
    }

    if (changeIds.length === 0) {
      log.info(
        { integrationId: handle.integration.id, sshUser: handle.config.sshUser },
        "Gerrit stream-events: backfill found no assigned open reviews"
      );
      return;
    }

    const capped = changeIds.slice(0, BACKFILL_MAX_CHANGES);
    if (changeIds.length > BACKFILL_MAX_CHANGES) {
      log.warn(
        { integrationId: handle.integration.id, totalFound: changeIds.length, cap: BACKFILL_MAX_CHANGES },
        "Gerrit stream-events: backfill capped — extra open reviews will be picked up on next reviewer-added event"
      );
    } else {
      log.info(
        { integrationId: handle.integration.id, count: capped.length },
        "Gerrit stream-events: backfilling assigned open reviews"
      );
    }

    for (const changeId of capped) {
      if (this.handles.get(handle.integration.id) !== handle || !this.desiredIntegrations.has(handle.integration.id)) {
        return;
      }
      try {
        await reviewTrigger.triggerReviewForChange(handle.integration.id, changeId, {
          triggerCause: "backfill",
        });
      } catch (err) {
        log.warn(
          { integrationId: handle.integration.id, changeId, err },
          "Gerrit stream-events: backfill trigger failed for change — continuing with next"
        );
      }
    }
  }

  /** Share one in-flight backfill per integration across concurrent requests. */
  private runBackfillCoalesced(handle: GerritStreamHandle): Promise<void> {
    const integrationId = handle.integration.id;
    const existing = this.backfillPromises.get(integrationId);
    if (existing) return existing;

    const promise = this.runBackfill(handle).finally(() => {
      this.backfillPromises.delete(integrationId);
    });
    this.backfillPromises.set(integrationId, promise);
    return promise;
  }

  /** Append incoming stdout chunk to the line buffer and dispatch complete lines. */
  private consumeStdout(handle: GerritStreamHandle, chunk: string): void {
    if (this.handles.get(handle.integration.id) !== handle || !this.desiredIntegrations.has(handle.integration.id)) {
      return;
    }
    if (!handle.hasReceivedData) {
      handle.hasReceivedData = true;
      const status = this.statuses.get(handle.integration.id);
      if (status) {
        status.state = "connected";
        status.lastError = null;
      }
      log.info(
        { integrationId: handle.integration.id, integrationName: handle.integration.name, sshHost: handle.config.sshHost, sshPort: handle.config.sshPort },
        "Gerrit stream-events connected — listening for events"
      );
      const initialBackfill = !this.backfilledIntegrations.has(handle.integration.id);
      const requestedBackfill = this.pendingBackfillIntegrations.delete(handle.integration.id);
      if (initialBackfill) {
        this.backfilledIntegrations.add(handle.integration.id);
      }
      if (initialBackfill || requestedBackfill) {
        void this.runBackfillCoalesced(handle);
      }
    }
    handle.stdoutBuffer += chunk;
    const lines = handle.stdoutBuffer.split("\n");
    handle.stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      handle.processingChain = handle.processingChain
        .then(() => this.processStreamLine(handle, trimmed))
        .catch((err: unknown) => {
          log.error({ integrationId: handle.integration.id, err }, "error processing Gerrit stream event");
        });
    }
  }

  /** Append incoming stderr chunk to the line buffer and log each complete line. */
  private consumeStderr(handle: GerritStreamHandle, chunk: string): void {
    handle.stderrBuffer += chunk;
    const lines = handle.stderrBuffer.split("\n");
    handle.stderrBuffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const status = this.statuses.get(handle.integration.id);
      if (status) {
        status.lastError = trimmed;
      }
      log.warn({ integrationId: handle.integration.id, line: trimmed }, "Gerrit stream-events stderr");
    }
  }

  /** Route a lifecycle event once per change identifier; one failing route must not skip the others. */
  private async routeLifecycleEvent(
    handle: GerritStreamHandle,
    eventType: GerritEventType,
    changeIds: readonly string[],
    route: (changeId: string) => Promise<void>,
  ): Promise<void> {
    for (const changeId of changeIds) {
      try {
        await route(changeId);
      } catch (err) {
        log.error(
          { integrationId: handle.integration.id, eventType, changeId, err },
          "Gerrit stream-events: lifecycle routing failed for one change identifier"
        );
      }
    }
  }

  /** Parse and dispatch a single JSON line received from `gerrit stream-events`. */
  private async processStreamLine(handle: GerritStreamHandle, line: string): Promise<void> {
    if (this.handles.get(handle.integration.id) !== handle || !this.desiredIntegrations.has(handle.integration.id)) {
      return;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(line) as unknown;
    } catch {
      log.warn({ integrationId: handle.integration.id, line }, "ignoring non-JSON Gerrit stream-events line");
      return;
    }

    log.info(
      { integrationId: handle.integration.id, integrationName: handle.integration.name, payload },
      "Gerrit stream-events: raw event received"
    );

    const eventType = extractEventType(payload);
    if (!eventType) {
      return;
    }

    const changeId = extractChangeId(payload);
    if (!changeId) {
      return;
    }
    // Cherry-picks keep the Change-Id across branches; review tasks use the unique change number.
    const reviewChangeId = extractChangeNumber(payload) ?? changeId;
    const lifecycleChangeIds = reviewChangeId === changeId ? [changeId] : [changeId, reviewChangeId];

    const status = this.statuses.get(handle.integration.id);
    if (status) {
      status.lastEventType = eventType;
      status.lastEventAt = new Date().toISOString();
      status.lastError = null;
    }

    switch (eventType) {
      case "change-merged": {
        const project = extractChangeProject(payload);
        await this.routeLifecycleEvent(handle, eventType, lifecycleChangeIds, (lifecycleChangeId) =>
          project !== null
            ? this.options.orchestrator.markChangeMerged(handle.integration.id, lifecycleChangeId, project)
            : this.options.orchestrator.markChangeMerged(handle.integration.id, lifecycleChangeId)
        );
        return;
      }
      case "change-abandoned":
        await this.routeLifecycleEvent(handle, eventType, lifecycleChangeIds, (lifecycleChangeId) =>
          this.options.orchestrator.markChangeAbandoned(handle.integration.id, lifecycleChangeId)
        );
        return;
      case "reviewer-added": {
        await this.options.orchestrator.triggerFeedbackForChange(handle.integration.id, changeId);
        const reviewTriggerOnAdded = this.options.getReviewTrigger();
        if (reviewTriggerOnAdded) {
          const addedUsername = extractReviewerUsername(payload);
          if (addedUsername === handle.config.sshUser) {
            // VE adding itself (automatic assignment) already started the review
            // from the revision trigger: a non-forced trigger lets the
            // duplicate-review guards skip it while still covering a missed start.
            // Otherwise a human (re)added VE: force a fresh review even if VE
            // already reviewed the current patchset.
            const selfAssigned = extractAdderUsername(payload) === handle.config.sshUser;
            await reviewTriggerOnAdded.triggerReviewForChange(handle.integration.id, reviewChangeId, {
              ...(selfAssigned ? {} : { force: true }),
              triggerCause: "reviewer-assigned",
            });
          } else {
            log.debug(
              { integrationId: handle.integration.id, changeId, addedUsername, veUser: handle.config.sshUser },
              "Gerrit stream-events: reviewer-added skipped — added reviewer is not VE"
            );
          }
        }
        return;
      }
      case "patchset-created": {
        await this.options.orchestrator.triggerFeedbackForChange(handle.integration.id, changeId);
        const reviewTriggerOnPatchset = this.options.getReviewTrigger();
        if (reviewTriggerOnPatchset) {
          const kind = extractPatchsetKind(payload);
          if (kind === "TRIVIAL_REBASE" || kind === "NO_CHANGE" || kind === "NO_CODE_CHANGE") {
            log.debug(
              { integrationId: handle.integration.id, changeId, kind },
              "Gerrit stream-events: patchset-created skipped — trivial patchset kind"
            );
          } else {
            await reviewTriggerOnPatchset.triggerReviewForChange(handle.integration.id, reviewChangeId, {
              triggerCause: "revision",
            });
          }
        }
        return;
      }
      case "comment-added": {
        // Extract the review comment from the stream event payload — this is the
        // authoritative source. Gerrit's `gerrit query --comments` only returns
        // inline file comments, not top-level change messages from Reply, so
        // querying SSH here would return nothing for general review feedback.
        const streamComment = extractStreamComment(payload, handle.config.sshUser);
        if (streamComment) {
          await this.options.orchestrator.triggerFeedbackForChange(
            handle.integration.id, changeId, [streamComment], extractChangeProject(payload) ?? undefined,
          );
        } else {
          await this.options.orchestrator.triggerFeedbackForChange(handle.integration.id, changeId);
        }
        return;
      }
    }
  }
}

/** Parse and validate Gerrit SSH stream config from an integration's configJson. */
function parseGerritStreamConfig(integration: Integration):
  | { success: true; config: GerritStreamConfig }
  | { success: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(integration.configJson);
  } catch {
    return { success: false, error: "Invalid Gerrit integration JSON config" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { success: false, error: "Invalid Gerrit integration config shape" };
  }

  const cfg = raw as Record<string, unknown>;
  const sshHost = typeof cfg["sshHost"] === "string" ? cfg["sshHost"] : "";
  const sshUser = typeof cfg["sshUser"] === "string" ? cfg["sshUser"] : "";
  // Key path is resolved exclusively from SSH_RESOLVED_KEY_PATH, injected by
  // preprocessConfig (generated-key mode). Raw user-provided key paths are no
  // longer supported. Omit for SSH agent mode.
  const sshKeyPath = typeof cfg[SSH_RESOLVED_KEY_PATH] === "string" && cfg[SSH_RESOLVED_KEY_PATH].trim() !== ""
    ? cfg[SSH_RESOLVED_KEY_PATH].trim()
    : undefined;
  const sshAgentPubKeyPath = typeof cfg[SSH_AGENT_PUBKEY_PATH] === "string" && cfg[SSH_AGENT_PUBKEY_PATH].trim() !== ""
    ? cfg[SSH_AGENT_PUBKEY_PATH].trim()
    : undefined;
  const sshPortValue = cfg["sshPort"];
  const sshPort = typeof sshPortValue === "number"
    ? sshPortValue
    : typeof sshPortValue === "string" && sshPortValue.trim() !== ""
      ? Number(sshPortValue)
      : GERRIT_SSH_PORT_DEFAULT;

  if (!sshHost || !sshUser || !Number.isFinite(sshPort) || sshPort <= 0) {
    return { success: false, error: "Gerrit stream-events requires sshHost, sshUser, and sshPort" };
  }
  const connection = sshConnectionConfigSchema.pick({
    sshHost: true, sshUser: true, sshPort: true,
  }).safeParse({ sshHost, sshUser, sshPort });
  if (!connection.success) {
    return { success: false, error: connection.error.issues.map((issue) => issue.message).join("; ") };
  }
  const sshKnownHostsPath = typeof cfg["sshKnownHostsPath"] === "string" && cfg["sshKnownHostsPath"].trim() !== ""
    ? cfg["sshKnownHostsPath"].trim()
    : undefined;

  return {
    success: true,
    config: {
      sshHost,
      sshUser,
      sshPort,
      ...(sshKeyPath !== undefined ? { sshKeyPath } : {}),
      ...(sshAgentPubKeyPath !== undefined ? { sshAgentPubKeyPath } : {}),
      ...(sshKnownHostsPath !== undefined ? { sshKnownHostsPath } : {}),
    },
  };
}

/** Execute a `gerrit …` SSH command and return stdout; used for one-off queries. */
async function defaultSshQuery(args: string[], config: GerritStreamConfig): Promise<string> {
  const { stdout } = await execFileAsync(
    "ssh",
    [
      ...buildGerritSshArgs(toGerritSshConfig(config), ["-o", "LogLevel=ERROR"]),
      "gerrit", ...args,
    ],
    { timeout: SSH_QUERY_TIMEOUT_MS }
  );
  return stdout;
}

function toGerritSshConfig(config: GerritStreamConfig): GerritSshConfig {
  return {
    host: config.sshHost,
    user: config.sshUser,
    port: config.sshPort,
    keyPath: config.sshKeyPath,
    agentPubKeyPath: config.sshAgentPubKeyPath,
    knownHostsPath: config.sshKnownHostsPath,
  };
}

/** Return true when two GerritStreamConfig objects represent the same SSH endpoint. */
function sameConfig(left: GerritStreamConfig, right: GerritStreamConfig): boolean {
  return left.sshHost === right.sshHost
    && left.sshPort === right.sshPort
    && left.sshUser === right.sshUser
    && (left.sshKeyPath ?? "") === (right.sshKeyPath ?? "")
    && (left.sshAgentPubKeyPath ?? "") === (right.sshAgentPubKeyPath ?? "")
    && (left.sshKnownHostsPath ?? "") === (right.sshKnownHostsPath ?? "");
}

/** Extract and narrow the event type string from a raw stream-events payload. */
function extractEventType(payload: unknown): GerritEventType | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const value = (payload as Record<string, unknown>)["type"];
  switch (value) {
    case "change-merged":
    case "change-abandoned":
    case "patchset-created":
    case "reviewer-added":
    case "comment-added":
      return value;
    default:
      return null;
  }
}

/** Extract an account's username from a `reviewer-added` event payload field. */
function extractAccountUsername(payload: unknown, field: "reviewer" | "adder"): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const account = (payload as Record<string, unknown>)[field];
  if (typeof account !== "object" || account === null) return null;
  const username = (account as Record<string, unknown>)["username"];
  return typeof username === "string" && username.length > 0 ? username : null;
}

/** Extract the reviewer's username from a `reviewer-added` event payload. */
function extractReviewerUsername(payload: unknown): string | null {
  return extractAccountUsername(payload, "reviewer");
}

/** Extract the username of the account that added the reviewer. */
function extractAdderUsername(payload: unknown): string | null {
  return extractAccountUsername(payload, "adder");
}

/** Extract the patchset kind (e.g. TRIVIAL_REBASE) from a `patchset-created` event payload. */
function extractPatchsetKind(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const patchSet = (payload as Record<string, unknown>)["patchSet"];
  if (typeof patchSet !== "object" || patchSet === null) return null;
  const kind = (patchSet as Record<string, unknown>)["kind"];
  return typeof kind === "string" && kind.length > 0 ? kind : null;
}

/**
 * Extract a review comment from a `comment-added` stream event payload.
 * Returns null when the comment is from the VE bot, empty after preamble stripping, or absent.
 */
function extractStreamComment(payload: unknown, sshUser: string): ReviewComment | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;

  const raw = p["comment"];
  if (typeof raw !== "string" || !raw.trim()) return null;

  const author = p["author"];
  const authorUsername = (typeof author === "object" && author !== null)
    ? (author as Record<string, unknown>)["username"]
    : undefined;
  if (sshUser && authorUsername === sshUser) return null;

  // Drop CI build notifications (Jenkins) and vote-only messages: they arrive as
  // comment-added stream events on every patchset but carry no actionable feedback,
  // so treating them as review comments loops the agent forever.
  if (isNonActionableChangeMessage(raw)) return null;

  const body = raw.replace(PREAMBLE_RE, "").replace(COMMENTS_SUMMARY_RE, "").trim();
  if (!body) return null;

  const ts = typeof p["eventCreatedOn"] === "number" ? (p["eventCreatedOn"]) : Math.floor(Date.now() / 1000);
  const authorRecord = (typeof author === "object" && author !== null) ? (author as Record<string, unknown>) : null;
  const authorIdentifier = authorRecord?.["email"] ?? authorRecord?.["username"];
  const authorEmail = typeof authorIdentifier === "string" ? authorIdentifier : "unknown";

  return {
    id: `${isCiFailureMessage(raw) ? "ci-failure" : "gerrit-msg"}-${ts}`,
    author: authorEmail,
    message: body,
    reviewSystem: "gerrit",
    filePath: undefined,
    line: undefined,
    unresolved: true,
    patchset: 0,
    updatedAt: new Date(ts * 1000),
  };
}

/** Extract the Gerrit Change-Id or change number from a raw stream-events payload. */
function extractChangeId(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const root = payload as Record<string, unknown>;
  const change = root["change"];
  if (typeof change === "object" && change !== null) {
    const changeRecord = change as Record<string, unknown>;
    const id = changeRecord["id"];
    if (typeof id === "string" && id.length > 0) {
      return id;
    }
    const number = changeRecord["number"];
    if (typeof number === "number" || typeof number === "string") {
      return String(number);
    }
  }
  const changeKey = root["changeKey"];
  if (typeof changeKey === "object" && changeKey !== null) {
    const changeKeyId = (changeKey as Record<string, unknown>)["id"];
    if (typeof changeKeyId === "string" && changeKeyId.length > 0) {
      return changeKeyId;
    }
  }
  return null;
}

/** Extract Gerrit's change number, the only change identifier unique across branches. */
function extractChangeNumber(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const change = (payload as Record<string, unknown>)["change"];
  if (typeof change !== "object" || change === null) return null;
  return parseChangeNumber((change as Record<string, unknown>)["number"]);
}

function parseChangeNumber(value: unknown): string | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  return typeof value === "string" && /^[1-9]\d*$/.test(value) ? value : null;
}

function extractChangeProject(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const change = (payload as Record<string, unknown>)["change"];
  if (typeof change !== "object" || change === null) return null;
  const project = (change as Record<string, unknown>)["project"];
  return typeof project === "string" && project.length > 0 ? project : null;
}
