/**
 * OpenShellWorkspaceRunner — the `openshell` runtime backend implementing the
 * shared {@link WorkspaceRunner} contract.
 *
 * Composition (per the locked design):
 * - Git plumbing (clone / checkout / cherry-pick / diff) runs natively on the
 *   orchestrator via {@link HostGitExecutor}. Push stays host-side (src/vcs),
 *   so push credentials never enter the agent sandbox.
 * - Agent execution runs in an OpenShell sandbox via {@link OpenShellClient}
 *   using an upload → exec → download lifecycle, with a deny-by-default policy
 *   applied before the agent starts.
 *
 * This is the sole workspace runtime: the gateway's Kubernetes driver schedules
 * each sandbox as an ephemeral Pod on the cluster (k3s).
 */

import { cp, mkdir, writeFile, unlink } from "fs/promises";
import { tmpdir } from "os";
import { join, basename, relative, sep } from "path";
import { createHash, randomUUID } from "node:crypto";
import {
  REVIEW_ATTACHMENT_DIR,
  type AgentAdapter,
  type AgentResult,
  type CloneResult,
  type PatchsetCheckoutOptions,
  type ProjectPushTargetRecord,
  type ReviewAttachment,
  type ReviewWorkspaceInput,
  type TaskContext,
  type TaskId,
  type WorkspaceHandle,
  type WorkspaceRunner,
  type WorkspaceFetchOptions,
} from "../interfaces.js";
import { getLogger } from "../logger.js";
import { credentialFreeUrl, type HostGitExecutor } from "./hostGitExecutor.js";
import { isSshRemoteUrl } from "../utils/gitRemoteUrl.js";
import type { OpenShellClient } from "../openshell/openShellClient.js";
import { redactOpenShellText } from "../openshell/openShellClient.js";
import { AgentWorkerProtocolError, decodeReviewWorkerOutput } from "./agentWorkerProtocol.js";
import { parseDenialEvent, type DenialSink } from "../openshell/denialEvents.js";
import { sandboxOwnershipLabels, sandboxTaskHash } from "../openshell/sandboxOwnership.js";
import { buildDefaultPolicyYaml } from "../openshell/openShellPolicyBuilder.js";
import type { ManagedOpenShellProviderRecord } from "../state/stores/openShellProviderStore.js";
import { installSkillSources } from "./skillSourceInstaller.js";
import type { AgentProvider } from "./skillSources.js";

const log = getLogger("openshell-workspace-runner");

/** Maps an adapter's `name` to the skill-installer's provider id; `undefined` skips
 * installation when the provider has no upstream skill-directory convention. */
function providerFromAdapterName(name: string): AgentProvider | undefined {
  if (name === "copilot" || name === "claude" || name === "goose" || name === "codex" || name === "opencode") return name;
  return undefined;
}

/** Where the workspace is mounted inside the sandbox and where the prompt lands. */
// OpenShell's default sandbox policy makes `/sandbox` the writable working
// directory (read_write). `/workspace` is read-only under that policy, so the
// repo upload/exec/download all target `/sandbox`.
const SANDBOX_WORKSPACE = "/sandbox";
const SANDBOX_PROMPT_FILE = "/tmp/user-prompt.txt";
const SANDBOX_MCP_SERVERS_FILE = "/tmp/ve-mcp-servers.json";
const MAX_DENIAL_FINGERPRINTS_PER_SANDBOX = 1_000;
const AGENT_CREDENTIAL_PROVIDER_TYPES: Readonly<Record<string, string>> = {
  GITHUB_TOKEN: "copilot",
  ANTHROPIC_API_KEY: "claude-code",
  CLAUDE_CODE_OAUTH_TOKEN: "generic",
  // Codex (OpenAI) auth.
  CODEX_API_KEY: "generic",
  CODEX_ACCESS_TOKEN: "generic",
  // Gemini CLI auth (GOOGLE_API_KEY below is shared with Goose's `gemini` backend).
  GEMINI_API_KEY: "generic",
  // Cursor auth.
  CURSOR_API_KEY: "generic",
  // Aider / Goose LLM backends.
  OPENAI_API_KEY: "generic",
  OPENROUTER_API_KEY: "generic",
  DEEPSEEK_API_KEY: "generic",
  GROQ_API_KEY: "generic",
  GOOGLE_API_KEY: "generic",
  GOOGLE_GENERATIVE_AI_API_KEY: "generic",
  AZURE_OPENAI_API_KEY: "generic",
  PERPLEXITY_API_KEY: "generic",
  MISTRAL_API_KEY: "generic",
  XAI_API_KEY: "generic",
  CEREBRAS_API_KEY: "generic",
  // AWS Bedrock static, temporary-session, and bearer credentials.
  AWS_ACCESS_KEY_ID: "generic",
  AWS_SECRET_ACCESS_KEY: "generic",
  AWS_SESSION_TOKEN: "generic",
  AWS_BEARER_TOKEN_BEDROCK: "generic",
};

