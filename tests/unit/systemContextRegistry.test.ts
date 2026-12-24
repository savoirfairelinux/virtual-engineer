import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isValidSystemRepoKey, normalizeSystemContextConfig } from "../../src/domain/systemContext.js";
import {
  buildSystemPromptSection,
  renderSystemMap,
  scanSystemEdges,
  selectSystemRepos,
} from "../../src/review/systemContext/registry.js";
import { planSystemContext, prepareSystemContext } from "../../src/review/systemContext/prepare.js";
import type { ReviewChangeDetails, WorkspaceHandle } from "../../src/interfaces.js";

const OFF = { enabled: true, include: [], exclude: [] };

let roots: string[] = [];
async function tree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ve-system-"));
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

describe("system repository keys", () => {
  it("accepts only keys that stay inside the context directory", () => {
    expect(isValidSystemRepoKey("seapath/ansible")).toBe(true);
    expect(isValidSystemRepoKey("group/sub/repo.name_1")).toBe(true);
    for (const key of ["", "../repo", "team/..", "team/./repo", "/abs", "team//repo", ".hidden", "team/repo/", "a b"]) {
      expect(isValidSystemRepoKey(key), key).toBe(false);
    }
  });

  it("normalizes stored configuration and ignores malformed values", () => {
    expect(normalizeSystemContextConfig({ enabled: "yes", include: [" a/b ", 3, "a/b", "../x"] }))
      .toEqual({ enabled: false, include: ["a/b"], exclude: [] });
    expect(normalizeSystemContextConfig(["a"])).toBeUndefined();
  });
});

describe("selectSystemRepos", () => {
  it("keeps the reviewed repository's namespace plus includes, minus excludes and itself", () => {
    const selection = selectSystemRepos({
      discovered: ["seapath/ansible", "seapath/meta-seapath", "seapath/docs", "other/tool", "seapath/vm_manager"],
      reviewedRepo: "seapath/ansible",
      config: { enabled: true, include: ["other/ci"], exclude: ["seapath/docs"] },
    });
    expect(selection).toEqual({ selected: ["other/ci", "seapath/meta-seapath", "seapath/vm_manager"], truncated: [] });
  });

  it("ranks repositories the change mentions ahead of the rest before applying the cap", () => {
    const selection = selectSystemRepos({
      discovered: ["s/a-repo", "s/b-repo", "s/vm_manager", "s/self"],
      reviewedRepo: "s/self",
      config: OFF,
      changeText: "+  - include_role: vm_manager",
      max: 2,
    });
    expect(selection).toEqual({ selected: ["s/vm_manager", "s/a-repo"], truncated: ["s/b-repo"] });
  });
});

describe("scanSystemEdges", () => {
  it("classifies URL references and mentions of distinctive names, ignoring common words", async () => {
    const ansible = await tree({
      ".gitmodules": "[submodule \"x\"]\n\turl = https://github.com/seapath/vm_manager.git\n",
      "roles/deploy/tasks/main.yml": "- name: install vm_manager\n- name: copy docs\n",
      ".github/workflows/ci.yml": "      - run: git clone https://github.com/seapath/ci\n",
    });
    const meta = await tree({
      "recipes/vm-manager/vm-manager.bb": "SRC_URI = \"git://github.com/seapath/vm_manager;branch=main\"\n",
      "doc.md": "Used with seapath/ansible playbooks\n",
    });
    const vm = await tree({ "README.md": "nothing here\n" });
    const ci = await tree({ "x.sh": "echo\n" });

    const edges = await scanSystemEdges(
      [
        { key: "seapath/ansible", dir: ansible },
        { key: "seapath/meta-seapath", dir: meta },
        { key: "seapath/vm_manager", dir: vm },
        { key: "seapath/ci", dir: ci },
      ],
      (path) => readFile(path, "utf8"),
    );

    const summary = edges.map((edge) => `${edge.from}>${edge.to}:${edge.kind}:${edge.count}`).sort();
    expect(summary).toEqual([
      "seapath/ansible>seapath/ci:git-clone:1",
      "seapath/ansible>seapath/vm_manager:mention:1",
      "seapath/ansible>seapath/vm_manager:submodule:1",
      "seapath/meta-seapath>seapath/ansible:url:1",
      "seapath/meta-seapath>seapath/vm_manager:bitbake-fetch:1",
    ]);
    expect(edges.find((edge) => edge.kind === "bitbake-fetch")?.examples).toEqual([{ path: "recipes/vm-manager/vm-manager.bb", line: 1 }]);
  });

  it("resolves a URL to the member with the same namespace, never another with the same name", async () => {
    const app = await tree({ ".gitmodules": "[submodule \"t\"]\n\turl = https://gitlab.example.com/other/tool.git\n" });
    const team = await tree({ "README.md": "x\n" });
    const other = await tree({ "README.md": "x\n" });

    const edges = await scanSystemEdges(
      [
        { key: "team/app", dir: app },
        { key: "team/tool", dir: team },
        { key: "other/tool", dir: other },
      ],
      (path) => readFile(path, "utf8"),
    );

    expect(edges.map((edge) => `${edge.from}>${edge.to}`)).toEqual(["team/app>other/tool"]);
  });
});

