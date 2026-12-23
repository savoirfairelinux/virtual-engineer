/**
 * Contract index: the names a change adds or removes that other parts of the system depend on
 * (configuration variables, environment variables, command-line options, service units, file
 * paths, distinctive identifiers), and where the system defines and uses each of them.
 */
import { join } from "node:path";
import { escapeRegExp, listTextFiles, type SystemLocation, type SystemRepoDir } from "./registry.js";

export const CONTRACTS_FILE = "CONTRACTS.md";
const MAX_SYMBOLS = 80;
/** Names found in more files are too generic to point at a dependency. */
const MAX_SYMBOL_FILES = 40;
const MAX_EXAMPLES_PER_REPO = 4;

export type ContractKind = "config-var" | "build-var" | "env-var" | "cli-option" | "service-unit" | "path" | "identifier";
export type ContractChange = "added" | "removed" | "modified";

export interface ContractSymbol {
  name: string;
  kind: ContractKind;
  change: ContractChange;
  /** First changed line that mentions it, in the reviewed repository. */
  origin: SystemLocation;
}

export interface ChangedFile {
  path: string;
  patch: string;
}

const KIND_RANK: Record<ContractKind, number> = {
  "config-var": 0, "build-var": 0, "env-var": 1, "cli-option": 1, "service-unit": 1, path: 2, identifier: 3,
};

const IGNORED_NAMES = new Set([
  "item", "items", "hostvars", "groups", "inventory_hostname", "omit", "true", "false", "none", "null", "lookup",
  "PATH", "HOME", "USER", "PWD", "SHELL", "TERM", "LANG", "TMPDIR",
  "--help", "--version", "--verbose", "--quiet", "--force", "--debug",
  // Ansible keywords and module names: shared by every playbook, never a contract between repositories.
  "with_items", "with_dict", "with_fileglob", "with_together", "with_subelements", "with_nested", "with_first_found",
  "loop_control", "loop_var", "index_var", "include_tasks", "import_tasks", "include_role", "import_role",
  "include_vars", "import_playbook", "become_user", "become_method", "ignore_errors", "ignore_unreachable",
  "changed_when", "failed_when", "delegate_to", "delegate_facts", "run_once", "any_errors_fatal", "gather_facts",
  "no_log", "max_fail_percentage", "check_mode", "set_fact", "wait_for", "authorized_key", "lineinfile",
  "blockinfile", "daemon_reload", "update_cache", "remote_src", "create_home", "validate_certs", "force_handlers",
  "listen_port", "tasks_from", "defaults_from", "vars_from", "default_value",
  // BitBake variables every recipe sets.
  "WORKDIR", "SRC_URI", "SRCREV", "DEPENDS", "RDEPENDS", "RRECOMMENDS", "FILES", "LICENSE", "LIC_FILES_CHKSUM",
  "SUMMARY", "DESCRIPTION", "HOMEPAGE", "SECTION", "FILESEXTRAPATHS", "THISDIR", "PACKAGES", "EXTRA_OECONF",
  "EXTRA_OEMAKE", "EXTRA_OECMAKE", "BBPATH", "BBFILES", "IMAGE_INSTALL", "DISTRO_FEATURES", "MACHINE_FEATURES",
  "COMPATIBLE_MACHINE", "SYSTEMD_SERVICE", "SYSTEMD_AUTO_ENABLE", "INHIBIT_DEFAULT_DEPS", "BPN", "STAGING_DIR",
]);

