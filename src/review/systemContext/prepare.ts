/**
 * Review-time system context: which sibling repositories to clone next to the reviewed one, and,
 * once cloned, the map of the system given to the review agent.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ProjectPushTargetRecord,
  ProjectRecord,
  ReviewChangeDetails,
  ReviewSystemContextConfig,
  WorkspaceHandle,
} from "../../interfaces.js";
import {
  buildSystemPromptSection,
  renderSystemMap,
  scanSystemEdges,
  selectSystemRepos,
  renderSystemIndex,
  SYSTEM_CONTEXT_DIR,
  SYSTEM_INDEX_FILE,
  SYSTEM_MAP_FILE,
  systemRepoLocalPath,
  type SystemMap,
  type SystemMember,
  type SystemRepoSelection,
} from "./registry.js";
import { feedbackWeight, type RepoFeedback } from "./feedback.js";
import { BRIEF_FILE, buildBrief, buildBriefPromptSection, renderBrief, type BriefItem } from "./brief.js";
import {
  addedLineKeys,
  type ChangedFile,
  CONTRACTS_FILE,
  extractContractSymbols,
  indexContracts,
  type IndexedContract,
  renderContracts,
} from "./contracts.js";
import {
  applySubmodulePins,
  chooseSystemBranches,
  describePin,
  type ListRepositoryBranches,
  readRevisionPins,
} from "./revisions.js";

type CloneTargetBuilder = (details: ReviewChangeDetails) => {
  cloneUrl: string;
  sshKeyPath: string | null;
  sshAgentPubKeyPath?: string | null;
  sshKnownHostsPath: string | null;
};

export interface SystemContextPlan {
  selection: SystemRepoSelection;
  /** Secondary clone targets, one per selected repository, cloned at their default branch. */
  targets: ProjectPushTargetRecord[];
  /** The change's files, from which the contracts it touches are read. */
  changedFiles: ChangedFile[];
  /** Why each target is cloned at its branch; set by {@link resolveSystemBranches}. */
  revisionSources: Record<string, string>;
  /** Branches of each target, when the forge listed them; set by {@link resolveSystemBranches}. */
  branchLists?: Record<string, readonly string[]> | undefined;
  /** Outcomes of earlier findings citing each target, from {@link summarizeSystemFeedback}. */
  feedback?: ReadonlyMap<string, RepoFeedback> | undefined;
}

export function planSystemContext(input: {
  config: ReviewSystemContextConfig;
  discovered: readonly string[];
  details: ReviewChangeDetails;
  changeText: string;
  changedFiles?: readonly ChangedFile[];
  projectId: ProjectRecord["id"];
  integrationId: string;
  buildCloneTarget: CloneTargetBuilder;
}): SystemContextPlan {
  const selection = selectSystemRepos({
    discovered: input.discovered,
    reviewedRepo: input.details.project,
    config: input.config,
    changeText: input.changeText,
  });
  const now = new Date();
  const targets = selection.selected.map((repoKey, index): ProjectPushTargetRecord => {
    // Siblings reuse the integration's clone credentials.
    const target = input.buildCloneTarget({ ...input.details, project: repoKey });
    return {
      id: -2 - index,
      projectId: input.projectId,
      integrationId: input.integrationId,
      repoKey,
      cloneUrl: target.cloneUrl,
      targetBranch: "",
      role: "related",
      commitOrder: 2 + index,
      localPath: systemRepoLocalPath(repoKey),
      sshKeyPath: target.sshKeyPath,
      ...(target.sshAgentPubKeyPath != null ? { sshAgentPubKeyPath: target.sshAgentPubKeyPath } : {}),
      ...(target.sshKnownHostsPath != null ? { sshKnownHostsPath: target.sshKnownHostsPath } : {}),
      reviewerEmails: [],
      createdAt: now,
      updatedAt: now,
    };
  });
  return { selection, targets, changedFiles: [...(input.changedFiles ?? [])], revisionSources: {} };
}

