import { z } from "zod";
import type { Integration, IntegrationBindingContext } from "../../interfaces.js";
import type { ProviderDescriptor } from "../registry.js";
import { GitHubIssueConnector } from "../../connectors/githubIssueConnector.js";
import { GitHubPullRequestReviewConnector } from "../../connectors/githubPullRequestReviewConnector.js";
import { GitHubReviewProvider } from "../../connectors/githubReviewProvider.js";
import { GitHubVcsConnector, stripLegacyGitHubAuthorOverrides } from "../../vcs/githubVcsConnector.js";
import {
  resolveGitHubUrls,
  listGitHubRepositoriesForUser,
  listGitHubBranches,
  type GitHubMode,
} from "../../utils/githubAuth.js";
import {
  githubModeSchema,
  githubAuthModeSchema,
  githubBaseUrlSchema,
  githubTokenSchema,
  createGitHubOAuthConfig,
  createGitHubDeviceOAuthHandler,
  getGitHubAccessToken,
} from "./githubOAuth.js";
import { validateGitHubConnection } from "../../agents/githubConnectionValidator.js";
import { readGitHubWorkspaceManifestFiles } from "../../workspace/repositoryManifestAccess.js";

/**
 * Unified GitHub provider configuration. The single GitHub provider can fulfil
 * `issue_tracking` (Issues), `code_review` (Pull Requests), and
 * `source_control` (push) capabilities; per-project repository selection comes
 * from the project binding `ticketProjectKey` / `repoKey`.
 */
export const githubConfigSchema = z.object({
  mode: githubModeSchema,
  baseUrl: githubBaseUrlSchema,
  authMode: githubAuthModeSchema,
  oauthClientId: z.string().optional(),
  token: githubTokenSchema,
  targetBranch: z.string().min(1).optional(),
  gitAuthorName: z.string().trim().optional(),
  gitAuthorEmail: z.string().trim().optional(),
  virtualEngineerUserLogin: z.string().optional(),
  virtualEngineerUserId: z.number().optional(),
  webhookSecret: z.string().min(1).optional(),
});

export type GitHubPluginConfig = z.infer<typeof githubConfigSchema>;

const UNBOUND_GITHUB_REPO = "__ve_unbound_repo__";
const UNBOUND_GITHUB_OWNER = "__ve_unbound_owner__";

function deriveHost(mode: GitHubMode, baseUrl: string | undefined): string {
  if (mode === "github.com") return "github.com";
  if (!baseUrl) throw new Error("GitHub Enterprise mode requires a baseUrl");
  try {
    return new URL(baseUrl).host;
  } catch {
    throw new Error(`Invalid GitHub Enterprise baseUrl: ${baseUrl}`);
  }
}

function splitSlug(key: string, label: string): { owner: string; repo: string } {
  const slash = key.indexOf("/");
  if (slash > 0) {
    const owner = key.slice(0, slash);
    const repo = key.slice(slash + 1);
    if (owner && repo) return { owner, repo };
  }
  throw new Error(`GitHub integration: invalid ${label} '${key}'. Expected 'owner/repo'.`);
}

/** Resolve the bound repository from the project binding key. */
function resolveRepo(
  boundKey: string | undefined,
  label: string,
  options?: { allowUnboundFallback?: boolean },
): { owner: string; repo: string } {
  const key = boundKey?.trim();
  if (key) return splitSlug(key, label);
  if (options?.allowUnboundFallback === true) {
    return { owner: UNBOUND_GITHUB_OWNER, repo: UNBOUND_GITHUB_REPO };
  }
  throw new Error(
    "GitHub integration: no repository bound. Bind a project (owner/repo) for this capability.",
  );
}

