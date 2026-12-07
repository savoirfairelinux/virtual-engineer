/** @vitest-environment jsdom */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ConfigPageSurface } from "../../../src/admin/ui/views/ConfigView/ConfigPageSurface.js";
import { IntegrationFormModal } from "../../../src/admin/ui/views/ConfigView/IntegrationFormModal.js";
import { PromptFormModal } from "../../../src/admin/ui/views/ConfigView/PromptFormModal.js";
import { Field, FieldInput, Modal } from "../../../src/admin/ui/components/Modal.js";
import { Drawer } from "../../../src/admin/ui/components/Drawer.js";
import { RowCard } from "../../../src/admin/ui/components/RowCard.js";
import { Toggle } from "../../../src/admin/ui/components/Toggle.js";
import type { ApiPlugin, DomainCapability } from "../../../src/admin/ui/types.js";

const GENERATED_PUBLIC_KEY = "ssh-ed25519 AAAATEST virtual-engineer-gerrit";

function renderGeneratedSshIntegration(): void {
  render(createElement(IntegrationFormModal, {
    integration: {
      id: "gerrit-1",
      provider: "gerrit",
      name: "Primary Gerrit",
      enabled: true,
      capabilities: ["source_control"],
      domainCapabilities: ["source_control"],
      config: {
        sshPrivateKeyEnc: "********",
        sshPublicKey: GENERATED_PUBLIC_KEY,
      },
    },
    plugins: [{
      provider: "gerrit",
      name: "Gerrit",
      capabilities: ["source_control"],
      domainCapabilities: ["source_control"],
      requiredFields: [],
      agentConfigFields: [],
      supportsSshAuth: true,
    }],
    onClose: vi.fn(),
    onSaved: vi.fn(),
    onDirtyChange: vi.fn(),
  }));
}

async function openNewGitHubIntegration(onSaved = vi.fn()): Promise<ReturnType<typeof vi.fn>> {
  render(createElement(IntegrationFormModal, {
    plugins: [{
      provider: "github",
      name: "GitHub",
      capabilities: [],
      domainCapabilities: ["issue_tracking"],
      requiredFields: [],
      agentConfigFields: [],
    }],
    onClose: vi.fn(),
    onSaved,
    onDirtyChange: vi.fn(),
  }));

  fireEvent.click(screen.getByRole("button", { name: /GitHub/ }));
  fireEvent.change(screen.getByLabelText(/Name/), { target: { value: "Primary GitHub" } });
  return onSaved;
}

function replaceProperty(target: object, propertyKey: PropertyKey, value: unknown): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(target, propertyKey);
  Object.defineProperty(target, propertyKey, { configurable: true, value });
  return () => {
    if (descriptor) {
      Object.defineProperty(target, propertyKey, descriptor);
    } else {
      Reflect.deleteProperty(target, propertyKey);
    }
  };
}

