import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addedLineKeys,
  extractContractSymbols,
  extractLineSymbols,
  indexContracts,
} from "../../src/review/systemContext/contracts.js";
import { planSystemContext, prepareSystemContext } from "../../src/review/systemContext/prepare.js";
import type { ReviewChangeDetails, WorkspaceHandle } from "../../src/interfaces.js";

let roots: string[] = [];
async function tree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ve-contracts-"));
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

const names = (path: string, line: string): Record<string, string> =>
  Object.fromEntries(extractLineSymbols(path, line).map((symbol) => [symbol.name, symbol.kind]));

describe("extractLineSymbols", () => {
  it("reads the names each paradigm exposes to the rest of the system", () => {
    expect(names("roles/x/defaults/main.yml", "libvirt_unix_sock_group: \"{{ admin_group }}\"")).toEqual({
      libvirt_unix_sock_group: "config-var",
      admin_group: "config-var",
    });
    expect(names("recipes-core/x/x.bb", "SEAPATH_RT_CORES:append = \" ${KERNEL_CMDLINE_EXTRA}\""))
      .toEqual({ SEAPATH_RT_CORES: "build-var", KERNEL_CMDLINE_EXTRA: "build-var" });
    expect(names("scripts/run.sh", "export DEPLOY_TARGET_DIR=$BUILD_OUTPUT_DIR/x --skip-tests"))
      .toEqual({ DEPLOY_TARGET_DIR: "env-var", BUILD_OUTPUT_DIR: "env-var", "--skip-tests": "cli-option" });
    expect(names("tasks/main.yml", "systemctl restart virtqemud.socket; cat /etc/ssh/sshd_config"))
      .toEqual({ "virtqemud.socket": "service-unit", "/etc/ssh/sshd_config": "path" });
  });

  it("ignores keywords, CI expressions and prose", () => {
    expect(names("tasks/main.yml", "  loop_control: {{ item }} ${{ matrix.os }}")).toEqual({});
    expect(names("README.md", "Run non-root drop-in configuration as cluster-admin-user")).toEqual({});
    expect(names("tasks/main.yml", "# cluster-admin-user is set later")).toEqual({});
    expect(names("x.bb", "WORKDIR = \"${S}\"")).toEqual({});
  });
});

describe("extractContractSymbols", () => {
  it("tracks whether a name was added, removed or both, at its first changed line", () => {
    const patch = [
      "--- a/defaults/main.yml",
      "+++ b/defaults/main.yml",
      "@@ -3,3 +3,3 @@",
      " keep_me: 1",
      "-old_socket_group: libvirt",
      "+new_socket_group: libvirt",
      "@@ -20,2 +20,2 @@",
      "-mode: \"{{ shared_mode_var }}\"",
      "+mode: \"{{ shared_mode_var | default(1) }}\"",
    ].join("\n");
    const symbols = extractContractSymbols([{ path: "defaults/main.yml", patch }]);
    expect(symbols.find((s) => s.name === "old_socket_group")).toMatchObject({ change: "removed", origin: { line: 4 } });
    expect(symbols.find((s) => s.name === "new_socket_group")).toMatchObject({ change: "added", origin: { line: 4 } });
    expect(symbols.find((s) => s.name === "shared_mode_var")).toMatchObject({ change: "modified", origin: { line: 20 } });
    expect(symbols.some((s) => s.name === "keep_me")).toBe(false);
    expect([...addedLineKeys([{ path: "defaults/main.yml", patch }])]).toEqual(["defaults/main.yml:4", "defaults/main.yml:20"]);
  });
});

