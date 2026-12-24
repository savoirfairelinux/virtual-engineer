import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../../components/Icon.tsx";
import type { ApiIntegration, ApiAgent, ApiProject, ApiPrompt, ApiOAuthApp, ApiConfig, ApiPlugin, ApiStatus } from "../../types.ts";
import { ConfigPageSurface } from "./ConfigPageSurface.tsx";
import {
  formatConfigHash,
  parseConfigHash,
  type ConfigRoute,
  type ConfigSectionId,
} from "./configRouting.ts";
import { canAccessConfigRoute, canAccessConfigSection } from "./configPermissions.ts";
import { EMPTY_LIST_FILTER, type ListFilterState } from "./listFilters.ts";

/* ─── Local sub-component imports ─────────────────────────────────────── */
import { ConfigOverview }       from "./ConfigOverview.tsx";
import { SettingsSearch }       from "./SettingsSearch.tsx";
import { IntegrationsSection }  from "./IntegrationsSection.tsx";
import { AgentsSection }        from "./AgentsSection.tsx";
import { ProjectsSection }      from "./ProjectsSection.tsx";
import { PromptsSection }       from "./PromptsSection.tsx";
import { SystemSection }        from "./SystemSection.tsx";
import { UsersSection }         from "./UsersSection.tsx";
import { GroupsSection }        from "./GroupsSection.tsx";
import { PoliciesSection }      from "./PoliciesSection.tsx";
import { AuditSection }         from "./AuditSection.tsx";
import { ExportsSection }       from "./ExportsSection.tsx";
import { RuntimePoliciesSection } from "./RuntimePoliciesSection.tsx";
import { McpServersSection } from "./McpServersSection.tsx";
import { DenialsSection }       from "./DenialsSection.tsx";
import { AuthSourcesSection }   from "./AuthSourcesSection.tsx";
import { makeHasPermission, useCurrentUser } from "../../authContext.tsx";

/* ─── Nav items ────────────────────────────────────────────────────────── */
const CONFIG_NAV = [
  { id: "overview",      label: "Overview",         sub: "Summary",           icon: "grid" },
  { id: "integrations",  label: "Integrations",     sub: "Providers",         icon: "server" },
  { id: "agents",        label: "Agents Library",   sub: "Reusable agents",   icon: "spark" },
  { id: "projects",      label: "Projects",         sub: "Execution units",   icon: "box" },
  { id: "prompts",       label: "Prompts",          sub: "System & custom",   icon: "edit" },
  { id: "runtime-policies", label: "Runtime Policies", sub: "Sandbox governance", icon: "layers" },
  { id: "mcp-servers",   label: "MCP Servers",      sub: "Agent tools",       icon: "link" },
  { id: "denials",       label: "Policy Denials",   sub: "Audit log",         icon: "alert" },
  { id: "auth-sources",  label: "Authentication",   sub: "LDAP directories",  icon: "link" },
  { id: "users",         label: "Users",            sub: "Accounts & roles",  icon: "user" },
  { id: "groups",        label: "Groups",           sub: "User collections",  icon: "layers" },
  { id: "policies",      label: "Policies",         sub: "Access control",    icon: "config" },
  { id: "audit",         label: "Audit",            sub: "Change history",    icon: "clock" },
  { id: "exports",       label: "Exports",          sub: "CSV downloads",     icon: "file" },
  { id: "system",        label: "System Settings",  sub: "Runtime settings",  icon: "config" },
] as const;

type ConfigNavItem = typeof CONFIG_NAV[number];

const CONFIG_GROUPS: ReadonlyArray<{
  id: string;
  label: string;
  sections: readonly ConfigSectionId[];
}> = [
  {
    id: "projects",
    label: "Project workflows",
    sections: ["projects"],
  },
  {
    id: "connections",
    label: "Connections",
    sections: ["integrations"],
  },
  {
    id: "library",
    label: "Library",
    sections: ["agents", "prompts"],
  },
  {
    id: "runtime",
    label: "Runtime safety",
    sections: ["runtime-policies", "mcp-servers", "denials"],
  },
  {
    id: "access",
    label: "Access control",
    sections: ["auth-sources", "users", "groups", "policies"],
  },
  {
    id: "operations",
    label: "Operations & audit",
    sections: ["audit", "exports", "system"],
  },
];

