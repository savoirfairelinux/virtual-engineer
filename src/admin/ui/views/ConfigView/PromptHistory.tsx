import { useEffect, useMemo, useState, type ReactElement } from "react";
import type { PromptImpact } from "../../../sharedChangeImpact.js";
import { api } from "../../api.ts";
import { loadPromptImpact, SharedChangeImpactPreview } from "./SharedChangeConfirmation.tsx";

interface VersionSummary {
  readonly version: number;
  readonly createdAt: string;
  readonly source: "baseline" | "create" | "update" | "rollback";
  readonly restoredFromVersion: number | null;
}

interface Version extends VersionSummary {
  readonly content: string;
}

interface HistoryProps {
  readonly promptId: string;
  readonly canRollback: boolean;
  readonly onRestored: () => void;
}

const SOURCE_LABELS: Record<VersionSummary["source"], string> = {
  baseline: "Baseline",
  create: "Created",
  update: "Saved",
  rollback: "Rollback",
};

function versionLabel(version: VersionSummary, current: number): string {
  const origin = version.restoredFromVersion === null
    ? SOURCE_LABELS[version.source]
    : `restored from v${version.restoredFromVersion}`;
  return `v${version.version}${version.version === current ? " (current)" : ""} · ${origin} · ${new Date(version.createdAt).toLocaleString()}`;
}

type LoadState<T> = { readonly data: T; readonly error?: never } | { readonly error: string; readonly data?: never } | null;

function useHistoryLoad<T>(load: (signal: AbortSignal) => Promise<T>, fallback: string): LoadState<T> {
  const [state, setState] = useState<LoadState<T>>(null);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).then(
      (data) => { if (!controller.signal.aborted) setState({ data }); },
      (error: unknown) => {
        if (!controller.signal.aborted) setState({ error: error instanceof Error ? error.message : fallback });
      },
    );
    return () => controller.abort();
  }, [load, fallback]);
  return state;
}

export function PromptHistory({ promptId, onRestored, ...props }: HistoryProps): ReactElement {
  const [revision, setRevision] = useState(0);
  const [restoredVersion, setRestoredVersion] = useState<number | null>(null);
  return (
    <section aria-label="Prompt version history" data-config-ignore-dirty>
      <h3>Version history</h3>
      <p>Saving records content on this prompt. There is no separate production release step: agents that reference it can use the new content on subsequent runs.</p>
      <button type="button" className="btn" onClick={() => setRevision((value) => value + 1)}>Reload history</button>
      {restoredVersion !== null && <p role="status">Restored as version {restoredVersion}.</p>}
      <HistoryList
        key={`${promptId}:${revision}`}
        {...props}
        promptId={promptId}
        onRestored={(version) => {
          setRestoredVersion(version);
          setRevision((value) => value + 1);
          onRestored();
        }}
      />
    </section>
  );
}

interface HistoryListProps extends Omit<HistoryProps, "onRestored"> {
  readonly onRestored: (version: number) => void;
}

function HistoryList(props: HistoryListProps): ReactElement {
  const base = `/api/admin/prompts/${encodeURIComponent(props.promptId)}/versions`;
  const [load] = useState(() => (signal: AbortSignal) =>
    api.get<{ readonly versions: readonly VersionSummary[] }>(base, { signal }));
  const history = useHistoryLoad(load, "Could not load prompt history");
  if (!history) return <p role="status">Loading history…</p>;
  if (history.error !== undefined) return <p role="alert">{history.error}</p>;
  const current = history.data.versions[0];
  if (!current) return <p>No saved versions.</p>;
  return <VersionPicker {...props} base={base} versions={history.data.versions} current={current.version} />;
}

function VersionPicker({ base, versions, current, ...props }: HistoryListProps & {
  readonly base: string;
  readonly versions: readonly VersionSummary[];
  readonly current: number;
}): ReactElement {
  const [from, setFrom] = useState(current);
  const [to, setTo] = useState(versions[1]?.version ?? current);
  return (
    <>
      <label>Compare from{" "}
        <select value={from} onChange={(event) => setFrom(Number(event.target.value))}>
          {versions.map((version) => <option key={version.version} value={version.version}>{versionLabel(version, current)}</option>)}
        </select>
      </label>
      <label>Compare to{" "}
        <select value={to} onChange={(event) => setTo(Number(event.target.value))}>
          {versions.map((version) => <option key={version.version} value={version.version}>{versionLabel(version, current)}</option>)}
        </select>
      </label>
      {from === to ? <p>Select two different versions to compare.</p> : (
        <Comparison {...props} key={`${from}:${to}`} base={base} from={from} to={to} current={current} />
      )}
    </>
  );
}

