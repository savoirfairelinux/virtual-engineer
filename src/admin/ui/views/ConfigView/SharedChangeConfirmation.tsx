import { useEffect, useRef, useState, type ReactNode } from "react";
import type {
  AgentBindingImpact, AgentBindingProposal, EffectivePromptUse, ImpactResource, PromptBindingSlot, PromptImpact,
  SharedChangeImpact, SharedChangeImpactResponse,
} from "../../../sharedChangeImpact.js";
import { api } from "../../api.ts";
import { FormActions, FormError } from "../../components/Modal.tsx";

const slotLabels: Readonly<Record<PromptBindingSlot, string>> = {
  systemPromptId: "Standing rules",
  instructionsPromptId: "Task instructions",
  feedbackInstructionsPromptId: "Retry instructions",
};

const stageLabels: Readonly<Record<EffectivePromptUse["stage"], string>> = {
  standing: "Standing rules",
  task: "Task instructions",
  retry: "Retry instructions",
};

export interface PendingSharedChange {
  readonly impact: SharedChangeImpact;
  readonly apply: () => Promise<void>;
}

async function fetchImpact(request: Promise<SharedChangeImpactResponse>): Promise<SharedChangeImpact> {
  try {
    const impact = (await request)?.impact;
    if (impact?.kind === "prompt" && Array.isArray(impact.agents) && Array.isArray(impact.projectOverrides)
      && Array.isArray(impact.effectiveProjects)) return impact;
    if (impact?.kind === "agent_bindings" && Array.isArray(impact.changes)) return impact;
  } catch (e: unknown) {
    throw new Error("Impact preview unavailable. Try again before confirming.", { cause: e });
  }
  throw new Error("Impact preview unavailable. Try again before confirming.");
}

export async function loadPromptImpact(id: string): Promise<PromptImpact> {
  const impact = await fetchImpact(api.get(`/api/admin/prompts/${encodeURIComponent(id)}/impact`));
  if (impact.kind === "prompt") return impact;
  throw new Error("Impact preview unavailable. Try again before confirming.");
}

export async function loadAgentBindingImpact(id: string, proposal: AgentBindingProposal): Promise<AgentBindingImpact> {
  const impact = await fetchImpact(api.post(`/api/admin/agents/${encodeURIComponent(id)}/binding-impact`, proposal));
  if (impact.kind === "agent_bindings") return impact;
  throw new Error("Impact preview unavailable. Try again before confirming.");
}

function ImpactList<T extends ImpactResource>({ title, items, describe }: {
  readonly title: string;
  readonly items: readonly T[];
  readonly describe?: (item: T) => ReactNode;
}): React.JSX.Element {
  return (
    <div>
      <strong>{title}</strong>
      {items.length === 0 ? <p>None shown.</p> : (
        <ul>{items.map((item) => <li key={item.id}>{item.name}{describe && <> — {describe(item)}</>}</li>)}</ul>
      )}
    </div>
  );
}

export function SharedChangeImpactPreview({ impact }: { readonly impact: SharedChangeImpact }): React.JSX.Element {
  return (
    <section>
      <h3>Shared change impact</h3>
      <p>This changes shared configuration. Only readable references are shown; other uses may not be shown.</p>
      {impact.kind === "prompt" ? (
        <>
          <ImpactList title="Agent references" items={impact.agents} describe={({ slots }) => slots.map((slot) => slotLabels[slot]).join(", ")} />
          <ImpactList title="Project override references" items={impact.projectOverrides} describe={({ slots }) => slots.map((slot) => slotLabels[slot]).join(", ")} />
          <ImpactList title="Effective project uses" items={impact.effectiveProjects} describe={({ uses }) => uses.map(({ stage, source }) =>
            `${stageLabels[stage]} (${source === "agent" ? "inherited" : "project override"})`).join(", ")} />
        </>
      ) : (
        <>
          <p>Project inheritance is shown for the proposed bindings.</p>
          {impact.changes.length === 0 && <p>No changed binding slots in the current configuration.</p>}
          {impact.changes.map(({ slot, inheriting, overriding, notUsed }) => (
            <div key={slot}>
              <h4>{slotLabels[slot]}</h4>
              <ImpactList title="Projects inheriting this slot" items={inheriting} />
              <ImpactList title="Projects overriding this slot" items={overriding} />
              {notUsed.length > 0 && <ImpactList title="Projects not using this slot" items={notUsed} />}
            </div>
          ))}
        </>
      )}
    </section>
  );
}

export function SharedChangeConfirmation({ pending, onBack }: {
  readonly pending: PendingSharedChange;
  readonly onBack: () => void;
}): React.JSX.Element {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { backButton.current?.focus(); }, []);

  async function confirm(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      await pending.apply();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Shared change failed");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <SharedChangeImpactPreview impact={pending.impact} />
      <FormError msg={error} />
      <FormActions>
        <button ref={backButton} className="btn ghost" disabled={saving} onClick={onBack}>Back to changes</button>
        <button className="btn primary" disabled={saving} onClick={confirm}>{saving ? "Saving…" : "Confirm shared change"}</button>
      </FormActions>
    </>
  );
}