/**
 * Any variable whose name looks like a credential must be attached through an
 * OpenShell provider, never through `sandbox create --env` (which puts the value
 * in the child process argv). Unmapped matches fail closed.
 */
const SECRET_ENV_NAME = /(^|_)(TOKEN|SECRET|API_KEY|APIKEY|PASSWORD|CREDENTIAL)(_|$)/;

interface ManagedProviderSpec {
  name: string;
  type: string;
  credentials: Record<string, string>;
}

/** MCP header values (see `mcpHeaderEnvName`) get their own generic provider, apart from the agent's. */
const MCP_HEADER_ENV_NAME = /^VE_MCP_\d+_HEADER_\d+_TOKEN$/;

function splitManagedProviderEnv(
  sandboxName: string,
  source: Readonly<Record<string, string>>,
): { env: Record<string, string>; providers: ManagedProviderSpec[] } {
  const env: Record<string, string> = {};
  let provider: ManagedProviderSpec | undefined;
  let mcpProvider: ManagedProviderSpec | undefined;
  for (const [key, value] of Object.entries(source)) {
    if (MCP_HEADER_ENV_NAME.test(key)) {
      mcpProvider ??= { name: `${sandboxName}-mcp`, type: "generic", credentials: {} };
      mcpProvider.credentials[key] = value;
      continue;
    }
    const type = AGENT_CREDENTIAL_PROVIDER_TYPES[key];
    if (type === undefined) {
      if (SECRET_ENV_NAME.test(key)) {
        throw new Error(
          `Agent sandbox spec carries an unmapped credential "${key}"; ` +
          "add it to AGENT_CREDENTIAL_PROVIDER_TYPES so it is attached as an OpenShell provider"
        );
      }
      env[key] = value;
      continue;
    }
    if (provider !== undefined) {
      if (provider.type !== type) {
        throw new Error("Agent sandbox spec contains credentials for multiple managed provider types");
      }
      provider.credentials[key] = value;
      continue;
    }
    provider = {
      name: `${sandboxName}-agent`,
      type,
      credentials: { [key]: value },
    };
  }
  return { env, providers: [provider, mcpProvider].filter((item): item is ManagedProviderSpec => item !== undefined) };
}

/** Adapter shape that resolves prompts (SYSTEM/USER) at container-spec build time. */
type PromptAwareAgentAdapter = AgentAdapter & {
  buildContainerSpecWithPrompts(
    context: TaskContext,
    authEnv?: Record<string, string>
  ): Promise<AgentSpec>;
};

/** Adapter shape that builds a review container spec. */
type ReviewAgentAdapter = AgentAdapter & {
  buildReviewContainerSpec(input: ReviewWorkspaceInput, authEnv?: Record<string, string>): AgentSpec;
};

interface AgentSpec {
  env: Record<string, string>;
  image: string;
  command: string[];
  userPromptContent?: string | undefined;
  egress?: { hosts: string[]; binaries: string[] } | undefined;
}

function isPromptAware(adapter: AgentAdapter): adapter is PromptAwareAgentAdapter {
  return typeof (adapter as Partial<PromptAwareAgentAdapter>).buildContainerSpecWithPrompts === "function";
}

function hasReviewSpec(adapter: AgentAdapter): adapter is ReviewAgentAdapter {
  return typeof (adapter as Partial<ReviewAgentAdapter>).buildReviewContainerSpec === "function";
}

