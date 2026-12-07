import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { managedKnownHostsPath } from "../../src/utils/sshHostKeys.js";

// ─── Mock state ───────────────────────────────────────────────────────────────

const execFileCalls: Array<{ args: string[]; opts: Record<string, unknown> }> = [];
let execFileResults: Array<{ stdout: string; stderr: string } | Error> = [];
let execFileCallIndex = 0;

const spawnCalls: Array<{ args: string[]; stdinData: string }> = [];
let spawnExitCode = 0;

vi.mock("node:child_process", () => ({
  execFile: vi.fn(
    (
      _cmd: string,
      args: string[],
      opts: Record<string, unknown>,
      callback: (err: Error | null, result: { stdout: string; stderr: string }) => void
    ) => {
      execFileCalls.push({ args, opts });
      const result = execFileResults[execFileCallIndex];
      execFileCallIndex++;
      if (result instanceof Error) {
        callback(result, { stdout: "", stderr: "" });
      } else {
        callback(null, result ?? { stdout: "", stderr: "" });
      }
    }
  ),
  spawn: vi.fn((_cmd: string, args: string[]) => {
    const child = new EventEmitter() as ReturnType<typeof import("node:child_process").spawn>;
    const stdin = new PassThrough();
    let stdinData = "";
    stdin.on("data", (chunk: Buffer) => { stdinData += chunk.toString(); });
    Object.assign(child, {
      stdin,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: 12345,
      kill: vi.fn(),
    });
    process.nextTick(() => {
      child.emit("spawn");
      stdin.on("finish", () => {
        spawnCalls.push({ args, stdinData });
        child.emit("close", spawnExitCode);
      });
    });
    return child;
  }),
}));

import { GerritSshClient, parseSshNdjson, isNonActionableChangeMessage, isCiFailureMessage } from "../../src/connectors/gerritSshClient.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function sshNdjson(...objects: unknown[]): string {
  return [
    ...objects.map((o) => JSON.stringify(o)),
    JSON.stringify({ type: "stats", rowCount: objects.length }),
  ].join("\n");
}

const SSH_CONFIG = {
  host: "gerrit.test",
  port: 29418,
  user: "ve",
  keyPath: "/key",
  knownHostsPath: "/etc/ssh/known_hosts",
};

