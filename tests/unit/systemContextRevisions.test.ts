import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applySubmodulePins,
  chooseSystemBranches,
  describePin,
  movedSubmodules,
  parseBitbakePins,
  parseGitmodules,
  parseManifestPins,
  readRevisionPins,
  readSubmodulePins,
  relevantManifests,
  type ExecGit,
  type RevisionPin,
} from "../../src/review/systemContext/revisions.js";
import { planSystemContext, prepareSystemContext, resolveSystemBranches } from "../../src/review/systemContext/prepare.js";
import type { ReviewChangeDetails, WorkspaceHandle } from "../../src/interfaces.js";

const PIN = "963dbff04c35".padEnd(40, "0");
const OLD = "80ab2ac02241".padEnd(40, "1");
const handle: WorkspaceHandle = { taskId: "t" as never, containerId: "", hostWorkspacePath: "" };

let roots: string[] = [];
async function tree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ve-revisions-"));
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

/** Fake git answering `ls-tree` with a gitlink and failing the commands listed in `failing`. */
function fakeGit(failing: string[] = []): { execGit: ExecGit; calls: string[] } {
  const calls: string[] = [];
  const execGit: ExecGit = async (_handle, args, subPath) => {
    const call = `${subPath ?? "."}: ${args.join(" ")}`;
    calls.push(call);
    if (failing.some((prefix) => args.join(" ").startsWith(prefix))) throw new Error(`failed: ${call}`);
    if (args[0] === "ls-tree") return `160000 commit ${PIN}\t${args[3] ?? ""}\n`;
    if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) return "main\n";
    if (args[0] === "rev-parse" && args.includes("--is-inside-work-tree")) return `true\n\n${OLD}\n`;
    return "";
  };
  return { execGit, calls };
}

describe("chooseSystemBranches", () => {
  it("uses the change's target branch where it exists, else the default branch", async () => {
    const choices = await chooseSystemBranches({
      repos: ["s/a", "s/b", "s/c"],
      targetBranch: "kirkstone",
      listBranches: async (repo) => {
        if (repo === "s/c") throw new Error("down");
        return repo === "s/a" ? ["main", "kirkstone"] : ["main"];
      },
    });
    expect(Object.fromEntries(choices)).toEqual({
      "s/a": { branch: "kirkstone", source: "same branch as the change", branches: ["main", "kirkstone"] },
      "s/b": { branch: "", source: "default branch (no `kirkstone` branch)", branches: ["main"] },
      "s/c": { branch: "", source: "default branch (branches unavailable)" },
    });
  });

  it("feeds the plan's clone targets and revision sources", async () => {
    const details = { project: "s/ansible", targetBranch: "kirkstone", subject: "", description: "" } as ReviewChangeDetails;
    const plan = planSystemContext({
      config: { enabled: true, include: [], exclude: [] },
      discovered: ["s/meta-seapath", "s/vm_manager"],
      details,
      changeText: "",
      projectId: "p" as never,
      integrationId: "i",
      buildCloneTarget: () => ({ cloneUrl: "file:///x", sshKeyPath: null, sshKnownHostsPath: null }),
    });
    const resolved = await resolveSystemBranches(plan, "kirkstone", async (repo) => (repo === "s/meta-seapath" ? ["kirkstone"] : []));
    expect(resolved.targets.map((target) => [target.repoKey, target.targetBranch])).toEqual([["s/meta-seapath", "kirkstone"], ["s/vm_manager", ""]]);
    expect(resolved.revisionSources["s/meta-seapath"]).toBe("same branch as the change");
    expect(resolved.branchLists).toEqual({ "s/meta-seapath": ["kirkstone"], "s/vm_manager": [] });
  });
});

