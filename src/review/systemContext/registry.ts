/**
 * System registry: which other repositories form a system with the reviewed one,
 * and how they reference each other.
 *
 * Membership is discovered, not hand-listed: the review integration's discovered
 * repositories that share the reviewed repository's namespace (owner, group or
 * Gerrit parent path), plus explicit includes, minus explicit excludes. Links are
 * then read from the cloned repositories: manifests, submodules, BitBake fetches,
 * Ansible requirements, CI and container checkouts, URLs and distinctive name
 * mentions.
 */
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ReviewSystemContextConfig } from "../../interfaces.js";
import { MAX_SYSTEM_REPOS, normalizeSystemRepoKeys } from "../../domain/systemContext.js";

/** Workspace directory, relative to the reviewed repository root, holding context clones. */
export const SYSTEM_CONTEXT_DIR = "ve-review-context";
/** Generated map of the system, inside {@link SYSTEM_CONTEXT_DIR}. */
export const SYSTEM_MAP_FILE = "SYSTEM.md";
/** Machine-readable index of the clones, read by the agent's system evidence tools. */
export const SYSTEM_INDEX_FILE = "system.json";
const MAX_SCANNED_FILE_BYTES = 256 * 1024;
const MAX_SCANNED_FILES_PER_REPO = 20_000;
const SKIPPED_DIRS = new Set([".git", "node_modules", "vendor", "third_party", "3rdparty", ".venv", "__pycache__"]);

/** Workspace sub-path of a context repository clone. */
export function systemRepoLocalPath(repoKey: string): string {
  return `${SYSTEM_CONTEXT_DIR}/${repoKey}`;
}

/** Owner, group or parent path of a repository key; empty for flat keys. */
export function repoNamespace(repoKey: string): string {
  const slash = repoKey.lastIndexOf("/");
  return slash < 0 ? "" : repoKey.slice(0, slash);
}

export function repoName(repoKey: string): string {
  return repoKey.slice(repoKey.lastIndexOf("/") + 1);
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Members that are the only one with their last path segment, by lowercased name. */
export function uniqueMemberNames(members: readonly string[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const member of members) counts.set(repoName(member).toLowerCase(), (counts.get(repoName(member).toLowerCase()) ?? 0) + 1);
  return new Map(members.filter((member) => counts.get(repoName(member).toLowerCase()) === 1)
    .map((member) => [repoName(member).toLowerCase(), member]));
}

/**
 * Member a URL, path or manifest project name designates. A member whose whole key ends the
 * reference wins (the longest such key); the bare last segment matches only when exactly one
 * member has that name, so `other/tool` never resolves to `team/tool` when both are members.
 */
export function resolveMemberReference(reference: string, members: readonly string[]): string | undefined {
  const segments = reference.replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/, "")
    .split(/[/:]/).filter((segment) => segment !== "").map((segment) => segment.toLowerCase());
  if (segments.length === 0) return undefined;
  const byKey = new Map(members.map((member) => [member.toLowerCase(), member]));
  for (let length = segments.length; length >= 1; length -= 1) {
    const member = byKey.get(segments.slice(-length).join("/"));
    if (member !== undefined) return member;
  }
  return uniqueMemberNames(members).get(segments.at(-1) ?? "");
}

/**
 * A repository name is "distinctive" when a bare mention most likely means the repository rather
 * than a common word or tool (`vm_manager`, `meta-seapath`, but not `ci`, `docs` or `ansible`).
 */
export function isDistinctiveRepoName(name: string): boolean {
  return name.length >= 6 && /[-_]/.test(name);
}

export interface SystemRepoSelection {
  /** Repositories to clone as context, most relevant first. */
  selected: string[];
  /** Candidates dropped by the {@link MAX_SYSTEM_REPOS} cap. */
  truncated: string[];
}

/**
 * Members of the reviewed repository's system. Includes come first, then repositories the change
 * mentions by name, then the rest alphabetically, so the cap drops the least related ones.
 */