const REVIEW_ATTACHMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Write review prompt attachments into the host repository before it is uploaded. */
async function writeReviewAttachments(repoDir: string, attachments: ReviewAttachment[] | undefined): Promise<void> {
  if (attachments === undefined || attachments.length === 0) return;
  const attachmentDir = join(repoDir, REVIEW_ATTACHMENT_DIR);
  await mkdir(attachmentDir, { recursive: true });
  for (const attachment of attachments) {
    if (!REVIEW_ATTACHMENT_NAME.test(attachment.fileName)) {
      throw new Error(`Invalid review attachment file name: ${JSON.stringify(attachment.fileName)}`);
    }
    await writeFile(join(attachmentDir, attachment.fileName), attachment.content, "utf8");
  }
}

/** Resolves the policy YAML to apply for a given task + execution mode. */
export type PolicyResolver = (input: {
  taskId: string;
  mode: "coding" | "review";
}) => string | undefined | Promise<string | undefined>;

export interface OpenShellRunnerDeps {
  git: HostGitExecutor;
  client: OpenShellClient;
  /** Agent adapter used to build the sandbox spec (env/image/command) and review specs. */
  agentAdapter?: AgentAdapter | undefined;
  /** Optional per-task policy resolver; when it returns YAML, it is applied pre-exec. */
  resolvePolicy?: PolicyResolver | undefined;
  /** Exec timeout in seconds (0 = no timeout). */
  execTimeoutSec?: number | undefined;
  /** Best-effort sink for policy denials observed in sandbox logs. */
  recordDenial?: DenialSink | undefined;
  /** Restart-safe ownership ledger for temporary credential providers. */
  managedProviderStore: {
    recordManagedOpenShellProvider(record: ManagedOpenShellProviderRecord): Promise<void>;
    deleteManagedOpenShellProvider(providerName: string): Promise<void>;
  };
}

/** Build the Gerrit-style change ref (`refs/changes/NN/NNNN/P`). */
function changeRef(revisionNumber: number, patchset: number): string {
  const shard = String(revisionNumber % 100).padStart(2, "0");
  return `refs/changes/${shard}/${revisionNumber}/${patchset}`;
}

export class OpenShellWorkspaceRunner implements WorkspaceRunner {
  private readonly dirs = new Map<string, string>();
  private readonly sandboxNames = new Map<string, string>();
  private readonly providerNames = new Map<string, string[]>();
  private readonly removedSandboxes = new Set<string>();
  private readonly trustedRemotes = new Map<string, Map<string, string>>();
  private readonly postCloneScripts = new Map<string, string>();
  private readonly denialFingerprints = new Map<string, Set<string>>();

  constructor(private readonly deps: OpenShellRunnerDeps) {}

  private handleFor(taskId: TaskId, dir: string, sandboxName: string): WorkspaceHandle {
    return {
      taskId,
      containerId: `openshell:${sandboxName}`,
      hostWorkspacePath: dir,
    };
  }

  async createWorkspace(taskId: TaskId, signal?: AbortSignal): Promise<WorkspaceHandle> {
    const ws = await this.deps.git.createWorkspace(String(taskId), signal);
    const sandboxName = `ve-${String(taskId)}-${randomUUID().slice(0, 8)}`;
    const handle = this.handleFor(taskId, ws.dir, sandboxName);
    this.dirs.set(handle.containerId, ws.dir);
    this.sandboxNames.set(handle.containerId, sandboxName);
    return handle;
  }

  async forkReviewWorkspace(seed: WorkspaceHandle, signal?: AbortSignal): Promise<WorkspaceHandle> {
    const seedDir = this.dirs.get(seed.containerId) ?? seed.hostWorkspacePath;
    const fork = await this.createWorkspace(seed.taskId, signal);
    try {
      const attachmentDir = REVIEW_ATTACHMENT_DIR.split("/").join(sep);
      await cp(seedDir, fork.hostWorkspacePath, {
        recursive: true,
        force: true,
        verbatimSymlinks: true,
        filter: (source) => {
          signal?.throwIfAborted();
          const path = relative(seedDir, source);
          return path !== attachmentDir && !path.endsWith(`${sep}${attachmentDir}`);
        },
      });
      signal?.throwIfAborted();
      const remotes = this.trustedRemotes.get(seed.containerId);
      if (remotes !== undefined) this.trustedRemotes.set(fork.containerId, new Map(remotes));
      const postCloneScript = this.postCloneScripts.get(seed.containerId);
      if (postCloneScript !== undefined) this.postCloneScripts.set(fork.containerId, postCloneScript);
      return fork;
    } catch (err) {
      await this.destroyWorkspace(fork).catch((destroyErr: unknown) =>
        log.warn({ err: destroyErr, taskId: String(seed.taskId) }, "failed to destroy partial review workspace fork")
      );
      throw err;
    }
  }

