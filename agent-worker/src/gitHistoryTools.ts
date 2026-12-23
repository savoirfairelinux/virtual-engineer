/**
 * Read-only Git history tools for review sessions. Every path stays inside the
 * repository and every Git call goes through the hardened wrapper.
 */
import { realpathSync } from 'fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'path';
import { hardenedGitBounded } from './gitHardened.js';

const MAX_OUTPUT_CHARS = 20_000;
export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export class ToolInputError extends Error {}

function stringArg(args: Record<string, unknown>, name: string, required: true): string;
function stringArg(args: Record<string, unknown>, name: string, required?: false): string | undefined;
function stringArg(args: Record<string, unknown>, name: string, required = false): string | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === '') {
    if (required) throw new ToolInputError(`${name} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw new ToolInputError(`${name} must be a string`);
  return value;
}

function intArg(args: Record<string, unknown>, name: string, fallback: number, max: number): number {
  const value = args[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new ToolInputError(`${name} must be a positive integer`);
  }
  return Math.min(value, max);
}

/** Resolve a repository-relative path, refusing anything that leaves the repository. */
export function repositoryPath(repoPath: string, path: string | undefined): string {
  if (path === undefined) return '.';
  const root = realpathSync(repoPath);
  const candidate = resolve(root, path);
  const candidateRelative = relative(root, candidate);
  if (candidateRelative === '..' || candidateRelative.startsWith(`..${sep}`) || isAbsolute(candidateRelative)) {
    throw new ToolInputError(`Path is outside the repository: ${path}`);
  }

  let existing = candidate;
  let real: string;
  while (true) {
    try {
      real = realpathSync(existing);
      break;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))) {
        throw error;
      }
      const parent = dirname(existing);
      if (parent === existing) throw new ToolInputError(`No such path in the repository: ${path}`);
      existing = parent;
    }
  }
  const realRelative = relative(root, real);
  if (realRelative === '..' || realRelative.startsWith(`..${sep}`) || isAbsolute(realRelative)) {
    throw new ToolInputError(`Path is outside the repository: ${path}`);
  }
  return candidateRelative === '' ? '.' : candidateRelative;
}

const REVISION = /^(?:[0-9a-fA-F]{4,40}|HEAD(?:[~^]\d{0,3})*)$/;

export function truncate(text: string): string {
  return text.length <= MAX_OUTPUT_CHARS
    ? text
    : `${text.slice(0, MAX_OUTPUT_CHARS)}\n[... output truncated at ${MAX_OUTPUT_CHARS} characters ...]`;
}

const LOG_FORMAT = '--format=%h %ad %an%n    %s';

async function targetBranchRef(
  git: (args: string[]) => Promise<string>,
  targetBranch: string | undefined,
): Promise<string> {
  if (targetBranch === undefined) return 'HEAD';
  const branch = targetBranch.replace(/^refs\/(?:heads|remotes\/origin)\//, '');
  if (branch === '') throw new ToolInputError('target branch is required');
  const ref = `refs/remotes/origin/${branch}`;
  await git(['check-ref-format', ref]);
  return ref;
}

async function shallowBoundaryExclusions(
  git: (args: string[]) => Promise<string>,
  ref: string,
): Promise<string[]> {
  if ((await git(['rev-parse', '--is-shallow-repository'])).trim() !== 'true') return [];
  const roots = await git(['rev-list', '--max-parents=0', ref]);
  if (roots.includes('[... git output truncated after ')) {
    throw new Error('Cannot inspect all shallow history boundaries: Git output was truncated');
  }
  const exclusions: string[] = [];
  for (const hash of roots.trim().split(/\s+/).filter(Boolean)) {
    if (await hasRecordedParent(git, hash)) exclusions.push(`^${hash}`);
  }
  return exclusions;
}

async function hasRecordedParent(git: (args: string[]) => Promise<string>, hash: string): Promise<boolean> {
  const commit = await git(['cat-file', '-p', hash]);
  const headerEnd = commit.indexOf('\n\n');
  if (headerEnd < 0) throw new Error(`Cannot inspect commit headers for ${hash}`);
  return /^parent [a-f0-9]+$/m.test(commit.slice(0, headerEnd));
}

export async function runGitTool(
  repoPath: string,
  name: string,
  args: Record<string, unknown>,
  targetBranch?: string,
): Promise<string> {
  const git = (gitArgs: string[]): Promise<string> =>
    hardenedGitBounded(gitArgs, repoPath, undefined, { GIT_LITERAL_PATHSPECS: '1' });
  const historyRef = await targetBranchRef(git, targetBranch);
  switch (name) {
    case 'git_log': {
      const path = stringArg(args, 'path');
      const count = intArg(args, 'max_count', 20, 100);
      const pathArgs = path === undefined ? [] : ['--', repositoryPath(repoPath, path)];
      const exclusions = path === undefined ? [] : await shallowBoundaryExclusions(git, historyRef);
      return (await git(['log', '--date=short', LOG_FORMAT, `-n${count}`, historyRef, ...exclusions, ...pathArgs])) || 'No commits found.';
    }
    case 'git_show': {
      const revision = stringArg(args, 'commit', true);
      if (!REVISION.test(revision)) throw new ToolInputError('commit must be a commit hash or HEAD~n');
      const path = stringArg(args, 'path');
      const pathArgs = path === undefined ? [] : ['--', repositoryPath(repoPath, path)];
      const showRevision = revision.startsWith('HEAD') ? `${historyRef}${revision.slice('HEAD'.length)}` : revision;
      const hash = (await git(['rev-parse', '--verify', `${showRevision}^{commit}`])).trim();
      if ((await git(['rev-parse', '--is-shallow-repository'])).trim() === 'true'
        && (await git(['rev-list', '--parents', '-n1', hash])).trim() === hash
        && await hasRecordedParent(git, hash)) {
        throw new ToolInputError(`Cannot show a patch for commit ${hash}: parent history is unavailable in this shallow checkout.`);
      }
      return await git(['show', '--stat', '--patch', '--format=fuller', hash, ...pathArgs]);
    }
    case 'git_blame': {
      const path = repositoryPath(repoPath, stringArg(args, 'path', true));
      const start = intArg(args, 'start_line', 1, 1_000_000);
      const end = Math.max(start, intArg(args, 'end_line', start + 40, 1_000_000));
      return await git(['blame', '--no-textconv', '--date=short', `-L${start},${Math.min(end, start + 200)}`, historyRef, '--', path]);
    }
    case 'git_search_history': {
      const text = stringArg(args, 'text', true);
      if (text.includes('\n')) throw new ToolInputError('text must be a single line');
      const path = stringArg(args, 'path');
      const count = intArg(args, 'max_count', 20, 100);
      const pathArgs = path === undefined ? [] : ['--', repositoryPath(repoPath, path)];
      const exclusions = await shallowBoundaryExclusions(git, historyRef);
      return (await git(['log', '--date=short', LOG_FORMAT, `-n${count}`, historyRef, ...exclusions, `-S${text}`, ...pathArgs])) ||
        'No commit in the retained history added or removed this text.';
    }
    default:
      throw new ToolInputError(`Unknown tool: ${name}`);
  }
}

export const TOOL_DEFINITIONS = {
  git_log: {
    description: 'Recent commits of the target branch, optionally only those touching a path.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repository-relative file or directory' },
        max_count: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  git_show: {
    description: 'Message, file list and patch of one commit, optionally limited to a path.',
    inputSchema: {
      type: 'object',
      properties: {
        commit: { type: 'string', description: 'Commit hash or HEAD~n' },
        path: { type: 'string', description: 'Repository-relative path' },
      },
      required: ['commit'],
      additionalProperties: false,
    },
  },
  git_blame: {
    description: 'Commit, author and date of each target-branch line in a range of a file (at most 200 lines).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repository-relative file' },
        start_line: { type: 'integer', minimum: 1 },
        end_line: { type: 'integer', minimum: 1 },
      },
      required: ['path', 'start_line'],
      additionalProperties: false,
    },
  },
  git_search_history: {
    description: 'Target-branch commits that added or removed a piece of text (git log -S), optionally under a path.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Exact text, e.g. a function or constant name' },
        path: { type: 'string', description: 'Repository-relative path' },
        max_count: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
} as const;

