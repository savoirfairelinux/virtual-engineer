/**
 * GitHubVcsConnector — HTTP-based clone and push for GitHub.
 *
 * Clone uses token in the remote URL; push creates or reuses a pull request
 * via the GitHub REST API. Mirrors the design of GitLabVcsConnector — VE pushes
 * a feature branch, the orchestrator looks up the URL via the PR REST endpoint.
 */

import { getLogger } from "../logger.js";
import {
  DEFAULT_GIT_COMMIT_IDENTITY,
  normalizeGitIdentityValue,
  type ExistingReview,
  type GitCommitIdentity,
  type VcsConnector,
  type VcsPushResult,
} from "./vcsConnector.js";
import { buildFeatureBranchRef } from "./branchNaming.js";
import { ReviewApiError, type ReviewChangeStatus } from "../interfaces.js";
import { redactUrls, sanitizeErrorDetail } from "../utils/redactUrl.js";
import type { GitRunner } from "./gitRunner.js";
import { NodeGitRunner } from "./nodeGitRunner.js";
import { validateHttpsCloneUrl } from "./cloneUrlValidation.js";
import { isSameRepository } from "../domain/identifiers.js";
import { z } from "zod";

const log = getLogger("github-vcs");
const pullRequestStateSchema = z.object({
  state: z.enum(["open", "closed"]),
  merged: z.boolean(),
});
const PULL_REQUEST_TEMPLATE_PATH = ".github/PULL_REQUEST_TEMPLATE.md";
const authenticatedUserSchema = z.object({
  login: z.string().trim().min(1),
  id: z.unknown().optional(),
  name: z.unknown().optional(),
  email: z.unknown().optional(),
});
const branchPullRequestsSchema = z.array(z.object({
  number: z.number().int().positive(),
  html_url: z.url(),
  state: z.enum(["open", "closed"]),
  merged_at: z.string().nullable(),
  head: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) }),
}));

export interface GitHubVcsConnectorConfig {
  /** API base URL: "https://api.github.com" or "https://ghe.example.com/api/v3" */
  apiBaseUrl: string;
  /** Web host used for git push (e.g. "github.com" or "ghe.example.com") */
  host: string;
  /** Repository owner (user or organization) */
  owner: string;
  /** Repository name */
  repo: string;
  /** OAuth or PAT token used for git push and REST API calls */
  token: string;
  /** Git author name used when the agent creates commits */
  gitAuthorName?: string | undefined;
  /** Git author email used when the agent creates commits */
  gitAuthorEmail?: string | undefined;
  /** Target branch for PR creation. Defaults to "main". */
  targetBranch?: string;
}

export function stripLegacyGitHubAuthorOverrides<T extends object>(
  config: T & { gitAuthorName?: unknown; gitAuthorEmail?: unknown },
): T & { gitAuthorName?: unknown; gitAuthorEmail?: unknown } {
  if (normalizeGitIdentityValue(config.gitAuthorEmail) !== DEFAULT_GIT_COMMIT_IDENTITY.email) return config;

  // Older integration forms saved the placeholder email without exposing it.
  const updated = { ...config };
  delete updated.gitAuthorEmail;
  if (normalizeGitIdentityValue(config.gitAuthorName) === DEFAULT_GIT_COMMIT_IDENTITY.name) {
    delete updated.gitAuthorName;
  }
  return updated;
}

export class GitHubVcsConnector implements VcsConnector {
  readonly useChangeIdContinuity = false;
  readonly reviewSystemLabel = "github" as const;

  constructor(
    private readonly config: GitHubVcsConnectorConfig,
    private readonly gitRunner: GitRunner = new NodeGitRunner()
  ) {}

