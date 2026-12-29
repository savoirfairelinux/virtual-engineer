import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { InlineReviewComment } from "../../src/interfaces.js";
import { computeCommentHash } from "../../src/review/commentHash.js";
import {
  findSystemCitations,
  loadCitationSources,
  verifySystemCitations,
} from "../../src/review/systemContext/citations.js";
import type { SystemMap } from "../../src/review/systemContext/registry.js";

const KEYS = ["seapath/ansible", "seapath/vm_manager"];

const map: SystemMap = {
  reviewed: { key: "seapath/ansible", targetBranch: "main" },
  members: [{ key: "seapath/vm_manager", localPath: "ve-review-context/seapath/vm_manager", commit: "963dbff0123456789abcdef" }],
  missing: [],
  truncated: [],
  edges: [],
};

let root: string | undefined;

afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function workspace(files: Record<string, string>): Promise<string> {
  root = await mkdtemp(join(tmpdir(), "ve-citations-"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

function comment(message: string): InlineReviewComment {
  return { file: "roles/vm/tasks/main.yml", line: 3, message, severity: "major" };
}

describe("findSystemCitations", () => {
  it("reads repository keys, workspace paths and en-dash ranges, and ignores escapes", () => {
    const text = "see `seapath/vm_manager/vm_manager/cluster.py:12`, " +
      "ve-review-context/seapath/vm_manager/setup.py:3–5, other/repo/x.py:1, " +
      "seapath/vm_manager/../secret:1 and seapath/ansible/roles/a.yml:7.";
    expect(findSystemCitations(text, KEYS)).toEqual([
      { repo: "seapath/vm_manager", path: "vm_manager/cluster.py", start: 12, end: 12 },
      { repo: "seapath/vm_manager", path: "setup.py", start: 3, end: 5 },
      { repo: "seapath/ansible", path: "roles/a.yml", start: 7, end: 7 },
    ]);
  });

  it("keeps systemd specifiers in cited paths", () => {
    expect(findSystemCitations("seapath/vm_manager/units/vm@%i.service:4", KEYS)).toEqual([
      { repo: "seapath/vm_manager", path: "units/vm@%i.service", start: 4, end: 4 },
    ]);
  });
});

describe("verifySystemCitations", () => {
  it("drops comments whose citations all fail, and quotes the cited code in the others", async () => {
    const cluster = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n");
    const dir = await workspace({ "ve-review-context/seapath/vm_manager/vm_manager/cluster.py": `${cluster}\n` });
    const comments = [
      comment("Disks leak: see seapath/vm_manager/vm_manager/cluster.py:5."),
      comment("Broken: seapath/vm_manager/vm_manager/cluster.py:40 and seapath/vm_manager/gone.py:1."),
      comment("No system citation here."),
    ];
    const sources = await loadCitationSources([JSON.stringify({ comments })], map, dir);
    const checked = verifySystemCitations(comments, sources);

    expect(checked.dropped.map((c) => c.message)).toEqual([comments[1]?.message]);
    expect(checked).toMatchObject({ verified: 1, broken: 2, annotated: 1 });
    expect(checked.comments[1]).toEqual(comments[2]);
    expect(checked.comments[0]?.message).toContain(
      "seapath/vm_manager/vm_manager/cluster.py:5 @ 963dbff01234\n```\n3  line 3\n4  line 4\n5  line 5\n6  line 6\n7  line 7\n```",
    );
    expect(computeCommentHash(checked.comments[0] ?? comments[0]!)).toBe(computeCommentHash(comments[0]!));
  });

  it("keeps a comment that has at least one valid citation", async () => {
    const dir = await workspace({ "ve-review-context/seapath/vm_manager/setup.py": "a\nb\nc\n" });
    const comments = [comment("seapath/vm_manager/setup.py:2-99 vs seapath/vm_manager/setup.py:2-3")];
    const checked = verifySystemCitations(comments, await loadCitationSources([comments[0]!.message], map, dir));

    expect(checked.dropped).toEqual([]);
    expect(checked).toMatchObject({ verified: 1, broken: 1, annotated: 1 });
    expect(checked.comments[0]?.message).toContain("seapath/vm_manager/setup.py:2-3 @ 963dbff01234\n```\n2  b\n3  c\n```");
  });

  it("counts broken citations without dropping comments that also cite an unchecked file", async () => {
    const dir = await workspace({ "ve-review-context/seapath/vm_manager/setup.py": "a\nb\nc\n" });
    const finding = comment("See seapath/vm_manager/missing.py:1 and seapath/vm_manager/setup.py:2.");
    const otherCitations = Array.from({ length: 39 }, (_, i) => `seapath/vm_manager/other${i}.py:1`);
    const sources = await loadCitationSources(["seapath/vm_manager/missing.py:1", ...otherCitations, finding.message], map, dir);

    expect(verifySystemCitations([finding], sources)).toEqual({
      comments: [finding], dropped: [], verified: 0, broken: 1, annotated: 0,
    });
  });

  it("finds citations right after an escaped newline once the messages are decoded", async () => {
    const dir = await workspace({ "ve-review-context/seapath/vm_manager/setup.py": "a\nb\nc\n" });
    const comments = [comment("Mismatch:\nseapath/vm_manager/setup.py:2")];
    const raw = JSON.stringify({ comments });

    expect(verifySystemCitations(comments, await loadCitationSources([raw], map, dir)).verified).toBe(0);
    expect(verifySystemCitations(comments, await loadCitationSources([raw, comments[0]!.message], map, dir)))
      .toMatchObject({ verified: 1, dropped: [] });
  });

  it("does not follow a cited link out of the checkout", async () => {
    const dir = await workspace({ "outside/secret.txt": "token\n", "ve-review-context/seapath/vm_manager/setup.py": "a\n" });
    await symlink(join(dir, "outside/secret.txt"), join(dir, "ve-review-context/seapath/vm_manager/leak.txt"));
    const comments = [comment("See seapath/vm_manager/leak.txt:1")];
    const checked = verifySystemCitations(comments, await loadCitationSources([comments[0]!.message], map, dir));

    expect(checked.dropped).toEqual(comments);
    expect(JSON.stringify(checked.comments)).not.toContain("token");
  });
});