export interface ConfigViewData {
  integrations: ApiIntegration[];
  plugins: ApiPlugin[];
  agents: ApiAgent[];
  projects: ApiProject[];
  prompts: ApiPrompt[];
  oauthApps: ApiOAuthApp[];
  config: ApiConfig["config"] | null;
  status: ApiStatus | null;
  onRefresh: () => void;
  onSectionChange?: ((section: ConfigSectionId) => void) | undefined;
  onNavigationGuardChange?: ((guard: (() => boolean) | null) => void) | undefined;
}

export interface ConfigSectionRouting {
  route: ConfigRoute;
  navigate: (route: ConfigRoute) => void;
  markClean: () => void;
  setDirty: (dirty: boolean) => void;
  listFilter: ListFilterState;
  onListFilterChange: (next: ListFilterState) => void;
}

export type ConfigSectionProps = ConfigViewData & ConfigSectionRouting;

export function ConfigView(props: ConfigViewData) {
  const { onNavigationGuardChange, onSectionChange } = props;
  const { can, user, isAdmin } = useCurrentUser();
  const hasPermission = useMemo(() => makeHasPermission(user), [user]);
  const visibleNav = CONFIG_NAV.filter((item) => canAccessConfigSection(hasPermission, item.id));
  const visibleNavById = useMemo<ReadonlyMap<ConfigSectionId, ConfigNavItem>>(
    () => new Map<ConfigSectionId, ConfigNavItem>(visibleNav.map((item) => [item.id, item])),
    [visibleNav],
  );
  const visibleGroups = useMemo(() => CONFIG_GROUPS.map((group) => ({
    ...group,
    items: group.sections.flatMap((section) => {
      const item: ConfigNavItem | undefined = visibleNavById.get(section);
      return item ? [item] : [];
    }),
  })).filter((group) => group.items.length > 0), [visibleNavById]);

  const [route, setRoute] = useState<ConfigRoute>(() => parseConfigHash(window.location.hash));
  const [isDirty, setIsDirty] = useState(false);
  const [listFilters, setListFilters] = useState<Partial<Record<ConfigSectionId, ListFilterState>>>({});
  const routeRef = useRef(route);
  const dirtyRef = useRef(isDirty);
  const historyIndexRef = useRef(0);
  const restoringHistoryRef = useRef(false);

  const commitRoute = useCallback((nextRoute: ConfigRoute) => {
    routeRef.current = nextRoute;
    dirtyRef.current = false;
    setIsDirty(false);
    setRoute(nextRoute);
  }, []);

  const confirmDiscard = useCallback((restoreUrl = true): boolean => {
    if (!dirtyRef.current) return true;
    if (!window.confirm("Discard unsaved changes?")) {
      if (restoreUrl) {
        window.history.replaceState(
          { ...window.history.state, veConfigIndex: historyIndexRef.current },
          "",
          formatConfigHash(routeRef.current),
        );
      }
      return false;
    }
    dirtyRef.current = false;
    setIsDirty(false);
    return true;
  }, []);

  useEffect(() => {
    const existingIndex = typeof window.history.state?.veConfigIndex === "number"
      ? window.history.state.veConfigIndex as number
      : 0;
    historyIndexRef.current = existingIndex;
    window.history.replaceState({ ...window.history.state, veConfigIndex: existingIndex }, "", window.location.href);

    const onPopState = (event: PopStateEvent) => {
      if (restoringHistoryRef.current) {
        restoringHistoryRef.current = false;
        return;
      }
      const nextRoute = parseConfigHash(window.location.hash);
      const nextIndex = typeof event.state?.veConfigIndex === "number"
        ? event.state.veConfigIndex as number
        : historyIndexRef.current - 1;
      if (!confirmDiscard(false)) {
        const delta = historyIndexRef.current - nextIndex;
        if (delta === 0) {
          window.history.replaceState(
            { ...window.history.state, veConfigIndex: historyIndexRef.current },
            "",
            formatConfigHash(routeRef.current),
          );
        } else {
          restoringHistoryRef.current = true;
          window.history.go(delta);
        }
        return;
      }
      historyIndexRef.current = nextIndex;
      commitRoute(nextRoute);
    };

    const onHashChange = () => {
      if (restoringHistoryRef.current || !window.location.hash.startsWith("#config")) return;
      const nextRoute = parseConfigHash(window.location.hash);
      if (formatConfigHash(nextRoute) === formatConfigHash(routeRef.current)) return;
      if (!confirmDiscard()) return;
      historyIndexRef.current += 1;
      window.history.replaceState(
        { ...window.history.state, veConfigIndex: historyIndexRef.current },
        "",
        window.location.href,
      );
      commitRoute(nextRoute);
    };

    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", onHashChange);
    };
  }, [commitRoute, confirmDiscard]);

  useEffect(() => {
    onNavigationGuardChange?.(confirmDiscard);
    return () => onNavigationGuardChange?.(null);
  }, [confirmDiscard, onNavigationGuardChange]);

  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isDirty]);

  useEffect(() => {
    routeRef.current = route;
  }, [route]);

  useEffect(() => {
    dirtyRef.current = isDirty;
  }, [isDirty]);

  const effectiveRoute = useMemo<ConfigRoute>(() => {
    if (visibleNavById.has(route.section) && canAccessConfigRoute(can, hasPermission, route, isAdmin)) return route;
    return { section: visibleNav[0]?.id ?? "overview", mode: "list" };
  }, [can, hasPermission, isAdmin, route, visibleNav, visibleNavById]);

  const effectiveSec = effectiveRoute.section;
  const isFormRoute = ["create", "edit", "copy", "password"].includes(effectiveRoute.mode);
  const isLibrary = effectiveSec === "agents" || effectiveSec === "prompts";

  useEffect(() => {
    onSectionChange?.(effectiveSec);
  }, [effectiveSec, onSectionChange]);

  const navigate = useCallback((nextRoute: ConfigRoute) => {
    if (!confirmDiscard()) return false;
    commitRoute(nextRoute);
    const nextHash = formatConfigHash(nextRoute);
    if (window.location.hash !== nextHash) {
      historyIndexRef.current += 1;
      window.history.pushState(
        { ...window.history.state, veConfigIndex: historyIndexRef.current },
        "",
        nextHash,
      );
    }
    return true;
  }, [commitRoute, confirmDiscard]);

  const markClean = useCallback(() => {
    dirtyRef.current = false;
    setIsDirty(false);
  }, []);

  const setDirty = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
    setIsDirty(dirty);
  }, []);

  const onListFilterChange = useCallback((next: ListFilterState) => {
    setListFilters((current) => ({ ...current, [effectiveSec]: next }));
  }, [effectiveSec]);

  function handleSectionChange(id: ConfigSectionId) {
    navigate({ section: id, mode: "list" });
  }

  const renderNavItem = (item: ConfigNavItem) => {
    const active = effectiveSec === item.id;
    return (
      <button
        key={item.id}
        data-tour={`config-nav-${item.id}`}
        aria-current={active ? "page" : undefined}
        onClick={() => handleSectionChange(item.id)}
        style={{
          display: "flex", alignItems: "center", gap: "11px", padding: "9px 10px",
          borderRadius: "var(--radius-sm)",
          border: `1px solid ${active ? "var(--border-soft)" : "transparent"}`,
          background: active ? "var(--panel-2)" : "transparent",
          cursor: "pointer", textAlign: "left", width: "100%", color: "inherit",
          transition: "background 0.12s var(--ease)",
        }}
        onMouseEnter={(event) => { if (!active) event.currentTarget.style.background = "color-mix(in oklab,var(--panel-2) 55%, transparent)"; }}
        onMouseLeave={(event) => { if (!active) event.currentTarget.style.background = "transparent"; }}
      >
        <Icon name={item.icon} size={16} style={{ color: active ? "var(--accent-strong)" : "var(--text-faint)" }} />
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: "13px", fontWeight: active ? 600 : 500, color: active ? "var(--text)" : "var(--text-dim)" }}>
            {item.label}
          </div>
          <div style={{ fontSize: "10.5px", color: "var(--text-ghost)" }}>{item.sub}</div>
        </div>
      </button>
    );
  };

  const routedProps: ConfigSectionProps = {
    ...props,
    route: effectiveRoute,
    navigate,
    markClean,
    setDirty,
    listFilter: listFilters[effectiveSec] ?? EMPTY_LIST_FILTER,
    onListFilterChange,
  };

  useEffect(() => {
    const heading = document.querySelector<HTMLElement>(".config-main h1");
    if (!heading) return;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }, [effectiveRoute]);

  const content = (
    <>
      {effectiveSec === "overview"     && <ConfigOverview {...props} />}
      {effectiveSec === "integrations" && <IntegrationsSection {...routedProps} />}
      {effectiveSec === "agents"       && <AgentsSection {...routedProps} />}
      {effectiveSec === "projects"     && <ProjectsSection {...routedProps} />}
      {effectiveSec === "prompts"      && <PromptsSection {...routedProps} />}
      {effectiveSec === "runtime-policies" && <RuntimePoliciesSection onDirtyChange={setDirty} />}
      {effectiveSec === "mcp-servers" && <McpServersSection onDirtyChange={setDirty} />}
      {effectiveSec === "denials"      && <DenialsSection />}
      {effectiveSec === "auth-sources" && <AuthSourcesSection />}
      {effectiveSec === "users"        && <UsersSection {...routedProps} />}
      {effectiveSec === "groups"       && <GroupsSection {...routedProps} />}
      {effectiveSec === "policies"     && <PoliciesSection {...routedProps} />}
      {effectiveSec === "audit" && effectiveRoute.mode === "list" && (
        <AuditSection onExport={() => navigate({ section: "exports", mode: "audit" })} />
      )}
      {effectiveSec === "exports" && <ExportsSection route={effectiveRoute} onNavigate={navigate} projects={props.projects} />}
      {effectiveSec === "system"       && <SystemSection config={props.config} status={props.status} onRefresh={props.onRefresh} onDirtyChange={routedProps.setDirty} />}
    </>
  );

  return (
    <div className="config-view">
      {/* sidebar nav */}
      <aside className="config-nav" aria-label="Configuration sections">
        <div className="eyebrow" style={{ padding: "0 8px", marginBottom: "4px" }}>Admin</div>
        <div style={{ padding: "0 8px 16px", fontSize: "16px", fontWeight: 600 }}>Configuration</div>
        {visibleNavById.get("overview") && (
          <div className="config-nav-overview">
            {renderNavItem(visibleNavById.get("overview")!)}
          </div>
        )}
        <div className="config-nav-groups">
          {visibleGroups.map((group) => (
            <section className="config-nav-group" key={group.id} aria-labelledby={`config-nav-group-${group.id}`}>
              <h2 className="config-nav-group-title" id={`config-nav-group-${group.id}`}>{group.label}</h2>
              <div className="config-nav-items">{group.items.map(renderNavItem)}</div>
            </section>
          ))}
        </div>
      </aside>

      {/* main content */}
      <main className="config-main">
        <SettingsSearch sections={visibleNav} can={can} navigate={navigate}
          projects={props.projects} agents={props.agents} prompts={props.prompts} integrations={props.integrations} />
        <div
          key={isLibrary ? effectiveSec : `${effectiveSec}:${effectiveRoute.mode}`}
          className="config-content fade-up"
          onChangeCapture={(event) => {
            if (event.target instanceof Element && event.target.closest("[data-config-ignore-dirty]")) return;
            if (isFormRoute) setDirty(true);
          }}
          onInputCapture={(event) => {
            if (event.target instanceof Element && event.target.closest("[data-config-ignore-dirty]")) return;
            if (isFormRoute) setDirty(true);
          }}
          onClickCapture={(event) => {
            if (!isFormRoute) return;
            const target = event.target;
            if (target instanceof Element && target.closest("[data-config-dirty]")) setDirty(true);
          }}
        >
          <ConfigPageSurface isPage={effectiveRoute.mode !== "list"}>{content}</ConfigPageSurface>
        </div>
      </main>
    </div>
  );
}
