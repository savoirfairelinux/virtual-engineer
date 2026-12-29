/**
 * Gerrit review provider (SSH + git).
 *
 * Implements `ReviewProvider` using Gerrit's SSH API for change queries and
 * review posting, and `git fetch` + `git diff` for diff retrieval. Used when
 * HTTP REST credentials are unavailable or the Gerrit instance is SSH-only.
 */
import { execFile } from "node:child_process";
import { isIPv6 } from "node:net";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  type ExternalChangeId,
  type InlineReviewComment,
  type ReviewChangeDetails,
  type ReviewChangeDiff,
  type ReviewDiffFile,
  type ReviewDiscussionThread,
  type ReviewFileStatus,
  type ReviewMergedCommit,
  type ReviewProvider,
} from "../interfaces.js";
import { getLogger } from "../logger.js";
import { filterCommentsByAllowedFiles } from "../review/commentFilter.js";
import {
  GerritSshClient,
  type GerritDiscussionComment,
  parseSshNdjson,
  buildGerritGitSshCommand,
} from "./gerritSshClient.js";

const log = getLogger("gerrit-ssh-review-provider");
const execFileAsync = promisify(execFile);

/** Prefix for inline-thread ids (`gerrit-line:<file>:<line>`). */
const GERRIT_LINE_PREFIX = "gerrit-line:";
/** Prefix for parent-side inline thread ids. */
const GERRIT_PARENT_LINE_PREFIX = "gerrit-line-parent:";
/** Sentinel thread id for the single change-level discussion bucket. */
const GERRIT_CHANGE_THREAD_ID = "gerrit-change";
/** Sentinel thread id for patchset-level comments anchored at /PATCHSET_LEVEL. */
const GERRIT_PATCHSET_THREAD_ID = "gerrit-patchset";
/**
 * Exact replies posted by the Gerrit UI's one-click thread actions. Each one
 * resolves the thread, which SSH cannot report, so a thread whose latest
 * comment is one of these from a human is treated as resolved. Gerrit 3.15
 * offers `Disagree.` to change owners on unresolved AI-authored comments.
 */
const GERRIT_CLOSING_QUICK_REPLIES: ReadonlySet<string> = new Set([
  "Ack",
  "Acknowledged",
  "Done",
  "Disagree.",
  "Fix applied.",
]);

// Git operations allow up to 2 minutes because they involve network I/O
// and potentially large diffs. SSH query/review operations are handled by
// GerritSshClient which has its own timeout constants.
const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_BUFFER = 10 * 1024 * 1024;
// The final step fetches the full history when bounded deepening is not enough.
const MERGE_BASE_DEEPEN_STEPS = ["--depth=64", "--depth=512", "--depth=4096", "--unshallow"] as const;

type GitRunner = (args: string[]) => Promise<string>;

// ─── SSH query schemas ────────────────────────────────────────────────────────

const SshAccountSchema = z.object({
  _account_id: z.number().optional(),
  name: z.string().optional(),
  email: z.string().optional(),
  username: z.string().optional(),
});

const SshPatchSetSchema = z.object({
  number: z.number(),
  revision: z.string(),
  ref: z.string(),
});

const SshApprovalSchema = z.object({
  type: z.string().optional(),
  description: z.string().optional(),
  value: z.string().optional(),
  by: SshAccountSchema.optional(),
});

const SshFileSchema = z.object({
  file: z.string(),
  fileOld: z.string().optional(),
  type: z.enum(["ADDED", "MODIFIED", "DELETED", "RENAMED", "COPIED", "REWRITE"]),
  insertions: z.number().optional(),
  deletions: z.number().optional(),
});

const SshChangeSchema = z.object({
  id: z.string().optional(),
  number: z.number(),
  project: z.string(),
  branch: z.string(),
  subject: z.string(),
  commitMessage: z.string().optional(),
  status: z.enum(["NEW", "MERGED", "ABANDONED"]),
  url: z.string().optional(),
  owner: SshAccountSchema,
  currentPatchSet: SshPatchSetSchema.extend({
    files: z.array(SshFileSchema).optional(),
    approvals: z.array(SshApprovalSchema).optional(),
  }).optional(),
  allReviewers: z.array(SshAccountSchema).optional(),
  createdOn: z.number().optional(),
});

