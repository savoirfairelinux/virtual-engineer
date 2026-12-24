import type { ApiPrompt } from "../../types.ts";

export function promptLabel(prompt: ApiPrompt, prompts: readonly ApiPrompt[]): string {
  if (!prompts.some(candidate => candidate.id !== prompt.id && candidate.label === prompt.label)) {
    return prompt.label;
  }
  return `${prompt.label} (${prompt.builtin ? "built-in" : prompt.id})`;
}

export function promptCopyLabel(source: ApiPrompt, prompts: readonly ApiPrompt[]): string {
  const labels = new Set(prompts.map((prompt) => prompt.label.trim().toLowerCase()));
  const base = source.label.trim();
  let label = `${base} (copy)`;
  for (let index = 2; labels.has(label.toLowerCase()); index++) {
    label = `${base} (copy ${index})`;
  }
  return label;
}