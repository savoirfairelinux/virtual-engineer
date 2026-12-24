/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../src/admin/ui/api.js";
import { CurrentUserProvider, makeCan } from "../../../src/admin/ui/authContext.js";
import { ConfigView, type ConfigViewData } from "../../../src/admin/ui/views/ConfigView/index.js";
import type { ApiAgent, ApiIntegration, ApiMe, ApiProjectDetail } from "../../../src/admin/ui/types.js";

const agent: ApiAgent = {
  id: "reviewer", name: "Team reviewer", type: "review", integrationId: null, enabled: true,
  maxConcurrent: 1, model: "auto", reviewStrategy: "ve_direct", systemPromptId: null,
  instructionsPromptId: null, feedbackInstructionsPromptId: null, createdAt: "", updatedAt: "",
};
const reviewConnection: ApiIntegration = {
  id: "review", name: "Review server", provider: "gerrit", enabled: true, capabilities: [],
  domainCapabilities: ["code_review"], reviewAssignmentModes: ["manual", "automatic"],
};
const created: ApiProjectDetail = {
  id: "created", name: "Platform", type: "review", enabled: true, agentId: agent.id,
  ownerUserId: "operator", createdAt: "", updatedAt: "",
};

function setup(grants: Record<string, "*" | string[]>, data: Partial<ConfigViewData> = {}, hash = "#config/projects/new"): void {
  window.history.replaceState({}, "", hash);
  const user: ApiMe = { id: "operator", username: "operator", role: "viewer", capabilities: { superuser: false, grants } };
  render(<CurrentUserProvider value={{ user, isAdmin: false, canOperate: false, can: makeCan(user) }}>
    <ConfigView integrations={[]} plugins={[]} agents={[]} projects={[]} prompts={[]} oauthApps={[]}
      config={null} status={null} onRefresh={vi.fn()} {...data} />
  </CurrentUserProvider>);
}

function chooseReview(): void {
  fireEvent.change(screen.getByRole("combobox", { name: /^Type/ }), { target: { value: "review" } });
}