function makeClient(): GerritSshClient {
  return new GerritSshClient(SSH_CONFIG);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("parseSshNdjson", () => {
  it("returns empty array for empty input", () => {
    expect(parseSshNdjson("")).toEqual([]);
  });

  it("filters out the trailing stats line", () => {
    const raw = sshNdjson({ number: 42, status: "NEW" });
    const result = parseSshNdjson(raw);
    expect(result).toHaveLength(1);
    expect((result[0] as Record<string, unknown>)["number"]).toBe(42);
  });

  it("trims whitespace and ignores non-JSON lines", () => {
    const raw = `  \n${JSON.stringify({ id: "x" })}\n  not json  \n${JSON.stringify({ type: "stats", rowCount: 1 })}`;
    expect(parseSshNdjson(raw)).toHaveLength(1);
  });

  it("returns multiple records", () => {
    const raw = sshNdjson({ a: 1 }, { b: 2 });
    expect(parseSshNdjson(raw)).toHaveLength(2);
  });
});

describe("isNonActionableChangeMessage", () => {
  it.each([
    ["Patch Set 1:  Build Started https://ci.test/job/x/1/ (1/4)", true],
    ["Patch Set 2: Verified+1\n\nBuild Successful\n\nhttps://ci.test : SUCCESS", true],
    ["Patch Set 2: Code-Review+2", true],
    ["Patch Set 1: Verified+1", true],
    ["Code-Review-1", true],
    ["Patch Set 2:\n\n", true],
    ["", true],
  ])("treats %j as non-actionable", (msg, expected) => {
    expect(isNonActionableChangeMessage(msg)).toBe(expected);
  });

  it.each([
    ["Patch Set 2:\n\nPlease guard against null here.", false],
    ["Patch Set 2: Code-Review-1\n\nThe null guard is on the wrong line.", false],
    ["This function leaks a file handle.", false],
    ["Patch Set 2: Verified-1\n\nBuild Failed\n\nhttps://ci.test : FAILURE", false],
    ["Patch Set 2: Build Unstable", false],
  ])("treats %j as actionable feedback", (msg, expected) => {
    expect(isNonActionableChangeMessage(msg)).toBe(expected);
  });
});

describe("isCiFailureMessage", () => {
  it.each([
    ["Patch Set 2: Verified-1\n\nBuild Failed\n\nhttps://ci.test : FAILURE", true],
    ["Patch Set 2: Build Unstable", true],
    ["Patch Set 2: Build Aborted", true],
  ])("treats %j as a CI failure", (msg, expected) => {
    expect(isCiFailureMessage(msg)).toBe(expected);
  });

  it.each([
    ["Patch Set 1:  Build Started https://ci.test/job/x/1/ (1/4)", false],
    ["Patch Set 2: Build Successful", false],
    ["Patch Set 2:\n\nPlease guard against null here.", false],
  ])("treats %j as not a CI failure", (msg, expected) => {
    expect(isCiFailureMessage(msg)).toBe(expected);
  });
});

describe("GerritSshClient", () => {
  beforeEach(() => {
    execFileCalls.length = 0;
    execFileResults = [];
    execFileCallIndex = 0;
    spawnCalls.length = 0;
    spawnExitCode = 0;
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  describe("query", () => {
    it("builds the correct SSH args and returns stdout", async () => {
      execFileResults = [{ stdout: "output", stderr: "" }];

      const result = await makeClient().query(["ls-projects", "--format", "JSON"]);

      expect(result).toBe("output");
      expect(execFileCalls[0]!.args).toEqual([
        "-p", "29418",
        "-i", "/key",
        "-o", "IdentitiesOnly=yes",
        "-o", "StrictHostKeyChecking=yes",
        "-o", "UserKnownHostsFile=/etc/ssh/known_hosts",
        "-l", "ve", "--", "gerrit.test",
        "gerrit", "ls-projects", "--format", "JSON",
      ]);
    });

    it("trusts the host key on first use when knownHostsPath is missing", async () => {
      execFileResults = [{ stdout: "output", stderr: "" }];
      const client = new GerritSshClient({
        host: "gerrit.test",
        port: 29418,
        user: "ve",
        keyPath: "/key",
      });

      await client.query(["ls-projects"]);
      const args = execFileCalls[0]?.args ?? [];
      expect(args).toContain("StrictHostKeyChecking=accept-new");
      expect(args).toContain(`UserKnownHostsFile=${managedKnownHostsPath()}`);
    });

    it("uses StrictHostKeyChecking=yes with UserKnownHostsFile when knownHostsPath is set", async () => {
      execFileResults = [{ stdout: "output", stderr: "" }];

      const client = new GerritSshClient({ ...SSH_CONFIG, knownHostsPath: "/etc/ssh/known_hosts" });
      await client.query(["ls-projects"]);

      expect(execFileCalls[0]!.args).toEqual([
        "-p", "29418",
        "-i", "/key",
        "-o", "IdentitiesOnly=yes",
        "-o", "StrictHostKeyChecking=yes",
        "-o", "UserKnownHostsFile=/etc/ssh/known_hosts",
        "-l", "ve", "--", "gerrit.test",
        "gerrit", "ls-projects",
      ]);
    });

    it.each([
      { user: "-oProxyCommand=ignored" },
      { host: "-oProxyCommand=ignored" },
      { user: "ve user" },
      { host: "gerrit.test\ttab" },
      { user: "ve\n" },
      { host: "gerrit.test\u0000" },
      { user: "ve\u007f" },
      { host: " gerrit.test" },
    ])("rejects unsafe identities before execFile or spawn: %j", async (identity) => {
      const client = new GerritSshClient({ ...SSH_CONFIG, ...identity });

      await expect(client.query(["ls-projects"])).rejects.toThrow(/SSH identity/);
      await expect(client.addReviewers("42", ["reviewer"])).rejects.toThrow(/SSH identity/);
      await expect(client.reviewJson("42,1", "{}")).rejects.toThrow(/SSH identity/);

      expect(execFile).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    });

    it.each(["::1", "2001:db8::1", "fe80::1%eth0"])("keeps IPv6 host %s after the option boundary", async (host) => {
      const client = new GerritSshClient({ ...SSH_CONFIG, host });

      await client.query(["ls-projects"]);

      expect(execFileCalls[0]?.args.slice(-6)).toEqual([
        "-l", "ve", "--", host, "gerrit", "ls-projects",
      ]);
    });

    it("normalizes bracketed IPv6 hosts for OpenSSH", async () => {
      const client = new GerritSshClient({ ...SSH_CONFIG, host: "[2001:db8::1]" });

      await client.query(["ls-projects"]);

      expect(execFileCalls[0]?.args.slice(-6)).toEqual([
        "-l", "ve", "--", "2001:db8::1", "gerrit", "ls-projects",
      ]);
    });

    it("propagates execFile errors", async () => {
      execFileResults = [new Error("SSH connection refused")];
      await expect(makeClient().query(["ls-projects"])).rejects.toThrow("SSH connection refused");
    });
  });

  describe("queryChange", () => {
    it("returns Zod-validated change info", async () => {
      execFileResults = [{
        stdout: sshNdjson({ number: 42, status: "NEW", currentPatchSet: { number: 3, revision: "abc" } }),
        stderr: "",
      }];

      const info = await makeClient().queryChange("I8473");

      expect(info.number).toBe(42);
      expect(info.status).toBe("NEW");
      expect(info.currentPatchSet?.number).toBe(3);
    });

    it("throws when change is not found", async () => {
      execFileResults = [{ stdout: sshNdjson(), stderr: "" }];
      await expect(makeClient().queryChange("Imissing")).rejects.toThrow("change not found");
    });

    it("throws when response fails Zod validation", async () => {
      execFileResults = [{ stdout: sshNdjson({ number: "not-a-number", status: "NEW" }), stderr: "" }];
      await expect(makeClient().queryChange("Ibad")).rejects.toThrow();
    });
  });

  describe("queryOwnAccountIdentity", () => {
    it("returns the owner name/email from a change the account owns", async () => {
      execFileResults = [{
        stdout: sshNdjson({
          number: 42,
          owner: { name: "Virtual Engineer", email: "virtual-engineer@jami.net", username: "virtual-engineer" },
        }),
        stderr: "",
      }];

      const identity = await makeClient().queryOwnAccountIdentity();

      expect(identity).toEqual({ name: "Virtual Engineer", email: "virtual-engineer@jami.net" });
    });

    it("falls back to email when owner name is absent", async () => {
      execFileResults = [{
        stdout: sshNdjson({ number: 1, owner: { email: "bot@example.com" } }),
        stderr: "",
      }];

      const identity = await makeClient().queryOwnAccountIdentity();

      expect(identity).toEqual({ name: "bot@example.com", email: "bot@example.com" });
    });

    it("returns undefined when the account owns no changes", async () => {
      execFileResults = [{ stdout: sshNdjson(), stderr: "" }];
      await expect(makeClient().queryOwnAccountIdentity()).resolves.toBeUndefined();
    });

    it("returns undefined (never throws) when the SSH query fails", async () => {
      execFileResults = [new Error("SSH connection refused")];
      await expect(makeClient().queryOwnAccountIdentity()).resolves.toBeUndefined();
    });
  });

  describe("getUnresolvedComments", () => {
    const BASE_COMMENT = {
      timestamp: 1710000000,
      reviewer: { email: "reviewer@example.com" },
      message: "Fix this",
      file: "src/main.ts",
      line: 12,
      patchSet: 3,
    };

    const BASE_CHANGE_MESSAGE = {
      timestamp: 1710000100,
      reviewer: { name: "Alice", email: "alice@example.com", username: "alice" },
      message: "Patch Set 1:\n\n(2 comments)\n\nPlease fix the error handling",
    };

    function makeChangeRow(
      comments: unknown[] = [BASE_COMMENT],
      changeMessages?: unknown[],
    ): unknown {
      return {
        number: 42,
        status: "NEW",
        currentPatchSet: { number: 3, revision: "abc", comments },
        ...(changeMessages !== undefined ? { comments: changeMessages } : {}),
      };
    }

    it("maps SSH comments to ReviewComment shape", async () => {
      execFileResults = [{ stdout: sshNdjson(makeChangeRow()), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments).toHaveLength(1);
      expect(comments[0]!.author).toBe("reviewer@example.com");
      expect(comments[0]!.reviewSystem).toBe("gerrit");
      expect(comments[0]!.filePath).toBe("src/main.ts");
      expect(comments[0]!.line).toBe(12);
      expect(comments[0]!.unresolved).toBe(true);
      expect(comments[0]!.patchset).toBe(3);
      expect(comments[0]!.updatedAt).toEqual(new Date(1710000000 * 1000));
    });

    it("sets filePath to undefined for patchset-level comments", async () => {
      const patchsetComment = { ...BASE_COMMENT, file: "/PATCHSET_LEVEL" };
      execFileResults = [{ stdout: sshNdjson(makeChangeRow([patchsetComment])), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments[0]!.filePath).toBeUndefined();
    });

    it("filters comments by sincePatchset — keeps only comments >= threshold", async () => {
      const old = { ...BASE_COMMENT, patchSet: 1 };
      const current = { ...BASE_COMMENT, patchSet: 3 };
      execFileResults = [{ stdout: sshNdjson(makeChangeRow([old, current])), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473", 3);

      expect(comments).toHaveLength(1);
      expect(comments[0]!.patchset).toBe(3);
    });

    it("returns empty array when there are no rows", async () => {
      execFileResults = [{ stdout: sshNdjson(), stderr: "" }];
      const comments = await makeClient().getUnresolvedComments("Ino-change");
      expect(comments).toHaveLength(0);
    });

    it("falls back to reviewer name when email is absent", async () => {
      const nameOnly = { ...BASE_COMMENT, reviewer: { name: "Alice" } };
      execFileResults = [{ stdout: sshNdjson(makeChangeRow([nameOnly])), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments[0]!.author).toBe("Alice");
    });

    it("falls back to 'unknown' when both name and email are absent", async () => {
      const noReviewer = { ...BASE_COMMENT, reviewer: {} };
      execFileResults = [{ stdout: sshNdjson(makeChangeRow([noReviewer])), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments[0]!.author).toBe("unknown");
    });

    it("extracts top-level change messages when currentPatchSet has no comments", async () => {
      const row = makeChangeRow([], [BASE_CHANGE_MESSAGE]);
      execFileResults = [{ stdout: sshNdjson(row), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments).toHaveLength(1);
      expect(comments[0]!.author).toBe("alice@example.com");
      expect(comments[0]!.message).toBe("Please fix the error handling");
      expect(comments[0]!.reviewSystem).toBe("gerrit");
      expect(comments[0]!.filePath).toBeUndefined();
      expect(comments[0]!.line).toBeUndefined();
      expect(comments[0]!.unresolved).toBe(true);
      expect(comments[0]!.id).toMatch(/^gerrit-msg-/);
    });

    it("tags a Jenkins Build Failed change message with a ci-failure- id prefix", async () => {
      const row = makeChangeRow([], [{
        ...BASE_CHANGE_MESSAGE,
        message: "Patch Set 1: Verified-1\n\nBuild Failed\n\nhttps://ci.test : FAILURE",
      }]);
      execFileResults = [{ stdout: sshNdjson(row), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments).toHaveLength(1);
      expect(comments[0]!.id).toMatch(/^ci-failure-/);
    });

    it("merges top-level change messages with inline currentPatchSet comments", async () => {
      const row = makeChangeRow([BASE_COMMENT], [BASE_CHANGE_MESSAGE]);
      execFileResults = [{ stdout: sshNdjson(row), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments).toHaveLength(2);
      const inlineComment = comments.find((c) => c.id.startsWith("ssh-") && !c.id.startsWith("gerrit-msg-"));
      const changeMessage = comments.find((c) => c.id.startsWith("gerrit-msg-"));
      expect(inlineComment).toBeDefined();
      expect(changeMessage).toBeDefined();
    });

    it("filters out VE's own change messages when sshUser is provided", async () => {
      const veMessage = {
        ...BASE_CHANGE_MESSAGE,
        reviewer: { name: "VE Bot", email: "ve@gerrit.test", username: "ve" },
      };
      const humanMessage = BASE_CHANGE_MESSAGE;
      const row = makeChangeRow([], [veMessage, humanMessage]);
      execFileResults = [{ stdout: sshNdjson(row), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473", undefined, "ve");

      expect(comments).toHaveLength(1);
      expect(comments[0]!.author).toBe("alice@example.com");
    });

    it("filters out system-generated 'Uploaded patch set' messages", async () => {
      const systemMessage = {
        ...BASE_CHANGE_MESSAGE,
        message: "Uploaded patch set 2.",
        reviewer: { name: "Alice", email: "alice@example.com", username: "alice" },
      };
      const humanMessage = BASE_CHANGE_MESSAGE;
      const row = makeChangeRow([], [systemMessage, humanMessage]);
      execFileResults = [{ stdout: sshNdjson(row), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments).toHaveLength(1);
      expect(comments[0]!.message).toContain("Please fix");
    });

    it("filters out system-generated merge messages", async () => {
      const mergeMessage = {
        ...BASE_CHANGE_MESSAGE,
        message: "Change has been successfully merged",
      };
      const row = makeChangeRow([], [mergeMessage]);
      execFileResults = [{ stdout: sshNdjson(row), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments).toHaveLength(0);
    });

    it("extracts body from a vote+comment message, discarding the preamble", async () => {
      const voteAndComment = {
        timestamp: 1710000200,
        reviewer: { name: "Bob", email: "bob@example.com", username: "bob" },
        message: "Patch Set 1: Code-Review+2\n\n(1 comment)\n\nLooks good, but please fix the indentation",
      };
      const row = makeChangeRow([], [voteAndComment]);
      execFileResults = [{ stdout: sshNdjson(row), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments).toHaveLength(1);
      expect(comments[0]!.message).toBe("Looks good, but please fix the indentation");
    });

    it("skips pure vote messages with no body after preamble stripping", async () => {
      const pureVote = {
        timestamp: 1710000200,
        reviewer: { name: "Bob", email: "bob@example.com", username: "bob" },
        message: "Patch Set 1: Code-Review+2\n\n",
      };
      const row = makeChangeRow([], [pureVote]);
      execFileResults = [{ stdout: sshNdjson(row), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments).toHaveLength(0);
    });

    it("skips CI build-bot notifications (Jenkins) so they never become feedback", async () => {
      // These regenerate on every patchset; treating them as feedback loops the
      // agent forever (re-push → new "Build Started" → new "feedback" → re-push).
      const buildMsgs = [
        {
          timestamp: 1710000300,
          reviewer: { name: "jenkins", email: "jenkins@ci.test", username: "jenkins" },
          message: "Patch Set 1:  Build Started https://jenkins.test/job/x/9756/ (1/4)",
        },
        {
          timestamp: 1710000301,
          reviewer: { name: "jenkins", email: "jenkins@ci.test", username: "jenkins" },
          message: "Patch Set 1: Verified+1\n\nBuild Successful \n\nhttps://jenkins.test/job/x/9756/ : SUCCESS",
        },
      ];
      const row = makeChangeRow([], buildMsgs);
      execFileResults = [{ stdout: sshNdjson(row), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments).toHaveLength(0);
    });

    it("skips single-line bare vote messages (no double newline)", async () => {
      const bareVote = {
        timestamp: 1710000400,
        reviewer: { name: "Alice", email: "alice@example.com", username: "alice" },
        message: "Patch Set 2: Code-Review+2",
      };
      const row = makeChangeRow([], [bareVote]);
      execFileResults = [{ stdout: sshNdjson(row), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments).toHaveLength(0);
    });

    it("keeps human prose even when accompanied by a vote", async () => {
      const humanMsg = {
        timestamp: 1710000500,
        reviewer: { name: "Alice", email: "alice@example.com", username: "alice" },
        message: "Patch Set 2: Code-Review-1\n\nThe null guard is on the wrong line.",
      };
      const row = makeChangeRow([], [humanMsg]);
      execFileResults = [{ stdout: sshNdjson(row), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments).toHaveLength(1);
      expect(comments[0]!.message).toBe("The null guard is on the wrong line.");
    });

    it("deduplicates change messages with the same timestamp (id == timestamp)", async () => {
      // Same-timestamp messages collapse to the same ID. This is intentional
      // — it lets stream-event comments and SSH-polled comments dedupe naturally
      // through the feedbackProcessor's processed_comments table.
      const msg1 = { ...BASE_CHANGE_MESSAGE, timestamp: 1710000100 };
      const msg2 = { ...BASE_CHANGE_MESSAGE, timestamp: 1710000100, reviewer: { name: "Bob", email: "bob@example.com", username: "bob" } };
      const row = makeChangeRow([], [msg1, msg2]);
      execFileResults = [{ stdout: sshNdjson(row), stderr: "" }];

      const comments = await makeClient().getUnresolvedComments("I8473");

      expect(comments).toHaveLength(2);
      expect(comments[0]!.id).toBe(comments[1]!.id);
    });
  });

  describe("getDiscussionComments", () => {
    const INLINE = {
      timestamp: 1710000000,
      reviewer: { name: "Alice", email: "alice@example.com", username: "alice" },
      message: "Why this approach?",
      file: "src/main.ts",
      line: 12,
      patchSet: 3,
    };

    const OWN_INLINE = {
      timestamp: 1710000050,
      reviewer: { name: "VE Bot", email: "ve@gerrit.test", username: "ve" },
      message: "Because of X.",
      file: "src/main.ts",
      line: 12,
      patchSet: 3,
    };

    const CHANGE_MESSAGE = {
      timestamp: 1710000100,
      reviewer: { name: "Bob", email: "bob@example.com", username: "bob" },
      message: "Patch Set 3:\n\n(1 comment)\n\nOverall looks reasonable.",
    };

    function makeRow(comments: unknown[] = [], changeMessages?: unknown[]): Record<string, unknown> {
      return {
        number: 42,
        status: "NEW",
        currentPatchSet: { number: 3, revision: "abc", comments },
        ...(changeMessages !== undefined ? { comments: changeMessages } : {}),
      };
    }

    it("maps inline comments and tags isOwn against the configured user", async () => {
      execFileResults = [{ stdout: sshNdjson(makeRow([INLINE, OWN_INLINE])), stderr: "" }];

      const result = await makeClient().getDiscussionComments("I8473");

      expect(result).toHaveLength(2);
      expect(result[0]).toMatchObject({
        author: "alice",
        isOwn: false,
        message: "Why this approach?",
        file: "src/main.ts",
        line: 12,
        patchSet: 3,
      });
      expect(result[0]!.timestampMs).toBe(1710000000 * 1000);
      expect(result[1]!.isOwn).toBe(true);
    });

    it("uses Gerrit REST metadata to retain inline side and chronological order", async () => {
      execFileResults = [{
        stdout: sshNdjson({
          ...makeRow([
            { ...INLINE, message: "Disagree." },
            { ...INLINE, reviewer: { username: "bob" }, message: "Why is this unsafe?" },
          ]),
          url: "https://gerrit.test/c/42",
        }),
        stderr: "",
      }];
      const restComments = {
        "src/main.ts": [
          {
            id: "revision-comment",
            line: 12,
            side: "REVISION",
            message: "Disagree.",
            updated: "2026-12-04 18:00:00.000000000",
            author: { username: "alice" },
          },
          {
            id: "parent-comment",
            line: 12,
            side: "PARENT",
            message: "Why is this unsafe?",
            updated: "2026-12-04 18:01:00.000000000",
            author: { username: "bob" },
          },
        ],
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
        ok: true,
        text: vi.fn().mockResolvedValue(`)]}'\n${JSON.stringify(restComments)}`),
      }));

      const result = await makeClient().getDiscussionComments("I8473");

      expect(result.map((comment) => [comment.message, comment.side])).toEqual([
        ["Disagree.", "REVISION"],
        ["Why is this unsafe?", "PARENT"],
      ]);
      expect(result.map((comment) => comment.timestampMs)).toEqual([
        Date.parse("2026-12-04T18:00:00.000Z"),
        Date.parse("2026-12-04T18:01:00.000Z"),
      ]);
    });

    it("propagates caller cancellation during the REST metadata lookup", async () => {
      execFileResults = [{
        stdout: sshNdjson({
          ...makeRow([INLINE]),
          url: "https://gerrit.test/c/42",
        }),
        stderr: "",
      }];
      const controller = new AbortController();
      const fetchMock = vi.fn(() => {
        controller.abort();
        return Promise.reject(new DOMException("Aborted", "AbortError"));
      });
      vi.stubGlobal("fetch", fetchMock);

      await expect(makeClient().getDiscussionComments("I8473", controller.signal))
        .rejects.toMatchObject({ name: "AbortError" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("keeps inline comments in Gerrit's shape, which has no timestamp or patchSet", async () => {
      // Gerrit's PatchSetCommentAttribute only carries file, line, reviewer and message,
      // sorted by file, patchset, side, line, then write time.
      const ownComment = { file: "src/main.ts", line: 12, reviewer: { username: "ve" }, message: "[warning] Leak" };
      const disagree = { file: "src/main.ts", line: 12, reviewer: { username: "alice" }, message: "Disagree." };
      execFileResults = [{ stdout: sshNdjson(makeRow([ownComment, disagree])), stderr: "" }];

      const result = await makeClient().getDiscussionComments("I8473");

      expect(result.map((c) => [c.author, c.isOwn, c.message, c.timestampMs])).toEqual([
        ["ve", true, "[warning] Leak", null],
        ["alice", false, "Disagree.", null],
      ]);
      expect(result[0]).toMatchObject({ file: "src/main.ts", line: 12, patchSet: 3 });
    });

    it("maps top-level change messages with file/line null and strips the preamble", async () => {
      execFileResults = [{ stdout: sshNdjson(makeRow([], [CHANGE_MESSAGE])), stderr: "" }];

      const result = await makeClient().getDiscussionComments("I8473");

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        author: "bob",
        isOwn: false,
        message: "Overall looks reasonable.",
        file: null,
        line: null,
        patchSet: 0,
      });
    });

    it("treats /PATCHSET_LEVEL inline comments as change-level (file null)", async () => {
      const patchsetLevel = { ...INLINE, file: "/PATCHSET_LEVEL" };
      execFileResults = [{ stdout: sshNdjson(makeRow([patchsetLevel])), stderr: "" }];

      const result = await makeClient().getDiscussionComments("I8473");

      expect(result[0]).toMatchObject({ file: null, patchsetLevel: true });
    });

    it("skips system messages and empty bodies", async () => {
      const system = { ...CHANGE_MESSAGE, message: "Uploaded patch set 2." };
      const pureVote = { ...CHANGE_MESSAGE, message: "Patch Set 3: Code-Review+2\n\n" };
      execFileResults = [{ stdout: sshNdjson(makeRow([], [system, pureVote])), stderr: "" }];

      const result = await makeClient().getDiscussionComments("I8473");

      expect(result).toHaveLength(0);
    });
  });

  describe("resolveComments", () => {
    const CHANGE_ROW = {
      number: 42,
      status: "NEW",
      currentPatchSet: { number: 2, revision: "abc" },
    };

    it("groups comments by file and posts via reviewJson (spawn)", async () => {
      execFileResults = [
        { stdout: sshNdjson(CHANGE_ROW), stderr: "" }, // queryChange
      ];
      spawnExitCode = 0;

      await makeClient().resolveComments("I8473", [
        { id: "c1", author: "a@b.com", message: "Fix", filePath: "src/main.ts", line: 10, unresolved: true, patchset: 2, updatedAt: new Date() },
        { id: "c2", author: "a@b.com", message: "Here too", filePath: "src/main.ts", line: 20, unresolved: true, patchset: 2, updatedAt: new Date() },
      ]);

      expect(spawnCalls).toHaveLength(1);
      const reviewCall = spawnCalls[0]!;
      expect(reviewCall.args).toContain("--json");
      expect(reviewCall.args).toContain("42,2");

      const input = JSON.parse(reviewCall.stdinData) as {
        comments: Record<string, Array<{ unresolved: boolean; is_ai?: boolean }>>;
      };
      expect(input.comments["src/main.ts"]).toHaveLength(2);
      expect(input.comments["src/main.ts"]?.[0]?.unresolved).toBe(false);
      expect(input.comments["src/main.ts"]?.every((c) => c.is_ai === true)).toBe(true);
    });

    it("is a no-op when comments array is empty", async () => {
      await makeClient().resolveComments("I8473", []);
      expect(execFileCalls).toHaveLength(0);
    });

    it("replies into the original thread when an anonymous REST lookup resolves the comment id", async () => {
      const rowWithUrl = { ...CHANGE_ROW, url: "https://review.example.com/c/proj/+/42" };
      execFileResults = [
        { stdout: sshNdjson(rowWithUrl), stderr: "" }, // queryChange
      ];
      spawnExitCode = 0;

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        text: async () => `)]}'\n${JSON.stringify({
          "src/main.ts": [
            { id: "abcd1234_ef56", line: 10, patch_set: 2, unresolved: true },
          ],
        })}`,
      });
      vi.stubGlobal("fetch", fetchMock);

      await makeClient().resolveComments("I8473", [
        { id: "c1", author: "a@b.com", message: "Fix", filePath: "src/main.ts", line: 10, unresolved: true, patchset: 2, updatedAt: new Date() },
      ]);

      expect(fetchMock).toHaveBeenCalledWith("https://review.example.com/changes/42/comments", expect.anything());
      const reviewCall = spawnCalls[0]!;
      const input = JSON.parse(reviewCall.stdinData) as {
        comments: Record<string, Array<{ in_reply_to?: string }>>;
      };
      expect(input.comments["src/main.ts"]?.[0]?.in_reply_to).toBe("abcd1234_ef56");

      vi.unstubAllGlobals();
    });

    it("falls back to a fresh comment when the REST lookup fails", async () => {
      const rowWithUrl = { ...CHANGE_ROW, url: "https://review.example.com/c/proj/+/42" };
      execFileResults = [
        { stdout: sshNdjson(rowWithUrl), stderr: "" }, // queryChange
      ];
      spawnExitCode = 0;
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));

      await makeClient().resolveComments("I8473", [
        { id: "c1", author: "a@b.com", message: "Fix", filePath: "src/main.ts", line: 10, unresolved: true, patchset: 2, updatedAt: new Date() },
      ]);

      const reviewCall = spawnCalls[0]!;
      const input = JSON.parse(reviewCall.stdinData) as {
        comments: Record<string, Array<{ in_reply_to?: string }>>;
      };
      expect(input.comments["src/main.ts"]?.[0]?.in_reply_to).toBeUndefined();

      vi.unstubAllGlobals();
    });
  });

  describe("reviewJson", () => {
    it("pipes input to spawn stdin and resolves on exit code 0", async () => {
      spawnExitCode = 0;

      await makeClient().reviewJson("42,3", '{"labels":{"Code-Review":1}}');

      expect(spawnCalls).toHaveLength(1);
      const call = spawnCalls[0]!;
      expect(call.args).toContain("gerrit");
      expect(call.args).toContain("--json");
      expect(call.args).toContain("42,3");
      expect(call.stdinData).toBe('{"labels":{"Code-Review":1}}');
    });

    it("rejects on non-zero exit code", async () => {
      spawnExitCode = 1;
      await expect(makeClient().reviewJson("42,3", "{}")).rejects.toThrow("exited with code 1");
    });
  });
});
