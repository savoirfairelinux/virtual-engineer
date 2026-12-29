import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSystemMcpServer } from "../../agent-worker/src/mcpSystem.js";
import { createReviewPermissionHandler } from "../../agent-worker/src/networkGuard.js";
import { buildCopilotSessionConfig } from "../../agent-worker/src/providers/copilot.js";
import {
  listSystemFiles,
  loadSystemIndex,
  parseSystemIndex,
  peers,
  repoInfo,
  termPattern,
  whoUses,
} from "../../agent-worker/src/systemEvidence.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ve-system-evidence-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const INDEX = JSON.stringify({
  reviewed: "s/ansible",
  targetBranch: "main",
  repos: [
    { key: "s/ansible", dir: "." },
    { key: "s/vm_manager", dir: "ve-review-context/s/vm_manager", commit: "963dbff04c354978", branch: "main", branches: ["main", "ci-integration"] },
    { key: "s/yocto-bsp", dir: "ve-review-context/s/yocto-bsp", branch: "", branches: ["main"] },
  ],
  pins: ["`s/vm_manager` at `963dbff04c35` (submodule in files/vm_manager)"],
});

function system(files: Record<string, string>) {
  const root = workspace({ "ve-review-context/system.json": INDEX, ...files });
  const index = parseSystemIndex(INDEX);
  return { root, index, files: listSystemFiles(root, index) };
}

describe("system evidence tools", () => {
  it("finds every user of a name across repositories, defining lines first", () => {
    const { root, index, files } = system({
      "roles/libvirt/defaults/main.yml": "libvirt_user: libvirtadmin\n",
      "ve-review-context/s/vm_manager/vm_manager/cluster.py": "def console(vm, ssh_user=\"libvirtadmin\"):\n",
      "ve-review-context/s/yocto-bsp/README": "nothing here\n",
    });

    const out = whoUses({ workspaceRoot: root, index, files, term: "libvirtadmin" });

    expect(out).toContain("found in 1 other repository and in the reviewed repository `s/ansible`");
    expect(out).toContain("- [uses] ve-review-context/s/vm_manager/vm_manager/cluster.py:1: def console(vm, ssh_user=\"libvirtadmin\"):");
    expect(out).toContain("Not mentioned in: `s/yocto-bsp`.");
    expect(out).not.toContain("system.json");
  });

  it("states when nothing outside the reviewed repository mentions a name", () => {
    const { root, index, files } = system({ "src/ioperm.py": "print('x')\n", "play.yml": "src: ../src/ioperm.py\n" });

    const out = whoUses({ workspaceRoot: root, index, files, term: "ioperm.py" });

    expect(out).toContain("No repository other than `s/ansible` mentions it");
    expect(out).toContain("- [defines] src/ioperm.py: (file name)");
  });

  it("matches absolute paths written with another repository's placeholders", () => {
    expect(termPattern("/etc/ssh/libvirtadmin/authorized_keys").test("AuthorizedKeysFile /etc/ssh/%u/authorized_keys")).toBe(true);
    expect(termPattern("/etc/ssh/{{ user }}/authorized_keys").test("path: /etc/ssh/admin/authorized_keys")).toBe(true);
    expect(termPattern("/etc/ssh/admin/authorized_keys").test("/etc/ssh/admin/authorized_keys2")).toBe(false);
  });

  it("lists files naming a new option's siblings, falling back to shorter prefixes", () => {
    const { root, index, files } = system({
      "conf/distro/common.inc": "SEAPATH_USE_LTTNG ?= \"0\"\n",
      "ve-review-context/s/yocto-bsp/seapath.conf.sample": "SEAPATH_KEYMAP='us'\nSEAPATH_COCKPIT='false'\nSEAPATH_RT_CORES='2-N'\n",
    });

    const out = peers({ workspaceRoot: root, index, files, symbol: "SEAPATH_USE_LTTNG" });

    expect(out).toContain("itself appears in 1 file(s): conf/distro/common.inc");
    expect(out).toContain("Files listing 3+ names with prefix `SEAPATH_` but not `SEAPATH_USE_LTTNG`");
    expect(out).toContain("- ve-review-context/s/yocto-bsp/seapath.conf.sample (s/yocto-bsp): 3: SEAPATH_COCKPIT, SEAPATH_KEYMAP, SEAPATH_RT_CORES");
  });

  it("reports a repository's revision, branches and pins", () => {
    const out = repoInfo(parseSystemIndex(INDEX), "vm_manager");

    expect(out).toContain("- revision: main @ 963dbff04c35");
    expect(out).toContain("- branches (2): `main`, `ci-integration`");
    expect(out).toContain("- pin: `s/vm_manager` at `963dbff04c35`");
  });

  it.each(["-", "."])("counts complete peer names separated by %s", (separator) => {
    const siblings = ["one", "two", "three"].map((suffix) => ["prefix", "old", suffix].join(separator));
    const symbol = ["prefix", "new", "option"].join(separator);
    siblings.push(`${symbol}${separator}extra`);
    const { root, index, files } = system({ "options.txt": siblings.map((name) => `${name}.`).join("\n") });

    expect(peers({ workspaceRoot: root, index, files, symbol }))
      .toContain(`- options.txt (s/ansible): 4: ${siblings.sort().join(", ")}`);
  });
});

