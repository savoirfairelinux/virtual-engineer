import { useState, type ReactNode } from "react";
import { Modal, Field, FieldInput, FieldSelect, FormError, FormRow, FormActions, FieldTextarea } from "../../components/Modal.tsx";
import { api } from "../../api.ts";
import type { ApiPrompt } from "../../types.ts";
import { Icon } from "../../components/Icon.tsx";
import { promptCopyLabel, promptLabel } from "./promptLabel.ts";
import { loadPromptImpact, SharedChangeConfirmation, type PendingSharedChange } from "./SharedChangeConfirmation.tsx";

const PROMPT_TYPE_LABELS = {
  system: "System Prompt",
  instructions: "Instructions Prompt",
} as const;

const PROMPT_TYPE_HINTS = {
  system: "Permanent instructions that shape the agent's base behavior.",
  instructions: "Task-specific guidance that is merged into each generated request.",
} as const;

const PROMPT_CONTENT_HINTS = {
  system: "Write the full prompt body. Example: You are a careful coding agent. Follow repository conventions and never commit secrets.",
  instructions: "Write the full prompt body. Example: Prefer small patches, explain trade-offs, and mention the files you changed.",
} as const;

const PROMPT_TYPE_EXAMPLES = {
  system: "Example: You are a careful coding agent. Follow repository conventions and never commit secrets.",
  instructions: "Example: Prefer small patches, explain trade-offs, and mention the files you changed.",
} as const;

interface Props {
  prompt?: ApiPrompt | undefined;
  sourcePrompt?: ApiPrompt | undefined;
  prompts?: readonly ApiPrompt[] | undefined;
  saveNotice?: ReactNode;
  /** When true (viewer role), the form is read-only — no save button, disabled inputs. */
  readOnly?: boolean | undefined;
  onEdit?: (() => void) | undefined;
  onCopy?: (() => void) | undefined;
  history?: ReactNode;
  onClose: () => void;
  onSaved: (createdPrompt?: ApiPrompt) => void;
}

export function PromptFormModal({ prompt, sourcePrompt, prompts = [], saveNotice, readOnly, onEdit, onCopy, history, onClose, onSaved }: Props): React.JSX.Element {
  const isEdit = prompt !== undefined;
  const initialPrompt = prompt ?? sourcePrompt;
  const [label, setLabel] = useState(() => sourcePrompt ? promptCopyLabel(sourcePrompt, prompts) : prompt?.label ?? "");
  const [content, setContent] = useState(initialPrompt?.content ?? "");
  const [promptType, setPromptType] = useState<"system" | "instructions">(initialPrompt?.promptType ?? "instructions");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingSharedChange | null>(null);
  const [showHistory, setShowHistory] = useState(false);

  const handleSave = async (): Promise<void> => {
    if (readOnly) return;
    const trimmedLabel = label.trim();
    if (!trimmedLabel) { setError("Label is required"); return; }
    if (!content.trim()) { setError("Content is required"); return; }
    setSaving(true);
    setError(null);
    try {
      if (prompt) {
        const impact = await loadPromptImpact(prompt.id);
        setPending({ impact, apply: async () => {
          await api.put(`/api/admin/prompts/${prompt.id}`, { content });
          onSaved();
        } });
      } else {
        const { prompt: createdPrompt } = await api.post<{ prompt: ApiPrompt }>("/api/admin/prompts", { label: trimmedLabel, content, promptType });
        onSaved(createdPrompt);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  const title = prompt
    ? `${readOnly ? "Prompt" : "Edit Prompt"} — ${promptLabel(prompt, prompts)}`
    : sourcePrompt ? `Copy Prompt — ${promptLabel(sourcePrompt, prompts)}` : "New Prompt";

  if (pending) {
    return (
      <Modal title={title} width={700} onClose={onClose}>
        <SharedChangeConfirmation pending={pending} onBack={() => setPending(null)} />
      </Modal>
    );
  }

  return (
    <Modal
      title={title}
      sub={!readOnly && !isEdit ? "This saves a prompt to the library. It does not apply it to any agent." : undefined}
      onClose={onClose}
      width={700}
    >
      {saveNotice}
      <FormRow>
        <Field label="Label" required>
          <FieldInput
            data-tour="prompt-form-label"
            value={label}
            placeholder="my_prompt_label"
            readOnly={readOnly || isEdit}
            onChange={(e) => setLabel(e.target.value)}
          />
        </Field>

        <Field label="Prompt type" required hint={PROMPT_TYPE_HINTS[promptType]}>
          <FieldSelect
            data-tour="prompt-form-type"
            value={promptType}
            disabled={isEdit || readOnly}
            onChange={(event) => setPromptType(event.target.value as "system" | "instructions")}
          >
            <option value="system">{PROMPT_TYPE_LABELS.system}</option>
            <option value="instructions">{PROMPT_TYPE_LABELS.instructions}</option>
          </FieldSelect>
        </Field>

        <Field label="Content" required hint={PROMPT_CONTENT_HINTS[promptType]}>
          <FieldTextarea
            data-tour="prompt-form-content"
            value={readOnly && prompt ? prompt.content : content}
            placeholder={PROMPT_TYPE_EXAMPLES[promptType]}
            readOnly={readOnly}
            onChange={(e) => setContent(e.target.value)}
            disabled={saving}
            style={{ minHeight: "360px" }}
          />
        </Field>

        <FormError msg={error} />
        {!readOnly && isEdit && (
          <p>Saving updates this prompt’s content. Agents already using it can pick up the changes on subsequent runs.</p>
        )}

        <FormActions>
          <button className="btn ghost" onClick={onClose}>{readOnly ? "Close" : "Cancel"}</button>
          {history && (
            <button type="button" className="btn" aria-expanded={showHistory} onClick={() => setShowHistory((shown) => !shown)}>
              {showHistory ? "Hide version history" : "View version history"}
            </button>
          )}
          {readOnly && onCopy && (
            <button className="btn primary" onClick={onCopy}><Icon name="layers" size={14} /> Create private copy</button>
          )}
          {readOnly && onEdit && (
            <button className="btn primary" onClick={onEdit}>Edit prompt</button>
          )}
          {!readOnly && (
            <button className="btn primary" data-tour="prompt-form-actions" onClick={handleSave} disabled={saving}>
              {saving ? (isEdit ? "Loading impact…" : "Saving…") : isEdit ? "Save changes" : "Create prompt"}
            </button>
          )}
        </FormActions>
      </FormRow>
      {showHistory && history}
    </Modal>
  );
}
