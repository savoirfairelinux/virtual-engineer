/**
 * GerritSshClient — shared SSH transport and protocol helper for Gerrit.
 *
 * Encapsulates all `ssh gerrit …` execution and NDJSON parsing so that
 * GerritSshConnector, GerritSshReviewProvider, and GerritVcsConnector
 * can each hold a single instance and delegate, rather than duplicating
 * the same implementation three times.
 */
import { execFile, spawn } from "node:child_process";
import { isIPv6 } from "node:net";
import { promisify } from "node:util";
import { z } from "zod";
import type { ReviewComment } from "../interfaces.js";
import { sshConnectionConfigSchema } from "../utils/sshConfig.js";
import { sshHostKeyArgs } from "../utils/sshHostKeys.js";
import { toRejectionError } from "../utils/rejection.js";
import { getLogger } from "../logger.js";

const log = getLogger("gerrit-ssh-client");
const execFileAsync = promisify(execFile);

const SSH_TIMEOUT_MS = 30_000;
const SSH_REVIEW_TIMEOUT_MS = 120_000;

// ─── Schemas ──────────────────────────────────────────────────────────────────

export const SshChangeInfoSchema = z.object({
  id: z.string().optional(),
  number: z.number(),
  status: z.enum(["NEW", "MERGED", "ABANDONED"]),
  url: z.string().optional(),
  currentPatchSet: z.object({
    number: z.number(),
    revision: z.string(),
  }).optional(),
});

export type SshChangeInfo = z.infer<typeof SshChangeInfoSchema>;

export const SshCommentSchema = z.object({
  timestamp: z.number(),
  reviewer: z.object({
    name: z.string().optional(),
    email: z.string().optional(),
    username: z.string().optional(),
  }).optional(),
  message: z.string(),
  line: z.number().optional(),
  file: z.string().optional(),
  patchSet: z.number().optional(),
});

/** A structured discussion comment surfaced for the reviewer-side reply flow. */
export interface GerritDiscussionComment {
  /** SSH username, e-mail, or display name of the author (best available). */
  author: string;
  /** True when authored by the configured SSH user (VE itself). */
  isOwn: boolean;
  /** Comment body (preamble stripped for change-level messages). */
  message: string;
  /** File path for inline comments, or null for change-level and patchset-level comments. */
  file: string | null;
  /** True when Gerrit anchored this inline comment to /PATCHSET_LEVEL. */
  patchsetLevel?: boolean;
  /** Gerrit side for inline comments; unavailable when the REST lookup fails. */
  side?: "PARENT" | "REVISION";
  /** 1-based line for inline comments, or null. */
  line: number | null;
  /** Patchset the comment belongs to (0 for change-level messages). */
  patchSet: number;
  /** Comment timestamp in epoch milliseconds, or null when only SSH data is available. */
  timestampMs: number | null;
}

/**
 * Inline comments as Gerrit's SSH query really emits them (PatchSetCommentAttribute):
 * only file, line, reviewer and message, sorted by file, patchset, side, line, then
 * write time.
 */
const SshInlineCommentSchema = SshCommentSchema.extend({ timestamp: z.number().optional() });
const RestDiscussionCommentSchema = z.object({
  side: z.enum(["PARENT", "REVISION"]).optional(),
  line: z.number().optional(),
  message: z.string(),
  updated: z.string().optional(),
  author: z.object({
    name: z.string().optional(),
    email: z.string().optional(),
    username: z.string().optional(),
  }).optional(),
});
const RestDiscussionCommentsSchema = z.record(z.string(), z.array(RestDiscussionCommentSchema));

function parseGerritTimestamp(value: string | undefined): number | null {
  if (value === undefined) return null;
  const normalized = value
    .replace(" ", "T")
    .replace(/\.(\d{3})\d+(?=Z|[+-]|$)/, ".$1");
  const withTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized)
    ? normalized
    : `${normalized}Z`;
  const timestampMs = Date.parse(withTimezone);
  return Number.isNaN(timestampMs) ? null : timestampMs;
}

/** Strip the "Patch Set N: [label]\n\n" preamble Gerrit prepends to every review message. */
export const PREAMBLE_RE = /^Patch Set \d+:[^\n]*\n\n/;
/** Strip a leading "(N comments)\n" summary line left after preamble removal. */
export const COMMENTS_SUMMARY_RE = /^\(\d+ comments?\)\n*/;
/** Gerrit system messages that never contain user-authored content. */
const SYSTEM_RE = /^(?:Uploaded patch set \d|Change has been successfully|Abandoned$|Restored$|Created a revert|Removed .+ by )/;
/**
 * CI/build-bot lifecycle notifications (e.g. Jenkins "Build Started/Successful") —
 * status noise, never code feedback. Failure states (Failed/Aborted/Unstable) are
 * deliberately excluded: they're actionable feedback the agent must fix.
 */
