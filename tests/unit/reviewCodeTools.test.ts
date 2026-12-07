import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
      { registerServers: false },
    );
    expect(prepared).toEqual({ servers: [], promptSection: "" });
    expect(events).toEqual([
      ["review.code_tool_unsupported", { tool: "code_graph" }],
      ["review.code_tool_unsupported", { tool: "git_history" }],
    ]);
  });

  it("registers the Git history server with only its read-only tools", async () => {
    const prepared = await prepareReviewCodeTools(["git_history"], "/repo", () => undefined, { registerServers: true });
    expect(prepared.servers).toEqual([expect.objectContaining({
      name: "ve-git-history",
      tools: ["git_log", "git_show", "git_blame", "git_search_history"],
    })]);
    expect(prepared.servers[0]?.env).toEqual(expect.objectContaining({ VE_REPO_PATH: "/repo" }));
    expect(prepared.promptSection).toContain("`git_log`");
    expect(prepared.promptSection).not.toContain("codegraph_explore");
  });

  it("leaves out a code graph that fails to index", async () => {
    const events: string[] = [];
    const prepared = await prepareReviewCodeTools(
      ["code_graph"],
      mkdtempSync(join(tmpdir(), "ve-no-codegraph-")),
      (event) => { events.push(event); },
      { registerServers: true },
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
    symlinkSync(outside, join(repo, "escape"));
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("lists, shows, blames and searches history", () => {
    expect(runGitTool(repo, "git_log", { path: "a.txt", max_count: 1 })).toContain("introduce magicConstant");
    expect(runGitTool(repo, "git_show", { commit: "HEAD~1" })).toContain("add a");
    expect(runGitTool(repo, "git_blame", { path: "a.txt", start_line: 2, end_line: 2 })).toContain("magicConstant");
    const search = runGitTool(repo, "git_search_history", { text: "magicConstant" });
    expect(search).toContain("introduce magicConstant");
    expect(search).not.toContain("add a");
  });

  it.each([
    [{ commit: "--output=/tmp/x" }, /commit must be/],
    [{ commit: "HEAD", path: "../etc/passwd" }, /No such path|outside the repository/],
    [{ commit: "HEAD", path: "escape" }, /outside the repository/],
  ])("rejects unsafe git_show input %j", (args, message) => {
    expect(() => runGitTool(repo, "git_show", args)).toThrow(message);
  });

  it("rejects paths outside the repository", () => {
    expect(() => repositoryPath(repo, "/etc")).toThrow(ToolInputError);
    expect(repositoryPath(repo, "a.txt")).toBe("a.txt");
  });
});