const SshPatchSetFilesSchema = z.object({
  patchSets: z.array(SshPatchSetSchema.extend({
    files: z.array(SshFileSchema).optional(),
  })).optional(),
});

// ─── Provider config ──────────────────────────────────────────────────────────

export interface GerritSshReviewProviderConfig {
  sshHost: string;
  sshPort: number;
  sshUser: string;
  /** Resolved SSH private-key file path (temp file written by preprocessConfig). Omit to use the system SSH agent. */
  sshKeyPath?: string | undefined;
  /** Path to an agent identity `.pub` file for identity pinning. Only used in agent mode. */
  sshAgentPubKeyPath?: string | undefined;
  /** Path to a known_hosts file. When set, SSH uses strict host key verification. */
  sshKnownHostsPath?: string | undefined;
  /** Numeric Gerrit account id of the VE reviewer (as a string). Optional — when absent the self-review guard is skipped. */
  reviewerAccountId?: string | undefined;
  /**
   * Base directory for temporary git checkouts (used to compute diffs).
   * Defaults to /tmp/ve-review-diffs.
   */
  workspaceBaseDir?: string | undefined;
}

/**
 * GerritSshReviewProvider — SSH-only reviewer-side connector for Gerrit.
 *
 * Uses `gerrit query` via SSH for discovery, `git clone --depth=1` +
 * `git fetch` for diffs, and `gerrit review --json` for posting comments
 * and votes. Does NOT require HTTP credentials.
 */
export class GerritSshReviewProvider implements ReviewProvider {
  public readonly kind = "gerrit";
  private readonly sshClient: GerritSshClient;

  constructor(private readonly config: GerritSshReviewProviderConfig) {
    this.sshClient = new GerritSshClient({
      host: config.sshHost,
      port: config.sshPort,
      user: config.sshUser,
      ...(config.sshKeyPath !== undefined ? { keyPath: config.sshKeyPath } : {}),
      ...(config.sshAgentPubKeyPath !== undefined ? { agentPubKeyPath: config.sshAgentPubKeyPath } : {}),
      ...(config.sshKnownHostsPath !== undefined ? { knownHostsPath: config.sshKnownHostsPath } : {}),
    });
  }

  private buildGitSshCommand(): string {
    return buildGerritGitSshCommand({
      host: this.config.sshHost,
      user: this.config.sshUser,
      port: this.config.sshPort,
      keyPath: this.config.sshKeyPath,
      agentPubKeyPath: this.config.sshAgentPubKeyPath,
      knownHostsPath: this.config.sshKnownHostsPath,
    });
  }

  /** Fetch full change details including subject, owner, branch, and patchset metadata. */
  async getChangeDetails(changeId: ExternalChangeId, signal?: AbortSignal): Promise<ReviewChangeDetails> {
    const raw = await this.sshClient.query([
      "query", "--format", "JSON", "--current-patch-set", "--commit-message",
      `change:${changeId}`,
    ], signal);
    const rows = parseSshNdjson(raw);
    if (rows.length === 0) throw new Error(`Gerrit SSH: change not found for id=${changeId}`);
    const entry = SshChangeSchema.parse(rows[0]);
    const patchset = entry.currentPatchSet?.number ?? 1;
    // Extract the commit body (everything after the blank separator line).
    // Re-flow prose paragraphs: single \n (git hard-wrap at 72 chars) become
    // a space; \n\n paragraph separators and list-item lines are kept intact.
    const msg = (entry.commitMessage ?? "").replace(/\r/g, "");
    const sep = msg.indexOf("\n\n");
    const commitBody = sep === -1 ? "" : reflowCommitBody(msg.slice(sep + 2).trim());
    return {
      changeId,
      changeNumber: entry.number,
      subject: entry.subject,
      description: commitBody,
      ownerAccountId: this.getOwnerAccountId(entry.owner),
      ...(entry.owner.username !== undefined ? { ownerUsername: entry.owner.username } : {}),
      currentPatchset: patchset,
      status: entry.status === "NEW" ? "OPEN" : entry.status,
      project: entry.project,
      targetBranch: entry.branch,
      url: entry.url ?? `ssh://${this.config.sshUser}@${this.config.sshHost}:${this.config.sshPort}/changes/${entry.number}`,
    };
  }