describe("pin parsers", () => {
  it("reads submodules, repo manifests and BitBake recipes", () => {
    expect(parseGitmodules("[submodule \"vm\"]\n\tpath = files/vm_manager\n\turl = https://github.com/seapath/vm_manager.git\n"))
      .toEqual([{ path: "files/vm_manager", url: "https://github.com/seapath/vm_manager.git" }]);
    expect(parseManifestPins([
      "<manifest>",
      "  <default revision=\"kirkstone\" remote=\"gh\"/>",
      "  <project name=\"seapath/meta-seapath\" path=\"sources/meta-seapath\"/>",
      "  <project name=\"openembedded/bitbake\" revision=\"2.0\"/>",
      "</manifest>",
    ].join("\n"))).toEqual([
      { name: "seapath/meta-seapath", revision: "kirkstone", line: 3 },
      { name: "openembedded/bitbake", revision: "2.0", line: 4 },
    ]);
    expect(parseBitbakePins(`SRC_URI = "git://github.com/seapath/vm_manager.git;protocol=https;branch=main"\nSRCREV = "${PIN}"\n`))
      .toEqual([{ reference: "github.com/seapath/vm_manager.git", revision: PIN, branch: "main", line: 1 }]);
  });

  it("pairs each BitBake git URI with the SRCREV of its name", () => {
    const recipe = [
      "SRC_URI = \"git://github.com/seapath/vm_manager.git;name=vm;branch=main \\",
      "           git://github.com/seapath/ansible.git;name=ansible;branch=main\"",
      `SRCREV_vm = "${PIN}"`,
      `SRCREV_ansible = "${OLD}"`,
      "SRCREV_FORMAT = \"vm_ansible\"",
    ].join("\n");
    expect(parseBitbakePins(recipe).map((pin) => [pin.reference, pin.revision])).toEqual([
      ["github.com/seapath/vm_manager.git", PIN],
      ["github.com/seapath/ansible.git", OLD],
    ]);
  });

  it("detects the submodules a change moves", () => {
    const patch = `@@ -1 +1 @@\n-Subproject commit ${OLD}\n+Subproject commit ${PIN}`;
    expect(Object.fromEntries(movedSubmodules([{ path: "files/vm_manager", patch }, { path: "x.yml", patch: "+a" }])))
      .toEqual({ "files/vm_manager": OLD });
  });

  it("keeps only the manifest of the change's release", () => {
    const files = ["default.xml", "kirkstone.xml", "scarthgap.xml"];
    expect(relevantManifests(files, "kirkstone")).toEqual({ files: new Set(["kirkstone.xml"]), specific: true });
    expect(relevantManifests(files, "main")).toEqual({ files: new Set(["default.xml"]), specific: true });
    expect(relevantManifests(["dunfell.xml", "qli.xml"], "main")).toEqual({ files: new Set(["dunfell.xml", "qli.xml"]), specific: false });
  });
});

describe("readRevisionPins", () => {
  it("collects submodule, manifest and recipe pins on other members, the reviewed repository's own first", async () => {
    const root = await tree({
      ".gitmodules": "[submodule \"vm\"]\n\tpath = files/vm_manager\n\turl = git@github.com:seapath/vm_manager.git\n",
      "ve-review-context/s/repo-manifest/kirkstone.xml": "<manifest>\n<project name=\"seapath/ansible\" revision=\"kirkstone\"/>\n</manifest>\n",
      "ve-review-context/s/repo-manifest/scarthgap.xml": "<manifest>\n<project name=\"seapath/ansible\" revision=\"scarthgap\"/>\n</manifest>\n",
      "ve-review-context/s/meta-seapath/vm.bb": `SRC_URI = "git://github.com/seapath/vm_manager.git;branch=main"\nSRCREV = "${PIN}"\n`,
    });
    const { execGit } = fakeGit();
    const repos = [
      { key: "s/ansible", dir: root },
      { key: "s/repo-manifest", dir: join(root, "ve-review-context/s/repo-manifest") },
      { key: "s/meta-seapath", dir: join(root, "ve-review-context/s/meta-seapath") },
      { key: "s/vm_manager", dir: join(root, "ve-review-context/s/vm_manager") },
    ];
    const submodulePins = await readSubmodulePins({
      handle,
      reviewed: "s/ansible",
      repos,
      changedFiles: [{ path: "files/vm_manager", patch: `-Subproject commit ${OLD}\n+Subproject commit ${PIN}` }],
      execGit,
    });
    const pins = await readRevisionPins({ reviewed: "s/ansible", targetBranch: "kirkstone", repos, submodulePins });
    expect(pins.map((pin) => [pin.kind, pin.repo, pin.revision, pin.by, pin.previous])).toEqual([
      ["submodule", "s/vm_manager", PIN, "s/ansible", OLD],
      ["manifest", "s/ansible", "kirkstone", "s/repo-manifest", undefined],
      ["bitbake", "s/vm_manager", PIN, "s/meta-seapath", undefined],
    ]);
  });
});