describe("ConfigPageSurface", () => {
  it("renders modal content as an inline form page", () => {
    const html = renderToStaticMarkup(createElement(
      ConfigPageSurface,
      null,
      createElement(Modal, {
        title: "New integration",
        sub: "Connect a provider",
        onClose: vi.fn(),
        footer: createElement("button", null, "Save"),
        children: createElement("label", null, "Provider name"),
      }),
    ));

    expect(html).toContain('class="config-entity-page config-form-page"');
    expect(html).toContain("New integration");
    expect(html).toContain("Provider name");
    expect(html).toContain("Save");
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain("modal-scrim");
  });

  it("renders drawer content as an inline detail page", () => {
    const html = renderToStaticMarkup(createElement(
      ConfigPageSurface,
      null,
      createElement(Drawer, {
        eyebrow: "Integration",
        title: "Primary GitHub",
        onClose: vi.fn(),
        footer: createElement("button", null, "Edit"),
        children: createElement("p", null, "Enabled"),
      }),
    ));

    expect(html).toContain('class="config-entity-page config-detail-page"');
    expect(html).toContain("Primary GitHub");
    expect(html).toContain("Enabled");
    expect(html).toContain("Edit");
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain("drawer-scrim");
  });

  it("marks the provider picker as a responsive grid", () => {
    const html = renderToStaticMarkup(createElement(
      ConfigPageSurface,
      null,
      createElement(IntegrationFormModal, {
        plugins: [{
          provider: "github",
          name: "GitHub",
          capabilities: [],
          domainCapabilities: ["issue_tracking"],
          requiredFields: [],
          agentConfigFields: [],
        }],
        onClose: vi.fn(),
        onSaved: vi.fn(),
        onDirtyChange: vi.fn(),
      }),
    ));

    expect(html).toContain('class="config-provider-grid"');
  });

  it("filters integration providers by capability and lists every capability", async () => {
    const user = userEvent.setup();
    const plugin = (provider: string, name: string, domainCapabilities: DomainCapability[]): ApiPlugin => ({
      provider, name, capabilities: [], domainCapabilities, requiredFields: [], agentConfigFields: [],
    });
    render(createElement(IntegrationFormModal, {
      plugins: [
        plugin("github", "GitHub", ["issue_tracking", "code_review", "source_control"]),
        plugin("redmine", "Redmine", ["issue_tracking"]),
        plugin("copilot", "GitHub Copilot", ["agent_execution"]),
      ],
      onClose: vi.fn(),
      onSaved: vi.fn(),
      onDirtyChange: vi.fn(),
    }));

    const filters = screen.getByRole("group", { name: "Filter by capability" });
    expect(within(filters).getAllByRole("button").map((b) => b.textContent))
      .toEqual(["All", "Ticketing", "Code review", "Source control", "Agents"]);
    expect(within(filters).getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true");

    const github = screen.getByRole("button", { name: /^GitHub:\s*ticketing,\s*code review,\s*source control$/ });
    expect(within(github).getByText("source control")).toBeDefined();

    await user.click(within(filters).getByRole("button", { name: "Agents" }));
    expect(within(filters).getByRole("button", { name: "Agents" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /GitHub Copilot/ })).toBeDefined();
    expect(screen.queryByRole("button", { name: /Redmine/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^GitHub:\s*ticketing,\s*code review,\s*source control$/ })).toBeNull();

    await user.click(within(filters).getByRole("button", { name: "Source control" }));
    expect(screen.getByRole("button", { name: /^GitHub:\s*ticketing,\s*code review,\s*source control$/ })).toBeDefined();
    expect(screen.queryByRole("button", { name: /GitHub Copilot/ })).toBeNull();

    await user.click(within(filters).getByRole("button", { name: "Source control" }));
    expect(within(filters).getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /Redmine/ })).toBeDefined();
  });

  it("filters integration providers and clears the search", async () => {
    const user = userEvent.setup();
    render(createElement(IntegrationFormModal, {
      plugins: [
        {
          provider: "github",
          name: "GitHub",
          capabilities: [],
          domainCapabilities: ["issue_tracking", "code_review"],
          requiredFields: [],
          agentConfigFields: [],
        },
        {
          provider: "redmine",
          name: "Redmine",
          capabilities: [],
          domainCapabilities: ["issue_tracking"],
          requiredFields: [],
          agentConfigFields: [],
        },
      ],
      onClose: vi.fn(),
      onSaved: vi.fn(),
      onDirtyChange: vi.fn(),
    }));

    const search = screen.getByRole("searchbox", { name: "Search integrations" });
    await user.type(search, "git");

    expect(screen.getByRole("button", { name: /GitHub/ })).toBeDefined();
    expect(screen.queryByRole("button", { name: /Redmine/ })).toBeNull();

    await user.clear(search);
    await user.type(search, "missing");
    expect(screen.getByText('No integrations match "missing".')).toBeDefined();

    await user.click(within(screen.getByRole("status")).getByRole("button", { name: "Clear search" }));
    expect(screen.getByRole("button", { name: /GitHub/ })).toBeDefined();
    expect(screen.getByRole("button", { name: /Redmine/ })).toBeDefined();
  });

  it("tests a new integration before adding it", async () => {
    const requestPaths: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = input.toString();
      requestPaths.push(path);
      if (path === "/api/admin/integrations/test") {
        return new Response(JSON.stringify({ success: true, message: "Connection successful" }), { status: 200 });
      }
      if (path === "/api/admin/integrations") {
        return new Response(JSON.stringify({ id: "github-1" }), { status: 201 });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));

    try {
      const onSaved = await openNewGitHubIntegration();
      fireEvent.click(screen.getByRole("button", { name: "Add integration" }));

      await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
      expect(requestPaths).toEqual([
        "/api/admin/integrations/test",
        "/api/admin/integrations",
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not add a new integration when its test fails", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      success: false,
      error: "Authentication failed",
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    try {
      const onSaved = await openNewGitHubIntegration();
      fireEvent.click(screen.getByRole("button", { name: "Add integration" }));

      expect(await screen.findByText("Authentication failed")).toBeDefined();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(onSaved).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not discard edits made while testing a new integration", async () => {
    let resolveTest: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const path = input.toString();
      if (path !== "/api/admin/integrations/test") {
        throw new Error(`Unexpected request: ${path}`);
      }
      return new Promise<Response>((resolve) => {
        resolveTest = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const onSaved = await openNewGitHubIntegration();
      fireEvent.click(screen.getByRole("button", { name: "Add integration" }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

      fireEvent.change(screen.getByLabelText(/Name/), { target: { value: "Updated GitHub" } });
      await act(async () => {
        resolveTest?.(new Response(JSON.stringify({ success: true }), { status: 200 }));
      });

      expect(await screen.findByText("Configuration changed during testing. Test again before adding the integration.")).toBeDefined();
      expect(screen.getByDisplayValue("Updated GitHub")).toBeDefined();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(onSaved).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("copies a generated SSH key without the Clipboard API", async () => {
    const execCommand = vi.fn(() => true);
    const restoreClipboard = replaceProperty(navigator, "clipboard", undefined);
    const restoreExecCommand = replaceProperty(document, "execCommand", execCommand);

    try {
      renderGeneratedSshIntegration();

      const copyButton = screen.getByRole("button", { name: "Copy" });
      const focus = vi.spyOn(copyButton, "focus");
      copyButton.focus();
      fireEvent.click(copyButton);

      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(await screen.findByRole("button", { name: "Copied!" })).toBeDefined();
      expect(focus).toHaveBeenCalledTimes(2);
    } finally {
      restoreClipboard();
      restoreExecCommand();
    }
  });

  it("falls back when the Clipboard API rejects the SSH key copy", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Clipboard denied"));
    const execCommand = vi.fn(() => true);
    const restoreClipboard = replaceProperty(navigator, "clipboard", { writeText });
    const restoreExecCommand = replaceProperty(document, "execCommand", execCommand);

    try {
      renderGeneratedSshIntegration();

      fireEvent.click(screen.getByRole("button", { name: "Copy" }));

      expect(await screen.findByRole("button", { name: "Copied!" })).toBeDefined();
      expect(writeText).toHaveBeenCalledWith(GENERATED_PUBLIC_KEY);
      expect(execCommand).toHaveBeenCalledWith("copy");
    } finally {
      restoreClipboard();
      restoreExecCommand();
    }
  });

  it("replaces SSH copy success with an error when a retry fails", async () => {
    const writeText = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Clipboard denied"));
    const execCommand = vi.fn(() => false);
    const restoreClipboard = replaceProperty(navigator, "clipboard", { writeText });
    const restoreExecCommand = replaceProperty(document, "execCommand", execCommand);

    try {
      renderGeneratedSshIntegration();

      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      fireEvent.click(await screen.findByRole("button", { name: "Copied!" }));

      expect((await screen.findByRole("alert")).textContent).toContain("Copy failed");
      expect(screen.getByRole("button", { name: "Copy" })).toBeDefined();
      expect(screen.queryByRole("button", { name: "Copied!" })).toBeNull();
    } finally {
      restoreClipboard();
      restoreExecCommand();
    }
  });

  it("clears a stale SSH copy error after regenerating the key", async () => {
    const restoreClipboard = replaceProperty(navigator, "clipboard", undefined);
    const restoreExecCommand = replaceProperty(document, "execCommand", vi.fn(() => false));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      sshPrivateKeyEnc: "encrypted-new-key",
      sshPublicKey: "ssh-ed25519 AAAANEW virtual-engineer-gerrit",
    }), { status: 200 })));

    try {
      renderGeneratedSshIntegration();

      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      expect((await screen.findByRole("alert")).textContent).toContain("Copy failed");

      fireEvent.click(screen.getByRole("button", { name: "Regenerate key" }));

      expect((await screen.findByLabelText("Generated SSH public key")).textContent).toBe("ssh-ed25519 AAAANEW virtual-engineer-gerrit");
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      restoreClipboard();
      restoreExecCommand();
    }
  });

  it("copies an OAuth device code without the Clipboard API", async () => {
    const execCommand = vi.fn(() => true);
    const restoreClipboard = replaceProperty(navigator, "clipboard", undefined);
    const restoreExecCommand = replaceProperty(document, "execCommand", execCommand);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      userCode: "ABCD-EFGH",
      verificationUri: "https://github.com/login/device",
      deviceCode: "device-code",
    }), { status: 200 })));

    try {
      render(createElement(IntegrationFormModal, {
        integration: {
          id: "copilot-1",
          provider: "copilot",
          name: "GitHub Copilot",
          enabled: true,
          capabilities: ["agent_execution"],
          domainCapabilities: ["agent_execution"],
        },
        plugins: [{
          provider: "copilot",
          name: "GitHub Copilot",
          capabilities: ["agent_execution"],
          domainCapabilities: ["agent_execution"],
          requiredFields: [],
          agentConfigFields: [],
          oauth: {
            mode: "device",
            tokenField: "token",
            providerName: "GitHub",
            heading: "GitHub device authorization",
            connectLabel: "Connect GitHub",
            reconnectLabel: "Reconnect GitHub",
            pendingLabel: "Authorization pending",
            startPath: "/api/admin/oauth/start",
            completePath: "/api/admin/oauth/complete",
          },
        }],
        onClose: vi.fn(),
        onSaved: vi.fn(),
        onDirtyChange: vi.fn(),
      }));

      fireEvent.click(screen.getByRole("button", { name: "Connect GitHub" }));
      expect(await screen.findByText("ABCD-EFGH")).toBeDefined();
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));

      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(await screen.findByRole("button", { name: "Copied" })).toBeDefined();
    } finally {
      vi.unstubAllGlobals();
      restoreClipboard();
      restoreExecCommand();
    }
  });

  it("keeps row actions beside an explicitly labelled open button", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const onDelete = vi.fn();
    render(createElement(
      RowCard,
      {
        onClick: onOpen,
        ariaLabel: "Open Primary GitHub",
        children: [
          createElement("span", { key: "name" }, "Primary GitHub"),
          createElement("button", { key: "delete", onClick: onDelete }, "Delete"),
        ],
      },
    ));

    const openButton = screen.getByRole("button", { name: "Open Primary GitHub" });
    await user.click(openButton);
    openButton.focus();
    await user.keyboard("{Enter}");
    await user.click(screen.getByRole("button", { name: "Delete" }));

    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(onDelete).toHaveBeenCalledOnce();

    const html = renderToStaticMarkup(createElement(
      RowCard,
      {
        onClick: vi.fn(),
        ariaLabel: "Open Primary GitHub",
        children: [
          createElement("span", { key: "name" }, "Primary GitHub"),
          createElement("button", { key: "delete" }, "Delete"),
        ],
      },
    ));

    expect(html).toContain('class="row-card-open"');
    expect(html).toContain('aria-label="Open Primary GitHub"');
    expect(html).not.toContain('role="button"');
  });

  it("gives switches an accessible name", () => {
    const html = renderToStaticMarkup(createElement(Toggle, {
      on: true,
      label: "Enable Primary GitHub",
    }));

    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-label="Enable Primary GitHub"');
  });

  it("associates a Field label and hint with a custom control id", () => {
    render(createElement(
      Field,
      {
        label: "Repository",
        hint: "Choose the source repository",
        children: createElement(FieldInput, {
          id: "repository-input",
          "aria-describedby": "external-description",
        }),
      },
    ));

    const input = screen.getByLabelText("Repository");
    const hint = screen.getByText("Choose the source repository");
    expect(input.id).toBe("repository-input");
    expect(input.getAttribute("aria-describedby")).toBe(`external-description ${hint.id}`);
  });

  it("labels prompt roles and shows role-specific content guidance", async () => {
    const user = userEvent.setup();

    render(createElement(PromptFormModal, {
      onClose: vi.fn(),
      onSaved: vi.fn(),
    }));

    const promptType = screen.getByRole("combobox", { name: /Prompt type/ });
    expect(screen.getByRole("option", { name: "System Prompt" })).toBeDefined();
    expect(screen.getByRole("option", { name: "Instructions Prompt" })).toBeDefined();
    expect(screen.getByText("Task-specific guidance that is merged into each generated request.")).toBeDefined();
    expect(screen.getByPlaceholderText("Example: Prefer small patches, explain trade-offs, and mention the files you changed.")).toBeDefined();

    await user.selectOptions(promptType, "system");

    expect(screen.getByText("Permanent instructions that shape the agent's base behavior.")).toBeDefined();
    expect(screen.getByPlaceholderText("Example: You are a careful coding agent. Follow repository conventions and never commit secrets.")).toBeDefined();
  });
});

describe("Configuration page width", () => {
  it("does not cap entity pages narrower than the configuration content column", async () => {
    const { readFile } = await import("node:fs/promises");
    const css = await readFile("src/admin/ui/theme/global.css", "utf8");
    const entityPage = /\.config-entity-page\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(entityPage).toMatch(/width:\s*100%;/);
    expect(entityPage).not.toMatch(/max-width|min\(/);
  });
});