export function selectSystemRepos(input: {
  discovered: readonly string[];
  reviewedRepo: string;
  config: ReviewSystemContextConfig;
  /** Change text (description and diff) used to rank repositories it mentions. */
  changeText?: string | undefined;
  max?: number | undefined;
}): SystemRepoSelection {
  const namespace = repoNamespace(input.reviewedRepo);
  const excluded = new Set(input.config.exclude);
  const include = normalizeSystemRepoKeys(input.config.include);
  const discovered = normalizeSystemRepoKeys(input.discovered)
    .filter((key) => repoNamespace(key) === namespace)
    .sort((a, b) => a.localeCompare(b));
  const candidates = [...new Set([...include, ...discovered])]
    .filter((key) => key !== input.reviewedRepo && !excluded.has(key));
  const text = input.changeText ?? "";
  const mentioned = (key: string): boolean =>
    new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(repoName(key))}(?![A-Za-z0-9_-])`).test(text);
  const rank = (key: string): number => (include.includes(key) ? 0 : mentioned(key) ? 1 : 2);
  const ordered = candidates
    .map((key, index) => ({ key, index, rank: rank(key) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((item) => item.key);
  const max = input.max ?? MAX_SYSTEM_REPOS;
  return { selected: ordered.slice(0, max), truncated: ordered.slice(max) };
}

export type SystemEdgeKind =
  | "manifest"
  | "submodule"
  | "bitbake-fetch"
  | "ansible-requirement"
  | "ci"
  | "container"
  | "git-clone"
  | "url"
  | "mention";

export interface SystemLocation {
  path: string;
  line: number;
}

/** `from` references `to` `count` times; `examples` are locations in `from`. */
export interface SystemEdge {
  from: string;
  to: string;
  kind: SystemEdgeKind;
  count: number;
  examples: SystemLocation[];
}

export interface SystemRepoDir {
  key: string;
  /** Absolute directory of the checkout on the orchestrator host. */
  dir: string;
}

function classifyReference(path: string, line: string, urlLike: boolean): SystemEdgeKind {
  const lower = path.toLowerCase();
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  if (base.endsWith(".xml") && /<project\b/.test(line)) return "manifest";
  if (base === ".gitmodules") return "submodule";
  if (/\.(bb|bbappend|inc|bbclass)$/.test(base) && /SRC_URI|git:\/\/|gitsm:\/\//.test(line)) return "bitbake-fetch";
  if (/^requirements\.ya?ml$/.test(base) || base === "galaxy.yml") return "ansible-requirement";
  if (/\bgit\s+clone\b/.test(line)) return "git-clone";
  if (/(^|\/)(dockerfile|containerfile)[^/]*$/.test(lower)) return "container";
  if (/(^|\/)\.github\/workflows\/|(^|\/)\.gitlab-ci\.yml$|(^|\/)jenkinsfile$/.test(lower)) return "ci";
  return urlLike ? "url" : "mention";
}

async function isBinaryFile(path: string): Promise<boolean> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

/** Relative paths of the text files of a checkout, skipping VCS, vendored and oversized files. */
export async function listTextFiles(root: string, maxFiles = MAX_SCANNED_FILES_PER_REPO): Promise<string[]> {
  const files: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(join(root, relative), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !(relative === "" && entry.name === SYSTEM_CONTEXT_DIR)) await walk(path);
      } else if (entry.isFile()) {
        try {
          const info = await stat(join(root, path));
          if (info.size > 0 && info.size <= MAX_SCANNED_FILE_BYTES && !(await isBinaryFile(join(root, path)))) files.push(path);
        } catch {
          // Unreadable files are skipped.
        }
      }
    }
  };
  await walk("");
  return files;
}

/**
 * Read cross-repository references from the checkouts. A reference to another member is either
 * URL-like (`<namespace>/<name>`, `<name>.git`) or a bare mention of a distinctive name.
 */
export async function scanSystemEdges(
  repos: readonly SystemRepoDir[],
  readText: (path: string) => Promise<string>,
  maxExamples = 3,
): Promise<SystemEdge[]> {
  const keys = repos.map((repo) => repo.key);
  // Bare names resolve only when unique; URL-like references also carry the namespace.
  const unique = uniqueMemberNames(keys);
  const names = [...new Set(keys.map(repoName))].sort((a, b) => b.length - a.length).map(escapeRegExp);
  if (names.length === 0) return [];
  const namespaces = [...new Set(keys.map(repoNamespace).filter((ns) => ns.length > 0))].sort((a, b) => b.length - a.length);
  const urlPrefix = namespaces.length > 0
    ? `(${namespaces.map(escapeRegExp).join("|")})/`
    : "[/:]()";
  const urlPattern = new RegExp(`${urlPrefix}(${names.join("|")})(?:\\.git)?(?![A-Za-z0-9_-])`, "g");
  const resolveUrl = (namespace: string, name: string): string | undefined =>
    namespace !== "" ? resolveMemberReference(`${namespace}/${name}`, keys) : unique.get(name.toLowerCase());
  const distinctive = [...unique.values()].map(repoName).filter(isDistinctiveRepoName)
    .sort((a, b) => b.length - a.length).map(escapeRegExp);
  const mentionPattern = distinctive.length > 0
    ? new RegExp(`(?<![A-Za-z0-9_./-])(${distinctive.join("|")})(?![A-Za-z0-9_-])`, "g")
    : null;

  const edges = new Map<string, SystemEdge>();
  const record = (from: string, to: string, kind: SystemEdgeKind, location: SystemLocation): void => {
    const id = `${from}\u0000${to}\u0000${kind}`;
    const edge = edges.get(id) ?? { from, to, kind, count: 0, examples: [] };
    edge.count += 1;
    if (edge.examples.length < maxExamples) edge.examples.push(location);
    edges.set(id, edge);
  };

  for (const repo of repos) {
    for (const path of await listTextFiles(repo.dir)) {
      let text: string;
      try {
        text = await readText(join(repo.dir, path));
      } catch {
        continue;
      }
      const lines = text.split("\n");
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        if (line.length > 2000) continue;
        const seen = new Set<string>();
        for (const match of line.matchAll(urlPattern)) {
          const to = resolveUrl(match[1] ?? "", match[2] ?? "");
          if (to === undefined || to === repo.key || seen.has(to)) continue;
          seen.add(to);
          record(repo.key, to, classifyReference(path, line, true), { path, line: index + 1 });
        }
        if (mentionPattern === null) continue;
        for (const match of line.matchAll(mentionPattern)) {
          const to = unique.get((match[1] ?? "").toLowerCase());
          if (to === undefined || to === repo.key || seen.has(to)) continue;
          seen.add(to);
          record(repo.key, to, classifyReference(path, line, false), { path, line: index + 1 });
        }
      }
    }
  }
  return [...edges.values()].sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

export interface SystemMember {
  key: string;
  /** Workspace-relative directory. */
  localPath: string;
  commit?: string | undefined;
  /** Branch checked out, or empty for the remote default branch. */
  branch?: string | undefined;
  /** How the revision was chosen. */
  revisionSource?: string | undefined;
}

export interface SystemMap {
  reviewed: { key: string; targetBranch: string };
  members: SystemMember[];
  missing: string[];
  truncated: string[];
  edges: SystemEdge[];
  /** Revision pins between members, already described. */
  pins?: string[] | undefined;
  /** Pins that need the reviewer's attention (moved by the change, or off their branch). */
  pinAlerts?: string[] | undefined;
}

interface LinkSummary {
  repo: string;
  count: number;
  kinds: string;
  examples: string[];
}

function summarizeLinks(edges: readonly SystemEdge[], key: string, direction: "out" | "in", localPathOf: (repo: string) => string): LinkSummary[] {
  const grouped = new Map<string, SystemEdge[]>();
  for (const edge of edges) {
    if ((direction === "out" ? edge.from : edge.to) !== key) continue;
    const other = direction === "out" ? edge.to : edge.from;
    grouped.set(other, [...(grouped.get(other) ?? []), edge]);
  }
  return [...grouped.entries()]
    .map(([repo, group]) => {
      const sorted = [...group].sort((a, b) => b.count - a.count);
      const base = direction === "out" ? "" : `${localPathOf(repo)}/`;
      return {
        repo,
        count: group.reduce((sum, edge) => sum + edge.count, 0),
        kinds: sorted.map((edge) => `${edge.kind} ×${edge.count}`).join(", "),
        examples: sorted.flatMap((edge) => edge.examples).slice(0, 3).map((loc) => `${base}${loc.path}:${loc.line}`),
      };
    })
    .sort((a, b) => b.count - a.count || a.repo.localeCompare(b.repo));
}

function revisionLabel(member: SystemMember): string {
  const branch = member.branch ? member.branch : "default branch";
  const commit = member.commit ? ` @ ${member.commit.slice(0, 12)}` : "";
  return `${branch}${commit}`;
}

/** Markdown map of the system written to `ve-review-context/SYSTEM.md`. */
export function renderSystemMap(map: SystemMap): string {
  const localPathOf = (repo: string): string => map.members.find((member) => member.key === repo)?.localPath ?? repo;
  const lines = [
    "# System map (generated by Virtual Engineer, read-only context)",
    "",
    `Reviewed repository: \`${map.reviewed.key}\` (target branch \`${map.reviewed.targetBranch}\`).`,
    "Paths of other repositories are relative to the workspace root.",
    "",
    `## Repositories (${map.members.length})`,
    "",
    "| Repository | Directory | Revision | Revision source |",
    "|---|---|---|---|",
    ...map.members.map((member) =>
      `| ${member.key} | \`${member.localPath}/\` | ${revisionLabel(member)} | ${member.revisionSource ?? "default branch"} |`),
  ];
  if (map.missing.length > 0) lines.push("", `Unavailable (clone failed): ${map.missing.map((repo) => `\`${repo}\``).join(", ")}.`);
  if (map.truncated.length > 0) lines.push("", `Not cloned (limit of ${MAX_SYSTEM_REPOS}): ${map.truncated.map((repo) => `\`${repo}\``).join(", ")}.`);
  if ((map.pins ?? []).length > 0) {
    lines.push("", "## Revision pins", "", "Revisions of members that the system itself declares (submodules, manifests, recipes):", "");
    const pins = map.pins ?? [];
    for (const pin of pins.slice(0, 40)) lines.push(`- ${pin}`);
    if (pins.length > 40) lines.push(`- ... and ${pins.length - 40} more.`);
  }
  const section = (title: string, links: LinkSummary[]): void => {
    lines.push("", `## ${title}`, "");
    if (links.length === 0) {
      lines.push("None found.");
      return;
    }
    for (const link of links) lines.push(`- \`${link.repo}\`: ${link.count} (${link.kinds}); e.g. ${link.examples.join(", ")}`);
  };
  section(`Repositories that \`${map.reviewed.key}\` references`, summarizeLinks(map.edges, map.reviewed.key, "out", localPathOf));
  section(`Repositories that reference \`${map.reviewed.key}\``, summarizeLinks(map.edges, map.reviewed.key, "in", localPathOf));
  const others = map.edges.filter((edge) => edge.from !== map.reviewed.key && edge.to !== map.reviewed.key).slice(0, 40);
  lines.push("", "## Other links (most frequent first)", "");
  if (others.length === 0) lines.push("None found.");
  for (const edge of others) {
    const example = edge.examples[0];
    lines.push(`- \`${edge.from}\` → \`${edge.to}\`: ${edge.kind} ×${edge.count}${example ? `; e.g. ${localPathOf(edge.from)}/${example.path}:${example.line}` : ""}`);
  }
  lines.push("");
  return lines.join("\n");
}

