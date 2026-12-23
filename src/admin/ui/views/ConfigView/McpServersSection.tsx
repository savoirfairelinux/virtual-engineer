import { useEffect, useState } from "react";
import { api } from "../../api.ts";
import { Icon } from "../../components/Icon.tsx";
import { Field, FieldInput, FieldSelect, FieldTextarea, Modal } from "../../components/Modal.tsx";
import type { ApiMcpServer, ApiMcpTool, McpServerAccess } from "../../types.ts";

/** Header values come back masked; sending the mask keeps the stored value. */
const SECRET_MASK = "********";

const ACCESS_LABELS: Record<McpServerAccess, string> = {
  none: "Not available",
  read: "Read tools",
  write: "Read and write tools (each agent must opt in)",
};

const ACTION_ICON_STYLE = {
  color: "var(--text-dim)",
  background: "var(--panel-2)",
  borderColor: "var(--border-soft)",
} as const;

export function McpServersSection({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void } = {}) {
  const [servers, setServers] = useState<ApiMcpServer[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<ApiMcpServer | null>(null);
  const [creating, setCreating] = useState(false);

  async function load(): Promise<void> {
    setError(null);
    try {
      setServers((await api.get<{ servers: ApiMcpServer[] }>("/api/admin/mcp-servers")).servers);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load MCP servers");
    }
  }

  useEffect(() => { void load(); }, []);

  async function handleDelete(server: ApiMcpServer): Promise<void> {
    const usage = server.agentCount > 0 ? ` ${server.agentCount} agent(s) use it and will lose its tools.` : "";
    if (!window.confirm(`Delete MCP server ${server.name}?${usage}`)) return;
    try {
      await api.delete(`/api/admin/mcp-servers/${server.id}`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Delete failed");
    }
  }

  return (
    <>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginBottom: "22px" }}>
        <div>
          <div className="eyebrow" style={{ marginBottom: "8px" }}>Configuration / Runtime safety</div>
          <h1 style={{ margin: 0, fontSize: "22px", fontWeight: 600, letterSpacing: "-0.01em" }}>MCP servers</h1>
          <p style={{ margin: "6px 0 0", color: "var(--text-faint)", fontSize: "13.5px", maxWidth: "620px" }}>
            Remote MCP servers that Copilot and Claude agents may call from their sandbox. Each run reaches only the
            servers its agent selected, and only their listed tools. Header secrets never enter the sandbox.
          </p>
        </div>
        <button className="btn primary" data-tour="mcp-servers-new" onClick={() => setCreating(true)}>
          <Icon name="plus" size={14} /> New MCP server
        </button>
      </div>

      {error && <div className="card" style={{ padding: "12px 14px", marginBottom: "16px", color: "var(--danger, #f85149)" }}>{error}</div>}

      <div className="card" style={{ padding: 0, overflow: "hidden" }}>
        {servers.length === 0 ? (
          <div style={{ padding: "22px", color: "var(--text-ghost)", fontSize: "13px" }}>No MCP servers yet.</div>
        ) : servers.map((server, index) => {
          const enabledTools = server.tools.filter((tool) => tool.enabled);
          const writeTools = enabledTools.filter((tool) => tool.access === "write").length;
          return (
            <div
              key={server.id}
              style={{
                display: "flex", alignItems: "center", gap: "12px", padding: "13px 16px",
                borderTop: index === 0 ? "none" : "1px solid var(--border-soft)",
                opacity: server.enabled ? 1 : 0.6,
              }}
            >
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  <span style={{ fontWeight: 600, fontSize: "13.5px" }}>{server.name}</span>
                  {!server.enabled && <span className="tag">disabled</span>}
                  <span className="tag">coding: {server.codingAccess}</span>
                  <span className="tag">review: {server.reviewAccess}</span>
                </div>
                <div style={{ fontSize: "11.5px", color: "var(--text-ghost)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {server.url} · {enabledTools.length} tool{enabledTools.length === 1 ? "" : "s"}
                  {writeTools > 0 ? ` (${writeTools} write)` : ""} · used by {server.agentCount} agent{server.agentCount === 1 ? "" : "s"}
                </div>
              </div>
              <button className="iconbtn" onClick={() => setEditing(server)} title="Edit" aria-label={`Edit ${server.name}`} style={ACTION_ICON_STYLE}>
                <Icon name="edit" size={16} />
              </button>
              <button className="iconbtn danger" onClick={() => void handleDelete(server)} title="Delete" aria-label={`Delete ${server.name}`} style={ACTION_ICON_STYLE}>
                <Icon name="trash" size={16} />
              </button>
            </div>
          );
        })}
      </div>

      {(creating || editing) && (
        <McpServerEditor
          server={editing}
          onDirtyChange={onDirtyChange}
          onClose={() => { onDirtyChange?.(false); setCreating(false); setEditing(null); }}
          onSaved={() => { onDirtyChange?.(false); setCreating(false); setEditing(null); void load(); }}
        />
      )}
    </>
  );
}

interface HeaderRow { name: string; value: string }

function McpServerEditor({ server, onClose, onSaved, onDirtyChange }: {
  server: ApiMcpServer | null;
  onClose: () => void;
  onSaved: () => void;
  onDirtyChange?: ((dirty: boolean) => void) | undefined;
}) {
  const [name, setName] = useState(server?.name ?? "");
  const [description, setDescription] = useState(server?.description ?? "");
  const [url, setUrl] = useState(server?.url ?? "");
  const [headers, setHeaders] = useState<HeaderRow[]>(
    Object.entries(server?.headers ?? {}).map(([header, value]) => ({ name: header, value })),
  );
  const [tools, setTools] = useState<ApiMcpTool[]>(server?.tools ?? []);
  const [codingAccess, setCodingAccess] = useState<McpServerAccess>(server?.codingAccess ?? "read");
  const [reviewAccess, setReviewAccess] = useState<McpServerAccess>(server?.reviewAccess ?? "read");
  const [enabled, setEnabled] = useState(server?.enabled ?? true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  function edit<T>(setter: (value: T) => void): (value: T) => void {
    return (value) => { setDirty(true); setter(value); };
  }

  function changeUrl(next: string): void {
    // A new URL must not receive the stored credentials: masked values are cleared for re-entry.
    if (server !== null && next !== server.url) {
      setHeaders((rows) => rows.map((row) => row.value === SECRET_MASK ? { ...row, value: "" } : row));
    }
    edit(setUrl)(next);
  }

  async function handleSave(): Promise<void> {
    setError(null);
    setSaving(true);
    const payload = {
      name: name.trim(),
      description,
      url: url.trim(),
      headers: Object.fromEntries(headers.filter((row) => row.name.trim() !== "" && row.value !== "").map((row) => [row.name.trim(), row.value])),
      tools: tools.filter((tool) => tool.name.trim() !== "").map((tool) => ({ ...tool, name: tool.name.trim() })),
      codingAccess,
      reviewAccess,
      enabled,
    };
    try {
      if (server) await api.put(`/api/admin/mcp-servers/${server.id}`, payload);
      else await api.post("/api/admin/mcp-servers", payload);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title={server ? `Edit MCP server — ${server.name}` : "New MCP server"}
      sub="A remote MCP server agents may call over HTTPS"
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={saving} onClick={() => void handleSave()}>
            {saving ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      {error && <div style={{ marginBottom: "12px", color: "var(--danger, #f85149)", fontSize: "13px" }}>{error}</div>}
      <Field label="Name" required hint="Lower-case letters, digits and '-'. Agents see this name.">
        <FieldInput data-tour="mcp-server-form-name" aria-label="Name" value={name} onChange={(e) => edit(setName)(e.target.value)} placeholder="issue-tracker" />
      </Field>
      <Field label="Description" hint="Shown to the agent: say what the server is for.">
        <FieldTextarea aria-label="Description" rows={2} value={description} onChange={(e) => edit(setDescription)(e.target.value)} />
      </Field>
      <Field label="URL" required hint="Streamable HTTP endpoint. Agent sandboxes get network access to this host only.">
        <FieldInput aria-label="URL" value={url} onChange={(e) => changeUrl(e.target.value)} placeholder="https://mcp.example.com/mcp" />
      </Field>

      <Field label="Headers" hint="Encrypted at rest and injected by the sandbox proxy; the agent only sees placeholders.">
        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          {headers.map((row, index) => (
            <div key={index} style={{ display: "flex", gap: "6px" }}>
              <FieldInput aria-label={`Header ${index + 1} name`} value={row.name} placeholder="Authorization"
                onChange={(e) => edit(setHeaders)(headers.map((item, i) => i === index ? { ...item, name: e.target.value } : item))} />
              <FieldInput aria-label={`Header ${index + 1} value`} type="password" value={row.value} placeholder="Bearer …"
                onChange={(e) => edit(setHeaders)(headers.map((item, i) => i === index ? { ...item, value: e.target.value } : item))} />
              <button className="iconbtn danger" aria-label={`Remove header ${index + 1}`}
                onClick={() => edit(setHeaders)(headers.filter((_, i) => i !== index))}>
                <Icon name="trash" size={14} />
              </button>
            </div>
          ))}
          <button className="btn" style={{ alignSelf: "flex-start" }} onClick={() => edit(setHeaders)([...headers, { name: "", value: "" }])}>
            <Icon name="plus" size={13} /> Add header
          </button>
        </div>
      </Field>

      <Field label="Tools" hint="Only listed, enabled tools are offered to agents. Mark tools that change anything as write.">
        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          {tools.map((tool, index) => (
            <div key={index} style={{ display: "flex", gap: "6px", alignItems: "center" }}>
              <FieldInput aria-label={`Tool ${index + 1} name`} value={tool.name} placeholder="search_issues"
                onChange={(e) => edit(setTools)(tools.map((item, i) => i === index ? { ...item, name: e.target.value } : item))} />
              <FieldSelect aria-label={`Tool ${index + 1} access`} value={tool.access} style={{ maxWidth: "110px" }}
                onChange={(e) => edit(setTools)(tools.map((item, i) => i === index ? { ...item, access: e.target.value as ApiMcpTool["access"] } : item))}>
                <option value="read">read</option>
                <option value="write">write</option>
              </FieldSelect>
              <label style={{ display: "flex", alignItems: "center", gap: "4px", fontSize: "12px", whiteSpace: "nowrap" }}>
                <input type="checkbox" aria-label={`Tool ${index + 1} enabled`} checked={tool.enabled}
                  onChange={(e) => edit(setTools)(tools.map((item, i) => i === index ? { ...item, enabled: e.target.checked } : item))} />
                enabled
              </label>
              <button className="iconbtn danger" aria-label={`Remove tool ${index + 1}`}
                onClick={() => edit(setTools)(tools.filter((_, i) => i !== index))}>
                <Icon name="trash" size={14} />
              </button>
            </div>
          ))}
          <button className="btn" style={{ alignSelf: "flex-start" }}
            onClick={() => edit(setTools)([...tools, { name: "", access: "read", enabled: true }])}>
            <Icon name="plus" size={13} /> Add tool
          </button>
        </div>
      </Field>

      <Field label="Coding agents" hint="The most a coding agent can get from this server.">
        <FieldSelect aria-label="Coding agents" value={codingAccess} onChange={(e) => edit(setCodingAccess)(e.target.value as McpServerAccess)}>
          {(["none", "read", "write"] as const).map((access) => <option key={access} value={access}>{ACCESS_LABELS[access]}</option>)}
        </FieldSelect>
      </Field>
      <Field label="Review agents" hint="Review agents read untrusted changes: keep this to read tools unless you trust every change.">
        <FieldSelect aria-label="Review agents" value={reviewAccess} onChange={(e) => edit(setReviewAccess)(e.target.value as McpServerAccess)}>
          {(["none", "read", "write"] as const).map((access) => <option key={access} value={access}>{ACCESS_LABELS[access]}</option>)}
        </FieldSelect>
      </Field>
      <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px" }}>
        <input type="checkbox" aria-label="Enabled" checked={enabled} onChange={(e) => edit(setEnabled)(e.target.checked)} />
        Enabled
      </label>
    </Modal>
  );
}
