/** @vitest-environment jsdom */
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../src/admin/ui/api.js";
import { CurrentUserProvider, makeCan } from "../../../src/admin/ui/authContext.js";
import type { ApiMe } from "../../../src/admin/ui/types.js";
import { ConfigView, type ConfigViewData } from "../../../src/admin/ui/views/ConfigView/index.js";

const admin: ApiMe = { id: "admin", username: "admin", role: "admin", capabilities: { superuser: true, grants: {} } };
const stamp = "2026-01-01";
const data: ConfigViewData = {
  projects: [
    { id: "atlas", name: "Atlas Project", type: "coding", enabled: true, agentId: null, createdAt: stamp, updatedAt: stamp },
    { id: "other", name: "Other Project", type: "coding", enabled: true, agentId: null, createdAt: stamp, updatedAt: stamp },
  ],
  agents: [{
    id: "builder", name: "Build Agent", type: "coding", enabled: true, integrationId: null, maxConcurrent: null,
    model: null, reviewStrategy: "ve_direct", systemPromptId: null, instructionsPromptId: null,
    feedbackInstructionsPromptId: null, createdAt: stamp, updatedAt: stamp,
  }],
  prompts: [
    { id: "guide/v2", label: "Release Guide", content: "unindexedpromptbody", promptType: "instructions", updatedAt: stamp },
    { id: "personal", label: "My Prompt", content: "", promptType: "system", ownerUserId: "viewer", updatedAt: stamp },
    { id: "private", label: "Private Prompt", content: "", promptType: "system", ownerUserId: "someone-else", updatedAt: stamp },
  ],
  integrations: [{
    id: "github", provider: "github", name: "Central Connection", enabled: true, capabilities: [],
    domainCapabilities: [], config: { token: "unindexedconnectionsecret" },
  }],
  plugins: [],
  oauthApps: [],
  config: {
    nodeEnv: "test", logLevel: "silent", pollingIntervalMs: 30000, maxAgentCycles: 3,
    maxRetryAttempts: 5, agentTimeoutMs: 3600000, ticketCloseMaxRetries: 5, ticketCloseRetryMinTimeoutMs: 5000,
  },
  status: null,
  onRefresh: vi.fn(),
};

function renderSearch(hash = "#config/projects", user = admin) {
  window.history.replaceState({}, "", hash);
  vi.spyOn(api, "get").mockResolvedValue({
    engines: [], installStateKnown: true, rebuildRequired: false,
    current: { version: "0.0.0" }, latest: null, latestError: null, checkedAt: 0,
    updateAvailable: false, updaterInstalled: false, request: null, status: null, inProgress: false,
  });
  render(
    <CurrentUserProvider value={{ user, isAdmin: user.role === "admin", canOperate: false, can: makeCan(user) }}>
      <ConfigView {...data} />
    </CurrentUserProvider>,
  );
  const search = within(screen.getByRole("search", { name: "Configuration settings" }));
  const input = search.getByRole("searchbox", { name: "Search settings" });
  return { search, input, query: (value: string) => fireEvent.change(input, { target: { value } }) };
}

describe("Configuration settings search", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["retry", /System Settings/i, "#config/system"],
    ["target BRANCH", /Projects/i, "#config/projects"],
    ["instructions", /Agents Library/i, "#config/agents"],
    ["  atlas PROJECT ", /Atlas Project/i, "#config/projects/atlas"],
    ["build agent", /Build Agent/i, "#config/agents/builder"],
    ["release guide", /Release Guide/i, "#config/prompts/guide%2Fv2"],
    ["central connection", /Central Connection/i, "#config/integrations/github"],
  ] as const)("finds %s and opens its stable route", async (term, name, hash) => {
    const { search, query, input } = renderSearch("#config/prompts");
    query(term);
    const result = search.getByRole("link", { name });
    expect(result.getAttribute("href")).toBe(hash);
    await userEvent.click(result);
    expect(window.location.hash).toBe(hash);
    expect(input).toHaveProperty("value", "");
  });

  it("excludes prompt bodies and connection configuration from global search", () => {
    const { search, query } = renderSearch();
    for (const term of ["unindexedpromptbody", "unindexedconnectionsecret"]) {
      query(term);
      expect(search.queryByRole("link")).toBeNull();
      expect(search.getByRole("status").textContent).toMatch(/no settings found/i);
    }
  });

  it("honors section, scoped resource, and ownership permissions", () => {
    const viewer: ApiMe = {
      id: "viewer", username: "viewer", role: "viewer",
      capabilities: { superuser: false, grants: { "project.read": ["atlas"] }, resourceOwnerGrants: ["prompt.read"] },
    };
    const { search, query } = renderSearch("#config/projects", viewer);
    query("project");
    expect(search.getByRole("link", { name: /Atlas Project/i })).toBeDefined();
    expect(search.queryByRole("link", { name: /Other Project/i })).toBeNull();
    query("prompt");
    expect(search.getByRole("link", { name: /My Prompt/i })).toBeDefined();
    expect(search.queryByRole("link", { name: /Private Prompt/i })).toBeNull();
    for (const term of ["retry", "build agent", "central connection"]) {
      query(term);
      expect(search.queryByRole("link")).toBeNull();
    }
  });

  it("supports Enter to open the first match and Tab and Escape on result links", async () => {
    const { search, input } = renderSearch();
    const keyboard = userEvent.setup();
    await keyboard.click(input);
    await keyboard.type(input, "release guide");
    await keyboard.tab();
    expect(document.activeElement).toBe(search.getByRole("link", { name: /Release Guide/ }));
    await keyboard.keyboard("{Escape}");
    expect(document.activeElement).toBe(input);
    expect(search.queryByRole("link")).toBeNull();
    await keyboard.type(input, "release guide{Enter}");
    expect(window.location.hash).toBe("#config/prompts/guide%2Fv2");
    expect(document.activeElement?.tagName).toBe("H1");
    expect(document.activeElement?.textContent).toContain("Release Guide");
  });

  it("keeps dirty settings and search results when navigation is rejected", async () => {
    const { search, query } = renderSearch("#config/system");
    const polling = screen.getAllByRole("spinbutton")[0];
    if (!polling) throw new Error("Expected polling interval field");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.change(polling, { target: { value: "45" } });
    query("branch");
    expect(confirm).not.toHaveBeenCalled();
    const target = search.getByRole("link", { name: /Projects/i });
    await userEvent.click(target);
    expect(confirm).toHaveBeenCalledWith("Discard unsaved changes?");
    expect(window.location.hash).toBe("#config/system");
    expect(polling).toHaveProperty("value", "45");
    confirm.mockReturnValue(true);
    await userEvent.click(target);
    expect(window.location.hash).toBe("#config/projects");
  });
});
