/**
 * Read-only evidence queries over the system clones a review workspace carries under
 * `ve-review-context/` (see the orchestrator's `review/systemContext`). Served to the review agent
 * by `mcpSystemServer.ts`; nothing here runs git, builds, or writes.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from 'fs';
import { isAbsolute, join, relative } from 'path';

export const SYSTEM_CONTEXT_DIR = 've-review-context';
export const SYSTEM_INDEX_RELATIVE_PATH = `${SYSTEM_CONTEXT_DIR}/system.json`;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 200_000;
const MAX_HITS_PER_REPO = 6;
const MAX_REPOS_LISTED = 25;
const SKIPPED_DIRS = new Set(['.git', 'node_modules', '.repo', '__pycache__', '.venv', 'venv']);

export interface SystemIndexRepo {
  key: string;
  /** Workspace-relative directory; `.` for the reviewed repository. */
  dir: string;
  commit?: string;
  branch?: string;
  revisionSource?: string;
  /** Branches the forge lists for the repository, when known. */
  branches?: string[];
}

export interface SystemIndex {
  reviewed: string;
  targetBranch: string;
  repos: SystemIndexRepo[];
  pins?: string[];
}

export function parseSystemIndex(raw: string): SystemIndex {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) throw new Error('system index must be a JSON object');
  const record = parsed as Record<string, unknown>;
  const repos = Array.isArray(record['repos']) ? record['repos'] : [];
  return {
    reviewed: typeof record['reviewed'] === 'string' ? record['reviewed'] : '',
    targetBranch: typeof record['targetBranch'] === 'string' ? record['targetBranch'] : '',
    repos: repos
      .filter((repo): repo is Record<string, unknown> => typeof repo === 'object' && repo !== null)
      .filter((repo) => typeof repo['key'] === 'string' && typeof repo['dir'] === 'string')
      .map((repo) => ({
        key: repo['key'] as string,
        dir: repo['dir'] as string,
        ...(typeof repo['commit'] === 'string' ? { commit: repo['commit'] } : {}),
        ...(typeof repo['branch'] === 'string' ? { branch: repo['branch'] } : {}),
        ...(typeof repo['revisionSource'] === 'string' ? { revisionSource: repo['revisionSource'] } : {}),
        ...(Array.isArray(repo['branches']) ? { branches: repo['branches'].map(String) } : {}),
      })),
    ...(Array.isArray(record['pins']) ? { pins: record['pins'].map(String) } : {}),
  };
}

/**
 * A repository directory the tools may read: the reviewed checkout (`.`) or a directory under
 * `ve-review-context/` reached without `..` or any symbolic link, so an index naming another
 * location (or a checkout planting a link) cannot widen what the tools expose.
 */
export function isSystemRepoDir(workspaceRoot: string, dir: string): boolean {
  if (dir === '.') return true;
  if (isAbsolute(dir) || !dir.startsWith(`${SYSTEM_CONTEXT_DIR}/`)) return false;
  if (dir.split(/[\\/]/).some((segment) => segment === '..' || segment === '')) return false;
  try {
    const root = realpathSync(workspaceRoot);
    return realpathSync(join(workspaceRoot, dir)) === join(root, dir) && statSync(join(root, dir)).isDirectory();
  } catch {
    return false;
  }
}

