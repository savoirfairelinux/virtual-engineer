/**
 * Revision resolver: which revision of each system repository the review should look at.
 *
 * Before cloning, a repository that has a branch named like the change's target branch is
 * checked out on it (release branches such as `kirkstone` or `debian-main` are shared across
 * the system); the others stay on their default branch. After cloning, the revisions the
 * system itself pins are read: submodules of the reviewed repository, repo-tool manifests and
 * BitBake `SRC_URI`/`SRCREV`. Submodule pins are checked out when the commit can be fetched,
 * and each pinned commit is checked against the repository's branch.
 */
import { join } from "node:path";
import type { WorkspaceHandle } from "../../interfaces.js";
import { listTextFiles, resolveMemberReference } from "./registry.js";
import { readBoundedText } from "./safeFs.js";

const MAX_PIN_FILE_BYTES = 1024 * 1024;

/** Commits of a branch searched for a pinned commit. */
export const PIN_HISTORY_DEPTH = 200;
const MAX_BRANCH_LOOKUPS_IN_FLIGHT = 6;

export type ListRepositoryBranches = (repoKey: string) => Promise<readonly string[]>;
export type ExecGit = (handle: WorkspaceHandle, args: string[], subPath?: string, signal?: AbortSignal) => Promise<string>;
/** Fetch `ref` of a member into its clone's `FETCH_HEAD` with the clone credentials. */
export type FetchMemberRef = (repo: string, ref: string, depth: number) => Promise<void>;

export interface BranchChoice {
  /** Branch to clone, empty for the remote default branch. */
  branch: string;
  source: string;
  /** Branches the forge listed, when it was asked. */
  branches?: readonly string[] | undefined;
}

/** Check out the change's target branch wherever a repository has it. */
export async function chooseSystemBranches(input: {
  repos: readonly string[];
  targetBranch: string;
  listBranches?: ListRepositoryBranches | undefined;
  signal?: AbortSignal | undefined;
}): Promise<Map<string, BranchChoice>> {
  const choices = new Map<string, BranchChoice>();
  const target = input.targetBranch.trim();
  const queue = [...input.repos];
  const worker = async (): Promise<void> => {
    for (let repo = queue.shift(); repo !== undefined; repo = queue.shift()) {
      if (input.signal?.aborted === true) return;
      if (target === "" || input.listBranches === undefined) {
        choices.set(repo, { branch: "", source: "default branch" });
        continue;
      }
      try {
        const branches = await input.listBranches(repo);
        choices.set(repo, branches.includes(target)
          ? { branch: target, source: "same branch as the change", branches }
          : { branch: "", source: `default branch (no \`${target}\` branch)`, branches });
      } catch {
        choices.set(repo, { branch: "", source: "default branch (branches unavailable)" });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_BRANCH_LOOKUPS_IN_FLIGHT, queue.length) }, () => worker()));
  return choices;
}

export type PinKind = "submodule" | "manifest" | "bitbake";

export interface RevisionPin {
  /** Pinned repository. */
  repo: string;
  /** Commit, tag or branch. */
  revision: string;
  /** Branch a recipe fetches the commit from. */
  branch?: string | undefined;
  kind: PinKind;
  /** Repository and file that declare the pin. */
  by: string;
  path: string;
  line?: number | undefined;
  /** Previous revision when the change moves the pin. */
  previous?: string | undefined;
  /** Whether the pinned commit is among the last {@link PIN_HISTORY_DEPTH} commits of the checked-out branch. */
  onBranch?: boolean | undefined;
  /** Branch {@link onBranch} was checked against. */
  checkedBranch?: string | undefined;
  /** The clone was moved to the pinned commit. */
  checkedOut?: boolean | undefined;
}

