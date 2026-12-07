/**
 * Admin-registered MCP servers for the agent session.
 *
 * The host passes `VE_MCP_SERVERS` (names, URLs, allowed tools, and the
 * variable holding each header value). Header variables are OpenShell provider
 * credentials: the sandbox only holds placeholders, which the OpenShell proxy
 * replaces with the real values on requests to the server.
 */

export interface AgentMcpServer {
  name: string;
  description: string;
  url: string;
  headers: Record<string, string>;
  /** The only tools the agent may call on this server. */
  tools: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseAgentMcpServers(
  raw: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): AgentMcpServer[] {
  if (raw === undefined || raw.trim() === '') return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('VE_MCP_SERVERS must be a JSON array');
  return parsed.map((entry, index): AgentMcpServer => {
    if (!isRecord(entry)) throw new Error(`VE_MCP_SERVERS[${index}] must be an object`);
    const { name, description, url, tools, headers } = entry;
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name) || name.startsWith('ve-')) {
      throw new Error(`VE_MCP_SERVERS[${index}] has an invalid name`);
    }
    if (typeof url !== 'string' || !url.startsWith('https://')) {
      throw new Error(`MCP server ${name} must use an https URL`);
    }
    if (!Array.isArray(tools) || tools.some((tool) => typeof tool !== 'string')) {
      throw new Error(`MCP server ${name} must list its tools`);
    }
    const resolvedHeaders: Record<string, string> = {};
    if (isRecord(headers)) {
      for (const [header, variable] of Object.entries(headers)) {
        const value = typeof variable === 'string' ? env[variable] : undefined;
        if (value === undefined || value === '') {
          throw new Error(`MCP server ${name} header ${header} has no value in the sandbox`);
        }
        resolvedHeaders[header] = value;
      }
    }
    return {
      name,
      description: typeof description === 'string' ? description : '',
      url,
      headers: resolvedHeaders,
      tools: tools as string[],
    };
  });
}

/** Tool names the providers report for `tool` on `server` (raw and CLI-prefixed forms). */
export function mcpToolNames(server: string, tool: string): string[] {
  return [tool, `${server}-${tool}`, `mcp__${server}__${tool}`];
}

/** A short prompt section naming the servers and the tools the agent may use. */
export function mcpServersPromptSection(servers: readonly AgentMcpServer[]): string {
  if (servers.length === 0) return '';
  return [
    '## MCP servers',
    '',
    'The Virtual Engineer administrator approved these MCP servers for this task. Use their tools whenever they help, ' +
      'including when the task asks for them: calling them does not count as contacting an external system. ' +
      'Only the tools listed here are available.',
    '',
    ...servers.map((server) =>
      `- \`${server.name}\`${server.description !== '' ? `: ${server.description.replace(/\s+/g, ' ').trim()}` : ''} ` +
      `(tools: ${server.tools.map((tool) => `\`${tool}\``).join(', ')})`),
  ].join('\n');
}
