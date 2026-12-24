/** @vitest-environment jsdom */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CurrentUserProvider, makeCan, makeHasPermission } from "../../../src/admin/ui/authContext.js";
import { ConfigView, type ConfigViewData } from "../../../src/admin/ui/views/ConfigView/index.js";
import {
  canAccessConfigSection,
  canAccessConfigRoute,
  canViewConfiguration,
} from "../../../src/admin/ui/views/ConfigView/configPermissions.js";
import { canViewProjectStatistics } from "../../../src/admin/ui/views/ConfigView/ProjectsSection.js";
import type { ConfigSectionId } from "../../../src/admin/ui/views/ConfigView/configRouting.js";
import type { ApiAgent, ApiIntegration, ApiMe, ApiProject, ApiPrompt } from "../../../src/admin/ui/types.js";
import { api } from "../../../src/admin/ui/api.js";
import { Icon } from "../../../src/admin/ui/components/Icon.js";
import type { EffectiveProjectConfigurationResponse } from "../../../src/admin/effectiveProjectConfiguration.js";

const integration: ApiIntegration = {
  id: "integration-1",
  provider: "github",
  name: "Primary GitHub",
  enabled: true,
  capabilities: [],
  domainCapabilities: ["issue_tracking"],
};

const agent: ApiAgent = {
  id: "agent-1",
  name: "Coding agent",
  type: "coding",
  integrationId: integration.id,
  enabled: true,
  maxConcurrent: 1,
  model: "auto",
  reviewStrategy: "ve_direct",
  systemPromptId: null,
  instructionsPromptId: null,
  feedbackInstructionsPromptId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const project: ApiProject = {
  id: "project-1",
  name: "Scoped project",
  type: "coding",
  enabled: true,
  agentId: agent.id,
  ownerUserId: "limited-user",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const prompt: ApiPrompt = {
  id: "custom-prompt",
  label: "Custom prompt",
  content: "Instructions",
  promptType: "instructions",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const baseProps: ConfigViewData = {
  integrations: [integration],
  plugins: [],
  agents: [agent],
  projects: [project],
  prompts: [prompt],
  oauthApps: [],
  config: {
    nodeEnv: "test",
    logLevel: "silent",
    pollingIntervalMs: 30000,
    maxAgentCycles: 3,
    maxRetryAttempts: 5,
    agentTimeoutMs: 3600000,
    ticketCloseMaxRetries: 5,
    ticketCloseRetryMinTimeoutMs: 5000,
  },
  status: null,
  onRefresh: vi.fn(),
};

function renderWithGrants(hash: string, grants: Record<string, "*" | string[]>, data: Partial<ConfigViewData> = {}) {
  window.history.replaceState({}, "", hash);
  const user: ApiMe = {
    id: "limited-user",
    username: "limited",
    role: "viewer",
    capabilities: { superuser: false, grants },
  };
  return render(
    <CurrentUserProvider value={{
      user,
      isAdmin: false,
      canOperate: false,
      can: makeCan(user),
    }}>
      <ConfigView {...baseProps} {...data} />
    </CurrentUserProvider>,
  );
}

describe("Configuration PBAC", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("requires the admin role for analytics export even with every policy grant", () => {
    const allow = () => true;
    expect(canAccessConfigRoute(allow, allow, { section: "exports", mode: "analytics" })).toBe(false);
    expect(canAccessConfigRoute(allow, allow, { section: "exports", mode: "analytics" }, true)).toBe(true);
  });

  it("preserves audit export access without granting analytics export", () => {
    const auditOnly = (permission: string) => permission === "audit.read";
    expect(canAccessConfigSection(auditOnly, "exports")).toBe(true);
    expect(canAccessConfigRoute(auditOnly, auditOnly, { section: "exports", mode: "audit" })).toBe(true);
    expect(canAccessConfigRoute(auditOnly, auditOnly, { section: "exports", mode: "analytics" })).toBe(false);
    expect(canAccessConfigSection(() => false, "exports")).toBe(false);
  });

  it("shows only audit export to audit readers and denies direct analytics navigation", async () => {
    vi.spyOn(api, "get").mockResolvedValue({ entries: [], total: 0, actions: [], limit: 50, offset: 0 });
    const onSectionChange = vi.fn();
    renderWithGrants("#config/exports", { "audit.read": "*", "overview.read": "*" }, { onSectionChange });
    expect(screen.getByRole("heading", { name: "Exports", level: 1 })).toBeDefined();
    expect(screen.getByRole("button", { name: "Export audit trail" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Export analytics" })).toBeNull();
    await act(async () => {
      window.location.hash = "#config/exports/analytics";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await waitFor(() => expect(onSectionChange).toHaveBeenLastCalledWith("overview"));
    expect(screen.queryByRole("heading", { name: "Export analytics" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Period" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Download CSV" })).toBeNull();
  });

  it("creates a private editable copy without mutating the built-in template", async () => {
    const template: ApiPrompt = { ...prompt, id: "system_generic_code", label: "Default system", promptType: "system", builtin: true };
    const copyLabel = "Default system (copy 2)";
    const post = vi.spyOn(api, "post").mockResolvedValue({
      prompt: { ...template, id: "private-copy", label: copyLabel, builtin: false, content: "Private content" },
    });
    const put = vi.spyOn(api, "put");
    renderWithGrants("#config/prompts/system_generic_code", {
      "prompt.read": "*", "prompt.create": "*", "prompt.write": "*",
    }, { prompts: [template, { ...prompt, label: "Default system (copy)" }] });
    expect(screen.queryByRole("button", { name: "Edit prompt" })).toBeNull();
    const icon = screen.getByRole("button", { name: "Create private copy" }).querySelector("path")?.getAttribute("d");
    const fallback = render(<Icon name="dot" />);
    expect(icon).toBeTruthy();
    expect(icon).not.toBe(fallback.container.querySelector("path")?.getAttribute("d"));
    fallback.unmount();
    fireEvent.click(screen.getByRole("button", { name: "Create private copy" }));
    await screen.findByRole("button", { name: "Create prompt" });
    expect(screen.getByRole("heading", { name: "Copy Prompt — Default system" })).toBeDefined();
    expect(screen.getByText("This saves a prompt to the library. It does not apply it to any agent.")).toBeDefined();
    expect(post).not.toHaveBeenCalled();
    const label = screen.getByDisplayValue(copyLabel) as HTMLInputElement;
    expect(label.readOnly).toBe(false);
    fireEvent.change(screen.getByDisplayValue(template.content), { target: { value: "Private content" } });
    fireEvent.click(screen.getByRole("button", { name: "Create prompt" }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/api/admin/prompts", {
      label: copyLabel, content: "Private content", promptType: "system",
    }));
    expect(post).toHaveBeenCalledOnce();
    expect(put).not.toHaveBeenCalled();
    expect(template.content).toBe("Instructions");
    expect(window.location.hash).toBe("#config/prompts/private-copy");
    expect(await screen.findByText("Prompt saved to the library. No agents were changed.")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Go to agents" })).toBeNull();
  });

  it("offers an explicit next step after creating a prompt when agents can be edited", async () => {
    const newPrompt = { ...prompt, id: "new-prompt", label: "New instructions" };
    const post = vi.spyOn(api, "post").mockResolvedValue({ prompt: newPrompt });
    const put = vi.spyOn(api, "put");
    renderWithGrants("#config/prompts/new", {
      "prompt.read": "*", "prompt.create": "*", "agent.read": "*", "agent.write": [agent.id],
    }, { prompts: [prompt, newPrompt] });
    fireEvent.change(screen.getByRole("textbox", { name: /Label/ }), { target: { value: newPrompt.label } });
    fireEvent.change(screen.getByRole("textbox", { name: /Content/ }), { target: { value: newPrompt.content } });
    fireEvent.click(screen.getByRole("button", { name: "Create prompt" }));
    await screen.findByRole("heading", { name: "Prompt — New instructions" });
    expect(screen.getByText("Prompt saved to the library. No agents were changed.")).toBeDefined();
    expect(window.location.hash).toBe("#config/prompts/new-prompt");
    fireEvent.click(screen.getByRole("button", { name: "Go to agents" }));
    expect(window.location.hash).toBe("#config/agents");
    expect(post).toHaveBeenCalledOnce();
    expect(put).not.toHaveBeenCalled();
  });

  it("confirms creation without opening a newly saved prompt outside the reader's scope", async () => {
    vi.spyOn(api, "post").mockResolvedValue({ prompt: { ...prompt, id: "not-readable" } });
    renderWithGrants("#config/prompts/custom-prompt/copy", {
      "prompt.read": [prompt.id], "prompt.create": "*",
    });
    fireEvent.click(screen.getByRole("button", { name: "Create prompt" }));
    expect(await screen.findByText("Prompt saved to the library. No agents were changed.")).toBeDefined();
    expect(window.location.hash).toBe("#config/prompts");
  });

  it("guards edited private copies on navigation and unload, then clears on save", async () => {
    const guardRef: { current: (() => boolean) | null } = { current: null };
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    vi.spyOn(api, "post").mockResolvedValue({ prompt: { ...prompt, id: "new-copy" } });
    renderWithGrants("#config/prompts/custom-prompt/copy", {
      "prompt.read": "*", "prompt.create": "*",
    }, { onNavigationGuardChange: guard => { guardRef.current = guard; } });
    expect(guardRef.current?.()).toBe(true);
    fireEvent.change(screen.getByDisplayValue(prompt.content), { target: { value: "Unsaved copy" } });
    expect(guardRef.current?.()).toBe(false);
    expect(confirm).toHaveBeenCalledWith("Discard unsaved changes?");
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(window.location.hash).toBe("#config/prompts/custom-prompt/copy");
    expect(screen.getByDisplayValue("Unsaved copy")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Create prompt" }));
    await screen.findByText("Prompt saved to the library. No agents were changed.");
    expect(window.location.hash).toBe("#config/prompts/new-copy");
    confirm.mockClear();
    expect(guardRef.current?.()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("distinguishes homonymous prompts in the list", () => {
    renderWithGrants("#config/prompts", { "prompt.read": "*" }, {
      prompts: [
        { ...prompt, id: "system_generic_code", builtin: true },
        { ...prompt, id: "private-one" },
        { ...prompt, id: "private-two" },
      ],
    });
    for (const suffix of ["built-in", "private-one", "private-two"]) {
      expect(screen.getByLabelText(`Open prompt Custom prompt (${suffix})`)).toBeDefined();
    }
  });

  it("keeps direct built-in edit routes read-only even with prompt.write", () => {
    renderWithGrants("#config/prompts/system_generic_code/edit", {
      "prompt.read": "*", "prompt.write": "*",
    }, { prompts: [{ ...prompt, id: "system_generic_code", builtin: true }] });
    expect((screen.getByDisplayValue(prompt.content) as HTMLTextAreaElement).readOnly).toBe(true);
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create private copy" })).toBeNull();
  });

  it("does not offer private copies without prompt.create", () => {
    renderWithGrants("#config/prompts/system_generic_code", { "prompt.read": "*" }, {
      prompts: [{ ...prompt, id: "system_generic_code", builtin: true }],
    });
    expect(screen.queryByRole("button", { name: "Create private copy" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit prompt" })).toBeNull();
  });

  it("uses the statistics permission for project statistics deep links", () => {
    expect(canAccessConfigRoute(
      () => false,
      (permission) => permission === "project.read" || permission === "project.statistics.read",
      { section: "projects", mode: "statistics", id: "project-1" },
    )).toBe(true);
    expect(canAccessConfigRoute(
      () => false,
      (permission) => permission === "project.read" || permission === "project.write",
      { section: "projects", mode: "statistics", id: "project-1" },
    )).toBe(false);
  });

  it("matches server statistics visibility: admin or direct owner only", () => {
    const owner: ApiMe = {
      id: "limited-user",
      username: "owner",
      role: "operator",
      capabilities: { superuser: false, grants: {} },
    };
    const delegate: ApiMe = {
      ...owner,
      id: "delegate-user",
      username: "delegate",
    };

    expect(canViewProjectStatistics(project, owner, false, true)).toBe(true);
    expect(canViewProjectStatistics(project, delegate, false, true)).toBe(false);
    expect(canViewProjectStatistics(project, null, true, true)).toBe(true);
    expect(canViewProjectStatistics({ ...project, ownerUserId: null }, owner, false, true)).toBe(false);
  });

  it("requires the statistics permission as well as admin or direct-owner access", () => {
    const owner: ApiMe = {
      id: "limited-user",
      username: "owner",
      role: "operator",
      capabilities: { superuser: false, grants: {} },
    };

    expect(canViewProjectStatistics(project, owner, false, false)).toBe(false);
    expect(canViewProjectStatistics(project, owner, false, true)).toBe(true);
    expect(canViewProjectStatistics(project, null, true, false)).toBe(false);
  });

  it("resolves dynamic owner and registered-user grants against resource ownership", () => {
    const user: ApiMe = {
      id: "owner-1",
      username: "owner",
      role: "operator",
      capabilities: {
        superuser: false,
        grants: { "project.owner": ["project-1"] },
        resourceOwnerGrants: ["agent.write"],
        projectOwnerGrants: ["project.write"],
        registeredUserGrants: ["prompt.read"],
      },
    };
    const can = makeCan(user);

    expect(can("agent.write", "agent-1", "owner-1")).toBe(true);
    expect(can("agent.write", "agent-2", "owner-2")).toBe(false);
    expect(can("prompt.read", "legacy-prompt", null)).toBe(true);
    expect(can("prompt.read", "private-prompt", "owner-2")).toBe(false);
    expect(can("project.write", "project-1", "owner-2")).toBe(true);
    expect(makeHasPermission(user)("agent.write")).toBe(true);
  });

  it("loads and switches the selected group's existing project access", async () => {
    window.history.replaceState({}, "", "#config/projects/project-1");
    vi.spyOn(api, "get").mockResolvedValue({
      grants: [
        {
          groupId: "writers",
          groupName: "Writers",
          permissions: ["project.read", "project.write"],
        },
        {
          groupId: "operators",
          groupName: "Operators",
          permissions: ["project.read", "task.read", "task.operate"],
        },
      ],
      availableGroups: [
        { id: "writers", name: "Writers" },
        { id: "operators", name: "Operators" },
      ],
    });
    const user: ApiMe = {
      id: "limited-user",
      username: "project-owner",
      role: "operator",
      capabilities: {
        superuser: false,
        grants: {},
        resourceOwnerGrants: ["project.read", "project.owner"],
      },
    };

    render(
      <CurrentUserProvider value={{
        user,
        isAdmin: false,
        canOperate: true,
        can: makeCan(user),
      }}>
        <ConfigView {...baseProps} />
      </CurrentUserProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Access" }));

    await waitFor(() => {
      expect((screen.getByRole("checkbox", { name: "Edit project" }) as HTMLInputElement).checked).toBe(true);
    });
    expect((screen.getByRole("checkbox", { name: "Read tasks" }) as HTMLInputElement).checked).toBe(false);

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "operators" } });
    await waitFor(() => {
      expect((screen.getByRole("checkbox", { name: "Operate tasks" }) as HTMLInputElement).checked).toBe(true);
    });
    expect((screen.getByRole("checkbox", { name: "Edit project" }) as HTMLInputElement).checked).toBe(false);
  });

  it.each<[ConfigSectionId, string]>([
    ["overview", "overview.read"],
    ["integrations", "integration.read"],
    ["agents", "agent.read"],
    ["projects", "project.read"],
    ["prompts", "prompt.read"],
    ["users", "user.manage"],
    ["groups", "policy.manage"],
    ["policies", "policy.manage"],
    ["audit", "audit.read"],
    ["system", "system.read"],
  ])("maps %s visibility to %s", (section, permission) => {
    const user: ApiMe = {
      id: "viewer-with-grant",
      username: "viewer-with-grant",
      role: "viewer",
      capabilities: { superuser: false, grants: { [permission]: "*" } },
    };
    const hasPermission = makeHasPermission(user);

    expect(canAccessConfigSection(hasPermission, section)).toBe(true);
    expect(canViewConfiguration(hasPermission)).toBe(true);
  });

  it("does not expose Configuration for standalone OAuth permissions", () => {
    const user: ApiMe = {
      id: "oauth-reader",
      username: "oauth-reader",
      role: "viewer",
      capabilities: { superuser: false, grants: { "oauth.read": "*" } },
    };

    expect(canViewConfiguration(makeHasPermission(user))).toBe(false);
  });

  it("shows Projects for a user with only scoped project read grants", () => {
    renderWithGrants("#config/projects", { "project.read": [project.id] });

    expect(screen.getByRole("heading", { name: "Projects" })).toBeDefined();
    expect(screen.getByRole("button", { name: /Projects/, current: "page" })).toBeDefined();
  });

  it("shows only granted sections and falls back from a denied deep link", () => {
    renderWithGrants("#config/projects", { "prompt.read": "*" });

    expect(screen.getByRole("heading", { name: "Prompts" })).toBeDefined();
    const navigation = screen.getByRole("complementary", { name: "Configuration sections" });
    expect(within(navigation).getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual([
      "Library",
    ]);
    expect(within(navigation).getByRole("button", { name: /Prompts/ })).toBeDefined();
    expect(within(navigation).queryByRole("button", { name: /Projects/ })).toBeNull();
    expect(within(navigation).queryByRole("button", { name: /Overview/ })).toBeNull();
  });

  it("uses separate integration write, operate, and delete permissions", () => {
    const { unmount } = renderWithGrants("#config/integrations", {
      "integration.read": "*",
      "integration.create": "*",
      "integration.write": "*",
    });

    expect(screen.getByRole("button", { name: "Add integration" })).toBeDefined();
    expect(screen.queryByRole("switch", { name: "Integration Primary GitHub enabled" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();

    unmount();
    renderWithGrants("#config/integrations", {
      "integration.read": "*",
      "integration.operate": "*",
      "integration.delete": "*",
    });

    expect(screen.queryByRole("button", { name: "Add integration" })).toBeNull();
    expect(screen.getByRole("switch", { name: "Integration Primary GitHub enabled" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Delete" })).toBeDefined();
  });

  it("rejects direct create routes without the required create permission", () => {
    renderWithGrants("#config/agents/new", { "agent.read": "*" });

    expect(screen.getByRole("heading", { name: "Agents library" })).toBeDefined();
    expect(screen.queryByRole("heading", { name: "New agent" })).toBeNull();
  });

  it("applies scoped project permissions to row mutations", () => {
    renderWithGrants("#config/projects", {
      "project.read": "*",
      "project.write": [project.id],
      "project.operate": [project.id],
    });

    expect(screen.queryByRole("button", { name: "New project" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit" })).toBeDefined();
    expect(screen.getByRole("switch", { name: "Project Scoped project enabled" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("shows masked preview fields but no edit links to a scoped project reader", async () => {
    const unavailable = { status: "unavailable" } as const;
    const preview: EffectiveProjectConfigurationResponse = {
      diagnostics: [{ target: "agent", issue: "unavailable" }, { target: "ticket-source", issue: "missing" }],
      effectiveConfiguration: {
        projectId: project.id, projectType: "coding", agent: unavailable, provider: unavailable,
        model: unavailable, standingRules: unavailable, taskInstructions: unavailable, review: null,
        retry: {
          instructions: unavailable,
          limits: { status: "resolved", source: "workflow_settings", value: { maxAgentCycles: 3, maxRetryAttempts: 5 } },
          reactToCiFailures: { status: "resolved", source: "project", value: true },
        },
      },
    };
    vi.spyOn(api, "get").mockImplementation((path) => Promise.resolve(
      path.endsWith("/effective-configuration") ? preview : { project },
    ));
    renderWithGrants(`#config/projects/${project.id}`, { "project.read": [project.id], "project.write": ["other-project"] });
    const content = within(screen.getByRole("region", { name: "What will run" }));
    expect(await content.findAllByText("Unavailable")).toHaveLength(6);
    const diagnostics = within(screen.getByRole("region", { name: "Configuration diagnostics" }));
    expect(diagnostics.getByText("Ticket source is not configured.")).toBeTruthy();
    expect(diagnostics.queryByRole("link")).toBeNull();
    expect(screen.queryByText(agent.name)).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("link", { name: /^Edit / })).toBeNull();
  });

  it("gates agent, prompt, and System mutations by exact permission", () => {
    const { unmount: unmountAgent } = renderWithGrants("#config/agents", {
      "agent.read": "*",
      "agent.create": "*",
      "agent.write": "*",
    });
    expect(screen.getByRole("button", { name: "New agent" })).toBeDefined();
    expect(screen.queryByRole("switch", { name: "Agent Coding agent enabled" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    unmountAgent();

    const { unmount: unmountPrompt } = renderWithGrants("#config/prompts", {
      "prompt.read": "*",
      "prompt.create": "*",
      "prompt.write": "*",
    });
    expect(screen.getByRole("button", { name: "New prompt" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    unmountPrompt();

    renderWithGrants("#config/system", { "system.read": "*" });
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    for (const input of screen.getAllByRole("spinbutton")) {
      expect((input as HTMLInputElement).disabled).toBe(true);
    }
  });
});