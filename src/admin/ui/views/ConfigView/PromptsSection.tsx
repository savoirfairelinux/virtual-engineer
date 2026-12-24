import { useMemo, useState } from "react";
import { RowCard } from "../../components/RowCard.tsx";
import { ListToolbar, NoListMatches } from "../../components/ListToolbar.tsx";
import { Icon } from "../../components/Icon.tsx";
import { api } from "../../api.ts";
import { makeHasPermission, useCurrentUser } from "../../authContext.tsx";
import { PromptFormModal } from "./PromptFormModal.tsx";
import { PromptHistory } from "./PromptHistory.tsx";
import { promptLabel } from "./promptLabel.ts";
import { promptListConfig } from "./configListConfigs.ts";
import { EMPTY_LIST_FILTER, applyListFilter } from "./listFilters.ts";
import type { ApiPrompt } from "../../types.ts";
import type { ConfigSectionProps } from "./index.tsx";

function formatPromptType(promptType: ApiPrompt["promptType"]): string {
  return promptType === "system" ? "System Prompt" : "Instructions Prompt";
}

export function PromptsSection({ prompts, agents, onRefresh, route, navigate, markClean, listFilter, onListFilterChange }: ConfigSectionProps): React.JSX.Element {
  const { user, can } = useCurrentUser();
  const [savedPromptId, setSavedPromptId] = useState<string | null>(null);
  const canCreate = can("prompt.create");
  const canConfigureAgents = makeHasPermission(user)("agent.read") && (
    can("agent.create") || agents.some((agent) => can("agent.write", agent.id, agent.ownerUserId ?? null))
  );
  const routeId = route.section === "prompts" && (route.mode === "detail" || route.mode === "edit" || route.mode === "copy") ? route.id : null;
  const routePrompt = routeId ? prompts.find((prompt) => prompt.id === routeId) : undefined;
  const listConfig = useMemo(() => promptListConfig(prompts), [prompts]);
  const filteredPrompts = useMemo(() => applyListFilter(prompts, listFilter, listConfig), [prompts, listFilter, listConfig]);

  async function deletePrompt(p: ApiPrompt) {
    if (!window.confirm(`Delete prompt "${p.label}"?`)) return;
    try {
      await api.delete(`/api/admin/prompts/${p.id}`);
      onRefresh();
    } catch (e) {
      alert(e instanceof Error ? e.message : "Delete failed");
    }
  }

  function handleSaved(createdPrompt?: ApiPrompt): void {
    markClean();
    setSavedPromptId(createdPrompt?.id ?? null);
    onRefresh();
    const detailId = createdPrompt
      ? (can("prompt.read", createdPrompt.id, createdPrompt.ownerUserId ?? null) ? createdPrompt.id : null)
      : routeId;
    navigate(detailId ? { section: "prompts", mode: "detail", id: detailId } : { section: "prompts", mode: "list" });
  }

  function backToPrompts(): void {
    setSavedPromptId(null);
    navigate({ section: "prompts", mode: "list" });
  }

  const saveNotice = savedPromptId !== null && (route.mode === "list" || routeId === savedPromptId) ? (
    <div style={{ marginBottom: "16px" }}>
      <p role="status">Prompt saved to the library. No agents were changed.</p>
      {canConfigureAgents && (
        <p>
          To apply this prompt, select it when configuring an agent.{" "}
          <button className="btn" onClick={() => navigate({ section: "agents", mode: "list" })}>Go to agents</button>
        </p>
      )}
    </div>
  ) : null;

  if (route.mode === "detail") {
    if (!routePrompt) return saveNotice ? (
      <div className="config-missing">
        {saveNotice}
        <button className="btn" onClick={backToPrompts}>Back to prompts</button>
      </div>
    ) : <PromptMissing onBack={backToPrompts} />;
    const canEdit = !routePrompt.builtin && can("prompt.write", routePrompt.id, routePrompt.ownerUserId ?? null);
    return (
      <PromptFormModal
        key={`detail:${routePrompt.id}`}
        prompt={routePrompt}
        prompts={prompts}
        saveNotice={saveNotice}
        readOnly
        onEdit={canEdit ? () => navigate({ section: "prompts", mode: "edit", id: routePrompt.id }) : undefined}
        onCopy={canCreate ? () => navigate({ section: "prompts", mode: "copy", id: routePrompt.id }) : undefined}
        history={!routePrompt.builtin && (
          <PromptHistory promptId={routePrompt.id} canRollback={canEdit} onRestored={onRefresh} />
        )}
        onClose={backToPrompts}
        onSaved={handleSaved}
      />
    );
  }

  if (route.mode === "create" || route.mode === "edit" || route.mode === "copy") {
    if (route.mode !== "create" && !routePrompt) return <PromptMissing onBack={() => navigate({ section: "prompts", mode: "list" })} />;
    const canUseForm = route.mode === "create" || route.mode === "copy"
      ? canCreate
      : routePrompt !== undefined && !routePrompt.builtin && can("prompt.write", routePrompt.id, routePrompt.ownerUserId ?? null);
    return (
      <PromptFormModal
        key={`${route.mode}:${routeId ?? "new"}`}
        prompt={route.mode === "edit" ? routePrompt : undefined}
        sourcePrompt={route.mode === "copy" ? routePrompt : undefined}
        prompts={prompts}
        onCopy={route.mode === "edit" && routePrompt && canCreate ? () => navigate({ section: "prompts", mode: "copy", id: routePrompt.id }) : undefined}
        readOnly={!canUseForm}
        onClose={() => navigate(route.mode !== "create" && routeId
          ? { section: "prompts", mode: "detail", id: routeId }
          : { section: "prompts", mode: "list" })}
        onSaved={handleSaved}
      />
    );
  }

  return (
    <>
      <div style={{ marginBottom: "22px" }}>
        <div className="eyebrow" style={{ marginBottom: "8px" }}>Configuration / Prompts</div>
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "16px" }}>
          <div>
            <h1 style={{ margin: 0, fontSize: "22px", fontWeight: 600, letterSpacing: "-0.01em" }}>Prompts</h1>
            <p style={{ margin: "6px 0 0", color: "var(--text-faint)", fontSize: "13.5px" }}>Reusable system and instruction prompts. Apply them separately in an agent’s configuration.</p>
          </div>
          {canCreate && (
            <button className="btn primary" data-tour="prompts-new" onClick={() => { onListFilterChange(EMPTY_LIST_FILTER); navigate({ section: "prompts", mode: "create" }); }}>
              <Icon name="plus" size={14} /> New prompt
            </button>
          )}
        </div>
      </div>

      {saveNotice}

      {prompts.length > 0 && (
        <ListToolbar
          noun="prompts"
          searchPlaceholder="Search by label, ID, or content"
          config={listConfig}
          state={listFilter}
          onChange={onListFilterChange}
          shown={filteredPrompts.length}
          total={prompts.length}
        />
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
        {prompts.length === 0 && (
          <div className="placeholder" style={{ minHeight: "120px" }}>No prompts configured.</div>
        )}
        {prompts.length > 0 && filteredPrompts.length === 0 && (
          <NoListMatches noun="prompts" onClear={() => onListFilterChange(EMPTY_LIST_FILTER)} />
        )}
        {filteredPrompts.map((p) => (
          <RowCard key={p.id} ariaLabel={`Open prompt ${promptLabel(p, prompts)}`} onClick={() => navigate({ section: "prompts", mode: "detail", id: p.id })}>
            <span
              style={{
                width: 34, height: 34, borderRadius: "8px",
                display: "grid", placeItems: "center",
                background: "var(--panel-2)", color: "var(--text-faint)", flex: "none",
              }}
            >
              <Icon name="edit" size={15} />
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <span className="mono" style={{ fontSize: "13px", fontWeight: 600, overflowWrap: "anywhere" }}>{promptLabel(p, prompts)}</span>
                <span style={{ fontSize: "11px", color: "var(--text-faint)", textTransform: "capitalize" }}>
                  {formatPromptType(p.promptType)}
                </span>
              </div>
              <div style={{ fontSize: "11.5px", color: "var(--text-faint)", marginTop: "2px" }}>
                updated {new Date(p.updatedAt).toLocaleDateString()}
                {p.usedByCount != null ? ` · used by ${p.usedByCount} agent${p.usedByCount !== 1 ? "s" : ""}` : ""}
              </div>
            </div>
            <span className="mono" style={{ fontSize: "11.5px", color: "var(--text-ghost)", minWidth: "70px", textAlign: "right" }}>
              {p.content.length.toLocaleString()} ch
            </span>
            {can("prompt.delete", p.id, p.ownerUserId ?? null) && !p.builtin && (
              <button
                className="iconbtn"
                title="Delete"
                onClick={(e) => { e.stopPropagation(); void deletePrompt(p); }}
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

function PromptMissing({ onBack }: { onBack: () => void }) {
  return (
    <div className="config-missing">
      <div className="placeholder">This prompt is unavailable or you do not have access.</div>
      <button className="btn" onClick={onBack}>Back to prompts</button>
    </div>
  );
}
