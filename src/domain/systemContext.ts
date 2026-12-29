import type { ReviewSystemContextConfig } from "../interfaces.js";

/** Most repositories cloned as system context for one review. */
export const MAX_SYSTEM_REPOS = 50;

const SAFE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/** Repository keys usable as workspace sub-paths: `/`-separated safe segments, no `.`/`..`. */
export function isValidSystemRepoKey(repoKey: string): boolean {
  const segments = repoKey.split("/");
  return segments.length > 0 && segments.every((segment) => SAFE_SEGMENT.test(segment));
}

/** Trim keys, drop blanks, invalid keys and duplicates while keeping the order. */
export function normalizeSystemRepoKeys(repos: readonly string[]): string[] {
  const normalized: string[] = [];
  for (const repo of repos) {
    const key = repo.trim();
    if (key.length > 0 && isValidSystemRepoKey(key) && !normalized.includes(key)) normalized.push(key);
  }
  return normalized;
}

export function normalizeSystemContextConfig(value: unknown): ReviewSystemContextConfig | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const list = (key: string): string[] => normalizeSystemRepoKeys(
    Array.isArray(record[key]) ? (record[key] as unknown[]).filter((item): item is string => typeof item === "string") : [],
  );
  return { enabled: record["enabled"] === true, include: list("include"), exclude: list("exclude") };
}