  async resolveCommitIdentity(): Promise<GitCommitIdentity> {
    const overrides = stripLegacyGitHubAuthorOverrides(this.config);
    const name = normalizeGitIdentityValue(overrides.gitAuthorName);
    const email = normalizeGitIdentityValue(overrides.gitAuthorEmail);
    if (name && email) return { name, email };

    try {
      const response = await globalThis.fetch(`${this.config.apiBaseUrl.replace(/\/+$/, "")}/user`, {
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) {
        const account = authenticatedUserSchema.safeParse(await response.json());
        if (account.success) {
          const { id, login } = account.data;
          const isGitHubDotCom = new URL(this.config.apiBaseUrl).hostname === "api.github.com";
          const noreplyEmail = isGitHubDotCom && typeof id === "number" && Number.isSafeInteger(id) && id > 0
            ? `${id}+${login}@users.noreply.github.com`
            : undefined;
          return {
            name: name ?? normalizeGitIdentityValue(account.data.name) ?? login,
            email: email ?? normalizeGitIdentityValue(account.data.email) ?? noreplyEmail ?? DEFAULT_GIT_COMMIT_IDENTITY.email,
          };
        }
      }
    } catch {
      // Do not log request errors or response data; either could contain credentials.
    }

    log.warn("Could not resolve GitHub commit identity; using defaults for unset fields");
    return {
      name: name ?? DEFAULT_GIT_COMMIT_IDENTITY.name,
      email: email ?? DEFAULT_GIT_COMMIT_IDENTITY.email,
    };
  }

  buildPushSpec(_baseBranch: string, taskId: string, ticketTitle?: string | null): { ref: string; topic?: string } {
    return { ref: buildFeatureBranchRef(taskId, ticketTitle ?? null) };
  }

  /** Clone a GitHub repository via HTTPS into the target directory. */
  async clone(repoUrl: string, branch: string, targetDir: string): Promise<void> {
    validateHttpsCloneUrl(repoUrl, this.config.host, "GitHub");
    log.info(
      { repoUrl: redactUrls(repoUrl), branch, targetDir },
      "cloning repository from GitHub via HTTPS"
    );

    try {
      await this.gitRunner.run(
        ["clone", "--branch", branch, "--depth", "1", "--", repoUrl, targetDir],
        { cwd: process.cwd(), timeoutMs: 300_000 }
      );
      log.info({ targetDir }, "repository cloned successfully");
    } catch (err: unknown) {
      const error = err instanceof Error ? err : new Error(String(err));
      throw new Error(
        `Failed to clone ${sanitizeErrorDetail(repoUrl, 1000)}: ${sanitizeErrorDetail(error.message)}`
      );
    }
  }

  /**
   * Push HEAD directly without creating a new commit on the host.
   * Used when the agent has already committed inside the container.
   */
  async pushDirect(
    repoDir: string,
    ref: string,
    _topic?: string
  ): Promise<VcsPushResult> {
    const remoteUrl = (
      await this.gitRunner.run(["remote", "get-url", "origin"], { cwd: repoDir })
    ).stdout.trim();
    const authenticatedUrl = new URL(remoteUrl);
    authenticatedUrl.username = "x-access-token";
    authenticatedUrl.password = this.config.token;
    await this.gitRunner.run(
      ["remote", "set-url", "origin", authenticatedUrl.toString()],
      { cwd: repoDir }
    );

    try {
      await this.gitRunner.run(
        ["push", "-u", "--force-with-lease", "origin", `HEAD:refs/heads/${ref}`],
        { cwd: repoDir, timeoutMs: 300_000 }
      );
    } finally {
      await this.gitRunner.run(["remote", "set-url", "origin", remoteUrl], { cwd: repoDir });
    }

    const pr = await this.createOrFindPullRequest(
      repoDir,
      ref,
      this.config.targetBranch ?? "main"
    );

    return {
      changeId: String(pr.number),
      url: pr.html_url,
      status: pr.state === "closed" ? (pr.merged ? "MERGED" : "ABANDONED") : "OPEN",
    };
  }

  async getChangeStatus(changeId: string): Promise<ReviewChangeStatus> {
    const pr = pullRequestStateSchema.parse(await this.fetchPullRequest(parseInt(changeId, 10)));
    if (pr.state === "closed") return pr.merged ? "MERGED" : "ABANDONED";
    return "OPEN";
  }

  async findExistingReview(sourceBranch: string): Promise<ExistingReview | null> {
    const repoSlug = `${this.config.owner}/${this.config.repo}`;
    const url = `${this.repoApiUrl()}/pulls?state=all&head=${encodeURIComponent(
      `${this.config.owner}:${sourceBranch}`,
    )}&per_page=2`;
    const response = await globalThis.fetch(url, { headers: this.authHeaders() });
    if (!response.ok) {
      throw new ReviewApiError(response.status, url, await response.text().catch(() => ""));
    }
    const prs = branchPullRequestsSchema.parse(await response.json());
    if (prs.length > 1) throw new Error("Ambiguous pull requests from the pushed branch across target branches");
    const pr = prs[0];
    if (!pr) return null;
    // Owner/repository names are case-insensitive on GitHub; Git branch names are not.
    if (pr.head.ref !== sourceBranch || pr.head.repo === null
      || !isSameRepository(pr.head.repo.full_name, repoSlug) || !isSameRepository(pr.base.repo.full_name, repoSlug)) {
      throw new Error("Pull request does not match the bound repository and source branch");
    }
    return {
      changeId: String(pr.number),
      url: pr.html_url,
      status: pr.state === "open" ? "OPEN" : pr.merged_at !== null ? "MERGED" : "ABANDONED",
      targetBranch: pr.base.ref,
    };
  }

  // PR review comments and their resolution are read through the
  // repository-bound GitHubPullRequestReviewConnector, so this connector does
  // not implement the optional comment methods.

  // ─── Helpers ────────────────────────────────────────────────────────────────

  private repoApiUrl(): string {
    return `${this.config.apiBaseUrl}/repos/${this.config.owner}/${this.config.repo}`;
  }

  private async fetchPullRequest(prNumber: number): Promise<unknown> {
    const url = `${this.repoApiUrl()}/pulls/${prNumber}`;
    const response = await globalThis.fetch(url, {
      headers: this.authHeaders(),
    });
    if (!response.ok) {
      throw new ReviewApiError(response.status, url, await response.text().catch(() => ""));
    }
    const body: unknown = await response.json();
    return body;
  }

  private async createOrFindPullRequest(
    repoDir: string,
    head: string,
    base: string
  ): Promise<GitHubPrShape> {
    // Only reuse a PR targeting the same base branch.
    const listUrl = `${this.repoApiUrl()}/pulls?state=open&head=${encodeURIComponent(
      `${this.config.owner}:${head}`
    )}&base=${encodeURIComponent(base)}`;
    const listResponse = await globalThis.fetch(listUrl, { headers: this.authHeaders() });
    if (listResponse.ok) {
      const existing = (await listResponse.json()) as GitHubPrShape[];
      if (Array.isArray(existing) && existing.length > 0) {
        log.info({ prNumber: existing[0]!.number }, "reusing existing PR");
        return existing[0]!;
      }
    } else if (listResponse.status !== 404) {
      const errorBody = await listResponse.text().catch(() => "");
      throw new ReviewApiError(listResponse.status, listUrl, errorBody);
    }

    const { stdout: subject } = await this.gitRunner.run(["log", "-1", "--pretty=%s"], { cwd: repoDir });
    const { stdout: commitBody } = await this.gitRunner.run(["log", "-1", "--pretty=%b"], { cwd: repoDir });
    const title = subject.trim() || `[VE] Push ${head}`;
    const summary = stripTrailingCommitMetadata(commitBody);
    const template = await this.readPullRequestTemplate(repoDir, base);
    const body = template.trim() ? (summary ? `${summary}\n\n${template}` : template) : summary;

    const createUrl = `${this.repoApiUrl()}/pulls`;
    const createResponse = await globalThis.fetch(createUrl, {
      method: "POST",
      headers: { ...this.authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ title, body, head, base }),
    });

    if (!createResponse.ok) {
      const errorBody = await createResponse.text().catch(() => "");
      throw new ReviewApiError(createResponse.status, createUrl, errorBody);
    }

    const pr = (await createResponse.json()) as GitHubPrShape;
    log.info({ prNumber: pr.number, prUrl: pr.html_url }, "created pull request on GitHub");
    return pr;
  }

