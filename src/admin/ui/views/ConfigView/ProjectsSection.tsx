import { Toggle } from "../../components/Toggle.tsx";
import { Tag } from "../../components/Tag.tsx";
import { Icon } from "../../components/Icon.tsx";
import { RowCard } from "../../components/RowCard.tsx";
import { ListToolbar, NoListMatches } from "../../components/ListToolbar.tsx";
import { api } from "../../api.ts";
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { makeHasPermission, useCurrentUser } from "../../authContext.tsx";
import { ProjectFormModal } from "./ProjectFormModal.tsx";
import { AgentFormModal } from "./AgentFormModal.tsx";
import { IntegrationFormModal } from "./IntegrationFormModal.tsx";
import { ConfigPageSurface } from "./ConfigPageSurface.tsx";
import { ProjectDrawer } from "./ConfigDrawers.tsx";
import { ProjectStatisticsView } from "./ProjectStatisticsView.tsx";
import { projectListConfig } from "./configListConfigs.ts";
import { buildDuplicateProjectDraft, type DuplicateProjectDraft } from "./projectSetupDraft.ts";
import { EMPTY_LIST_FILTER, applyListFilter } from "./listFilters.ts";
import { FieldSelect, Modal } from "../../components/Modal.tsx";
import type { ApiAgent, ApiIntegration, ApiMe, ApiProject, ApiProjectDetail } from "../../types.ts";
import type { ConfigSectionProps } from "./index.tsx";

export function canViewProjectStatistics(
  project: ApiProject,
  user: ApiMe | null,
  isAdmin: boolean,
  hasStatisticsPermission: boolean,
): boolean {
  return hasStatisticsPermission && (isAdmin || project.ownerUserId === user?.id);
}