  private attemptKey(taskId: string, runtimeHandleId?: string): string {
    return runtimeHandleId ?? `openshell:${taskId}`;
  }

  private sandboxName(taskId: string, runtimeHandleId?: string): string {
    return this.sandboxNames.get(this.attemptKey(taskId, runtimeHandleId)) ?? `ve-${taskId}`;
  }

  async cloneRepo(handle: WorkspaceHandle, repoUrl: string, branch: string): Promise<CloneResult> {
    try {
      await this.deps.git.cloneRepo(handle.hostWorkspacePath, repoUrl, branch);
      this.rememberTrustedRemote(handle.containerId, ".", repoUrl);
      return { success: true, localPath: handle.hostWorkspacePath };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { success: false, localPath: handle.hostWorkspacePath, error };
    }
  }

  async prepareProjectWorkspace(
    handle: WorkspaceHandle,
    pushTargets: ProjectPushTargetRecord[],
    postCloneScript?: string,
    sshKnownHostsPath?: string,
    signal?: AbortSignal,
    options?: { historyDepth?: number | undefined },
  ): Promise<CloneResult> {
    const ordered = [...pushTargets].sort((a, b) => a.commitOrder - b.commitOrder);
    const root = ordered.find((t) => t.localPath === ".") ?? ordered[0];
    if (!root) {
      return { success: false, localPath: handle.hostWorkspacePath, error: "no push targets" };
    }
    try {
      await this.deps.git.cloneRepo(
        handle.hostWorkspacePath,
        root.cloneUrl,
        root.targetBranch,
        root.localPath,
        root.sshKeyPath,
        isSshRemoteUrl(root.cloneUrl) ? root.sshKnownHostsPath ?? sshKnownHostsPath : undefined,
        signal,
        options?.historyDepth,
      );
      this.rememberTrustedRemote(handle.containerId, root.localPath, root.cloneUrl);
      for (const target of ordered) {
        if (target === root) continue;
        try {
          await this.deps.git.cloneRepo(
            handle.hostWorkspacePath,
            target.cloneUrl,
            target.targetBranch,
            target.localPath,
            target.sshKeyPath,
            target.sshKnownHostsPath ?? undefined,
            signal,
          );
          this.rememberTrustedRemote(handle.containerId, target.localPath, target.cloneUrl);
        } catch (err) {
          if (signal?.aborted === true) throw signal.reason ?? err;
          // Per-target failures are non-fatal (mirrors the Docker runner).
          log.warn({ repoKey: target.repoKey, err }, "secondary push-target clone failed");
        }
      }
      if (postCloneScript?.trim()) this.postCloneScripts.set(handle.containerId, postCloneScript);
      return { success: true, localPath: handle.hostWorkspacePath };
    } catch (err) {
      if (signal?.aborted === true) throw signal.reason ?? err;
      const error = err instanceof Error ? err.message : String(err);
      return { success: false, localPath: handle.hostWorkspacePath, error };
    }
  }

  /**
   * Repository sub-paths VE cloned itself and whose `.git` was rebuilt from
   * host-trusted data. Any other directory in the downloaded workspace is
   * agent-authored and must never be used as a host-side git working directory.
   */
  listTrustedRepoPaths(handle: WorkspaceHandle): string[] {
    return [...(this.trustedRemotes.get(handle.containerId)?.keys() ?? [])];
  }

  private rememberTrustedRemote(taskId: string, localPath: string, cloneUrl: string): void {
    const remotes = this.trustedRemotes.get(taskId) ?? new Map<string, string>();
    remotes.set(localPath, credentialFreeUrl(cloneUrl));
    this.trustedRemotes.set(taskId, remotes);
  }

  private async restoreTrustedRemotes(taskId: string, dir: string): Promise<void> {
    const remotes = this.trustedRemotes.get(taskId);
    if (!remotes || remotes.size === 0) {
      throw new Error(`No trusted Git remotes recorded for task ${taskId}`);
    }
    await this.deps.git.rebuildTrustedMetadata(dir, remotes);
  }

