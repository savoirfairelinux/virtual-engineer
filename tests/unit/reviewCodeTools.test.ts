import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { repositoryPath, runGitTool, ToolInputError } from "../../agent-worker/src/gitHistoryTools.js";
import { parseReviewCodeTools, prepareReviewCodeTools } from "../../agent-worker/src/reviewCodeTools.js";

describe("parseReviewCodeTools", () => {
  it("reads a comma-separated list and drops duplicates", () => {
    expect(parseReviewCodeTools(" git_history,code_graph,git_history ")).toEqual(["git_history", "code_graph"]);
    expect(parseReviewCodeTools(undefined)).toEqual([]);
  });

  it("rejects unknown tools", () => {
    expect(() => parseReviewCodeTools("git_history,shell")).toThrow(/Unknown review code tool "shell"/);
  });
});

describe("prepareReviewCodeTools", () => {
  it("prepares nothing for providers that cannot register tool servers", async () => {
    const events: Array<[string, Record<string, unknown>]> = [];
    const prepared = await prepareReviewCodeTools(
      ["code_graph", "git_history"],
      "/repo",
      (event, data) => { events.push([event, data]); },
      { registerServers: false, targetBranch: "main" },
    );
    expect(prepared).toEqual({ servers: [], promptSection: "" });
    expect(events).toEqual([
      ["review.code_tool_unsupported", { tool: "code_graph" }],
      ["review.code_tool_unsupported", { tool: "git_history" }],
    ]);
  });

  it("registers the Git history server with only its read-only tools", async () => {
    const prepared = await prepareReviewCodeTools(
      ["git_history"],
      "/repo",
      () => undefined,
      { registerServers: true, targetBranch: "main" },
    );
    expect(prepared.servers).toEqual([expect.objectContaining({
      name: "ve-git-history",
      tools: ["git_log", "git_show", "git_blame", "git_search_history"],
    })]);
    expect(prepared.servers[0]?.env).toEqual(expect.objectContaining({
      VE_REPO_PATH: "/repo",
      VE_REVIEW_TARGET_BRANCH: "main",
    }));
    expect(prepared.promptSection).toContain("`git_log`");
    expect(prepared.promptSection).not.toContain("codegraph_explore");
  });

  it("leaves out a code graph that fails to index", async () => {
    const events: string[] = [];
    const prepared = await prepareReviewCodeTools(
      ["code_graph"],
      mkdtempSync(join(tmpdir(), "ve-no-codegraph-")),
      (event) => { events.push(event); },
      { registerServers: true, targetBranch: "main" },
    );
    expect(prepared).toEqual({ servers: [], promptSection: "" });
    expect(events).toEqual(["review.code_tool_failed"]);
  });
});

