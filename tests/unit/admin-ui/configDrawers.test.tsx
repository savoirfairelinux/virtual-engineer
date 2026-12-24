/** @vitest-environment jsdom */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../../../src/admin/ui/api.js";
import {
  AgentDrawer,
  IntegrationDrawer,
  ProjectDrawer,
  agentReasoningEffort,
  integrationEndpoint,
} from "../../../src/admin/ui/views/ConfigView/ConfigDrawers.js";
import type { ApiAgent, ApiIntegration, ApiProject, ApiProjectDetail } from "../../../src/admin/ui/types.js";
import type { EffectiveProjectConfiguration } from "../../../src/admin/effectiveProjectConfiguration.js";

const unavailable = { status: "unavailable" } as const;
const previewProject: ApiProject = {
  id: "project/preview", name: "Preview", type: "coding", enabled: true, agentId: "hidden-agent",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z",
};

afterEach(() => vi.restoreAllMocks());

function integration(provider: string, config: Record<string, string>, overrides: Partial<ApiIntegration> = {}): ApiIntegration {
  return {
    id: `int-${provider}`,
    provider,
    name: `${provider} main`,
    enabled: true,
    capabilities: [],
    domainCapabilities: [],
    config,
    ...overrides,
  };
}

function agent(overrides: Partial<ApiAgent> = {}): ApiAgent {
  return {
    id: "agent-1",
    name: "Coder",
    type: "coding",
    integrationId: "int-copilot",
    enabled: true,
    maxConcurrent: 2,
    model: "gpt-5",
    reviewStrategy: "ve_direct",
    systemPromptId: null,
    instructionsPromptId: null,
    feedbackInstructionsPromptId: null,
    modelConfig: { providerOptions: { reasoningEffort: "high" } },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    ...overrides,
  };
}

function rowValue(label: string): string | null {
  const key = screen.queryAllByText(label, { selector: ".detail-key" })[0];
  return key?.nextElementSibling?.textContent ?? null;
}

describe("integrationEndpoint", () => {
  it("uses SSH host and port for Gerrit, defaulting the port to 29418", () => {
    expect(integrationEndpoint(integration("gerrit", { sshHost: "review.example.com", sshPort: "2222" })))
      .toEqual({ host: "review.example.com", port: "2222" });
    expect(integrationEndpoint(integration("gerrit", { sshHost: "gerrit" })))
      .toEqual({ host: "gerrit", port: "29418" });
  });

  it("parses host and port from a base URL, inferring the scheme default", () => {
    expect(integrationEndpoint(integration("redmine", { baseUrl: "http://redmine:3000" })))
      .toEqual({ host: "redmine", port: "3000" });
    expect(integrationEndpoint(integration("gitlab", { gitlabMode: "self-hosted", baseUrl: "https://gitlab.example.com" })))
      .toEqual({ host: "gitlab.example.com", port: "443" });
  });

  it("falls back to the public SaaS host for GitHub.com and GitLab.com", () => {
    expect(integrationEndpoint(integration("github", { mode: "github.com" })))
      .toEqual({ host: "github.com", port: "443" });
    expect(integrationEndpoint(integration("gitlab", { gitlabMode: "gitlab.com" })))
      .toEqual({ host: "gitlab.com", port: "443" });
  });

  it("returns null when the integration has no network endpoint", () => {
    expect(integrationEndpoint(integration("copilot", {}))).toBeNull();
    expect(integrationEndpoint(integration("redmine", { baseUrl: "not a url" }))).toBeNull();
  });
});

describe("agentReasoningEffort", () => {
  it("reads the provider reasoning effort option", () => {
    expect(agentReasoningEffort(agent())).toBe("high");
    expect(agentReasoningEffort(agent({ modelConfig: {} }))).toBeNull();
  });
});

