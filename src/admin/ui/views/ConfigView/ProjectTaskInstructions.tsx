import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { api, ApiError } from "../../api.js";
import { Field, FieldTextarea, FormActions, FormError, FormRow } from "../../components/Modal.js";

type Change = { readonly action: "save"; readonly content: string } | { readonly action: "reset" };

interface EditorSnapshot {
  readonly instructions: {
    readonly label: string;
    readonly content: string;
    readonly source: "agent" | "project_override";
  } | null;
  readonly canCustomize: boolean;
  readonly canReset: boolean;
  readonly revision: string | null;
}

interface Props {
  readonly projectId: string;
  readonly onChanged?: (() => void) | undefined;
}

function confirmActiveTasks(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const ids: string[] = [];
  const lines: string[] = [];
  for (const candidate of value as readonly unknown[]) {
    if (typeof candidate !== "object" || candidate === null || !("taskId" in candidate)
      || typeof candidate.taskId !== "string" || !("state" in candidate) || typeof candidate.state !== "string") return null;
    ids.push(candidate.taskId);
    lines.push(`- ${candidate.taskId} (${candidate.state})`);
  }
  return window.confirm([
    "Active tasks will continue their current cycle. Later cycles may use different task instructions.",
    "", "Affected tasks:", ...lines, "", "Apply this change?",
  ].join("\n")) ? ids : null;
}

export function ProjectTaskInstructions(props: Props): ReactElement {
  return <InstructionsEditor key={props.projectId} {...props} />;
}

function InstructionsEditor({ projectId, onChanged }: Props): ReactElement {
  const path = `/api/admin/projects/${encodeURIComponent(projectId)}/effective-configuration/task-instructions`;
  const panelId = useId();
  const request = useRef<AbortController | null>(null);
  const [open, setOpen] = useState(false);
  const [editor, setEditor] = useState<EditorSnapshot | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  function close(): void {
    request.current?.abort();
    request.current = null;
    setOpen(false);
    setEditor(null);
    setDraft(null);
    setError(null);
    setStale(false);
  }

  async function load(): Promise<void> {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setOpen(true);
    setNotice(null);
    try {
      const current = await api.get<EditorSnapshot>(path, { signal: controller.signal });
      if (!controller.signal.aborted) setEditor(current);
    } catch (err: unknown) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Could not load task instructions.");
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  async function apply(change: Change): Promise<void> {
    if (!editor?.revision || request.current || stale) return;
    if (change.action === "reset" && !window.confirm(
      "Use the agent’s task instructions again? The project prompt will not be deleted.",
    )) return;
    const controller = new AbortController();
    request.current = controller;
    setSaving(true);
    setError(null);
    const payload = { ...change, revision: editor.revision };
    let confirmedActiveTaskIds: string[] | undefined;
    try {
      while (!controller.signal.aborted) {
        try {
          await api.put<void>(path, { ...payload, confirmedActiveTaskIds }, { signal: controller.signal });
          break;
        } catch (err: unknown) {
          if (controller.signal.aborted) return;
          if (!(err instanceof ApiError) || err.code !== "ACTIVE_TASKS_CONFIRMATION_REQUIRED") throw err;
          const ids = confirmActiveTasks(err.details);
          if (ids === null) return;
          confirmedActiveTaskIds = ids;
        }
      }
    } catch (err: unknown) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : "Could not apply task instructions.");
        setStale(err instanceof ApiError && err.code === "TASK_INSTRUCTIONS_STALE");
      }
      return;
    } finally {
      if (!controller.signal.aborted) setSaving(false);
      if (request.current === controller) request.current = null;
    }
    if (controller.signal.aborted) return;
    close();
    setNotice(change.action === "save" ? "Project task instructions applied." : "Task instructions now come from the agent.");
    onChanged?.();
  }

  const current = editor?.instructions;
  return (
    <FormRow>
      <div>
        <button type="button" className="btn" disabled={saving} aria-expanded={open} aria-controls={panelId}
          onClick={open ? close : () => void load()}>
          Manage task instructions
        </button>
      </div>
      <div id={panelId} hidden={!open}>
        {open && (
          <FormRow>
            <FormError msg={error} />
            {!editor && !error && <p role="status">Loading task instructions…</p>}
            {editor && (
              <>
                {current ? (
                  <p>Current instructions: {current.label} ({current.source === "agent" ? "from the agent" : "project replacement"}).</p>
                ) : <p>The effective task instructions are unavailable.</p>}
                {draft !== null && (
                  <>
                    <p>Saving creates a new prompt and links it to this project. This replaces the entire task instructions prompt;
                      it does not append text. The original prompt, agent and any explicit retry prompt are unchanged.</p>
                    <Field label="Task instructions replacement" required>
                      <FieldTextarea value={draft} disabled={saving} onChange={(event) => setDraft(event.target.value)} />
                    </Field>
                  </>
                )}
              </>
            )}
            <FormActions>
              <button type="button" className="btn ghost" disabled={saving} onClick={close}>{draft === null ? "Close" : "Cancel"}</button>
              {draft === null && editor?.canReset && (
                <button type="button" className="btn" disabled={saving || stale} onClick={() => void apply({ action: "reset" })}>
                  Reset to agent instructions
                </button>
              )}
              {draft === null && current && editor.canCustomize && (
                <button type="button" className="btn primary" disabled={saving || stale} onClick={() => setDraft(current.content)}>
                  Customize for this project
                </button>
              )}
              {draft !== null && (
                <button type="button" className="btn primary" disabled={saving || stale || !draft.trim()} onClick={() => void apply({ action: "save", content: draft })}>
                  {saving ? "Applying…" : "Save replacement"}
                </button>
              )}
            </FormActions>
          </FormRow>
        )}
      </div>
      {notice && <p role="status">{notice}</p>}
    </FormRow>
  );
}
