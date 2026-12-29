/**
 * Normalized agent event types, sanitization, and result compatibility helpers.
 *
 * This module provides:
 * - A stable event type system for the UI
 * - A centralized sanitizer to redact secrets before sending to clients
 * - Result parsing for backward-compatible multi-repo support
 */

import type { AgentResult } from "../interfaces.js";

// ── Result normalization for backward compatibility ──────────────────────────

/**
 * Normalize agent result to always use flat modifiedFiles array for internal processing.
 * When result has repo-grouped format (object), flatten to ["repoKey/file1", "repoKey/file2"].
 * Preserves backward compatibility: single-repo results are already flat.
 */
export function normalizeAgentResult(result: AgentResult): AgentResult {
  // If modifiedFiles is already an array, return as-is
  if (Array.isArray(result.modifiedFiles)) {
    return result;
  }

  // If modifiedFiles is an object (repo-grouped format), flatten it
  if (
    typeof result.modifiedFiles === 'object' &&
    result.modifiedFiles !== null &&
    !Array.isArray(result.modifiedFiles)
  ) {
    const repoGrouped = result.modifiedFiles;
    const flattened: string[] = [];
    for (const [repoKey, files] of Object.entries(repoGrouped)) {
      if (Array.isArray(files)) {
        flattened.push(
          ...files.map((file) => (repoKey === 'superproject' ? file : `${repoKey}/${file}`))
        );
      }
    }
    return { ...result, modifiedFiles: flattened };
  }

  // Fallback: return as-is
  return result;
}

/**
 * Get file count from agent result, supporting both flat and repo-grouped formats.
 */
export function getModifiedFileCount(
  modifiedFiles: unknown
): number {
  if (Array.isArray(modifiedFiles)) {
    return modifiedFiles.length;
  }
  if (typeof modifiedFiles === 'object' && modifiedFiles !== null) {
    let count = 0;
    for (const files of Object.values(modifiedFiles as Record<string, unknown>)) {
      if (Array.isArray(files)) {
        count += files.length;
      }
    }
    return count;
  }
  return 0;
}

// ── Normalized event types ──────────────────────────────────────────────────

export const AGENT_EVENT_CATEGORIES = ["all", "tools", "usage", "errors", "session", "review"] as const;
export type AgentEventCategory = (typeof AGENT_EVENT_CATEGORIES)[number];

export interface NormalizedAgentEvent {
  /** Stable event type for the UI */
  type: string;
  /** ISO 8601 timestamp */
  timestamp: string;
  /** Task ID */
  taskId: string;
  /** Agent cycle number */
  cycleNumber: number;
  /** Human-readable summary message */
  message: string;
  /** UI filter category */
  category: AgentEventCategory;
  /** Sanitized data payload (secrets redacted) */
  data: Record<string, unknown> | null;
  /** Log level for display */
  level: "info" | "warn" | "error" | "debug";
}

// ── Secret patterns for sanitization ────────────────────────────────────────

// ⚠️ SECURITY: These patterns match common secret formats to redact before
// sending event data to the UI. Conservative approach: redact if uncertain.
const SECRET_PATTERNS: readonly RegExp[] = [
  // GitHub tokens (ghp_, gho_, ghs_, ghr_, github_pat_)
  /\bgh[posr]_[A-Za-z0-9_]{36,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  // Generic API keys / tokens / passwords in key=value or key: value
  /(?:(?:api[_-]?key|api[_-]?token|auth[_-]?token|password|secret|credential|access[_-]?token|private[_-]?key|ssh[_-]?key)\s*[:=]\s*)\S+/gi,
  // Bearer tokens
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  // SSH private key blocks
  /-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*?-----END[A-Z ]*PRIVATE KEY-----/g,
  // Home directory paths with username
  /\/home\/[a-z_][a-z0-9_-]*/gi,
  // IP addresses with port (potential internal infra)
  /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}:\d{2,5}\b/g,
];

const REDACTED = "[REDACTED]";

/**
 * Sanitize a string value by redacting known secret patterns.
 */