const CI_BUILD_RE = /\bBuild (?:Started|Successful|Abandoned|is back to normal)\b/i;
/** CI/build-bot failure notifications — actionable, but gated behind the per-project `reactToCiFailures` toggle (see feedbackProcessor.ts). */
const CI_FAILURE_RE = /\bBuild (?:Failed|Aborted|Unstable)\b/i;
/** A change message whose content is only Gerrit label votes (e.g. "Code-Review+2", "Verified+1"). */
const VOTE_ONLY_RE = /^(?:[A-Za-z][\w-]*[+-]\d+[ \t]*)+$/;
/** Leading single-line "Patch Set N:" label prefix, stripped for content classification. */
const LEAD_PATCHSET_RE = /^Patch Set \d+:\s*/;

/**
 * True when a top-level change message is a CI failure notification (e.g.
 * Jenkins "Build Failed/Aborted/Unstable"). Used to tag such comments with a
 * stable `ci-failure-` id prefix so orchestrator.ts can gate them behind the
 * per-project `reactToCiFailures` toggle, same as GitHub's `ci-run-` comments.
 */
export function isCiFailureMessage(message: string): boolean {
  const core = message.replace(LEAD_PATCHSET_RE, "").trim();
  return CI_FAILURE_RE.test(core);
}

/**
 * True when a top-level change message carries no actionable human feedback:
 * a CI lifecycle notification (Jenkins "Started/Successful") or a bare label
 * vote ("Code-Review+2"). CI *failure* notifications (Failed/Aborted/Unstable)
 * are NOT filtered here — they're real feedback, tagged via isCiFailureMessage
 * instead so callers can gate them per-project.
 *
 * Lifecycle/vote messages regenerate on every patchset, so treating them as
 * review feedback loops the agent forever (re-push → new CI message → new
 * "feedback" → re-push …) and makes VE post canned "Addressed in this
 * patchset." replies to build bots.
 */
export function isNonActionableChangeMessage(message: string): boolean {
  const core = message.replace(LEAD_PATCHSET_RE, "").trim();
  if (!core) return true;
  if (CI_BUILD_RE.test(core)) return true;
  if (VOTE_ONLY_RE.test(core)) return true;
  return false;
}

// ─── NDJSON parser ────────────────────────────────────────────────────────────

/**
 * Parse Gerrit SSH NDJSON output: one JSON object per line, trailing
 * stats line (`{"type":"stats","rowCount":N}`) is skipped.
 */
export function parseSshNdjson(raw: string): unknown[] {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown)
    .filter((entry) => (entry as Record<string, unknown>)["type"] !== "stats");
}

// ─── Config ───────────────────────────────────────────────────────────────────

export interface GerritSshConfig {
  host: string;
  port: number;
  user: string;
  /** Path to an SSH private-key file. Omit to use the system SSH agent. */
  keyPath?: string | undefined;
  /** Path to an agent identity `.pub` file for identity pinning (`-o IdentitiesOnly=yes`). Only used when `keyPath` is absent. */
  agentPubKeyPath?: string | undefined;
  knownHostsPath?: string | undefined;
}

// ─── Shared SSH host-key helper ───────────────────────────────────────────────

/**
 * Build the SSH host-key verification option flags for a given known_hosts path.
 * Enforces a configured file strictly; otherwise trusts the host key on first use
 * via the orchestrator-managed known_hosts file.
 *
 * Export: consumed by GerritStreamEventsManager, GerritVcsConnector, and
 * GerritSshReviewProvider so all SSH callers share a single source of truth.
 */
export function buildSshHostKeyOptions(knownHostsPath?: string): string[] {
  return sshHostKeyArgs(knownHostsPath);
}

