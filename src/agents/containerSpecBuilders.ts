import { homedir } from "os";
import { join, resolve } from "path";
import type {
  AdapterContainerSpec,
  AgentEgressSpec,
  ReviewWorkspaceInput,
  TaskContext,
} from "../interfaces.js";
import { mcpServerEgressHost, type ResolvedMcpServer } from "../domain/mcpServers.js";
import { agentEngineImage } from "./agentEngines.js";

const DEFAULT_AGENT_IMAGE = "virtual-engineer-workspace:latest";
// The worker lives under /app because OpenShell's default filesystem policy
// only permits read-only executable content there.
const AGENT_COMMAND = ["node", "/app/agent-worker/dist/index.js"];

interface CodegenContainerSpecOptions {
  providerEnv: Record<string, string>;
  maxRepositoryContextBytes: number;
  maxCommitsPerCycle: number | undefined;
  promptsDir?: string | undefined;
  egress?: AgentEgressSpec | undefined;
}

interface ReviewContainerSpecOptions {
  providerEnv: Record<string, string>;
  egress?: AgentEgressSpec | undefined;
}

/**
 * OpenShell rejects literal CR/LF in `sandbox exec --env` values, so a
 * multiline system prompt is transported base64-encoded and decoded by the
 * worker before provider dispatch.
 */
/** Spread helper that omits `egress` entirely when the provider declares none. */
export function egressOption(spec: AgentEgressSpec | undefined): { egress?: AgentEgressSpec } {
  return spec !== undefined ? { egress: spec } : {};
}

/** Name of the sandbox variable holding one MCP header value; the `_TOKEN` suffix routes it to an OpenShell provider. */
export function mcpHeaderEnvName(serverIndex: number, headerIndex: number): string {
  return `VE_MCP_${serverIndex}_HEADER_${headerIndex}_TOKEN`;
}

/**
 * Describe MCP servers to the worker. `VE_MCP_SERVERS` carries no secret: each
 * header names the variable holding its value, and those variables are
 * credentials the workspace runner attaches as an OpenShell provider.
 */
function mcpServerEnv(servers: readonly ResolvedMcpServer[] | undefined): Record<string, string> {
  if (servers === undefined || servers.length === 0) return {};
  const env: Record<string, string> = {};
  const described = servers.map((server, serverIndex) => {
    const headers: Record<string, string> = {};
    Object.entries(server.headers).forEach(([name, value], headerIndex) => {
      const variable = mcpHeaderEnvName(serverIndex, headerIndex);
      env[variable] = value;
      headers[name] = variable;
    });
    return { name: server.name, description: server.description, url: server.url, tools: server.tools, headers };
  });
  env["VE_MCP_SERVERS"] = JSON.stringify(described);
  return env;
}

/** Open the MCP server hosts to the same binaries as the provider's own egress. */
function withMcpEgress(
  egress: AgentEgressSpec | undefined,
  servers: readonly ResolvedMcpServer[] | undefined,
): AgentEgressSpec | undefined {
  if (servers === undefined || servers.length === 0 || egress === undefined) return egress;
  const hosts = [...new Set([...egress.hosts, ...servers.map((server) => mcpServerEgressHost(server.url))])];
  return { ...egress, hosts };
}

export function systemPromptEnv(systemPrompt: string): Record<string, string> {
  return /[\r\n]/u.test(systemPrompt)
    ? { SYSTEM_PROMPT_BASE64: Buffer.from(systemPrompt, "utf8").toString("base64") }
    : { SYSTEM_PROMPT: systemPrompt };
}

export function buildCodegenContainerSpec(
  context: TaskContext,
  options: CodegenContainerSpecOptions
): AdapterContainerSpec {
  const session = context.agentSession;
  const env: Record<string, string> = {
    ...options.providerEnv,
    GIT_AUTHOR_NAME: session.gitAuthorName,
    GIT_AUTHOR_EMAIL: session.gitAuthorEmail,
    GIT_COMMITTER_NAME: session.gitAuthorName,
    GIT_COMMITTER_EMAIL: session.gitAuthorEmail,
    TASK_ID: context.taskId,
    MAX_CONTEXT_BYTES: String(options.maxRepositoryContextBytes),
    MAX_COMMITS_PER_CYCLE: String(options.maxCommitsPerCycle ?? 10),
    ...(session.repositoryMap !== undefined
      ? { REPOSITORY_MAP_JSON: JSON.stringify(session.repositoryMap) }
      : {}),
    ...(session.existingChangeId !== undefined
      ? { ROOT_CHANGE_ID: session.existingChangeId }
      : {}),
    ...(session.perRepoChangeIds !== undefined
      ? { PER_REPO_CHANGE_IDS_JSON: JSON.stringify(session.perRepoChangeIds) }
      : {}),
    ...(session.ticketFooterLine ? { TICKET_FOOTER_LINE: session.ticketFooterLine } : {}),
    ...mcpServerEnv(session.mcpServers),
  };
  if (options.promptsDir) {
    env["PROMPTS_DIR"] = resolvePath(options.promptsDir);
  }

  return buildBaseContainerSpec(session.agentContainerImage, env, withMcpEgress(options.egress, session.mcpServers));
}

export function buildReviewContainerSpec(
  input: ReviewWorkspaceInput,
  options: ReviewContainerSpecOptions
): AdapterContainerSpec {
  if (input.reviewCodeTools?.includes("git_history") === true && !input.targetBranch?.trim()) {
    throw new Error("targetBranch is required when git_history is enabled");
  }
  const env: Record<string, string> = {
    ...options.providerEnv,
    REVIEW_MODE: "1",
    REVIEW_STRATEGY: input.reviewStrategy,
    ...(input.targetBranch !== undefined ? { REVIEW_TARGET_BRANCH: input.targetBranch } : {}),
    ...systemPromptEnv(input.systemPrompt),
    ...mcpServerEnv(input.mcpServers),
    ...(input.reviewCodeTools !== undefined && input.reviewCodeTools.length > 0
      ? { REVIEW_CODE_TOOLS: input.reviewCodeTools.join(",") }
      : {}),
    ...(input.systemContext === true ? { REVIEW_SYSTEM_CONTEXT: "1" } : {}),
  };

  return buildBaseContainerSpec(input.containerImage ?? DEFAULT_AGENT_IMAGE, env, withMcpEgress(options.egress, input.mcpServers));
}

function buildBaseContainerSpec(
  image: string,
  env: Record<string, string>,
  egress: AgentEgressSpec | undefined
): AdapterContainerSpec {
  return {
    // The worker dispatches on AGENT_PROVIDER, so the sandbox must use the
    // image that ships that engine.
    image: agentEngineImage(image, env["AGENT_PROVIDER"]),
    env,
    command: [...AGENT_COMMAND],
    ...(egress !== undefined ? { egress } : {}),
  };
}

function resolvePath(value: string): string {
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  if (value === "~") return homedir();
  return resolve(value);
}