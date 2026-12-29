import { describe, expect, it } from "vitest";
import { feedbackWeight, summarizeSystemFeedback } from "../../src/review/systemContext/feedback.js";

describe("system context feedback", () => {
  it("counts assessed findings once per cited repository", () => {
    const feedback = summarizeSystemFeedback([
      { message: "Breaks `ansible/roles/a.yml:3` and `ansible/roles/b.yml:9`.", assessed: true, fixed: true },
      { message: "See meta-seapath/recipes/x.bb:12", assessed: true, fixed: false },
      { message: "See meta-seapath/recipes/y.bb:4", assessed: false, fixed: false },
      { message: "No citation here.", assessed: true, fixed: true },
    ], ["ansible", "meta-seapath"]);

    expect(Object.fromEntries(feedback)).toEqual({
      ansible: { assessed: 1, fixed: 1 },
      "meta-seapath": { assessed: 1, fixed: 0 },
    });
  });

  it("stays neutral without enough history and moves within bounds with it", () => {
    expect(feedbackWeight(undefined)).toBe(1);
    expect(feedbackWeight({ assessed: 2, fixed: 0 })).toBe(1);
    expect(feedbackWeight({ assessed: 4, fixed: 2 })).toBe(1);
    expect(feedbackWeight({ assessed: 8, fixed: 8 })).toBeCloseTo(1.4);
    expect(feedbackWeight({ assessed: 8, fixed: 0 })).toBeCloseTo(0.6);
    expect(feedbackWeight({ assessed: 1000, fixed: 1000 })).toBeLessThanOrEqual(1.5);
  });
});