export function buildGerritSshArgs(config: GerritSshConfig, options: readonly string[] = []): string[] {
  const host = sshConnectionConfigSchema.shape.sshHost.parse(config.host);
  const unbracketedHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const user = sshConnectionConfigSchema.shape.sshUser.parse(config.user);
  const port = sshConnectionConfigSchema.shape.sshPort.parse(config.port);
  const identityArgs: string[] = [];
  if (config.keyPath) {
    identityArgs.push("-i", config.keyPath, "-o", "IdentitiesOnly=yes");
  } else if (config.agentPubKeyPath) {
    identityArgs.push("-o", "IdentitiesOnly=yes", "-i", config.agentPubKeyPath);
  }
  return [
    "-p", String(port),
    ...identityArgs,
    ...buildSshHostKeyOptions(config.knownHostsPath),
    ...options,
    "-l", user,
    "--", isIPv6(unbracketedHost) ? unbracketedHost : host,
  ];
}

export function buildGerritGitSshCommand(config: GerritSshConfig): string {
  const options = buildGerritSshArgs(config).slice(0, -2);
  return `ssh ${options.map((argument) => `'${argument.replace(/'/g, `'"'"'`)}'`).join(" ")}`;
}

// ─── Client ───────────────────────────────────────────────────────────────────

/**
 * GerritSshClient — low-level SSH transport for Gerrit.
 *
 * All SSH arg construction and process spawning lives here. Consumers receive
 * typed results and never touch `child_process` directly.
 */
export class GerritSshClient {
  constructor(private readonly config: GerritSshConfig) {}

  /** Build the SSH argument list for the configured host, port, key, and known-hosts policy. */
  private buildArgs(gerritArgs: string[]): string[] {
    return [
      ...buildGerritSshArgs(this.config),
      "gerrit", ...gerritArgs,
    ];
  }

  /** Execute a Gerrit SSH command and return stdout. */
  async query(args: string[], signal?: AbortSignal): Promise<string> {
    const { stdout } = await execFileAsync("ssh", this.buildArgs(args), {
      timeout: SSH_TIMEOUT_MS,
      ...(signal !== undefined ? { signal } : {}),
    });
    return stdout;
  }

  /** Add reviewers to a change without replacing its existing reviewer list. */
  async addReviewers(changeId: string, reviewers: string[], signal?: AbortSignal): Promise<void> {
    if (reviewers.length === 0) return;
    await execFileAsync(
      "ssh",
      this.buildArgs([
        "set-reviewers",
        ...reviewers.flatMap((reviewer) => ["--add", reviewer]),
        changeId,
      ]),
      {
        timeout: SSH_TIMEOUT_MS,
        ...(signal !== undefined ? { signal } : {}),
      },
    );
  }

