/**
 * Read-only code-intelligence tools for review sessions.
 *
 * The host selects tools through `REVIEW_CODE_TOOLS`. Before the agent session
 * opens, the worker indexes the repository with CodeGraph and builds the MCP
 * server configuration each provider registers. Nothing here contacts the
 * network: the binaries ship in the agent image and every index lives in the
 * sandbox.
 */
import { spawn } from 'child_process';
import type { LocalMcpServer } from './mcpServers.js';

export const REVIEW_CODE_TOOL_IDS = ['code_graph', 'git_history'] as const;
export type ReviewCodeTool = (typeof REVIEW_CODE_TOOL_IDS)[number];

export const TOOLS_DIR = process.env['VE_TOOLS_DIR'] ?? '/app/ve-tools';
const CODEGRAPH_BINARY = `${TOOLS_DIR}/codegraph/bin/codegraph`;
const GIT_HISTORY_SERVER_PATH = '/app/agent-worker/dist/gitHistoryServer.js';
const INDEX_TIMEOUT_MS = 180_000;

const CODE_GRAPH_TOOLS = ['codegraph_explore'] as const;
export const GIT_HISTORY_TOOLS = ['git_log', 'git_show', 'git_blame', 'git_search_history'] as const;

export interface PreparedReviewCodeTools {
  /** Sandbox-local MCP servers, registered like any other MCP server of the session. */
  servers: LocalMcpServer[];
  /** Appended to the user prompt; empty when nothing was prepared. */
  promptSection: string;
}

export function parseReviewCodeTools(raw: string | undefined): ReviewCodeTool[] {
  if (raw === undefined || raw.trim() === '') return [];
  const tools: ReviewCodeTool[] = [];
  for (const item of raw.split(',').map((value) => value.trim()).filter((value) => value !== '')) {
    const tool = REVIEW_CODE_TOOL_IDS.find((known) => known === item);
    if (tool === undefined) throw new Error(`Unknown review code tool "${item}"`);
    if (!tools.includes(tool)) tools.push(tool);
  }
  return tools;
}

function toolEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env['HOME'] ?? '/sandbox',
    ...extra,
  };
}

/** CodeGraph runs in the foreground only: no daemon, watcher, telemetry or update check. */
const CODEGRAPH_ENV = {
  CODEGRAPH_NO_DAEMON: '1',
  CODEGRAPH_NO_WATCH: '1',
  CODEGRAPH_TELEMETRY: '0',
  CODEGRAPH_NO_UPDATE_CHECK: '1',
};

/** Run a tool with stdin closed (indexers otherwise wait for interactive input) and a hard timeout. */
function runTool(command: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, env: toolEnv(CODEGRAPH_ENV), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { if (stdout.length < 16 * 1024 * 1024) stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8'); });
    const timer = setTimeout(() => child.kill('SIGKILL'), INDEX_TIMEOUT_MS);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolvePromise(stdout);
      else reject(new Error(`${command} ${args[0] ?? ''} exited with ${signal ?? code}: ${stderr.slice(-1500)}`));
    });
  });
}

async function indexCodeGraph(repoPath: string): Promise<void> {
  await runTool(CODEGRAPH_BINARY, ['init', repoPath], repoPath);
}

function codeGraphServer(repoPath: string): LocalMcpServer {
  return {
    name: 've-code-graph',
    description: 'Code graph of this checkout',
    command: CODEGRAPH_BINARY,
    args: ['serve', '--mcp', '--no-watch', '--no-telemetry', '--path', repoPath],
    env: toolEnv(CODEGRAPH_ENV),
    tools: CODE_GRAPH_TOOLS,
  };
}

function gitHistoryServer(repoPath: string, targetBranch: string): LocalMcpServer {
  return {
    name: 've-git-history',
    description: 'Git history of this checkout',
    command: 'node',
    args: [GIT_HISTORY_SERVER_PATH],
    env: toolEnv({ VE_REPO_PATH: repoPath, VE_REVIEW_TARGET_BRANCH: targetBranch }),
    tools: GIT_HISTORY_TOOLS,
  };
}

function toolGuidance(tools: ReviewCodeTool[]): string {
  const lines: string[] = [];
  if (tools.includes('code_graph')) {
    lines.push(
      '- Code graph (`ve-code-graph`): `codegraph_explore` takes a question or a list of symbol names and ' +
      'returns the source of the related symbols, the call paths between them, and what depends on them.',
    );
  }
  if (tools.includes('git_history')) {
    lines.push(
      '- Git history (`ve-git-history`): `git_log`, `git_show`, `git_blame` and `git_search_history` read the ' +
      'target branch history: why a line exists, how similar ' +
      'changes were made, and when a symbol appeared.',
    );
  }
  if (lines.length === 0) return '';
  return [
    '## Code intelligence tools',
    '',
    'These read-only tools are available in addition to file reads. Use them to find the callers and ' +
    'callees of the changed code, comparable implementations that set the repository conventions, and ' +
    'the history behind the lines being changed. Static analysis can miss dynamic calls; read the code ' +
    'before relying on a result.',
    '',
    ...lines,
  ].join('\n');
}

/**
 * Prepare the selected tools. A tool that fails to prepare is reported and
 * left out rather than failing the review.
 */
export async function prepareReviewCodeTools(
  requested: ReviewCodeTool[],
  repoPath: string,
  report: (event: string, data: Record<string, unknown>) => void,
  options: { registerServers: boolean; targetBranch: string },
): Promise<PreparedReviewCodeTools> {
  if (!options.registerServers) {
    for (const tool of requested) report('review.code_tool_unsupported', { tool });
    return { servers: [], promptSection: '' };
  }

  const servers: LocalMcpServer[] = [];
  const available: ReviewCodeTool[] = [];
  if (requested.includes('code_graph')) {
    const startedAt = Date.now();
    try {
      await indexCodeGraph(repoPath);
      report('review.code_tool_ready', { tool: 'code_graph', durationMs: Date.now() - startedAt });
      servers.push(codeGraphServer(repoPath));
      available.push('code_graph');
    } catch (err) {
      report('review.code_tool_failed', {
        tool: 'code_graph',
        durationMs: Date.now() - startedAt,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 2000),
      });
    }
  }
  if (requested.includes('git_history')) {
    servers.push(gitHistoryServer(repoPath, options.targetBranch));
    available.push('git_history');
  }
  return { servers, promptSection: toolGuidance(available) };
}
