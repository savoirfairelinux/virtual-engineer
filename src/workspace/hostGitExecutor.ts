/**
 * HostGitExecutor — native git plumbing for the OpenShell / Kubernetes runtime.
 *
 * Replaces the Docker helper-container git operations with git run directly by
 * the orchestrator (pod or host) in an ephemeral working directory. This keeps
 * clone/checkout/cherry-pick and — crucially — push credentials in the
 * orchestrator, never inside the agent sandbox.
 *
 * The git runner is injectable so the executor is unit-testable without git.
 */

import { execFile } from "child_process";
import { access, mkdir, mkdtemp, open, readdir, rm, writeFile } from "fs/promises";
import { constants, lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "path";
import { trustedGitArgs, trustedGitEnv } from "../utils/gitExec.js";
import { isSshRemoteUrl } from "../utils/gitRemoteUrl.js";
import { resolveSshHostKeyPolicy } from "../utils/sshHostKeys.js";

/** Runs a git argv in `cwd` with an optional explicit env; resolves stdout, rejects on non-zero exit. */
export type GitRunner = (args: string[], cwd: string, env?: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<string>;

const DEFAULT_CLONE_MAX_ATTEMPTS = 3;
const DEFAULT_CLONE_RETRY_DELAY_MS = 1_000;
const DEFAULT_CLONE_TIMEOUT_MS = 5 * 60 * 1_000;
const MAX_RETURNED_HEAD_BYTES = 4_096;
const TRANSIENT_CLONE_ERROR = /(?:RPC failed|early EOF|invalid index-pack|index-pack failed|remote end hung up|could not resolve host|network is unreachable|connection (?:timed out|reset|closed|refused)|curl \d+.*(?:timed out|recv failure|reset))/i;

const defaultGitRunner: GitRunner = (args, cwd, env, signal) =>
  new Promise<string>((resolve, reject) => {
    execFile(
      "git",
      trustedGitArgs(args),
      { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: trustedGitEnv(env), signal },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`git ${args[0]}: ${(stderr || err.message).slice(0, 500)}`));
          return;
        }
        resolve(stdout);
      }
    );
  });

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}


function resolveWorkspacePath(dir: string, subPath: string): string {
  if (isAbsolute(subPath)) {
    throw new Error(`Path must stay within workspace: ${subPath}`);
  }
  const workspace = resolve(dir);
  const target = resolve(workspace, subPath);
  const relativePath = relative(workspace, target);
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`)) {
    throw new Error(`Path must stay within workspace: ${subPath}`);
  }
  let current = workspace;
  for (const component of relativePath.split(sep).filter(Boolean)) {
    current = join(current, component);
    try {
      if (lstatSync(current).isSymbolicLink()) {
        throw new Error(`Path must not traverse a symbolic link: ${subPath}`);
      }
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") break;
      throw err;
    }
  }
  return target;
}

async function assertNoSymlinks(path: string): Promise<void> {
  const entries = await readdir(path, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = join(path, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Untrusted Git metadata contains a symbolic link: ${entry.name}`);
    }
    if (entry.isDirectory()) await assertNoSymlinks(entryPath);
  }
}

/** Read at most `maxBytes` from a file; resolves undefined when the file is larger. */
async function readBoundedFile(path: string, maxBytes: number): Promise<string | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return length > maxBytes ? undefined : buffer.toString("utf8", 0, length);
  } finally {
    await handle.close();
  }
}

function trustedGitConfig(remoteUrl: string): string {
  return [
    "[core]",
    "\trepositoryformatversion = 0",
    "\tfilemode = true",
    "\tbare = false",
    "\tlogallrefupdates = true",
    "[remote \"origin\"]",
    `\turl = ${remoteUrl}`,
    "\tfetch = +refs/heads/*:refs/remotes/origin/*",
    "",
  ].join("\n");
}