/** Clone each target on the change's target branch when the repository has one. */
export async function resolveSystemBranches(
  plan: SystemContextPlan,
  targetBranch: string,
  listBranches: ListRepositoryBranches | undefined,
  signal?: AbortSignal,
): Promise<SystemContextPlan> {
  const choices = await chooseSystemBranches({ repos: plan.targets.map((target) => target.repoKey), targetBranch, listBranches, signal });
  return {
    ...plan,
    targets: plan.targets.map((target) => ({ ...target, targetBranch: choices.get(target.repoKey)?.branch ?? target.targetBranch })),
    revisionSources: Object.fromEntries(plan.targets.map((target) => [target.repoKey, choices.get(target.repoKey)?.source ?? "default branch"])),
    branchLists: Object.fromEntries(plan.targets.flatMap((target) => {
      const branches = choices.get(target.repoKey)?.branches;
      return branches !== undefined ? [[target.repoKey, branches]] : [];
    })),
  };
}

export type ExecGitInWorkspace = (handle: WorkspaceHandle, args: string[], subPath?: string, signal?: AbortSignal) => Promise<string>;

export interface PreparedSystemContext {
  map: SystemMap;
  contracts: IndexedContract[];
  brief: BriefItem[];
  promptSection: string;
  /** Payload of the `review.context_prepared` event. */
  event: Record<string, unknown>;
}

async function cloneCommit(
  handle: WorkspaceHandle,
  localPath: string,
  execGit: ExecGitInWorkspace | undefined,
  signal: AbortSignal | undefined,
): Promise<string | null | undefined> {
  if (execGit === undefined) return undefined;
  try {
    // `--show-prefix` prints an empty line only at a repository root; a non-empty prefix means the
    // path resolved inside the reviewed repository, so the clone is absent.
    const lines = (await execGit(handle, ["rev-parse", "--is-inside-work-tree", "--show-prefix", "HEAD"], localPath, signal))
      .split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
    const commit = lines[1];
    return lines.length === 2 && lines[0] === "true" && commit !== undefined && /^[0-9a-f]{7,64}$/.test(commit) ? commit : null;
  } catch (err) {
    if (signal?.aborted === true) throw err;
    return null;
  }
}

/**
 * After cloning: find the clones present, map the references between repositories, write
 * `ve-review-context/SYSTEM.md` into the workspace and build the prompt section.
 */
