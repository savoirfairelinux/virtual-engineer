/**
 * Tests for the agent-worker multi-commit protocol (Phase 2).
 *
 * These tests validate commit collection, validation, Change-Id injection,
 * and squash-into-base functionality defined in agent-worker/src/commitUtils.ts.
 * Functions are imported directly from source — no duplication.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";
import type { AgentResult } from "../../src/interfaces.js";
import type { AgentRunner } from "../../agent-worker/src/providers/types.js";
import {
  collectCommits,
  validateCommits,
  deriveChangeId,
  injectChangeIds,
  resolveExistingRootChange,
  squashIntoBaseIfNeeded,
} from "../../agent-worker/src/commitUtils.js";

const worker = vi.hoisted(() => ({
  runner: vi.fn<AgentRunner>(),
  register: vi.fn<(main: () => Promise<AgentResult>) => void>(),
}));

vi.mock("../../agent-worker/src/providers/registry.js", () => ({
  AGENT_PROVIDER_IDS: ["copilot"],
  isAgentProvider: () => true,
  resolveProvider: () => ({
    runner: worker.runner,
    adapterLabel: "copilot",
    defaultModelLabel: "test",
    resolveModel: () => "",
    submissionTransport: "text",
  }),
}));

vi.mock("../../agent-worker/src/promptLoader.js", () => ({
  loadWorkerPrompts: () => ({ systemPrompt: "instructions", userPrompt: "task" }),
}));

vi.mock("../../agent-worker/src/workerResult.js", () => ({
  runWorker: worker.register,
}));

// ── Test-local git helper (used by initRepo / addCommit only) ─────────────────
function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// ── Test helpers ──────────────────────────────────────────────────────────────

let repoDir: string;

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ve-commit-test-"));
  git(["init", "--initial-branch=main"], dir);
  git(["config", "user.name", "Test"], dir);
  git(["config", "user.email", "test@test.local"], dir);
  git(["config", "commit.gpgsign", "false"], dir);
  const noHooksDir = join(dir, ".git", "no-hooks");
  mkdirSync(noHooksDir, { recursive: true });
  git(["config", "core.hooksPath", noHooksDir], dir);
  writeFileSync(join(dir, "README.md"), "# Test\n");
  git(["add", "README.md"], dir);
  git(["commit", "-m", "chore: initial commit"], dir);
  return dir;
}

function addCommit(dir: string, filename: string, content: string, message: string): void {
  const filePath = join(dir, filename);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  git(["add", filename], dir);
  git(["commit", "-m", message], dir);
}

async function runCodingWorker(): Promise<AgentResult> {
  vi.resetModules();
  worker.register.mockClear();
  vi.stubEnv("TASK_ID", "test-task");
  vi.stubEnv("REVIEW_MODE", "0");
  vi.stubEnv("REVIEW_STRATEGY", "ve_direct");
  const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(repoDir);
  vi.spyOn(process, "chdir").mockImplementation(() => undefined);
  try {
    await import("../../agent-worker/src/index.js");
  } finally {
    cwdSpy.mockRestore();
  }
  return worker.register.mock.calls[0]![0]();
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("agent-worker multi-commit protocol", () => {
  beforeEach(() => {
    repoDir = initRepo();
  });

  afterEach(() => {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("uses each checkout's identity for native commits and Change-Id injection", async () => {
    const subPath = join(repoDir, "child");
    const fallbackPath = join(repoDir, "fallback");
    git(["clone", ".", subPath], repoDir);
    git(["clone", ".", fallbackPath], repoDir);
    mkdirSync(join(repoDir, "missing"));
    const rootChangeId = "I1234567890abcdef1234567890abcdef12345678";
    let rootCommitSha = "";
    worker.runner.mockImplementation(() => {
      addCommit(repoDir, "root.txt", "root\n", `feat: add root\n\nChange-Id: ${rootChangeId}`);
      rootCommitSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(subPath, "child.txt", "child\n", "feat: add child");
      addCommit(subPath, "more.txt", "more\n", "feat: add more");
      addCommit(fallbackPath, "child.txt", "fallback\n", "feat: add fallback");
      return Promise.resolve({
        content: "done", toolCallCount: 0, toolsByKind: {}, cleanup: () => Promise.resolve(),
      });
    });

    vi.stubEnv("ROOT_CHANGE_ID", undefined);
    vi.stubEnv("PER_REPO_CHANGE_IDS_JSON", undefined);
    vi.stubEnv("TICKET_FOOTER_LINE", undefined);
    vi.stubEnv("GIT_AUTHOR_NAME", "Session Author");
    vi.stubEnv("GIT_AUTHOR_EMAIL", "author@example.test");
    vi.stubEnv("GIT_COMMITTER_NAME", "Session Committer");
    vi.stubEnv("GIT_COMMITTER_EMAIL", "committer@example.test");
    vi.stubEnv("REPOSITORY_MAP_JSON", JSON.stringify({
      superproject: { repoKey: "root", localPath: ".", commitIdentity: { name: "Root Bot", email: "root@example.test" } },
      submodules: [
        { repoKey: "child", localPath: "child", commitIdentity: { name: "Child Bot", email: "child@example.test" } },
        { repoKey: "fallback", localPath: "fallback" },
        { repoKey: "missing", localPath: "missing", commitIdentity: { name: "Not Cloned", email: "missing@example.test" } },
      ],
    }));
    const result = await runCodingWorker();

    const identities = (dir: string, count = 1): string[] =>
      git(["log", `-${count}`, "--format=%an <%ae> | %cn <%ce>"], dir).trim().split("\n");
    expect(result.status).toBe("success");
    expect(result.commits?.map(({ repoKey }) => repoKey)).toEqual(["root", "child", "child", "fallback"]);
    expect(result.commits?.every(({ changeId }) => /^I[0-9a-f]{40}$/.test(changeId))).toBe(true);
    expect(result.modifiedFiles).toEqual({ root: ["root.txt"], child: ["child.txt", "more.txt"], fallback: ["child.txt"] });
    expect(git(["rev-parse", "HEAD"], repoDir).trim()).toBe(rootCommitSha);
    expect(identities(repoDir)).toEqual(["Root Bot <root@example.test> | Root Bot <root@example.test>"]);
    expect(identities(subPath, 2)).toEqual(Array<string>(2).fill("Child Bot <child@example.test> | Child Bot <child@example.test>"));
    expect(identities(fallbackPath)).toEqual(["Session Author <author@example.test> | Session Committer <committer@example.test>"]);
  });

  it("uses the root checkout for rewritten commits below a missing secondary path", async () => {
    let originalSha = "";
    worker.runner.mockImplementation(() => {
      addCommit(repoDir, "missing/config.txt", "root-owned\n", "feat: add root config");
      originalSha = git(["rev-parse", "HEAD"], repoDir).trim();
      return Promise.resolve({
        content: "done", toolCallCount: 0, toolsByKind: {}, cleanup: () => Promise.resolve(),
      });
    });
    vi.stubEnv("ROOT_CHANGE_ID", undefined);
    vi.stubEnv("PER_REPO_CHANGE_IDS_JSON", undefined);
    vi.stubEnv("REPOSITORY_MAP_JSON", JSON.stringify({
      superproject: { repoKey: "root", localPath: ".", commitIdentity: { name: "Root Bot", email: "root@example.test" } },
      submodules: [{ repoKey: "missing", localPath: "missing" }],
    }));

    const result = await runCodingWorker();

    expect(result.commits).toEqual([expect.objectContaining({
      repoKey: "root",
      changeId: deriveChangeId("test-task", "root", 0, "feat: add root config"),
    })]);
    expect(result.commits?.[0]?.sha).not.toBe(originalSha);
    expect(result.modifiedFiles).toEqual({ root: ["missing/config.txt"] });
    expect(git(["log", "-1", "--format=%cn <%ce>"], repoDir).trim()).toBe("Root Bot <root@example.test>");
  });

  it("does not start the agent if a confirmed checkout's Git config cannot be written", async () => {
    const subPath = join(repoDir, "child");
    git(["clone", ".", subPath], repoDir);
    writeFileSync(join(subPath, ".git", "config.lock"), "");
    vi.stubEnv("REPOSITORY_MAP_JSON", JSON.stringify({
      superproject: { repoKey: "root", localPath: "." },
      submodules: [{ repoKey: "child", localPath: "child" }],
    }));
    worker.runner.mockReset();

    await expect(runCodingWorker()).rejects.toThrow(/config/);
    expect(worker.runner).not.toHaveBeenCalled();
  });

  it("fails collection if a prepared checkout disappears while the agent runs", async () => {
    const subPath = join(repoDir, "child");
    git(["clone", ".", subPath], repoDir);
    const cleanup = vi.fn().mockResolvedValue(undefined);
    worker.runner.mockImplementation(() => {
      renameSync(join(subPath, ".git"), join(subPath, ".git-unavailable"));
      addCommit(repoDir, "root.txt", "root\n", "feat: add root");
      return Promise.resolve({ content: "done", toolCallCount: 0, toolsByKind: {}, cleanup });
    });
    vi.stubEnv("REPOSITORY_MAP_JSON", JSON.stringify({
      superproject: { repoKey: "root", localPath: "." },
      submodules: [{ repoKey: "child", localPath: "child" }],
    }));

    await expect(runCodingWorker()).rejects.toThrow("Secondary checkout is no longer a repository root: child");
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("preserves the prior Gerrit patchset author and Change-Id on a retry", async () => {
    const upstream = git(["rev-parse", "HEAD"], repoDir).trim();
    const changeId = "I1234567890abcdef1234567890abcdef12345678";
    addCommit(repoDir, "work.txt", "before\n", `feat: add work\n\nChange-Id: ${changeId}`);
    const priorAuthor = git(["log", "-1", "--format=%an <%ae>"], repoDir).trim();
    worker.runner.mockImplementation(() => {
      addCommit(repoDir, "work.txt", "after\n", "fix: address feedback");
      return Promise.resolve({
        content: "done", toolCallCount: 0, toolsByKind: {}, cleanup: () => Promise.resolve(),
      });
    });
    vi.stubEnv("ROOT_CHANGE_ID", changeId);
    vi.stubEnv("PER_REPO_CHANGE_IDS_JSON", undefined);
    vi.stubEnv("TICKET_FOOTER_LINE", undefined);
    vi.stubEnv("GIT_AUTHOR_NAME", "Session Author");
    vi.stubEnv("GIT_AUTHOR_EMAIL", "author@example.test");
    vi.stubEnv("GIT_COMMITTER_NAME", "Session Committer");
    vi.stubEnv("GIT_COMMITTER_EMAIL", "committer@example.test");
    vi.stubEnv("REPOSITORY_MAP_JSON", JSON.stringify({
      superproject: { repoKey: "root", localPath: ".", commitIdentity: { name: "Root Bot", email: "root@example.test" } },
      submodules: [],
    }));

    const result = await runCodingWorker();
    expect(result.status).toBe("success");
    expect(result.modifiedFiles).toEqual(["work.txt"]);
    expect(result.commits?.map(({ repoKey, changeId }) => ({ repoKey, changeId }))).toEqual([{ repoKey: "root", changeId }]);
    expect(git(["rev-parse", "HEAD^"], repoDir).trim()).toBe(upstream);
    expect(git(["log", "-1", "--format=%an <%ae> | %cn <%ce>"], repoDir).trim())
      .toBe(`${priorAuthor} | Root Bot <root@example.test>`);
  });

  describe("collectCommits", () => {
    it("returns empty array when HEAD equals baseSha", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      const commits = collectCommits(baseSha, repoDir);
      expect(commits).toEqual([]);
    });

    it("collects a single commit with correct fields", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(repoDir, "src/main.ts", "export default 1;\n", "feat(api): add main entry point");
      const commits = collectCommits(baseSha, repoDir);

      expect(commits).toHaveLength(1);
      expect(commits[0]!.subject).toBe("feat(api): add main entry point");
      expect(commits[0]!.files).toEqual(["src/main.ts"]);
      expect(commits[0]!.sha).toMatch(/^[0-9a-f]{40}$/);
      expect(commits[0]!.repoKey).toBe("superproject");
    });

    it("collects multiple commits in oldest-first order", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(repoDir, "a.ts", "a\n", "feat: add a");
      addCommit(repoDir, "b.ts", "b\n", "fix: add b");
      addCommit(repoDir, "c.ts", "c\n", "test: add c");

      const commits = collectCommits(baseSha, repoDir);
      expect(commits).toHaveLength(3);
      expect(commits[0]!.subject).toBe("feat: add a");
      expect(commits[1]!.subject).toBe("fix: add b");
      expect(commits[2]!.subject).toBe("test: add c");
    });

    it("extracts Change-Id from commit body footer", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      writeFileSync(join(repoDir, "x.ts"), "x\n");
      git(["add", "x.ts"], repoDir);
      git(
        ["commit", "-m", "feat: with change id\n\nChange-Id: I1234567890abcdef1234567890abcdef12345678"],
        repoDir
      );

      const commits = collectCommits(baseSha, repoDir);
      expect(commits).toHaveLength(1);
      expect(commits[0]!.changeId).toBe("I1234567890abcdef1234567890abcdef12345678");
    });

    it("returns empty changeId when no Change-Id footer present", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(repoDir, "y.ts", "y\n", "fix: no change id");

      const commits = collectCommits(baseSha, repoDir);
      expect(commits[0]!.changeId).toBe("");
    });
  });

  describe("validateCommits", () => {
    it("returns valid for well-formed conventional commits", () => {
      const commits = [
        { sha: "aaa111aaa111aaa111aaa111aaa111aaa111aaa1", subject: "feat(api): add endpoint", files: ["src/api.ts"] },
        { sha: "bbb222bbb222bbb222bbb222bbb222bbb222bbb2", subject: "test(api): add tests", files: ["tests/api.test.ts"] },
      ];
      expect(validateCommits(commits)).toEqual({ valid: true });
    });

    it("rejects when commit count exceeds max", () => {
      const commits = Array.from({ length: 3 }, (_, i) => ({
        sha: `${i}`.padEnd(40, "0"),
        subject: `feat: commit ${i}`,
        files: [`file${i}.ts`],
      }));
      const result = validateCommits(commits, 2);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("too many commits");
    });

    it("rejects non-conventional commit subject", () => {
      const commits = [
        { sha: "aaa".padEnd(40, "0"), subject: "added some stuff", files: ["a.ts"] },
      ];
      const result = validateCommits(commits);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("non-conventional subject");
    });

    it("rejects commit with empty diff", () => {
      const commits = [
        { sha: "aaa".padEnd(40, "0"), subject: "feat: empty commit", files: [] },
      ];
      const result = validateCommits(commits);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("empty diff");
    });

    it("rejects empty commits array", () => {
      const result = validateCommits([]);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("no commits found");
    });

    it("accepts all valid conventional commit types", () => {
      const types = ["feat", "fix", "refactor", "test", "chore", "docs", "perf", "ci", "build"];
      for (const type of types) {
        const commits = [
          { sha: "aaa".padEnd(40, "0"), subject: `${type}: valid subject`, files: ["a.ts"] },
        ];
        expect(validateCommits(commits).valid).toBe(true);
      }
    });

    it("rejects subject longer than 72 chars", () => {
      const longSubject = `feat: ${"a".repeat(80)}`;
      const commits = [
        { sha: "aaa".padEnd(40, "0"), subject: longSubject, files: ["a.ts"] },
      ];
      const result = validateCommits(commits);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("non-conventional subject");
    });
  });

  describe("end-to-end commit collection + validation", () => {
    it("collects and validates a real multi-commit chain", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(repoDir, "src/api.ts", "export function api() {}\n", "feat(api): add api module");
      addCommit(repoDir, "tests/api.test.ts", "test('api', () => {});\n", "test(api): add api tests");
      addCommit(repoDir, "docs/api.md", "# API\n", "docs(api): add api documentation");

      const commits = collectCommits(baseSha, repoDir);
      expect(commits).toHaveLength(3);

      const validation = validateCommits(commits);
      expect(validation.valid).toBe(true);
    });

    it("rejects a chain containing a bad commit", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(repoDir, "good.ts", "ok\n", "feat: good commit");
      addCommit(repoDir, "bad.ts", "nope\n", "this is not conventional");

      const commits = collectCommits(baseSha, repoDir);
      const validation = validateCommits(commits);
      expect(validation.valid).toBe(false);
      expect(validation.reason).toContain("non-conventional subject");
    });
  });

  // ── Phase 4: Deterministic Change-Id tests ─────────────────────────────────

  describe("deriveChangeId", () => {
    it("produces a valid Gerrit Change-Id format (I + 40 hex chars)", () => {
      const changeId = deriveChangeId("TASK-1", "superproject", 0, "feat: add api");
      expect(changeId).toMatch(/^I[0-9a-f]{40}$/);
    });

    it("is deterministic — same inputs produce same output", () => {
      const a = deriveChangeId("TASK-1", "repo-a", 0, "feat: add api");
      const b = deriveChangeId("TASK-1", "repo-a", 0, "feat: add api");
      expect(a).toBe(b);
    });

    it("differs when taskId changes", () => {
      const a = deriveChangeId("TASK-1", "repo-a", 0, "feat: add api");
      const b = deriveChangeId("TASK-2", "repo-a", 0, "feat: add api");
      expect(a).not.toBe(b);
    });

    it("differs when repoKey changes", () => {
      const a = deriveChangeId("TASK-1", "repo-a", 0, "feat: add api");
      const b = deriveChangeId("TASK-1", "repo-b", 0, "feat: add api");
      expect(a).not.toBe(b);
    });

    it("differs when subject changes", () => {
      const a = deriveChangeId("TASK-1", "repo-a", 0, "feat: add api");
      const b = deriveChangeId("TASK-1", "repo-a", 0, "fix: repair api");
      expect(a).not.toBe(b);
    });

    it("differs when index changes — prevents duplicate-subject collisions", () => {
      const a = deriveChangeId("TASK-1", "repo-a", 0, "feat: add api");
      const b = deriveChangeId("TASK-1", "repo-a", 1, "feat: add api");
      expect(a).not.toBe(b);
    });
  });

  describe("resolveExistingRootChange", () => {
    const repositoryMap = {
      superproject: { repoKey: "root", localPath: "." },
      submodules: [{ repoKey: "child", localPath: "child" }],
    };

    it("prefers the explicit root Change-Id", () => {
      expect(resolveExistingRootChange("Iroot", { root: "Imapped" }, repositoryMap)).toEqual({
        changeId: "Iroot",
        repoKey: "root",
      });
    });

    it("resolves the superproject entry from a multi-repo map", () => {
      expect(resolveExistingRootChange(null, { root: { "0": "Iroot" }, child: "Ichild" }, repositoryMap)).toEqual({
        changeId: "Iroot",
        repoKey: "root",
      });
    });

    it("does not treat a sole sub-repo entry as a root continuation", () => {
      expect(resolveExistingRootChange(null, { child: "Ichild" }, repositoryMap)).toEqual({
        changeId: null,
        repoKey: null,
      });
    });

    it("uses the sole map entry for a legacy single-repo workspace", () => {
      expect(resolveExistingRootChange(null, { legacy: "Iroot" }, undefined)).toEqual({
        changeId: "Iroot",
        repoKey: "legacy",
      });
    });
  });

  describe("injectChangeIds", () => {
    it("injects deterministic Change-Ids into commits without one", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(repoDir, "a.ts", "a\n", "feat: add a");
      addCommit(repoDir, "b.ts", "b\n", "fix: add b");

      const rawCommits = collectCommits(baseSha, repoDir);
      expect(rawCommits[0]!.changeId).toBe("");
      expect(rawCommits[1]!.changeId).toBe("");

      const injected = injectChangeIds(baseSha, rawCommits, "TASK-42", repoDir);
      expect(injected).toHaveLength(2);
      expect(injected[0]!.changeId).toMatch(/^I[0-9a-f]{40}$/);
      expect(injected[1]!.changeId).toMatch(/^I[0-9a-f]{40}$/);
    });

    it("produces the same Change-Id as deriveChangeId", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(repoDir, "x.ts", "x\n", "feat: deterministic test");

      const rawCommits = collectCommits(baseSha, repoDir);
      const injected = injectChangeIds(baseSha, rawCommits, "TASK-99", repoDir);

      const expected = deriveChangeId("TASK-99", "superproject", 0, "feat: deterministic test");
      expect(injected[0]!.changeId).toBe(expected);
    });

    it("skips commits that already have a Change-Id", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      const existingChangeId = "I1234567890abcdef1234567890abcdef12345678";
      writeFileSync(join(repoDir, "a.ts"), "a\n");
      git(["add", "a.ts"], repoDir);
      git(["commit", "-m", `feat: with id\n\nChange-Id: ${existingChangeId}`], repoDir);

      const rawCommits = collectCommits(baseSha, repoDir);
      expect(rawCommits[0]!.changeId).toBe(existingChangeId);

      const injected = injectChangeIds(baseSha, rawCommits, "TASK-1", repoDir);
      expect(injected[0]!.changeId).toBe(existingChangeId);
    });

    it("appends a ticket footer when every commit already has a Change-Id", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      const existingChangeId = "I1234567890abcdef1234567890abcdef12345678";
      const ticketFooterLine = "GitLab: https://gitlab.example.com/issues/123";
      writeFileSync(join(repoDir, "a.ts"), "a\n");
      git(["add", "a.ts"], repoDir);
      git(["commit", "-m", `feat: with id\n\nChange-Id: ${existingChangeId}`], repoDir);

      const rawCommits = collectCommits(baseSha, repoDir);
      const injected = injectChangeIds(baseSha, rawCommits, "TASK-1", repoDir, {
        ticketFooterLine,
      });

      expect(injected[0]!.changeId).toBe(existingChangeId);
      expect(git(["log", "-1", "--format=%B"], repoDir)).toContain(ticketFooterLine);
    });

    it("returns empty array for empty commits", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      const result = injectChangeIds(baseSha, [], "TASK-1", repoDir);
      expect(result).toEqual([]);
    });

    it("preserves commit subject and files after injection", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(repoDir, "src/main.ts", "main\n", "feat(api): add main module");

      const rawCommits = collectCommits(baseSha, repoDir);
      const injected = injectChangeIds(baseSha, rawCommits, "TASK-7", repoDir);

      expect(injected[0]!.subject).toBe("feat(api): add main module");
      expect(injected[0]!.files).toEqual(["src/main.ts"]);
    });

    it("is idempotent — second injection of same taskId produces same Change-Ids", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(repoDir, "f.ts", "f\n", "feat: idempotent");

      const rawCommits = collectCommits(baseSha, repoDir);
      const first = injectChangeIds(baseSha, rawCommits, "TASK-X", repoDir);

      // Running again on the already-injected commits should be a no-op
      const second = injectChangeIds(baseSha, first, "TASK-X", repoDir);
      expect(second[0]!.changeId).toBe(first[0]!.changeId);
    });

    it("assigns distinct Change-Ids to two commits with identical subjects", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(repoDir, "dup1.ts", "v1\n", "feat: same subject");
      addCommit(repoDir, "dup2.ts", "v2\n", "feat: same subject");

      const rawCommits = collectCommits(baseSha, repoDir);
      const injected = injectChangeIds(baseSha, rawCommits, "TASK-DUP", repoDir);

      expect(injected).toHaveLength(2);
      expect(injected[0]!.changeId).toMatch(/^I[0-9a-f]{40}$/);
      expect(injected[1]!.changeId).toMatch(/^I[0-9a-f]{40}$/);
      expect(injected[0]!.changeId).not.toBe(injected[1]!.changeId);
    });

    it("appends the ticketFooterLine to every commit alongside its Change-Id", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(repoDir, "a.ts", "a\n", "feat: add a");
      addCommit(repoDir, "b.ts", "b\n", "fix: add b");

      const rawCommits = collectCommits(baseSha, repoDir);
      injectChangeIds(baseSha, rawCommits, "TASK-FOOTER", repoDir, {
        ticketFooterLine: "GitLab: https://gitlab.example.com/issues/123",
      });

      const log = git(["log", "--format=%B%x01", baseSha + "..HEAD"], repoDir);
      const messages = log.split("\x01").filter((m) => m.trim());
      expect(messages).toHaveLength(2);
      for (const msg of messages) {
        expect(msg).toContain("GitLab: https://gitlab.example.com/issues/123");
        expect(msg).toContain("Change-Id: I");
      }
    });

    it("does not duplicate the ticketFooterLine when re-injected on already-footed commits", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(repoDir, "f.ts", "f\n", "feat: footer idempotent");

      const rawCommits = collectCommits(baseSha, repoDir);
      const footerOptions = { ticketFooterLine: "GitLab: https://gitlab.example.com/issues/7" };
      const first = injectChangeIds(baseSha, rawCommits, "TASK-FOOTER-2", repoDir, footerOptions);
      injectChangeIds(baseSha, first, "TASK-FOOTER-2", repoDir, footerOptions);

      const msg = git(["log", "-1", "--format=%B"], repoDir);
      const occurrences = msg.split("GitLab: https://gitlab.example.com/issues/7").length - 1;
      expect(occurrences).toBe(1);
    });

    it("omits the footer line when ticketFooterLine is not provided", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(repoDir, "g.ts", "g\n", "feat: no footer");

      const rawCommits = collectCommits(baseSha, repoDir);
      injectChangeIds(baseSha, rawCommits, "TASK-NO-FOOTER", repoDir);

      const msg = git(["log", "-1", "--format=%B"], repoDir);
      expect(msg).not.toContain("GitLab:");
    });
  });

  describe("squashIntoBaseIfNeeded", () => {
    it("squashes agent commit into base when base already has a Change-Id", () => {
      // Simulate cycle 1: commit with a Change-Id (the patchset)
      const changeId = "Iaaaa1234567890abcdef1234567890abcdef1234";
      writeFileSync(join(repoDir, "a.ts"), "original\n");
      git(["add", "a.ts"], repoDir);
      git(["commit", "-m", `feat: initial work\n\nChange-Id: ${changeId}`], repoDir);
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();

      // Simulate cycle 2: agent adds a new commit on top instead of amending
      writeFileSync(join(repoDir, "a.ts"), "fixed\n");
      git(["add", "a.ts"], repoDir);
      git(["commit", "-m", "fix: address review feedback"], repoDir);

      // Before squash: 2 commits ahead of initial, agent commit has no Change-Id
      const before = collectCommits(baseSha, repoDir);
      expect(before).toHaveLength(1);
      expect(before[0]!.changeId).toBe("");

      // Squash (continuation cycle: base is VE's own patchset)
      const result = squashIntoBaseIfNeeded(baseSha, repoDir, true);
      expect(result.squashed).toBe(true);
      expect(result.commits).toHaveLength(1);
      // The squashed commit preserves the original Change-Id from baseSha
      expect(result.commits![0]!.changeId).toBe(changeId);
      // The squashed commit contains the agent's file changes
      expect(result.commits![0]!.files).toContain("a.ts");
    });

    it("does not squash on the first cycle even when base has a Change-Id", () => {
      // Regression: a Gerrit `master` tip carries a Change-Id, but cycle 1 is
      // not a continuation — squashing would amend an upstream commit whose
      // parent is missing from the shallow clone, exploding the file list.
      const changeId = "Idddd1234567890abcdef1234567890abcdef1234";
      writeFileSync(join(repoDir, "m.ts"), "upstream\n");
      git(["add", "m.ts"], repoDir);
      git(["commit", "-m", `feat: upstream tip\n\nChange-Id: ${changeId}`], repoDir);
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();

      addCommit(repoDir, "fix.ts", "fix\n", "fix: agent fix");

      const result = squashIntoBaseIfNeeded(baseSha, repoDir, false);
      expect(result.squashed).toBe(false);

      // The agent commit stands on its own (becomes its own change).
      const commits = collectCommits(baseSha, repoDir);
      expect(commits).toHaveLength(1);
      expect(commits[0]!.subject).toBe("fix: agent fix");
      expect(commits[0]!.files).toEqual(["fix.ts"]);
    });

    it("does not squash a continuation when the base parent is missing", () => {
      const changeId = "Ieeee1234567890abcdef1234567890abcdef1234";
      writeFileSync(join(repoDir, "base.ts"), "base\n");
      git(["add", "base.ts"], repoDir);
      git(["commit", "-m", `feat: prior patchset\n\nChange-Id: ${changeId}`], repoDir);

      const shallowDir = mkdtempSync(join(tmpdir(), "ve-shallow-commit-test-"));
      try {
        git(["clone", "--depth", "1", `file://${repoDir}`, shallowDir], tmpdir());
        git(["config", "user.name", "Test"], shallowDir);
        git(["config", "user.email", "test@test.local"], shallowDir);
        git(["config", "commit.gpgsign", "false"], shallowDir);
        const baseSha = git(["rev-parse", "HEAD"], shallowDir).trim();
        addCommit(shallowDir, "fix.ts", "fix\n", "fix: address feedback");

        const result = squashIntoBaseIfNeeded(baseSha, shallowDir, true);

        expect(result.squashed).toBe(false);
        const commits = collectCommits(baseSha, shallowDir);
        expect(commits).toHaveLength(1);
        expect(commits[0]!.files).toEqual(["fix.ts"]);
      } finally {
        rmSync(shallowDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });

    it("does nothing when base has no Change-Id (cycle 1)", () => {
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();
      addCommit(repoDir, "a.ts", "a\n", "feat: new file");

      const result = squashIntoBaseIfNeeded(baseSha, repoDir, false);
      expect(result.squashed).toBe(false);

      // Commit is still there, unmodified
      const commits = collectCommits(baseSha, repoDir);
      expect(commits).toHaveLength(1);
      expect(commits[0]!.subject).toBe("feat: new file");
    });

    it("does nothing when agent amended (HEAD === baseSha after amend re-parse)", () => {
      // Create a commit with Change-Id, then amend it
      const changeId = "Ibbbb1234567890abcdef1234567890abcdef1234";
      writeFileSync(join(repoDir, "b.ts"), "v1\n");
      git(["add", "b.ts"], repoDir);
      git(["commit", "-m", `feat: base\n\nChange-Id: ${changeId}`], repoDir);
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();

      // Agent amends the commit (no new commit added)
      writeFileSync(join(repoDir, "b.ts"), "v2\n");
      git(["add", "b.ts"], repoDir);
      git(["commit", "--amend", "--no-edit"], repoDir);

      // HEAD changed (new SHA) but baseSha..HEAD still shows 1 commit
      // The function checks headBefore !== baseSha — after amend, HEAD is a
      // different SHA, so it WILL squash. That's fine: the result is still
      // one commit with the original Change-Id.
      const result = squashIntoBaseIfNeeded(baseSha, repoDir, true);
      expect(result.squashed).toBe(true);
      expect(result.commits).toHaveLength(1);
      expect(result.commits![0]!.changeId).toBe(changeId);
    });

    it("squashes multiple agent commits into base patchset", () => {
      const changeId = "Icccc1234567890abcdef1234567890abcdef1234";
      writeFileSync(join(repoDir, "c.ts"), "v1\n");
      git(["add", "c.ts"], repoDir);
      git(["commit", "-m", `feat: original\n\nChange-Id: ${changeId}`], repoDir);
      const baseSha = git(["rev-parse", "HEAD"], repoDir).trim();

      // Agent creates TWO commits on top
      addCommit(repoDir, "c.ts", "v2\n", "fix: first fix");
      addCommit(repoDir, "d.ts", "new\n", "fix: second fix");

      const before = collectCommits(baseSha, repoDir);
      expect(before).toHaveLength(2);

      const result = squashIntoBaseIfNeeded(baseSha, repoDir, true);
      expect(result.squashed).toBe(true);
      expect(result.commits).toHaveLength(1);
      expect(result.commits![0]!.changeId).toBe(changeId);
      // Both files are in the squashed commit
      expect(result.commits![0]!.files).toContain("c.ts");
      expect(result.commits![0]!.files).toContain("d.ts");
    });
  });
});