function Comparison({ base, from, to, current, promptId, canRollback, onRestored }: HistoryListProps & {
  readonly base: string;
  readonly from: number;
  readonly to: number;
  readonly current: number;
}): ReactElement {
  const [load] = useState(() => (signal: AbortSignal) => Promise.all([
    api.get<{ readonly version: Version }>(`${base}/${from}`, { signal }),
    api.get<{ readonly version: Version }>(`${base}/${to}`, { signal }),
  ]));
  const comparison = useHistoryLoad(load, "Could not load prompt versions");
  const [impact, setImpact] = useState<PromptImpact | null>(null);
  const [loadingImpact, setLoadingImpact] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!comparison) return <p role="status">Loading comparison…</p>;
  if (comparison.error !== undefined) return <p role="alert">{comparison.error}</p>;
  const [{ version: before }, { version: after }] = comparison.data;

  async function review(): Promise<void> {
    setError(null);
    setLoadingImpact(true);
    try {
      setImpact(await loadPromptImpact(promptId));
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "Impact preview unavailable. Try again before confirming.");
    } finally {
      setLoadingImpact(false);
    }
  }

  async function restore(): Promise<void> {
    setPending(true);
    setError(null);
    try {
      const result = await api.post<{ readonly version: number }>(
        `${base}/${to}/rollback`, { expectedVersion: current, confirmed: true },
      );
      onRestored(result.version);
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "Rollback failed");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <p>Changes from v{from} to v{to}</p>
      <PromptDiff before={before.content} after={after.content} />
      {canRollback && from === current && to < current && (
        impact ? (
          <div>
            <p>Restore v{to} as a new version? This replaces current content for all agents and people using this prompt. It does not change past runs.</p>
            <SharedChangeImpactPreview impact={impact} />
            <button type="button" className="btn" disabled={pending} onClick={() => { setImpact(null); setError(null); }}>Cancel rollback</button>
            <button type="button" className="btn primary" disabled={pending} onClick={() => { void restore(); }}>
              {pending ? "Restoring…" : "Confirm rollback"}
            </button>
          </div>
        ) : <button type="button" className="btn" disabled={loadingImpact} onClick={() => { void review(); }}>
          {loadingImpact ? "Loading impact…" : "Review rollback"}
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}

type DiffLine = readonly [marker: " " | "−" | "+", text: string];

function lineDiff(before: string, after: string): DiffLine[] {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  const lines: DiffLine[] = [];
  let start = 0;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (start < oldEnd && start < newEnd && oldLines[start] === newLines[start]) {
    lines.push([" ", oldLines[start] ?? ""]);
    start++;
  }
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const oldMiddle = oldLines.slice(start, oldEnd);
  const newMiddle = newLines.slice(start, newEnd);
  const width = newMiddle.length + 1;
  // Bound quadratic work; for large changed blocks display a full replacement.
  if ((oldMiddle.length + 1) * width > 250_000) {
    for (const line of oldMiddle) lines.push(["−", line]);
    for (const line of newMiddle) lines.push(["+", line]);
  } else {
    const common = new Uint32Array((oldMiddle.length + 1) * width);
    const at = (i: number, j: number): number => common[i * width + j] ?? 0;
    for (let i = oldMiddle.length - 1; i >= 0; i--) {
      for (let j = newMiddle.length - 1; j >= 0; j--) {
        common[i * width + j] = oldMiddle[i] === newMiddle[j]
          ? 1 + at(i + 1, j + 1)
          : Math.max(at(i + 1, j), at(i, j + 1));
      }
    }
    let i = 0;
    let j = 0;
    while (i < oldMiddle.length || j < newMiddle.length) {
      if (i < oldMiddle.length && j < newMiddle.length && oldMiddle[i] === newMiddle[j]) {
        lines.push([" ", oldMiddle[i++] ?? ""]);
        j++;
      } else if (i < oldMiddle.length && (j === newMiddle.length || at(i + 1, j) >= at(i, j + 1))) {
        lines.push(["−", oldMiddle[i++] ?? ""]);
      } else {
        lines.push(["+", newMiddle[j++] ?? ""]);
      }
    }
  }
  for (const line of oldLines.slice(oldEnd)) lines.push([" ", line]);
  return lines;
}

function PromptDiff({ before, after }: { readonly before: string; readonly after: string }): ReactElement {
  const diff = useMemo(() => before === after
    ? null
    : lineDiff(before, after).map(([marker, line]) => `${marker} ${line}`).join("\n"), [before, after]);
  if (diff === null) return <p>No content differences.</p>;
  return (
    <pre aria-label="Line-by-line diff" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "24rem", overflow: "auto" }}>
      {diff}
    </pre>
  );
}
