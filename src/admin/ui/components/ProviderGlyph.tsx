import { useEffect, useState } from "react";

/* ─── Brand SVG map (resolved at build time by Vite) ───────────────────── */

const BRAND_SVG_FILES = import.meta.glob("../icons/brands/*.svg", {
  eager: true,
  import: "default",
}) as Record<string, string>;

const BRAND_SVG_URLS: Record<string, string> = Object.fromEntries(
  Object.entries(BRAND_SVG_FILES).map(([filePath, src]) => {
    const name = (filePath.split("/").pop() ?? "fallback.svg").replace(/\.svg$/, "");
    return [name, src];
  })
);

/** Full-colour square marks shared with the landing page; drawn on a light tile in both themes. */
const MARK_SVG_FILES = import.meta.glob("../icons/marks/*.svg", {
  eager: true,
  import: "default",
}) as Record<string, string>;

const MARK_SVG_URLS: Record<string, string> = Object.fromEntries(
  Object.entries(MARK_SVG_FILES).map(([filePath, src]) => [
    (filePath.split("/").pop() ?? "").replace(/\.svg$/, ""),
    src,
  ])
);

const TYPE_TO_BRAND: Record<string, string> = {
  // Unified provider keys (post-refactor)
  github:                 "github",
  gitlab:                 "gitlab",
  // Legacy split-descriptor keys (kept for backwards compat with old DB rows)
  "github-issue":         "github",
  "github-pull-request":  "github",
  "gitlab-issue":         "gitlab",
  "gitlab-merge-request": "gitlab",
  gerrit:                 "gerrit",
  redmine:                "redmine",
  copilot:                "copilot",
  claude:                 "claude",
  aider:                  "aider",
  goose:                  "goose",
  codex:                  "codex",
  gemini:                 "gemini",
  opencode:               "opencode",
  cursor:                 "cursor",
};

/** Logos that need `filter: invert(1)` in dark theme (dark fill on transparent bg) */
const DARK_INVERT: ReadonlySet<string> = new Set(["github", "codex", "opencode"]);
/** Logos that need `filter: invert(1)` in light theme (light fill on transparent bg) */
const LIGHT_INVERT: ReadonlySet<string> = new Set(["copilot", "gerrit", "cursor"]);

type UiTheme = "dark" | "light";

function getTheme(): UiTheme {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.dataset["theme"] === "light" ? "light" : "dark";
}

function useUiTheme(): UiTheme {
  const [theme, setTheme] = useState<UiTheme>(getTheme);
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => setTheme(root.dataset["theme"] === "light" ? "light" : "dark");
    const obs = new MutationObserver(sync);
    obs.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);
  return theme;
}

/* ─── Component ─────────────────────────────────────────────────────────── */

interface ProviderGlyphProps {
  provider: string;
  size?: number;
}

export function ProviderGlyph({ provider, size = 34 }: ProviderGlyphProps) {
  const theme = useUiTheme();
  const brandKey = TYPE_TO_BRAND[provider] ?? "fallback";
  const src = BRAND_SVG_URLS[brandKey] ?? BRAND_SVG_URLS["fallback"] ?? "";
  const logoSize = Math.round(size * 0.66);
  const shouldInvert =
    (theme === "dark" && DARK_INVERT.has(brandKey)) ||
    (theme === "light" && LIGHT_INVERT.has(brandKey));

  return (
    <span
      style={{
        width: size, height: size, borderRadius: "8px", flex: "none",
        display: "inline-flex", alignItems: "center", justifyContent: "center",
        background: "var(--panel-2)",
        border: "1px solid var(--border-soft)",
      }}
    >
      <img
        src={src}
        alt=""
        aria-hidden="true"
        width={logoSize}
        height={logoSize}
        style={{
          display: "block",
          width: `${logoSize}px`,
          height: `${logoSize}px`,
          objectFit: "contain",
          filter: shouldInvert ? "invert(1)" : "none",
        }}
      />
    </span>
  );
}


/** Landing-page brand mark for a provider, falling back to the themed glyph source. */
export function ProviderMark({ provider, className }: { provider: string; className?: string }) {
  const brandKey = TYPE_TO_BRAND[provider] ?? "fallback";
  const src = MARK_SVG_URLS[brandKey] ?? BRAND_SVG_URLS[brandKey] ?? BRAND_SVG_URLS["fallback"] ?? "";
  return <img className={className} src={src} alt="" aria-hidden="true" />;
}
