/**
 * Review brief: the cross-repository evidence most worth reading for a change, ranked and cut to a
 * prompt budget, with the code around each place inlined so the agent starts from facts.
 */
import { join } from "node:path";
import { contractScore, definesPattern, describeChange, type ChangedFile, type ContractOccurrence, type IndexedContract } from "./contracts.js";
import {
  escapeRegExp,
  isDistinctiveRepoName,
  listTextFiles,
  repoName,
  uniqueMemberNames,
  type SystemEdge,
  type SystemLocation,
  type SystemRepoDir,
} from "./registry.js";
import { containedFileExists, readContainedText } from "./safeFs.js";

export const BRIEF_FILE = "BRIEF.md";
const SNIPPET_RADIUS = 2;
const MAX_SNIPPET_LINE = 160;
const MAX_PATTERN_FILES = 40;
const MAX_PATTERN_EXAMPLES_PER_REPO = 3;
const MAX_SHARED_REPOS = 4;
const MAX_SNIPPET_FILE_BYTES = 1024 * 1024;

export type BriefItemKind = "missing-path" | "templated-path" | "contract" | "path-reference";

export interface BriefEvidence extends SystemLocation {
  repo: string;
  role?: string | undefined;
  snippet?: string[] | undefined;
}

export interface BriefItem {
  kind: BriefItemKind;
  score: number;
  /** One-line statement of what was found. */
  title: string;
  /** Changed line the item comes from. */
  origin?: SystemLocation | undefined;
  evidence: BriefEvidence[];
}

function forEachChangedLine(files: readonly ChangedFile[], visit: (file: ChangedFile, sign: "+" | "-", text: string, line: number) => void): void {
  for (const file of files) {
    let oldLine = 0;
    let newLine = 0;
    for (const raw of file.patch.split("\n")) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (hunk !== null) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        continue;
      }
      if (raw.startsWith("+++") || raw.startsWith("---")) continue;
      if (raw.startsWith("+")) {
        visit(file, "+", raw.slice(1), newLine);
        newLine += 1;
      } else if (raw.startsWith("-")) {
        visit(file, "-", raw.slice(1), oldLine);
        oldLine += 1;
      } else {
        oldLine += 1;
        newLine += 1;
      }
    }
  }
}

function changedLinesWith(files: readonly ChangedFile[], name: string): string[] {
  const lines: string[] = [];
  forEachChangedLine(files, (_file, _sign, text) => {
    if (text.includes(name)) lines.push(text);
  });
  return lines;
}

export interface PathReference {
  origin: SystemLocation;
  /** Text as written in the change. */
  text: string;
  repo: string;
  /** Path inside `repo`. */
  subPath: string;
}

/** Relative paths on added lines that go through another member's directory, e.g. `sources/meta-x/recipes/y.bb`. */
export function extractPathReferences(files: readonly ChangedFile[], members: readonly string[], reviewed: string): PathReference[] {
  const keys = members.filter((member) => member !== reviewed);
  const byName = new Map([...uniqueMemberNames(members)].filter(([name, member]) => member !== reviewed && isDistinctiveRepoName(name)));
  const byKey = new Map(keys.map((member) => [member.toLowerCase(), member]));
  if (byName.size === 0 && byKey.size === 0) return [];
  const references: PathReference[] = [];
  const seen = new Set<string>();
  forEachChangedLine(files, (file, sign, text, line) => {
    if (sign !== "+") return;
    for (const m of text.matchAll(/(?<![\w.:/-])((?:[\w.-]+\/)*[\w.-]+\/[\w.-]+\.[A-Za-z0-9]+)(?![\w/-])/g)) {
      const written = m[1] ?? "";
      const segments = written.split("/");
      if (segments.includes("..")) continue;
      // A member's whole key in the path wins; its bare name only counts when no other member has it.
      let repo: string | undefined;
      let index = -1;
      for (let position = 0; position < segments.length - 1 && repo === undefined; position += 1) {
        for (let start = 0; start <= position && repo === undefined; start += 1) {
          const member = byKey.get(segments.slice(start, position + 1).join("/").toLowerCase());
          if (member !== undefined && (start < position || isDistinctiveRepoName(repoName(member)))) {
            repo = member;
            index = position;
          }
        }
        if (repo === undefined && byName.has(segments[position]!.toLowerCase())) {
          repo = byName.get(segments[position]!.toLowerCase());
          index = position;
        }
      }
      if (repo === undefined) continue;
      const subPath = segments.slice(index + 1).join("/");
      if (seen.has(`${repo}\u0000${subPath}`)) continue;
      seen.add(`${repo}\u0000${subPath}`);
      references.push({ origin: { path: file.path, line }, text: written, repo, subPath });
    }
  });
  return references;
}

