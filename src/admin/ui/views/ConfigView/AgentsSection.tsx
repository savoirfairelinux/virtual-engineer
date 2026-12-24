import { useEffect, useMemo, useState } from "react";
import { RowCard } from "../../components/RowCard.tsx";
import { ListToolbar, NoListMatches } from "../../components/ListToolbar.tsx";
import { Tag } from "../../components/Tag.tsx";
import { Toggle } from "../../components/Toggle.tsx";
import { Icon } from "../../components/Icon.tsx";
import { api } from "../../api.ts";
import { makeHasPermission, useCurrentUser } from "../../authContext.tsx";
import { AgentFormModal } from "./AgentFormModal.tsx";
import { AgentDrawer } from "./ConfigDrawers.tsx";
import { agentListConfig } from "./configListConfigs.ts";
import { EMPTY_LIST_FILTER, applyListFilter } from "./listFilters.ts";
import { promptLabel } from "./promptLabel.ts";
import type { ApiAgent, ApiMcpServerOption } from "../../types.ts";
import type { ConfigSectionProps } from "./index.tsx";

export function AgentsSection({ agents, integrations, plugins, projects, prompts, onRefresh, route, navigate, markClean, listFilter, onListFilterChange }: ConfigSectionProps): React.JSX.Element {
  const { user, can } = useCurrentUser();
  const canCreate = can("agent.create");
  const canConfigureProjects = makeHasPermission(user)("project.read") && (
    can("project.create") || projects.some((p) => can("project.write", p.id, p.ownerUserId ?? null))
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [editingAgent, setEditingAgent] = useState<ApiAgent | null>(null);
  const [saved, setSaved] = useState<{ readonly id: string | undefined } | null>(null);
  const savedAgent = saved?.id ? agents.find((agent) => agent.id === saved.id) : undefined;
  const listConfig = useMemo(() => agentListConfig(agents, integrations, plugins), [agents, integrations, plugins]);
  const visibleAgents = useMemo(() => applyListFilter(agents, listFilter, listConfig), [agents, listFilter, listConfig]);
  const detailId = route.section === "agents" && route.mode === "detail" ? route.id : null;
  const editingId = route.section === "agents" && route.mode === "edit" ? route.id : null;
  const currentEditingAgent = editingAgent?.id === editingId ? editingAgent : null;
  const detailItem = detailId ? agents.find((agent) => agent.id === detailId) : undefined;
  const [mcpServerOptionsState, setMcpServerOptionsState] = useState<{
    key: string;
    options: ApiMcpServerOption[] | undefined;
  } | null>(null);

  useEffect(() => {
    if (!editingId) {
      setEditingAgent(null);
      return;
    }
    let cancelled = false;
    void api.get<{ agent: ApiAgent }>(`/api/admin/agents/${editingId}`)
      .then((response) => { if (!cancelled) setEditingAgent(response.agent); })
      .catch((error: unknown) => {
        if (cancelled) return;
        alert(error instanceof Error ? error.message : "Failed to load agent");
        navigate({ section: "agents", mode: "list" });
      });
    return () => { cancelled = true; };
  }, [editingId, navigate]);

  const formOpen = route.section === "agents" && (route.mode === "create" || route.mode === "edit");
  const mcpServerOptionsKey = formOpen ? `${route.mode}:${editingId ?? ""}` : null;
  const mcpServerOptions = mcpServerOptionsState?.key === mcpServerOptionsKey
    ? mcpServerOptionsState.options
    : undefined;
  useEffect(() => {
    if (mcpServerOptionsKey === null) {
      setMcpServerOptionsState(null);
      return;
    }
    let cancelled = false;
    setMcpServerOptionsState(null);
    void api.get<{ servers: ApiMcpServerOption[] }>("/api/admin/mcp-servers/options")
      .then((response) => {
        if (!cancelled) setMcpServerOptionsState({ key: mcpServerOptionsKey, options: response.servers });
      })
      .catch(() => {
        if (!cancelled) setMcpServerOptionsState({ key: mcpServerOptionsKey, options: undefined });
      });
    return () => { cancelled = true; };
  }, [mcpServerOptionsKey]);

  async function toggleEnabled(id: string, enabled: boolean) {
    setBusy(id);
    setToggleError(null);
    try {
      await api.patch(`/api/admin/agents/${id}/${enabled ? "disable" : "enable"}`);
      onRefresh();
    } catch (error: unknown) {
      setToggleError(error instanceof Error ? error.message : "Failed to update agent");
    } finally {
      setBusy(null);
    }
  }

  async function deleteAgent(a: ApiAgent): Promise<boolean> {
    if (!window.confirm(`Delete agent "${a.name}"? This cannot be undone.`)) return false;
    setBusy(a.id);
    try {
      await api.delete(`/api/admin/agents/${a.id}`);
      onRefresh();
      return true;
    } catch (e) {
      alert(e instanceof Error ? e.message : "Delete failed");
      return false;
    } finally {
      setBusy(null);
    }
  }

  function handleSaved(createdAgentId?: string): void {
    markClean();
    if (!editingId) setSaved({ id: createdAgentId });
    onRefresh();
    navigate(editingId
      ? { section: "agents", mode: "detail", id: editingId }
      : { section: "agents", mode: "list" });
  }

  function boundPromptLabel(id: string | null | undefined): string {
    if (!id) return "—";
    const prompt = prompts.find((p) => p.id === id);
    return prompt ? promptLabel(prompt, prompts) : id.slice(0, 12);
  }

  if (route.mode === "detail") {
    if (!detailItem) return <AgentMissing onBack={() => navigate({ section: "agents", mode: "list" })} />;
    return (
      <>
        {toggleError && <div role="alert" style={{ color: "var(--danger)" }}>{toggleError}</div>}
        <AgentDrawer
          item={detailItem}
          prompts={prompts}
          integrations={integrations}
          onClose={() => navigate({ section: "agents", mode: "list" })}
          {...(can("agent.write", detailItem.id, detailItem.ownerUserId ?? null) ? { onEdit: () => navigate({ section: "agents", mode: "edit", id: detailItem.id }) } : {})}
          {...(can("agent.operate", detailItem.id, detailItem.ownerUserId ?? null) ? { onToggle: () => { void toggleEnabled(detailItem.id, detailItem.enabled); } } : {})}
          {...(can("agent.delete", detailItem.id, detailItem.ownerUserId ?? null) ? { onDelete: () => { void deleteAgent(detailItem).then((deleted) => { if (deleted) navigate({ section: "agents", mode: "list" }); }); } } : {})}
        />
      </>
    );
  }

  if (route.mode === "create" || route.mode === "edit") {
    if (route.mode === "create" && !canCreate) {
      return <AgentMissing onBack={() => navigate({ section: "agents", mode: "list" })} />;
    }
    if (route.mode === "edit" && !currentEditingAgent) {
      return <div className="placeholder config-page-loading">Loading agent…</div>;
    }
    if (route.mode === "edit" && currentEditingAgent && !can("agent.write", currentEditingAgent.id, currentEditingAgent.ownerUserId ?? null)) {
      return <AgentMissing onBack={() => navigate({ section: "agents", mode: "list" })} />;
    }
    return (
      <AgentFormModal
        key={route.mode === "edit" ? editingId ?? undefined : "create"}
        agent={route.mode === "edit" ? currentEditingAgent ?? undefined : undefined}
        integrations={integrations}
        plugins={plugins}
        prompts={prompts}
        mcpServerOptions={mcpServerOptions}
        onClose={() => navigate(editingId
          ? { section: "agents", mode: "detail", id: editingId }
          : { section: "agents", mode: "list" })}
        onSaved={handleSaved}
      />
    );
  }

  return (
    <>
      {toggleError && <div role="alert" style={{ color: "var(--danger)", marginBottom: "12px" }}>{toggleError}</div>}
      <div style={{ marginBottom: "22px" }}>
        <div className="eyebrow" style={{ marginBottom: "8px" }}>Configuration / Agents</div>
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "16px" }}>
          <div>
            <h1 style={{ margin: 0, fontSize: "22px", fontWeight: 600, letterSpacing: "-0.01em" }}>Agents library</h1>
            <p style={{ margin: "6px 0 0", color: "var(--text-faint)", fontSize: "13.5px" }}>Reusable agent definitions — model config, concurrency, and bound prompts.</p>
          </div>
          {canCreate && (
            <button className="btn primary" data-tour="agents-new" onClick={() => { setSaved(null); navigate({ section: "agents", mode: "create" }); }}>
              <Icon name="plus" size={14} /> New agent
            </button>
          )}
        </div>
      </div>

      {saved && (
        <div style={{ marginBottom: "16px" }}>
          <p role="status">Agent saved to the library. No projects were changed.</p>
          {savedAgent && can("agent.read", savedAgent.id, savedAgent.ownerUserId ?? null) && (
            <button className="btn" onClick={() => navigate({ section: "agents", mode: "detail", id: savedAgent.id })}>Open saved agent</button>
          )}
          {canConfigureProjects && (
            <p>
              To use this agent, select it when configuring a project.{" "}
              <button className="btn" onClick={() => navigate({ section: "projects", mode: "list" })}>Go to projects</button>
            </p>
          )}
        </div>
      )}

      {agents.length > 0 && (
        <ListToolbar
          noun="agents"
          searchPlaceholder="Search by name, model, engine, or ID"
          config={listConfig}
          state={listFilter}
          onChange={onListFilterChange}
          shown={visibleAgents.length}
          total={agents.length}
        />
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
        {agents.length === 0 && (
          <div className="placeholder" style={{ minHeight: "120px" }}>No agents configured.</div>
        )}
        {agents.length > 0 && visibleAgents.length === 0 && (
          <NoListMatches noun="agents" onClear={() => onListFilterChange(EMPTY_LIST_FILTER)} />
        )}
        {visibleAgents.map((a) => (
          <RowCard key={a.id} ariaLabel={`Open agent ${a.name}`} onClick={() => navigate({ section: "agents", mode: "detail", id: a.id })}>
            <span
              style={{
                width: 36, height: 36, borderRadius: "8px",
                display: "grid", placeItems: "center",
                background: "var(--accent-soft)", color: "var(--accent-strong)", flex: "none",
              }}
            >
              <Icon name="spark" size={18} />
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: "13.5px", fontWeight: 600 }}>{a.name}</div>
              <div className="mono" style={{ fontSize: "11.5px", color: "var(--text-faint)", marginTop: "3px" }}>
                {a.type} · {a.reviewStrategy === "copilot_native" ? "CLI-managed models" : a.model ?? "auto"}
              </div>
              {a.projectCount !== undefined && (
                <div style={{ fontSize: "11.5px", color: "var(--text-faint)", marginTop: "3px" }}>
                  {`Used by ${a.projectCount} visible project${a.projectCount === 1 ? "" : "s"}`}
                </div>
              )}
            </div>
            <div className="row-card-tags" style={{ display: "flex", gap: "8px" }}>
              <Tag tone={a.reviewStrategy === "copilot_native" ? "warn" : "muted"}>
                {a.reviewStrategy === "copilot_native" ? "Copilot native · experimental" : "VE direct"}
                {a.reviewDepth === "deep" ? " · deep" : ""}
                {a.reviewCodeTools !== undefined && a.reviewCodeTools.length > 0 ? " · code tools" : ""}
              </Tag>
              <Tag tone="info">System Prompt: {boundPromptLabel(a.systemPromptId)}</Tag>
              <Tag tone="muted">Instructions Prompt: {boundPromptLabel(a.instructionsPromptId)}</Tag>
            </div>
            <div style={{ textAlign: "right", minWidth: "70px" }}>
              <div className="eyebrow" style={{ fontSize: "9px" }}>Concurrency</div>
              <div className="mono" style={{ fontSize: "14px", fontWeight: 600 }}>
                {a.maxConcurrent ?? "∞"}
              </div>
            </div>
            <div onClick={(ev) => ev.stopPropagation()}>
              {can("agent.operate", a.id, a.ownerUserId ?? null) && (
                <Toggle
                  on={a.enabled}
                  label={`Agent ${a.name} enabled`}
                  disabled={busy === a.id}
                  onChange={() => void toggleEnabled(a.id, a.enabled)}
                />
              )}
            </div>
            {can("agent.delete", a.id, a.ownerUserId ?? null) && (
              <button
                className="iconbtn"
                title="Delete"
                disabled={busy === a.id}
                onClick={(ev) => { ev.stopPropagation(); void deleteAgent(a); }}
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

function AgentMissing({ onBack }: { onBack: () => void }) {
  return (
    <div className="config-missing">
      <div className="placeholder">This agent is unavailable or you do not have access.</div>
      <button className="btn" onClick={onBack}>Back to agents</button>
    </div>
  );
}