  async applyPriorPatchset(handle: WorkspaceHandle, opts: PatchsetCheckoutOptions): Promise<void> {
    await this.deps.git.fetchAndCheckout(
      handle.hostWorkspacePath,
      opts.vcsBaseUrl,
      changeRef(opts.revisionNumber, opts.patchset),
      ".",
      opts.sshKeyPath ?? null,
      opts.sshKnownHostsPath ?? null,
      opts.signal,
    );
  }

  async cherryPickPriorPatchset(handle: WorkspaceHandle, opts: PatchsetCheckoutOptions): Promise<void> {
    await this.deps.git.fetchAndCherryPick(
      handle.hostWorkspacePath,
      opts.vcsBaseUrl,
      changeRef(opts.revisionNumber, opts.patchset),
      ".",
      opts.sshKeyPath ?? null,
      opts.sshKnownHostsPath ?? null,
      opts.signal,
    );
  }

  async execGitInVolume(handle: WorkspaceHandle, args: string[], subPath?: string, signal?: AbortSignal): Promise<string> {
    return this.deps.git.execGit(handle.hostWorkspacePath, args, subPath, signal);
  }

  async fetchRefInVolume(handle: WorkspaceHandle, options: WorkspaceFetchOptions): Promise<void> {
    await this.deps.git.fetchRef(
      handle.hostWorkspacePath,
      options.remoteUrl,
      options.ref,
      options.subPath,
      options.sshKeyPath ?? null,
      options.sshKnownHostsPath ?? null,
      options.signal,
      options.depth,
    );
  }

  private resolvePolicy(taskId: string, mode: "coding" | "review"): Promise<string | undefined> {
    return Promise.resolve(this.deps.resolvePolicy?.({ taskId, mode }));
  }

  /**
   * Open the agent's required network egress on a freshly-created sandbox.
   * OpenShell is deny-by-default; without this the agent's CLI cannot reach the
   * model API (CONNECT is rejected with 403). No-op when the spec declares none.
   */
  /** Record each provider before creating it, so restart recovery can remove it if VE stops mid-run. */
  private async createManagedProviders(
    key: string,
    sandboxName: string,
    taskId: string,
    providers: readonly ManagedProviderSpec[],
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (providers.length === 0) return;
    const names: string[] = [];
    this.providerNames.set(key, names);
    for (const provider of providers) {
      names.push(provider.name);
      await this.deps.managedProviderStore.recordManagedOpenShellProvider({
        providerName: provider.name,
        sandboxName,
        taskHash: sandboxTaskHash(taskId),
        createdAt: new Date(),
      });
      await this.deps.client.createProvider({
        ...provider,
        ...(signal !== undefined ? { signal } : {}),
      });
    }
  }

  private async applyEgress(
    name: string,
    egress: AgentSpec["egress"],
    signal?: AbortSignal,
  ): Promise<void> {
    if (!egress || egress.hosts.length === 0) return;
    await this.deps.client.allowEgress({
      name,
      hosts: egress.hosts,
      binaries: egress.binaries,
      ...(signal !== undefined ? { signal } : {}),
    });
  }

  /**
   * `openshell sandbox upload <dir> /sandbox` nests the directory under
   * `/sandbox/<basename(dir)>` (it always nests by basename — trailing `/` or
   * `/.` do not change this, and there is no rename form). Rather than copy the
   * (potentially large) repo back up to `/sandbox` — a slow cross-device move —
   * the runner runs the agent with its working directory set to this nested repo
   * path. `download` is contents-based (no nesting), so the coding flow downloads
   * this path straight back onto the host workspace dir.
   */
  private sandboxRepoPath(localPath: string): string {
    return `${SANDBOX_WORKSPACE}/${basename(localPath)}`;
  }

