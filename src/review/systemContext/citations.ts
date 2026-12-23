import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { InlineReviewComment } from "../../interfaces.js";
import { CITED_CODE_HEADING } from "../commentHash.js";
import { escapeRegExp, SYSTEM_CONTEXT_DIR, type SystemMap } from "./registry.js";

/** A `<repo key>/<path>:<line>[-<end>]` reference to a file of a system repository. */
export interface SystemCitation {
  repo: string;
  path: string;
  start: number;
  end: number;
}

interface CitedRepo {
  key: string;
  /** Absolute directory of the checkout. */
  dir: string;
  commit?: string | undefined;
}

/**
 * Files cited by a review, read from the workspace before it is destroyed. A `null` entry
 * records a cited file that does not exist in the checkout.
 */
export interface CitationSources {
  repos: CitedRepo[];
  files: Map<string, string[] | null>;
}

export interface CitationVerification {
  comments: InlineReviewComment[];
  dropped: InlineReviewComment[];
  verified: number;
  broken: number;
  annotated: number;
}

const MAX_CITED_FILES = 40;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_EXCERPTS_PER_COMMENT = 2;
const MAX_EXCERPT_LINES = 8;
const MAX_EXCERPT_LINE_LENGTH = 160;

function sourceKey(repo: string, path: string): string {
  return `${repo}\0${path}`;
}

function citationPattern(keys: readonly string[]): RegExp | null {
  if (keys.length === 0) return null;
  const alternatives = [...keys].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
  return new RegExp(
    `(?<![\\w./-])(?:${escapeRegExp(SYSTEM_CONTEXT_DIR)}/)?(${alternatives})/([\\w./{}@+-]*[\\w}])` +
      `:(\\d+)(?:\\s*[-–]\\s*(\\d+))?`,
    "g",
  );
}

/** References to files of the reviewed repository and the system members found in `text`. */
export function findSystemCitations(text: string, repoKeys: readonly string[]): SystemCitation[] {
  const pattern = citationPattern(repoKeys);
  if (pattern === null) return [];
  const found: SystemCitation[] = [];
  for (const match of text.matchAll(pattern)) {
    const [, repo, path, startText, endText] = match;
    if (repo === undefined || path === undefined || startText === undefined) continue;
    if (path.split("/").includes("..")) continue;
    const start = Number(startText);
    const end = endText === undefined ? start : Number(endText);
    if (start < 1) continue;
    found.push({ repo, path, start, end: Math.max(start, end) });
  }
  return found;
}

function citedRepos(map: SystemMap, root: string): CitedRepo[] {
  return [
    { key: map.reviewed.key, dir: root },
    ...map.members.map((member) => ({ key: member.key, dir: join(root, member.localPath), commit: member.commit })),
  ];
}

function insideDir(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Read the files the agent cited in its raw output while the workspace still exists. The raw
 * output is scanned as text, so this does not depend on how the provider formats its result.
 */
export async function loadCitationSources(rawOutput: string, map: SystemMap, root: string): Promise<CitationSources> {
  const repos = citedRepos(map, root);
  const files = new Map<string, string[] | null>();
  for (const citation of findSystemCitations(rawOutput, repos.map((repo) => repo.key))) {
    const key = sourceKey(citation.repo, citation.path);
    if (files.has(key)) continue;
    if (files.size >= MAX_CITED_FILES) break;
    const repo = repos.find((candidate) => candidate.key === citation.repo);
    if (repo === undefined) continue;
    const path = resolve(repo.dir, citation.path);
    if (!insideDir(repo.dir, path)) continue;
    try {
      const info = await stat(path);
      files.set(key, info.isFile() && info.size <= MAX_FILE_BYTES ? (await readFile(path, "utf8")).split("\n") : null);
    } catch {
      files.set(key, null);
    }
  }
  return { repos, files };
}

function citationResolves(citation: SystemCitation, lines: readonly string[]): boolean {
  const count = lines.at(-1) === "" ? lines.length - 1 : lines.length;
  return citation.start <= count;
}

function renderExcerpt(citation: SystemCitation, lines: readonly string[], repo: CitedRepo | undefined): string {
  const single = citation.start === citation.end;
  const first = single ? Math.max(1, citation.start - 2) : citation.start;
  const last = Math.min(lines.length, single ? citation.start + 2 : citation.end, first + MAX_EXCERPT_LINES - 1);
  const width = String(last).length;
  const body = lines.slice(first - 1, last).map((line, index) => {
    const text = line.length > MAX_EXCERPT_LINE_LENGTH ? `${line.slice(0, MAX_EXCERPT_LINE_LENGTH)}…` : line;
    return `${String(first + index).padStart(width)}  ${text}`.trimEnd();
  });
  const revision = repo?.commit ? ` @ ${repo.commit.slice(0, 12)}` : "";
  return [`${citation.repo}/${citation.path}:${citation.start}${single ? "" : `-${citation.end}`}${revision}`, "```", ...body, "```"].join("\n");
}

/**
 * Check every system citation in the comments against the files read from the workspace. A
 * comment whose citations all point to missing files or lines is dropped: its cross-repository
 * claim has no basis in the checked-out system. Other comments get excerpts of the cited code
 * so that reviewers can check the claim without opening the other repositories.
 */
export function verifySystemCitations(comments: readonly InlineReviewComment[], sources: CitationSources): CitationVerification {
  const keys = sources.repos.map((repo) => repo.key);
  const kept: InlineReviewComment[] = [];
  const dropped: InlineReviewComment[] = [];
  let verified = 0;
  let broken = 0;
  let annotated = 0;
  for (const comment of comments) {
    const citations = findSystemCitations(comment.message, keys)
      .filter((citation) => sources.files.has(sourceKey(citation.repo, citation.path)));
    if (citations.length === 0) {
      kept.push(comment);
      continue;
    }
    const valid = citations.filter((citation) => {
      const lines = sources.files.get(sourceKey(citation.repo, citation.path));
      return lines !== null && lines !== undefined && citationResolves(citation, lines);
    });
    verified += valid.length;
    broken += citations.length - valid.length;
    if (valid.length === 0) {
      dropped.push(comment);
      continue;
    }
    const seen = new Set<string>();
    const excerpts: string[] = [];
    for (const citation of valid) {
      const id = `${sourceKey(citation.repo, citation.path)}:${citation.start}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const lines = sources.files.get(sourceKey(citation.repo, citation.path)) ?? [];
      excerpts.push(renderExcerpt(citation, lines, sources.repos.find((repo) => repo.key === citation.repo)));
      if (excerpts.length >= MAX_EXCERPTS_PER_COMMENT) break;
    }
    annotated += 1;
    kept.push({ ...comment, message: `${comment.message.trimEnd()}\n\n${CITED_CODE_HEADING}\n\n${excerpts.join("\n\n")}` });
  }
  return { comments: kept, dropped, verified, broken, annotated };
}
