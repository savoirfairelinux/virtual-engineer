import { useId, useRef, useState, type ReactElement } from "react";
import type { ApiAgent, ApiIntegration, ApiProject, ApiPrompt } from "../../types.ts";
import { CONFIG_SECTION_PERMISSIONS, type Can } from "./configPermissions.ts";
import { formatConfigHash, type ConfigRoute, type ConfigSectionId } from "./configRouting.ts";
import { matchesSearch } from "./listFilters.ts";
import { promptLabel } from "./promptLabel.ts";
import "./SettingsSearch.css";

interface SearchSection {
  readonly id: ConfigSectionId;
  readonly label: string;
  readonly sub: string;
}

interface SearchEntry {
  readonly route: ConfigRoute;
  readonly label: string;
  readonly description: string;
  readonly keywords?: string;
}

interface SettingsSearchProps {
  readonly sections: readonly SearchSection[];
  readonly projects: readonly ApiProject[];
  readonly agents: readonly ApiAgent[];
  readonly prompts: readonly ApiPrompt[];
  readonly integrations: readonly ApiIntegration[];
  readonly can: Can;
  readonly navigate: (route: ConfigRoute) => boolean;
}

const SECTION_KEYWORDS: Partial<Record<ConfigSectionId, string>> = {
  system: "Polling interval, max agent cycles, retry attempts, ticket-close retries and agent timeout",
  projects: "Repositories, target branch, review branch filters and workflows",
  agents: "Models, concurrency, system and instructions prompts",
  prompts: "System and instructions prompt templates",
  integrations: "Provider connections and webhooks",
};

function findSettings(props: SettingsSearchProps, query: string): SearchEntry[] {
  const entries: SearchEntry[] = props.sections.map(({ id, label, sub }) => ({
    route: { section: id, mode: "list" },
    label,
    description: SECTION_KEYWORDS[id] ?? sub,
  }));

  function addEntities<T extends { readonly id: string; readonly ownerUserId?: string | null }>(
    section: "projects" | "agents" | "prompts" | "integrations",
    items: readonly T[],
    label: (item: T, readable: readonly T[]) => string,
  ): void {
    const destination = props.sections.find(({ id }) => id === section);
    if (!destination) return;
    const readable = items.filter((item) =>
      props.can(CONFIG_SECTION_PERMISSIONS[section], item.id, item.ownerUserId ?? null),
    );
    for (const item of readable) {
      entries.push({
        route: { section, mode: "detail", id: item.id },
        label: label(item, readable),
        description: destination.label,
        ...(section === "integrations" ? { keywords: "connection" } : {}),
      });
    }
  }

  addEntities("projects", props.projects, (project) => project.name);
  addEntities("agents", props.agents, (agent) => agent.name);
  addEntities("prompts", props.prompts, promptLabel);
  addEntities("integrations", props.integrations, (integration) => integration.name);
  return entries.filter((entry) => matchesSearch(query, [entry.label, entry.description, entry.keywords]));
}

export function SettingsSearch(props: SettingsSearchProps): ReactElement {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const searching = query.trim().length > 0;
  const results = searching ? findSettings(props, query) : [];

  function clearSearch(): void {
    setQuery("");
    inputRef.current?.focus();
  }

  function openResult(route: ConfigRoute): void {
    if (props.navigate(route)) clearSearch();
  }

  return (
    <form
      className="settings-search"
      role="search"
      aria-label="Configuration settings"
      onSubmit={(event) => {
        event.preventDefault();
        const first = results[0];
        if (first) openResult(first.route);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !query || event.nativeEvent.isComposing) return;
        event.preventDefault();
        clearSearch();
      }}
    >
      <label htmlFor={inputId}>Search settings</label>
      <input
        id={inputId}
        ref={inputRef}
        type="search"
        autoComplete="off"
        placeholder="Try retry, branch, or a project name"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="settings-search-status" role="status">
        {searching && (results.length === 0 ? "No settings found." : `${results.length} ${results.length === 1 ? "result" : "results"}`)}
      </div>
      {results.length > 0 && (
        <ul className="settings-search-results" role="list" aria-label="Settings search results">
          {results.map(({ route, label, description }) => {
            const href = formatConfigHash(route);
            return (
              <li key={href}>
                <a href={href} onClick={(event) => {
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  openResult(route);
                }}>
                  <strong>{label}</strong>
                  <span>{description}</span>
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </form>
  );
}