describe("system evidence MCP wiring", () => {
  it("registers the server only when the host enabled it and wrote a system index", () => {
    const withIndex = system({});
    const server = buildSystemMcpServer(withIndex.root, true);
    const review = buildCopilotSessionConfig({
      model: "m", agentInstructions: "", cwd: withIndex.root, timeoutMs: 1, mode: "review", mcpServers: [server!],
    });

    expect(buildSystemMcpServer(workspace({}), true)).toBeNull();
    expect(buildSystemMcpServer(withIndex.root, false)).toBeNull();
    expect(review.mcpServers?.["ve-system"]).toMatchObject({
      type: "stdio",
      args: ["/app/agent-worker/dist/mcpSystemServer.js"],
      tools: ["ve_system_who_uses", "ve_system_peers", "ve_system_repo"],
    });
  });

  it("lets review sessions call only the read-only system tools", () => {
    const root = system({}).root;
    const server = buildSystemMcpServer(root, true)!;
    const handler = createReviewPermissionHandler(root, new Map([[server.name, server.tools]]));
    const ask = (serverName: string, toolName: string) =>
      handler({ kind: "mcp", serverName, toolName } as never, { sessionId: "s" });

    expect(ask("ve-system", "ve_system_who_uses")).not.toEqual(expect.objectContaining({ kind: "reject" }));
    expect(ask("ve-system", "ve-system-ve_system_peers")).not.toEqual(expect.objectContaining({ kind: "reject" }));
    expect(ask("ve-system", "write_file")).toEqual(expect.objectContaining({ kind: "reject" }));
    expect(ask("other", "ve_system_who_uses")).toEqual(expect.objectContaining({ kind: "reject" }));
  });
});

describe("loadSystemIndex", () => {
  it("drops repositories whose directory escapes the context directory", () => {
    const outside = workspace({ "secret.txt": "token" });
    const root = workspace({
      "ve-review-context/system.json": JSON.stringify({
        reviewed: "s/a",
        targetBranch: "main",
        repos: [
          { key: "s/a", dir: "." },
          { key: "s/b", dir: "ve-review-context/s/b" },
          { key: "up", dir: "ve-review-context/../.." },
          { key: "abs", dir: outside },
          { key: "link", dir: "ve-review-context/s/link" },
        ],
      }),
      "ve-review-context/s/b/main.c": "int b;",
    });
    symlinkSync(outside, join(root, "ve-review-context/s/link"));

    expect(loadSystemIndex(root).repos.map((repo) => repo.key)).toEqual(["s/a", "s/b"]);
  });

  it("refuses an index reached through a symbolic link", () => {
    const outside = workspace({ "system.json": JSON.stringify({ repos: [] }) });
    const root = workspace({});
    symlinkSync(outside, join(root, "ve-review-context"));

    expect(() => loadSystemIndex(root)).toThrow(/symbolic link/);
  });
});