export const githubDescriptor: ProviderDescriptor = {
  provider: "github",
  name: "GitHub",
  icon: { slug: "github", hex: "181717" },
  configSchema: githubConfigSchema,
  normalizeStoredConfig: stripLegacyGitHubAuthorOverrides,
  requiredFields: [
    {
      key: "mode",
      label: "GitHub Mode",
      type: "select",
      required: true,
      options: [
        { value: "github.com", label: "GitHub.com" },
        { value: "github-enterprise", label: "GitHub Enterprise Server" },
      ],
    },
    {
      key: "baseUrl",
      label: "Base URL",
      type: "url",
      required: false,
      placeholder: "https://github.example.com",
      dependsOn: { field: "mode", value: "github-enterprise" },
    },
    {
      key: "authMode",
      label: "Auth Mode",
      type: "select",
      required: true,
      options: [
        { value: "pat", label: "Personal Access Token" },
        { value: "oauth", label: "OAuth Device Flow" },
      ],
    },
    {
      key: "oauthClientId",
      label: "OAuth Client ID",
      type: "text",
      required: false,
      placeholder: "Iv1.abc123",
      dependsOn: { field: "authMode", value: "oauth" },
    },
    {
      key: "token",
      label: "Personal Access Token",
      type: "password",
      required: true,
      placeholder: "ghp_...",
      dependsOn: { field: "authMode", value: "pat" },
    },
    {
      key: "webhookSecret",
      label: "Webhook secret",
      type: "password",
      required: false,
      placeholder: "Auto-generated when empty",
    },
    { key: "gitAuthorName", label: "Git author name", type: "text", required: false, placeholder: "Use GitHub profile" },
    { key: "gitAuthorEmail", label: "Git author email", type: "text", required: false, placeholder: "Use GitHub profile or noreply address" },
  ],
  oauth: createGitHubOAuthConfig("github", "GitHub Authentication"),
  createOAuthHandler: (config) => createGitHubDeviceOAuthHandler(config),
  discoverResources: async (config) => {
    const parsed = githubConfigSchema.parse(config);
    const urls = resolveGitHubUrls(parsed.mode, parsed.baseUrl);
    const token = getGitHubAccessTokenSafe(parsed);
    if (!token) {
      return { ticketProjects: [], repositories: [], discoveredAt: new Date().toISOString() };
    }
    const repos = await listGitHubRepositoriesForUser(token, urls.apiBaseUrl);
    repos.sort((a, b) => a.fullName.localeCompare(b.fullName, undefined, { sensitivity: "base" }));
    return {
      ticketProjects: repos.map((r) => ({ key: r.fullName, name: r.fullName, url: r.htmlUrl })),
      repositories: repos.map((r) => ({
        key: r.fullName,
        name: r.name,
        webUrl: r.htmlUrl,
        cloneUrlHttp: r.cloneUrl,
        cloneUrlSsh: r.sshUrl,
        defaultBranch: r.defaultBranch,
      })),
      discoveredAt: new Date().toISOString(),
    };
  },
  discoverBranches: async (config, repoKey) => {
    const parsed = githubConfigSchema.parse(config);
    const urls = resolveGitHubUrls(parsed.mode, parsed.baseUrl);
    const token = getGitHubAccessTokenSafe(parsed);
    if (!token) {
      return [];
    }
    return listGitHubBranches(token, urls.apiBaseUrl, repoKey);
  },
  readWorkspaceManifestFiles: async (config, repoKey, revision) => {
    const parsed = githubConfigSchema.parse(config);
    const token = getGitHubAccessTokenSafe(parsed);
    if (!token) throw new Error("GitHub workspace scan requires an access token");
    const urls = resolveGitHubUrls(parsed.mode, parsed.baseUrl);
    return readGitHubWorkspaceManifestFiles({
      apiBaseUrl: urls.apiBaseUrl,
      token,
      repoKey,
      ...(revision !== undefined ? { revision } : {}),
    });
  },
  testConnection: async (config) => {
    const parsed = githubConfigSchema.parse(config);
    const urls = resolveGitHubUrls(parsed.mode, parsed.baseUrl);
    return validateGitHubConnection({ token: parsed.token, apiBaseUrl: urls.apiBaseUrl });
  },
  getSummaryDetails(config) {
    const mode = typeof config["mode"] === "string" ? config["mode"] : "github.com";
    return [mode, "project-bound"];
  },
  capabilities: {
    issue_tracking: {
      createConnector: (config: unknown, _integration: Integration, context?: IntegrationBindingContext) => {
        const parsed = githubConfigSchema.parse(config);
        const { owner, repo } = resolveRepo(context?.ticketProjectKey, "ticketProjectKey", {
          allowUnboundFallback: context === undefined,
        });
        const urls = resolveGitHubUrls(parsed.mode, parsed.baseUrl);
        return new GitHubIssueConnector({
          apiBaseUrl: urls.apiBaseUrl,
          owner,
          repo,
          token: getGitHubAccessToken(parsed),
          ...(parsed.virtualEngineerUserLogin !== undefined
            ? { virtualEngineerUserLogin: parsed.virtualEngineerUserLogin }
            : {}),
        });
      },
      intake: ["polling", "webhook"],
    },
    code_review: {
      assignmentModes: ["manual", "automatic"],
      intake: ["polling", "webhook"],
      createConnector: (config: unknown, _integration: Integration, context?: IntegrationBindingContext) => {
        const parsed = githubConfigSchema.parse(config);
        const { owner, repo } = resolveRepo(context?.repoKey, "repoKey", {
          allowUnboundFallback: context === undefined,
        });
        const urls = resolveGitHubUrls(parsed.mode, parsed.baseUrl);
        return new GitHubPullRequestReviewConnector({
          apiBaseUrl: urls.apiBaseUrl,
          owner,
          repo,
          token: getGitHubAccessToken(parsed),
          ...(parsed.virtualEngineerUserLogin !== undefined
            ? { virtualEngineerUserLogin: parsed.virtualEngineerUserLogin }
            : {}),
        });
      },
      createReviewer: (cfg, _integration, workspaceRunner) => {
        const parsed = githubConfigSchema.parse(cfg);
        const urls = resolveGitHubUrls(parsed.mode, parsed.baseUrl);
        const token = getGitHubAccessToken(parsed);
        const host = deriveHost(parsed.mode, parsed.baseUrl);

        return {
          provider: new GitHubReviewProvider({
            apiBaseUrl: urls.apiBaseUrl,
            token,
            ...(parsed.virtualEngineerUserLogin !== undefined
              ? { virtualEngineerUserLogin: parsed.virtualEngineerUserLogin }
              : {}),
          }),
          buildCloneTarget: (details): { cloneUrl: string; sshKeyPath: null; sshKnownHostsPath: null } => {
            const slash = details.project.indexOf("/");
            const ownerSlug = slash > 0 ? details.project.slice(0, slash) : "";
            const repo = slash > 0 ? details.project.slice(slash + 1) : details.project;
            const cloneUrl = `https://x-access-token:${token}@${host}/${ownerSlug}/${repo}.git`;
            return { cloneUrl, sshKeyPath: null, sshKnownHostsPath: null };
          },
          applyPatchset: async (handle, details, signal): Promise<void> => {
            if (workspaceRunner.execGitInVolume === undefined) {
              throw new Error("workspaceRunner does not support execGitInVolume — cannot fetch GitHub PR ref");
            }
            const prRef = `pull/${details.changeNumber}/head`;
            const localBranch = `ve-review-pr-${details.changeNumber}`;
            await workspaceRunner.execGitInVolume(handle, ["fetch", "--depth=1", "origin", `${prRef}:${localBranch}`], undefined, signal);
            await workspaceRunner.execGitInVolume(handle, ["checkout", localBranch], undefined, signal);
          },
        };
      },
    },
    source_control: {
      createVcsConnector: (cfg: Record<string, unknown>, _integration: Integration, context, runtime) => {
        const parsed = githubConfigSchema.parse(cfg);
        const { owner, repo } = resolveRepo(context?.repoKey, "repoKey");
        const urls = resolveGitHubUrls(parsed.mode, parsed.baseUrl);
        const host = deriveHost(parsed.mode, parsed.baseUrl);
        const targetBranch = context?.targetBranch ?? parsed.targetBranch;
        return new GitHubVcsConnector({
          apiBaseUrl: urls.apiBaseUrl,
          host,
          owner,
          repo,
          token: getGitHubAccessToken(parsed),
          gitAuthorName: parsed.gitAuthorName,
          gitAuthorEmail: parsed.gitAuthorEmail,
          ...(targetBranch !== undefined ? { targetBranch } : {}),
        }, runtime?.gitRunner);
      },
    },
  },
};

/** Return the access token or undefined (discovery tolerates a missing token). */
function getGitHubAccessTokenSafe(config: Record<string, unknown>): string | undefined {
  const raw = config["token"];
  const token = typeof raw === "string" ? raw.trim() : "";
  return token.length > 0 ? token : undefined;
}