export function sanitizeValue(value: string): string {
  let result = value;
  for (const pattern of SECRET_PATTERNS) {
    // Reset lastIndex for global regexps
    pattern.lastIndex = 0;
    result = result.replace(pattern, REDACTED);
  }
  return result;
}

/**
 * Deep-sanitize an object, redacting string values that match secret patterns.
 * Returns a new object — does not mutate the input.
 */
export function sanitizeEventData(data: unknown): Record<string, unknown> | null {
  if (data === null || data === undefined) return null;
  if (typeof data !== "object") {
    return typeof data === "string" ? { value: sanitizeValue(data) } : { value: data };
  }
  return sanitizeRecord(data as Record<string, unknown>);
}

/** Recursively sanitize a plain object, redacting secret-looking keys and string values. */
function sanitizeRecord(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    // Skip keys that are likely to contain secrets entirely
    const lowerKey = key.toLowerCase();
    // Allowlist: metric keys that contain "token" but are NOT secrets
    const isMetricKey =
      lowerKey === "inputtokens" ||
      lowerKey === "outputtokens" ||
      lowerKey === "totaltokens" ||
      lowerKey === "tokenlimit" ||
      lowerKey === "currenttokens" ||
      lowerKey === "systemtokens" ||
      lowerKey === "conversationtokens" ||
      lowerKey === "tooldefinitionstokens" ||
      lowerKey === "cachereadtokens" ||
      lowerKey === "cachewritetokens" ||
      lowerKey === "prompttokens" ||
      lowerKey === "completiontokens" ||
      lowerKey === "input_tokens" ||
      lowerKey === "output_tokens" ||
      lowerKey === "total_tokens" ||
      lowerKey === "cache_read_tokens" ||
      lowerKey === "cache_write_tokens" ||
      lowerKey === "cachereadinputtokens" ||
      lowerKey === "cachecreationinputtokens";
    if (
      !isMetricKey &&
      (lowerKey.includes("token") ||
       lowerKey.includes("secret") ||
       lowerKey.includes("password") ||
       lowerKey.includes("credential") ||
       lowerKey.includes("private_key") ||
       lowerKey.includes("authorization"))
    ) {
      result[key] = REDACTED;
      continue;
    }
    if (typeof value === "string") {
      result[key] = sanitizeValue(value);
    } else if (Array.isArray(value)) {
      // Array.isArray narrows to `any[]` in lib.es5.d.ts; re-type explicitly to avoid `any` leaking through `.map`.
      const arr = value as unknown[];
      result[key] = arr.map((item) =>
        typeof item === "string"
          ? sanitizeValue(item)
          : typeof item === "object" && item !== null
            ? sanitizeRecord(item as Record<string, unknown>)
            : item
      );
    } else if (typeof value === "object" && value !== null) {
      result[key] = sanitizeRecord(value as Record<string, unknown>);
    } else {
      result[key] = value;
    }
  }
  return result;
}

// ── Event type → category mapping ───────────────────────────────────────────

/** Return true when a stderr.line event's line content matches the tool-output prefix pattern. */
function isToolStderrLine(data: Record<string, unknown> | null): boolean {
  const line = readStr(data, ["line"]);
  return typeof line === "string" && /^\[tool\]\s+#\d+\s+/.test(line);
}

/** Map an event type string to its UI filter category. */
function categorizeEvent(type: string, data: Record<string, unknown> | null): AgentEventCategory {
  if (type.startsWith("review.")) return "review";
  if (type.startsWith("tool.")) return "tools";
  if (type === "stderr.line" && isToolStderrLine(data)) return "tools";
  if (type === "assistant.usage" || type === "session.usage_info") return "usage";
  if (type === "session.error") return "errors";
  if (
    type === "session.start" ||
    type === "session.model_fallback" ||
    type === "session.warning" ||
    type === "session.end" ||
    type === "permission.requested" ||
    type === "permission.denied" ||
    type === "permission.approved"
  ) {
    return "session";
  }
  // Non-tool stderr.line and assistant.* are general log lines.
  return "all";
}

