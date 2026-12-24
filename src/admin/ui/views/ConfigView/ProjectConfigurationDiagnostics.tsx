import { useId, type JSX } from "react";
import type { ProjectConfigurationDiagnostic } from "../../../projectConfigurationDiagnostics.js";
import { formatConfigHash, type ConfigRoute } from "./configRouting.ts";
import type { ProjectSettingFocus } from "./projectSettingFocus.ts";

const TARGET_LABELS = {
  agent: "Agent",
  "execution-integration": "Execution integration",
  "review-strategy": "Review strategy",
  "standing-rules": "Standing rules",
  "task-instructions": "Task instructions",
  "retry-instructions": "Retry instructions",
  "ticket-source": "Ticket source",
  "push-targets": "Push targets",
  "review-source": "Review source",
} satisfies Record<ProjectConfigurationDiagnostic["target"], string>;

type EditSetting = (setting: ProjectSettingFocus, label: string) => JSX.Element | null;

function message(diagnostic: ProjectConfigurationDiagnostic): string {
  const label = TARGET_LABELS[diagnostic.target];
  if (diagnostic.issue === "unavailable") {
    return `${label} could not be checked. The saved dependency may be unavailable or not visible to you.`;
  }
  if ("source" in diagnostic) {
    const source = diagnostic.source === "agent" ? "agent" : "saved project override";
    const reason = { missing: "references a prompt that was not found", unlinked: "does not select a prompt",
      "wrong-type": "selects the wrong prompt type" }[diagnostic.issue];
    return `${label}: the ${source} ${reason}.${diagnostic.source === "project_override"
      ? " Ask a project maintainer to correct or remove the override." : ""}`;
  }
  switch (diagnostic.issue) {
    case "missing":
      if (diagnostic.target === "push-targets") return "No push targets are configured.";
      if (diagnostic.target === "agent" || diagnostic.target === "execution-integration") return `${label} was not found.`;
      return `${label} is not configured.`;
    case "disabled": return `${label} is disabled.`;
    case "wrong-type": return "The saved agent is for a different project type.";
    case "unsupported": return diagnostic.target === "review-strategy"
      ? "The execution integration does not support the saved review strategy."
      : "The linked integration does not support agent execution.";
    case "unlinked": return "The saved agent has no execution integration linked.";
    case "invalid": return "The saved review settings are invalid.";
    case "integration-missing": return `${label} references an integration that was not found.`;
    case "integration-disabled": return `${label} uses a disabled integration.`;
    case "integration-unsupported": return `${label} uses an integration that does not support this binding.`;
    case "missing-project-key": return "Ticket source has no ticket project selected.";
    case "missing-repositories": return "Review source has no repositories selected.";
  }
}

export function ProjectConfigurationDiagnostics({ diagnostics, agentId, editSetting, onNavigate }: {
  readonly diagnostics: readonly ProjectConfigurationDiagnostic[];
  readonly agentId: string | undefined;
  readonly editSetting: EditSetting;
  readonly onNavigate: ((route: ConfigRoute) => void) | undefined;
}): JSX.Element {
  const headingId = useId();

  function action(diagnostic: ProjectConfigurationDiagnostic): JSX.Element | null {
    if (diagnostic.issue === "unavailable") return null;
    switch (diagnostic.target) {
      case "agent": return editSetting("agent", "Edit agent selection");
      case "ticket-source": return editSetting("ticket-source", "Edit ticket source");
      case "push-targets": return editSetting("push-targets", "Edit push targets");
      case "review-source": return editSetting("review-source", "Edit review source");
    }
    if (!agentId || ("source" in diagnostic && diagnostic.source === "project_override")) return null;
    const route = { section: "agents", mode: "detail", id: agentId } as const;
    return (
      <a className="btn ghost sm project-setting-edit" href={formatConfigHash(route)} onClick={(event) => {
        if (!onNavigate || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onNavigate(route);
      }}>Open agent settings</a>
    );
  }

  return (
    <section className="project-effective-preview" aria-labelledby={headingId}>
      <h2 id={headingId}>Configuration diagnostics</h2>
      <p>Checks saved settings only. This does not test provider connectivity or verify that a run will succeed.</p>
      {diagnostics.length === 0 ? <p>No issues found in the saved settings checked.</p> : (
        <ul>
          {diagnostics.map((diagnostic) => (
            <li key={`${diagnostic.target}:${diagnostic.issue}`}>{message(diagnostic)} {action(diagnostic)}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
