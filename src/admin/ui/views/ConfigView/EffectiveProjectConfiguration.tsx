import { useEffect, useId, useRef, useState, type JSX } from "react";
import type {
  EffectiveProjectConfiguration as Configuration,
  EffectiveProjectConfigurationResponse,
} from "../../../effectiveProjectConfiguration.js";
import { ApiError, api } from "../../api.ts";
import { DetailRow, DetailSection } from "../../components/Drawer.tsx";
import { ProjectTaskInstructions } from "./ProjectTaskInstructions.tsx";
import { ProjectConfigurationDiagnostics } from "./ProjectConfigurationDiagnostics.tsx";
import type { ConfigRoute } from "./configRouting.ts";
import type { ProjectSettingFocus } from "./projectSettingFocus.ts";

const SOURCE_LABELS = {
  agent: "Agent",
  built_in: "Built-in default",
  integration: "Integration",
  native_review: "Managed by native review",
  project: "Project",
  project_override: "Project override",
  provider_default: "Provider default",
  workflow_settings: "Workflow settings",
} as const;

const STRATEGY_LABELS = {
  ve_direct: "VE direct",
  copilot_native: "Copilot native",
  goose_native: "Goose native",
  codex_native: "Codex native",
  opencode_native: "OpenCode native",
} satisfies Record<Exclude<NonNullable<Configuration["review"]>["strategy"], { status: "unavailable" }>["value"], string>;

type Source = keyof typeof SOURCE_LABELS;
type PreviewField<T> =
  | { readonly status: "unavailable" }
  | { readonly status: "default"; readonly source: Source; readonly value?: T }
  | { readonly status: "resolved"; readonly source: Source; readonly value: T };

function PreviewRow<T>({ label, field, display }: {
  readonly label: string;
  readonly field: PreviewField<T>;
  readonly display: (value: T) => string | number;
}): JSX.Element {
  if (field.status === "unavailable") return <DetailRow k={label}>Unavailable</DetailRow>;
  return (
    <DetailRow k={label}>
      {field.value !== undefined && <><span>{display(field.value)}</span>{" · "}</>}
      <small>{SOURCE_LABELS[field.source]}</small>
    </DetailRow>
  );
}

function PreviewRows({ config }: { readonly config: Configuration }): JSX.Element {
  const { agent, provider, model, standingRules, taskInstructions } = config;
  return (
    <>
      <DetailSection label="Execution">
        <PreviewRow label="Agent" field={agent} display={(value) => value.name} />
        <PreviewRow label="Execution provider" field={provider} display={(value) => `${value.name} (${value.provider})`} />
        <PreviewRow label="Model" field={model} display={(value) => value} />
        <PreviewRow label="Standing rules" field={standingRules} display={(value) => value.label} />
        <PreviewRow label="Task instructions" field={taskInstructions} display={(value) => value.label} />
      </DetailSection>
      {config.projectType === "coding" ? (
        <DetailSection label="Retries">
          <PreviewRow label="Retry instructions (later cycles)" field={config.retry.instructions} display={(value) => value.label} />
          <PreviewRow label="Max agent cycles" field={config.retry.limits} display={(value) => value.maxAgentCycles} />
          <PreviewRow label="Max retry attempts" field={config.retry.limits} display={(value) => value.maxRetryAttempts} />
          <PreviewRow label="Retry on CI failure" field={config.retry.reactToCiFailures} display={(value) => value ? "On" : "Off"} />
        </DetailSection>
      ) : (
        <DetailSection label="Review behavior">
          <PreviewRow label="Review strategy" field={config.review.strategy} display={(value) => STRATEGY_LABELS[value]} />
          <PreviewRow label="Review depth" field={config.review.depth} display={(value) => value === "deep" ? "Deep" : "Standard"} />
        </DetailSection>
      )}
    </>
  );
}

type PreviewState =
  | { readonly status: "loading" | "unavailable" | "error" }
  | { readonly status: "ready"; readonly config: Configuration; readonly diagnostics: EffectiveProjectConfigurationResponse["diagnostics"] };

export function EffectiveProjectConfiguration({ projectId, updatedAt, onChanged, editSetting, onNavigate }: {
  readonly projectId: string;
  readonly updatedAt?: string | undefined;
  readonly onChanged?: (() => void) | undefined;
  readonly editSetting: (setting: ProjectSettingFocus, label: string) => JSX.Element | null;
  readonly onNavigate: ((route: ConfigRoute) => void) | undefined;
}): JSX.Element {
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [preview, setPreview] = useState<PreviewState>({ status: "loading" });

  useEffect(() => {
    const request = new AbortController();
    void api.get<EffectiveProjectConfigurationResponse>(
      `/api/admin/projects/${encodeURIComponent(projectId)}/effective-configuration`, { signal: request.signal },
    ).then(({ effectiveConfiguration, diagnostics }) => {
      if (request.signal.aborted) return;
      setPreview(effectiveConfiguration?.projectId === projectId
        ? { status: "ready", config: effectiveConfiguration, diagnostics }
        : { status: "error" });
    }).catch((error: unknown) => {
      if (request.signal.aborted) return;
      const denied = error instanceof ApiError && [401, 403, 404].includes(error.status);
      setPreview({ status: denied ? "unavailable" : "error" });
    });
    return () => request.abort();
  }, [projectId, updatedAt, attempt]);

  return (
    <>
      <section className="project-effective-preview" aria-labelledby={headingId}>
        <h2 id={headingId} ref={headingRef} tabIndex={-1}>What will run</h2>
        <p>Based on saved settings. Dependencies that can’t be resolved or viewed are marked unavailable.</p>
        {preview.status === "loading" && <p role="status">Loading execution preview…</p>}
        {preview.status === "unavailable" && <p role="status" aria-label="Preview unavailable">Execution preview unavailable.</p>}
        {preview.status === "error" && (
          <>
            <p role="alert">Could not load the execution preview.</p>
            <button type="button" className="btn ghost" onClick={() => {
              headingRef.current?.focus();
              setPreview({ status: "loading" });
              setAttempt((current) => current + 1);
            }}>Retry preview</button>
          </>
        )}
        {preview.status === "ready" && (
          <>
            <PreviewRows config={preview.config} />
            <ProjectTaskInstructions projectId={projectId} onChanged={() => {
              setAttempt((current) => current + 1);
              onChanged?.();
            }} />
          </>
        )}
      </section>
      {preview.status === "ready" && Array.isArray(preview.diagnostics) && (
        <ProjectConfigurationDiagnostics
          diagnostics={preview.diagnostics}
          agentId={preview.config.agent.status === "resolved" ? preview.config.agent.value.id : undefined}
          editSetting={editSetting}
          onNavigate={onNavigate}
        />
      )}
    </>
  );
}