describe("indexContracts", () => {
  it("finds definitions and uses across repositories, skipping the change's own lines and generic names", async () => {
    const root = await tree({
      "defaults/main.yml": "new_socket_group: libvirt\n",
      "templates/libvirtd.conf.j2": "unix_sock_group = \"{{ old_socket_group }}\"\n",
      "ve-review-context/meta/recipes/libvirtd.conf": "unix_sock_group = \"libvirt\"\n",
      "ve-review-context/docs/admin.md": "Set `old_socket_group` in the inventory.\n",
      ...Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`ve-review-context/docs/page${i}.md`, "common_name_var\n"])),
    });
    const symbols = extractContractSymbols([
      { path: "defaults/main.yml", patch: "@@ -1 +1 @@\n-old_socket_group: libvirt\n+new_socket_group: libvirt" },
      { path: "templates/libvirtd.conf.j2", patch: "@@ -1 +1 @@\n-x\n+unix_sock_group = \"{{ common_name_var }}\"" },
    ]);
    const contracts = await indexContracts({
      repos: [
        { key: "s/ansible", dir: root },
        { key: "s/meta", dir: join(root, "ve-review-context/meta") },
        { key: "s/docs", dir: join(root, "ve-review-context/docs") },
      ],
      reviewedRepo: "s/ansible",
      symbols,
      addedLines: addedLineKeys([{ path: "defaults/main.yml", patch: "@@ -1 +1 @@\n-old_socket_group: libvirt\n+new_socket_group: libvirt" }]),
      readText: (path) => readFile(path, "utf8"),
      maxFiles: 4,
    });
    expect(contracts.map((c) => c.name)).toEqual(["old_socket_group", "unix_sock_group"]);
    expect(contracts[0]).toMatchObject({ change: "removed", repos: ["s/ansible", "s/docs"] });
    expect(contracts[1]?.occurrences).toEqual(expect.arrayContaining([
      { repo: "s/meta", path: "recipes/libvirtd.conf", line: 1, role: "defines" },
    ]));

  });
});

describe("prepareSystemContext contracts", () => {
  it("writes CONTRACTS.md and points the prompt to the brief of the contracts", async () => {
    const root = await tree({
      "defaults/main.yml": "seapath_admin_group: libvirt\n",
      "ve-review-context/s/meta-seapath/recipes/x.bb": "SEAPATH_ADMIN_GROUP = \"${seapath_admin_group}\"\n",
    });
    const details = { project: "s/ansible", targetBranch: "main", subject: "", description: "" } as ReviewChangeDetails;
    const plan = planSystemContext({
      config: { enabled: true, include: [], exclude: [] },
      discovered: ["s/meta-seapath"],
      details,
      changeText: "",
      changedFiles: [{ path: "defaults/main.yml", patch: "@@ -1 +1 @@\n-x: 1\n+seapath_admin_group: libvirt" }],
      projectId: "p" as never,
      integrationId: "i",
      buildCloneTarget: () => ({ cloneUrl: "file:///x", sshKeyPath: null, sshKnownHostsPath: null }),
    });
    const handle: WorkspaceHandle = { taskId: "t" as never, containerId: "", hostWorkspacePath: root };
    const prepared = await prepareSystemContext({ handle, details, plan });

    expect(prepared.event).toMatchObject({ contracts: 1, crossRepoContracts: 1 });
    expect(prepared.promptSection).toContain("1 item(s), most relevant first, in `ve-review-context/BRIEF.md`");
    expect(prepared.promptSection).not.toContain("SEAPATH_ADMIN_GROUP");
    const brief = await readFile(join(root, "ve-review-context/BRIEF.md"), "utf8");
    expect(brief).toContain([
      "- `seapath_admin_group` (config-var, added) is used in 1 other repository (change: defaults/main.yml:1)",
      "  - uses ve-review-context/s/meta-seapath/recipes/x.bb:1",
      "    ```",
      "       1> SEAPATH_ADMIN_GROUP = \"${seapath_admin_group}\"",
    ].join("\n"));
    const written = await readFile(join(root, "ve-review-context/CONTRACTS.md"), "utf8");
    expect(written).toContain("## `seapath_admin_group` (config-var, added)");
  });
});
