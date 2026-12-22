import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgentMcpServers } from "../../src/agents/agentMcpServers.js";
import type { McpServerRecord } from "../../src/domain/mcpServers.js";
import { encryptToken } from "../../src/utils/encryption.js";
import { loadAgentMcpServers, mcpServersPromptSection, parseAgentMcpServers } from "../../agent-worker/src/mcpServers.js";
import { createReviewPermissionHandler, restrictMcpTools, restrictNetworkPermissionHandler } from "../../agent-worker/src/networkGuard.js";
import { buildCopilotSessionConfig } from "../../agent-worker/src/providers/copilot.js";
import { buildClaudeQueryOptions, denyUnlistedMcpTools } from "../../agent-worker/src/providers/claude.js";

const SECRET = "agent-mcp-test-secret-0123456789abcdef";

function server(overrides: Partial<McpServerRecord>): McpServerRecord {
  return {
    id: "s1",
    name: "tracker",
    description: "Issue tracker",
    transport: "http",
    url: "https://tracker.example.com/mcp",
    headers: { Authorization: encryptToken("Bearer tracker-secret", SECRET) },
    tools: [
      { name: "search", access: "read", enabled: true },
      { name: "create_issue", access: "write", enabled: true },
    ],
    codingAccess: "write",
    reviewAccess: "read",
    enabled: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe("resolveAgentMcpServers", () => {
  it("decrypts headers and keeps only the tools the agent type and selection allow", async () => {
    const source = {
      getAgentMcpServers: async () => [
        { binding: { mcpServerId: "s1", allowWrite: true }, server: server({}) },
        { binding: { mcpServerId: "s2", allowWrite: false }, server: server({ id: "s2", name: "off", enabled: false }) },
        { binding: { mcpServerId: "s3", allowWrite: false }, server: server({ id: "s3", name: "closed", reviewAccess: "none" }) },
      ],
    };

    expect(await resolveAgentMcpServers(source, { id: "a1", type: "coding" }, SECRET)).toEqual([
      expect.objectContaining({ name: "tracker", headers: { Authorization: "Bearer tracker-secret" }, tools: ["search", "create_issue"] }),
      expect.objectContaining({ name: "closed", tools: ["search"] }),
    ]);
    expect((await resolveAgentMcpServers(source, { id: "a1", type: "review" }, SECRET)).map(({ name, tools }) => [name, tools]))
      .toEqual([["tracker", ["search"]]]);
  });
});

describe("worker MCP servers", () => {
  const env = { VE_MCP_0_HEADER_0_TOKEN: "openshell:placeholder:1" };
  const raw = JSON.stringify([{
    name: "tracker",
    description: "Issue\ntracker",
    url: "https://tracker.example.com/mcp",
    tools: ["search"],
    headers: { Authorization: "VE_MCP_0_HEADER_0_TOKEN" },
  }]);

  it("reads header values from the sandbox environment", () => {
    const servers = parseAgentMcpServers(raw, env);
    expect(servers).toEqual([{
      name: "tracker",
      description: "Issue\ntracker",
      url: "https://tracker.example.com/mcp",
      tools: ["search"],
      headers: { Authorization: "openshell:placeholder:1" },
    }]);
    expect(mcpServersPromptSection(servers)).toContain("- `tracker`: Issue tracker (tools: `search`)");
    // The coding prompt forbids ticket-driven contact with external systems; approved MCP tools must stay usable.
    expect(mcpServersPromptSection(servers)).toContain("does not count as contacting an external system");
  });

  it("loads the uploaded configuration and fails explicitly if the file is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "ve-mcp-config-"));
    const file = join(dir, "servers.json");
    try {
      writeFileSync(file, raw);
      expect(loadAgentMcpServers({ ...env, VE_MCP_SERVERS_FILE: file })).toEqual(parseAgentMcpServers(raw, env));
      expect(() => loadAgentMcpServers({ ...env, VE_MCP_SERVERS_FILE: join(dir, "missing") })).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [[{ name: "ve-submission", url: "https://x.example.com", tools: [] }], /invalid name/],
    [[{ name: "tracker", url: "http://x.example.com", tools: [] }], /https/],
    [[{ name: "tracker", url: "https://x.example.com", tools: [], headers: { A: "MISSING" } }], /no value/],
  ])("rejects %j", (entries, message) => {
    expect(() => parseAgentMcpServers(JSON.stringify(entries), env)).toThrow(message);
  });

  const invocation = { sessionId: "s" };
  const mcp = (serverName: string, toolName: string) =>
    ({ kind: "mcp", serverName, toolName }) as unknown as Parameters<typeof restrictNetworkPermissionHandler>[0];
  const allowlist = new Map([["tracker", ["search"]]]);

  it("approves only listed tools of configured servers, in coding and review", () => {
    const coding = restrictMcpTools(restrictNetworkPermissionHandler, allowlist);
    const review = createReviewPermissionHandler("/workspace", allowlist);
    for (const handler of [coding, review]) {
      expect(handler(mcp("tracker", "search"), invocation)).not.toEqual(expect.objectContaining({ kind: "reject" }));
      expect(handler(mcp("tracker", "tracker-search"), invocation)).not.toEqual(expect.objectContaining({ kind: "reject" }));
      expect(handler(mcp("tracker", "create_issue"), invocation)).toEqual(expect.objectContaining({ kind: "reject" }));
    }
    expect(review(mcp("other", "search"), invocation)).toEqual(expect.objectContaining({ kind: "reject" }));
  });

  const mcpServers = parseAgentMcpServers(raw, env);
  const base = { model: "m", agentInstructions: "policy", cwd: "/sandbox/repo", timeoutMs: 1_000, mcpServers };

  it("registers servers as remote MCP servers limited to their tools in Copilot sessions", () => {
    const config = buildCopilotSessionConfig({ ...base, mode: "codegen" });
    expect(config.mcpServers?.["tracker"]).toEqual({
      type: "http",
      url: "https://tracker.example.com/mcp",
      headers: { Authorization: "openshell:placeholder:1" },
      tools: ["search"],
    });
    const native = buildCopilotSessionConfig({ ...base, mode: "review", reviewStrategy: "copilot_native", reviewOutputSchema: { type: "object" } });
    expect(native.mcpServers?.["tracker"]).toBeUndefined();
  });

  it("registers servers in Claude sessions and denies their unlisted tools", async () => {
    const review = buildClaudeQueryOptions({ ...base, mode: "review", reviewOutputSchema: { type: "object" } });
    expect(review.mcpServers?.["tracker"]).toEqual({ type: "http", url: "https://tracker.example.com/mcp", headers: { Authorization: "openshell:placeholder:1" } });
    expect(review.allowedTools).toContain("mcp__tracker__search");
    expect(review.allowedTools).not.toContain("mcp__tracker__create_issue");
    expect(review.hooks?.PreToolUse).toHaveLength(1);

    const codegen = buildClaudeQueryOptions({ ...base, mode: "codegen" });
    expect(codegen.hooks?.PreToolUse).toHaveLength(1);
    const hook = denyUnlistedMcpTools(["tracker"], ["mcp__tracker__search"]);
    const call = (toolName: string) => hook({ hook_event_name: "PreToolUse", tool_name: toolName } as never, undefined, { signal: new AbortController().signal });
    const reviewHook = review.hooks?.PreToolUse?.[0]?.hooks?.[0];
    expect(reviewHook).toBeDefined();
    expect(await reviewHook?.({ hook_event_name: "PreToolUse", tool_name: "mcp__tracker__create_issue" } as never, undefined, { signal: new AbortController().signal }))
      .toEqual(expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: "deny" }) }));
    expect(await call("mcp__tracker__search")).toEqual({});
    expect(await call("Bash")).toEqual({});
    expect(await call("mcp__tracker__create_issue")).toEqual({
      hookSpecificOutput: expect.objectContaining({ permissionDecision: "deny" }),
    });
  });
});
