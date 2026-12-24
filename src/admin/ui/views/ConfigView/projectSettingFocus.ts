const PROJECT_SETTINGS = [
  "agent", "ticket-source", "push-targets", "review-source", "ci-failures", "post-clone",
] as const;

export type ProjectSettingFocus = typeof PROJECT_SETTINGS[number];

export function parseProjectSettingFocus(query: string): ProjectSettingFocus | undefined {
  const value = new URLSearchParams(query).get("focus");
  return PROJECT_SETTINGS.find((setting) => setting === value);
}

export function focusProjectSetting(form: HTMLElement, setting: ProjectSettingFocus): void {
  const field = form.querySelector<HTMLElement>(`[data-project-setting="${setting}"]:not([disabled])`);
  if (!field) return;
  for (let disclosure = field.closest("details"); disclosure; disclosure = disclosure.parentElement?.closest("details") ?? null) {
    disclosure.open = true;
  }
  field.focus();
}
