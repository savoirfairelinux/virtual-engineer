export type BindingDiagnosticTarget = "ticket-source" | "push-targets" | "review-source";
export type PromptDiagnosticTarget = "standing-rules" | "task-instructions" | "retry-instructions";
export type PromptDiagnosticSource = "agent" | "project_override";

export type ProjectConfigurationDiagnostic =
  | { readonly target: "agent"; readonly issue: "missing" | "disabled" | "wrong-type" }
  | { readonly target: "execution-integration"; readonly issue: "unlinked" | "missing" | "disabled" | "unsupported" }
  | { readonly target: "review-strategy"; readonly issue: "invalid" | "unsupported" }
  | { readonly target: PromptDiagnosticTarget; readonly issue: "unlinked" | "missing" | "wrong-type"; readonly source: PromptDiagnosticSource }
  | { readonly target: BindingDiagnosticTarget; readonly issue: "missing" | "integration-missing" | "integration-disabled" | "integration-unsupported" }
  | { readonly target: "ticket-source"; readonly issue: "missing-project-key" }
  | { readonly target: "review-source"; readonly issue: "missing-repositories" }
  | { readonly target: "agent" | "execution-integration" | PromptDiagnosticTarget | BindingDiagnosticTarget; readonly issue: "unavailable" };
