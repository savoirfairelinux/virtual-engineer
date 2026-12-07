import type { AgentType } from "../interfaces.js";
import { effectiveMcpTools, type AgentMcpServerBinding, type McpServerRecord, type ResolvedMcpServer } from "../domain/mcpServers.js";
import { decryptToken } from "../utils/encryption.js";

export interface AgentMcpServerSource {
  getAgentMcpServers(agentId: string): Promise<Array<{ binding: AgentMcpServerBinding; server: McpServerRecord }>>;
}

/**
 * The MCP servers one run of the agent gets: enabled servers that still grant
 * the agent type at least one tool, with decrypted headers. A server the admin
 * disabled, narrowed to no tools, or closed to this agent type is left out.
 */
export async function resolveAgentMcpServers(
  source: AgentMcpServerSource | undefined,
  agent: { id: string; type: AgentType },
  adminAuthSecret: string | undefined,
): Promise<ResolvedMcpServer[]> {
  if (source === undefined) return [];
  const selections = await source.getAgentMcpServers(agent.id);
  const resolved: ResolvedMcpServer[] = [];
  for (const { binding, server } of selections) {
    if (!server.enabled) continue;
    const tools = effectiveMcpTools(server, agent.type, binding.allowWrite);
    if (tools.length === 0) continue;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(server.headers)) {
      headers[name] = decryptToken(value, adminAuthSecret);
    }
    resolved.push({ name: server.name, description: server.description, url: server.url, headers, tools });
  }
  return resolved;
}