/** `path` → `url` of each `.gitmodules` entry. */
export function parseGitmodules(text: string): Array<{ path: string; url: string }> {
  const modules: Array<{ path: string; url: string }> = [];
  let current: { path?: string; url?: string } | undefined;
  const flush = (): void => {
    if (current?.path !== undefined && current.url !== undefined) modules.push({ path: current.path, url: current.url });
  };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (/^\[submodule\b/.test(line)) {
      flush();
      current = {};
      continue;
    }
    const entry = /^(path|url)\s*=\s*(.+)$/.exec(line);
    const value = entry?.[2]?.trim();
    if (entry !== null && value !== undefined && current !== undefined) current[entry[1] as "path" | "url"] = value;
  }
  flush();
  return modules;
}

const XML_ATTRIBUTE = /([A-Za-z-]+)\s*=\s*"([^"]*)"/g;
function attributes(tag: string): Record<string, string> {
  return Object.fromEntries([...tag.matchAll(XML_ATTRIBUTE)].map((m) => [m[1] ?? "", m[2] ?? ""]));
}

/** Project revisions of a repo-tool manifest; projects without one take `<default revision>`. */
export function parseManifestPins(text: string): Array<{ name: string; revision: string; line: number }> {
  if (!/<manifest\b/.test(text)) return [];
  const lineOf = (offset: number): number => text.slice(0, offset).split("\n").length;
  const defaultTag = /<default\b[^>]*>/.exec(text);
  const defaultRevision = defaultTag !== null ? attributes(defaultTag[0])["revision"] : undefined;
  const pins: Array<{ name: string; revision: string; line: number }> = [];
  for (const match of text.matchAll(/<project\b[^>]*>/g)) {
    const attrs = attributes(match[0]);
    const name = attrs["name"];
    const revision = attrs["revision"] ?? defaultRevision;
    if (name !== undefined && revision !== undefined && revision !== "") {
      pins.push({ name, revision, line: lineOf(match.index ?? 0) });
    }
  }
  return pins;
}

/**
 * `branch=` and `SRCREV` of recipes fetching a system repository. A source takes the `SRCREV_<name>`
 * of its `;name=` parameter (`default` when absent, which plain `SRCREV` also sets), never another
 * source's revision.
 */