/** JSON index of the system for the read-only evidence tools; directories are workspace-relative. */
export function renderSystemIndex(map: SystemMap, branchLists: Readonly<Record<string, readonly string[]>> = {}): string {
  const reviewedBranches = branchLists[map.reviewed.key];
  return `${JSON.stringify({
    reviewed: map.reviewed.key,
    targetBranch: map.reviewed.targetBranch,
    repos: [
      { key: map.reviewed.key, dir: ".", ...(reviewedBranches !== undefined ? { branches: [...reviewedBranches] } : {}) },
      ...map.members.map((member) => ({
        key: member.key,
        dir: member.localPath,
        ...(member.commit !== undefined ? { commit: member.commit } : {}),
        branch: member.branch ?? "",
        revisionSource: member.revisionSource ?? "default branch",
        ...(branchLists[member.key] !== undefined ? { branches: [...(branchLists[member.key] ?? [])] } : {}),
      })),
    ],
    pins: map.pins ?? [],
  }, null, 2)}\n`;
}

/** Prompt section introducing the system context; empty when no context repository is present. */
export function buildSystemPromptSection(map: SystemMap, maxLinks = 8): string {
  if (map.members.length === 0) return "";
  const localPathOf = (repo: string): string => map.members.find((member) => member.key === repo)?.localPath ?? repo;
  const outgoing = summarizeLinks(map.edges, map.reviewed.key, "out", localPathOf).slice(0, maxLinks);
  const incoming = summarizeLinks(map.edges, map.reviewed.key, "in", localPathOf).slice(0, maxLinks);
  const lines = [
    "",
    "## System context",
    "",
    `This repository is part of a system of ${map.members.length + 1} repositories. Read-only clones of the other`,
    `members are under \`${SYSTEM_CONTEXT_DIR}/<repository>/\` in the workspace root, and`,
    `\`${SYSTEM_CONTEXT_DIR}/${SYSTEM_MAP_FILE}\` maps them: revisions and the references found between them.`,
  ];
  const sameBranch = map.members.filter((member) => member.revisionSource === "same branch as the change").length;
  if (sameBranch > 0) {
    lines.push(`${sameBranch === 1 ? "1 of them is" : `${sameBranch} of them are`} checked out on the change's target branch \`${map.reviewed.targetBranch}\`; the others on their default branch.`);
  }
  if ((map.pinAlerts ?? []).length > 0) {
    lines.push("", "Revision pins to check:");
    for (const alert of map.pinAlerts ?? []) lines.push(`- ${alert}`);
  }
  if (outgoing.length > 0 || incoming.length > 0) {
    lines.push("", "Most-linked repositories:");
    for (const link of incoming) lines.push(`- \`${link.repo}\` references this repository (${link.kinds}); e.g. ${link.examples.join(", ")}`);
    for (const link of outgoing) lines.push(`- this repository references \`${link.repo}\` (${link.kinds}); e.g. ${link.examples.join(", ")}`);
  }
  lines.push(
    "",
    `- They are context, not part of the change: never comment on files under \`${SYSTEM_CONTEXT_DIR}/\`.`,
    "- Check how the change interacts with the rest of the system: consumers and producers of what it",
    "  modifies (variables, options, files, services, users, interfaces), configuration templates and",
    "  defaults, CI, build and deployment integration.",
    "- Report a cross-repository problem on the changed line that causes it, and cite the affected",
    "  repository file as `<repository>/<path>:<line>`.",
    "- When the `ve_system_*` tools are available, use them for system-wide evidence instead of guessing:",
    "  `ve_system_who_uses` for every user of a changed name, value, user, file or path (it also reports",
    "  when nothing else uses it), `ve_system_peers` for where the siblings of a new option are listed,",
    "  `ve_system_repo` for a referenced repository's branches and pins.",
  );
  return lines.join("\n");
}