/** Read the host-written index, keeping only repositories whose directory passes `isSystemRepoDir`. */
export function loadSystemIndex(workspaceRoot: string): SystemIndex {
  const indexPath = join(workspaceRoot, SYSTEM_INDEX_RELATIVE_PATH);
  if (realpathSync(indexPath) !== join(realpathSync(workspaceRoot), SYSTEM_INDEX_RELATIVE_PATH)) {
    throw new Error('system index must not be reached through a symbolic link');
  }
  const index = parseSystemIndex(readFileSync(indexPath, 'utf8'));
  return { ...index, repos: index.repos.filter((repo) => isSystemRepoDir(workspaceRoot, repo.dir)) };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Same shape as the orchestrator's contract `definesPattern`: assignments, keys, options, functions. */
export function definesPattern(name: string): RegExp {
  const n = escapeRegExp(name);
  return new RegExp(
    `^\\s*(?:-\\s+)?(?:export\\s+|ENV\\s+|local\\s+|readonly\\s+)?${n}(?::[A-Za-z0-9_\${}.-]+)*\\s*(?::(?!:)|\\?\\?=|\\?=|:=|\\+=|=\\+|\\.=|=\\.|=)` +
      `|add_argument\\(\\s*['"]${n}['"]|\\bdef\\s+${n}\\b|\\b(?:Environment|ExecStart)=.*\\b${n}=`,
  );
}

const PLACEHOLDER = '(?:\\{\\{[^}]*\\}\\}|%[A-Za-z]|\\$\\{[^}]+\\}|\\$[A-Za-z_][A-Za-z0-9_]*|\\*|<[^>/]+>)';

/**
 * Pattern for a search term. Absolute paths match segment by segment, each literal segment also
 * matching another repository's placeholder (`/etc/ssh/%u/...` for `/etc/ssh/admin/...`), and the
 * term's own placeholders matching any segment. Anything else is matched literally, as a word when it
 * starts and ends with word characters.
 */
export function termPattern(term: string): RegExp {
  if (/^(?:\/(?:\{\{[^}]*\}\}|[^\s/])+){2,}\/?$/.test(term)) {
    const segments = term.replace(/\/$/, '').split('/').slice(1);
    const placeholder = new RegExp(`^${PLACEHOLDER}$`);
    const body = segments
      .map((segment) => (placeholder.test(segment) ? '[^/\\s"\'`]+' : `(?:${escapeRegExp(segment)}|${PLACEHOLDER})`))
      .join('/');
    return new RegExp(`(?<![\\w.-])/${body}(?![\\w.-])`);
  }
  const literal = escapeRegExp(term);
  const before = /^\w/.test(term) ? '(?<![A-Za-z0-9_])' : '';
  const after = /\w$/.test(term) ? '(?![A-Za-z0-9_])' : '';
  return new RegExp(`${before}${literal}${after}`);
}

export interface RepoFiles {
  repo: SystemIndexRepo;
  /** Paths relative to the repository directory. */
  files: string[];
}

/** Text files of each repository; members nested in the reviewed repository are not listed twice. */
export function listSystemFiles(workspaceRoot: string, index: SystemIndex): RepoFiles[] {
  const memberDirs = new Set(index.repos.filter((repo) => repo.dir !== '.').map((repo) => join(workspaceRoot, repo.dir)));
  let budget = MAX_FILES;
  return index.repos.map((repo) => {
    const root = join(workspaceRoot, repo.dir);
    const files: string[] = [];
    const walk = (dir: string): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (budget <= 0) return;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (SKIPPED_DIRS.has(entry.name) || (memberDirs.has(path) && path !== root)) continue;
          if (repo.dir === '.' && entry.name === 've-review-context') continue;
          walk(path);
        } else if (entry.isFile()) {
          files.push(relative(root, path));
          budget -= 1;
        }
      }
    };
    walk(root);
    return { repo, files: files.sort() };
  });
}

function readText(path: string): string | null {
  try {
    if (statSync(path).size > MAX_FILE_BYTES) return null;
    const buffer = readFileSync(path);
    if (buffer.subarray(0, 8192).includes(0)) return null;
    return buffer.toString('utf8');
  } catch {
    return null;
  }
}

export interface Hit {
  path: string;
  line: number;
  text: string;
  role: 'defines' | 'uses';
}

function location(repo: SystemIndexRepo, path: string): string {
  return repo.dir === '.' ? path : `${repo.dir}/${path}`;
}

function revision(repo: SystemIndexRepo): string {
  const branch = repo.branch !== undefined && repo.branch !== '' ? repo.branch : 'default branch';
  return repo.commit !== undefined ? `${branch} @ ${repo.commit.slice(0, 12)}` : branch;
}

function clip(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed;
}

