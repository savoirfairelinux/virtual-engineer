/**
 * Remote MCP servers that agents may call from their sandbox.
 *
 * An admin registers a server with its URL, header secrets, the tools it may
 * expose (each classified as `read` or `write`), and a ceiling per agent type.
 * An agent selects servers and may unlock write tools; the tools a run gets are
 * the enabled read tools, plus the enabled write tools only when both the
 * server's ceiling for the agent type and the agent allow writes.
 */
import type { AgentType } from "../interfaces.js";

export const MCP_SERVER_ACCESS_LEVELS = ["none", "read", "write"] as const;
export type McpServerAccess = (typeof MCP_SERVER_ACCESS_LEVELS)[number];
export type McpToolAccess = "read" | "write";

export interface McpToolRule {
  name: string;
  access: McpToolAccess;
  enabled: boolean;
}

export interface McpServerRecord {
  id: string;
  /** Also the MCP server key the agent sees; see {@link MCP_SERVER_NAME_PATTERN}. */
  name: string;
  description: string;
  transport: "http";
  url: string;
  /** Header name to stored value; values are encrypted at rest. */
  headers: Record<string, string>;
  tools: McpToolRule[];
  codingAccess: McpServerAccess;
  reviewAccess: McpServerAccess;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface AgentMcpServerBinding {
  mcpServerId: string;
  allowWrite: boolean;
}

/** A server resolved for one agent run: decrypted headers and the only tools the agent may call. */
export interface ResolvedMcpServer {
  name: string;
  description: string;
  url: string;
  headers: Record<string, string>;
  tools: string[];
}

/** Lower-case slug; names starting with `ve-` are reserved for VE's own servers. */
export const MCP_SERVER_NAME_PATTERN = /^(?!ve-)[a-z0-9][a-z0-9-]{0,39}$/;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const MAX_TOOLS = 200;
const MAX_HEADERS = 10;

export class McpServerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpServerConfigError";
  }
}

export function isMcpServerAccess(value: unknown): value is McpServerAccess {
  return typeof value === "string" && (MCP_SERVER_ACCESS_LEVELS as readonly string[]).includes(value);
}

/** The ceiling a server grants to agents of `agentType`. */
export function mcpServerCeiling(server: Pick<McpServerRecord, "codingAccess" | "reviewAccess">, agentType: AgentType): McpServerAccess {
  return agentType === "review" ? server.reviewAccess : server.codingAccess;
}

/** Tools an agent of `agentType` may call on `server`, given its own write opt-in. */
export function effectiveMcpTools(
  server: Pick<McpServerRecord, "tools" | "codingAccess" | "reviewAccess">,
  agentType: AgentType,
  allowWrite: boolean,
): string[] {
  const ceiling = mcpServerCeiling(server, agentType);
  if (ceiling === "none") return [];
  const writes = ceiling === "write" && allowWrite;
  return server.tools
    .filter((tool) => tool.enabled && (tool.access === "read" || writes))
    .map((tool) => tool.name);
}

/** Validate and normalize a remote MCP server URL. Header secrets travel with every call, so only HTTPS is accepted. */
export function normalizeMcpServerUrl(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") throw new McpServerConfigError("url is required");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new McpServerConfigError("url must be an absolute URL");
  }
  if (url.protocol !== "https:") throw new McpServerConfigError("url must use https");
  if (url.username !== "" || url.password !== "") {
    throw new McpServerConfigError("url must not contain credentials; use a header instead");
  }
  return url.toString();
}

/** `host:port` the sandbox needs egress to for `url`. */
export function mcpServerEgressHost(url: string): string {
  const parsed = new URL(url);
  return `${parsed.hostname}:${parsed.port || "443"}`;
}