export interface TemplatedPath {
  origin: SystemLocation;
  text: string;
  /** Regex source matching the same path with any value in the templated segments. */
  pattern: string;
}

const TEMPLATE_SEGMENT = /^(?:\{\{.*\}\}|%[a-zA-Z]|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\*)$/;

/**
 * Absolute paths on changed lines with a templated segment (`/etc/ssh/{{ user }}/authorized_keys`),
 * as patterns another repository may write with its own placeholder (`/etc/ssh/%u/authorized_keys`).
 */
export function extractTemplatedPaths(files: readonly ChangedFile[]): TemplatedPath[] {
  const paths: TemplatedPath[] = [];
  const seen = new Set<string>();
  forEachChangedLine(files, (file, _sign, text, line) => {
    for (const m of text.matchAll(/(?<![\w.~$}-])(\/(?:etc|usr|var|opt|lib|run|srv|boot|home|root)(?:\/(?:\{\{[^}]*\}\}|[A-Za-z0-9_.@%+*${}-]+))+)/g)) {
      const written = (m[1] ?? "").replace(/[./]+$/, "");
      const segments = written.split("/").slice(1);
      const templated = segments.map((segment) => TEMPLATE_SEGMENT.test(segment));
      const firstTemplate = templated.indexOf(true);
      // A literal segment must follow the placeholder, or the pattern matches a whole directory.
      if (firstTemplate < 1 || !templated.slice(firstTemplate + 1).includes(false)) continue;
      if (segments.some((segment, index) => !templated[index] && /[{}$%*]/.test(segment))) continue;
      const pattern = `/${segments.map((segment, index) => (templated[index] ? "[^/\\s\"'`]+" : escapeRegExp(segment))).join("/")}(?![\\w.-])`;
      if (seen.has(pattern)) continue;
      seen.add(pattern);
      paths.push({ origin: { path: file.path, line }, text: written, pattern });
    }
  });
  return paths;
}

/** Where other repositories write each templated path, whatever placeholder they use. */
export async function searchTemplatedPaths(input: {
  paths: readonly TemplatedPath[];
  repos: readonly SystemRepoDir[];
  reviewedRepo: string;
  readText: (path: string) => Promise<string>;
}): Promise<Map<TemplatedPath, BriefEvidence[]>> {
  const found = new Map<TemplatedPath, { files: Set<string>; evidence: BriefEvidence[] }>();
  if (input.paths.length === 0) return new Map();
  const patterns = input.paths.map((path) => ({ path, regex: new RegExp(path.pattern) }));
  for (const repo of input.repos) {
    if (repo.key === input.reviewedRepo) continue;
    for (const file of await listTextFiles(repo.dir)) {
      let text: string;
      try {
        text = await input.readText(join(repo.dir, file));
      } catch {
        continue;
      }
      const candidates = patterns.filter(({ regex }) => regex.test(text));
      if (candidates.length === 0) continue;
      const lines = text.split("\n");
      for (const { path, regex } of candidates) {
        const entry = found.get(path) ?? { files: new Set<string>(), evidence: [] };
        entry.files.add(`${repo.key}\u0000${file}`);
        lines.forEach((line, index) => {
          if (line.length <= 2000 && regex.test(line)
            && entry.evidence.filter((evidence) => evidence.repo === repo.key).length < MAX_PATTERN_EXAMPLES_PER_REPO) {
            entry.evidence.push({ repo: repo.key, path: file, line: index + 1 });
          }
        });
        found.set(path, entry);
      }
    }
  }
  return new Map([...found].filter(([, entry]) => entry.files.size <= MAX_PATTERN_FILES).map(([path, entry]) => [path, entry.evidence]));
}

/** Number of references between the reviewed repository and each other member, both ways. */
function linkWeights(edges: readonly SystemEdge[], reviewed: string): Map<string, number> {
  const weights = new Map<string, number>();
  for (const edge of edges) {
    const other = edge.from === reviewed ? edge.to : edge.to === reviewed ? edge.from : undefined;
    if (other !== undefined) weights.set(other, (weights.get(other) ?? 0) + edge.count);
  }
  return weights;
}