/** Every repository of the system that mentions `term`, with the defining lines first. */
export function whoUses(input: {
  workspaceRoot: string;
  index: SystemIndex;
  files: readonly RepoFiles[];
  term: string;
  pathContains?: string | undefined;
}): string {
  const term = input.term.trim();
  if (term.length < 3) return 'The term must have at least 3 characters.';
  const pattern = termPattern(term);
  const defines = /^[\w.-]+$/.test(term) ? definesPattern(term) : null;
  const found: { repo: SystemIndexRepo; hits: Hit[]; files: number }[] = [];
  for (const { repo, files } of input.files) {
    const hits: Hit[] = [];
    const matchedFiles = new Set<string>();
    for (const path of files) {
      if (input.pathContains !== undefined && !path.includes(input.pathContains)) continue;
      const pathMatch = pattern.test(`/${path}`) && !term.startsWith('/');
      const text = readText(join(input.workspaceRoot, repo.dir, path));
      if (pathMatch) {
        matchedFiles.add(path);
        hits.push({ path, line: 0, text: '(file name)', role: 'defines' });
      }
      if (text === null) continue;
      const lines = text.split('\n');
      lines.forEach((line, index) => {
        if (!pattern.test(line)) return;
        matchedFiles.add(path);
        hits.push({ path, line: index + 1, text: clip(line), role: defines?.test(line) === true ? 'defines' : 'uses' });
      });
    }
    if (hits.length > 0) found.push({ repo, hits, files: matchedFiles.size });
  }
  const reviewed = input.index.reviewed;
  const others = found.filter((entry) => entry.repo.key !== reviewed);
  const own = found.find((entry) => entry.repo.key === reviewed);
  const silent = input.index.repos.filter((repo) => repo.key !== reviewed && !found.some((entry) => entry.repo.key === repo.key));
  const lines = [
    `\`${term}\`${input.pathContains !== undefined ? ` in paths containing \`${input.pathContains}\`` : ''}: searched ${input.index.repos.length} repositories ` +
      `of the system at the revisions listed by ve_system_repo; found in ${others.length} other ${others.length === 1 ? 'repository' : 'repositories'}` +
      `${own !== undefined ? ` and in the reviewed repository \`${reviewed}\`` : ''}.`,
  ];
  if (others.length === 0) {
    lines.push(`No repository other than \`${reviewed}\` mentions it (absence in these clones, not proof that nothing outside the system does).`);
  }
  const ordered = [...(own !== undefined ? [own] : []), ...others.sort((a, b) => b.hits.length - a.hits.length)];
  for (const entry of ordered.slice(0, MAX_REPOS_LISTED)) {
    const definers = entry.hits.filter((hit) => hit.role === 'defines').length;
    lines.push('', `## ${entry.repo.key}${entry.repo.key === reviewed ? ' (reviewed)' : ''}: ${entry.hits.length} line(s) in ${entry.files} file(s), ${definers} defining`);
    const shown = [...entry.hits].sort((a, b) => (a.role === b.role ? 0 : a.role === 'defines' ? -1 : 1)).slice(0, MAX_HITS_PER_REPO);
    for (const hit of shown) {
      lines.push(`- [${hit.role}] ${location(entry.repo, hit.path)}${hit.line > 0 ? `:${hit.line}` : ''}: ${hit.text}`);
    }
    if (entry.hits.length > shown.length) lines.push(`- ... ${entry.hits.length - shown.length} more; narrow with path_contains.`);
  }
  if (ordered.length > MAX_REPOS_LISTED) lines.push('', `... and ${ordered.length - MAX_REPOS_LISTED} more repositories.`);
  if (silent.length > 0 && others.length > 0) {
    lines.push('', `Not mentioned in: ${silent.map((repo) => `\`${repo.key}\``).join(', ')}.`);
  }
  return lines.join('\n');
}

/**
 * Where the system lists the siblings of `symbol` but not `symbol` itself: configuration templates,
 * documentation and option lists that a new or renamed name usually also belongs in. Siblings share a
 * prefix ending at one of the name's `_`, `-` or `.` separators; longer prefixes are tried first, and
 * shorter ones need more siblings in a file to count.
 */
export function peers(input: {
  workspaceRoot: string;
  index: SystemIndex;
  files: readonly RepoFiles[];
  symbol: string;
}): string {
  const symbol = input.symbol.trim();
  const cuts = [...symbol.matchAll(/[_.-]/g)].map((m) => m.index ?? 0).filter((cut) => cut >= 3).reverse();
  if (!/^[\w.-]+$/.test(symbol) || cuts.length === 0) {
    return `\`${symbol}\` has no prefix to compare (expected a name like PREFIX_NAME, prefix-name or prefix.name).`;
  }
  const levels = cuts.map((cut, depth) => ({
    prefix: symbol.slice(0, cut + 1),
    minimum: 2 + depth,
    pattern: new RegExp(`(?<![\\w.-])${escapeRegExp(symbol.slice(0, cut + 1))}[\\w.-]*\\w`, 'g'),
    gaps: [] as { where: string; repo: string; names: string[] }[],
  }));
  const self = new RegExp(`(?<![\\w.-])${escapeRegExp(symbol)}(?![.-]*\\w)`);
  const present: string[] = [];
  for (const { repo, files } of input.files) {
    for (const path of files) {
      const text = readText(join(input.workspaceRoot, repo.dir, path));
      if (text === null) continue;
      if (self.test(text)) {
        present.push(location(repo, path));
        continue;
      }
      for (const level of levels) {
        const names = new Set([...text.matchAll(level.pattern)].map((m) => m[0]));
        if (names.size >= level.minimum) level.gaps.push({ where: location(repo, path), repo: repo.key, names: [...names].sort() });
      }
    }
  }
  const lines = [
    `Siblings of \`${symbol}\` across ${input.index.repos.length} repositories.`,
    `\`${symbol}\` itself appears in ${present.length} file(s)${present.length > 0 ? `: ${present.slice(0, 10).join(', ')}${present.length > 10 ? ', ...' : ''}` : ''}.`,
  ];
  const shown = new Set<string>();
  for (const level of levels) {
    const gaps = level.gaps
      .filter((gap) => !shown.has(gap.where))
      .sort((a, b) => b.names.length - a.names.length || a.where.localeCompare(b.where));
    if (gaps.length === 0) continue;
    lines.push('', `Files listing ${level.minimum}+ names with prefix \`${level.prefix}\` but not \`${symbol}\` (most first):`);
    for (const gap of gaps.slice(0, 10)) {
      shown.add(gap.where);
      const names = gap.names.slice(0, 8).join(', ');
      lines.push(`- ${gap.where} (${gap.repo}): ${gap.names.length}: ${names}${gap.names.length > 8 ? ', ...' : ''}`);
    }
    if (gaps.length > 10) lines.push(`- ... and ${gaps.length - 10} more files.`);
  }
  if (shown.size === 0) lines.push('No file lists its siblings without it.');
  return lines.join('\n');
}