describe("applySubmodulePins", () => {
  const pin = (): RevisionPin => ({ repo: "s/vm_manager", revision: PIN, kind: "submodule", by: "s/ansible", path: "files/vm_manager" });

  it("checks the clone out at the pin and records whether the branch contains it", async () => {
    const { execGit, calls } = fakeGit(["cat-file"]);
    const pins = [pin()];
    await applySubmodulePins({ handle, pins, localPathOf: () => "ve-review-context/s/vm_manager", execGit });
    expect(pins[0]).toMatchObject({ onBranch: true, checkedOut: true });
    expect(calls).toContain(`ve-review-context/s/vm_manager: fetch -q --depth=1 origin ${PIN}`);
    expect(calls).toContain(`ve-review-context/s/vm_manager: checkout -q --detach ${PIN}`);
  });

  it("fetches with the member's credentials when a fetcher is given", async () => {
    const { execGit, calls } = fakeGit(["cat-file"]);
    const fetches: string[] = [];
    const pins = [pin()];
    await applySubmodulePins({
      handle, pins, localPathOf: () => "ve-review-context/s/vm_manager", execGit,
      fetchRef: async (repo, ref, depth) => { fetches.push(`${repo} ${ref} ${depth}`); },
    });
    expect(pins[0]).toMatchObject({ checkedOut: true });
    expect(fetches).toContain(`s/vm_manager ${PIN} 1`);
    expect(calls.some((call) => call.includes("fetch"))).toBe(false);
  });

  it("flags an unreachable pin and leaves the clone on its branch", async () => {
    const { execGit, calls } = fakeGit(["merge-base", "cat-file", `fetch -q --depth=1`]);
    const pins = [pin()];
    await applySubmodulePins({ handle, pins, localPathOf: () => "ve-review-context/s/vm_manager", execGit });
    expect(pins[0]).toMatchObject({ onBranch: false, checkedOut: false });
    expect(calls.some((call) => call.includes("checkout"))).toBe(false);
    expect(describePin({ ...pins[0]!, previous: OLD }, "s/ansible", () => "ve-review-context/s/vm_manager")).toBe(
      "`s/vm_manager` at `963dbff04c35` (submodule in files/vm_manager); moved by this change from `80ab2ac02241`; "
        + "NOT among the last 200 commits of `main` of `s/vm_manager`: check that the pinned commit is merged there and not a "
        + "work-in-progress or force-pushed revision; could not be fetched; the clone stays on its branch",
    );
  });
});

describe("prepareSystemContext pins", () => {
  it("reads a submodule member's manifest at its pinned checkout", async () => {
    const manifest = (revision: string) => `<manifest><project name="s/ansible" revision="${revision}"/></manifest>\n`;
    const memberManifest = "ve-review-context/s/vm_manager/main.xml";
    const root = await tree({
      ".gitmodules": "[submodule \"vm\"]\n\tpath = files/vm_manager\n\turl = https://github.com/s/vm_manager\n",
      [memberManifest]: manifest("branch-tip-revision"),
    });
    const details = { project: "s/ansible", targetBranch: "main", subject: "", description: "" } as ReviewChangeDetails;
    const plan = planSystemContext({
      config: { enabled: true, include: [], exclude: [] },
      discovered: ["s/vm_manager"],
      details,
      changeText: "",
      projectId: "p" as never,
      integrationId: "i",
      buildCloneTarget: () => ({ cloneUrl: "file:///x", sshKeyPath: null, sshKnownHostsPath: null }),
    });
    const { execGit } = fakeGit();
    const prepared = await prepareSystemContext({
      handle: { ...handle, hostWorkspacePath: root },
      details,
      plan,
      execGit: async (...args) => {
        if (args[1][0] === "checkout" && args[2] === "ve-review-context/s/vm_manager") {
          await writeFile(join(root, memberManifest), manifest("pinned-revision"));
        }
        return execGit(...args);
      },
    });

    expect(prepared.map.pins).toContain(
      `\`s/ansible\` at \`pinned-revision\` (manifest in ${memberManifest}:1)`,
    );
    expect(prepared.map.pins).not.toEqual(expect.arrayContaining([expect.stringContaining("branch-tip-revision")]));
  });

  it("alerts on a moved submodule pin that is not on the member's branch", async () => {
    const root = await tree({
      ".gitmodules": "[submodule \"vm\"]\n\tpath = files/vm_manager\n\turl = https://github.com/seapath/vm_manager\n",
      "ve-review-context/s/vm_manager/setup.py": "name = 'vm_manager'\n",
    });
    const details = { project: "s/ansible", targetBranch: "main", subject: "", description: "" } as ReviewChangeDetails;
    const plan = planSystemContext({
      config: { enabled: true, include: [], exclude: [] },
      discovered: ["s/vm_manager"],
      details,
      changeText: "",
      changedFiles: [{ path: "files/vm_manager", patch: `-Subproject commit ${OLD}\n+Subproject commit ${PIN}` }],
      projectId: "p" as never,
      integrationId: "i",
      buildCloneTarget: () => ({ cloneUrl: "file:///x", sshKeyPath: null, sshKnownHostsPath: null }),
    });
    const { execGit } = fakeGit(["merge-base", "cat-file", "fetch -q --depth=1"]);
    const prepared = await prepareSystemContext({ handle: { ...handle, hostWorkspacePath: root }, details, plan, execGit });

    expect(prepared.event).toMatchObject({ pins: 1 });
    expect(prepared.promptSection).toContain("Revision pins to check:");
    expect(prepared.promptSection).toContain("moved by this change from `80ab2ac02241`; NOT among the last 200 commits");
  });
});
