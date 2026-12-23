#!/usr/bin/env node
import { readFileSync } from 'fs';
import { join } from 'path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  listSystemFiles,
  parseSystemIndex,
  peers,
  repoInfo,
  type RepoFiles,
  SYSTEM_INDEX_RELATIVE_PATH,
  whoUses,
} from './systemEvidence.js';
import { SYSTEM_EVIDENCE_TOOLS } from './mcpSystem.js';

async function main(): Promise<void> {
  const workspaceRoot = process.env['VE_SYSTEM_WORKSPACE']?.trim() || process.cwd();
  const index = parseSystemIndex(readFileSync(join(workspaceRoot, SYSTEM_INDEX_RELATIVE_PATH), 'utf8'));
  let files: RepoFiles[] | undefined;
  const systemFiles = (): RepoFiles[] => (files ??= listSystemFiles(workspaceRoot, index));

  const server = new Server(
    { name: 'virtual-engineer-system', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: SYSTEM_EVIDENCE_TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, (request) => {
    const args = request.params.arguments ?? {};
    const text = (name: string): string | undefined => {
      const value = args[name];
      return typeof value === 'string' ? value : undefined;
    };
    let result: string;
    switch (request.params.name) {
      case 've_system_who_uses':
        result = whoUses({ workspaceRoot, index, files: systemFiles(), term: text('term') ?? '', pathContains: text('path_contains') });
        break;
      case 've_system_peers':
        result = peers({ workspaceRoot, index, files: systemFiles(), symbol: text('symbol') ?? '' });
        break;
      case 've_system_repo':
        result = repoInfo(index, text('repo'));
        break;
      default:
        throw new Error(`Unknown system evidence tool: ${request.params.name}`);
    }
    return { content: [{ type: 'text', text: result }] };
  });

  await server.connect(new StdioServerTransport());
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`FATAL: VE system evidence MCP server failed: ${message}\n`);
  process.exit(1);
});