const DOC_FILE = /\.(?:md|adoc|rst|txt)$|(?:^|\/)(?:README|CHANGELOG|NEWS)[^/]*$/i;
const COMMENT_LINE = /^\s*(?:#|\/\/|;|\*|<!--)/;

function isBuildFile(path: string): boolean {
  return /\.(?:bb|bbappend|bbclass|inc)$/.test(path) || (/(^|\/)conf\//.test(path) && path.endsWith(".conf"));
}

function isYamlFile(path: string): boolean {
  return /\.(?:ya?ml|j2)$/.test(path) || /(^|\/)(?:group_vars|host_vars|defaults|vars)\//.test(path);
}

/** Names a single diff line mentions, with the kind of contract each one is. */
export function extractLineSymbols(path: string, line: string): Array<{ name: string; kind: ContractKind }> {
  const found = new Map<string, ContractKind>();
  const add = (name: string | undefined, kind: ContractKind): void => {
    if (name === undefined || name.length < 3 || (/^[A-Z][A-Z0-9]*$/.test(name) && name.length < 6) || IGNORED_NAMES.has(name) || name.startsWith("ansible_")) return;
    const existing = found.get(name);
    if (existing === undefined || KIND_RANK[kind] < KIND_RANK[existing]) found.set(name, kind);
  };
  const build = isBuildFile(path);
  // `${{ }}` is a CI expression, not a template variable.
  for (const m of line.matchAll(/(?<!\$)\{\{-?\s*([A-Za-z_][A-Za-z0-9_]*)/g)) add(m[1], "config-var");
  for (const m of line.matchAll(/\b(?:when|that|loop|with_items):\s*(?:not\s+)?([a-z][a-z0-9_]*_[a-z0-9_]+)/g)) add(m[1], "config-var");
  if (isYamlFile(path)) {
    const key = /^\s*(?:-\s+)?([a-z][a-z0-9]*_[a-z0-9_]+)\s*:/.exec(line);
    add(key?.[1], "config-var");
  }
  if (build) {
    const assignment = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*[A-Z0-9])(?::[A-Za-z0-9_${}.-]+)*(?:\[[A-Za-z0-9_-]+\])?\s*(?:\?\?=|\?=|:=|\+=|=\+|\.=|=\.|=)/.exec(line);
    add(assignment?.[1], "build-var");
    for (const m of line.matchAll(/getVar(?:Flag)?\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g)) add(m[1], "build-var");
  }
  for (const m of line.matchAll(/\$\{([A-Z][A-Z0-9_]{2,})\}/g)) add(m[1], build ? "build-var" : "env-var");
  if (!build) {
    const exported = /^\s*(?:export\s+|ENV\s+|Environment="?)?([A-Z][A-Z0-9]*_[A-Z0-9_]+)=/.exec(line);
    add(exported?.[1], "env-var");
    for (const m of line.matchAll(/\$([A-Z][A-Z0-9]*_[A-Z0-9_]+)/g)) add(m[1], "env-var");
  }
  for (const m of line.matchAll(/(?<![\w-])(--[a-z][a-z0-9]*(?:-[a-z0-9]+)+|--[a-z]{4,})(?![\w-])/g)) add(m[1], "cli-option");
  for (const m of line.matchAll(/(?<![\w@.-])([A-Za-z0-9][A-Za-z0-9@_.-]*\.(?:service|socket|timer|target|mount|path|slice))(?![\w.-])/g)) {
    add(m[1], "service-unit");
  }
  for (const m of line.matchAll(/(?<![\w.~$}/-])(\/(?:etc|usr|var|opt|lib|run|srv|boot)\/[A-Za-z0-9_.@%+-]+(?:\/[A-Za-z0-9_.@%+-]+)*)/g)) {
    add(m[1]?.replace(/[./]+$/, ""), "path");
  }
  // Distinctive identifiers only from code: prose is full of hyphenated words.
  if (!DOC_FILE.test(path) && !COMMENT_LINE.test(line)) {
    for (const m of line.matchAll(/(?<![\w./$-])([A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)+)(?![\w-])/g)) {
      const name = m[1] ?? "";
      const separators = name.match(/[_-]/g)?.length ?? 0;
      if (name.length >= 8 && (name.includes("_") || separators >= 2 || name.length >= 10) && !found.has(name)) add(name, "identifier");
    }
  }
  return [...found.entries()].map(([name, kind]) => ({ name, kind }));
}

/** Contract names on the added and removed lines of a unified diff, in order of appearance. */
export function extractContractSymbols(files: readonly ChangedFile[], max = MAX_SYMBOLS): ContractSymbol[] {
  const symbols = new Map<string, ContractSymbol>();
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
      if (raw.startsWith("+++") || raw.startsWith("---") || raw.startsWith("\\")) continue;
      const sign = raw[0];
      if (sign !== "+" && sign !== "-") {
        oldLine += 1;
        newLine += 1;
        continue;
      }
      const change: ContractChange = sign === "+" ? "added" : "removed";
      const line = sign === "+" ? newLine : oldLine;
      if (sign === "+") newLine += 1;
      else oldLine += 1;
      for (const { name, kind } of extractLineSymbols(file.path, raw.slice(1))) {
        const existing = symbols.get(name);
        if (existing === undefined) symbols.set(name, { name, kind, change, origin: { path: file.path, line } });
        else if (existing.change !== change) existing.change = "modified";
      }
    }
  }
  return [...symbols.values()]
    .sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind])
    .slice(0, max);
}

