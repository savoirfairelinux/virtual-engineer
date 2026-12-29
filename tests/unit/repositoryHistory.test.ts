import { describe, expect, it } from "vitest";
import { collectRepositoryHistory } from "../../src/review/repositoryHistory.js";

const R = "\x1e";
const F = "\x1f";

describe("collectRepositoryHistory", () => {
  it("renders recent target-branch commits and per-file history", async () => {
    const calls: string[][] = [];
    const history = await collectRepositoryHistory(async (args) => {
      calls.push(args);
      if (args[0] === "rev-parse") return "false\n";
      if (args.at(-1) === "--") {
        return `${R}abc1234${F}2026-11-20${F}net: fix timeout\n\nLonger body.\n\nSigned-off-by: A <a@example.com>\n${R}def5678${F}2026-11-19${F}docs: typo\n`;
      }
      return args.at(-1) === "src/a.c" ? `${R}abc1234${F}2026-11-20${F}net: fix timeout\n` : "";
    }, { branch: "refs/heads/main", paths: ["src/a.c", "src/[ab].ts", "src/new.c", "src/a.c"] });

    const historyCalls = calls.filter((args) => args[0] === "--literal-pathspecs");
    expect(historyCalls[0]).toEqual(expect.arrayContaining(["--literal-pathspecs", "log", "refs/heads/main", "--"]));
    expect(historyCalls.every((args) => args[0] === "--literal-pathspecs")).toBe(true);
    expect(historyCalls.map((args) => args.at(-1))).toEqual(["--", "src/a.c", "src/[ab].ts", "src/new.c"]);
    expect(history).toBe([
      "### Recent commits on refs/heads/main",
      "",
      "commit abc1234 (2026-11-20)",
      "net: fix timeout\n\nLonger body.\n\nSigned-off-by: A <a@example.com>",
      "",
      "commit def5678 (2026-11-19)",
      "docs: typo",
      "",
      "### Recent commits touching the changed files",
      "",
      "`src/a.c`:",
      "- abc1234 2026-11-20 net: fix timeout",
    ].join("\n"));
  });

  it("returns nothing without history and bounds a long one", async () => {
    expect(await collectRepositoryHistory(async () => "", { branch: "main", paths: [] })).toBeUndefined();
    const long = await collectRepositoryHistory(
      async (args) => args.at(-1) === "--"
        ? Array.from({ length: 20 }, (_, i) => `${R}h${i}${F}2026-01-01${F}${"x".repeat(5_000)}`).join("")
        : "",
      { branch: "main", paths: [] },
    );
    expect(long?.length).toBeLessThan(16_100);
    expect(long).toMatch(/\[\.\.\. history truncated \.\.\.\]$/);
  });

  it("omits shallow-boundary commits from per-file history", async () => {
    const boundary = "b".repeat(40);
    const actualChange = "a".repeat(40);
    const calls: string[][] = [];
    const history = await collectRepositoryHistory(async (args) => {
      calls.push(args);
      if (args[0] === "rev-parse") return "true\n";
      if (args[0] === "rev-list") return `${boundary}\n`;
      if (args[0] === "cat-file") return `tree ${"c".repeat(40)}\nparent ${"d".repeat(40)}\n`;
      if (args.at(-1) === "--") return `${R}c123456${F}2026-11-20${F}review branch commit\n`;
      return [
        `${R}${boundary.slice(0, 7)}${F}2026-11-19${F}unrelated boundary commit`,
        `${R}${actualChange.slice(0, 7)}${F}2026-11-18${F}actual file change`,
      ].join("\n");
    }, { branch: "main", paths: ["src/a.ts"] });

    expect(history).toContain(`- ${actualChange.slice(0, 7)} 2026-11-18 actual file change`);
    expect(history).not.toContain("unrelated boundary commit");
    expect(calls.find((args) => args[0] === "--literal-pathspecs" && args.at(-1) === "src/a.ts"))
      .toContain("-n6");
  });

  it("limits per-file results after excluding a shallow boundary", async () => {
    const boundary = "b".repeat(40);
    const history = await collectRepositoryHistory(async (args) => {
      if (args[0] === "rev-parse") return "true\n";
      if (args[0] === "rev-list") return `${boundary}\n`;
      if (args[0] === "cat-file") return `tree ${"c".repeat(40)}\nparent ${"d".repeat(40)}\n`;
      if (args.at(-1) === "--") return `${R}c123456${F}2026-11-20${F}latest\n`;
      return Array.from({ length: 6 }, (_, index) =>
        `${R}a00000${index}${F}2026-11-19${F}file change ${index}`).join("\n");
    }, { branch: "main", paths: ["src/a.ts"] });

    expect(history).toContain("file change 4");
    expect(history).not.toContain("file change 5");
  });
});