describe("Project-first setup", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["Coding starter", "coding", /CI.+off/],
    ["Review starter", "review", /manual assignment/i],
  ])("opens %s in guided setup and explains its defaults without writing", (label, type, defaults) => {
    const post = vi.spyOn(api, "post");
    setup({ "project.read": "*", "project.create": "*" });
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(screen.getByRole("combobox", { name: /^Type/ })).toHaveProperty("value", type);
    expect(screen.getByText(defaults)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Preview behavior" })).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
  });

  it("uses a disabled create for a duplicate and requires a new review repository before confirmation", async () => {
    const source: ApiProjectDetail = {
      ...created, id: "source", name: "Original",
      reviewConfig: {
        integration: { id: reviewConnection.id, name: reviewConnection.name, provider: reviewConnection.provider },
        repos: ["old/repo"], assignmentMode: "automatic", branches: ["release"],
      },
      postCloneScript: "do-not-copy",
      skillSources: [{ source: "private/skills", skills: ["secret"] }],
    };
    const duplicate = { ...created, name: "Original (copy)", enabled: false };
    const post = vi.spyOn(api, "post").mockResolvedValue({ project: duplicate });
    const get = vi.spyOn(api, "get").mockImplementation(async (path) =>
      path.endsWith("/source") ? { project: source } :
        path.endsWith("/created") ? { project: duplicate } : { repositories: [] });
    const put = vi.spyOn(api, "put");
    const patch = vi.spyOn(api, "patch");
    setup({ "project.read": "*", "project.create": "*", "agent.read": "*" },
      { projects: [source], agents: [agent], integrations: [reviewConnection] }, "#config/projects/source");

    fireEvent.click(await screen.findByRole("button", { name: "Duplicate project" }));
    expect(window.location.hash).toBe("#config/projects/source/copy");
    expect(await screen.findByRole("textbox", { name: /^Name/ })).toHaveProperty("value", duplicate.name);
    expect(screen.getByText(/scripts.+not copied/i)).toBeTruthy();
    expect(screen.getByRole("combobox", { name: /^Agent/ })).toHaveProperty("value", agent.id);
    expect(screen.getByRole("combobox", { name: /^Type/ })).toHaveProperty("disabled", true);
    const connection = screen.getByRole("combobox", { name: /Review Integration/ });
    expect(connection).toHaveProperty("value", "");
    fireEvent.change(connection, { target: { value: reviewConnection.id } });
    expect(screen.getByLabelText("Reviewer assignment")).toHaveProperty("value", "manual");
    expect(screen.getByLabelText("Branches to review")).toHaveProperty("value", "");
    const repo = await screen.findByPlaceholderText("repo-a, repo-b");
    expect(repo).toHaveProperty("value", "");
    fireEvent.click(screen.getByRole("button", { name: "Preview behavior" }));
    expect(screen.getByText("Add at least one review repository")).toBeTruthy();
    await userEvent.type(repo, "old/repo, new/repo");
    fireEvent.click(screen.getByRole("button", { name: "Preview behavior" }));
    expect(screen.getByText(/not used by the source project/)).toBeTruthy();
    await userEvent.clear(repo);
    await userEvent.type(repo, "new/repo");
    fireEvent.click(screen.getByRole("button", { name: "Preview behavior" }));
    expect(screen.getByText(/starts disabled/i)).toBeTruthy();
    expect(post.mock.calls.filter(([path]) => path === "/api/admin/projects")).toHaveLength(0);
    expect(get.mock.calls.map(([path]) => path).some((path) => path.endsWith("/access") || path.endsWith("/vendor-components"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Create disabled project" }));
    await waitFor(() => expect(window.location.hash).toBe("#config/projects/created"));
    expect(post.mock.calls.filter(([path]) => path === "/api/admin/projects")).toEqual([["/api/admin/projects", {
      type: "review", name: duplicate.name, agentId: agent.id, enabled: false, postCloneScript: undefined, skillSources: [],
      reviewConfig: { integrationId: reviewConnection.id, repoKeys: ["new/repo"], assignmentMode: "manual", branches: [] },
    }, expect.objectContaining({ signal: expect.any(AbortSignal) })]]);
    expect(put).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it.each([
    { "project.read": ["source"] },
    { "project.read": ["other"], "project.create": "*" },
  ] satisfies Array<Record<string, "*" | string[]>>)("does not open a duplicate without create and source read access", async (grants) => {
    const get = vi.spyOn(api, "get").mockResolvedValue({ project: { ...created, id: "source" } });
    setup(grants, {}, "#config/projects/source/copy");
    expect(screen.queryByRole("heading", { name: "Duplicate Project" })).toBeNull();
    if ("project.create" in grants) {
      expect(await screen.findByText(/project is unavailable or you do not have access/)).toBeTruthy();
    } else {
      expect(get).not.toHaveBeenCalled();
    }
  });

  it("opens a direct coding duplicate link with no bound ticket or repository and rejects the old ticket scope", async () => {
    const tickets = { ...reviewConnection, id: "tickets", domainCapabilities: ["issue_tracking"] } satisfies ApiIntegration;
    const vcs = { ...reviewConnection, id: "vcs", domainCapabilities: ["source_control"] } satisfies ApiIntegration;
    const source: ApiProjectDetail = {
      ...created, id: "coding", type: "coding", name: "Coding project", reactToCiFailures: true,
      ticketSource: { integration: tickets, ticketProjectKey: "old-tickets" },
      pushTargets: [{ integrationId: vcs.id, repoKey: "old/repo", cloneUrl: "https://example.test/old.git",
        targetBranch: "release", role: "primary", commitOrder: 1, localPath: "." }],
    };
    const post = vi.spyOn(api, "post").mockResolvedValue({ project: { ...source, id: "created", enabled: false } });
    vi.spyOn(api, "get").mockImplementation(async (path) =>
      path.endsWith("/coding") ? { project: source } :
        path.endsWith("/created") ? { project: { ...source, id: "created" } } : {});
    setup({ "project.read": ["coding", "created"], "project.create": "*" }, {
      agents: [{ ...agent, type: "coding", enabled: false }, { ...agent, id: "coder", type: "coding" }],
      integrations: [tickets, vcs],
    }, "#config/projects/coding/copy");
    const ticketing = await screen.findByRole("combobox", { name: /Ticketing Integration/ });
    const repository = screen.getByRole("combobox", { name: /VCS Integration/ });
    const agentField = screen.getByRole("combobox", { name: /^Agent/ });
    expect(ticketing).toHaveProperty("value", "");
    expect(repository).toHaveProperty("value", "");
    expect(agentField).toHaveProperty("value", "");
    expect(screen.getByLabelText(/Clone URL/)).toHaveProperty("value", "");
    fireEvent.change(ticketing, { target: { value: tickets.id } });
    const ticketKey = await screen.findByPlaceholderText("PROJECT_KEY");
    fireEvent.change(ticketKey, { target: { value: "old-tickets" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview behavior" }));
    expect(screen.getByText(/different ticket source/i)).toBeTruthy();
    fireEvent.change(ticketKey, { target: { value: "new-tickets" } });
    fireEvent.change(repository, { target: { value: vcs.id } });
    fireEvent.change(await screen.findByPlaceholderText("repo-name"), { target: { value: "new/repo" } });
    fireEvent.change(screen.getByLabelText(/Clone URL/), { target: { value: "https://example.test/new.git" } });
    fireEvent.change(agentField, { target: { value: "coder" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview behavior" }));
    expect(post.mock.calls.filter(([path]) => path === "/api/admin/projects")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Create disabled project" }));
    await waitFor(() => expect(post.mock.calls.filter(([path]) => path === "/api/admin/projects")).toEqual([["/api/admin/projects", expect.objectContaining({
      type: "coding", enabled: false, reactToCiFailures: false, agentId: "coder",
      ticketSource: { integrationId: tickets.id, ticketProjectKey: "new-tickets" },
      pushTargets: [expect.objectContaining({ repoKey: "new/repo", targetBranch: "main" })],
    }), expect.objectContaining({ signal: expect.any(AbortSignal) })]]));
  });

  it.each([true, false])("previews the review behavior, then posts once (readable: %s)", async (readable) => {
    const post = vi.spyOn(api, "post").mockResolvedValue({ project: created });
    vi.spyOn(api, "get").mockImplementation(async (path) => path.endsWith("/created") ? { project: created } : { repositories: [] });
    setup({ "project.read": readable ? "*" : ["other"], "project.create": "*" }, {
      agents: [agent], integrations: [reviewConnection, { ...reviewConnection, id: "other", name: "Other server" }],
    });
    expect(screen.queryByRole("combobox", { name: /Review Integration/ })).toBeNull();
    chooseReview();
    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: created.name } });
    const connection = screen.getByRole("combobox", { name: /Review Integration/ });
    expect(connection).toHaveProperty("value", "");
    fireEvent.change(connection, { target: { value: reviewConnection.id } });
    fireEvent.change(screen.getByLabelText("Reviewer assignment"), { target: { value: "automatic" } });
    fireEvent.change(screen.getByLabelText("Branches to review"), { target: { value: "main, release" } });
    const repo = await screen.findByPlaceholderText("repo-a, repo-b");
    await userEvent.type(repo, "platform/core, platform/tools");
    fireEvent.change(screen.getByRole("combobox", { name: /^Agent/ }), { target: { value: agent.id } });
    expect(screen.queryByRole("button", { name: "Create project" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Preview behavior" }));
    expect(screen.getByRole("heading", { name: "Behavior preview" })).toBeTruthy();
    const preview = within(screen.getByRole("region", { name: "Behavior preview" }));
    expect(preview.getByText(/each new revision/i)).toBeTruthy();
    expect(preview.getByText(/platform\/core, platform\/tools/)).toBeTruthy();
    expect(preview.getByText(/main, release/)).toBeTruthy();
    expect(post.mock.calls.filter(([path]) => path === "/api/admin/projects")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Create project" }));
    await waitFor(() => expect(window.location.hash).toBe(readable ? "#config/projects/created" : "#config/projects"));
    if (readable) expect(await screen.findByRole("heading", { name: "Platform" })).toBeTruthy();
    expect(post.mock.calls.filter(([path]) => path === "/api/admin/projects")).toEqual([["/api/admin/projects", expect.objectContaining({
      type: "review", name: created.name, agentId: agent.id,
      reviewConfig: { integrationId: reviewConnection.id, repoKeys: ["platform/core", "platform/tools"], assignmentMode: "automatic", branches: ["main", "release"] },
    }), expect.objectContaining({ signal: expect.any(AbortSignal) })]]);
  });

  it("keeps the project draft and URL when cancelling dependency setup", () => {
    setup({ "project.read": "*", "project.create": "*", "integration.create": "*", "integration.read": "*" }, {
      plugins: [{ provider: "gerrit", name: "Gerrit", capabilities: [], domainCapabilities: ["code_review"], requiredFields: [], agentConfigFields: [] }],
    });
    chooseReview();
    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: "Keep this draft" } });
    expect(screen.queryByRole("button", { name: "Create review agent" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add review connection" }));
    const confirm = vi.spyOn(window, "confirm");
    expect(screen.getByRole("dialog", { name: "Add Integration" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: /^Name/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: /^Name/ })).toHaveProperty("value", "Keep this draft");
    expect(window.location.hash).toBe("#config/projects/new");

    fireEvent.click(screen.getByRole("button", { name: "Add review connection" }));
    fireEvent.click(screen.getByRole("button", { name: /Gerrit/ }));
    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: "Discard only this connection" } });
    confirm.mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(confirm).toHaveBeenCalledWith("Discard unsaved dependency changes?");
    expect(screen.getByRole("dialog", { name: "Add Integration" })).toBeTruthy();
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("textbox", { name: /^Name/ })).toHaveProperty("value", "Keep this draft");
  });

  it("uses the review agent form with standard prompts and selects only the agent just created", async () => {
    const engine: ApiIntegration = { ...reviewConnection, id: "engine", name: "Engine", provider: "aider", domainCapabilities: ["agent_execution"] };
    const post = vi.spyOn(api, "post").mockResolvedValue({ agent: { ...agent, integrationId: engine.id } });
    setup({ "project.read": "*", "project.create": "*", "agent.create": "*", "agent.read": "*" }, {
      integrations: [engine],
      prompts: [
        { id: "system_review", label: "Review system", promptType: "system", content: "", updatedAt: "", builtin: true },
        { id: "instructions_review", label: "Review instructions", promptType: "instructions", content: "", updatedAt: "", builtin: true },
      ],
    });
    chooseReview();
    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: "Draft review project" } });
    fireEvent.click(screen.getByRole("button", { name: "Create review agent" }));
    const type = screen.getByRole("combobox", { name: /^Type/ });
    expect(type).toHaveProperty("value", "review");
    expect(type).toHaveProperty("disabled", true);
    expect(screen.getByText("Standard review")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: agent.name } });
    fireEvent.change(screen.getByRole("combobox", { name: /^Agent Integration/ }), { target: { value: engine.id } });
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: /^Agent/ })).toHaveProperty("value", agent.id));
    expect(post.mock.calls.filter(([path]) => path === "/api/admin/agents")).toEqual([["/api/admin/agents", expect.objectContaining({
      type: "review", integrationId: engine.id, systemPromptId: "system_review", instructionsPromptId: "instructions_review",
    })]]);
    expect(screen.getByRole("textbox", { name: /^Name/ })).toHaveProperty("value", "Draft review project");
    expect(window.location.hash).toBe("#config/projects/new");
  });

  it("uses the existing integration form and binds the new connection without clearing the draft", async () => {
    const post = vi.spyOn(api, "post").mockImplementation(async (path) => path.endsWith("/test")
      ? { success: true }
      : { integration: reviewConnection });
    vi.spyOn(api, "get").mockResolvedValue({ repositories: [] });
    const refresh = vi.fn();
    setup({ "project.read": "*", "project.create": "*", "integration.create": "*", "integration.read": "*" }, {
      onRefresh: refresh,
      plugins: [
        { provider: "gerrit", name: "Gerrit", capabilities: [], domainCapabilities: ["code_review"], requiredFields: [], agentConfigFields: [] },
        { provider: "redmine", name: "Redmine", capabilities: [], domainCapabilities: ["issue_tracking"], requiredFields: [], agentConfigFields: [] },
      ],
    });
    chooseReview();
    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: "Draft project" } });
    fireEvent.click(screen.getByRole("button", { name: "Add review connection" }));
    expect(screen.queryByRole("button", { name: /Redmine/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Gerrit/ }));
    fireEvent.change(screen.getByRole("textbox", { name: /Name/ }), { target: { value: reviewConnection.name } });
    fireEvent.click(screen.getByRole("button", { name: "Add integration" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: /Review Integration/ })).toHaveProperty("value", reviewConnection.id));
    expect(post.mock.calls.map(([path]) => path).filter((path) => !path.endsWith("/discover")))
      .toEqual(["/api/admin/integrations/test", "/api/admin/integrations"]);
    expect(refresh).toHaveBeenCalledOnce();
    expect(screen.getByRole("textbox", { name: /^Name/ })).toHaveProperty("value", "Draft project");
    expect(window.location.hash).toBe("#config/projects/new");
  });

  it("previews and saves multiple coding repositories, including one absent from discovery", async () => {
    const codingAgent: ApiAgent = { ...agent, name: "Coder", type: "coding" };
    const source: ApiIntegration = {
      ...reviewConnection, id: "git", name: "Source control", domainCapabilities: ["source_control"],
      discoveredResources: { repositories: [{ key: "team/discovered", name: "Discovered repo", cloneUrlHttp: "https://example.test/discovered.git", defaultBranch: "release" }] },
    };
    const tickets: ApiIntegration = { ...reviewConnection, id: "tickets", provider: "redmine", name: "Tickets", domainCapabilities: ["issue_tracking"] };
    vi.spyOn(api, "get").mockImplementation(async (path) => path.includes("/branches") ? { branches: ["release"] } : {});
    const post = vi.spyOn(api, "post").mockResolvedValue({ project: { ...created, type: "coding" } });
    setup({ "project.read": "*", "project.create": "*" }, { agents: [codingAgent], integrations: [tickets, source] });
    fireEvent.change(screen.getByRole("combobox", { name: /^Type/ }), { target: { value: "coding" } });
    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: "Platform" } });
    fireEvent.change(screen.getByRole("combobox", { name: /Ticketing Integration/ }), { target: { value: tickets.id } });
    fireEvent.change(await screen.findByPlaceholderText("PROJECT_KEY"), { target: { value: "platform" } });
    fireEvent.change(screen.getByRole("combobox", { name: /VCS Integration/ }), { target: { value: source.id } });
    fireEvent.click(await screen.findByRole("button", { name: "— select —" }));
    fireEvent.click(screen.getByRole("button", { name: /Discovered repo/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add repository" }));
    const second = within(screen.getByRole("group", { name: "Repository #2" }));
    fireEvent.change(second.getByRole("combobox", { name: /VCS Integration/ }), { target: { value: source.id } });
    fireEvent.click(await second.findByRole("button", { name: "Enter repository key manually" }));
    fireEvent.change(second.getByPlaceholderText("repo-name"), { target: { value: "team/manual" } });
    fireEvent.change(second.getByLabelText(/Clone URL/), { target: { value: "https://example.test/manual.git" } });
    fireEvent.click(await second.findByRole("button", { name: "Enter branch manually" }));
    fireEvent.change(second.getByPlaceholderText("main"), { target: { value: "stable" } });
    fireEvent.change(screen.getByRole("combobox", { name: /^Agent/ }), { target: { value: codingAgent.id } });
    fireEvent.click(screen.getByRole("button", { name: "Preview behavior" }));
    const preview = within(screen.getByRole("region", { name: "Behavior preview" }));
    expect(preview.getByText(/polls Tickets for assigned tickets in platform/)).toBeTruthy();
    expect(preview.getByText("team/discovered on release via Source control")).toBeTruthy();
    expect(preview.getByText("team/manual on stable via Source control")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to setup" }));
    expect(second.getByPlaceholderText("main")).toHaveProperty("value", "stable");
    fireEvent.click(screen.getByRole("button", { name: "Preview behavior" }));
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));
    await waitFor(() => expect(post.mock.calls.filter(([path]) => path === "/api/admin/projects")).toEqual([["/api/admin/projects", expect.objectContaining({
      type: "coding", ticketSource: { integrationId: tickets.id, ticketProjectKey: "platform" },
      pushTargets: [
        expect.objectContaining({ repoKey: "team/discovered", targetBranch: "release", localPath: "." }),
        expect.objectContaining({ repoKey: "team/manual", targetBranch: "stable", localPath: "manual" }),
      ],
    }), expect.objectContaining({ signal: expect.any(AbortSignal) })]]));
  });
});