  /**
   * Returns true when VE is an active REVIEWER on this change and the change is
   * OPEN. The SSH provider does not have a cheap reviewer-list API, so we query
   * change details (which includes `allReviewers`) via `gerrit query` and check
   * the `--all-reviewers` field. Self-review guard is applied.
   */
  async isReviewer(changeId: ExternalChangeId, signal?: AbortSignal): Promise<boolean> {
    let details: ReviewChangeDetails;
    try {
      details = await this.getChangeDetails(changeId, signal);
    } catch {
      return false;
    }
    if (details.status !== "OPEN") return false;

    if (
      details.ownerAccountId === this.config.reviewerAccountId ||
      details.ownerAccountId === this.config.sshUser ||
      details.ownerUsername === this.config.sshUser
    ) return false;

    // Re-query with --all-reviewers to get the reviewer list over SSH.
    try {
      const raw = await this.sshClient.query([
        "query", "--format", "JSON", "--all-reviewers",
        `change:${changeId}`,
      ], signal);
      const rows = parseSshNdjson(raw);
      if (rows.length === 0) return false;
      const entry = SshChangeSchema.safeParse(rows[0]);
      if (!entry.success) return false;
      const reviewers = entry.data.allReviewers ?? [];
      const ownAccountId = this.config.reviewerAccountId === undefined
        ? null
        : Number(this.config.reviewerAccountId);
      return reviewers.some((reviewer) => {
        if (ownAccountId !== null && this.getAccountId(reviewer) === ownAccountId) return true;
        return reviewer.username === this.config.sshUser || reviewer.email === this.config.sshUser;
      });
    } catch {
      log.warn({ changeId }, "SSH isReviewer query failed — skipping review");
      return false;
    }
  }

  /** Add VE to the Gerrit reviewer list while preserving all existing reviewers. */
  async ensureReviewerAssignment(changeId: ExternalChangeId, signal?: AbortSignal): Promise<boolean> {
    const details = await this.getChangeDetails(changeId, signal);
    if (details.status !== "OPEN") return false;
    if (
      details.ownerAccountId === this.config.reviewerAccountId ||
      details.ownerAccountId === this.config.sshUser ||
      details.ownerUsername === this.config.sshUser
    ) return false;
    await this.sshClient.addReviewers(String(changeId), [this.config.sshUser], signal);
    return true;
  }

  /**
   * Returns true when the VE reviewer account has already voted on the current
   * patch set of this change. Gerrit lists per-patch-set votes under
   * `currentPatchSet.approvals`; VE always casts a Code-Review vote when it
   * reviews, so an approval authored by VE is a reliable "already reviewed this
   * patchset" signal. Approvals are matched by SSH username, since Gerrit's SSH
   * `--format JSON` output carries no `_account_id`.
   */
  async hasReviewedCurrentPatchset(changeId: ExternalChangeId): Promise<boolean> {
    let rows: unknown[];
    try {
      const raw = await this.sshClient.query([
        "query", "--format", "JSON", "--current-patch-set",
        `change:${changeId}`,
      ]);
      rows = parseSshNdjson(raw);
    } catch (err) {
      log.warn({ changeId, err }, "hasReviewedCurrentPatchset SSH query failed — assuming not reviewed");
      return false;
    }
    if (rows.length === 0) return false;
    const parsed = SshChangeSchema.safeParse(rows[0]);
    if (!parsed.success) return false;
    const approvals = parsed.data.currentPatchSet?.approvals ?? [];
    if (approvals.length === 0) return false;

    return approvals.some((a) => a.by?.username !== undefined && a.by.username === this.config.sshUser);
  }