describe("system map rendering", () => {
  const map = {
    reviewed: { key: "s/ansible", targetBranch: "main" },
    members: [
      { key: "s/meta-seapath", localPath: "ve-review-context/s/meta-seapath", commit: "0123456789abcdef", branch: "", revisionSource: "default branch" },
    ],
    missing: ["s/gone"],
    truncated: [],
    edges: [
      { from: "s/meta-seapath", to: "s/ansible", kind: "url" as const, count: 2, examples: [{ path: "recipes/a.bb", line: 4 }] },
    ],
  };

  it("lists members with their revision and the links into the reviewed repository", () => {
    const text = renderSystemMap(map);
    expect(text).toContain("| s/meta-seapath | `ve-review-context/s/meta-seapath/` | default branch @ 0123456789ab | default branch |");
    expect(text).toContain("Unavailable (clone failed): `s/gone`.");
    expect(text).toContain("- `s/meta-seapath`: 2 (url ×2); e.g. ve-review-context/s/meta-seapath/recipes/a.bb:4");
  });

  it("introduces the context in the prompt only when a member was cloned", () => {
    expect(buildSystemPromptSection({ ...map, members: [] })).toBe("");
    const section = buildSystemPromptSection(map);
    expect(section).toContain("system of 2 repositories");
    expect(section).toContain("`s/meta-seapath` references this repository (url ×2)");
    expect(section).toContain("`<repository>/<path>:<line>`");
  });
});

describe("prepareSystemContext", () => {
  it("writes SYSTEM.md with the links found between the cloned checkouts", async () => {
    const root = await tree({
      "defaults/main.yml": "vm_manager_version: 1\n",
      "ve-review-context/s/vm_manager/setup.py": "name='vm_manager'\n",
      "ve-review-context/s/meta-seapath/recipes/x.bb": "SRC_URI = \"git://github.com/s/ansible;branch=main\"\n",
    });
    const details = { project: "s/ansible", targetBranch: "main", subject: "", description: "" } as ReviewChangeDetails;
    const plan = planSystemContext({
      config: OFF,
      discovered: ["s/ansible", "s/vm_manager", "s/meta-seapath"],
      details,
      changeText: "",
      projectId: "p" as never,
      integrationId: "i",
      buildCloneTarget: (d) => ({ cloneUrl: `file:///${d.project}`, sshKeyPath: null, sshKnownHostsPath: null }),
    });
    const handle: WorkspaceHandle = { taskId: "t" as never, containerId: "", hostWorkspacePath: root };

    const prepared = await prepareSystemContext({ handle, details, plan });

    expect(prepared.map.members.map((member) => member.key)).toEqual(["s/meta-seapath", "s/vm_manager"]);
    const written = await readFile(join(root, "ve-review-context", "SYSTEM.md"), "utf8");
    expect(written).toContain("- `s/meta-seapath`: 1 (bitbake-fetch ×1); e.g. ve-review-context/s/meta-seapath/recipes/x.bb:1");
    expect(prepared.event).toMatchObject({ selected: 2, links: 1 });
    const index = JSON.parse(await readFile(join(root, "ve-review-context", "system.json"), "utf8"));
    expect(index).toMatchObject({
      reviewed: "s/ansible",
      repos: [
        { key: "s/ansible", dir: "." },
        { key: "s/meta-seapath", dir: "ve-review-context/s/meta-seapath" },
        { key: "s/vm_manager", dir: "ve-review-context/s/vm_manager" },
      ],
    });
  });

  it("never writes the generated files through a link planted in the checkout", async () => {
    const outside = await tree({});
    const root = await tree({ "ve-review-context/s/vm_manager/setup.py": "x\n" });
    await symlink(join(outside, "stolen.md"), join(root, "ve-review-context", "SYSTEM.md"));
    const details = { project: "s/ansible", targetBranch: "main", subject: "", description: "" } as ReviewChangeDetails;
    const plan = planSystemContext({
      config: OFF,
      discovered: ["s/ansible", "s/vm_manager"],
      details,
      changeText: "",
      projectId: "p" as never,
      integrationId: "i",
      buildCloneTarget: (d) => ({ cloneUrl: `file:///${d.project}`, sshKeyPath: null, sshKnownHostsPath: null }),
    });

    const prepared = await prepareSystemContext({ handle: { taskId: "t" as never, containerId: "", hostWorkspacePath: root }, details, plan });

    expect(prepared.indexWritten).toBe(true);
    await expect(readFile(join(outside, "stolen.md"), "utf8")).rejects.toThrow();
    expect(await readFile(join(root, "ve-review-context", "SYSTEM.md"), "utf8")).toContain("s/vm_manager");
  });
});