/** Revision, directory and branches of one repository, or of all of them. */
export function repoInfo(index: SystemIndex, key?: string): string {
  const wanted = key?.trim() ?? '';
  const repos = wanted === '' ? index.repos : index.repos.filter((repo) => repo.key === wanted || repo.key.endsWith(`/${wanted}`));
  if (repos.length === 0) {
    return `\`${wanted}\` is not part of the cloned system. Members: ${index.repos.map((repo) => `\`${repo.key}\``).join(', ')}.`;
  }
  const lines: string[] = [];
  for (const repo of repos) {
    lines.push(`## ${repo.key}${repo.key === index.reviewed ? ` (reviewed, target branch \`${index.targetBranch}\`)` : ''}`);
    lines.push(`- directory: \`${repo.dir === '.' ? '.' : `${repo.dir}/`}\``);
    if (repo.key !== index.reviewed) lines.push(`- revision: ${revision(repo)} (${repo.revisionSource ?? 'default branch'})`);
    if (repo.branches !== undefined) {
      const branches = repo.branches.slice(0, 60);
      lines.push(`- branches (${repo.branches.length}): ${branches.map((name) => `\`${name}\``).join(', ')}${repo.branches.length > 60 ? ', ...' : ''}`);
    }
    const pins = (index.pins ?? []).filter((pin) => pin.includes(`\`${repo.key}\``));
    for (const pin of pins.slice(0, 10)) lines.push(`- pin: ${pin}`);
    if (wanted === '') lines.push('');
  }
  return lines.join('\n');
}