/** `path:line` of every added line, in the new revision of the reviewed repository. */
export function addedLineKeys(files: readonly ChangedFile[]): Set<string> {
  const keys = new Set<string>();
  for (const file of files) {
    let newLine = 0;
    for (const raw of file.patch.split("\n")) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (hunk !== null) {
        newLine = Number(hunk[1]);
        continue;
      }
      if (raw.startsWith("+++") || raw.startsWith("---") || raw.startsWith("\\") || raw.startsWith("-")) continue;
      if (raw.startsWith("+")) keys.add(`${file.path}:${newLine}`);
      newLine += 1;
    }
  }
  return keys;
}

export type OccurrenceRole = "defines" | "uses";

export interface ContractOccurrence extends SystemLocation {
  repo: string;
  role: OccurrenceRole;
}

export interface IndexedContract extends ContractSymbol {
  files: number;
  repos: string[];
  /** Up to a few occurrences per repository, definitions first. */
  occurrences: ContractOccurrence[];
}

function definesPattern(name: string): RegExp {
  const n = escapeRegExp(name);
  return new RegExp(
    `^\\s*(?:-\\s+)?(?:export\\s+|ENV\\s+|local\\s+|readonly\\s+)?${n}(?::[A-Za-z0-9_\${}.-]+)*\\s*(?::(?!:)|\\?\\?=|\\?=|:=|\\+=|=\\+|\\.=|=\\.|=)` +
      `|add_argument\\(\\s*['"]${n}['"]|\\bdef\\s+${n}\\b|\\b(?:Environment|ExecStart)=.*\\b${n}=`,
  );
}

/**
 * Where the system mentions each contract. Occurrences on the reviewed repository's added lines
 * (`addedLineKeys`) are skipped; a symbol is kept when it occurs elsewhere and in at most `maxFiles` files.
 */
export async function indexContracts(input: {
  repos: readonly SystemRepoDir[];
  reviewedRepo: string;
  symbols: readonly ContractSymbol[];
  addedLines?: ReadonlySet<string>;
  readText: (path: string) => Promise<string>;
  maxFiles?: number;
}): Promise<IndexedContract[]> {
  if (input.symbols.length === 0) return [];
  const maxFiles = input.maxFiles ?? MAX_SYMBOL_FILES;
  const byName = new Map(input.symbols.map((symbol) => [symbol.name, symbol]));
  const names = [...byName.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const pattern = new RegExp(`(?<![A-Za-z0-9_])(${names.join("|")})(?![A-Za-z0-9_])`, "g");
  const defines = new Map([...byName.keys()].map((name) => [name, definesPattern(name)]));
  const addedLines = input.addedLines ?? new Set<string>();
  const found = new Map<string, { files: Set<string>; occurrences: ContractOccurrence[] }>();

  for (const repo of input.repos) {
    for (const path of await listTextFiles(repo.dir)) {
      let text: string;
      try {
        text = await input.readText(join(repo.dir, path));
      } catch {
        continue;
      }
      if (!pattern.test(text)) {
        pattern.lastIndex = 0;
        continue;
      }
      pattern.lastIndex = 0;
      const lines = text.split("\n");
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        if (line.length > 2000) continue;
        if (repo.key === input.reviewedRepo && addedLines.has(`${path}:${index + 1}`)) continue;
        const seen = new Set<string>();
        for (const match of line.matchAll(pattern)) {
          const name = match[1] ?? "";
          if (seen.has(name)) continue;
          seen.add(name);
          const entry = found.get(name) ?? { files: new Set<string>(), occurrences: [] };
          entry.files.add(`${repo.key}\u0000${path}`);
          entry.occurrences.push({ repo: repo.key, path, line: index + 1, role: defines.get(name)?.test(line) === true ? "defines" : "uses" });
          found.set(name, entry);
        }
      }
    }
  }

  const indexed: IndexedContract[] = [];
  for (const [name, entry] of found) {
    const symbol = byName.get(name);
    if (symbol === undefined || entry.files.size > maxFiles) continue;
    const repos = [...new Set(entry.occurrences.map((occurrence) => occurrence.repo))];
    const occurrences = repos.flatMap((repo) =>
      entry.occurrences
        .filter((occurrence) => occurrence.repo === repo)
        .sort((a, b) => (a.role === b.role ? 0 : a.role === "defines" ? -1 : 1))
        .slice(0, MAX_EXAMPLES_PER_REPO));
    indexed.push({ ...symbol, files: entry.files.size, repos, occurrences });
  }
  return indexed.sort((a, b) => contractScore(b, input.reviewedRepo) - contractScore(a, input.reviewedRepo) || a.name.localeCompare(b.name));
}

