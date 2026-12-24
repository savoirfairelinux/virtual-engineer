import { useEffect, useId, useRef, useState, type JSX, type ReactNode } from "react";
import { focusProjectSetting, type ProjectSettingFocus } from "./projectSettingFocus.ts";
import { Modal, Field, FieldInput, FieldSelect, FormError, FormRow, FormActions, FieldTextarea } from "../../components/Modal.tsx";
import { Icon } from "../../components/Icon.tsx";
import { Tag } from "../../components/Tag.tsx";
import { ApiError, api } from "../../api.ts";
import type { ApiAgent, ApiIntegration, ApiProjectDetail, ReviewAssignmentMode } from "../../types.ts";
import { ProjectSkillSourcesField, buildSkillSourcesPayload, skillSourceToRow, supportsSkillSources, type SkillSource, type SkillSourceRow } from "./ProjectSkillSourcesField.tsx";
import { RepositoryKeyField, RepositoryKeysField, TargetBranchField, TicketProjectKeyField } from "./ProjectFormFields.tsx";
import { duplicateScopeError, PROJECT_STARTERS, type DuplicateProjectDraft } from "./projectSetupDraft.ts";
import {
  VENDOR_ORIGIN_LABELS,
  VENDOR_ORIGIN_TONES,
  WORKSPACE_MEMBER_GAP,
  WORKSPACE_MEMBER_LIST_MAX_HEIGHT,
  WORKSPACE_MEMBER_ROW_HEIGHT,
  checkedSourcesAfterError,
  emptyPushTarget,
  firstTargetBranch,
  type EditablePushTargetField,
  legacyRoleForPushTarget,
  manualLocalPath,
  saveCheckSourcesFromSkillSources,
  saveCheckStatusLabel,
  vendorComponentKey,
  vendorComponentName,
  workspaceMemberSearchText,
  type PushTarget,
  type RepositoryBindingResolution,
  type SaveCheckSource,
  type TicketSource,
  type VendorComponentRow,
  type WorkspacePushTargetScanResponse,
  type WorkspaceScanMember,
  type WorkspaceScanPreview,
} from "./projectFormTypes.ts";

type SetupCapability = ApiIntegration["domainCapabilities"][number];

interface Props {
  agents: ApiAgent[];
  integrations: ApiIntegration[];
  project?: ProjectFormProject;
  focusSetting?: ProjectSettingFocus | undefined;
  readonly duplicate?: DuplicateProjectDraft | undefined;
  onClose: () => void;
  onSaved: (created?: ApiProjectDetail) => void;
  onOpenAgents?: () => void;
  onOpenIntegrations?: () => void;
  onDraftChange?: () => void;
  onCreateAgent?: (purpose: ApiAgent["type"], select: (agent: ApiAgent) => void) => void;
  onCreateConnection?: (capability: SetupCapability, select: (integration: ApiIntegration) => void) => void;
  creatableCapabilities?: readonly SetupCapability[];
}

function Advanced({ edit, label, children }: {
  readonly edit: boolean;
  readonly label: string;
  readonly children: ReactNode;
}): JSX.Element {
  return edit ? <>{children}</> : (
    <details>
      <summary style={{ cursor: "pointer" }}>{label}</summary>
      <div style={{ marginTop: 12 }}><FormRow>{children}</FormRow></div>
    </details>
  );
}

interface ProjectFormProject {
  id: string;
  name: string;
  type: "coding" | "review";
  agentId: string | null;
  postCloneScript?: string;
  skillSources?: SkillSource[];
  gerritTopicOverride?: string | null;
  useFullTicketUrlInCommits?: boolean;
  postReviewLinkToTicket?: boolean;
  reactToCiFailures?: boolean;
  ticketSource?: {
    integration: { id: string; name: string; provider: string } | null;
    ticketProjectKey: string;
  } | null;
  reviewConfig?: {
    integration: { id: string; name: string; provider: string } | null;
    repos: string[];
    assignmentMode?: ReviewAssignmentMode;
    branches?: string[];
  } | null;
  pushTargets?: Array<{
    integrationId: string | null;
    repoKey: string;
    cloneUrl: string;
    targetBranch: string;
    role: "primary" | "submodule" | "dependency" | "related";
    commitOrder: number;
    localPath: string;
    sshKeyPath?: string | null;
    reviewerEmails?: string[];
  }>;
}

interface ActiveTaskSummary {
  taskId: string;
  ticketId: string;
  ticketTitle: string;
  state: string;
}

function activeTaskSummaries(value: unknown): ActiveTaskSummary[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate): ActiveTaskSummary[] => {
    if (typeof candidate !== "object" || candidate === null) return [];
    const record = candidate as Record<string, unknown>;
    if (typeof record["taskId"] !== "string" || typeof record["state"] !== "string") return [];
    return [{
      taskId: record["taskId"],
      ticketId: typeof record["ticketId"] === "string" ? record["ticketId"] : "",
      ticketTitle: typeof record["ticketTitle"] === "string" ? record["ticketTitle"] : "",
      state: record["state"],
    }];
  });
}