describe("Config drawers", () => {
  beforeEach(() => {
    vi.spyOn(api, "get").mockImplementation(() => new Promise(() => undefined));
  });

  it("refreshes shared configuration after a local save without losing the save notice", async () => {
    const configuration: EffectiveProjectConfiguration = {
      projectId: previewProject.id, projectType: "coding", agent: unavailable,
      provider: unavailable, model: unavailable, standingRules: unavailable,
      taskInstructions: unavailable,
      retry: {
        instructions: unavailable,
        limits: { status: "resolved", source: "workflow_settings", value: { maxAgentCycles: 3, maxRetryAttempts: 5 } },
        reactToCiFailures: { status: "resolved", source: "project", value: false },
      },
      review: null,
    };
    vi.mocked(api.get).mockResolvedValueOnce({ effectiveConfiguration: configuration })
      .mockResolvedValueOnce({
        instructions: { id: "prompt", label: "Shared", source: "agent", content: "Shared text" },
        revision: "revision", canCustomize: true, canReset: false,
      })
      .mockResolvedValue({ effectiveConfiguration: configuration });
    vi.spyOn(api, "put").mockResolvedValue(undefined);
    const onConfigurationChanged = vi.fn();
    const onClose = vi.fn();
    const { rerender } = render(<ProjectDrawer item={previewProject} onClose={onClose} onConfigurationChanged={onConfigurationChanged} />);
    fireEvent.click(await screen.findByRole("button", { name: "Manage task instructions" }));
    fireEvent.click(await screen.findByRole("button", { name: "Customize for this project" }));
    fireEvent.change(screen.getByRole("textbox", { name: /Task instructions replacement/ }), { target: { value: "Only here" } });
    fireEvent.click(screen.getByRole("button", { name: "Save replacement" }));
    expect(await screen.findByText("Project task instructions applied.")).toBeTruthy();
    expect(onConfigurationChanged).toHaveBeenCalledOnce();
    rerender(<ProjectDrawer item={{ ...previewProject, updatedAt: "2026-01-03T00:00:00Z" }}
      onClose={onClose} onConfigurationChanged={onConfigurationChanged} />);
    expect(screen.getByText("Project task instructions applied.")).toBeTruthy();
  });

  it("retrieves the coding preview, shows provenance, and retries without exposing server errors", async () => {
    const effectiveConfiguration: EffectiveProjectConfiguration = {
      projectId: previewProject.id, projectType: "coding",
      agent: { status: "resolved", source: "project", value: { id: "agent", name: "Build bot" } },
      provider: { status: "resolved", source: "integration", value: { id: "integration", name: "Engineering", provider: "copilot" } },
      model: { status: "default", source: "provider_default" },
      standingRules: unavailable,
      taskInstructions: { status: "resolved", source: "agent", value: { id: "initial", label: "Start a task" } },
      retry: {
        instructions: { status: "resolved", source: "project_override", value: { id: "retry", label: "Handle feedback" } },
        limits: { status: "resolved", source: "workflow_settings", value: { maxAgentCycles: 3, maxRetryAttempts: 5 } },
        reactToCiFailures: { status: "resolved", source: "project", value: false },
      },
      review: null,
    };
    const get = vi.spyOn(api, "get").mockRejectedValueOnce(new ApiError(500, "private-token"))
      .mockResolvedValueOnce({
        effectiveConfiguration: { ...effectiveConfiguration, credentials: "private-token" },
        diagnostics: [
          { target: "ticket-source", issue: "missing" },
          { target: "task-instructions", issue: "wrong-type", source: "agent" },
          { target: "standing-rules", issue: "unavailable", id: "hidden-prompt" },
        ],
      });
    const navigate = vi.fn();
    render(<ProjectDrawer item={previewProject} onClose={vi.fn()} onEdit={vi.fn()} onNavigate={navigate} />);

    const preview = within(screen.getByRole("region", { name: "What will run" }));
    expect(preview.getByRole("status").textContent).toMatch(/loading/i);
    expect((await preview.findByRole("alert")).textContent).toMatch(/could not load/i);
    fireEvent.click(preview.getByRole("button", { name: "Retry preview" }));
    expect(await preview.findByText("Handle feedback")).toBeTruthy();
    expect(get).toHaveBeenCalledWith("/api/admin/projects/project%2Fpreview/effective-configuration", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(get).toHaveBeenCalledTimes(2);
    expect(preview.getByText("Project override")).toBeTruthy();
    expect(preview.getByText("Provider default")).toBeTruthy();
    expect(preview.getByText("Engineering (copilot)")).toBeTruthy();
    expect(preview.getByText("Off")).toBeTruthy();
    expect(preview.getAllByText("Workflow settings")).toHaveLength(2);
    expect(preview.getByText("Unavailable")).toBeTruthy();
    expect(screen.queryByText("private-token")).toBeNull();
    const diagnostics = within(screen.getByRole("region", { name: "Configuration diagnostics" }));
    expect(diagnostics.getByText(/does not test provider connectivity/i)).toBeTruthy();
    expect(diagnostics.getByText(/standing rules could not be checked/i)).toBeTruthy();
    const fix = diagnostics.getByRole("link", { name: "Edit ticket source" });
    expect(fix.getAttribute("href")).toBe("#config/projects/project%2Fpreview/edit?focus=ticket-source");
    fireEvent.click(fix);
    expect(navigate).toHaveBeenCalledWith({ section: "projects", mode: "edit", id: previewProject.id, focus: "ticket-source" });
    const openAgent = diagnostics.getByRole("link", { name: "Open agent settings" });
    expect(openAgent.getAttribute("href")).toBe("#config/agents/agent");
    fireEvent.click(openAgent);
    expect(navigate).toHaveBeenCalledWith({ section: "agents", mode: "detail", id: "agent" });
    expect(diagnostics.getAllByRole("link")).toHaveLength(2);
    expect(diagnostics.queryByText(/hidden-prompt/)).toBeNull();
  });

  it("shows native review without a model override or coding retry controls", async () => {
    const project = { ...previewProject, type: "review" } as const;
    const effectiveConfiguration: EffectiveProjectConfiguration = {
      projectId: project.id, projectType: "review", agent: unavailable, provider: unavailable,
      model: { status: "default", source: "native_review" }, standingRules: unavailable,
      taskInstructions: unavailable, retry: null,
      review: {
        strategy: { status: "resolved", source: "agent", value: "codex_native" },
        depth: { status: "default", source: "built_in", value: "standard" },
      },
    };
    vi.spyOn(api, "get").mockResolvedValueOnce({
      effectiveConfiguration, diagnostics: [{ target: "review-source", issue: "missing" }],
    });
    render(<ProjectDrawer item={project} onClose={vi.fn()} />);

    const preview = within(screen.getByRole("region", { name: "What will run" }));
    expect(await preview.findByText("Codex native")).toBeTruthy();
    expect(preview.getByText("Managed by native review")).toBeTruthy();
    expect(preview.getByText("Built-in default")).toBeTruthy();
    expect(preview.queryByText(/Retry instructions/)).toBeNull();
    expect(screen.queryByText("hidden-agent")).toBeNull();
    expect(screen.queryByRole("link", { name: /^Edit / })).toBeNull();
    const diagnostics = within(screen.getByRole("region", { name: "Configuration diagnostics" }));
    expect(diagnostics.getByText(/review source is not configured/i)).toBeTruthy();
    expect(diagnostics.queryByRole("link")).toBeNull();
  });

  it("does not retry a denied preview or expose the denial details", async () => {
    vi.spyOn(api, "get").mockRejectedValueOnce(new ApiError(403, "private-policy"));
    render(<ProjectDrawer item={previewProject} onClose={vi.fn()} />);
    const preview = within(screen.getByRole("region", { name: "What will run" }));
    expect((await preview.findByRole("status", { name: "Preview unavailable" })).textContent).toMatch(/unavailable/i);
    expect(preview.queryByRole("button")).toBeNull();
    expect(screen.queryByText("private-policy")).toBeNull();
  });

  it("aborts the previous preview when the selected project changes", () => {
    const get = vi.mocked(api.get);
    const onClose = vi.fn();
    const { rerender } = render(<ProjectDrawer item={previewProject} onClose={onClose} />);
    const signal = get.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    rerender(<ProjectDrawer item={{ ...previewProject, id: "other" }} onClose={onClose} />);
    expect(signal?.aborted).toBe(true);
    expect(get.mock.lastCall?.[0]).toBe("/api/admin/projects/other/effective-configuration");
  });
  it("shows host and port in the integration drawer", () => {
    render(<IntegrationDrawer item={integration("gerrit", { sshHost: "review.example.com", sshPort: "29419" })} onClose={() => undefined} />);
    expect(rowValue("Host")).toBe("review.example.com");
    expect(rowValue("Port")).toBe("29419");
  });

  it("shows the agent integration and reasoning effort", () => {
    render(
      <AgentDrawer
        item={agent()}
        prompts={[]}
        integrations={[integration("copilot", {}, { name: "Copilot Org" })]}
        onClose={() => undefined}
      />,
    );
    expect(rowValue("Integration")).toBe("Copilot Org · copilot");
    expect(rowValue("Reasoning effort")).toBe("high");
  });

  it("shows provider default when no reasoning effort is configured", () => {
    render(<AgentDrawer item={agent({ modelConfig: {} })} prompts={[]} integrations={[]} onClose={() => undefined} />);
    expect(rowValue("Reasoning effort")).toBe("default");
    expect(rowValue("Integration")).toBe("int-copilot");
  });

  it("shows ticket source, push targets, and options for a coding project", () => {
    const project: ApiProject = {
      id: "proj-1",
      name: "Platform",
      type: "coding",
      enabled: true,
      agentId: "agent-1",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
    };
    const detail: ApiProjectDetail = {
      ...project,
      skillSources: [{ source: "git@example.com:skills.git", skills: ["a", "b"] }],
      ticketSource: { integration: { id: "int-redmine", name: "Redmine", provider: "redmine" }, ticketProjectKey: "platform" },
      pushTargets: [{
        integrationId: "int-gerrit",
        repoKey: "platform/core",
        cloneUrl: "ssh://gerrit/platform/core",
        targetBranch: "main",
        role: "primary",
        commitOrder: 0,
        localPath: ".",
      }],
      gerritTopicOverride: "ve-topic",
      reactToCiFailures: true,
      postReviewLinkToTicket: false,
      useFullTicketUrlInCommits: true,
      postCloneScript: "secret-script",
    };
    render(<ProjectDrawer item={project} detail={detail} onClose={() => undefined} />);

    expect(screen.getByText("Polls its ticket source for new coding tasks.")).toBeTruthy();
    expect(rowValue("Ticket source")).toBe("Redmine · redmine");
    expect(rowValue("Ticket project")).toBe("platform");
    expect(screen.getByText("platform/core")).toBeTruthy();
    expect(screen.getByText("main · primary")).toBeTruthy();
    expect(rowValue("Gerrit topic")).toBe("ve-topic");
    expect(rowValue("React to CI failures")).toBe("yes");
    expect(rowValue("Post review link")).toBe("no");
    expect(rowValue("Skill sources")).toBe("1 source · 2 skills");
    const advanced = screen.getByText("Advanced settings").closest("details");
    expect(advanced?.open).toBe(true);
    expect(screen.queryByText("secret-script")).toBeNull();
    expect(screen.queryByText("ssh://gerrit/platform/core")).toBeNull();
  });

  it("shows review integration, repositories, and assignment mode for a review project", () => {
    const project: ApiProject = {
      id: "proj-2",
      name: "Reviews",
      type: "review",
      enabled: true,
      agentId: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
    };
    const detail: ApiProjectDetail = {
      ...project,
      reviewConfig: {
        integration: { id: "int-github", name: "GitHub", provider: "github" },
        repos: ["org/a", "org/b"],
        assignmentMode: "automatic",
      },
    };
    render(<ProjectDrawer item={project} detail={detail} onClose={() => undefined} />);

    expect(screen.getByText("Accepts new review tasks for its configured repositories.")).toBeTruthy();
    expect(screen.queryByText(/Polling ticket source/i)).toBeNull();
    expect(rowValue("Review source")).toBe("GitHub · github");
    expect(rowValue("Repositories")).toBe("org/a, org/b");
    expect(rowValue("Assignment")).toBe("automatic");
    expect(rowValue("Branches")).toBe("All branches");
  });

  it("lists the selected review branches", () => {
    const project: ApiProject = {
      id: "proj-3",
      name: "Branch reviews",
      type: "review",
      enabled: false,
      agentId: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
    };
    const detail: ApiProjectDetail = {
      ...project,
      reviewConfig: {
        integration: { id: "int-gerrit", name: "Gerrit", provider: "gerrit" },
        repos: ["platform/api"],
        assignmentMode: "manual",
        branches: ["main", "python"],
      },
    };
    render(<ProjectDrawer item={project} detail={detail} onClose={() => undefined} />);

    expect(rowValue("Branches")).toBe("main, python");
    expect(screen.getByText("Does not accept new review tasks.")).toBeTruthy();
  });

  it("labels install-all skill sources without claiming zero skills", () => {
    const project: ApiProject = {
      id: "proj-skills", name: "Skills", type: "coding", enabled: true, agentId: null,
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z",
    };
    render(<ProjectDrawer
      item={project}
      detail={{ ...project, skillSources: [{ source: "skills.git", skills: [], installAll: true }] }}
      onClose={() => undefined}
    />);
    expect(rowValue("Skill sources")).toBe("1 source · all skills");
  });
});
