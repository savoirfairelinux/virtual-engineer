import { existsSync } from 'fs';
import { join } from 'path';
import type { LocalMcpServer } from './mcpServers.js';
import { SYSTEM_INDEX_RELATIVE_PATH } from './systemEvidence.js';

export const SYSTEM_SERVER_NAME = 've-system';
const SYSTEM_SERVER_PATH = '/app/agent-worker/dist/mcpSystemServer.js';

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const SYSTEM_EVIDENCE_TOOLS = [
  {
    name: 've_system_who_uses',
    description:
      'Find every repository of the system that mentions a name, option, variable, user, file name or absolute path ' +
      '(paths also match other repositories\' placeholders such as %u, {{ var }} or ${VAR}). Lists defining lines first ' +
      'and states explicitly when no other repository mentions it.',
    inputSchema: {
      type: 'object',
      properties: {
        term: { type: 'string', description: 'Literal name, value, file name, or absolute path (at least 3 characters).' },
        path_contains: { type: 'string', description: 'Only search files whose repository-relative path contains this text.' },
      },
      required: ['term'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 've_system_peers',
    description:
      'For a new or renamed name such as PREFIX_NAME, list the files of the system (configuration templates, docs, ' +
      'option lists) that mention its siblings with the same prefix but not the name itself.',
    inputSchema: {
      type: 'object',
      properties: { symbol: { type: 'string', description: 'The name introduced or renamed by the change.' } },
      required: ['symbol'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 've_system_repo',
    description:
      'Directory, cloned revision, branches and revision pins of a repository of the system; all repositories when ' +
      'no repository is given. Use it to check that a referenced branch exists or is the maintained one.',
    inputSchema: {
      type: 'object',
      properties: { repo: { type: 'string', description: 'Repository key or its last path segment.' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
];

/**
 * Sandbox-local server over the system workspace, registered like the review code tools. Only the
 * host enables it (`REVIEW_SYSTEM_CONTEXT=1`, set once it wrote the index): a `system.json`
 * committed in the reviewed repository alone never turns it on.
 */
export function buildSystemMcpServer(
  workspaceRoot: string,
  enabled = process.env['REVIEW_SYSTEM_CONTEXT'] === '1',
): LocalMcpServer | null {
  if (!enabled || !existsSync(join(workspaceRoot, SYSTEM_INDEX_RELATIVE_PATH))) return null;
  return {
    name: SYSTEM_SERVER_NAME,
    description: 'Read-only evidence across the repositories of the reviewed system',
    command: 'node',
    args: [SYSTEM_SERVER_PATH],
    env: {
      PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
      VE_SYSTEM_WORKSPACE: workspaceRoot,
    },
    tools: SYSTEM_EVIDENCE_TOOLS.map((tool) => tool.name),
  };
}
