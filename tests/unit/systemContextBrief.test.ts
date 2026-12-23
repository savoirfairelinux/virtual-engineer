import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildBrief,
  buildBriefPromptSection,
  extractPathReferences,
  extractTemplatedPaths,
  type BriefItem,
} from "../../src/review/systemContext/brief.js";
import type { IndexedContract } from "../../src/review/systemContext/contracts.js";

let roots: string[] = [];
async function tree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ve-brief-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}
afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots = [];
});

const added = (path: string, ...lines: string[]): { path: string; patch: string } =>
  ({ path, patch: [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join("\n") });
const readText = (path: string): Promise<string> => readFile(path, "utf8");
const localPathOf = (repo: string): string => `ve-review-context/${repo}`;

function contract(name: string, change: IndexedContract["change"], occurrences: IndexedContract["occurrences"]): IndexedContract {
  return {
    name,
    kind: "config-var",
    change,
    origin: { path: "defaults/main.yml", line: 1 },
    files: occurrences.length,
    repos: [...new Set(occurrences.map((occurrence) => occurrence.repo))],
    occurrences,
  };
}

describe("extractPathReferences", () => {
  it("resolves relative paths that go through another member's directory", () => {
    const refs = extractPathReferences(
      [added(".github/workflows/build.yml", "if [ ! -f sources/meta-seapath/recipes-core/images/signing.inc ]; then", "cp docs/readme.md out/")],
      ["s/yocto-bsp", "s/meta-seapath", "s/docs"],
      "s/yocto-bsp",
    );
    expect(refs).toEqual([{
      origin: { path: ".github/workflows/build.yml", line: 1 },
      text: "sources/meta-seapath/recipes-core/images/signing.inc",
      repo: "s/meta-seapath",
      subPath: "recipes-core/images/signing.inc",
    }]);
  });
});

describe("extractTemplatedPaths", () => {
  it("turns placeholders into wildcards and skips paths that end on one", () => {
    const paths = extractTemplatedPaths([added("tasks/main.yml",
      "path: \"/etc/ssh/{{ livemigration_user }}/authorized_keys\"",
      "path: \"/home/{{ user }}\"",
      "dest: /usr/bin/ioperm.py")]);
    expect(paths.map((path) => path.text)).toEqual(["/etc/ssh/{{ livemigration_user }}/authorized_keys"]);
    const pattern = new RegExp(paths[0]!.pattern);
    expect(pattern.test("AuthorizedKeysFile /etc/ssh/%u/authorized_keys")).toBe(true);
    expect(pattern.test("/etc/ssh/authorized_keys")).toBe(false);
  });
});

describe("buildBrief", () => {
  it("ranks a dangling cross-repository path, then templated paths, then paired contracts, with snippets", async () => {
    const root = await tree({
      "meta/recipes-connectivity/openssh/openssh_%.bbappend": "do_install:append() {\n  sed -i \"s#AuthorizedKeysFile.*#AuthorizedKeysFile /etc/ssh/%u/authorized_keys#\" x\n}\n",
      "meta/recipes-core/images/host.bb": "require seapath-common.inc\n",
      "docs/vars.md": "Set `admin_group` in the inventory.\n",
    });
    const repos = [
      { key: "s/ansible", dir: join(root, "ansible") },
      { key: "s/meta-seapath", dir: join(root, "meta") },
      { key: "s/docs", dir: join(root, "docs") },
    ];
    const brief = await buildBrief({
      reviewedRepo: "s/ansible",
      changedFiles: [
        added("ci.yml", "test -f sources/meta-seapath/recipes-core/images/signing.inc", "cat sources/meta-seapath/recipes-core/images/host.bb"),
        added("tasks/main.yml", "path: \"/etc/ssh/{{ livemigration_user }}/authorized_keys\""),
        added("defaults/main.yml", "admin_group: libvirt"),
      ],
      contracts: [
        contract("admin_group", "added", [{ repo: "s/docs", path: "vars.md", line: 1, role: "uses" }]),
        contract("output_dir", "added", ["a", "b", "c", "d", "e"].map((repo) => ({ repo: `s/${repo}`, path: "x", line: 1, role: "uses" as const }))),
      ],
      edges: [],
      repos,
      members: [{ key: "s/meta-seapath", branch: "kirkstone" }, { key: "s/docs" }],
      readText,
    });

    expect(brief.map((item) => [item.kind, item.title])).toEqual([
      ["missing-path", "`sources/meta-seapath/recipes-core/images/signing.inc` does not exist in `s/meta-seapath` at branch `kirkstone`"],
      ["templated-path", "`/etc/ssh/{{ livemigration_user }}/authorized_keys` is also written by another repository"],
      ["contract", "`admin_group` (config-var, added) is used in 1 other repository"],
      ["path-reference", "`sources/meta-seapath/recipes-core/images/host.bb` is `recipes-core/images/host.bb` of `s/meta-seapath`"],
    ]);
    expect(brief[1]?.evidence[0]).toMatchObject({ repo: "s/meta-seapath", path: "recipes-connectivity/openssh/openssh_%.bbappend", line: 2 });
    expect(brief[1]?.evidence[0]?.snippet).toEqual([
      "   1  do_install:append() {",
      "   2>   sed -i \"s#AuthorizedKeysFile.*#AuthorizedKeysFile /etc/ssh/%u/authorized_keys#\" x",
      "   3  }",
      "   4  ",
    ]);
  });
});

describe("buildBrief feedback weighting", () => {
  it("reorders contracts by the outcomes of earlier findings citing their repositories", async () => {
    const root = await tree({ "a/x": "", "b/x": "" });
    const build = (repoWeight?: (repo: string) => number) => buildBrief({
      reviewedRepo: "s/ansible",
      changedFiles: [added("defaults/main.yml", "first_var: 1", "second_var: 2")],
      contracts: [
        contract("first_var", "added", [{ repo: "s/a", path: "x", line: 1, role: "uses" }]),
        contract("second_var", "added", [{ repo: "s/b", path: "x", line: 1, role: "uses" }]),
      ],
      edges: [],
      repos: [{ key: "s/a", dir: join(root, "a") }, { key: "s/b", dir: join(root, "b") }],
      members: [{ key: "s/a" }, { key: "s/b" }],
      readText,
      repoWeight,
    });

    expect((await build()).map((item) => item.title.split(" ")[0])).toEqual(["`first_var`", "`second_var`"]);
    expect((await build((repo) => (repo === "s/a" ? 0.6 : 1.4))).map((item) => item.title.split(" ")[0]))
      .toEqual(["`second_var`", "`first_var`"]);
  });
});

describe("buildBriefPromptSection", () => {
  it("keeps the most relevant items within the budget, dropping snippets before items", () => {
    const item = (title: string, score: number): BriefItem => ({
      kind: "contract",
      score,
      title,
      evidence: [{ repo: "s/meta", path: "a.bb", line: 3, snippet: ["   3> X = \"1\"".padEnd(150, " ")] }],
    });
    const items = [item("first", 3), item("second", 2), item("third", 1)];
    const full = buildBriefPromptSection({ reviewedRepo: "s/ansible", items, localPathOf, contextDir: "ve-review-context" });
    expect(full).toContain("- third");
    expect(full.match(/```/g)?.length).toBe(6);

    const tight = buildBriefPromptSection({ reviewedRepo: "s/ansible", items, localPathOf, contextDir: "ve-review-context", budget: 450 });
    expect(tight).toContain("- first\n  - ve-review-context/s/meta/a.bb:3\n    ```");
    expect(tight).toContain("- second\n  - ve-review-context/s/meta/a.bb:3\n");
    expect(tight).not.toContain("- third");
  });
});