/** Removed names that are still referenced first, then names shared with other repositories, rarest first. */
export function contractScore(contract: IndexedContract, reviewedRepo: string): number {
  const otherRepos = contract.repos.filter((repo) => repo !== reviewedRepo).length;
  let score = Math.min(otherRepos, 5) * 10 + Math.max(0, MAX_SYMBOL_FILES - contract.files) / 4 - KIND_RANK[contract.kind] * 3;
  if (contract.change === "removed") score += 100;
  else if (contract.change === "modified") score += 20;
  return score;
}

function describeChange(contract: IndexedContract): string {
  if (contract.change === "removed") return "removed by the change but still referenced";
  if (contract.change === "modified") return "changed";
  return "added";
}

export function renderContracts(input: {
  reviewedRepo: string;
  contracts: readonly IndexedContract[];
  localPathOf: (repo: string) => string;
  max?: number;
}): string {
  const where = (occurrence: ContractOccurrence): string =>
    `${occurrence.repo === input.reviewedRepo ? "" : `${input.localPathOf(occurrence.repo)}/`}${occurrence.path}:${occurrence.line}`;
  const lines = [
    "# Contracts touched by the change (generated by Virtual Engineer, read-only context)",
    "",
    `Names that the change to \`${input.reviewedRepo}\` adds or removes, and where else the system defines`,
    "(`defines`) or uses (`uses`) them. The match is textual: check each place before relying on it.",
    "Paths of other repositories are relative to the workspace root.",
  ];
  const contracts = input.contracts.slice(0, input.max ?? 40);
  if (contracts.length === 0) lines.push("", "None of the changed names occur elsewhere in the system.");
  for (const contract of contracts) {
    lines.push(
      "",
      `## \`${contract.name}\` (${contract.kind}, ${describeChange(contract)})`,
      "",
      `Changed at ${contract.origin.path}:${contract.origin.line}; ${contract.files} file(s) in ${contract.repos.length} repositor${contract.repos.length === 1 ? "y" : "ies"}.`,
      "",
      ...contract.occurrences.map((occurrence) => `- ${occurrence.role} ${where(occurrence)} (\`${occurrence.repo}\`)`),
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function buildContractsPromptSection(input: {
  reviewedRepo: string;
  contracts: readonly IndexedContract[];
  localPathOf: (repo: string) => string;
  contextDir: string;
  max?: number;
}): string {
  const top = input.contracts.slice(0, input.max ?? 8);
  if (top.length === 0) return "";
  const where = (occurrence: ContractOccurrence): string =>
    `${occurrence.repo === input.reviewedRepo ? "" : `${input.localPathOf(occurrence.repo)}/`}${occurrence.path}:${occurrence.line}`;
  const lines = [
    "",
    `Names the change touches that the system also defines or uses (all of them in \`${input.contextDir}/${CONTRACTS_FILE}\`):`,
  ];
  for (const contract of top) {
    // Other repositories first: the agent searches its own repository anyway.
    const ordered = [
      ...contract.occurrences.filter((occurrence) => occurrence.repo !== input.reviewedRepo),
      ...contract.occurrences.filter((occurrence) => occurrence.repo === input.reviewedRepo),
    ];
    const examples = ordered.slice(0, 3).map((occurrence) => `${occurrence.role} ${where(occurrence)}`).join("; ");
    lines.push(`- \`${contract.name}\` (${contract.kind}, ${describeChange(contract)}): ${examples}`);
  }
  lines.push("Open these places to check that producers and consumers still agree with the change.");
  return lines.join("\n");
}