async function putProjectConfiguration(
  path: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<boolean> {
  let confirmedActiveTaskIds: string[] | undefined;
  while (true) {
    try {
      await api.put(
        path,
        confirmedActiveTaskIds === undefined ? payload : { ...payload, confirmedActiveTaskIds },
        { signal },
      );
      return true;
    } catch (error: unknown) {
      if (signal.aborted) return false;
      if (!(error instanceof ApiError) || error.code !== "ACTIVE_TASKS_CONFIRMATION_REQUIRED") throw error;
      const tasks = activeTaskSummaries(error.details);
      if (tasks.length === 0) throw error;
      const taskList = tasks.map((task) =>
        `- ${task.ticketTitle || task.ticketId || task.taskId} (${task.taskId}, ${task.state})`
      ).join("\n");
      const message = [
        "This changes the project's execution configuration. Active tasks will continue their current cycle and may fail if a later step is incompatible.",
        "",
        "Affected tasks:",
        taskList,
        "",
        "Save this configuration?",
      ].join("\n");
      if (!window.confirm(message)) return false;
      confirmedActiveTaskIds = tasks.map((task) => task.taskId);
    }
  }
}

export function ProjectFormModal({
  agents, integrations, project, focusSetting, duplicate, onClose, onSaved, onOpenAgents, onOpenIntegrations, onDraftChange,
  onCreateAgent, onCreateConnection, creatableCapabilities = [],
}: Props): JSX.Element {
  const isEditMode = project !== undefined;
  const focusAnchor = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!isEditMode || !focusSetting) return;
    const frame = requestAnimationFrame(() => {
      const form = focusAnchor.current?.closest<HTMLElement>(".config-form-page, [role=dialog]");
      if (form) focusProjectSetting(form, focusSetting);
    });
    return () => cancelAnimationFrame(frame);
  }, [focusSetting, isEditMode]);
  const [projectType, setProjectType] = useState<ApiAgent["type"] | "">(project?.type ?? duplicate?.type ?? "");
  const [previewing, setPreviewing] = useState(false);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const previewHeadingId = useId();
  const [name, setName] = useState(duplicate?.name ?? "");
  const [agentId, setAgentId] = useState(duplicate?.agentId ?? "");
  const [postCloneScript, setPostCloneScript] = useState("");
  const [skillSourceRows, setSkillSourceRows] = useState<SkillSourceRow[]>([]);
  const [gerritTopicOverride, setGerritTopicOverride] = useState("");
  const [useFullTicketUrlInCommits, setUseFullTicketUrlInCommits] = useState(false);
  const [postReviewLinkToTicket, setPostReviewLinkToTicket] = useState(false);
  const [reactToCiFailures, setReactToCiFailures] = useState(false);

  // Coding-specific
  const [ticketSource, setTicketSource] = useState<TicketSource>({ integrationId: "", ticketProjectKey: "" });
  const [pushTargets, setPushTargets] = useState<PushTarget[]>([emptyPushTarget()]);

  // Review-specific
  const [reviewIntegrationId, setReviewIntegrationId] = useState("");
  const [reviewRepoKeys, setReviewRepoKeys] = useState<string[]>([]);
  const [reviewAssignmentMode, setReviewAssignmentMode] = useState<ReviewAssignmentMode>("manual");
  // Kept as typed text so separators survive while editing; parsed on save.
  const [reviewBranchesText, setReviewBranchesText] = useState("");

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveCheckSources, setSaveCheckSources] = useState<SaveCheckSource[]>([]);
  const saveAbortRef = useRef<AbortController | null>(null);
  const [repositoryResolutionMessages, setRepositoryResolutionMessages] = useState<Record<string, string>>({});
  const [workspaceScans, setWorkspaceScans] = useState<Record<string, WorkspaceScanPreview>>({});
  const [workspaceScanQueries, setWorkspaceScanQueries] = useState<Record<string, string>>({});
  const [scanningWorkspaceUrl, setScanningWorkspaceUrl] = useState<string | null>(null);
  const [addingWorkspaceMember, setAddingWorkspaceMember] = useState<string | null>(null);
  const [workspaceScanErrors, setWorkspaceScanErrors] = useState<Record<string, string>>({});
  const [vendorComponents, setVendorComponents] = useState<VendorComponentRow[]>([]);
  const vendorComponentsDirtyRef = useRef(false);

  const trackVendorComponent = (member: WorkspaceScanMember) => {
    vendorComponentsDirtyRef.current = true;
    setVendorComponents((prev) => prev.some((component) => vendorComponentKey(component) === vendorComponentKey(member))
      ? prev
      : [...prev, {
        sourcePath: member.sourcePath,
        localPath: member.localPath,
        cloneUrl: member.cloneUrl,
        revision: member.revision,
        origin: member.origin,
      }]);
  };

  const removeVendorComponent = (key: string) => {
    vendorComponentsDirtyRef.current = true;
    setVendorComponents((prev) => prev.filter((component) => vendorComponentKey(component) !== key));
  };

  useEffect(() => {
    if (!project) return;
    setProjectType(project.type);
    setName(project.name);
    setAgentId(project.agentId ?? "");
    setPostCloneScript(project.postCloneScript ?? "");
    setSkillSourceRows((project.skillSources ?? []).map(skillSourceToRow));
    setGerritTopicOverride(project.gerritTopicOverride ?? "");
    setUseFullTicketUrlInCommits(project.useFullTicketUrlInCommits ?? false);
    setPostReviewLinkToTicket(project.postReviewLinkToTicket ?? false);
    setReactToCiFailures(project.reactToCiFailures ?? false);

    if (project.type === "coding") {
      setTicketSource({
        integrationId: project.ticketSource?.integration?.id ?? "",
        ticketProjectKey: project.ticketSource?.ticketProjectKey ?? "",
      });
      const nextTargets = (project.pushTargets ?? []).map((t) => ({
        integrationId: t.integrationId ?? "",
        repoKey: t.repoKey,
        cloneUrl: t.cloneUrl,
        targetBranch: t.targetBranch,
        role: t.role,
        commitOrder: t.commitOrder,
        sshKeyPath: t.sshKeyPath,
        localPath: t.localPath,
        localPathMode: "fixed" as const,
        origin: "manual" as const,
        reviewerEmails: (t.reviewerEmails ?? []).join(", "),
      }));
      setPushTargets(nextTargets.length > 0 ? nextTargets : [emptyPushTarget()]);
      setVendorComponents([]);
      vendorComponentsDirtyRef.current = false;
      void api.get<{ components: VendorComponentRow[] }>(`/api/admin/projects/${project.id}/vendor-components`)
        // A slow GET must not undo what the operator tracked while it was in flight.
        .then((response) => { if (!vendorComponentsDirtyRef.current) setVendorComponents(response.components); })
        .catch(() => { /* vendor components are optional metadata */ });
    } else {
      setReviewIntegrationId(project.reviewConfig?.integration?.id ?? "");
      setReviewRepoKeys(project.reviewConfig?.repos ?? []);
      setReviewAssignmentMode(project.reviewConfig?.assignmentMode ?? "manual");
      setReviewBranchesText((project.reviewConfig?.branches ?? []).join(", "));
    }
  }, [project]);

  useEffect(() => {
    const integration = integrations.find((item) => item.id === reviewIntegrationId);
    const modes = integration?.reviewAssignmentModes ?? ["manual"];
    if (!modes.includes(reviewAssignmentMode)) setReviewAssignmentMode("manual");
  }, [integrations, reviewAssignmentMode, reviewIntegrationId]);

  useEffect(() => {
    return () => saveAbortRef.current?.abort();
  }, []);

  const currentAgents = agents.filter((a) => a.type === projectType && a.enabled);
  const selectedAgent = agents.find((agent) => agent.id === agentId);
  const unavailableBinding = agentId !== "" && agentId === project?.agentId && !currentAgents.some((a) => a.id === agentId);

  const ticketingIntegrations = integrations.filter((i) => i.domainCapabilities.includes("issue_tracking") && (isEditMode || i.enabled));
  const vcsIntegrations = integrations.filter((i) => i.domainCapabilities.includes("source_control") && (isEditMode || i.enabled));
  const reviewIntegrations = integrations.filter((i) => i.domainCapabilities.includes("code_review") && i.enabled);
  const missingIntegrations = projectType === "coding"
    ? [
        ...(!ticketingIntegrations.some((i) => i.enabled) ? ["No enabled ticketing integrations are available for the ticket source."] : []),
        ...(!vcsIntegrations.some((i) => i.enabled) ? ["No enabled source control integrations are available for push targets."] : []),
      ]
    : reviewIntegrations.length === 0 ? ["No enabled code review integrations are available for review repositories."] : [];
  const selectedReviewIntegration = integrations.find((integration) => integration.id === reviewIntegrationId);
  const reviewAssignmentModes = selectedReviewIntegration?.reviewAssignmentModes ?? ["manual"];

  const updatePushTarget = (idx: number, key: EditablePushTargetField, val: string) => {
    setPushTargets((prev) => prev.map((t, i) => i === idx ? { ...t, [key]: val } : t));
  };

  const integrationProvider = (integrationId: string) =>
    integrations.find((integration) => integration.id === integrationId)?.provider;

  const supportsReviewerEmails = (integrationId: string) => {
    const provider = integrationProvider(integrationId);
    return provider === "gerrit" || provider === "gitlab";
  };

  const selectedAgentProvider = selectedAgent?.integrationId ? integrationProvider(selectedAgent.integrationId) : undefined;
  const showSkillSources = (isEditMode && agentId === (project.agentId ?? "") && skillSourceRows.length > 0)
    || (selectedAgentProvider !== undefined && supportsSkillSources(selectedAgentProvider));
  const showGerritTopic = (isEditMode && gerritTopicOverride.trim() !== "")
    || pushTargets.some((target) => integrationProvider(target.integrationId) === "gerrit");
  const hasTicketSource = ticketSource.integrationId !== "";
  const hasExecutionConnection = integrations.some((i) => i.enabled && i.domainCapabilities.includes("agent_execution"));
  const reviewBranches = reviewBranchesText.split(",").map((branch) => branch.trim()).filter(Boolean);
  const integrationName = (id: string) => integrations.find((i) => i.id === id)?.name ?? id;

  const connectionAction = (capability: SetupCapability, label: string, select: (integration: ApiIntegration) => void): JSX.Element | null =>
    onCreateConnection && creatableCapabilities.includes(capability)
      ? <button type="button" className="btn ghost" onClick={() => onCreateConnection(capability, (integration) => {
          if (integration.enabled && integration.domainCapabilities.includes(capability)) select(integration);
        })}>{label}</button>
      : null;

  const clearSkillSourcesForAgentChange = (): boolean => {
    if (skillSourceRows.length === 0) return true;
    if (!window.confirm("Changing the agent will clear all additional skill sources from this draft. Continue?")) return false;
    setSkillSourceRows([]);
    setSaveCheckSources([]);
    return true;
  };

  const chooseProjectType = (nextType: string): void => {
    if ((nextType !== "coding" && nextType !== "review") || nextType === projectType) return;
    if (!clearSkillSourcesForAgentChange()) return;
    setProjectType(nextType);
    setAgentId("");
    setError(null);
    onDraftChange?.();
  };

  const updatePushTargetIntegration = (idx: number, integrationId: string) => {
    if (!pushTargets.some((target, targetIndex) =>
      targetIndex === idx
        ? integrationProvider(integrationId) === "gerrit"
        : integrationProvider(target.integrationId) === "gerrit"
    )) setGerritTopicOverride("");
    setPushTargets((prev) => prev.map((target, targetIndex) => {
      if (targetIndex !== idx || target.integrationId === integrationId) return target;
      if (!target.integrationId) return { ...target, integrationId };
      const previousRepository = integrations.find((candidate) => candidate.id === target.integrationId)
        ?.discoveredResources?.repositories?.find((candidate) => candidate.key === target.repoKey);
      const cloneUrlFromPreviousRepository = previousRepository !== undefined
        && (target.cloneUrl === previousRepository.cloneUrlHttp || target.cloneUrl === previousRepository.cloneUrlSsh);
      return {
        ...target,
        integrationId,
        repoKey: "",
        cloneUrl: cloneUrlFromPreviousRepository ? "" : target.cloneUrl,
        // Scanned rows keep their manifest revision; it does not come from the previous repository.
        targetBranch: target.origin === "manual" ? "main" : target.targetBranch,
      };
    }));
  };

  const addPushTarget = () => {
    setPushTargets((prev) => [...prev, { ...emptyPushTarget(), localPath: `repo-${prev.length + 1}`, localPathMode: "derived" }]);
  };

  const updatePushTargetRepoKey = (idx: number, repoKey: string) => {
    setPushTargets((prev) => prev.map((target, targetIndex) => {
      if (targetIndex !== idx) return target;
      // A scanned URL is often only a mirror, so the picked repository owns the clone URL instead.
      const discovered = integrations.find((candidate) => candidate.id === target.integrationId)
        ?.discoveredResources?.repositories?.find((candidate) => candidate.key === repoKey);
      const cloneUrl = discovered && (target.origin === "workspace_scan" || !target.cloneUrl.trim())
        ? discovered.cloneUrlHttp ?? discovered.cloneUrlSsh ?? target.cloneUrl
        : target.cloneUrl;
      return {
        ...target,
        repoKey,
        cloneUrl,
        ...(target.localPathMode === "derived"
          ? { localPath: manualLocalPath(repoKey, `repo-${idx + 1}`, prev, idx) }
          : {}),
      };
    }));
  };

  const removePushTarget = (idx: number) => {
    if (!pushTargets.some((target, targetIndex) =>
      targetIndex !== idx && integrationProvider(target.integrationId) === "gerrit"
    )) setGerritTopicOverride("");
    setPushTargets((prev) => prev.filter((_, i) => i !== idx));
  };

  const resolvePushTarget = async (idx: number) => {
    const target = pushTargets[idx];
    const cloneUrl = target?.cloneUrl.trim() ?? "";
    if (!target || !cloneUrl || target.integrationId || target.repoKey) return;

    setRepositoryResolutionMessages((prev) => ({ ...prev, [cloneUrl]: "Checking existing integrations…" }));
    try {
      const response = await api.post<{ repositories: RepositoryBindingResolution[] }>(
        "/api/admin/projects/resolve-repositories",
        { repositories: [{ cloneUrl, localPath: target.localPath }] },
      );
      const resolution = response.repositories[0];
      if (!resolution) {
        setRepositoryResolutionMessages((prev) => ({ ...prev, [cloneUrl]: "No integration match returned" }));
        return;
      }
      if (resolution.status === "matched" && resolution.match) {
        const match = resolution.match;
        if (!match.enabled) {
          setRepositoryResolutionMessages((prev) => ({
            ...prev,
            [cloneUrl]: `Match found in disabled integration ${match.integrationName}; ${isEditMode ? "select it explicitly to continue" : "enable it before selecting it"}`,
          }));
          return;
        }
        const integration = integrations.find((candidate) => candidate.id === match.integrationId);
        const repository = integration?.discoveredResources?.repositories?.find((candidate) => candidate.key === match.repoKey);
        setPushTargets((prev) => prev.map((candidate, candidateIdx) => {
          if (candidateIdx !== idx || candidate.cloneUrl.trim() !== cloneUrl || candidate.integrationId || candidate.repoKey) {
            return candidate;
          }
          return {
            ...candidate,
            integrationId: match.integrationId,
            repoKey: match.repoKey,
            ...(candidate.localPathMode === "derived"
              ? { localPath: manualLocalPath(match.repoKey, `repo-${candidateIdx + 1}`, prev, candidateIdx) }
              : {}),
            targetBranch: (!candidate.targetBranch || candidate.targetBranch === "main")
              ? (repository?.defaultBranch ?? "main")
              : candidate.targetBranch,
          };
        }));
        setRepositoryResolutionMessages((prev) => ({
          ...prev,
          [cloneUrl]: `Matched ${match.integrationName}${match.enabled ? "" : " (disabled)"}`,
        }));
        return;
      }
      if (resolution.status === "ambiguous") {
        setRepositoryResolutionMessages((prev) => ({
          ...prev,
          [cloneUrl]: `Multiple integrations match: ${resolution.candidates.map((candidate) => candidate.integrationName).join(", ")}`,
        }));
        return;
      }
      setRepositoryResolutionMessages((prev) => ({ ...prev, [cloneUrl]: "No existing integration matches this repository" }));
    } catch (resolutionError) {
      setRepositoryResolutionMessages((prev) => ({
        ...prev,
        [cloneUrl]: resolutionError instanceof Error ? resolutionError.message : "Repository matching failed",
      }));
    }
  };

  const scanWorkspace = async (idx: number) => {
    const target = pushTargets[idx];
    if (!target?.integrationId || !target.repoKey || !target.cloneUrl.trim()) return;
    const cloneUrl = target.cloneUrl.trim();
    setScanningWorkspaceUrl(cloneUrl);
    setWorkspaceScanErrors((previous) => {
      const next = { ...previous };
      delete next[cloneUrl];
      return next;
    });
    try {
      const scan = await api.post<WorkspacePushTargetScanResponse>(
        "/api/admin/projects/scan-push-targets",
        {
          integrationId: target.integrationId,
          repoKey: target.repoKey,
          cloneUrl,
          ...(target.targetBranch.trim() ? { revision: target.targetBranch.trim() } : {}),
        },
      );
      const members = scan.repositories;
      setWorkspaceScans((prev) => ({
        ...prev,
        [cloneUrl]: {
          manifestFiles: scan.manifestFiles,
          members,
          diagnostics: scan.diagnostics,
        },
      }));
    } catch (scanError) {
      setWorkspaceScanErrors((previous) => ({
        ...previous,
        [cloneUrl]: scanError instanceof Error ? scanError.message : "Workspace scan failed",
      }));
    } finally {
      setScanningWorkspaceUrl((current) => current === cloneUrl ? null : current);
    }
  };

  // Unresolved members are added with whatever the scan knows; the operator then picks the repository
  // that really receives the change in the push target row, which is where a mirror gets corrected.
  const addWorkspaceMember = async (member: WorkspaceScanMember) => {
    if (pushTargets.some((target) => target.localPath === member.localPath)) return;
    const resolution = member.resolution;
    const match = resolution?.status === "matched" && resolution.match.enabled ? resolution.match : null;
    const memberKey = `${member.sourcePath}:${member.localPath}`;
    setAddingWorkspaceMember(memberKey);
    try {
      let firstBranch: string | undefined;
      if (match) {
        try {
          const response = await api.get<{ branches: string[] }>(`/api/admin/integrations/${match.integrationId}/branches?repoKey=${encodeURIComponent(match.repoKey)}`);
          firstBranch = Array.isArray(response.branches) ? response.branches[0] : undefined;
        } catch {
          // Branch discovery is best-effort; the manifest/provider fallback remains usable.
        }
      }
      const integration = match ? integrations.find((candidate) => candidate.id === match.integrationId) : undefined;
      const repository = match ? integration?.discoveredResources?.repositories?.find((candidate) => candidate.key === match.repoKey) : undefined;
      setPushTargets((prev) => prev.some((target) => target.localPath === member.localPath) ? prev : [...prev, {
        integrationId: match?.integrationId ?? "",
        repoKey: match?.repoKey ?? "",
        cloneUrl: member.cloneUrl ?? "",
        targetBranch: firstBranch ?? firstTargetBranch(member.revision, repository?.defaultBranch),
        // A fetched dependency has no place in the tree, so VE picks a free checkout directory for it.
        localPath: member.relation === "fetched"
          ? manualLocalPath(member.localPath, `repo-${prev.length + 1}`, prev, prev.length)
          : member.localPath,
        localPathMode: "fixed",
        origin: "workspace_scan",
        relation: member.relation,
        reviewerEmails: "",
      }]);
    } finally {
      setAddingWorkspaceMember((current) => current === memberKey ? null : current);
    }
  };

  const creationError = (): string | null => {
    if (!projectType) return "Choose what this project will do";
    if (!name.trim()) return "Project name is required";
    if (projectType === "coding") {
      if (!ticketingIntegrations.some((i) => i.id === ticketSource.integrationId)) return "Select a ticketing integration";
      if (!ticketSource.ticketProjectKey.trim()) return "Ticket project key is required";
    } else {
      if (!reviewIntegrations.some((i) => i.id === reviewIntegrationId)) return "Select a review integration";
      if (reviewRepoKeys.length === 0) return "Add at least one review repository";
    }
    if (duplicate) {
      const conflict = duplicateScopeError(duplicate, ticketSource, reviewIntegrationId, reviewRepoKeys);
      if (conflict) return conflict;
    }
    if (projectType === "coding") {
      if (pushTargets.length === 0) return "Add at least one repository";
      const incomplete = pushTargets.findIndex((t) => !vcsIntegrations.some((i) => i.id === t.integrationId)
        || !t.repoKey.trim() || !t.cloneUrl.trim() || !t.targetBranch.trim());
      if (incomplete >= 0) return `Repository #${incomplete + 1} needs a connection, repository key, clone URL, and target branch`;
    }
    if (!currentAgents.some((agent) => agent.id === agentId)) return `Select an enabled ${projectType} agent`;
    return null;
  };

  const showPreview = (): void => {
    const problem = creationError();
    setError(problem);
    if (!problem) setPreviewing(true);
  };

  useEffect(() => {
    if (previewing) previewHeading.current?.focus();
  }, [previewing]);

  const handleSave = async () => {
    if (saving) {
      return;
    }
    if (!name.trim()) { setError("Project name is required"); return; }
    if (!agentId) { setError("Select an agent"); return; }
    if (!currentAgents.some((agent) => agent.id === agentId)) {
      setError(`Select an enabled ${projectType} agent before saving`);
      return;
    }
    if (!isEditMode) {
      const problem = creationError();
      if (!previewing || problem) { setError(problem); setPreviewing(false); return; }
    }
    const abort = new AbortController();
    saveAbortRef.current = abort;
    setSaving(true);
    setError(null);
    setSaveCheckSources([]);
    try {
      let created: ApiProjectDetail | undefined;
      const skillSources = buildSkillSourcesPayload(skillSourceRows);
      if (skillSources === null) { setError("Skill source rows require at least one skill or Install all, and SSH port must be between 1 and 65535"); setSaveCheckSources([]); return; }
      if (projectType === "coding") {
        if (!ticketSource.integrationId) { setError("Ticket source integration is required"); setSaveCheckSources([]); return; }
        if (!ticketSource.ticketProjectKey.trim()) { setError("Ticket project key is required"); setSaveCheckSources([]); return; }
        if (pushTargets.length === 0) { setError("At least one push target is required"); setSaveCheckSources([]); return; }
        setSaveCheckSources(saveCheckSourcesFromSkillSources(skillSources, "checking"));
        let nextCommitOrder = Math.max(0, ...pushTargets.map((target) => target.commitOrder ?? 0));
        const payload = {
          type: "coding",
          name,
          agentId,
          postCloneScript: postCloneScript || undefined,
          skillSources,
          gerritTopicOverride: showGerritTopic ? gerritTopicOverride.trim() || null : null,
          useFullTicketUrlInCommits,
          postReviewLinkToTicket,
          reactToCiFailures,
          ticketSource: {
            integrationId: ticketSource.integrationId,
            ticketProjectKey: duplicate ? ticketSource.ticketProjectKey.trim() : ticketSource.ticketProjectKey,
          },
          pushTargets: pushTargets.map((t) => ({
            integrationId: t.integrationId,
            repoKey: t.repoKey,
            cloneUrl: t.cloneUrl,
            targetBranch: t.targetBranch,
            role: t.role ?? legacyRoleForPushTarget(t),
            commitOrder: t.commitOrder ?? ++nextCommitOrder,
            localPath: t.localPath,
            ...(t.sshKeyPath !== undefined ? { sshKeyPath: t.sshKeyPath } : {}),
            reviewerEmails: supportsReviewerEmails(t.integrationId)
              ? t.reviewerEmails.split(",").map((e) => e.trim()).filter(Boolean)
              : [],
          })),
        };
        const vendorComponentsPayload = vendorComponents;
        if (isEditMode && project) {
          const saved = await putProjectConfiguration(`/api/admin/projects/${project.id}`, payload, abort.signal);
          if (!saved) { setSaveCheckSources([]); return; }
          if (vendorComponentsDirtyRef.current) {
            await api.put(`/api/admin/projects/${project.id}/vendor-components`, { components: vendorComponentsPayload }, { signal: abort.signal });
          }
        } else {
          // Created in one request so a failure rolls the project back instead of leaving it half-configured.
          const response = await api.post<{ project: ApiProjectDetail }>("/api/admin/projects", {
            ...payload, vendorComponents: vendorComponentsPayload, ...(duplicate ? { enabled: false } : {}),
          }, { signal: abort.signal });
          created = response.project;
        }
      } else {
        if (!reviewIntegrationId) { setError("Review integration is required"); setSaveCheckSources([]); return; }
        if (reviewRepoKeys.length === 0) { setError("At least one repository key is required"); setSaveCheckSources([]); return; }
        setSaveCheckSources(saveCheckSourcesFromSkillSources(skillSources, "checking"));
        const payload = {
          type: "review",
          name,
          agentId,
          postCloneScript: postCloneScript || undefined,
          skillSources,
          reviewConfig: {
            integrationId: reviewIntegrationId,
            repoKeys: reviewRepoKeys,
            assignmentMode: reviewAssignmentMode,
            branches: reviewBranches,
          },
        };
        if (isEditMode && project) {
          const saved = await putProjectConfiguration(`/api/admin/projects/${project.id}`, payload, abort.signal);
          if (!saved) { setSaveCheckSources([]); return; }
        } else {
          const response = await api.post<{ project: ApiProjectDetail }>("/api/admin/projects", {
            ...payload, ...(duplicate ? { enabled: false } : {}),
          }, { signal: abort.signal });
          created = response.project;
        }
      }
      if (!abort.signal.aborted) onSaved(created);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      const message = e instanceof Error ? e.message : "Save failed";
      setError(message);
      setSaveCheckSources((sources) => checkedSourcesAfterError(sources, message));
    } finally {
      if (saveAbortRef.current === abort) {
        saveAbortRef.current = null;
        setSaving(false);
      }
    }
  };

  const agentFields = <>
        <Field label="Agent" required hint={`Select an enabled ${projectType} agent`}>
          <FieldSelect data-tour="project-form-agent" data-project-setting="agent" data-config-ignore-dirty value={agentId} onChange={(e) => {
            const nextAgentId = e.target.value;
            if (nextAgentId === agentId || (nextAgentId !== "" && !currentAgents.some((a) => a.id === nextAgentId))) return;
            if (!clearSkillSourcesForAgentChange()) return;
            setAgentId(nextAgentId);
            onDraftChange?.();
          }}>
            <option value="">— select —</option>
            {unavailableBinding && (
              <option value={agentId} disabled>
                {selectedAgent?.name ?? agentId} (current, {selectedAgent?.enabled === false ? "disabled" : "unavailable"})
              </option>
            )}
            {currentAgents.map((a) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </FieldSelect>
        </Field>
        {!isEditMode && selectedAgent && (
          <p style={{ margin: 0 }}>
            {selectedAgent.name} · {projectType === "coding" ? "Implements tickets" : "Reviews code changes"}
            {selectedAgent.integrationId ? ` · ${integrationName(selectedAgent.integrationId)}` : ""}
            {` · Model: ${selectedAgent.model ?? "auto"}`}
          </p>
        )}
        {(currentAgents.length === 0 || unavailableBinding) && (
          <div>
            {currentAgents.length === 0 && <p>No enabled {projectType} agents are available.</p>}
            {unavailableBinding && <p>The current agent cannot be selected again. Enable it or select another enabled {projectType} agent before saving.</p>}
            {onOpenAgents && <button type="button" className="btn ghost" onClick={onOpenAgents}>Open Agents Library</button>}
            {!isEditMode && onCreateAgent && !hasExecutionConnection && connectionAction("agent_execution", "Add agent execution connection", () => undefined)}
            {!isEditMode && projectType && onCreateAgent && (
              <button type="button" className="btn ghost" onClick={() => onCreateAgent(projectType, (agent) => {
                if (agent.enabled && agent.type === projectType) {
                  setAgentId(agent.id);
                  onDraftChange?.();
                }
              })}>Create {projectType} agent</button>
            )}
          </div>
        )}
  </>;

  return (
    <Modal title={isEditMode ? "Edit Project" : duplicate ? "Duplicate Project" : "New Project"} onClose={saving && !isEditMode ? () => undefined : onClose} width={640}>
      <span hidden ref={focusAnchor} />
      <FormRow>
        <div hidden={previewing}>
        <FormRow>
        {duplicate && (
          <div>
            <p>This draft keeps the project type and suggests a name. If the original agent is available, it selects the same agent without copying its settings.</p>
            <p>Choose the connections and scope again. Credentials, access grants, private overrides, scripts, skill sources, and other advanced settings are not copied.</p>
          </div>
        )}
        {!isEditMode && !duplicate && !projectType && (
          <div role="group" aria-label="Project starter templates">
            <button type="button" className="btn" onClick={() => chooseProjectType("coding")}>{PROJECT_STARTERS.coding.label}</button>{" "}
            <button type="button" className="btn" onClick={() => chooseProjectType("review")}>{PROJECT_STARTERS.review.label}</button>
          </div>
        )}
        <Field label="Type" required hint={isEditMode ? "Project type cannot be changed after creation" : "Choose what this project will do."}>
          <FieldSelect
            data-tour="project-form-type"
            data-config-ignore-dirty
            value={projectType}
            disabled={isEditMode || duplicate !== undefined}
            onChange={(e) => chooseProjectType(e.target.value)}
          >
            {!isEditMode && <option value="" disabled>— choose a purpose —</option>}
            <option value="coding">{isEditMode ? "Coding — ticket-driven code generation" : "Implement tickets"}</option>
            <option value="review">{isEditMode ? "Review — automated code review" : "Review code changes"}</option>
          </FieldSelect>
        </Field>
        {!isEditMode && !duplicate && projectType && <p>{PROJECT_STARTERS[projectType].description}</p>}
        <Field label="Name" required>
          <FieldInput data-tour="project-form-name" value={name} placeholder="My project" onChange={(e) => setName(e.target.value)} />
        </Field>
        {isEditMode && agentFields}
        {projectType && <>
        {!isEditMode && <h2>Connections, repositories and trigger</h2>}
        {missingIntegrations.length > 0 && (
          <div>
            {missingIntegrations.map((message) => <p key={message}>{message}</p>)}
            <p>Add or enable an integration with the required capability in Integrations.</p>
            {onOpenIntegrations && <button type="button" className="btn ghost" onClick={onOpenIntegrations}>Open Integrations</button>}
          </div>
        )}

        {projectType === "coding" && (
          <>
            {!isEditMode && <p style={{ margin: 0 }}>VE polls the ticket source for assigned tickets. The push targets determine where changes are proposed.</p>}
            <div data-tour="project-ticket-source" style={{ paddingTop: 4 }}>
              <div style={{ fontSize: "13px", fontWeight: 600, marginBottom: 12 }}>Ticket Source</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 12, padding: "14px 16px", background: "var(--panel-2)", borderRadius: "var(--radius-sm)", border: "1px solid var(--border-soft)" }}>
                <Field label="Ticketing Integration" required>
                  <FieldSelect data-project-setting="ticket-source" value={ticketSource.integrationId} onChange={(e) => {
                    setTicketSource({ integrationId: e.target.value, ticketProjectKey: "" });
                    setUseFullTicketUrlInCommits(false);
                    setPostReviewLinkToTicket(false);
                  }}>
                    {ticketingIntegrations.length === 0 && <option value="">— no ticketing integrations —</option>}
                    {ticketingIntegrations.length > 0 && <option value="">— select —</option>}
                    {ticketingIntegrations.map((i) => (
                      <option key={i.id} value={i.id}>{i.name}</option>
                    ))}
                  </FieldSelect>
                </Field>
                {ticketingIntegrations.length === 0 && connectionAction("issue_tracking", "Add ticket connection", (integration) => {
                  setTicketSource((current) => ({ ...current, integrationId: integration.id }));
                })}
                {(hasTicketSource || ticketSource.ticketProjectKey !== "") && (
                  <TicketProjectKeyField
                    required
                    allowManual={!isEditMode}
                    integrationId={ticketSource.integrationId}
                    integrations={integrations}
                    value={ticketSource.ticketProjectKey}
                    onChange={(v) => setTicketSource((prev) => ({ ...prev, ticketProjectKey: v }))}
                  />
                )}
              </div>
            </div>

            <div data-tour="project-push-targets">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
                <div style={{ fontSize: "13px", fontWeight: 600 }}>Push Targets ({pushTargets.length})</div>
                <button data-config-dirty className="btn ghost" style={{ fontSize: "12px", padding: "4px 10px" }} onClick={addPushTarget}>
                  <Icon name="plus" size={12} /> Add repository
                </button>
              </div>
              {pushTargets.map((t, idx) => (
                <div
                  key={idx}
                  role="group"
                  aria-label={`Repository #${idx + 1}`}
                  style={{ display: "flex", flexDirection: "column", gap: 10, padding: "14px 16px", background: "var(--panel-2)", borderRadius: "var(--radius-sm)", border: "1px solid var(--border-soft)", marginBottom: 10 }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <div style={{ fontSize: "12.5px", fontWeight: 600, color: "var(--text-dim)" }}>Repository #{idx + 1}</div>
                    {pushTargets.length > 1 && (
                      <button data-config-dirty className="iconbtn" aria-label={`Remove repository ${idx + 1}`} onClick={() => removePushTarget(idx)}><Icon name="x" size={12} /></button>
                    )}
                  </div>
                  <Field label="VCS Integration" required>
                    <FieldSelect data-project-setting="push-targets" value={t.integrationId} onChange={(e) => updatePushTargetIntegration(idx, e.target.value)}>
                      {vcsIntegrations.length === 0 && <option value="">— no VCS integrations —</option>}
                      {vcsIntegrations.length > 0 && <option value="">— select —</option>}
                      {vcsIntegrations.map((i) => (
                        <option key={i.id} value={i.id}>{i.name}</option>
                      ))}
                    </FieldSelect>
                  </Field>
                  {vcsIntegrations.length === 0 && connectionAction("source_control", "Add repository connection", (integration) => {
                    updatePushTargetIntegration(idx, integration.id);
                  })}
                  {(t.integrationId || t.repoKey) && <RepositoryKeyField
                    key={t.integrationId}
                    label="Repository Key"
                    required
                    allowManual={!isEditMode}
                    dataTour="project-repository-key"
                    integrationId={t.integrationId}
                    integrations={integrations}
                    value={t.repoKey}
                    placeholder="repo-name"
                    onChange={(nextValue) => updatePushTargetRepoKey(idx, nextValue)}
                    onRepositorySelected={(repo) => {
                      setPushTargets((prev) => prev.map((t2, i) => i !== idx ? t2 : {
                          ...t2,
                          cloneUrl: t2.cloneUrl || (repo.cloneUrlHttp ?? repo.cloneUrlSsh ?? ""),
                          ...(t2.localPathMode === "derived"
                            ? { localPath: manualLocalPath(repo.key, `repo-${idx + 1}`, prev, idx) }
                            : {}),
                          targetBranch: (!t2.targetBranch || t2.targetBranch === "main")
                            ? (repo.defaultBranch ?? "main")
                            : t2.targetBranch,
                        }));
                    }}
                  />}
                  <Field label="Clone URL" required hint={repositoryResolutionMessages[t.cloneUrl.trim()]}>
                    <FieldInput
                      value={t.cloneUrl}
                      placeholder="https://github.com/org/repo.git"
                      onChange={(e) => updatePushTarget(idx, "cloneUrl", e.target.value)}
                      onBlur={() => { void resolvePushTarget(idx); }}
                    />
                  </Field>
                  {t.localPath === "." && t.integrationId && t.repoKey && t.cloneUrl.trim() && (() => {
                    const workspaceUrl = t.cloneUrl.trim();
                    const preview = workspaceScans[workspaceUrl];
                    const workspaceScanError = workspaceScanErrors[workspaceUrl];
                    const memberQuery = workspaceScanQueries[workspaceUrl] ?? "";
                    const normalizedMemberQuery = memberQuery.trim().toLowerCase();
                    const visibleMembers = preview?.members.filter((member) =>
                      !normalizedMemberQuery || workspaceMemberSearchText(member).includes(normalizedMemberQuery)
                    ) ?? [];
                    return (
                      <div data-tour="project-workspace-scan" style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 10, borderTop: "1px solid var(--border-soft)" }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                          <div style={{ fontSize: "12px", fontWeight: 600, color: "var(--text-dim)" }}>Workspace manifests</div>
                          <button
                            data-config-dirty
                            type="button"
                            className="btn ghost"
                            disabled={scanningWorkspaceUrl === t.cloneUrl.trim()}
                            onClick={() => { void scanWorkspace(idx); }}
                            style={{ fontSize: "12px", padding: "5px 10px" }}
                          >
                            <Icon
                              name={scanningWorkspaceUrl === t.cloneUrl.trim() ? "refresh" : preview ? "refresh" : "search"}
                              size={13}
                              {...(scanningWorkspaceUrl === t.cloneUrl.trim() ? { className: "spin" } : {})}
                            />
                            {scanningWorkspaceUrl === t.cloneUrl.trim() ? "Scanning…" : preview ? "Scan again" : "Scan workspace"}
                          </button>
                        </div>
                        {workspaceScanError && <div style={{ color: "var(--danger)", fontSize: "12px" }}>{workspaceScanError}</div>}
                        {preview && (
                          <>
                            <div className="mono" style={{ fontSize: "10.5px", color: "var(--text-faint)" }}>
                              {preview.manifestFiles.length} manifest{preview.manifestFiles.length === 1 ? "" : "s"} · {preview.members.length} member{preview.members.length === 1 ? "" : "s"} detected
                            </div>
                            {preview.members.length > 0 && (
                              <>
                                <div style={{ position: "relative" }}>
                                  <Icon name="search" size={13} style={{ position: "absolute", left: 9, top: "50%", transform: "translateY(-50%)", color: "var(--text-faint)", pointerEvents: "none" }} />
                                  <FieldInput
                                    type="search"
                                    aria-label="Search detected members"
                                    placeholder="Search members…"
                                    value={memberQuery}
                                    onChange={(event) => setWorkspaceScanQueries((previous) => ({ ...previous, [workspaceUrl]: event.target.value }))}
                                    style={{ padding: "6px 9px 6px 28px", fontSize: "12px" }}
                                  />
                                </div>
                                {visibleMembers.length > 0 ? (
                                  <div
                                    data-testid="workspace-members-scroll"
                                    style={{
                                      display: "flex",
                                      flexDirection: "column",
                                      gap: WORKSPACE_MEMBER_GAP,
                                      maxHeight: WORKSPACE_MEMBER_LIST_MAX_HEIGHT,
                                      overflowY: "auto",
                                      paddingRight: 3,
                                    }}
                                  >
                                {visibleMembers.map((member) => {
                                  const resolution = member.resolution;
                                  const state = member.cloneUrl === null
                                    ? "in-repo layer"
                                    : resolution?.status === "matched"
                                      ? resolution.match.enabled ? `matched · ${resolution.match.integrationName}` : `disabled · ${resolution.match.integrationName}`
                                      : resolution?.status ?? "unmatched";
                                      const memberKey = `${member.sourcePath}:${member.localPath}`;
                                      const isAdded = pushTargets.some((target) => target.localPath === member.localPath);
                                      const isMatched = resolution?.status === "matched" && resolution.match.enabled;
                                      const isTracked = vendorComponents.some((component) => vendorComponentKey(component) === vendorComponentKey(member));
                                  return (
                                    <div key={`${member.sourcePath}:${member.localPath}`} style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: 10, alignItems: "center", minHeight: WORKSPACE_MEMBER_ROW_HEIGHT, boxSizing: "border-box", padding: "7px 9px", background: "var(--panel)", border: "1px solid var(--border-soft)", borderRadius: "var(--radius-sm)" }}>
                                      <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 3 }}>
                                        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                                          <span className="mono" style={{ fontSize: "11.5px", color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{member.localPath}</span>
                                          <Tag tone={VENDOR_ORIGIN_TONES[member.origin]}>{VENDOR_ORIGIN_LABELS[member.origin]}</Tag>
                                        </div>
                                        <div className="mono" style={{ fontSize: "10px", color: "var(--text-faint)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                          {member.sourcePath} · {member.relation}
                                        </div>
                                      </div>
                                      {member.origin === "internal" ? (
                                        <Tag tone="muted">{state}</Tag>
                                      ) : isTracked ? (
                                        <Tag tone="warn">patched locally</Tag>
                                      ) : (
                                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                          {!isAdded && (member.origin === "patch_required" || member.origin === "ambiguous") && (
                                            <button
                                              type="button"
                                              className="iconbtn"
                                              title="No repository of ours owns this — the agent patches it in place"
                                              aria-label={`Patch ${vendorComponentName(member)} locally`}
                                              onClick={() => trackVendorComponent(member)}
                                            >
                                              <Icon name="edit" size={12} />
                                            </button>
                                          )}
                                          <button
                                            type="button"
                                            className="btn sm"
                                            aria-label={isAdded ? `${member.localPath} added` : `Add ${member.localPath} as push target`}
                                            disabled={isAdded || addingWorkspaceMember === memberKey}
                                            onClick={() => { void addWorkspaceMember(member); }}
                                          >
                                            <Icon name={isAdded ? "check" : "plus"} size={12} />
                                            {isAdded ? "Added" : isMatched ? state : "Add"}
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                                  </div>
                                ) : (
                                  <div style={{ padding: "10px 7px", fontSize: "11.5px", color: "var(--text-faint)" }}>No detected members match this search.</div>
                                )}
                              </>
                            )}
                            {preview.diagnostics.map((diagnostic, diagnosticIdx) => (
                              <div key={`${diagnostic.sourcePath}:${diagnosticIdx}`} style={{ fontSize: "11.5px", color: diagnostic.severity === "error" ? "var(--danger)" : "var(--text-ghost)" }}>
                                {diagnostic.sourcePath}: {diagnostic.message}
                              </div>
                            ))}
                          </>
                        )}
                      </div>
                    );
                  })()}
                  {t.repoKey && (
                    <TargetBranchField
                      key={`${t.integrationId}:${t.repoKey}`}
                      allowManual={!isEditMode}
                      integrationId={t.integrationId}
                      repoKey={t.repoKey}
                      value={t.targetBranch}
                      onChange={(v) => updatePushTarget(idx, "targetBranch", v)}
                    />
                  )}
                  {supportsReviewerEmails(t.integrationId) && (
                    <Advanced edit={isEditMode} label="Repository reviewer options">
                    <Field label="Reviewer Emails" hint="Up to 20 comma-separated emails. Gerrit adds them directly; GitLab matches visible profile emails.">
                      <FieldInput value={t.reviewerEmails} placeholder="alice@example.com, bob@example.com" onChange={(e) => updatePushTarget(idx, "reviewerEmails", e.target.value)} />
                    </Field>
                    </Advanced>
                  )}
                </div>
              ))}
            </div>

            {vendorComponents.length > 0 && (
              <Field
                label="Vendor Components"
                hint="Components the scan found that no repository of ours owns. The agent is told not to edit them and to patch them in place instead — through a .bbappend or the contrib rules."
              >
                <div data-testid="vendor-components" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {vendorComponents.map((component) => (
                    <div key={vendorComponentKey(component)} className="card" style={{ padding: "8px 11px", display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                      <span className="mono" style={{ flex: 1, minWidth: 0, fontSize: "11.5px", color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {vendorComponentName(component)}
                        {component.localPath && component.localPath !== component.sourcePath && (
                          <span style={{ color: "var(--text-dim)" }}> · {component.sourcePath}</span>
                        )}
                      </span>
                      <Tag tone={VENDOR_ORIGIN_TONES[component.origin]}>{VENDOR_ORIGIN_LABELS[component.origin]}</Tag>
                      <button
                        type="button"
                        className="iconbtn danger"
                        aria-label={`Remove vendor component ${vendorComponentName(component)}`}
                        onClick={() => removeVendorComponent(vendorComponentKey(component))}
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              </Field>
            )}

            <Advanced edit={isEditMode} label="Advanced ticket workflow">
            <div data-tour="project-options" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              {showGerritTopic && <Field label="Custom Gerrit Topic" hint="Overrides the ticket-derived topic (e.g. VE-<taskId>-<ticket-title>) for all changes pushed from this project. Leave blank to keep the default per-ticket topic.">
                <FieldInput
                  value={gerritTopicOverride}
                  placeholder="my-custom-topic"
                  onChange={(e) => setGerritTopicOverride(e.target.value)}
                />
              </Field>}

              {(hasTicketSource || useFullTicketUrlInCommits) && <Field
                label="Ticket URL in Commits"
                hint="When enabled, agent commit messages include the full ticket URL instead of the short #id form."
              >
                <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: "13px", userSelect: "none" }}>
                  <input
                    type="checkbox"
                    checked={useFullTicketUrlInCommits}
                    onChange={(e) => setUseFullTicketUrlInCommits(e.target.checked)}
                    style={{ accentColor: "var(--accent)", cursor: "pointer", flexShrink: 0 }}
                  />
                  <span>Include full ticket URL in commit message footers</span>
                </label>
              </Field>}

              {(hasTicketSource || postReviewLinkToTicket) && <Field
                label="Post Review Link to Ticket"
                hint="When enabled, VE adds a note on the source ticket with the Gerrit/review URL(s) once the first cycle opens a review. Off by default — most teams already surface this via standard VCS/ticket integrations."
              >
                <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: "13px", userSelect: "none" }}>
                  <input
                    type="checkbox"
                    checked={postReviewLinkToTicket}
                    onChange={(e) => setPostReviewLinkToTicket(e.target.checked)}
                    style={{ accentColor: "var(--accent)", cursor: "pointer", flexShrink: 0 }}
                  />
                  <span>Post a ticket comment with the review link(s)</span>
                </label>
              </Field>}

              <Field
                label="React to CI Failures"
                hint="When enabled, CI build-failure notifications (e.g. Jenkins 'Build Failed') count as actionable review feedback and trigger a retry cycle. Off by default — some teams don't want VE auto-retrying on broken CI."
              >
                <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: "13px", userSelect: "none" }}>
                  <input
                    type="checkbox"
                    data-project-setting="ci-failures"
                    checked={reactToCiFailures}
                    onChange={(e) => setReactToCiFailures(e.target.checked)}
                    style={{ accentColor: "var(--accent)", cursor: "pointer", flexShrink: 0 }}
                  />
                  <span>Retry a cycle when CI reports a build failure</span>
                </label>
              </Field>
            </div>
            </Advanced>
          </>
        )}

        {projectType === "review" && (
          <div data-tour="project-review-config" style={{ display: "flex", flexDirection: "column", gap: 12, padding: "14px 16px", background: "var(--panel-2)", borderRadius: "var(--radius-sm)", border: "1px solid var(--border-soft)" }}>
            <div style={{ fontSize: "13px", fontWeight: 600, marginBottom: 2 }}>Review Configuration</div>
            <Field label="Review Integration" required>
              <FieldSelect
                data-project-setting="review-source"
                value={reviewIntegrationId}
                onChange={(e) => {
                  setReviewIntegrationId(e.target.value);
                  setReviewRepoKeys([]);
                  setReviewAssignmentMode("manual");
                }}
              >
                {reviewIntegrations.length === 0 && <option value="">— no review integrations —</option>}
                {reviewIntegrations.length > 0 && <option value="">— select —</option>}
                {reviewIntegrations.map((i) => (
                  <option key={i.id} value={i.id}>{i.name}</option>
                ))}
              </FieldSelect>
            </Field>
            {reviewIntegrations.length === 0 && connectionAction("code_review", "Add review connection", (integration) => {
              setReviewIntegrationId(integration.id);
            })}
            {(reviewIntegrationId || reviewRepoKeys.length > 0) && (
              <>
                <Field label="Reviewer assignment" hint="Manual waits for VE to be added as a reviewer. Automatic adds VE on each new revision.">
                  <FieldSelect
                    value={reviewAssignmentMode}
                    onChange={(event) => setReviewAssignmentMode(event.target.value as ReviewAssignmentMode)}
                  >
                    <option value="manual">Manual assignment</option>
                    {reviewAssignmentModes.includes("automatic") && (
                      <option value="automatic">Automatic assignment</option>
                    )}
                  </FieldSelect>
                </Field>
                <RepositoryKeysField
                  key={reviewIntegrationId}
                  label="Repository Keys"
                  required
                  allowManual={!isEditMode}
                  integrationId={reviewIntegrationId}
                  integrations={integrations}
                  value={reviewRepoKeys}
                  onChange={setReviewRepoKeys}
                  hint={isEditMode ? "Select repository keys after discovery" : "Choose discovered repositories or enter their exact keys."}
                />
                <Field label="Branches to review" hint="Leave empty to review every branch. Otherwise list exact branch names, comma-separated (e.g. main, python).">
                  <FieldInput
                    value={reviewBranchesText}
                    placeholder="All branches"
                    onChange={(event) => setReviewBranchesText(event.target.value)}
                  />
                </Field>
              </>
            )}
          </div>
        )}

        {!isEditMode && <h2>Agent</h2>}
        {!isEditMode && agentFields}
        <Advanced edit={isEditMode} label="Advanced project settings">
        {showSkillSources && (
          <ProjectSkillSourcesField
            rows={skillSourceRows}
            setRows={setSkillSourceRows}
            projectId={project?.id}
          />
        )}

        <Field label="Post-Clone Script" hint="Optional shell script to run after repo clone (before agent runs)">
          <FieldTextarea
            data-tour="project-post-clone"
            data-project-setting="post-clone"
            value={postCloneScript}
            placeholder="#!/bin/sh&#10;npm install"
            onChange={(e) => setPostCloneScript(e.target.value)}
            style={{ minHeight: "80px", fontFamily: "var(--font-mono)" }}
          />
        </Field>
        </Advanced>
        </>}
        </FormRow>
        </div>

        {previewing && (
          <section aria-labelledby={previewHeadingId}>
            <h2 id={previewHeadingId} ref={previewHeading} tabIndex={-1}>Behavior preview</h2>
            <p>{name.trim()} uses {selectedAgent?.name ?? agentId} to {projectType === "coding" ? "implement tickets" : "review code changes"}.</p>
            {projectType === "coding" ? <>
              <p>{duplicate && "When enabled, "}VE polls {integrationName(ticketSource.integrationId)} for assigned tickets in {ticketSource.ticketProjectKey} and proposes changes in:</p>
              <ul>{pushTargets.map((target) => (
                <li key={target.localPath}>{target.repoKey} on {target.targetBranch} via {integrationName(target.integrationId)}</li>
              ))}</ul>
              {reactToCiFailures && <p>CI build-failure notifications trigger retries.</p>}
              {postReviewLinkToTicket && <p>VE posts review links back to the ticket.</p>}
              {useFullTicketUrlInCommits && <p>Commit footers include the full ticket URL.</p>}
              {showGerritTopic && gerritTopicOverride.trim() && <p>VE uses the Gerrit topic {gerritTopicOverride.trim()}.</p>}
            </> : <>
              <p>{duplicate && "When enabled, "}VE watches {reviewRepoKeys.join(", ")} via {integrationName(reviewIntegrationId)} on {reviewBranches.length ? `these branches: ${reviewBranches.join(", ")}` : "all branches"}.</p>
              <p>{reviewAssignmentMode === "automatic"
                ? "VE is added as a reviewer on each new revision."
                : "VE starts reviewing when it is added as a reviewer."}</p>
            </>}
            {postCloneScript && <p>VE runs your post-clone script before the agent starts.</p>}
            {skillSourceRows.length > 0 && <p>VE checks and stages the configured additional skills.</p>}
            <p>{duplicate ? "The project starts disabled. Enable it separately when you are ready to run it." : "The project starts enabled."} Connections and agents saved during setup are separate resources.</p>
          </section>
        )}

        {saveCheckSources.length > 0 && (
          <div style={{ padding: "10px 14px", background: "var(--panel-2)", border: "1px solid var(--border-soft)", borderRadius: "var(--radius-sm)", fontSize: "12.5px", color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 10 }}>
              <div style={{ fontWeight: 600, color: "var(--text)" }}>External skill source check</div>
              <div className="mono" style={{ fontSize: "10.5px", color: "var(--text-faint)" }}>
                {saving ? "running" : "last attempt"}
              </div>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "90px minmax(0, 1fr) 120px 80px", gap: "6px 10px", alignItems: "start" }}>
              <div className="mono" style={{ fontSize: "10.5px", color: "var(--text-faint)", textTransform: "uppercase" }}>Status</div>
              <div className="mono" style={{ fontSize: "10.5px", color: "var(--text-faint)", textTransform: "uppercase" }}>Source</div>
              <div className="mono" style={{ fontSize: "10.5px", color: "var(--text-faint)", textTransform: "uppercase" }}>SSH user</div>
              <div className="mono" style={{ fontSize: "10.5px", color: "var(--text-faint)", textTransform: "uppercase" }}>Port</div>
              {saveCheckSources.map((source, index) => (
                <div key={`${index}:${source.source}`} style={{ display: "contents" }}>
                  <div className="mono" style={{ fontSize: "11.5px", color: source.status === "failed" ? "var(--danger)" : source.status === "checked" ? "var(--accent)" : "var(--text-faint)" }}>
                    {saveCheckStatusLabel(source.status)}
                  </div>
                  <div className="mono" style={{ fontSize: "11.5px", color: "var(--text-faint)", overflowWrap: "anywhere", minWidth: 0 }}>
                    #{index + 1} {source.source}
                  </div>
                  <div className="mono" style={{ fontSize: "11.5px", color: "var(--text-faint)", overflowWrap: "anywhere" }}>
                    {source.sshUser ?? "—"}
                  </div>
                  <div className="mono" style={{ fontSize: "11.5px", color: "var(--text-faint)" }}>
                    {source.sshPort ?? "—"}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <FormError msg={error} />

        <FormActions>
          <button className="btn ghost" onClick={onClose} disabled={saving && !isEditMode}>Cancel</button>
          {previewing && <button className="btn ghost" disabled={saving} onClick={() => {
            setPreviewing(false);
            setError(null);
          }}>Back to setup</button>}
          {isEditMode || previewing
            ? <button className="btn primary" data-tour="project-form-actions" onClick={handleSave} disabled={saving}>
                {saving ? "Saving…" : isEditMode ? "Save changes" : duplicate ? "Create disabled project" : "Create project"}
              </button>
            : <button className="btn primary" data-tour="project-form-actions" onClick={showPreview} disabled={!projectType}>Preview behavior</button>}
        </FormActions>
      </FormRow>
    </Modal>
  );
}