export function credentialFreeUrl(repoUrl: string): string {
  try {
    const parsed = new URL(repoUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return repoUrl;
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    const cleanUrl = parsed.toString();
    return cleanUrl;
  } catch {
    return repoUrl;
  }
}

/**
 * Build a process env that injects GIT_SSH_COMMAND for a given key + known-hosts policy.
 * A configured known_hosts path is enforced strictly; otherwise the host key is
 * trusted on first use via the orchestrator-managed known_hosts file.
 * Setting GIT_SSH_COMMAND is harmless for HTTPS URLs — git ignores it.
 */
function buildSshGitEnv(
  remoteUrl: string,
  sshKeyPath?: string | null,
  sshKnownHostsPath?: string | null,
): NodeJS.ProcessEnv {
  if (!isSshRemoteUrl(remoteUrl)) return process.env;
  const hostKeys = resolveSshHostKeyPolicy(sshKnownHostsPath);
  const keyPart = sshKeyPath
    ? `-i ${shellQuote(sshKeyPath)} -o IdentitiesOnly=yes`
    : "";
  const hostKeyPart = `-o StrictHostKeyChecking=${hostKeys.strictHostKeyChecking} -o UserKnownHostsFile=${shellQuote(hostKeys.knownHostsPath)}`;
  const sshCmd = ["ssh", keyPart, hostKeyPart].filter(Boolean).join(" ");
  return { ...process.env, GIT_SSH_COMMAND: sshCmd };
}

function normalizedOption(value: number | undefined, fallback: number, minimum: number): number {
  return value === undefined || !Number.isFinite(value)
    ? fallback
    : Math.max(minimum, Math.floor(value));
}

function isTransientCloneError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_CLONE_ERROR.test(message);
}

interface CloneAttemptSignal {
  signal: AbortSignal;
  timedOut(): boolean;
  dispose(): void;
}

