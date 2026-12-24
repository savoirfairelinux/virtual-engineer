/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentUserProvider, makeCan } from "../../../src/admin/ui/authContext.js";
import { api } from "../../../src/admin/ui/api.js";
import { ConfigView } from "../../../src/admin/ui/views/ConfigView/index.js";
import type { ApiMe, ApiProjectDetail } from "../../../src/admin/ui/types.js";

const admin: ApiMe = {
  id: "admin-1",
  username: "admin",
  role: "admin",
  capabilities: { superuser: true, grants: {} },
};

describe("Configuration navigation guard", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "#config/system");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("explains missing project prerequisites and guards leaving the setup page", () => {
    window.history.replaceState({}, "", "#config/projects/new");
    render(
      <CurrentUserProvider value={{ user: admin, isAdmin: true, canOperate: true, can: makeCan(admin) }}>
        <ConfigView integrations={[]} plugins={[]} agents={[]} projects={[]} prompts={[]} oauthApps={[]}
          config={null} status={null} onRefresh={vi.fn()} />
      </CurrentUserProvider>,
    );

    fireEvent.change(screen.getByRole("combobox", { name: /^Type/ }), { target: { value: "coding" } });
    expect(screen.getByText(/No enabled coding agents/)).toBeTruthy();
    expect(screen.getByText(/No enabled ticketing integrations/)).toBeTruthy();
    expect(screen.getByText(/No enabled source control integrations/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create coding agent" })).toBeTruthy();
    const name = screen.getByRole("textbox", { name: /^Name/ });
    fireEvent.change(name, { target: { value: "Keep this draft" } });
    fireEvent.change(screen.getByRole("combobox", { name: /^Type/ }), { target: { value: "review" } });
    expect(screen.getByText(/No enabled review agents/)).toBeTruthy();
    expect(screen.getByText(/No enabled code review integrations/)).toBeTruthy();
    expect(screen.queryByText(/No enabled ticketing integrations/)).toBeNull();

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const setup = within(screen.getByRole("complementary")).getByRole("button", { name: /Integrations/ });
    fireEvent.click(setup);
    expect(confirm).toHaveBeenCalledWith("Discard unsaved changes?");
    expect(name).toHaveProperty("value", "Keep this draft");
    expect(window.location.hash).toBe("#config/projects/new");

    confirm.mockReturnValue(true);
    fireEvent.click(setup);
    expect(window.location.hash).toBe("#config/integrations");
  });

  it("registers dirty System settings with the parent navigation guard", async () => {
    const guardRef: { current: (() => boolean) | null } = { current: null };
    const { unmount } = render(
      <CurrentUserProvider value={{
        user: admin,
        isAdmin: true,
        canOperate: true,
        can: makeCan(admin),
      }}>
        <ConfigView
          integrations={[]}
          plugins={[]}
          agents={[]}
          projects={[]}
          prompts={[]}
          oauthApps={[]}
          config={{
            nodeEnv: "test",
            logLevel: "silent",
            pollingIntervalMs: 30000,
            maxAgentCycles: 3,
            maxRetryAttempts: 5,
            agentTimeoutMs: 3600000,
            ticketCloseMaxRetries: 5,
            ticketCloseRetryMinTimeoutMs: 5000,
          }}
          status={null}
          onRefresh={vi.fn()}
          onNavigationGuardChange={(nextGuard) => { guardRef.current = nextGuard; }}
        />
      </CurrentUserProvider>,
    );

    const pollingInput = screen.getAllByRole("spinbutton")[0];
    expect(pollingInput).toBeDefined();
    fireEvent.change(pollingInput!, { target: { value: "45" } });

    await waitFor(() => expect(guardRef.current).not.toBeNull());
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    expect(guardRef.current?.()).toBe(false);
    expect(confirm).toHaveBeenCalledWith("Discard unsaved changes?");
    expect(window.location.hash).toBe("#config/system");

    confirm.mockReturnValue(true);
    expect(guardRef.current?.()).toBe(true);

    unmount();
    expect(guardRef.current).toBeNull();
  });

  it("handles direct hash navigation between Configuration sections", async () => {
    const onSectionChange = vi.fn();
    render(
      <CurrentUserProvider value={{
        user: admin,
        isAdmin: true,
        canOperate: true,
        can: makeCan(admin),
      }}>
        <ConfigView
          integrations={[]}
          plugins={[]}
          agents={[]}
          projects={[]}
          prompts={[]}
          oauthApps={[]}
          config={null}
          status={null}
          onRefresh={vi.fn()}
          onSectionChange={onSectionChange}
        />
      </CurrentUserProvider>,
    );

    await waitFor(() => expect(onSectionChange).toHaveBeenLastCalledWith("system"));
    window.location.hash = "#config/projects";
    window.dispatchEvent(new HashChangeEvent("hashchange"));

    await screen.findByRole("heading", { name: "Projects" });
    await waitFor(() => expect(onSectionChange).toHaveBeenLastCalledWith("projects"));
  });

  it("organizes sections into fixed navigation groups", () => {
    window.history.replaceState({}, "", "#config/projects");
    render(
      <CurrentUserProvider value={{
        user: admin,
        isAdmin: true,
        canOperate: true,
        can: makeCan(admin),
      }}>
        <ConfigView
          integrations={[]}
          plugins={[]}
          agents={[]}
          projects={[]}
          prompts={[]}
          oauthApps={[]}
          config={null}
          status={null}
          onRefresh={vi.fn()}
        />
      </CurrentUserProvider>,
    );

    const navigation = screen.getByRole("complementary", { name: "Configuration sections" });
    expect(within(navigation).getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual([
      "Project workflows",
      "Connections",
      "Library",
      "Runtime safety",
      "Access control",
      "Operations & audit",
    ]);
    const buttonTexts = within(navigation).getAllByRole("button").map((button) => button.textContent ?? "");
    expect(buttonTexts[0]).toContain("Overview");
    expect(buttonTexts[1]).toContain("Projects");
    expect(within(within(navigation).getByRole("region", { name: "Connections" })).getByRole("button", { name: /Integrations/ })).toBeDefined();
    const library = within(within(navigation).getByRole("region", { name: "Library" }));
    expect(library.getByRole("button", { name: /Agents Library/ })).toBeDefined();
    expect(library.getByRole("button", { name: /Prompts/ })).toBeDefined();
    expect(buttonTexts.findIndex((text) => text.includes("Audit"))).toBeLessThan(buttonTexts.findIndex((text) => text.includes("System Settings")));
    expect(buttonTexts.findIndex((text) => text.includes("Exports"))).toBeGreaterThan(buttonTexts.findIndex((text) => text.includes("Audit")));
    expect(buttonTexts.findIndex((text) => text.includes("Exports"))).toBeLessThan(buttonTexts.findIndex((text) => text.includes("System Settings")));
    expect(buttonTexts.at(-1)).toContain("System Settings");
    expect(within(navigation).getByRole("button", { name: /Projects/, current: "page" })).toBeDefined();
  });

  it("opens a focused project edit from detail and keeps the discard guard", async () => {
    const project: ApiProjectDetail = {
      id: "project-1", name: "Platform", type: "coding", enabled: true, agentId: null,
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    };
    vi.spyOn(api, "get").mockImplementation((path) => {
      if (path.endsWith("/effective-configuration")) return Promise.reject(new Error("Offline"));
      if (path.endsWith("/vendor-components")) return Promise.resolve({ components: [] });
      return Promise.resolve({ project });
    });
    window.history.replaceState({}, "", "#config/projects/project-1");
    render(
      <CurrentUserProvider value={{ user: admin, isAdmin: true, canOperate: true, can: makeCan(admin) }}>
        <ConfigView integrations={[]} plugins={[]} agents={[]} projects={[project]} prompts={[]} oauthApps={[]}
          config={null} status={null} onRefresh={vi.fn()} />
      </CurrentUserProvider>,
    );

    const edit = await screen.findByRole("link", { name: "Edit ticket source" });
    expect(edit.getAttribute("href")).toBe("#config/projects/project-1/edit?focus=ticket-source");
    fireEvent.click(edit);
    const ticketing = await screen.findByRole("combobox", { name: /^Ticketing Integration/ });
    await waitFor(() => expect(document.activeElement).toBe(ticketing));
    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: "Changed" } });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(confirm).toHaveBeenCalledWith("Discard unsaved changes?");
    expect(window.location.hash).toBe("#config/projects/project-1/edit?focus=ticket-source");
  });

  it("opens the analytics export page from the Exports navigation entry", async () => {
    window.history.replaceState({}, "", "#config/exports");
    render(
      <CurrentUserProvider value={{ user: admin, isAdmin: true, canOperate: true, can: makeCan(admin) }}>
        <ConfigView integrations={[]} plugins={[]} agents={[]} projects={[]} prompts={[]}
          oauthApps={[]} config={null} status={null} onRefresh={vi.fn()} />
      </CurrentUserProvider>,
    );
    expect(screen.getByRole("heading", { name: "Exports", level: 1 })).toBeDefined();
    expect(screen.getByRole("button", { name: "Export audit trail" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Export analytics" }));
    expect(window.location.hash).toBe("#config/exports/analytics");
    expect(await screen.findByRole("combobox", { name: "Period" })).toBeDefined();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(window.location.hash).toBe("#config/exports");
  });

  it("does not expose the standalone OAuth apps page", async () => {
    window.history.replaceState({}, "", "#config/oauth");
    render(
      <CurrentUserProvider value={{
        user: admin,
        isAdmin: true,
        canOperate: true,
        can: makeCan(admin),
      }}>
        <ConfigView
          integrations={[]}
          plugins={[]}
          agents={[]}
          projects={[]}
          prompts={[]}
          oauthApps={[]}
          config={null}
          status={null}
          onRefresh={vi.fn()}
        />
      </CurrentUserProvider>,
    );

    const navigation = screen.getByRole("complementary", { name: "Configuration sections" });
    expect(within(navigation).queryByRole("button", { name: /OAuth Apps/ })).toBeNull();
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeDefined();
  });

  it("restores the current hash when direct dirty navigation is rejected", async () => {
    render(
      <CurrentUserProvider value={{
        user: admin,
        isAdmin: true,
        canOperate: true,
        can: makeCan(admin),
      }}>
        <ConfigView
          integrations={[]}
          plugins={[]}
          agents={[]}
          projects={[]}
          prompts={[]}
          oauthApps={[]}
          config={{
            nodeEnv: "test",
            logLevel: "silent",
            pollingIntervalMs: 30000,
            maxAgentCycles: 3,
            maxRetryAttempts: 5,
            agentTimeoutMs: 3600000,
            ticketCloseMaxRetries: 5,
            ticketCloseRetryMinTimeoutMs: 5000,
          }}
          status={null}
          onRefresh={vi.fn()}
        />
      </CurrentUserProvider>,
    );

    fireEvent.change(screen.getAllByRole("spinbutton")[0]!, { target: { value: "45" } });
    vi.spyOn(window, "confirm").mockReturnValue(false);
    window.location.hash = "#config/projects";
    window.dispatchEvent(new HashChangeEvent("hashchange"));

    await waitFor(() => expect(window.location.hash).toBe("#config/system"));
    expect(screen.getByRole("heading", { name: "System settings" })).toBeDefined();
  });

  it("marks System settings clean immediately after a successful save", async () => {
    const guardRef: { current: (() => boolean) | null } = { current: null };
    const onRefresh = vi.fn();
    vi.spyOn(api, "put").mockResolvedValue(undefined);
    render(
      <CurrentUserProvider value={{
        user: admin,
        isAdmin: true,
        canOperate: true,
        can: makeCan(admin),
      }}>
        <ConfigView
          integrations={[]}
          plugins={[]}
          agents={[]}
          projects={[]}
          prompts={[]}
          oauthApps={[]}
          config={{
            nodeEnv: "test",
            logLevel: "silent",
            pollingIntervalMs: 30000,
            maxAgentCycles: 3,
            maxRetryAttempts: 5,
            agentTimeoutMs: 3600000,
            ticketCloseMaxRetries: 5,
            ticketCloseRetryMinTimeoutMs: 5000,
          }}
          status={null}
          onRefresh={onRefresh}
          onNavigationGuardChange={(nextGuard) => { guardRef.current = nextGuard; }}
        />
      </CurrentUserProvider>,
    );

    fireEvent.change(screen.getAllByRole("spinbutton")[0]!, { target: { value: "45" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await screen.findByText("Settings saved.");
    const confirm = vi.spyOn(window, "confirm");
    expect(guardRef.current?.()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("saves the agent timeout in milliseconds", async () => {
    const put = vi.spyOn(api, "put").mockResolvedValue(undefined);
    render(
      <CurrentUserProvider value={{
        user: admin,
        isAdmin: true,
        canOperate: true,
        can: makeCan(admin),
      }}>
        <ConfigView
          integrations={[]}
          plugins={[]}
          agents={[]}
          projects={[]}
          prompts={[]}
          oauthApps={[]}
          config={{
            nodeEnv: "test",
            logLevel: "silent",
            pollingIntervalMs: 30000,
            maxAgentCycles: 3,
            maxRetryAttempts: 5,
            agentTimeoutMs: 3600000,
            ticketCloseMaxRetries: 5,
            ticketCloseRetryMinTimeoutMs: 5000,
          }}
          status={null}
          onRefresh={vi.fn()}
        />
      </CurrentUserProvider>,
    );

    fireEvent.change(screen.getByLabelText("Agent timeout (minutes)"), { target: { value: "15" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(put).toHaveBeenCalledWith("/api/admin/settings", { agentTimeoutMs: 900000 }));
  });

  it("marks a non-minute timeout as changed before normalizing it", async () => {
    const put = vi.spyOn(api, "put").mockResolvedValue(undefined);
    render(
      <CurrentUserProvider value={{
        user: admin,
        isAdmin: true,
        canOperate: true,
        can: makeCan(admin),
      }}>
        <ConfigView
          integrations={[]}
          plugins={[]}
          agents={[]}
          projects={[]}
          prompts={[]}
          oauthApps={[]}
          config={{
            nodeEnv: "test",
            logLevel: "silent",
            pollingIntervalMs: 30000,
            maxAgentCycles: 3,
            maxRetryAttempts: 5,
            agentTimeoutMs: 900001,
            ticketCloseMaxRetries: 5,
            ticketCloseRetryMinTimeoutMs: 5000,
          }}
          status={null}
          onRefresh={vi.fn()}
        />
      </CurrentUserProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(put).toHaveBeenCalledWith("/api/admin/settings", { agentTimeoutMs: 900000 }));
  });

  it("marks provider selection dirty but ignores provider search text", () => {
    window.history.replaceState({}, "", "#config/integrations/new");
    const guardRef: { current: (() => boolean) | null } = { current: null };
    render(
      <CurrentUserProvider value={{
        user: admin,
        isAdmin: true,
        canOperate: true,
        can: makeCan(admin),
      }}>
        <ConfigView
          integrations={[]}
          plugins={[{
            provider: "github",
            name: "GitHub",
            capabilities: [],
            domainCapabilities: ["issue_tracking"],
            requiredFields: [],
            agentConfigFields: [],
          }]}
          agents={[]}
          projects={[]}
          prompts={[]}
          oauthApps={[]}
          config={null}
          status={null}
          onRefresh={vi.fn()}
          onNavigationGuardChange={(nextGuard) => { guardRef.current = nextGuard; }}
        />
      </CurrentUserProvider>,
    );

    fireEvent.input(screen.getByRole("searchbox", { name: "Search integrations" }), { target: { value: "git" } });
    const confirm = vi.spyOn(window, "confirm");
    expect(guardRef.current?.()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /GitHub/ }));
    confirm.mockReturnValue(false);
    expect(guardRef.current?.()).toBe(false);
    expect(confirm).toHaveBeenCalledWith("Discard unsaved changes?");
  });

  it("does not swallow navigation after a canceled history traversal", async () => {
    const go = vi.spyOn(window.history, "go").mockImplementation(() => undefined);
    render(
      <CurrentUserProvider value={{
        user: admin,
        isAdmin: true,
        canOperate: true,
        can: makeCan(admin),
      }}>
        <ConfigView
          integrations={[]}
          plugins={[]}
          agents={[]}
          projects={[]}
          prompts={[]}
          oauthApps={[]}
          config={{
            nodeEnv: "test",
            logLevel: "silent",
            pollingIntervalMs: 30000,
            maxAgentCycles: 3,
            maxRetryAttempts: 5,
            agentTimeoutMs: 3600000,
            ticketCloseMaxRetries: 5,
            ticketCloseRetryMinTimeoutMs: 5000,
          }}
          status={null}
          onRefresh={vi.fn()}
        />
      </CurrentUserProvider>,
    );

    fireEvent.change(screen.getAllByRole("spinbutton")[0]!, { target: { value: "45" } });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    window.history.replaceState({ veConfigIndex: -1 }, "", "#config/projects");
    window.dispatchEvent(new PopStateEvent("popstate", { state: { veConfigIndex: -1 } }));

    expect(go).toHaveBeenCalledWith(1);
    window.history.replaceState({ veConfigIndex: 0 }, "", "#config/system");
    window.dispatchEvent(new PopStateEvent("popstate", { state: { veConfigIndex: 0 } }));

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: /Projects/ }));
    await screen.findByRole("heading", { name: "Projects" });
    expect(confirm).toHaveBeenCalledTimes(2);
  });
});