export function ProjectsSection({
  projects, agents, integrations, plugins, prompts, onRefresh, route, navigate, markClean, setDirty, listFilter, onListFilterChange,
}: ConfigSectionProps): JSX.Element {
  const [accessProject, setAccessProject] = useState<ApiProject | null>(null);
  const { can, isAdmin, user } = useCurrentUser();
  const hasPermission = makeHasPermission(user);
  const hasStatisticsPermission = hasPermission("project.statistics.read");
  const [busy, setBusy] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [editingProject, setEditingProject] = useState<ApiProjectDetail | null>(null);
  const listConfig = useMemo(() => projectListConfig(projects, agents), [projects, agents]);
  const visibleProjects = useMemo(() => applyListFilter(projects, listFilter, listConfig), [projects, listFilter, listConfig]);
  const detailId = route.section === "projects" && route.mode === "detail" ? route.id : null;
  const copyId = route.section === "projects" && route.mode === "copy" ? route.id : null;
  const editingId = route.section === "projects" && route.mode === "edit" ? route.id : null;
  const statisticsId = route.section === "projects" && route.mode === "statistics" ? route.id : null;
  const listedDetail = detailId ? projects.find((project) => project.id === detailId) : undefined;
  const statisticsItem = statisticsId ? projects.find((project) => project.id === statisticsId) : undefined;

  useEffect(() => {
    if (!editingId) {
      setEditingProject(null);
      return;
    }
    let cancelled = false;
    setBusy(editingId);
    void api.get<{ project: ApiProjectDetail }>(`/api/admin/projects/${editingId}`)
      .then(({ project }) => { if (!cancelled) setEditingProject(project); })
      .catch((error: unknown) => {
        if (cancelled) return;
        alert(error instanceof Error ? error.message : "Failed to load project details");
        navigate({ section: "projects", mode: "list" });
      })
      .finally(() => { if (!cancelled) setBusy(null); });
    return () => { cancelled = true; };
  }, [editingId, navigate]);

  const [projectDetail, setProjectDetail] = useState<ApiProjectDetail | null>(null);
  const [failedDetailId, setFailedDetailId] = useState<string | null>(null);
  const detailItem = listedDetail ?? (projectDetail?.id === detailId ? projectDetail : undefined);
  const detailUpdatedAt = listedDetail?.updatedAt;
  const lookupId = detailId ?? copyId;
  useEffect(() => {
    setProjectDetail(null);
    setFailedDetailId(null);
    if (!lookupId) return;
    let cancelled = false;
    void api.get<{ project: ApiProjectDetail }>(`/api/admin/projects/${encodeURIComponent(lookupId)}`)
      .then(({ project }) => { if (!cancelled) setProjectDetail(project); })
      .catch(() => { if (!cancelled) setFailedDetailId(lookupId); });
    return () => { cancelled = true; };
  }, [lookupId, detailUpdatedAt]);

  async function toggleEnabled(id: string, enabled: boolean) {
    setBusy(id);
    setToggleError(null);
    try {
      await api.patch(`/api/admin/projects/${id}/${enabled ? "disable" : "enable"}`);
      onRefresh();
    } catch (error: unknown) {
      setToggleError(error instanceof Error ? error.message : "Failed to update project");
    } finally {
      setBusy(null);
    }
  }

  async function deleteProject(p: ApiProject): Promise<boolean> {
    if (!window.confirm(`Delete project "${p.name}"? All tasks for this project will be orphaned.`)) return false;
    setBusy(p.id);
    try {
      await api.delete(`/api/admin/projects/${p.id}`);
      onRefresh();
      return true;
    } catch (e) {
      alert(e instanceof Error ? e.message : "Delete failed");
      return false;
    } finally {
      setBusy(null);
    }
  }

  function agentName(id: string | null | undefined): string {
    if (!id) return "—";
    return agents.find((a) => a.id === id)?.name ?? id.slice(0, 12);
  }

  function handleSaved(created?: ApiProjectDetail) {
    markClean();
    onRefresh();
    const detail = editingId ?? (created && can("project.read", created.id, created.ownerUserId ?? null) ? created.id : null);
    navigate(detail
      ? { section: "projects", mode: "detail", id: detail }
      : { section: "projects", mode: "list" });
  }

  if (route.mode === "statistics") {
    if (!statisticsItem || !canViewProjectStatistics(statisticsItem, user, isAdmin, hasStatisticsPermission)) {
      return <ProjectMissing onBack={() => navigate({ section: "projects", mode: "list" })} />;
    }
    return (
      <ProjectStatisticsView
        project={statisticsItem}
        onBack={() => navigate({ section: "projects", mode: "detail", id: statisticsItem.id })}
      />
    );
  }

  if (route.mode === "detail") {
    if (!detailItem) return failedDetailId === detailId
      ? <ProjectMissing onBack={() => navigate({ section: "projects", mode: "list" })} />
      : <div role="status" className="placeholder config-page-loading">Loading project…</div>;
    if (accessProject) {
      return <ProjectAccessEditor project={accessProject} onClose={() => setAccessProject(null)} />;
    }
    return (
      <>
        {toggleError && <div role="alert" style={{ color: "var(--danger)" }}>{toggleError}</div>}
        <ProjectDrawer
          onConfigurationChanged={onRefresh}
          item={detailItem}
          detail={projectDetail?.id === detailItem.id ? projectDetail : null}
          onClose={() => navigate({ section: "projects", mode: "list" })}
          {...(can("project.create") && can("project.read", detailItem.id, detailItem.ownerUserId ?? null)
            ? { onDuplicate: () => navigate({ section: "projects", mode: "copy", id: detailItem.id }) }
            : {})}
          {...(can("project.owner", detailItem.id, detailItem.ownerUserId ?? null)
            ? { onAccess: () => setAccessProject(detailItem) }
            : {})}
          {...(canViewProjectStatistics(detailItem, user, isAdmin, hasStatisticsPermission)
            ? { onStatistics: () => navigate({ section: "projects", mode: "statistics", id: detailItem.id }) }
            : {})}
          {...(can("project.write", detailItem.id, detailItem.ownerUserId ?? null)
            ? { onEdit: () => navigate({ section: "projects", mode: "edit", id: detailItem.id }), onNavigate: navigate }
            : {})}
          {...(can("project.operate", detailItem.id, detailItem.ownerUserId ?? null) ? { onToggle: () => { void toggleEnabled(detailItem.id, detailItem.enabled); } } : {})}
          {...(can("project.delete", detailItem.id, detailItem.ownerUserId ?? null) ? { onDelete: () => { void deleteProject(detailItem).then((deleted) => { if (deleted) navigate({ section: "projects", mode: "list" }); }); } } : {})}
        />
      </>
    );
  }

  if (copyId !== null) {
    const source = projectDetail?.id === copyId ? projectDetail : null;
    if (failedDetailId === copyId || (source && !can("project.read", source.id, source.ownerUserId ?? null))) {
      return <ProjectMissing onBack={() => navigate({ section: "projects", mode: "list" })} />;
    }
    if (!source) return <div role="status" className="placeholder config-page-loading">Loading project…</div>;
    return <ProjectSetup
      key={copyId}
      duplicate={buildDuplicateProjectDraft(source, agents.filter((agent) => can("agent.read", agent.id, agent.ownerUserId ?? null)))}
      agents={agents} integrations={integrations} plugins={plugins} prompts={prompts}
      onClose={() => navigate({ section: "projects", mode: "detail", id: copyId })}
      onSaved={handleSaved} onDraftChange={() => setDirty(true)} onRefresh={onRefresh}
    />;
  }

  if (route.mode === "create") {
    return <ProjectSetup
      agents={agents} integrations={integrations} plugins={plugins} prompts={prompts}
      onClose={() => navigate({ section: "projects", mode: "list" })}
      onSaved={handleSaved} onDraftChange={() => setDirty(true)} onRefresh={onRefresh}
    />;
  }

  if (route.mode === "edit") {
    if (!editingProject) {
      return <div className="placeholder config-page-loading">{busy ? "Loading project…" : "Project unavailable."}</div>;
    }
    if (!can("project.write", editingProject.id, editingProject.ownerUserId ?? null)) {
      return <ProjectMissing onBack={() => navigate({ section: "projects", mode: "list" })} />;
    }
    return (
      <ProjectFormModal
        agents={agents}
        integrations={integrations}
        {...(route.mode === "edit" && editingProject ? { project: editingProject } : {})}
        focusSetting={route.section === "projects" && route.mode === "edit" ? route.focus : undefined}
        {...(hasPermission("agent.read") ? { onOpenAgents: () => navigate({ section: "agents", mode: "list" }) } : {})}
        {...(hasPermission("integration.read") ? { onOpenIntegrations: () => navigate({ section: "integrations", mode: "list" }) } : {})}
        onDraftChange={() => setDirty(true)}
        onClose={() => navigate(editingId
          ? { section: "projects", mode: "detail", id: editingId }
          : { section: "projects", mode: "list" })}
        onSaved={handleSaved}
      />
    );
  }

  return (
    <>
      {toggleError && <div role="alert" style={{ color: "var(--danger)", marginBottom: "12px" }}>{toggleError}</div>}
      <div style={{ marginBottom: "22px" }}>
        <div className="eyebrow" style={{ marginBottom: "8px" }}>Configuration / Projects</div>
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "16px" }}>
          <div>
            <h1 style={{ margin: 0, fontSize: "22px", fontWeight: 600, letterSpacing: "-0.01em" }}>Projects</h1>
            <p style={{ margin: "6px 0 0", color: "var(--text-faint)", fontSize: "13.5px" }}>Coding projects connect an agent to a ticket source and push targets. Review projects connect an agent to repositories for code review.</p>
          </div>
          {can("project.create") && (
            <button className="btn primary" data-tour="projects-new-button" onClick={() => navigate({ section: "projects", mode: "create" })}>
              <Icon name="plus" size={14} /> New project
            </button>
          )}
        </div>
      </div>

      {projects.length > 0 && (
        <ListToolbar
          noun="projects"
          searchPlaceholder="Search by name, agent, or ID"
          config={listConfig}
          state={listFilter}
          onChange={onListFilterChange}
          shown={visibleProjects.length}
          total={projects.length}
        />
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
        {projects.length === 0 && (
          <div className="placeholder" style={{ minHeight: "120px" }}>No projects configured.</div>
        )}
        {projects.length > 0 && visibleProjects.length === 0 && (
          <NoListMatches noun="projects" onClear={() => onListFilterChange(EMPTY_LIST_FILTER)} />
        )}
        {visibleProjects.map((p) => (
          <RowCard key={p.id} ariaLabel={`Open project ${p.name}`} onClick={() => navigate({ section: "projects", mode: "detail", id: p.id })}>
            <span
              style={{
                width: 36, height: 36, borderRadius: "8px",
                display: "grid", placeItems: "center",
                background: "var(--panel-2)", color: "var(--text-faint)",
                border: "1px solid var(--border-soft)", flex: "none",
              }}
            >
              <Icon name="box" size={17} />
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: "9px" }}>
                <span style={{ fontSize: "13.5px", fontWeight: 600 }}>{p.name}</span>
                <Tag tone={p.type === "review" ? "warn" : "active"} mono={false}>{p.type}</Tag>
              </div>
              <div style={{ fontSize: "12px", color: "var(--text-faint)", marginTop: "3px" }}>
                Agent: {agentName(p.agentId)} · created {new Date(p.createdAt).toLocaleDateString()}
              </div>
            </div>
            <div onClick={(e) => e.stopPropagation()}>
              {can("project.operate", p.id, p.ownerUserId ?? null) && (
                <Toggle
                  on={p.enabled}
                  label={`Project ${p.name} enabled`}
                  disabled={busy === p.id}
                  onChange={() => void toggleEnabled(p.id, p.enabled)}
                />
              )}
            </div>
            {can("project.write", p.id, p.ownerUserId ?? null) && (
              <button
                className="iconbtn"
                title="Edit"
                disabled={busy === p.id}
                onClick={(e) => { e.stopPropagation(); navigate({ section: "projects", mode: "edit", id: p.id }); }}
              >
                <Icon name="edit" size={14} />
              </button>
            )}
            {can("project.delete", p.id, p.ownerUserId ?? null) && (
              <button
                className="iconbtn"
                title="Delete"
                disabled={busy === p.id}
                onClick={(e) => { e.stopPropagation(); void deleteProject(p); }}
              >
                <Icon name="trash" size={14} />
              </button>
            )}
          </RowCard>
        ))}
      </div>

    </>
  );
}

