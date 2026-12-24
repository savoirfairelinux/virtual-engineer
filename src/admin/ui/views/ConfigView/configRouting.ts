import { parseProjectSettingFocus, type ProjectSettingFocus } from "./projectSettingFocus.ts";

export const CONFIG_SECTIONS = [
  "overview",
  "integrations",
  "oauth",
  "agents",
  "projects",
  "prompts",
  "runtime-policies",
  "mcp-servers",
  "denials",
  "auth-sources",
  "users",
  "groups",
  "policies",
  "audit",
  "exports",
  "system",
] as const;

export type ConfigSectionId = typeof CONFIG_SECTIONS[number];

type ConfigEntitySection = Exclude<ConfigSectionId, "overview" | "audit" | "exports" | "system" | "denials" | "auth-sources">;
type ConfigStandardEntitySection = Exclude<ConfigEntitySection, "oauth">;

export type ConfigRoute =
  | { section: ConfigSectionId; mode: "list" }
  | { section: "exports"; mode: "analytics" | "audit" }
  | { section: ConfigEntitySection; mode: "create" }
  | { section: ConfigStandardEntitySection; mode: "detail"; id: string }
  | { section: Exclude<ConfigStandardEntitySection, "projects">; mode: "edit"; id: string }
  | { section: "projects"; mode: "edit"; id: string; focus?: ProjectSettingFocus }
  | { section: "projects"; mode: "statistics"; id: string }
  | { section: "projects"; mode: "copy"; id: string }
  | { section: "prompts"; mode: "copy"; id: string }
  | { section: "users"; mode: "password" | "link"; id: string }
  | { section: "oauth"; mode: "detail"; provider: string; baseUrl: string };

const DEFAULT_ROUTE: ConfigRoute = { section: "overview", mode: "list" };
const ENTITY_SECTIONS = new Set<ConfigSectionId>([
  "integrations",
  "oauth",
  "agents",
  "projects",
  "prompts",
  "users",
  "groups",
  "policies",
]);

function isConfigSection(value: string): value is ConfigSectionId {
  return CONFIG_SECTIONS.some((section) => section === value);
}

function decodeSegment(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

export function parseConfigHash(hash: string): ConfigRoute {
  const segments = hash.replace(/^#/, "").split("/");
  if (segments[0] !== "config") return DEFAULT_ROUTE;

  const rawSection = segments[1] ?? "overview";
  if (!isConfigSection(rawSection)) return DEFAULT_ROUTE;
  if (segments.length === 2) return { section: rawSection, mode: "list" };
  if (rawSection === "audit" && segments.length === 3 && segments[2] === "export") {
    return { section: "exports", mode: "audit" };
  }
  if (rawSection === "exports" && segments.length === 3 && (segments[2] === "analytics" || segments[2] === "audit")) {
    return { section: "exports", mode: segments[2] };
  }
  if (!ENTITY_SECTIONS.has(rawSection)) return DEFAULT_ROUTE;

  if (segments.length === 3 && segments[2] === "new") {
    return { section: rawSection as ConfigEntitySection, mode: "create" };
  }

  if (rawSection === "oauth") {
    if (segments.length !== 4) return DEFAULT_ROUTE;
    const provider = decodeSegment(segments[2] ?? "");
    const baseUrl = decodeSegment(segments[3] ?? "");
    return provider && baseUrl
      ? { section: "oauth", mode: "detail", provider, baseUrl }
      : DEFAULT_ROUTE;
  }

  const id = decodeSegment(segments[2] ?? "");
  if (!id) return DEFAULT_ROUTE;
  if (rawSection === "projects" && segments.length === 4 && segments[3] === "statistics") {
    return { section: "projects", mode: "statistics", id };
  }
  if (segments.length === 3) {
    return { section: rawSection as ConfigStandardEntitySection, mode: "detail", id };
  }
  if (segments.length !== 4) return DEFAULT_ROUTE;
  if ((rawSection === "prompts" || rawSection === "projects") && segments[3] === "copy") {
    return { section: rawSection, mode: "copy", id };
  }
  if (rawSection === "projects") {
    const suffix = segments[3] ?? "";
    if (suffix === "edit" || suffix.startsWith("edit?")) {
      const focus = parseProjectSettingFocus(suffix.slice("edit?".length));
      return { section: rawSection, mode: "edit", id, ...(focus ? { focus } : {}) };
    }
  } else if (segments[3] === "edit") {
    return { section: rawSection as Exclude<ConfigStandardEntitySection, "projects">, mode: "edit", id };
  }
  if (rawSection === "users" && (segments[3] === "password" || segments[3] === "link")) {
    return { section: "users", mode: segments[3], id };
  }
  return DEFAULT_ROUTE;
}

export function formatConfigHash(route: ConfigRoute): string {
  const root = `#config/${route.section}`;
  if (route.mode === "list") return root;
  if (route.section === "exports") return `${root}/${route.mode}`;
  if (route.mode === "create") return `${root}/new`;
  if (route.section === "oauth") {
    return `${root}/${encodeURIComponent(route.provider)}/${encodeURIComponent(route.baseUrl)}`;
  }

  const itemRoot = `${root}/${encodeURIComponent(route.id)}`;
  if (route.mode === "detail") return itemRoot;
  if (route.mode === "statistics") return `${itemRoot}/statistics`;
  if (route.section === "projects" && route.mode === "edit" && route.focus) {
    return `${itemRoot}/edit?focus=${route.focus}`;
  }
  return `${itemRoot}/${route.mode}`;
}