  /**
   * Pipe `input` to `gerrit review --json CHANGESPEC` via SSH stdin.
   *
   * Uses `spawn` (not `execFile`) so stdin is written only after the child
   * process is ready, avoiding a race where execFile closes stdin before the
   * SSH channel forwards the data to the remote gerrit command.
   */
  async reviewJson(changeSpec: string, input: string, signal?: AbortSignal): Promise<void> {
    const args = this.buildArgs(["review", "--json", changeSpec]);

    await new Promise<void>((resolve, reject) => {
      signal?.throwIfAborted();
      const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });
      let stderr = "";
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill();
        reject(toRejectionError(signal?.reason, new Error("Gerrit review aborted")));
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          child.kill();
          reject(new Error(
            `SSH review timed out after ${SSH_REVIEW_TIMEOUT_MS}ms: ssh ${args.join(" ")}`
          ));
        }
      }, SSH_REVIEW_TIMEOUT_MS);

      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        }
      });

      child.on("close", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (code === 0) {
            resolve();
          } else {
            reject(new Error(
              `gerrit review --json exited with code ${String(code)}: ${stderr.trim()}`
            ));
          }
        }
      });

      // Write JSON to stdin only after the process has spawned
      child.on("spawn", () => {
        child.stdin.end(input);
      });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Query a Gerrit change by Change-Id via SSH and return Zod-validated info.
   * Throws if the change is not found or the response fails schema validation.
   */
  async queryChange(changeId: string): Promise<SshChangeInfo> {
    const out = await this.query([
      "query", "--format", "JSON", "--current-patch-set", `change:${changeId}`,
    ]);
    const rows = parseSshNdjson(out);
    if (rows.length === 0) throw new Error(`Gerrit SSH: change not found for id=${changeId}`);
    return SshChangeInfoSchema.parse(rows[0]);
  }

  /**
   * Look up the real name/email Gerrit has registered for the account this
   * client authenticates as, by querying any one change it owns (Gerrit's SSH
   * protocol has no bare "whoami" command — the account identity only comes
   * embedded in change results). Used so VE's git commit author/committer
   * always matches the actual pushing account instead of a placeholder,
   * without needing a second credential or manual per-integration config.
   *
   * Best-effort: returns `undefined` (never throws) when the account owns no
   * changes yet, or the query/parse fails for any reason.
   */
  async queryOwnAccountIdentity(): Promise<{ name: string; email: string } | undefined> {
    try {
      const out = await this.query(["query", "--format", "JSON", "owner:self", "limit:1"]);
      const rows = parseSshNdjson(out);
      const owner = (rows[0] as { owner?: { name?: string; email?: string } } | undefined)?.owner;
      if (!owner?.email) return undefined;
      return { name: owner.name ?? owner.email, email: owner.email };
    } catch (err) {
      log.debug({ err }, "Gerrit SSH: could not resolve own account identity (owner:self)");
      return undefined;
    }
  }


  /**
   * Fetch review comments for a Gerrit change via SSH.
   *
   * Reads both `currentPatchSet.comments` (inline file comments, when present)
   * and top-level `comments` (change messages posted via Reply). SSH does not
   * expose a resolved flag, so every returned comment is treated as
   * unresolved/actionable.
   *
   * @param sincePatchset When provided, inline comments from earlier patchsets are excluded.
   * @param sshUser When provided, change messages authored by this Gerrit user are excluded (prevents VE from treating its own replies as feedback).
   */
  async getUnresolvedComments(changeId: string, sincePatchset?: number, sshUser?: string): Promise<ReviewComment[]> {
    const out = await this.query([
      "query", "--format", "JSON", "--current-patch-set", "--comments", `change:${changeId}`,
    ]);
    const rows = parseSshNdjson(out);
    if (rows.length === 0) return [];

    const result: ReviewComment[] = [];
    for (const row of rows) {
      const record = row as Record<string, unknown>;

      // ── Inline file comments from currentPatchSet ─────────────────────────
      const rawComments = (record["currentPatchSet"] as Record<string, unknown> | undefined)?.["comments"];
      if (Array.isArray(rawComments)) {
        for (const raw of rawComments) {
          const comment = SshCommentSchema.safeParse(raw);
          if (!comment.success) continue;
          const patchset = comment.data.patchSet ?? 0;
          if (sincePatchset !== undefined && patchset < sincePatchset) continue;
          result.push({
            id: `ssh-${comment.data.timestamp}-${patchset}`,
            author: comment.data.reviewer?.email ?? comment.data.reviewer?.name ?? "unknown",
            message: comment.data.message,
            reviewSystem: "gerrit",
            filePath: comment.data.file && comment.data.file !== "/PATCHSET_LEVEL" ? comment.data.file : undefined,
            line: comment.data.line,
            unresolved: true,
            patchset,
            updatedAt: new Date(comment.data.timestamp * 1000),
          });
        }
      }

      // ── Top-level change messages (review postings via Reply) ─────────────
      const rawMessages = record["comments"];
      if (Array.isArray(rawMessages)) {
        for (const raw of rawMessages) {
          const msg = SshCommentSchema.safeParse(raw);
          if (!msg.success) continue;
          if (sshUser && msg.data.reviewer?.username === sshUser) continue;
          if (SYSTEM_RE.test(msg.data.message)) continue;
          if (isNonActionableChangeMessage(msg.data.message)) continue;
          const body = msg.data.message
            .replace(PREAMBLE_RE, "")
            .replace(COMMENTS_SUMMARY_RE, "")
            .trim();
          if (!body) continue;
          result.push({
            id: `${isCiFailureMessage(msg.data.message) ? "ci-failure" : "gerrit-msg"}-${msg.data.timestamp}`,
            author: msg.data.reviewer?.email ?? msg.data.reviewer?.name ?? "unknown",
            message: body,
            reviewSystem: "gerrit",
            filePath: undefined,
            line: undefined,
            unresolved: true,
            patchset: 0,
            updatedAt: new Date(msg.data.timestamp * 1000),
          });
        }
      }
    }

    log.info({ changeId, count: result.length }, "fetched Gerrit comments via SSH");
    return result;
  }

  /**
   * Mark Gerrit review comment threads as resolved via SSH `gerrit review --json`.
   * Replies into the original thread (in_reply_to) when the target comment's UUID
   * can be resolved via an anonymous REST lookup; otherwise falls back to posting
   * a fresh resolved comment (see lookupCommentIdsForReply).
   */
  async resolveComments(changeId: string, comments: ReviewComment[]): Promise<void> {
    if (comments.length === 0) return;

    const info = await this.queryChange(changeId);
    const patchset = info.currentPatchSet?.number ?? 1;

    // Gerrit's SSH review --json input is the same ReviewInput/CommentInput schema
    // as the REST API, which does support in_reply_to. SSH's own `query --comments`
    // just never returns the comment UUID needed to target it. Read-only Gerrit
    // instances typically allow anonymous REST reads, so fetch the UUIDs that way
    // (no credentials beyond the existing SSH identity are needed) and fall back to
    // posting a fresh resolved comment if the lookup is unavailable or finds nothing.
    const replyIds = await this.lookupCommentIdsForReply(info.url, info.number, patchset);

    const commentsByFile: Record<string, Array<{ message: string; line?: number; unresolved: boolean; in_reply_to?: string; is_ai: true }>> = {};
    for (const comment of comments) {
      const key = comment.filePath ?? "/PATCHSET_LEVEL";
      if (!commentsByFile[key]) commentsByFile[key] = [];
      const inReplyTo = replyIds.get(`${key}:${comment.line ?? "file"}`);
      commentsByFile[key].push({
        message: "Addressed in this patchset.",
        ...(comment.line !== undefined ? { line: comment.line } : {}),
        unresolved: false,
        ...(inReplyTo !== undefined ? { in_reply_to: inReplyTo } : {}),
        is_ai: true,
      });
    }

    const reviewInput = JSON.stringify({ comments: commentsByFile });
    await this.reviewJson(`${info.number},${patchset}`, reviewInput);
    log.info({ changeId, count: comments.length }, "resolved Gerrit comment threads via SSH review --json");
  }

  /**
   * Best-effort anonymous REST lookup of the latest unresolved comment id per
   * file+line on the given patchset, so resolveComments can reply into the
   * existing thread (in_reply_to) instead of always starting a new one.
   * Returns an empty map on any failure — the caller degrades gracefully.
   */
  private async lookupCommentIdsForReply(
    changeUrl: string | undefined,
    changeNumber: number,
    patchset: number,
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    if (!changeUrl) return result;

    let origin: string;
    try {
      origin = new URL(changeUrl).origin;
    } catch {
      return result;
    }

    try {
      const res = await fetch(`${origin}/changes/${changeNumber}/comments`, {
        signal: AbortSignal.timeout(SSH_TIMEOUT_MS),
      });
      if (!res.ok) return result;
      // Gerrit prefixes JSON responses with a `)]}'` XSSI-protection line.
      const text = (await res.text()).replace(/^\)\]\}'/, "");
      const parsed = z.record(z.string(), z.array(z.object({
        id: z.string(),
        line: z.number().optional(),
        patch_set: z.number().optional(),
        unresolved: z.boolean().optional(),
      }))).safeParse(JSON.parse(text));
      if (!parsed.success) return result;

      for (const [file, fileComments] of Object.entries(parsed.data)) {
        for (const c of fileComments) {
          if (c.patch_set !== undefined && c.patch_set !== patchset) continue;
          if (c.unresolved === false) continue;
          // Gerrit returns comments in chronological order; last one per
          // file+line is the current head of that thread.
          result.set(`${file}:${c.line ?? "file"}`, c.id);
        }
      }
    } catch (err) {
      log.debug({ err, changeNumber }, "anonymous Gerrit REST comment lookup failed; posting a fresh comment instead");
    }
    return result;
  }

  /**
   * Fetch every review comment on a change as structured discussion entries,
   * tagging each with whether it was authored by the configured SSH user.
   *
   * Unlike `getUnresolvedComments` (which is shaped for the author-side feedback
   * loop), this returns the SSH username and keeps VE's own comments so the
   * reviewer-side reply flow can decide which threads need a response. REST
   * enriches current-revision inline comments with side and timestamp metadata;
   * SSH remains the fallback when anonymous REST reads are unavailable.
   */
  async getDiscussionComments(changeId: string, signal?: AbortSignal): Promise<GerritDiscussionComment[]> {
    const out = await this.query([
      "query", "--format", "JSON", "--current-patch-set", "--comments", `change:${changeId}`,
    ], signal);
    const rows = parseSshNdjson(out);
    const result: GerritDiscussionComment[] = [];
    for (const row of rows) {
      const record = row as Record<string, unknown>;

      const currentPatchSet = record["currentPatchSet"] as Record<string, unknown> | undefined;
      const currentPatchSetNumber = typeof currentPatchSet?.["number"] === "number" ? currentPatchSet["number"] : 0;
      const currentRevisionComments = await this.getCurrentRevisionComments(
        record["url"],
        record["number"],
        signal,
      );
      if (currentRevisionComments !== undefined) {
        for (const { file, comment } of currentRevisionComments) {
          result.push({
            author: comment.author?.username ?? comment.author?.email ?? comment.author?.name ?? "unknown",
            isOwn: comment.author?.username === this.config.user,
            message: comment.message,
            file: file !== "/PATCHSET_LEVEL" ? file : null,
            ...(file === "/PATCHSET_LEVEL" ? { patchsetLevel: true } : {}),
            ...(file !== "/PATCHSET_LEVEL" ? { side: comment.side ?? "REVISION" } : {}),
            line: comment.line ?? null,
            patchSet: currentPatchSetNumber,
            timestampMs: parseGerritTimestamp(comment.updated),
          });
        }
      } else {
        const rawComments = currentPatchSet?.["comments"];
        if (Array.isArray(rawComments)) {
          for (const raw of rawComments) {
            const c = SshInlineCommentSchema.safeParse(raw);
            if (!c.success) continue;
            result.push({
              author: c.data.reviewer?.username ?? c.data.reviewer?.email ?? c.data.reviewer?.name ?? "unknown",
              isOwn: c.data.reviewer?.username === this.config.user,
              message: c.data.message,
              file: c.data.file && c.data.file !== "/PATCHSET_LEVEL" ? c.data.file : null,
              ...(c.data.file === "/PATCHSET_LEVEL" ? { patchsetLevel: true } : {}),
              line: c.data.line ?? null,
              patchSet: c.data.patchSet ?? currentPatchSetNumber,
              timestampMs: c.data.timestamp !== undefined ? c.data.timestamp * 1000 : null,
            });
          }
        }
      }

      const rawMessages = record["comments"];
      if (Array.isArray(rawMessages)) {
        for (const raw of rawMessages) {
          const m = SshCommentSchema.safeParse(raw);
          if (!m.success) continue;
          if (SYSTEM_RE.test(m.data.message)) continue;
          const body = m.data.message
            .replace(PREAMBLE_RE, "")
            .replace(COMMENTS_SUMMARY_RE, "")
            .trim();
          if (!body) continue;
          result.push({
            author: m.data.reviewer?.username ?? m.data.reviewer?.email ?? m.data.reviewer?.name ?? "unknown",
            isOwn: m.data.reviewer?.username === this.config.user,
            message: body,
            file: null,
            line: null,
            patchSet: 0,
            timestampMs: m.data.timestamp * 1000,
          });
        }
      }
    }
    return result;
  }

  /**
   * Gerrit's SSH inline-comment output omits side and time. Read the current
   * revision's REST comments to distinguish parent-side discussions and order
   * replies; callers can still use SSH data if anonymous REST reads are denied.
   */
  private async getCurrentRevisionComments(
    changeUrl: unknown,
    changeNumber: unknown,
    signal?: AbortSignal,
  ): Promise<Array<{ file: string; comment: z.infer<typeof RestDiscussionCommentSchema> }> | undefined> {
    if (typeof changeUrl !== "string" || typeof changeNumber !== "number") return undefined;

    try {
      const change = new URL(changeUrl);
      const contextPath = change.pathname.match(/^(.*?)(?:\/c\/|\/#\/c\/)/)?.[1] ?? "";
      const requestSignal = signal === undefined
        ? AbortSignal.timeout(SSH_TIMEOUT_MS)
        : AbortSignal.any([signal, AbortSignal.timeout(SSH_TIMEOUT_MS)]);
      const response = await fetch(
        `${change.origin}${contextPath}/changes/${changeNumber}/revisions/current/comments`,
        { signal: requestSignal },
      );
      if (!response.ok) {
        log.debug({ changeNumber, status: response.status }, "Gerrit REST discussion lookup failed");
        return undefined;
      }

      const text = (await response.text()).replace(/^\)\]\}'/, "");
      const parsed = RestDiscussionCommentsSchema.safeParse(JSON.parse(text));
      if (!parsed.success) {
        log.debug({ changeNumber }, "Gerrit REST discussion response did not match the expected shape");
        return undefined;
      }

      return Object.entries(parsed.data).flatMap(([file, comments]) =>
        comments.map((comment) => ({ file, comment }))
      );
    } catch (err) {
      signal?.throwIfAborted();
      log.debug({ err, changeNumber }, "Gerrit REST discussion lookup unavailable; using SSH comment ordering");
      return undefined;
    }
  }
}