  /**
   * Diff the patchset against its parent. A two-parent merge is diffed against the
   * automatic merge of its parents, which is Gerrit's default base for merges.
   */
  async getChangeDiff(
    changeId: ExternalChangeId,
    patchset?: number,
    signal?: AbortSignal,
  ): Promise<ReviewChangeDiff> {
    // Get change details to know project, ref, and patchset
    const details = await this.getChangeDetails(changeId, signal);
    const ps = patchset ?? details.currentPatchset;

    // Compute the Gerrit change ref
    const nn = String(details.changeNumber % 100).padStart(2, "0");
    const changeRef = `refs/changes/${nn}/${details.changeNumber}/${ps}`;

    const baseDir = this.config.workspaceBaseDir ?? "/tmp/ve-review-diffs";
    await mkdir(baseDir, { recursive: true });
    const dir = await mkdtemp(join(baseDir, `diff-${details.changeNumber}-`));

    try {
      const urlHost = isIPv6(this.config.sshHost) ? `[${this.config.sshHost}]` : this.config.sshHost;
      const sshUrl = `ssh://${this.config.sshUser}@${urlHost}:${this.config.sshPort}/${details.project}`;
      const sshCmd = this.buildGitSshCommand();
      const gitEnv = {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_SSH_COMMAND: sshCmd,
        // remerge-diff conflict headers are localized; keep them English for the agent.
        LC_ALL: "C",
      };
      const git: GitRunner = async (args) => {
        const { stdout } = await execFileAsync("git", args, {
          cwd: dir, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, env: gitEnv, signal,
        });
        return stdout;
      };

      await git(["init"]);
      await git(["remote", "add", "origin", sshUrl]);
      await git(["fetch", "--depth=2", "origin", changeRef]);
      await git(["checkout", "FETCH_HEAD"]);

      const [firstParent, mergedParent, ...extraParents] =
        (await git(["rev-list", "--parents", "-n", "1", "HEAD"])).trim().split(/\s+/).slice(1);
      const isTwoParentMerge = firstParent !== undefined && mergedParent !== undefined && extraParents.length === 0;
      if (isTwoParentMerge && await deepenToMergeBase(git, changeRef)) {
        const files = parseDiffOutput(
          await git(["show", "--remerge-diff", "--format=", "--no-color", "--unified=5", "HEAD"]),
        );
        const mergedCommits = parseMergedCommits(
          await git(["log", "--reverse", "--format=%H%x09%s", "HEAD^1..HEAD^2"]),
        );
        const commentableFiles = await this.getCommentableFiles(details.changeNumber, ps, signal);
        log.info(
          {
            changeId,
            patchset: ps,
            fileCount: files.length,
            mergedCommitCount: mergedCommits.length,
            commentableFileCount: commentableFiles.length,
          },
          "computed merge diff against the automatic merge"
        );
        return {
          changeId,
          patchset: ps,
          files,
          merge: { parents: [firstParent, mergedParent], mergedCommits, commentableFiles },
        };
      }
      if (isTwoParentMerge) {
        log.warn({ changeId, patchset: ps }, "merge base not found; diffing the merge against its first parent");
      }

      const files = parseDiffOutput(await git(["diff", "HEAD~1..HEAD", "--no-color", "--unified=5"]));
      log.info(
        { changeId, patchset: ps, fileCount: files.length },
        "computed diff from SSH checkout"
      );
      return { changeId, patchset: ps, files };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Paths Gerrit accepts inline comments on for this patchset (its default-base file list). */
  private async getCommentableFiles(changeNumber: number, patchset: number, signal?: AbortSignal): Promise<string[]> {
    const raw = await this.sshClient.query(
      ["query", "--format", "JSON", "--patch-sets", "--files", `change:${changeNumber}`],
      signal,
    );
    const entry = SshPatchSetFilesSchema.parse(parseSshNdjson(raw)[0] ?? {});
    const files = entry.patchSets?.find((candidate) => candidate.number === patchset)?.files ?? [];
    // Gerrit magic files such as /COMMIT_MSG and /MERGE_LIST are not repository paths.
    return [...new Set(files.map((file) => file.file).filter((path) => !path.startsWith("/")))];
  }

  /**
   * Diff two patchsets of the same change (`fromPatchset` → `toPatchset`) by
   * fetching both refs and comparing their tips. Used on a re-review to surface
   * what changed since VE last reviewed.
   */
  async getInterPatchsetDiff(
    details: ReviewChangeDetails,
    fromPatchset: number,
    toPatchset: number
  ): Promise<ReviewChangeDiff> {
    const baseDir = this.config.workspaceBaseDir ?? "/tmp/ve-review-diffs";
    await mkdir(baseDir, { recursive: true });
    const dir = await mkdtemp(join(baseDir, `delta-${details.changeNumber}-`));

    try {
      const urlHost = isIPv6(this.config.sshHost) ? `[${this.config.sshHost}]` : this.config.sshHost;
      const sshUrl = `ssh://${this.config.sshUser}@${urlHost}:${this.config.sshPort}/${details.project}`;
      const sshCmd = this.buildGitSshCommand();
      const gitEnv = {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_SSH_COMMAND: sshCmd,
      };

      await execFileAsync("git", ["init"], { cwd: dir, timeout: GIT_TIMEOUT_MS });
      await execFileAsync("git", ["remote", "add", "origin", sshUrl], { cwd: dir, timeout: GIT_TIMEOUT_MS });

      const fromSha = await this.fetchPatchsetTip(dir, gitEnv, details.changeNumber, fromPatchset);
      const toSha = await this.fetchPatchsetTip(dir, gitEnv, details.changeNumber, toPatchset);

      // Tree-level comparison between the two patchset tips. This does not need
      // shared history, so shallow (depth=1) fetches of each ref are sufficient.
      const { stdout: diffOutput } = await execFileAsync(
        "git",
        ["diff", `${fromSha}..${toSha}`, "--no-color", "--unified=5"],
        { cwd: dir, timeout: GIT_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 }
      );

      const files = parseDiffOutput(diffOutput);
      log.info(
        { changeId: details.changeId, fromPatchset, toPatchset, fileCount: files.length },
        "computed inter-patchset diff from SSH fetch"
      );
      return { changeId: details.changeId, patchset: toPatchset, files };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Shallow-fetch a single patchset ref and return its tip SHA. */
  private async fetchPatchsetTip(
    dir: string,
    gitEnv: NodeJS.ProcessEnv,
    changeNumber: number,
    patchset: number
  ): Promise<string> {
    const nn = String(changeNumber % 100).padStart(2, "0");
    const ref = `refs/changes/${nn}/${changeNumber}/${patchset}`;
    await execFileAsync("git", ["fetch", "--depth=1", "origin", ref], {
      cwd: dir,
      timeout: GIT_TIMEOUT_MS,
      env: gitEnv,
    });
    const { stdout } = await execFileAsync("git", ["rev-parse", "FETCH_HEAD"], {
      cwd: dir,
      timeout: GIT_TIMEOUT_MS,
    });
    return stdout.trim();
  }

  async postReviewWithComments(
    changeId: ExternalChangeId,
    revision: number,
    comments: InlineReviewComment[],
    summary: string,
    score: -1 | 0 | 1,
    allowedFiles?: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<void> {
    const details = await this.getChangeDetails(changeId, signal);
    const changeSpec = `${details.changeNumber},${revision}`;

    const reviewInput: Record<string, unknown> = {
      labels: { "Code-Review": score },
      is_ai: true,
    };
    const trimmedSummary = summary.trim();
    if (trimmedSummary.length > 0) reviewInput["message"] = trimmedSummary;

    const kept = filterCommentsByAllowedFiles(comments, allowedFiles, { changeId, revision });
    if (kept.length > 0) {
      reviewInput["comments"] = groupCommentsByFile(kept);
    }

    await this.sshClient.reviewJson(changeSpec, JSON.stringify(reviewInput), signal);
    log.info(
      { changeId, revision, comments: kept.length, score },
      "posted review comments and vote via SSH"
    );
  }

  /** Post inline review comments (without a vote) via SSH `gerrit review --json`. */
  async postReviewComments(
    changeId: ExternalChangeId,
    revision: number,
    comments: InlineReviewComment[],
    summary: string,
    allowedFiles?: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<void> {
    const trimmedSummary = summary.trim();
    const kept = filterCommentsByAllowedFiles(comments, allowedFiles, { changeId, revision });
    if (kept.length === 0 && trimmedSummary.length === 0) return;

    const details = await this.getChangeDetails(changeId, signal);
    const changeSpec = `${details.changeNumber},${revision}`;

    const reviewInput: Record<string, unknown> = {};
    if (trimmedSummary.length > 0) reviewInput["message"] = trimmedSummary;

    if (kept.length > 0) {
      reviewInput["comments"] = groupCommentsByFile(kept);
    }

    await this.sshClient.reviewJson(changeSpec, JSON.stringify(reviewInput), signal);
    log.info(
      { changeId, revision, comments: kept.length },
      "posted review comments via SSH"
    );
  }

  /** Submit a Code-Review vote (optionally with a message) via SSH `gerrit review --json`. */
  async vote(
    changeId: ExternalChangeId,
    revision: number,
    score: number,
    message?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const details = await this.getChangeDetails(changeId, signal);
    const changeSpec = `${details.changeNumber},${revision}`;

    const reviewInput: Record<string, unknown> = {
      labels: { "Code-Review": score },
      is_ai: true,
    };
    if (message !== undefined && message.trim().length > 0) {
      reviewInput["message"] = message;
    }

    await this.sshClient.reviewJson(changeSpec, JSON.stringify(reviewInput), signal);
    log.info({ changeId, revision, score }, "submitted Code-Review vote via SSH");
  }

  /**
   * Fetch open discussion threads via SSH and group them by location and side.
   *
   * SSH exposes neither comment UUIDs nor a resolved flag, so threads are keyed
   * by file+line, patchset-level anchor, or change-level message, and replies
   * are posted at the same location rather than a true in_reply_to thread.
   * A thread counts as resolved only when its latest comment is a human
   * one-click closing reply (see GERRIT_CLOSING_QUICK_REPLIES). Inline closure
   * is inferred only when REST supplied side metadata; otherwise the SSH result
   * cannot distinguish a newer comment on the opposite side.
   */
  async getDiscussionThreads(changeId: ExternalChangeId, signal?: AbortSignal): Promise<ReviewDiscussionThread[]> {
    const comments = await this.sshClient.getDiscussionComments(String(changeId), signal);
    const groups = new Map<string, GerritDiscussionComment[]>();
    for (const c of comments) {
      const key = c.patchsetLevel
        ? GERRIT_PATCHSET_THREAD_ID
        : c.file === null
          ? GERRIT_CHANGE_THREAD_ID
          : c.side === "PARENT"
            ? `${GERRIT_PARENT_LINE_PREFIX}${c.file}:${c.line ?? 0}`
            : `${GERRIT_LINE_PREFIX}${c.file}:${c.line ?? 0}`;
      const list = groups.get(key);
      if (list) list.push(c);
      else groups.set(key, [c]);
    }

    const threads: ReviewDiscussionThread[] = [];
    for (const [threadId, list] of groups) {
      // REST timestamps order comments; timestamp-less SSH fallbacks retain their input order.
      list.sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0));
      const first = list[0];
      if (!first) continue;
      const isInlineThread = threadId.startsWith(GERRIT_LINE_PREFIX) ||
        threadId.startsWith(GERRIT_PARENT_LINE_PREFIX);
      const resolved = (!isInlineThread || list.every((comment) => comment.side !== undefined)) &&
        hasUnambiguousLatestTimestamp(list) &&
        isClosedByQuickReply(list);
      if (resolved && list.at(-1)?.message.trim() === "Disagree." && list.some((c) => c.isOwn)) {
        log.info(
          { changeId, file: first.file, line: first.line, author: list.at(-1)?.author },
          "reviewer feedback: AI review comment disagreed"
        );
      }
      threads.push({
        threadId,
        file: first.file,
        line: first.line,
        resolved,
        comments: list.map((c) => ({ author: c.author, message: c.message, isOwn: c.isOwn })),
      });
    }
    return threads;
  }

  /**
   * Post a reply to a discussion thread. Inline threads receive a new comment at
   * the same file+line or patchset-level anchor; the change-level thread
   * receives an AI-marked change message. SSH cannot set in_reply_to, so Gerrit
   * renders the reply alongside the original.
   */
  async postThreadReply(
    changeId: ExternalChangeId,
    revision: number,
    threadId: string,
    message: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const details = await this.getChangeDetails(changeId, signal);
    const changeSpec = `${details.changeNumber},${revision}`;

    const reviewInput: Record<string, unknown> = {};
    if (threadId === GERRIT_PATCHSET_THREAD_ID) {
      reviewInput["comments"] = {
        "/PATCHSET_LEVEL": [{ message, unresolved: false, is_ai: true }],
      };
    } else if (
      threadId === GERRIT_CHANGE_THREAD_ID ||
      (!threadId.startsWith(GERRIT_LINE_PREFIX) && !threadId.startsWith(GERRIT_PARENT_LINE_PREFIX))
    ) {
      reviewInput["message"] = message;
      reviewInput["is_ai"] = true;
    } else {
      const parentSide = threadId.startsWith(GERRIT_PARENT_LINE_PREFIX);
      const prefix = parentSide ? GERRIT_PARENT_LINE_PREFIX : GERRIT_LINE_PREFIX;
      const key = threadId.slice(prefix.length);
      const sep = key.lastIndexOf(":");
      const file = sep > 0 ? key.slice(0, sep) : key;
      const line = sep > 0 ? parseInt(key.slice(sep + 1), 10) || 0 : 0;
      reviewInput["comments"] = {
        [file]: [{ line, message, unresolved: false, is_ai: true, ...(parentSide ? { side: "PARENT" } : {}) }],
      };
    }

    await this.sshClient.reviewJson(changeSpec, JSON.stringify(reviewInput), signal);
    log.info({ changeId, revision, threadId }, "posted discussion reply via SSH");
  }

  // ─── Private helpers ────────────────────────────────────────────────────────

  /** Extract a numeric account ID from an SSH account object; returns -1 when unavailable. */
  private getAccountId(account: z.infer<typeof SshAccountSchema>): number {
    return account._account_id ?? -1;
  }

  /** Prefer Gerrit's numeric account id, falling back to its SSH username. */
  private getOwnerAccountId(account: z.infer<typeof SshAccountSchema>): string {
    const accountId = this.getAccountId(account);
    if (accountId >= 0) return String(accountId);
    return account.username ?? account.email ?? "";
  }
}

// ─── Merge diff helpers ───────────────────────────────────────────────────────

/** Deepen the shallow fetch until the merge parents share a base; false when they never do. */
async function deepenToMergeBase(git: GitRunner, changeRef: string): Promise<boolean> {
  for (const step of MERGE_BASE_DEEPEN_STEPS) {
    if (await hasMergeBase(git)) return true;
    if ((await git(["rev-parse", "--is-shallow-repository"])).trim() !== "true") return false;
    await git(["fetch", step, "origin", changeRef]);
  }
  return hasMergeBase(git);
}

async function hasMergeBase(git: GitRunner): Promise<boolean> {
  try {
    await git(["merge-base", "HEAD^1", "HEAD^2"]);
    return true;
  } catch {
    return false;
  }
}

/** Parse `git log --format=%H%x09%s` output. */
function parseMergedCommits(logOutput: string): ReviewMergedCommit[] {
  return logOutput
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const tab = line.indexOf("\t");
      return { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
    });
}

// ─── Diff parser ──────────────────────────────────────────────────────────────

/**
 * Parse unified diff output from `git diff` into per-file ReviewDiffFile entries.
 */
function parseDiffOutput(diffText: string): ReviewDiffFile[] {
  if (diffText.trim().length === 0) return [];

  const files: ReviewDiffFile[] = [];
  // Split on `diff --git` boundaries
  const chunks = diffText.split(/^diff --git /m).filter((c) => c.length > 0);

  for (const chunk of chunks) {
    const lines = chunk.split("\n");
    // First line: "a/path b/path"
    const headerMatch = lines[0]?.match(/^("(?:[^"\\]|\\.)*"|a\/.+?) ("(?:[^"\\]|\\.)*"|b\/.+)$/);
    if (headerMatch?.[1] === undefined || headerMatch[2] === undefined) {
      throw new Error("Cannot parse Git diff header");
    }
    const oldPath = decodeGitDiffPath(headerMatch[1]);
    const destinationPath = decodeGitDiffPath(headerMatch[2]);
    if (!oldPath.startsWith("a/") || !destinationPath.startsWith("b/")) {
      throw new Error("Cannot parse Git diff path prefixes");
    }

    const newPath = destinationPath.slice(2);
    let status: ReviewFileStatus = "modified";

    // Detect status from the diff header lines
    for (const line of lines.slice(1, 6)) {
      if (line.startsWith("new file")) { status = "added"; break; }
      if (line.startsWith("deleted file")) { status = "deleted"; break; }
      if (line.startsWith("rename from")) { status = "renamed"; break; }
    }

    // The patch is the full chunk prefixed with "diff --git "
    const patch = `diff --git ${chunk}`;
    files.push({ path: newPath, status, patch });
  }

  return files;
}

function decodeGitDiffPath(path: string): string {
  if (!path.startsWith('"')) return path;

  const body = path.slice(1, -1);
  const tokens = body.match(/\\(?:[0-3][0-7]{2}|[abfnrtv"\\])|[^\\"]+/g) ?? [];
  if (tokens.join("") !== body) throw new Error("Cannot parse Git diff path escape");

  const escapes: Readonly<Record<string, string>> = {
    a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", '"': '"', "\\": "\\",
  };
  const bytes = tokens.map((token) => {
    if (!token.startsWith("\\")) return Buffer.from(token);
    const escaped = token.slice(1);
    if (/^[0-3][0-7]{2}$/.test(escaped)) return Buffer.from([Number.parseInt(escaped, 8)]);
    const decoded = escapes[escaped];
    if (decoded === undefined) throw new Error("Cannot parse Git diff path escape");
    return Buffer.from(decoded);
  });
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes));
  } catch (cause) {
    throw new Error("Cannot parse Git diff path encoding", { cause });
  }
}

/**
 * Re-flow a raw git commit body for display.
 *
 * Git commits hard-wrap prose lines at ~72 characters using single newlines.
 * Double newlines (\n\n) separate paragraphs and are always preserved.
 * Within a prose paragraph, single newlines are joined with a space.
 * Paragraphs that contain list items (lines starting with `- `, `* `, or
 * `N. `) are kept as-is so the dashboard's renderRichText can detect them.
 */
function reflowCommitBody(body: string): string {
  return body
    .split("\n\n")
    .map((para) => {
      const lines = para.split("\n");
      const hasListItem = lines.some((l) => {
        const t = l.trimStart();
        return t.startsWith("- ") || t.startsWith("* ") || /^\d+\. /.test(t);
      });
      if (hasListItem) return para;
      return lines.join(" ").replace(/ {2,}/g, " ");
    })
    .join("\n\n");
}

/** Format an inline comment body with severity tag and optional line prefix. */
function formatCommentBody(c: InlineReviewComment): string {
  const linePrefix = c.line > 0 ? `Line ${c.line}: ` : "";
  const severity = c.severity.trim().toLowerCase();
  if (severity === "suggestion") return `${linePrefix}${c.message}`;
  const tag = severity === "error" ? "[error]" : severity === "warning" ? "[warning]" : `[${c.severity}]`;
  return `${tag} ${linePrefix}${c.message}`;
}

interface GerritCommentInput {
  line: number;
  message: string;
  unresolved: boolean;
  is_ai: true;
}

function groupCommentsByFile(comments: InlineReviewComment[]): Record<string, GerritCommentInput[]> {
  const grouped: Record<string, GerritCommentInput[]> = {};
  for (const c of comments) {
    const arr = grouped[c.file] ?? (grouped[c.file] = []);
    arr.push({
      line: c.line,
      message: formatCommentBody(c),
      unresolved: c.severity !== "suggestion",
      is_ai: true,
    });
  }
  return grouped;
}

/** True when a thread's latest comment (time-ordered input) is a human one-click closing reply. */
function isClosedByQuickReply(thread: readonly GerritDiscussionComment[]): boolean {
  const last = thread.at(-1);
  return last !== undefined && !last.isOwn && GERRIT_CLOSING_QUICK_REPLIES.has(last.message.trim());
}

function hasUnambiguousLatestTimestamp(thread: readonly GerritDiscussionComment[]): boolean {
  const last = thread.at(-1);
  return last === undefined ||
    last.timestampMs === null ||
    thread.filter((comment) => comment.timestampMs === last.timestampMs).length === 1;
}