  /** Write content to a host temp file and upload it into the sandbox. */
  private async uploadContent(name: string, content: string, dest: string, signal?: AbortSignal): Promise<string> {
    const tmp = join(tmpdir(), `ve-prompt-${randomUUID()}.txt`);
    await writeFile(tmp, content, "utf8");
    try {
      await this.deps.client.uploadToSandbox({
        name,
        localPath: tmp,
        dest,
        ...(signal !== undefined ? { signal } : {}),
      });
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
    return dest;
  }

  private execTimeout(): { timeout: number } | Record<string, never> {
    return this.deps.execTimeoutSec !== undefined ? { timeout: this.deps.execTimeoutSec } : {};
  }

  private assertExecSucceeded(result: { code: number; stderr: string }): void {
    if (result.code !== 0) {
      throw new Error(`OpenShell agent exited with code ${result.code}: ${redactOpenShellText(result.stderr).slice(0, 500)}`);
    }
  }

  private async collectPolicyDenials(name: string, taskId: string, projectId?: string): Promise<void> {
    if (this.deps.recordDenial === undefined) return;
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 30_000);
      let logs: string;
      try {
        logs = await this.deps.client.getSandboxLogs({ name, lines: 200, since: "75m", signal: ac.signal });
      } finally {
        clearTimeout(timer);
      }
      const seen = this.denialFingerprints.get(name) ?? new Set<string>();
      this.denialFingerprints.set(name, seen);
      for (const line of logs.split(/\r?\n/)) {
        const denial = parseDenialEvent(line);
        if (denial === null) continue;
        const fingerprint = createHash("sha256").update(line.trim().replace(/\s+/g, " ")).digest("hex");
        if (seen.has(fingerprint)) continue;
        seen.add(fingerprint);
        if (seen.size > MAX_DENIAL_FINGERPRINTS_PER_SANDBOX) {
          const oldest = seen.values().next().value;
          if (oldest !== undefined) seen.delete(oldest);
        }
        try {
          await this.deps.recordDenial({
            ...denial,
            taskId,
            ...(projectId !== undefined ? { projectId } : {}),
          });
        } catch (err) {
          seen.delete(fingerprint);
          throw err;
        }
      }
    } catch (err) {
      log.warn({ err, taskId, sandbox: name }, "failed to collect OpenShell policy denials");
    }
  }

  private async runPostCloneScript(
    name: string,
    attemptKey: string,
    repoDir: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const postCloneScript = this.postCloneScripts.get(attemptKey);
    if (postCloneScript === undefined) return;
    const result = await this.deps.client.execInSandbox({
      name,
      command: ["sh", "-lc", postCloneScript],
      workdir: repoDir,
      ...this.execTimeout(),
      ...(signal !== undefined ? { signal } : {}),
    });
    if (result.code !== 0) {
      throw new Error(`OpenShell post-clone script failed with code ${result.code}: ${redactOpenShellText(result.stderr).slice(0, 500)}`);
    }
  }

  async runReviewInDocker(
    handle: WorkspaceHandle,
    input: ReviewWorkspaceInput & { agentAdapter: AgentAdapter },
    callbacks?: { onStderrChunk?: ((chunk: string) => void) | undefined },
  ): Promise<{ rawOutput: string }> {
    const taskId = String(handle.taskId);
    const name = this.sandboxName(taskId, handle.containerId);
    const dir = this.dirs.get(handle.containerId) ?? handle.hostWorkspacePath;
    const adapter = input.agentAdapter;
    if (!adapter || !hasReviewSpec(adapter)) {
      throw new Error("OpenShellWorkspaceRunner.runReviewInDocker requires a review-capable agent adapter");
    }
    if (input.attachments !== undefined && input.attachments.length > 0 &&
        (adapter.name === "goose" || adapter.name === "aider")) {
      throw new Error(
        `${adapter.name} cannot read review diff attachments; use a review engine with file-read tools for oversized diffs`
      );
    }
    const spec = adapter.buildReviewContainerSpec(input);
    const providerEnv = splitManagedProviderEnv(name, spec.env);
    const mcpServers = providerEnv.env["VE_MCP_SERVERS"];
    delete providerEnv.env["VE_MCP_SERVERS"];

    const policyYaml = (await this.resolvePolicy(taskId, "review")) ?? buildDefaultPolicyYaml();
    try {
      await this.createManagedProviders(handle.containerId, name, taskId, providerEnv.providers, input.abortSignal);
      await this.deps.client.createSandbox({
        name,
        from: spec.image,
        env: providerEnv.env,
        ...(providerEnv.providers.length > 0 ? { providers: providerEnv.providers.map((provider) => provider.name) } : {}),
        labels: sandboxOwnershipLabels(taskId),
        policyYaml,
        beforeRetryCleanup: () => this.collectPolicyDenials(name, taskId, input.projectId),
        ...(input.abortSignal !== undefined ? { signal: input.abortSignal } : {}),
      });
      await this.applyEgress(name, spec.egress, input.abortSignal);
      await installSkillSources(dir, input.skillSourcesJson, providerFromAdapterName(adapter.name), input.abortSignal);
      await writeReviewAttachments(dir, input.attachments);
      // Read-only workspace: upload the repo so the review agent sees the diff. No download back.
      await this.deps.client.uploadToSandbox({
        name,
        localPath: dir,
        dest: SANDBOX_WORKSPACE,
        noGitIgnore: true,
        ...(input.abortSignal !== undefined ? { signal: input.abortSignal } : {}),
      });
      const repoDir = this.sandboxRepoPath(dir);
      await this.runPostCloneScript(name, handle.containerId, repoDir, input.abortSignal);
      const env = {
        USER_PROMPT_FILE: await this.uploadContent(name, input.prompt, SANDBOX_PROMPT_FILE, input.abortSignal),
        ...(mcpServers !== undefined
          ? { VE_MCP_SERVERS_FILE: await this.uploadContent(name, mcpServers, SANDBOX_MCP_SERVERS_FILE, input.abortSignal) }
          : {}),
      };
      const result = await this.deps.client.execInSandbox({
        name,
        command: spec.command,
        env,
        workdir: repoDir,
        ...this.execTimeout(),
        ...(callbacks?.onStderrChunk !== undefined ? { onStderrChunk: callbacks.onStderrChunk } : {}),
        ...(input.abortSignal !== undefined ? { signal: input.abortSignal } : {}),
      });
      const outputContext = {
        code: result.code,
        stderr: result.stderr,
        secrets: [input.agentToken, ...Object.entries(spec.env)
          .filter(([key]) => /TOKEN|SECRET|PASSWORD|API_KEY/i.test(key))
          .map(([, value]) => value)],
      };
      if (result.code !== 0) {
        throw new AgentWorkerProtocolError(`OpenShell agent exited with code ${result.code}: ${result.stderr}`, result.stdout, outputContext);
      }
      return { rawOutput: decodeReviewWorkerOutput(result.stdout, outputContext) };
    } finally {
      await this.collectPolicyDenials(name, taskId, input.projectId);
    }
  }

  async runAgentInDocker(
    adapter: AgentAdapter,
    context: TaskContext,
    authEnv: Record<string, string> = {},
    callbacks?: {
      onStdoutChunk?: ((chunk: string) => void) | undefined;
      onStderrChunk?: ((chunk: string) => void) | undefined;
    }
  ): Promise<{ stdout: string; stderr: string }> {
    // `authEnv` carries the agent's own inference credential (e.g. GITHUB_TOKEN
    // for Copilot), which the agent legitimately needs and is baked into the
    // adapter spec env below. Push/review-system credentials are handled entirely
    // host-side in src/vcs and are never passed to this method.
    const taskId = String(context.taskId);
    const attemptKey = this.attemptKey(taskId, context.runtimeHandleId);
    const name = this.sandboxName(taskId, context.runtimeHandleId);
    const dir = this.dirs.get(attemptKey) ?? context.workspacePath;
    const spec = isPromptAware(adapter)
      ? await adapter.buildContainerSpecWithPrompts(context, authEnv)
      : adapter.buildContainerSpec(context, authEnv);
    const providerEnv = splitManagedProviderEnv(name, spec.env);
    const mcpServers = providerEnv.env["VE_MCP_SERVERS"];
    delete providerEnv.env["VE_MCP_SERVERS"];

    const policyYaml = (await this.resolvePolicy(taskId, "coding")) ?? buildDefaultPolicyYaml();
    try {
      await this.createManagedProviders(attemptKey, name, taskId, providerEnv.providers, context.abortSignal);
      await this.deps.client.createSandbox({
        name,
        from: spec.image,
        env: providerEnv.env,
        ...(providerEnv.providers.length > 0 ? { providers: providerEnv.providers.map((provider) => provider.name) } : {}),
        labels: sandboxOwnershipLabels(taskId),
        policyYaml,
        beforeRetryCleanup: () => this.collectPolicyDenials(name, taskId, context.projectId),
        ...(context.abortSignal !== undefined ? { signal: context.abortSignal } : {}),
      });
      await this.applyEgress(name, spec.egress, context.abortSignal);
      await installSkillSources(dir, context.agentSession?.skillSourcesJson, providerFromAdapterName(adapter.name), context.abortSignal);
      // Upload the full workspace (incl. .git) so the agent can commit inside the sandbox.
      await this.deps.client.uploadToSandbox({
        name,
        localPath: dir,
        dest: SANDBOX_WORKSPACE,
        noGitIgnore: true,
        ...(context.abortSignal !== undefined ? { signal: context.abortSignal } : {}),
      });
      const repoDir = this.sandboxRepoPath(dir);
      await this.runPostCloneScript(name, attemptKey, repoDir, context.abortSignal);
      const env: Record<string, string> = {};
      if (spec.userPromptContent !== undefined) {
        env["USER_PROMPT_FILE"] = await this.uploadContent(name, spec.userPromptContent, SANDBOX_PROMPT_FILE, context.abortSignal);
      }
      if (mcpServers !== undefined) {
        env["VE_MCP_SERVERS_FILE"] = await this.uploadContent(name, mcpServers, SANDBOX_MCP_SERVERS_FILE, context.abortSignal);
      }
      const result = await this.deps.client.execInSandbox({
        name,
        command: spec.command,
        env,
        workdir: repoDir,
        ...this.execTimeout(),
        ...(callbacks?.onStdoutChunk !== undefined ? { onStdoutChunk: callbacks.onStdoutChunk } : {}),
        ...(callbacks?.onStderrChunk !== undefined ? { onStderrChunk: callbacks.onStderrChunk } : {}),
        ...(context.abortSignal !== undefined ? { signal: context.abortSignal } : {}),
      });
      this.assertExecSucceeded(result);
      // Pull the agent's commits/changes back to the host for host-side push.
      await this.deps.client.downloadFromSandbox({
        name,
        sandboxPath: repoDir,
        localDest: dir,
        ...(context.abortSignal !== undefined ? { signal: context.abortSignal } : {}),
      });
      await this.restoreTrustedRemotes(attemptKey, dir);
      return { stdout: result.stdout, stderr: result.stderr };
    } finally {
      await this.collectPolicyDenials(name, taskId, context.projectId);
    }
  }

  async runAgent(_handle: WorkspaceHandle, context: TaskContext, adapter?: AgentAdapter): Promise<AgentResult> {
    const resolved = adapter ?? this.deps.agentAdapter;
    if (!resolved) {
      throw new Error("OpenShellWorkspaceRunner.runAgent requires an agent adapter");
    }
    // Delegate to the adapter, exactly like the former Docker runner: the adapter
    // resolves auth, builds prompts, invokes the configured docker-invoker
    // (this runner's runAgentInDocker → sandbox upload/exec/download), and parses
    // the streamed output into an AgentResult (commits, cost, change-ids).
    return resolved.execute({ ...context, runtimeHandleId: _handle.containerId });
  }

  async destroyWorkspace(handle: WorkspaceHandle): Promise<void> {
    const sandboxName = handle.containerId.startsWith("openshell:")
      ? handle.containerId.slice("openshell:".length)
      : this.sandboxName(String(handle.taskId));
    const managedSandboxName = sandboxName.startsWith("ve-") ? sandboxName : `ve-${sandboxName}`;
    const providerNames = this.providerNames.get(handle.containerId) ?? [];
    try {
      if (!this.removedSandboxes.has(handle.containerId)) {
        await this.deps.client.removeSandbox(managedSandboxName);
        this.removedSandboxes.add(handle.containerId);
      }
      const failures: unknown[] = [];
      for (const providerName of providerNames) {
        try {
          await this.deps.client.removeProvider(providerName);
          await this.deps.managedProviderStore.deleteManagedOpenShellProvider(providerName);
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, "Failed to clean up managed providers");
    } finally {
      await this.deps.git.destroyWorkspace(handle.hostWorkspacePath);
      this.dirs.delete(handle.containerId);
      this.sandboxNames.delete(handle.containerId);
      this.providerNames.delete(handle.containerId);
      this.removedSandboxes.delete(handle.containerId);
      this.trustedRemotes.delete(handle.containerId);
      this.postCloneScripts.delete(handle.containerId);
      this.denialFingerprints.delete(sandboxName);
    }
  }
}