/**
 * Rank the evidence: paths into another member that do not exist there, then templated paths that
 * other members write differently, then contracts weighted by how linked the repositories are and
 * by producer/consumer pairing (the change defines what another repository uses, or the reverse).
 */
export async function buildBrief(input: {
  reviewedRepo: string;
  changedFiles: readonly ChangedFile[];
  contracts: readonly IndexedContract[];
  edges: readonly SystemEdge[];
  repos: readonly SystemRepoDir[];
  members: ReadonlyArray<{ key: string; branch?: string | undefined; commit?: string | undefined }>;
  readText: (path: string) => Promise<string>;
  /** Weight of a repository's evidence from the outcomes of earlier findings citing it (1 = neutral). */
  repoWeight?: ((repo: string) => number) | undefined;
}): Promise<BriefItem[]> {
  const items: BriefItem[] = [];
  const dirOf = new Map(input.repos.map((repo) => [repo.key, repo.dir]));
  const weightOf = (repos: Iterable<string>): number => {
    let weight = 0;
    for (const repo of repos) weight = Math.max(weight, input.repoWeight?.(repo) ?? 1);
    return weight === 0 ? 1 : weight;
  };
  const revisionOf = (repo: string): string => {
    const member = input.members.find((candidate) => candidate.key === repo);
    if (member?.branch !== undefined && member.branch !== "") return `branch \`${member.branch}\``;
    return member?.commit !== undefined ? `commit \`${member.commit.slice(0, 12)}\`` : "its checked-out revision";
  };

  for (const reference of extractPathReferences(input.changedFiles, [...dirOf.keys()], input.reviewedRepo)) {
    const dir = dirOf.get(reference.repo);
    if (dir === undefined) continue;
    if (await containedFileExists(dir, reference.subPath)) {
      items.push({
        kind: "path-reference",
        score: 1,
        title: `\`${reference.text}\` is \`${reference.subPath}\` of \`${reference.repo}\``,
        origin: reference.origin,
        evidence: [{ repo: reference.repo, path: reference.subPath, line: 1 }],
      });
    } else {
      items.push({
        kind: "missing-path",
        score: 1000,
        title: `\`${reference.text}\` does not exist in \`${reference.repo}\` at ${revisionOf(reference.repo)}`,
        origin: reference.origin,
        evidence: [],
      });
    }
  }

  const templated = await searchTemplatedPaths({
    paths: extractTemplatedPaths(input.changedFiles),
    repos: input.repos,
    reviewedRepo: input.reviewedRepo,
    readText: input.readText,
  });
  for (const [path, evidence] of templated) {
    if (evidence.length === 0) continue;
    const repos = new Set(evidence.map((entry) => entry.repo)).size;
    items.push({
      kind: "templated-path",
      // The rarer, the more specific: one other repository writing the path its own way is a strong lead.
      score: (450 - 30 * Math.min(repos, 5)) * weightOf(evidence.map((entry) => entry.repo)),
      title: `\`${path.text}\` is also written by ${repos === 1 ? "another repository" : `${repos} other repositories`}`,
      origin: path.origin,
      evidence,
    });
  }

  const weights = linkWeights(input.edges, input.reviewedRepo);
  for (const contract of input.contracts) {
    const others = contract.occurrences.filter((occurrence) => occurrence.repo !== input.reviewedRepo);
    if (others.length === 0) continue;
    // A name many repositories share is vocabulary (`--output`), not a contract; unless the change removes it.
    if (contract.change !== "removed" && new Set(others.map((occurrence) => occurrence.repo)).size > MAX_SHARED_REPOS) continue;
    // Producer/consumer pairing: the change defines what another repository uses, or the reverse.
    const changeDefines = changedLinesWith(input.changedFiles, contract.name).some((line) => definesPattern(contract.name).test(line));
    const paired = others.some((occurrence) => occurrence.role === (changeDefines ? "uses" : "defines"));
    const link = Math.max(...others.map((occurrence) => weights.get(occurrence.repo) ?? 0));
    const score = contractScore(contract, input.reviewedRepo) * (paired ? 1.5 : 1) * (1 + Math.log2(1 + link) / 4) *
      weightOf(others.map((occurrence) => occurrence.repo));
    const ordered = [
      ...others.filter((occurrence) => occurrence.role === "defines"),
      ...others.filter((occurrence) => occurrence.role === "uses"),
    ];
    items.push({
      kind: "contract",
      score,
      title: `\`${contract.name}\` (${contract.kind}, ${describeChange(contract)}) is ${describeRoles(others)}`,
      origin: contract.origin,
      evidence: ordered.map((occurrence) => ({ repo: occurrence.repo, path: occurrence.path, line: occurrence.line, role: occurrence.role })),
    });
  }

  items.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
  await attachSnippets(items, dirOf);
  return items;
}

