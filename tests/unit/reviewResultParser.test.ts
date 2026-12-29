import { describe, it, expect } from "vitest";
import {
  ReviewResultParseError,
  getReviewDecision,
  parseReviewResult,
} from "../../src/review/reviewResultParser.js";
import {
  getReviewOutputContract,
  getReviewOutputJsonSchema,
} from "../../src/review/reviewOutputContract.js";
import type { ReviewAgentResult } from "../../src/interfaces.js";

function wrap(json: unknown): string {
  return [
    "Hello, here is the review.",
    "REVIEW_RESULT_START",
    JSON.stringify(json),
    "REVIEW_RESULT_END",
    "Thanks!",
  ].join("\n");
}

describe("review output contracts", () => {
  it("supports structured existing thread references for hosted consolidation", () => {
    expect(getReviewOutputJsonSchema("github", true)).toMatchObject({
      required: expect.arrayContaining(["existingThreadFindings"]),
      properties: { existingThreadFindings: { type: "array" } },
    });
    const result = parseReviewResult(wrap({
      comments: [], summary: "Still blocked", changeOverview: "Updates validation.",
      requiredAction: "Fix validation.", priorFindingAssessments: [],
      reviewAction: "REQUEST_CHANGES", replies: [],
      existingThreadFindings: [{ threadId: "thread-1", severity: "error" }],
    }), "github");
    expect(result.existingThreadFindings).toEqual([{ threadId: "thread-1", severity: "error" }]);
  });

  it("uses the native decision field for each review integration", () => {
    const gerrit = getReviewOutputContract("gerrit");
    const github = getReviewOutputContract("github");
    const gitlab = getReviewOutputContract("gitlab");

    expect(gerrit).toContain('"vote"');
    expect(gerrit).not.toContain('"reviewAction"');
    expect(github).toContain('"reviewAction"');
    expect(github).not.toContain('"vote"');
    expect(gitlab).toContain('"approvalAction"');
    expect(gitlab).not.toContain('"vote"');
  });

  it("rejects integrations without a defined output contract", () => {
    expect(() => getReviewOutputContract("unknown")).toThrow(
      "Unsupported review output contract: unknown"
    );
  });

  it("exposes the same provider-native decision in the JSON schema", () => {
    expect(getReviewOutputJsonSchema("gerrit")).toMatchObject({
      required: ["comments", "summary", "replies", "vote"],
      properties: { vote: { enum: [-1, 0, 1] } },
    });
    expect(getReviewOutputJsonSchema("github")).toMatchObject({
      properties: { reviewAction: { enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"] } },
    });
    expect(getReviewOutputJsonSchema("gitlab")).toMatchObject({
      properties: { approvalAction: { enum: ["APPROVE", "UNAPPROVE", "COMMENT"] } },
    });
  });
});

describe("parseReviewResult", () => {
  it("parses the native Gerrit vote contract", () => {
    const result = parseReviewResult(
      wrap({ comments: [], summary: "needs work", vote: -1, replies: [] }),
      "gerrit"
    );
    expect(result.score).toBe(-1);
  });

  it("normalizes GitHub review actions without treating COMMENT as a vote", () => {
    const result = parseReviewResult(
      wrap({
        comments: [],
        summary: "notes only",
        changeOverview: "Adds validation.",
        requiredAction: "",
        priorFindingAssessments: [],
        reviewAction: "COMMENT",
        replies: [],
      }),
      "github"
    );
    expect(result.score).toBe(0);
    expect(result.changeOverview).toBe("Adds validation.");
  });

  it("normalizes GitLab approval actions", () => {
    const result = parseReviewResult(
      wrap({
        comments: [],
        summary: "ready",
        changeOverview: "Updates validation.",
        requiredAction: "",
        priorFindingAssessments: [{ findingId: 7, status: "fixed", evidence: "The validator rejects negative values." }],
        approvalAction: "APPROVE",
        replies: [],
      }),
      "gitlab"
    );
    expect(result.score).toBe(1);
    expect(result.priorFindingAssessments).toEqual([
      { findingId: 7, status: "fixed", evidence: "The validator rejects negative values." },
    ]);
  });

  it("requires an overview and verified finding assessments for hosted reviews", () => {
    expect(() => parseReviewResult(
      wrap({ comments: [], summary: "ready", reviewAction: "APPROVE", replies: [] }),
      "github",
    )).toThrow(ReviewResultParseError);
    expect(() => parseReviewResult(
      wrap({
        comments: [],
        summary: "ready",
        changeOverview: "Adds validation.",
        requiredAction: "",
        priorFindingAssessments: [{ findingId: 1, status: "fixed", evidence: "" }],
        approvalAction: "APPROVE",
        replies: [],
      }),
      "gitlab",
    )).toThrow(ReviewResultParseError);
  });

  it("rejects whitespace-only hosted overview and assessment evidence", () => {
    const hosted = (changeOverview: string, evidence: string): string => wrap({
      comments: [],
      summary: "ready",
      changeOverview,
      requiredAction: "",
      priorFindingAssessments: [{ findingId: 1, status: "fixed", evidence }],
      reviewAction: "APPROVE",
      replies: [],
    });
    expect(() => parseReviewResult(hosted("Adds validation.", " \n\t "), "github"))
      .toThrow(ReviewResultParseError);
    expect(() => parseReviewResult(hosted("   ", "The guard was added."), "github"))
      .toThrow(ReviewResultParseError);
  });

  it("rejects a native contract belonging to another integration", () => {
    expect(() =>
      parseReviewResult(
        wrap({ comments: [], summary: "ready", reviewAction: "APPROVE", replies: [] }),
        "gerrit"
      )
    ).toThrow(ReviewResultParseError);
  });

  it("extracts and parses a well-formed REVIEW_RESULT block", () => {
    const result = parseReviewResult(
      wrap({
        comments: [
          { file: "src/foo.ts", line: 10, message: "Possible NPE", severity: "error" },
        ],
        summary: "One blocking issue.",
        vote: -1,
        replies: [],
      })
    );

    expect(result.comments).toHaveLength(1);
    expect(result.comments[0]?.severity).toBe("error");
    expect(result.summary).toBe("One blocking issue.");
    expect(result.score).toBe(-1);
  });

  it("strips ```json fences inside the marker block", () => {
    const raw = [
      "REVIEW_RESULT_START",
      "```json",
      JSON.stringify({ comments: [], summary: "ok", vote: 1, replies: [] }),
      "```",
      "REVIEW_RESULT_END",
    ].join("\n");
    expect(parseReviewResult(raw).score).toBe(1);
  });

  it("parses bare JSON after prose containing braces", () => {
    const raw = [
      "Checked configuration {foo} before producing the result.",
      JSON.stringify({ comments: [], summary: "ok", vote: 1, replies: [] }),
    ].join("\n");

    expect(parseReviewResult(raw).score).toBe(1);
  });

  it("selects the valid review payload among balanced JSON objects", () => {
    const raw = [
      JSON.stringify({ diagnostic: "not a review" }),
      JSON.stringify({ comments: [], summary: "ok", vote: 1, replies: [] }),
    ].join("\n");

    expect(parseReviewResult(raw).score).toBe(1);
  });

  it("rejects the legacy generic score contract", () => {
    expect(() =>
      parseReviewResult(wrap({ comments: [], summary: "ok", score: 1 }))
    ).toThrow(ReviewResultParseError);
  });

  it.each(["comments", "summary", "replies"])(
    "rejects a payload missing required %s",
    (missingField) => {
      const payload: Record<string, unknown> = {
        comments: [],
        summary: "ok",
        vote: 1,
        replies: [],
      };
      delete payload[missingField];

      expect(() => parseReviewResult(wrap(payload))).toThrow(ReviewResultParseError);
    },
  );

  it("parses thread replies", () => {
    const result = parseReviewResult(
      wrap({
        comments: [],
        summary: "ok",
        vote: 1,
        replies: [
          { threadId: "disc-1", message: "Good point, fixed." },
          { threadId: "disc-2", message: "I disagree because X." },
        ],
      })
    );
    expect(result.replies).toHaveLength(2);
    expect(result.replies[0]).toEqual({ threadId: "disc-1", message: "Good point, fixed." });
    expect(result.replies[1]?.threadId).toBe("disc-2");
  });

  it("drops replies with empty threadId or message via schema validation", () => {
    expect(() =>
      parseReviewResult(
        wrap({ comments: [], summary: "ok", vote: 1, replies: [{ threadId: "", message: "x" }] })
      )
    ).toThrow(ReviewResultParseError);
  });

  it("throws ReviewResultParseError when the start marker is missing", () => {
    expect(() => parseReviewResult("no marker here")).toThrow(ReviewResultParseError);
  });

  it("surfaces the summary from an agent-worker failure envelope", () => {
    const raw = JSON.stringify({
      status: "failed",
      modifiedFiles: [],
      summary: "Agent worker error: session authentication failed",
      agentLogs: "Error: session authentication failed",
    });

    expect(() => parseReviewResult(raw)).toThrow(
      "Agent worker error: session authentication failed"
    );
  });

  it("throws ReviewResultParseError when the end marker is missing", () => {
    expect(() => parseReviewResult("REVIEW_RESULT_START\n{}"))
      .toThrow(ReviewResultParseError);
  });

  it("throws ReviewResultParseError on invalid JSON", () => {
    expect(() => parseReviewResult(wrap("not-json"))).toThrow(ReviewResultParseError);
  });

  it("rejects a string-escaped marker block from an undecoded worker envelope", () => {
    const escaped = "REVIEW_RESULT_START\\n{\\\"comments\\\":[],\\\"summary\\\":\\\"ok\\\",\\\"score\\\":1}\\nREVIEW_RESULT_END";
    expect(() => parseReviewResult(escaped)).toThrow(ReviewResultParseError);
  });

  it("accepts arbitrary severity values", () => {
    const raw = wrap({
      comments: [{ file: "a.ts", line: 1, message: "x", severity: "Good" }],
      summary: "",
      vote: -1,
      replies: [],
    });
    expect(parseReviewResult(raw).comments[0]?.severity).toBe("Good");
  });
});

describe("getReviewDecision", () => {
  const make = (overrides: Partial<ReviewAgentResult>): ReviewAgentResult => ({
    comments: [],
    summary: "",
    score: 0,
    replies: [],
    ...overrides,
  });

  it("honours an explicit -1 score", () => {
    expect(getReviewDecision(make({ score: -1 }))).toBe(-1);
  });

  it("honours an explicit +1 score", () => {
    expect(getReviewDecision(make({ score: 1 }))).toBe(1);
  });

  it("preserves an explicit neutral decision", () => {
    expect(getReviewDecision(make({ score: 0 }))).toBe(0);
  });

  it("does not turn a neutral decision into a rejection based on error severity", () => {
    expect(
      getReviewDecision(
        make({
          comments: [{ file: "a.ts", line: 1, message: "x", severity: "error" }],
        })
      )
    ).toBe(0);
  });

  it("does not turn a neutral decision into a rejection based on warning severity", () => {
    expect(
      getReviewDecision(
        make({
          comments: [{ file: "a.ts", line: 1, message: "x", severity: "warning" }],
        })
      )
    ).toBe(0);
  });

  it("does not turn a neutral decision into an approval based on non-blocking severities", () => {
    expect(
      getReviewDecision(
        make({
          comments: [{ file: "a.ts", line: 1, message: "x", severity: "Good" }],
        })
      )
    ).toBe(0);
  });

  it("keeps an empty neutral review neutral", () => {
    expect(getReviewDecision(make({}))).toBe(0);
  });
});