type SetupCapability = ApiIntegration["domainCapabilities"][number];
type DependencySetup =
  | { readonly kind: "agent"; readonly purpose: ApiAgent["type"]; readonly select: (agent: ApiAgent) => void }
  | { readonly kind: "connection"; readonly capability: SetupCapability; readonly select: (integration: ApiIntegration) => void };

type ProjectSetupProps = Pick<ConfigSectionProps, "agents" | "integrations" | "plugins" | "prompts" | "onRefresh"> & {
  readonly duplicate?: DuplicateProjectDraft | undefined;
  readonly onClose: () => void;
  readonly onSaved: (project?: ApiProjectDetail) => void;
  readonly onDraftChange: () => void;
};

function ProjectSetup({ agents, integrations, plugins, prompts, duplicate, onClose, onSaved, onDraftChange, onRefresh }: ProjectSetupProps): JSX.Element {
  const { can, user } = useCurrentUser();
  const [dependency, setDependency] = useState<DependencySetup | null>(null);
  const [newAgents, setNewAgents] = useState<readonly ApiAgent[]>([]);
  const [newIntegrations, setNewIntegrations] = useState<readonly ApiIntegration[]>([]);
  const dependencyDirty = useRef(false);
  const availableAgents = useMemo(
    () => [...agents, ...newAgents.filter((item) => !agents.some(({ id }) => id === item.id))],
    [agents, newAgents],
  );
  const availableIntegrations = useMemo(
    () => [...integrations, ...newIntegrations.filter((item) => !integrations.some(({ id }) => id === item.id))],
    [integrations, newIntegrations],
  );
  const canCreateAgent = can("agent.create") && can("agent.read", undefined, user?.id ?? null);
  const connectionOptions = can("integration.create") && can("integration.read", undefined, user?.id ?? null)
    ? plugins.filter((plugin) => plugin.unavailableReason === undefined)
    : [];
  function closeDependency(): void {
    if (dependencyDirty.current && !window.confirm("Discard unsaved dependency changes?")) return;
    dependencyDirty.current = false;
    setDependency(null);
  }
  function finishDependency(): void {
    dependencyDirty.current = false;
    setDependency(null);
    onRefresh();
  }

  return <>
    <div hidden={dependency !== null}>
      <ProjectFormModal
        duplicate={duplicate}
        agents={availableAgents} integrations={availableIntegrations} onClose={onClose}
        onSaved={onSaved} onDraftChange={onDraftChange}
        {...(canCreateAgent ? { onCreateAgent: (purpose, select) => setDependency({ kind: "agent", purpose, select }) } : {})}
        creatableCapabilities={connectionOptions.flatMap((plugin) => plugin.domainCapabilities)}
        onCreateConnection={(capability, select) => setDependency({ kind: "connection", capability, select })}
      />
    </div>
    {dependency && <ConfigPageSurface isPage={false}>
      <div data-config-ignore-dirty onChangeCapture={() => { dependencyDirty.current = true; }}>
        {dependency.kind === "agent"
          ? <AgentFormModal
              projectPurpose={dependency.purpose} integrations={availableIntegrations} plugins={plugins} prompts={prompts}
              onClose={closeDependency}
              onSaved={finishDependency}
              onCreated={(agent) => {
                if (can("agent.read", agent.id, agent.ownerUserId ?? null)) {
                  setNewAgents((current) => [...current, agent]);
                  dependency.select(agent);
                }
              }}
            />
          : <IntegrationFormModal
              plugins={connectionOptions.filter((plugin) => plugin.domainCapabilities.includes(dependency.capability))}
              onClose={closeDependency} onDirtyChange={(dirty) => { dependencyDirty.current = dirty; }}
              onSaved={(integration) => {
                if (integration && can("integration.read", integration.id, integration.ownerUserId ?? null)) {
                  setNewIntegrations((current) => [...current, integration]);
                  dependency.select(integration);
                }
                finishDependency();
              }}
            />}
      </div>
    </ConfigPageSurface>}
  </>;
}