function describeRoles(occurrences: readonly ContractOccurrence[]): string {
  const repos = (role: string): number => new Set(occurrences.filter((occurrence) => occurrence.role === role).map((occurrence) => occurrence.repo)).size;
  const parts = [];
  if (repos("defines") > 0) parts.push(`defined in ${repos("defines")} other repositor${repos("defines") === 1 ? "y" : "ies"}`);
  if (repos("uses") > 0) parts.push(`used in ${repos("uses")} other repositor${repos("uses") === 1 ? "y" : "ies"}`);
  return parts.join(" and ");
}

/** The lines around the first two places of each item. */
async function attachSnippets(items: BriefItem[], dirOf: ReadonlyMap<string, string>, perItem = 2): Promise<void> {
  const cache = new Map<string, string[] | null>();
  const linesOf = async (repo: string, path: string): Promise<string[] | null> => {
    const key = `${repo}\u0000${path}`;
    if (!cache.has(key)) {
      const dir = dirOf.get(repo);
      const text = dir === undefined ? null : await readContainedText(dir, path, MAX_SNIPPET_FILE_BYTES);
      cache.set(key, text === null ? null : text.split("\n"));
    }
    return cache.get(key) ?? null;
  };
  for (const item of items) {
    for (const evidence of item.evidence.slice(0, perItem)) {
      const lines = await linesOf(evidence.repo, evidence.path);
      if (lines === null) continue;
      const from = Math.max(1, evidence.line - SNIPPET_RADIUS);
      const to = Math.min(lines.length, evidence.line + SNIPPET_RADIUS);
      evidence.snippet = [];
      for (let line = from; line <= to; line += 1) {
        const text = (lines[line - 1] ?? "").replace(/\t/g, "  ");
        evidence.snippet.push(`${String(line).padStart(4)}${line === evidence.line ? ">" : " "} ${text.length > MAX_SNIPPET_LINE ? `${text.slice(0, MAX_SNIPPET_LINE)}...` : text}`);
      }
    }
  }
}

function renderItem(item: BriefItem, reviewed: string, localPathOf: (repo: string) => string, withSnippets: boolean, maxEvidence: number): string[] {
  const where = (evidence: BriefEvidence): string =>
    `${evidence.repo === reviewed ? "" : `${localPathOf(evidence.repo)}/`}${evidence.path}:${evidence.line}`;
  const lines = [`- ${item.title}${item.origin !== undefined ? ` (change: ${item.origin.path}:${item.origin.line})` : ""}`];
  item.evidence.slice(0, maxEvidence).forEach((evidence, index) => {
    lines.push(`  - ${evidence.role !== undefined ? `${evidence.role} ` : ""}${where(evidence)}`);
    if (withSnippets && index < 2 && evidence.snippet !== undefined && evidence.snippet.length > 0) {
      lines.push("    ```", ...evidence.snippet.map((line) => `    ${line}`), "    ```");
    }
  });
  if (item.evidence.length > maxEvidence) lines.push(`  - ... ${item.evidence.length - maxEvidence} more`);
  return lines;
}

export function renderBrief(input: { reviewedRepo: string; items: readonly BriefItem[]; localPathOf: (repo: string) => string; max?: number }): string {
  const lines = [
    "# Review brief",
    "",
    `Cross-repository evidence for the change to \`${input.reviewedRepo}\`, most relevant first. Generated`,
    "from the read-only clones; nothing was built or run.",
    "",
  ];
  if (input.items.length === 0) lines.push("No cross-repository evidence was found.");
  for (const item of input.items.slice(0, input.max ?? 40)) lines.push(...renderItem(item, input.reviewedRepo, input.localPathOf, true, 6));
  return `${lines.join("\n")}\n`;
}

/**
 * Points the agent to the brief instead of inlining it: in the A/B pilot, inlining the top
 * items cost recall and comment validity, while the pointer kept both at lower cost.
 */
export function buildBriefPromptSection(input: { items: readonly BriefItem[]; contextDir: string }): string {
  if (input.items.length === 0) return "";
  return `\nCross-repository evidence: ${input.items.length} item(s), most relevant first, in \`${input.contextDir}/${BRIEF_FILE}\`. ` +
    "Read it before concluding; an item is a lead, not a finding.";
}