describe("git history tools", () => {
  let repo: string;
  let outside: string;
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "ve-git-history-"));
    outside = mkdtempSync(join(tmpdir(), "ve-git-history-outside-"));
    git("init", "-q");
    git("config", "user.email", "dev@example.com");
    git("config", "user.name", "Dev");
    writeFileSync(join(repo, "a.txt"), "first line\n");
    git("add", ".");
    git("commit", "-qm", "add a");
    writeFileSync(join(repo, "a.txt"), "first line\nmagicConstant\n");
    git("commit", "-qam", "introduce magicConstant");
    symlinkSync("a.txt", join(repo, "link.txt"));
    git("add", "link.txt");
    git("commit", "-qm", "add tracked symlink");
    symlinkSync(outside, join(repo, "escape"));
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("lists, shows, blames and searches history", async () => {
    expect(await runGitTool(repo, "git_log", { path: "a.txt", max_count: 1 })).toContain("introduce magicConstant");
    expect(await runGitTool(repo, "git_show", { commit: "HEAD~1" })).toContain("introduce magicConstant");
    expect(await runGitTool(repo, "git_blame", { path: "a.txt", start_line: 2, end_line: 2 })).toContain("magicConstant");
    const search = await runGitTool(repo, "git_search_history", { text: "magicConstant" });
    expect(search).toContain("introduce magicConstant");
    expect(search).not.toContain("add a");
  });

  it.each([
    [{ commit: "--output=/tmp/x" }, /commit must be/],
    [{ commit: "HEAD", path: "../etc/passwd" }, /No such path|outside the repository/],
    [{ commit: "HEAD", path: "escape" }, /outside the repository/],
  ])("rejects unsafe git_show input %j", async (args, message) => {
    await expect(runGitTool(repo, "git_show", args)).rejects.toThrow(message);
  });

  it("uses the retained target-branch ref for log, blame, and text search", async () => {
    const targetRepo = mkdtempSync(join(tmpdir(), "ve-target-history-"));
    const gitAt = (...args: string[]) => execFileSync("git", args, { cwd: targetRepo, encoding: "utf8" });
    try {
      gitAt("init", "-q", "-b", "main");
      gitAt("config", "user.email", "dev@example.com");
      gitAt("config", "user.name", "Dev");
      writeFileSync(join(targetRepo, "a.txt"), "base line\n");
      gitAt("add", ".");
      gitAt("commit", "-qm", "base commit");
      writeFileSync(join(targetRepo, "a.txt"), "base line\ntarget branch line\n");
      gitAt("commit", "-qam", "target branch commit");
      gitAt("update-ref", "refs/remotes/origin/main", gitAt("rev-parse", "HEAD").trim());
      writeFileSync(join(targetRepo, "a.txt"), "base line\ntarget branch line\nreview-only line\n");
      gitAt("commit", "-qam", "review-only commit");

      const log = await runGitTool(targetRepo, "git_log", {}, "main");
      expect(log).toContain("target branch commit");
      expect(log).not.toContain("review-only commit");
      const blame = await runGitTool(targetRepo, "git_blame", { path: "a.txt", start_line: 2, end_line: 2 }, "main");
      expect(blame).toContain("target branch line");
      expect(blame).not.toContain("review-only line");
      expect(await runGitTool(targetRepo, "git_search_history", { text: "review-only line" }, "main"))
        .toBe("No commit in the retained history added or removed this text.");
    } finally {
      rmSync(targetRepo, { recursive: true, force: true });
    }
  });

  it("accepts historical paths that no longer exist in the checkout", async () => {
    const historicalRepo = mkdtempSync(join(tmpdir(), "ve-historical-path-"));
    const gitAt = (...args: string[]) => execFileSync("git", args, { cwd: historicalRepo, encoding: "utf8" });
    try {
      gitAt("init", "-q", "-b", "main");
      gitAt("config", "user.email", "dev@example.com");
      gitAt("config", "user.name", "Dev");
      writeFileSync(join(historicalRepo, "deleted.txt"), "historical contents\n");
      gitAt("add", ".");
      gitAt("commit", "-qm", "add historical file");
      const addedCommit = gitAt("rev-parse", "HEAD").trim();
      gitAt("rm", "deleted.txt");
      gitAt("commit", "-qm", "delete historical file");

      expect(repositoryPath(historicalRepo, "deleted.txt")).toBe("deleted.txt");
      expect(await runGitTool(historicalRepo, "git_log", { path: "deleted.txt" })).toContain("add historical file");
      expect(await runGitTool(historicalRepo, "git_show", { commit: addedCommit, path: "deleted.txt" }))
        .toContain("historical contents");
    } finally {
      rmSync(historicalRepo, { recursive: true, force: true });
    }
  });

  it("uses literal Git pathspecs for log, show, and history search", async () => {
    const pathRepo = mkdtempSync(join(tmpdir(), "ve-literal-history-"));
    const gitAt = (...args: string[]) => execFileSync("git", args, { cwd: pathRepo, encoding: "utf8" });
    try {
      gitAt("init", "-q", "-b", "main");
      gitAt("config", "user.email", "dev@example.com");
      gitAt("config", "user.name", "Dev");
      mkdirSync(join(pathRepo, "src"));
      writeFileSync(join(pathRepo, "src", "[ab].ts"), "unique text\n");
      gitAt("add", ".");
      gitAt("commit", "-qm", "literal commit");
      writeFileSync(join(pathRepo, "src", "a.ts"), "unique text\n");
      gitAt("add", ".");
      gitAt("commit", "-qm", "unrelated commit");

      expect(await runGitTool(pathRepo, "git_log", { path: "src/[ab].ts" })).toContain("literal commit");
      expect(await runGitTool(pathRepo, "git_log", { path: "src/[ab].ts" })).not.toContain("unrelated commit");
      expect(await runGitTool(pathRepo, "git_show", { commit: "HEAD", path: "src/[ab].ts" })).not.toContain("src/a.ts");
      expect(await runGitTool(pathRepo, "git_show", { commit: "HEAD~1", path: "src/[ab].ts" })).toContain("src/[ab].ts");
      const search = await runGitTool(pathRepo, "git_search_history", { text: "unique text", path: "src/[ab].ts" });
      expect(search).toContain("literal commit");
      expect(search).not.toContain("unrelated commit");
    } finally {
      rmSync(pathRepo, { recursive: true, force: true });
    }
  });

  it("excludes synthetic shallow boundaries while retaining real roots and result limits", async () => {
    const source = mkdtempSync(join(tmpdir(), "ve-history-source-"));
    const parent = mkdtempSync(join(tmpdir(), "ve-shallow-history-"));
    const shallow = join(parent, "checkout");
    const gitAt = (...args: string[]) => execFileSync("git", args, { cwd: source, encoding: "utf8" });
    try {
      gitAt("init", "-q", "-b", "main");
      gitAt("config", "user.email", "dev@example.com");
      gitAt("config", "user.name", "Dev");
      writeFileSync(join(source, "old.txt"), "old marker\n");
      gitAt("add", ".");
      gitAt("commit", "-qm", "real root");
      writeFileSync(join(source, "other.txt"), "unrelated\n");
      gitAt("add", ".");
      gitAt("commit", "-qm", "shallow boundary");
      const boundary = gitAt("rev-parse", "HEAD").trim();
      for (let index = 0; index < 6; index++) {
        writeFileSync(join(source, "new.txt"), `change ${index}\n`);
        writeFileSync(join(source, "old.txt"), `old marker\n${index % 2 === 0 ? "alternate marker\n" : ""}`);
        gitAt("add", ".");
        gitAt("commit", "-qm", `new file change ${index}`);
      }
      const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: source, encoding: "utf8", input: "independent marker\n",
      }).trim();
      const tree = execFileSync("git", ["mktree"], {
        cwd: source, encoding: "utf8", input: `100644 blob ${blob}\tindependent.txt\n`,
      }).trim();
      const root = gitAt("commit-tree", tree, "-m", `independent real root\n\nparent ${"a".repeat(40)}`).trim();
      gitAt("merge", "--allow-unrelated-histories", "-qm", "merge independent root", root);
      execFileSync("git", ["clone", "-q", "--depth=8", `file://${source}`, shallow]);

      expect(await runGitTool(source, "git_log", { path: "old.txt" })).toContain("real root");
      expect(await runGitTool(source, "git_search_history", { text: "old marker", path: "old.txt" })).toContain("real root");
      expect(await runGitTool(shallow, "git_log", { path: "independent.txt" })).toContain("independent real root");
      expect(await runGitTool(shallow, "git_search_history", { text: "independent marker", path: "independent.txt" }))
        .toContain("independent real root");
      expect(await runGitTool(shallow, "git_log", { path: "old.txt" })).not.toContain("shallow boundary");
      expect(await runGitTool(shallow, "git_search_history", { text: "old marker", path: "old.txt" }))
        .toMatch(/No commit.*retained history/i);
      expect(await runGitTool(shallow, "git_log", {})).toContain("shallow boundary");
      await expect(runGitTool(shallow, "git_show", { commit: boundary.slice(0, 12) }))
        .rejects.toThrow(/parent history is unavailable/i);
      await expect(runGitTool(shallow, "git_show", { commit: "HEAD~7", path: "other.txt" }))
        .rejects.toThrow(/parent history is unavailable/i);
      expect(await runGitTool(shallow, "git_show", { commit: root })).toContain("+independent marker");
      const recent = await runGitTool(shallow, "git_log", { path: "old.txt", max_count: 5 });
      expect(recent).toContain("new file change 1");
      expect(recent).not.toContain("new file change 0");
      const search = await runGitTool(shallow, "git_search_history", {
        text: "alternate marker", path: "old.txt", max_count: 5,
      });
      expect(search).toContain("new file change 1");
      expect(search).not.toContain("new file change 0");
      expect(search).not.toContain("shallow boundary");
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("uses the requested symlink path for Git history while checking its resolved target for containment", async () => {
    expect(repositoryPath(repo, "link.txt")).toBe("link.txt");
    expect(await runGitTool(repo, "git_log", { path: "link.txt" })).toContain("add tracked symlink");
    const show = await runGitTool(repo, "git_show", { commit: "HEAD", path: "link.txt" });
    expect(show).toContain("link.txt");
    expect(show).toContain("a.txt");
  });

  it("resolves HEAD-relative git_show revisions against target history but preserves explicit hashes", async () => {
    const targetRepo = mkdtempSync(join(tmpdir(), "ve-target-show-history-"));
    const gitAt = (...args: string[]) => execFileSync("git", args, { cwd: targetRepo, encoding: "utf8" });
    try {
      gitAt("init", "-q", "-b", "main");
      gitAt("config", "user.email", "dev@example.com");
      gitAt("config", "user.name", "Dev");
      writeFileSync(join(targetRepo, "a.txt"), "base\n");
      gitAt("add", ".");
      gitAt("commit", "-qm", "base commit");
      writeFileSync(join(targetRepo, "a.txt"), "base\ntarget\n");
      gitAt("commit", "-qam", "target branch commit");
      gitAt("update-ref", "refs/remotes/origin/main", gitAt("rev-parse", "HEAD").trim());
      writeFileSync(join(targetRepo, "a.txt"), "base\ntarget\nreview-only\n");
      gitAt("commit", "-qam", "review-only commit");
      const reviewCommit = gitAt("rev-parse", "HEAD").trim();

      const targetParent = await runGitTool(targetRepo, "git_show", { commit: "HEAD~1" }, "main");
      expect(targetParent).toContain("base commit");
      expect(targetParent).not.toContain("review-only commit");
      expect(targetParent).not.toContain("target branch commit");

      const explicit = await runGitTool(targetRepo, "git_show", { commit: reviewCommit }, "main");
      expect(explicit).toContain("review-only commit");
    } finally {
      rmSync(targetRepo, { recursive: true, force: true });
    }
  });

  it("returns a bounded result for git_show output larger than execFileSync's default limit", async () => {
    const largeRepo = mkdtempSync(join(tmpdir(), "ve-large-git-show-"));
    const gitAt = (...args: string[]) => execFileSync("git", args, { cwd: largeRepo, encoding: "utf8" });
    try {
      gitAt("init", "-q", "-b", "main");
      gitAt("config", "user.email", "dev@example.com");
      gitAt("config", "user.name", "Dev");
      writeFileSync(join(largeRepo, "generated.txt"), `${"x".repeat(1_500_000)}\n`);
      gitAt("add", ".");
      gitAt("commit", "-qm", "add generated output");

      const output = await runGitTool(largeRepo, "git_show", { commit: "HEAD" });
      expect(output).toContain("[... git output truncated after 262144 bytes ...]");
    } finally {
      rmSync(largeRepo, { recursive: true, force: true });
    }
  });

  it("rejects paths outside the repository", () => {
    expect(() => repositoryPath(repo, "/etc")).toThrow(ToolInputError);
    expect(repositoryPath(repo, "a.txt")).toBe("a.txt");
  });
});
