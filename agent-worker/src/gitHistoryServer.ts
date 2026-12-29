#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { READ_ONLY, TOOL_DEFINITIONS, runGitTool, truncate } from './gitHistoryTools.js';
import { GIT_HISTORY_TOOLS } from './reviewCodeTools.js';

async function main(): Promise<void> {
  const repoPath = process.env['VE_REPO_PATH'];
  if (repoPath === undefined || repoPath === '') throw new Error('VE_REPO_PATH is required');
  const targetBranch = process.env['VE_REVIEW_TARGET_BRANCH'];
  if (targetBranch === undefined || targetBranch.trim() === '') {
    throw new Error('VE_REVIEW_TARGET_BRANCH is required');
  }
  const toolNames: readonly string[] = GIT_HISTORY_TOOLS;

  const server = new Server({ name: 'virtual-engineer-git-history', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: toolNames.map((name) => ({
      name,
      ...TOOL_DEFINITIONS[name as keyof typeof TOOL_DEFINITIONS],
      annotations: READ_ONLY,
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = request.params.arguments ?? {};
    if (!toolNames.includes(name)) {
      return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
    }
    try {
      const text = await runGitTool(repoPath, name, args, targetBranch);
      return { content: [{ type: 'text', text: truncate(text) }] };
    } catch (err) {
      return { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true };
    }
  });
  await server.connect(new StdioServerTransport());
}

main().catch((err: unknown) => {
  process.stderr.write(`FATAL: VE Git history MCP server failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