export async function prepareSystemContext(input: {
  handle: WorkspaceHandle;
  details: ReviewChangeDetails;
  plan: SystemContextPlan;
  execGit?: ExecGitInWorkspace | undefined;
  signal?: AbortSignal | undefined;
}): Promise<PreparedSystemContext> {
  const members: SystemMember[] = [];
  const missing: string[] = [];
  for (const target of input.plan.targets) {
    const commit = await cloneCommit(input.handle, target.localPath, input.execGit, input.signal);
    if (commit === null) {
      missing.push(target.repoKey);
      continue;
    }
    members.push({
      key: target.repoKey,
      localPath: target.localPath,
      ...(commit !== undefined ? { commit } : {}),
      branch: target.targetBranch,
      revisionSource: input.plan.revisionSources[target.repoKey] ?? "default branch",
    });
  }

  const root = input.handle.hostWorkspacePath;
  const repos = [{ key: input.details.project, dir: root }, ...members.map((member) => ({ key: member.key, dir: join(root, member.localPath) }))];
  const readText = (path: string): Promise<string> => readFile(path, "utf8");
  const localPathOf = (repo: string): string => members.find((member) => member.key === repo)?.localPath ?? repo;
  // Pins move clones, so they are applied before anything is read from the checkouts.
  const pins = members.length > 0
    ? await readRevisionPins({
      handle: input.handle,
      reviewed: input.details.project,
      targetBranch: input.details.targetBranch,
      repos,
      changedFiles: input.plan.changedFiles,
      execGit: input.execGit,
      signal: input.signal,
    })
    : [];
  await applySubmodulePins({
    handle: input.handle,
    pins,
    localPathOf: (repo) => members.find((member) => member.key === repo)?.localPath,
    execGit: input.execGit,
    signal: input.signal,
  });
  for (const pin of pins) {
    const member = members.find((candidate) => candidate.key === pin.repo);
    if (pin.checkedOut === true && member !== undefined) {
      member.commit = pin.revision;
      member.branch = "";
      member.revisionSource = `submodule pin in \`${input.details.project}\``;
    }
  }
  const edges = await scanSystemEdges(repos, readText);
  const contracts = members.length > 0
    ? await indexContracts({
      repos,
      reviewedRepo: input.details.project,
      symbols: extractContractSymbols(input.plan.changedFiles),
      addedLines: addedLineKeys(input.plan.changedFiles),
      readText,
    })
    : [];
  const brief = members.length > 0
    ? await buildBrief({
      reviewedRepo: input.details.project,
      changedFiles: input.plan.changedFiles,
      contracts,
      edges,
      repos,
      members,
      readText,
      repoWeight: (repo) => feedbackWeight(input.plan.feedback?.get(repo)),
    })
    : [];
  const map: SystemMap = {
    reviewed: { key: input.details.project, targetBranch: input.details.targetBranch },
    members,
    missing,
    truncated: input.plan.selection.truncated,
    edges,
    pins: pins.map((pin) => describePin(pin, input.details.project, localPathOf)),
    pinAlerts: pins
      .filter((pin) => pin.previous !== undefined || pin.onBranch === false)
      .map((pin) => describePin(pin, input.details.project, localPathOf)),
  };
  if (members.length > 0) {
    try {
      await writeFile(join(root, SYSTEM_CONTEXT_DIR, SYSTEM_MAP_FILE), renderSystemMap(map), "utf8");
      await writeFile(join(root, SYSTEM_CONTEXT_DIR, SYSTEM_INDEX_FILE), renderSystemIndex(map, input.plan.branchLists), "utf8");
      await writeFile(
        join(root, SYSTEM_CONTEXT_DIR, CONTRACTS_FILE),
        renderContracts({ reviewedRepo: input.details.project, contracts, localPathOf }),
        "utf8",
      );
      await writeFile(join(root, SYSTEM_CONTEXT_DIR, BRIEF_FILE), renderBrief({ reviewedRepo: input.details.project, items: brief, localPathOf }), "utf8");
    } catch {
      // The prompt section still lists the most-linked repositories and the top of the brief.
    }
  }
  return {
    map,
    contracts,
    brief,
    promptSection: buildSystemPromptSection(map) +
      buildBriefPromptSection({ reviewedRepo: input.details.project, items: brief, localPathOf, contextDir: SYSTEM_CONTEXT_DIR }),
    event: {
      selected: input.plan.targets.length,
      cloned: members.map((member) => ({ repo: member.key, ...(member.commit !== undefined ? { commit: member.commit } : {}) })),
      missing,
      truncated: input.plan.selection.truncated,
      links: edges.length,
      pins: pins.length,
      sameBranch: members.filter((member) => member.revisionSource === "same branch as the change").length,
      contracts: contracts.length,
      crossRepoContracts: contracts.filter((contract) => contract.repos.some((repo) => repo !== input.details.project)).length,
      brief: Object.fromEntries(["missing-path", "templated-path", "contract", "path-reference"]
        .map((kind) => [kind, brief.filter((item) => item.kind === kind).length])),
      ...(input.plan.feedback !== undefined && input.plan.feedback.size > 0
        ? {
            feedback: [...input.plan.feedback].map(([repo, entry]) => ({
              repo,
              ...entry,
              weight: Number(feedbackWeight(entry).toFixed(2)),
            })),
          }
        : {}),
    },
  };
}