  private async readPullRequestTemplate(repoDir: string, base: string): Promise<string> {
    // Read the base branch's tree, never the sandbox's HEAD or worktree. Disable
    // replacement objects and transports (even if a Git object is missing).
    const options = { cwd: repoDir, env: { GIT_ALLOW_PROTOCOL: "" } };
    const { stdout: entry } = await this.gitRunner.run([
      "--no-replace-objects", "ls-tree", "--full-tree", "-z",
      `refs/remotes/origin/${base}`, "--", PULL_REQUEST_TEMPLATE_PATH,
    ], options);
    if (entry === "") return "";

    const [metadata, path] = entry.split("\t");
    const match = /^(\d{6}) (\w+) ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(metadata ?? "");
    if (!match || !match[3] || path !== `${PULL_REQUEST_TEMPLATE_PATH}\0`) {
      throw new Error("Unexpected Git tree entry for the pull request template");
    }
    // A symlink is also a blob in Git; only regular files can supply a template.
    if (match[2] !== "blob" || (match[1] !== "100644" && match[1] !== "100755")) return "";

    // Blob contents are repository data: redaction would rewrite template text
    // such as "Authorization: n/a" and swallow the lines after it.
    return (await this.gitRunner.run(
      ["--no-replace-objects", "cat-file", "blob", match[3]],
      { ...options, rawStdout: true }
    )).stdout;
  }

  private authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }
}

function stripTrailingCommitMetadata(body: string): string {
  const lines = body.split(/\r?\n/);
  while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();

  // The worker can append trailers without a paragraph break. Only strip
  // recognized metadata at the end, not the prose that precedes it.
  const isMetadata = /^(?:(?:Co-authored-by|Signed-off-by|Reviewed-by|Acked-by|Tested-by|Refs):[ \t]+\S|Change-Id:[ \t]+I[a-f0-9]+[ \t]*$|(?:GitHub|GitLab|Redmine):[ \t]+(?:#\S+|https?:\/\/\S+)[ \t]*$)/i;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    if (line.trim() === "") break;
    if (isMetadata.test(line)) lines.length = index;
    else if (!/^[ \t]/.test(line)) break;
  }
  while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
  return lines.join("\n");
}

interface GitHubPrShape {
  number: number;
  html_url: string;
  state: string;
  merged?: boolean;
}