export function parseMcpToolRules(raw: unknown): McpToolRule[] {
  if (!Array.isArray(raw)) throw new McpServerConfigError("tools must be a list");
  if (raw.length > MAX_TOOLS) throw new McpServerConfigError(`tools may list at most ${MAX_TOOLS} tools`);
  const seen = new Set<string>();
  return raw.map((item, index): McpToolRule => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new McpServerConfigError(`tools[${index}] must be an object`);
    }
    const { name, access, enabled } = item as Record<string, unknown>;
    if (typeof name !== "string" || !TOOL_NAME_PATTERN.test(name)) {
      throw new McpServerConfigError(`tools[${index}].name must be 1-128 letters, digits, '_', '.' or '-'`);
    }
    if (seen.has(name)) throw new McpServerConfigError(`tool '${name}' is listed twice`);
    seen.add(name);
    if (access !== "read" && access !== "write") {
      throw new McpServerConfigError(`tool '${name}' access must be read or write`);
    }
    if (enabled !== undefined && typeof enabled !== "boolean") {
      throw new McpServerConfigError(`tool '${name}' enabled must be a boolean`);
    }
    return { name, access, enabled: enabled ?? true };
  });
}

export function validateMcpHeaderNames(headers: Record<string, unknown>): void {
  const names = Object.keys(headers);
  if (names.length > MAX_HEADERS) throw new McpServerConfigError(`at most ${MAX_HEADERS} headers are allowed`);
  for (const name of names) {
    if (!HEADER_NAME_PATTERN.test(name)) {
      throw new McpServerConfigError(`header '${name}' must be 1-64 letters, digits or '-'`);
    }
    if (typeof headers[name] !== "string") throw new McpServerConfigError(`header '${name}' must be a string`);
  }
}

/** Agent providers whose worker registers MCP servers in the agent session. */
export const MCP_SERVER_AGENT_PROVIDERS: readonly string[] = ["copilot", "claude"];

/**
 * Validate an agent's MCP server selections against the servers and the
 * agent's configuration. Each server must exist and grant the agent type at
 * least read access, and write access when the selection unlocks writes.
 * Unchanged bindings can be retained when editing other selections.
 */
export async function validateAgentMcpServers(
  selections: readonly AgentMcpServerBinding[],
  agent: { type: AgentType; provider: string | null; nativeReview: boolean },
  getServer: (id: string) => Promise<Pick<McpServerRecord, "name" | "enabled" | "codingAccess" | "reviewAccess"> | null>,
  existingSelections: readonly AgentMcpServerBinding[] = [],
): Promise<AgentMcpServerBinding[]> {
  if (selections.length === 0) return [];
  if (agent.provider === null || !MCP_SERVER_AGENT_PROVIDERS.includes(agent.provider)) {
    throw new McpServerConfigError(`MCP servers require a ${MCP_SERVER_AGENT_PROVIDERS.join(" or ")} agent integration`);
  }
  if (agent.nativeReview) throw new McpServerConfigError("MCP servers require the VE direct review strategy");
  const seen = new Set<string>();
  const result: AgentMcpServerBinding[] = [];
  for (const selection of selections) {
    if (seen.has(selection.mcpServerId)) {
      throw new McpServerConfigError(`MCP server '${selection.mcpServerId}' is selected twice`);
    }
    seen.add(selection.mcpServerId);
    if (existingSelections.some(({ mcpServerId, allowWrite }) =>
      mcpServerId === selection.mcpServerId && allowWrite === selection.allowWrite)) {
      result.push(selection);
      continue;
    }
    const server = await getServer(selection.mcpServerId);
    if (server === null) throw new McpServerConfigError(`MCP server '${selection.mcpServerId}' not found`);
    if (!server.enabled) throw new McpServerConfigError(`MCP server '${server.name}' is disabled`);
    const ceiling = mcpServerCeiling(server, agent.type);
    if (ceiling === "none") {
      throw new McpServerConfigError(`MCP server '${server.name}' is not available to ${agent.type} agents`);
    }
    if (selection.allowWrite && ceiling !== "write") {
      throw new McpServerConfigError(`MCP server '${server.name}' does not allow write tools for ${agent.type} agents`);
    }
    result.push({ mcpServerId: selection.mcpServerId, allowWrite: selection.allowWrite });
  }
  return result;
}