/** Map an event type string to its display log level. */
function eventLevel(type: string): "info" | "warn" | "error" | "debug" {
  if (type === "session.model_fallback" || type === "session.warning") return "warn";
  if (type === "session.error" || type === "review.failed") return "error";
  if (type === "permission.requested" || type === "permission.denied") return "warn";
  if (type === "permission.approved") return "info";
  if (type === "assistant.streaming_delta") return "debug";
  return "info";
}

// ── Normalize raw AgentLogEvent → NormalizedAgentEvent ──────────────────────

interface RawAgentLogEvent {
  type: string;
  timestamp: string;
  data: unknown;
  taskId: string;
  cycleNumber: number;
}

/**
 * Normalize a raw agent event into a structured, sanitized UI event.
 */
export function normalizeAgentEvent(raw: RawAgentLogEvent): NormalizedAgentEvent {
  const sanitizedData = sanitizeEventData(raw.data);
  return {
    type: raw.type,
    timestamp: raw.timestamp,
    taskId: raw.taskId,
    cycleNumber: raw.cycleNumber,
    message: buildEventMessage(raw.type, sanitizedData),
    category: categorizeEvent(raw.type, sanitizedData),
    data: sanitizedData,
    level: eventLevel(raw.type),
  };
}

/** Read the first non-empty string value for any key from data, searching common SDK wrapper paths. */
function readStr(data: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!data) return null;
  // Direct keys
  for (const key of keys) {
    const v = data[key];
    if (typeof v === "string" && v.trim().length > 0) return v;
  }
  // Search one level deeper in common SDK wrappers
  const wrappers = ["toolCall", "tool", "function", "data", "toolUse"];
  for (const wrapper of wrappers) {
    const sub = data[wrapper];
    if (typeof sub === "object" && sub !== null) {
      const subRec = sub as Record<string, unknown>;
      for (const key of keys) {
        const v = subRec[key];
        if (typeof v === "string" && v.trim().length > 0) return v;
      }
      // Two levels deep: e.g. toolCall.function.name
      for (const inner of wrappers) {
        const sub2 = subRec[inner];
        if (typeof sub2 === "object" && sub2 !== null) {
          const sub2Rec = sub2 as Record<string, unknown>;
          for (const key of keys) {
            const v = sub2Rec[key];
            if (typeof v === "string" && v.trim().length > 0) return v;
          }
        }
      }
    }
  }
  return null;
}