function createCloneAttemptSignal(parentSignal: AbortSignal | undefined, timeoutMs: number): CloneAttemptSignal {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onParentAbort = (): void => {
    controller.abort(parentSignal?.reason);
  };

  if (parentSignal?.aborted === true) {
    onParentAbort();
  } else {
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  }

  if (!controller.signal.aborted && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`git clone timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    timedOut: (): boolean => timedOut,
    dispose: (): void => {
      if (timer !== undefined) clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

async function waitForCloneRetry(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
  if (delayMs === 0) {
    signal?.throwIfAborted();
    return;
  }

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      rejectPromise(new Error("git clone retry aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted === true) onAbort();
  });
}

export interface HostWorkspace {
  /** Absolute path to the ephemeral working directory. */
  dir: string;
}

export interface HostGitExecutorOptions {
  /** Base directory under which ephemeral workspaces are created. */
  baseDir: string;
  git?: GitRunner;
  /** Maximum number of attempts for a transient clone failure. Defaults to 3. */
  cloneMaxAttempts?: number | undefined;
  /** Delay between transient clone attempts in milliseconds. Defaults to 1000. */
  cloneRetryDelayMs?: number | undefined;
  /** Timeout for each clone attempt in milliseconds. Defaults to five minutes; 0 disables it. */
  cloneTimeoutMs?: number | undefined;
}

export class HostGitExecutor {
  private readonly baseDir: string;
  private readonly git: GitRunner;
  private readonly cloneMaxAttempts: number;
  private readonly cloneRetryDelayMs: number;
  private readonly cloneTimeoutMs: number;

  constructor(options: HostGitExecutorOptions) {
    this.baseDir = options.baseDir;
    this.git = options.git ?? defaultGitRunner;
    this.cloneMaxAttempts = normalizedOption(options.cloneMaxAttempts, DEFAULT_CLONE_MAX_ATTEMPTS, 1);
    this.cloneRetryDelayMs = normalizedOption(options.cloneRetryDelayMs, DEFAULT_CLONE_RETRY_DELAY_MS, 0);
    this.cloneTimeoutMs = normalizedOption(options.cloneTimeoutMs, DEFAULT_CLONE_TIMEOUT_MS, 0);
  }

  /** Create an ephemeral working directory. */
  async createWorkspace(prefix: string, signal?: AbortSignal): Promise<HostWorkspace> {
    signal?.throwIfAborted();
    const dir = await mkdtemp(join(this.baseDir, `${prefix}-`));
    if (signal?.aborted === true) {
      await rm(dir, { recursive: true, force: true });
      signal.throwIfAborted();
    }
    return { dir };
  }

  /**
   * Clone `repoUrl` at `branch` into `dir` (single-branch, `depth` commits of
   * history); an empty `branch` clones the remote's default branch.
   * Injects GIT_SSH_COMMAND when SSH params are provided.
   */
  async cloneRepo(
    dir: string,
    repoUrl: string,
    branch: string,
    subPath = ".",
    sshKeyPath?: string | null,
    sshKnownHostsPath?: string | null,
    signal?: AbortSignal,
    depth = 1,
  ): Promise<void> {
    const cloneDir = resolveWorkspacePath(dir, subPath);
    const env = buildSshGitEnv(repoUrl, sshKeyPath, sshKnownHostsPath);
    let lastError: unknown;
    let cloneSucceeded = false;

    for (let attempt = 1; attempt <= this.cloneMaxAttempts; attempt += 1) {
      signal?.throwIfAborted();
      const attemptSignal = createCloneAttemptSignal(signal, this.cloneTimeoutMs);
      try {
        await this.git(
          ["clone", ...(branch ? ["--branch", branch] : []), "--single-branch", "--depth", String(depth), repoUrl, subPath],
          dir,
          env,
          attemptSignal.signal,
        );
        if (signal?.aborted === true) signal.throwIfAborted();
        if (attemptSignal.timedOut()) {
          throw new Error(`git clone timed out after ${this.cloneTimeoutMs}ms`);
        }
        attemptSignal.dispose();
        cloneSucceeded = true;
        break;
      } catch (err) {
        const cloneError = attemptSignal.timedOut()
          ? new Error(`git clone timed out after ${this.cloneTimeoutMs}ms`)
          : err;
        lastError = cloneError;
        await this.resetCloneDestination(cloneDir);
        attemptSignal.dispose();

        if (signal?.aborted === true) signal.throwIfAborted();
        const isTransientFailure = attemptSignal.timedOut() || isTransientCloneError(cloneError);
        if (attempt >= this.cloneMaxAttempts || !isTransientFailure) {
          throw cloneError;
        }
        await waitForCloneRetry(this.cloneRetryDelayMs, signal);
      }
    }

    if (!cloneSucceeded) {
      throw lastError instanceof Error ? lastError : new Error("git clone failed");
    }

    const cleanUrl = credentialFreeUrl(repoUrl);
    if (cleanUrl !== repoUrl) {
      try {
        await this.git(["remote", "set-url", "origin", cleanUrl], cloneDir, undefined, signal);
      } catch (err) {
        await rm(cloneDir, { recursive: true, force: true });
        throw err;
      }
    }
  }

  private async resetCloneDestination(cloneDir: string): Promise<void> {
    await rm(cloneDir, { recursive: true, force: true });
    await mkdir(cloneDir, { recursive: true });
  }

  /** Run an arbitrary git command in `dir` (optionally within a sub-path). */
  async execGit(dir: string, args: string[], subPath?: string, signal?: AbortSignal): Promise<string> {
    return this.git(args, subPath ? resolveWorkspacePath(dir, subPath) : dir, undefined, signal);
  }

  /** Validate all returned repository layouts, then rebuild host-trusted metadata without invoking Git. */
  async rebuildTrustedMetadata(dir: string, remotes: ReadonlyMap<string, string>): Promise<void> {
    const repositories: Array<{ gitDir: string; remoteUrl: string }> = [];
    for (const [subPath, remoteUrl] of remotes) {
      const repoDir = resolveWorkspacePath(dir, subPath);
      const gitDir = join(repoDir, ".git");
      if (!lstatSync(gitDir).isDirectory()) {
        throw new Error(`Untrusted Git metadata is not a directory: ${subPath}`);
      }
      for (const entry of ["commondir", "gitdir"]) {
        try {
          lstatSync(join(gitDir, entry));
        } catch (err) {
          if (err instanceof Error && "code" in err && err.code === "ENOENT") continue;
          throw err;
        }
        throw new Error(`Untrusted Git metadata uses a shared repository layout (${entry}): ${subPath}`);
      }
      await assertNoSymlinks(gitDir);
      if (!lstatSync(join(gitDir, "HEAD")).isFile()
        || !lstatSync(join(gitDir, "objects")).isDirectory()
        || !lstatSync(join(gitDir, "refs")).isDirectory()) {
        throw new Error(`Untrusted Git metadata has an invalid repository layout: ${subPath}`);
      }
      // Mirror Git's repository recognition; otherwise discovery falls back to an ancestor repository.
      try {
        await Promise.all([
          access(join(gitDir, "HEAD"), constants.R_OK),
          access(join(gitDir, "objects"), constants.X_OK),
          access(join(gitDir, "refs"), constants.X_OK),
        ]);
      } catch (err) {
        throw new Error(`Untrusted Git metadata is not accessible to host Git: ${subPath}`, { cause: err });
      }
      const head = await readBoundedFile(join(gitDir, "HEAD"), MAX_RETURNED_HEAD_BYTES);
      if (head === undefined) {
        throw new Error(`Untrusted Git metadata has an oversized HEAD: ${subPath}`);
      }
      // Git refnames forbid only ASCII control and space bytes; non-ASCII whitespace is valid.
      if (!/^ref: refs\/[^\x00-\x20\x7f]+\r?\n?$/.test(head)
        && !/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})\r?\n?$/.test(head)) {
        throw new Error(`Untrusted Git metadata has an invalid HEAD: ${subPath}`);
      }
      repositories.push({ gitDir, remoteUrl });
    }

    for (const { gitDir, remoteUrl } of repositories) {
      await Promise.all([
        rm(join(gitDir, "hooks"), { recursive: true, force: true }),
        rm(join(gitDir, "objects", "info", "alternates"), { force: true }),
        rm(join(gitDir, "config.worktree"), { force: true }),
        // Agent worktree isolation can leave linked worktrees; host Git never runs inside them.
        rm(join(gitDir, "worktrees"), { recursive: true, force: true }),
        rm(join(gitDir, "info", "attributes"), { force: true }),
        rm(join(gitDir, "config"), { force: true }),
      ]);
      await writeFile(join(gitDir, "config"), trustedGitConfig(remoteUrl), { encoding: "utf8", mode: 0o600 });
    }
  }

  /** Fetch a ref and check it out as detached HEAD. */
  async fetchAndCheckout(
    dir: string,
    remoteUrl: string,
    ref: string,
    subPath = ".",
    sshKeyPath?: string | null,
    sshKnownHostsPath?: string | null,
    signal?: AbortSignal,
  ): Promise<void> {
    const cwd = resolveWorkspacePath(dir, subPath);
    const env = buildSshGitEnv(remoteUrl, sshKeyPath, sshKnownHostsPath);
    await this.git(["fetch", remoteUrl, ref], cwd, env, signal);
    await this.git(["checkout", "FETCH_HEAD"], cwd, undefined, signal);
  }

  /** Fetch a ref into FETCH_HEAD with the clone credentials, optionally shallow. */
  async fetchRef(
    dir: string,
    remoteUrl: string,
    ref: string,
    subPath = ".",
    sshKeyPath?: string | null,
    sshKnownHostsPath?: string | null,
    signal?: AbortSignal,
    depth?: number,
  ): Promise<void> {
    const cwd = resolveWorkspacePath(dir, subPath);
    const env = buildSshGitEnv(remoteUrl, sshKeyPath, sshKnownHostsPath);
    await this.git(["fetch", "-q", ...(depth !== undefined ? [`--depth=${depth}`] : []), remoteUrl, ref], cwd, env, signal);
  }

  /** Fetch a ref and cherry-pick it onto the current HEAD. */
  async fetchAndCherryPick(
    dir: string,
    remoteUrl: string,
    ref: string,
    subPath = ".",
    sshKeyPath?: string | null,
    sshKnownHostsPath?: string | null,
    signal?: AbortSignal,
  ): Promise<void> {
    const cwd = resolveWorkspacePath(dir, subPath);
    const env = buildSshGitEnv(remoteUrl, sshKeyPath, sshKnownHostsPath);
    await this.git(["fetch", remoteUrl, ref], cwd, env, signal);
    await this.git(["cherry-pick", "FETCH_HEAD"], cwd, undefined, signal);
  }

  /** List files changed relative to `baseRef` (default: staged+unstaged vs HEAD). */
  async listModifiedFiles(dir: string, baseRef = "HEAD", subPath = "."): Promise<string[]> {
    const out = await this.git(["diff", "--name-only", baseRef], resolveWorkspacePath(dir, subPath));
    return out.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  }

  /** Remove an ephemeral working directory. Best-effort; never throws. */
  async destroyWorkspace(dir: string): Promise<void> {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
}