export function parseBitbakePins(text: string): Array<{ reference: string; revision: string; branch?: string; line: number }> {
  const lines = text.split("\n");
  const pins: Array<{ reference: string; revision: string; branch?: string; line: number }> = [];
  const srcrevs = new Map<string, string>();
  for (const line of lines) {
    const m = /^\s*SRCREV(?:_([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*)|:[A-Za-z0-9_-]+)?\s*\??=\s*"([0-9a-f]{40}|\$\{AUTOREV\})"/.exec(line);
    if (m === null || m[2] === undefined) continue;
    const name = m[1] ?? "default";
    if (!srcrevs.has(name)) srcrevs.set(name, m[2]);
  }
  lines.forEach((line, index) => {
    for (const m of line.matchAll(/git:\/\/([^\s;"]+)((?:;[^\s"\\]*)*)/g)) {
      const params = m[2] ?? "";
      const branch = /;branch=([^;\s"]+)/.exec(params)?.[1];
      const name = /;name=([^;\s"]+)/.exec(params)?.[1] ?? "default";
      const revision = srcrevs.get(name) ?? branch;
      if (revision === undefined) continue;
      pins.push({ reference: m[1] ?? "", revision, ...(branch !== undefined && revision !== branch ? { branch } : {}), line: index + 1 });
    }
  });
  return pins;
}

/** Submodule pins the change moves: `path` → previous commit, read from the gitlink diffs. */
export function movedSubmodules(files: ReadonlyArray<{ path: string; patch: string }>): Map<string, string> {
  const moved = new Map<string, string>();
  for (const file of files) {
    const previous = /^-Subproject commit ([0-9a-f]{40})/m.exec(file.patch)?.[1];
    if (previous !== undefined && /^\+Subproject commit [0-9a-f]{40}/m.test(file.patch)) moved.set(file.path, previous);
  }
  return moved;
}

/** Read the reviewed repository's direct gitlinks before moving any members. */
export async function readSubmodulePins(input: {
  handle: WorkspaceHandle;
  reviewed: string;
  repos: ReadonlyArray<{ key: string; dir: string }>;
  changedFiles: ReadonlyArray<{ path: string; patch: string }>;
  execGit?: ExecGit | undefined;
  signal?: AbortSignal | undefined;
}): Promise<RevisionPin[]> {
  const keys = input.repos.map((repo) => repo.key);
  const pins: RevisionPin[] = [];
  const reviewedDir = input.repos.find((repo) => repo.key === input.reviewed)?.dir;

  if (reviewedDir !== undefined && input.execGit !== undefined) {
    const gitmodules = await readBoundedText(join(reviewedDir, ".gitmodules"), MAX_PIN_FILE_BYTES);
    const modules = gitmodules === null ? [] : parseGitmodules(gitmodules);
    const moved = movedSubmodules(input.changedFiles);
    for (const module of modules) {
      const repo = resolveMemberReference(module.url, keys);
      if (repo === undefined || repo === input.reviewed) continue;
      try {
        const entry = (await input.execGit(input.handle, ["ls-tree", "HEAD", "--", module.path], undefined, input.signal)).trim();
        const commit = /^160000 commit ([0-9a-f]{40})\t/.exec(entry)?.[1];
        if (commit !== undefined) {
          pins.push({ repo, revision: commit, kind: "submodule", by: input.reviewed, path: module.path, previous: moved.get(module.path) });
        }
      } catch (err) {
        if (input.signal?.aborted === true) throw err;
      }
    }
  }

  return pins;
}

/** Read manifest and recipe pins in the resulting checkouts and rank all pins together. */
export async function readRevisionPins(input: {
  reviewed: string;
  targetBranch: string;
  repos: ReadonlyArray<{ key: string; dir: string }>;
  submodulePins: readonly RevisionPin[];
}): Promise<RevisionPin[]> {
  const keys = input.repos.map((repo) => repo.key);
  const pins = [...input.submodulePins];
  for (const repo of input.repos) {
    const files = await listTextFiles(repo.dir);
    const manifests = relevantManifests(files.filter((path) => path.endsWith(".xml")), input.targetBranch);
    for (const path of files) {
      const manifest = manifests.files.has(path);
      const recipe = /\.(?:bb|bbappend|inc)$/.test(path);
      if (!manifest && !recipe) continue;
      const text = await readBoundedText(join(repo.dir, path), MAX_PIN_FILE_BYTES);
      if (text === null) continue;
      if (manifest) {
        for (const pin of parseManifestPins(text)) {
          const target = resolveMemberReference(pin.name, keys);
          if (target === undefined || target === repo.key || (!manifests.specific && target !== input.reviewed)) continue;
          pins.push({ repo: target, revision: pin.revision, kind: "manifest", by: repo.key, path, line: pin.line });
        }
      } else {
        for (const pin of parseBitbakePins(text)) {
          const target = resolveMemberReference(pin.reference, keys);
          if (target !== undefined && target !== repo.key) {
            pins.push({ repo: target, revision: pin.revision, branch: pin.branch, kind: "bitbake", by: repo.key, path, line: pin.line });
          }
        }
      }
    }
  }
  // Pins of and on the reviewed repository first.
  const rank = (pin: RevisionPin): number => (pin.by === input.reviewed ? 0 : pin.repo === input.reviewed ? 1 : 2);
  return pins.map((pin, index) => ({ pin, index }))
    .sort((a, b) => rank(a.pin) - rank(b.pin) || a.index - b.index)
    .map(({ pin }) => pin);
}

/**
 * Manifest repositories keep one manifest per release (`kirkstone.xml`, `scarthgap.xml`...):
 * read the one named after the change's target branch, else `default.xml`. Otherwise all of them
 * are read but `specific` is false: they only say something about the reviewed repository.
 */
export function relevantManifests(xmlFiles: readonly string[], targetBranch: string): { files: Set<string>; specific: boolean } {
  const base = (path: string): string => path.split("/").pop() ?? path;
  const named = xmlFiles.filter((path) => targetBranch !== "" && base(path) === `${targetBranch}.xml`);
  if (named.length > 0) return { files: new Set(named), specific: true };
  const defaults = xmlFiles.filter((path) => base(path) === "default.xml");
  return defaults.length > 0 ? { files: new Set(defaults), specific: true } : { files: new Set(xmlFiles), specific: false };
}

async function gitSucceeds(run: () => Promise<unknown>, signal?: AbortSignal): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (err) {
    if (signal?.aborted === true) throw err;
    return false;
  }
}

/**
 * For each submodule pin of the reviewed repository: deepen the clone's branch, record whether
 * the pinned commit is on it, then fetch and check out the pinned commit. Best effort: the
 * clone keeps its branch when the commit cannot be fetched.
 */
export async function applySubmodulePins(input: {
  handle: WorkspaceHandle;
  pins: RevisionPin[];
  localPathOf: (repo: string) => string | undefined;
  execGit?: ExecGit | undefined;
  /** Credential-aware fetch; without it the clone's credential-free `origin` is used. */
  fetchRef?: FetchMemberRef | undefined;
  signal?: AbortSignal | undefined;
}): Promise<void> {
  const execGit = input.execGit;
  if (execGit === undefined) return;
  const fetchRef = input.fetchRef;
  for (const pin of input.pins) {
    if (pin.kind !== "submodule") continue;
    const localPath = input.localPathOf(pin.repo);
    if (localPath === undefined) continue;
    const git = (args: string[]): Promise<string> => execGit(input.handle, args, localPath, input.signal);
    const fetch = (ref: string, depth: number): Promise<unknown> => fetchRef !== undefined
      ? fetchRef(pin.repo, ref, depth)
      : git(["fetch", "-q", `--depth=${depth}`, "origin", ref]);
    let branch = "";
    try {
      branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    } catch (err) {
      if (input.signal?.aborted === true) throw err;
    }
    if (branch !== "" && branch !== "HEAD"
      && await gitSucceeds(() => fetch(branch, PIN_HISTORY_DEPTH), input.signal)) {
      pin.onBranch = await gitSucceeds(() => git(["merge-base", "--is-ancestor", pin.revision, "FETCH_HEAD"]), input.signal);
      pin.checkedBranch = branch;
    }
    const present = await gitSucceeds(() => git(["cat-file", "-e", `${pin.revision}^{commit}`]), input.signal)
      || await gitSucceeds(() => fetch(pin.revision, 1), input.signal);
    pin.checkedOut = present && await gitSucceeds(() => git(["checkout", "-q", "--detach", pin.revision]), input.signal);
  }
}

function short(revision: string): string {
  return /^[0-9a-f]{40}$/.test(revision) ? revision.slice(0, 12) : revision;
}

export function describePin(pin: RevisionPin, reviewed: string, localPathOf: (repo: string) => string): string {
  const where = `${pin.by === reviewed ? "" : `${localPathOf(pin.by)}/`}${pin.path}${pin.line !== undefined ? `:${pin.line}` : ""}`;
  const branch = pin.branch !== undefined ? ` from branch \`${pin.branch}\`` : "";
  const parts = [`\`${pin.repo}\` at \`${short(pin.revision)}\`${branch} (${pin.kind} in ${where})`];
  if (pin.previous !== undefined) parts.push(`moved by this change from \`${short(pin.previous)}\``);
  const checked = pin.checkedBranch !== undefined ? `\`${pin.checkedBranch}\` of \`${pin.repo}\`` : "the checked-out branch";
  if (pin.onBranch === false) {
    parts.push(`NOT among the last ${PIN_HISTORY_DEPTH} commits of ${checked}: check that the pinned commit is merged there and not a work-in-progress or force-pushed revision`);
  }
  if (pin.onBranch === true) parts.push(`on ${checked}`);
  if (pin.checkedOut === true) parts.push("checked out at the pin");
  else if (pin.kind === "submodule") parts.push("could not be fetched; the clone stays on its branch");
  return parts.join("; ");
}