/** Read the first finite numeric value for any key from data, searching common SDK wrapper paths. */
function readNum(data: Record<string, unknown> | null, keys: readonly string[]): number | null {
  if (!data) return null;
  // Direct keys
  for (const key of keys) {
    const v = data[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  // Search one level deeper in common SDK wrappers
  for (const wrapper of ["usage", "data", "metrics", "tokenUsage"]) {
    const sub = data[wrapper];
    if (typeof sub === "object" && sub !== null) {
      const subRec = sub as Record<string, unknown>;
      for (const key of keys) {
        const v = subRec[key];
        if (typeof v === "number" && Number.isFinite(v)) return v;
      }
    }
  }
  return null;
}

/** Extract the tool input/arguments object from an event data record, traversing common nesting patterns. */
function readToolInput(data: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!data) return null;

  const directInput = data["input"];
  if (typeof directInput === "object" && directInput !== null) {
    return directInput as Record<string, unknown>;
  }

  const directArgs = data["arguments"];
  if (typeof directArgs === "object" && directArgs !== null) {
    return directArgs as Record<string, unknown>;
  }

  for (const wrapper of ["toolCall", "tool", "function", "data", "toolUse"]) {
    const nested = data[wrapper];
    if (typeof nested !== "object" || nested === null) continue;
    const nestedRecord = nested as Record<string, unknown>;

    const nestedInput = nestedRecord["input"];
    if (typeof nestedInput === "object" && nestedInput !== null) {
      return nestedInput as Record<string, unknown>;
    }

    const nestedArgs = nestedRecord["arguments"];
    if (typeof nestedArgs === "object" && nestedArgs !== null) {
      return nestedArgs as Record<string, unknown>;
    }

    const fn = nestedRecord["function"];
    if (typeof fn !== "object" || fn === null) continue;
    const fnRecord = fn as Record<string, unknown>;

    const fnInput = fnRecord["input"];
    if (typeof fnInput === "object" && fnInput !== null) {
      return fnInput as Record<string, unknown>;
    }

    const fnArgs = fnRecord["arguments"];
    if (typeof fnArgs === "object" && fnArgs !== null) {
      return fnArgs as Record<string, unknown>;
    }
  }

  return null;
}

/** Build a human-readable summary message for a given event type and sanitized data payload. */
function buildEventMessage(type: string, data: Record<string, unknown> | null): string {
  switch (type) {
    case "stderr.line":
      return readStr(data, ["line"]) ?? "";
    case "tool.execution_start": {
      const name = readStr(data, ["name", "tool", "toolName"]);
      // Try to extract the most useful argument to show inline
      let detail = readToolFilePath(data);
      if (!detail) {
        const input = readToolInput(data);
        if (input) {
          const cmd = input["command"] ?? input["cmd"];
          if (typeof cmd === "string" && cmd.trim()) {
            detail = cmd.trim();
          } else {
            const pattern = input["pattern"] ?? input["query"] ?? input["regex"];
            if (typeof pattern === "string" && pattern.trim()) {
              detail = pattern.trim();
            }
          }
        }
      }
      if (name && detail) return `▶ ${name}(${detail})`;
      return name ? `▶ ${name}` : "▶ tool started";
    }
    case "tool.execution_complete": {
      const name = readStr(data, ["name", "tool", "toolName"]);
      const duration = readNum(data, ["durationMs"]);
      const output = readStr(data, ["output", "content"]);
      const status = readStr(data, ["status", "result"]);
      const failed = status === "error";
      const durationLabel = duration != null ? ` (${duration}ms)` : "";
      const statusLabel = status ? ` ${status}` : "";
      const outputLabel = output ? ` → ${output.slice(0, 80)}` : "";
      if (name) return `${failed ? "✗" : "✓"} ${name}${statusLabel}${durationLabel}${outputLabel}`;
      return `${failed ? "✗" : "✓"} tool completed${statusLabel}${durationLabel}${outputLabel}`;
    }
    case "tool.execution_progress": {
      const name = readStr(data, ["name", "tool", "toolName"]);
      const msg = readStr(data, ["message", "progress"]);
      return name ? `⟳ ${name}: ${msg ?? "in progress"}` : (msg ?? "tool progress");
    }
    case "assistant.message": {
      const content = readStr(data, ["content", "text", "message"]);
      return content ? `💬 ${content.slice(0, 400)}` : "assistant message";
    }
    case "assistant.streaming_delta": {
      const delta = readStr(data, ["delta", "content", "text"]);
      return delta ? `…${delta.slice(0, 100)}` : "…";
    }
    case "assistant.usage": {
      const input = readNum(data, ["inputTokens", "input_tokens", "promptTokens"]);
      const output = readNum(data, ["outputTokens", "output_tokens", "completionTokens"]);
      const parts: string[] = [];
      if (input !== null) parts.push(`in:${input}`);
      if (output !== null) parts.push(`out:${output}`);
      return parts.length > 0 ? `📊 tokens ${parts.join(" ")}` : "📊 usage update";
    }
    case "session.usage_info": {
      const tokens = readNum(data, ["tokens", "totalTokens", "total_tokens"]);
      const input = readNum(data, ["inputTokens", "input_tokens", "promptTokens"]);
      const output = readNum(data, ["outputTokens", "output_tokens", "completionTokens"]);
      const parts: string[] = [];
      if (input !== null) parts.push(`in:${input}`);
      if (output !== null) parts.push(`out:${output}`);
      if (tokens !== null && parts.length === 0) parts.push(`total:${tokens}`);
      return parts.length > 0 ? `📊 ${parts.join(" ")}` : "📊 usage info";
    }
    case "session.start":
      return "🟢 Session started";
    case "session.end":
      return "🔴 Session ended";
    case "session.model_fallback":
    case "session.warning": {
      const msg = readStr(data, ["message"]);
      return msg ? `⚠️ ${msg}` : "⚠️ Session warning";
    }
    case "session.error": {
      const msg = readStr(data, ["message", "error", "reason"]);
      return msg ? `❌ ${msg}` : "❌ Error occurred";
    }
    case "permission.requested": {
      const tool = readStr(data, ["tool", "name", "toolName"]);
      return tool ? `🔐 Permission: ${tool}` : "🔐 Permission requested";
    }
    case "permission.denied": {
      const tool = readStr(data, ["toolName", "tool", "name"]);
      const reason = readStr(data, ["reason", "message", "feedback"]);
      const prefix = tool ? `🚫 Denied: ${tool}` : "🚫 Permission denied";
      return reason ? `${prefix} — ${reason}` : prefix;
    }
    case "permission.approved": {
      const tool = readStr(data, ["toolName", "tool", "name"]);
      return tool ? `✅ Approved: ${tool}` : "✅ Permission approved";
    }
    case "skills.fetch_start":
      return buildSkillFetchMessage("Fetching skills from", data);
    case "skills.fetch_complete":
      return buildSkillFetchMessage("Fetched skills from", data);
    case "skills.fetch_failed": {
      const message = buildSkillFetchMessage("Failed to fetch skills from", data);
      const reason = readStr(data, ["message", "error", "reason"]);
      return reason ? `${message}: ${reason}` : message;
    }
    // ── Review lifecycle events ───────────────────────────────────────────
    case "review.started":
      return "📝 Review started";
    case "review.prompt_built":
      return "📝 Review prompt built";
    case "review.context_prepared": {
      const selected = readNum(data, ["selected"]);
      const cloned = Array.isArray(data?.["cloned"]) ? data["cloned"].length : null;
      const links = readNum(data, ["links"]);
      if (selected === null || cloned === null) return "🗺️ System context prepared";
      return `🗺️ System context: ${cloned}/${selected} repositories cloned${links !== null ? `, ${links} links mapped` : ""}`;
    }
    case "review.agent_skipped":
      return readStr(data, ["reason"]) === "clean_merge"
        ? "📝 Review not needed: clean merge"
        : "📝 Review agent skipped";
    case "review.citations_checked": {
      const verified = readNum(data, ["verified"]) ?? 0;
      const broken = readNum(data, ["broken"]) ?? 0;
      const dropped = readNum(data, ["dropped"]) ?? 0;
      return `🔎 System citations: ${verified} verified, ${broken} broken${dropped > 0 ? `, ${dropped} comment(s) dropped` : ""}`;
    }
    case "review.agent_started":
      return "📝 Review agent running…";
    case "review.agent_completed": {
      const chars = readNum(data, ["outputLength", "chars"]);
      return chars !== null ? `📝 Review agent completed (${chars} chars)` : "📝 Review agent completed";
    }
    case "review.parsing":
      return "📝 Parsing review result…";
    case "review.stage_started": {
      const stage = readStr(data, ["stageId"]) ?? "unknown";
      const attempt = readNum(data, ["attempt"]);
      return attempt !== null && attempt > 1
        ? `📝 Deep review stage ${stage} retrying (attempt ${attempt})…`
        : `📝 Deep review stage ${stage} running…`;
    }
    case "review.stage_completed": {
      const stage = readStr(data, ["stageId"]) ?? "unknown";
      const count = readNum(data, ["comments"]);
      return count !== null
        ? `📝 Deep review stage ${stage} completed (${count} comment${count !== 1 ? "s" : ""})`
        : `📝 Deep review stage ${stage} completed`;
    }
    case "review.stage_failed": {
      const stage = readStr(data, ["stageId"]) ?? "unknown";
      const error = readStr(data, ["error"]);
      return error ? `📝 Deep review stage ${stage} failed: ${error}` : `📝 Deep review stage ${stage} failed`;
    }
    case "review.code_tool_ready": {
      const tool = readStr(data, ["tool"]) ?? "code tool";
      const ms = readNum(data, ["durationMs"]);
      return ms !== null ? `🧭 ${tool} ready (${(ms / 1000).toFixed(1)}s)` : `🧭 ${tool} ready`;
    }
    case "review.code_tool_failed": {
      const tool = readStr(data, ["tool"]) ?? "code tool";
      const error = readStr(data, ["error"]);
      return error ? `⚠️ ${tool} unavailable: ${error}` : `⚠️ ${tool} unavailable`;
    }
    case "review.code_tools_prepared": {
      const servers = Array.isArray(data?.["servers"])
        ? (data["servers"] as unknown[]).filter((server): server is string => typeof server === "string")
        : [];
      return servers.length > 0 ? `🧭 Code tools available: ${servers.join(", ")}` : "🧭 No code tools available";
    }
    case "review.code_tool_unsupported":
      return `⚠️ ${readStr(data, ["tool"]) ?? "code tool"} is not supported by this agent engine`;
    case "review.posting_comments": {
      const count = readNum(data, ["commentCount", "comments"]);
      const vote = readNum(data, ["vote", "score"]);
      const parts: string[] = [];
      if (count !== null) parts.push(`${count} comment${count !== 1 ? "s" : ""}`);
      if (vote !== null) parts.push(`vote ${vote > 0 ? "+" : ""}${vote}`);
      return parts.length > 0 ? `📝 Posting review: ${parts.join(", ")}` : "📝 Posting review…";
    }
    case "review.completed": {
      const count = readNum(data, ["commentCount", "comments"]);
      const vote = readNum(data, ["vote", "score"]);
      const parts: string[] = [];
      if (count !== null) parts.push(`${count} comment${count !== 1 ? "s" : ""}`);
      if (vote !== null) parts.push(`vote ${vote > 0 ? "+" : ""}${vote}`);
      return parts.length > 0 ? `✅ Review completed: ${parts.join(", ")}` : "✅ Review completed";
    }
    case "review.failed": {
      const msg = readStr(data, ["message", "error", "reason"]);
      return msg ? `❌ Review failed: ${msg}` : "❌ Review failed";
    }
    default:
      return type;
  }
}

/** Build a human-readable message for remote skill fetch events. */
function buildSkillFetchMessage(prefix: string, data: Record<string, unknown> | null): string {
  const source = readStr(data, ["source", "repo", "repository", "url"]) ?? "unknown source";
  const agent = readStr(data, ["agent", "agentName"]);
  const skills = formatSkillSelection(data?.["skills"]);
  const details = [`skills: ${skills}`];
  if (agent) details.push(`agent: ${agent}`);
  return `${prefix} ${source} (${details.join(" · ")})`;
}

/** Format the selected remote skill list from worker event payloads. */
function formatSkillSelection(value: unknown): string {
  if (value === "all") return "all skills";
  if (Array.isArray(value)) {
    const skills = value
      .filter((skill): skill is string => typeof skill === "string" && skill.trim().length > 0)
      .map((skill) => skill.trim());
    return skills.length > 0 ? skills.join(", ") : "no explicit skills";
  }
  return "no explicit skills";
}

/** Extract a file path from a tool event's input for inline display in the event message. */
function readToolFilePath(data: Record<string, unknown> | null): string | null {
  if (!data) return null;
  const input = readToolInput(data);
  if (input) {
    for (const key of ["path", "file_path", "target_file", "filePath"]) {
      const v = input[key];
      if (typeof v === "string" && v.trim().length > 0) return v;
    }
  }
  // Check top-level
  for (const key of ["path", "file_path", "filePath"]) {
    const v = data[key];
    if (typeof v === "string" && v.trim().length > 0) return v;
  }
  return null;
}