const PROJECT_ACCESS_OPTIONS = [
  ["project.read", "Read project"],
  ["project.write", "Edit project"],
  ["project.operate", "Enable and disable"],
  ["project.delete", "Delete project"],
  ["project.owner", "Manage access"],
  ["task.read", "Read tasks"],
  ["task.operate", "Operate tasks"],
  ["task.delete", "Delete tasks"],
] as const;

const DEFAULT_PROJECT_ACCESS_PERMISSIONS = ["project.read", "task.read"];

interface ProjectAccessResponse {
  grants: Array<{ groupId: string; groupName: string; permissions: string[] }>;
  availableGroups: Array<{ id: string; name: string }>;
}

function ProjectAccessEditor({ project, onClose }: { project: ApiProject; onClose: () => void }) {
  const [data, setData] = useState<ProjectAccessResponse | null>(null);
  const [groupId, setGroupId] = useState("");
  const [permissions, setPermissions] = useState<string[]>(DEFAULT_PROJECT_ACCESS_PERMISSIONS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const id = ++requestId.current;
    setError(null);
    try {
      const response = await api.get<ProjectAccessResponse>(`/api/admin/projects/${project.id}/access`);
      if (id !== requestId.current) return;
      setData(response);
      setGroupId((current) => current || response.availableGroups[0]?.id || "");
    } catch (reason: unknown) {
      if (id === requestId.current) {
        setError(reason instanceof Error ? reason.message : "Failed to load project access");
      }
    }
  }, [project.id]);

  useEffect(() => {
    void load();
    const requests = requestId;
    return () => { ++requests.current; };
  }, [load]);

  useEffect(() => {
    const existing = data?.grants.find((grant) => grant.groupId === groupId);
    setPermissions(existing ? [...existing.permissions] : [...DEFAULT_PROJECT_ACCESS_PERMISSIONS]);
  }, [data, groupId]);

  const save = async (): Promise<void> => {
    if (!groupId || permissions.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      await api.put(`/api/admin/projects/${project.id}/access/groups/${groupId}`, { permissions });
      await load();
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : "Failed to save project access");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await api.delete(`/api/admin/projects/${project.id}/access/groups/${id}`);
      await load();
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : "Failed to remove project access");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Access · ${project.name}`}
      sub="Delegate project and task permissions to a group."
      onClose={onClose}
      footer={<button className="btn" onClick={onClose}>Done</button>}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
        {error && <div role="alert" style={{ color: "var(--danger)" }}>{error} <button className="btn" onClick={() => void load()}>Retry</button></div>}
        {data?.grants.map((grant) => (
          <div key={grant.groupId} style={{ display: "flex", alignItems: "center", gap: "12px" }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600 }}>{grant.groupName}</div>
              <div style={{ color: "var(--text-faint)", fontSize: "12px" }}>{grant.permissions.join(", ")}</div>
            </div>
            <button className="iconbtn" title="Remove access" disabled={busy} onClick={() => void remove(grant.groupId)}>
              <Icon name="trash" size={14} />
            </button>
          </div>
        ))}
        <FieldSelect value={groupId} onChange={(event) => setGroupId(event.target.value)}>
          <option value="">Select a group</option>
          {data?.availableGroups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
        </FieldSelect>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "8px" }}>
          {PROJECT_ACCESS_OPTIONS.map(([permission, label]) => (
            <label key={permission} style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px" }}>
              <input
                type="checkbox"
                checked={permissions.includes(permission)}
                onChange={(event) => setPermissions((current) => event.target.checked
                  ? [...current, permission]
                  : current.filter((item) => item !== permission))}
              />
              {label}
            </label>
          ))}
        </div>
        <button className="btn primary" disabled={busy || !data || !groupId || permissions.length === 0} onClick={() => void save()}>
          Save access
        </button>
      </div>
    </Modal>
  );
}

function ProjectMissing({ onBack }: { onBack: () => void }) {
  return (
    <div className="config-missing">
      <div className="placeholder">This project is unavailable or you do not have access.</div>
      <button className="btn" onClick={onBack}>Back to projects</button>
    </div>
  );
}
