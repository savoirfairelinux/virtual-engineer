/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AgentFormModal } from "../../../src/admin/ui/views/ConfigView/AgentFormModal.js";
import type { ApiAgent, ApiIntegration, ApiMcpServerOption, ApiPlugin, ApiPrompt } from "../../../src/admin/ui/types.js";

const copilotIntegration: ApiIntegration = {
  id: "copilot-1",
  provider: "copilot",
  name: "GitHub Copilot",
  enabled: true,
  capabilities: ["agent_execution"],
  domainCapabilities: ["agent_execution"],
};

const cachedCopilotIntegration: ApiIntegration = {
  id: "copilot-cached",
  provider: "copilot",
  name: "Cached Copilot",
  enabled: true,
  capabilities: ["agent_execution"],
  domainCapabilities: ["agent_execution"],
  discoveredResources: {
    models: [{ id: "claude-sonnet", name: "Claude Sonnet" }],
  },
};

const copilotPlugin: ApiPlugin = {
  provider: "copilot",
  name: "GitHub Copilot",
  capabilities: ["agent_execution"],
  domainCapabilities: ["agent_execution"],
  requiredFields: [],
  agentConfigFields: [],
};

const prompts: ApiPrompt[] = [
  {
    id: "system",
    label: "System",
    content: "System",
    promptType: "system",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "instructions",
    label: "Instructions",
    content: "Instructions",
    promptType: "instructions",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
];

const builtIns: ApiPrompt[] = [
  { id: "system_generic_code", label: "Coding policy", promptType: "system" },
  { id: "instructions_generic_code", label: "Coding instructions", promptType: "instructions" },
  { id: "instructions_feedback_code", label: "Retry instructions", promptType: "instructions" },
  { id: "system_review", label: "Review policy", promptType: "system" },
  { id: "instructions_review", label: "Review instructions", promptType: "instructions" },
].map(({ id, label, promptType }) => ({
  id, label, promptType: promptType === "system" ? "system" : "instructions",
  content: `${label} preview text`, builtin: true, updatedAt: "2026-01-01T00:00:00.000Z",
}));

const nativePlugin: ApiPlugin = {
  ...copilotPlugin,
  reviewStrategies: [{
    id: "copilot_native", label: "Copilot native", description: "", experimental: true,
    modelSelection: "provider", requiredSystemPromptId: "system_review",
  }],
};

function selectIntegration(id: string): void {
  fireEvent.change(screen.getByRole("combobox", { name: /Agent Integration/ }), { target: { value: id } });
}

function openAdvanced(): void {
  fireEvent.click(screen.getByRole("button", { name: /Advanced settings/ }));
}

describe("AgentFormModal presets", () => {
  const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response("{}", { status: 200 }));

  beforeEach(() => {
    sessionStorage.clear();
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderForm(available: ApiPrompt[], agent?: ApiAgent) {
    const onSaved = vi.fn();
    render(<AgentFormModal
      agent={agent}
      integrations={[cachedCopilotIntegration]}
      plugins={[nativePlugin]}
      prompts={available}
      onClose={vi.fn()}
      onSaved={onSaved}
    />);
    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: "My agent" } });
    if (!agent) selectIntegration("copilot-cached");
    return onSaved;
  }

  async function save(label = "Create agent"): Promise<Record<string, unknown>> {
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    return JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
  }

  it("returns the newly saved agent ID to the library", async () => {
    const onSaved = renderForm([...prompts, ...builtIns]);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ agent: { id: "new-agent" } }), { status: 201 }));
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith("new-agent"));
  });

  it.each([
    { role: "coding", label: "Coding", system: "system_generic_code", instructions: "instructions_generic_code", feedback: "instructions_feedback_code" },
    { role: "review", label: "Review", system: "system_review", instructions: "instructions_review", feedback: null },
  ])("creates a standard $role agent with explicit readable prompt IDs", async ({ role, label, system, instructions, feedback }) => {
    renderForm([...prompts, ...builtIns]);
    expect(screen.getByText("Standard coding")).toBeTruthy();
    if (role === "review") {
      fireEvent.change(screen.getByRole("combobox", { name: /^Type/ }), { target: { value: role } });
    }
    expect(screen.getByText(`Standard ${role}`)).toBeTruthy();
    fireEvent.click(screen.getByText("Preview instructions"));
    expect(screen.getByText(`${label} instructions preview text`).closest("details")).toHaveProperty("open", true);
    expect(screen.queryByRole("combobox", { name: /^System Prompt/ })).toBeNull();
    expect(screen.queryByRole("spinbutton", { name: /Max Concurrent/ })).toBeNull();
    expect(screen.queryByRole("combobox", { name: /Review depth|Review strategy/ })).toBeNull();
    expect(await save()).toMatchObject({
      type: role, systemPromptId: system, instructionsPromptId: instructions,
      feedbackInstructionsPromptId: feedback, maxConcurrent: 1,
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/agents", expect.objectContaining({ method: "POST" }));
  });

  it("does not guess missing bindings from prompts with the same labels", async () => {
    renderForm([...prompts, ...builtIns.map((prompt) => ({ ...prompt, id: `${prompt.id}-copy`, builtin: false }))]);
    expect(screen.getByRole("alert").textContent).toMatch(/built-in prompts.*not available.*Advanced settings/i);
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    expect(fetchMock).not.toHaveBeenCalled();
    if (screen.getByRole("button", { name: /Advanced settings/ }).getAttribute("aria-expanded") !== "true") openAdvanced();
    fireEvent.change(screen.getByRole("combobox", { name: /^System Prompt/ }), { target: { value: "system" } });
    fireEvent.change(screen.getByRole("combobox", { name: /^Instructions Prompt/ }), { target: { value: "instructions" } });
    expect(screen.getByText("Custom prompts")).toBeTruthy();
    expect(await save()).toMatchObject({
      systemPromptId: "system", instructionsPromptId: "instructions", feedbackInstructionsPromptId: null,
    });
  });

  it("explains that unavailable retry instructions are optional", async () => {
    renderForm(builtIns.filter(({ id }) => id !== "instructions_feedback_code"));
    expect(screen.getByText(/built-in retry instructions.*not available.*optional/i)).toBeTruthy();
    expect(await save()).toMatchObject({ feedbackInstructionsPromptId: null });
  });

  it("requires a real impact preview before saving changed shared bindings", async () => {
    const onSaved = renderForm([...prompts, ...builtIns], {
      id: "agent-1", name: "Legacy coder", type: "coding", integrationId: "copilot-cached",
      enabled: true, maxConcurrent: null, model: "legacy-model", reviewStrategy: "ve_direct",
      systemPromptId: "system", instructionsPromptId: "instructions", feedbackInstructionsPromptId: null,
      modelConfig: {}, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    });
    openAdvanced();
    fireEvent.change(screen.getByRole("combobox", { name: /^Feedback Instructions Prompt/ }), {
      target: { value: "instructions_feedback_code" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText(/impact preview unavailable/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Confirm shared change" })).toBeNull();
    expect(onSaved).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/agents/agent-1/binding-impact", expect.objectContaining({ method: "POST" }));

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ impact: {
      kind: "agent_bindings", changes: [{
        slot: "feedbackInstructionsPromptId", inheriting: [{ id: "p1", name: "Inheriting project" }],
        overriding: [{ id: "p2", name: "Overriding project" }], notUsed: [],
      }],
    } })));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Inheriting project")).toBeTruthy();
    expect(screen.getByText("Overriding project")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Confirm shared change" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenLastCalledWith("/api/admin/agents/agent-1", expect.objectContaining({ method: "PUT" }));
  });

  it("preserves existing prompt bindings, model and concurrency when advanced settings stay closed", async () => {
    renderForm([...prompts, ...builtIns], {
      id: "agent-1", name: "Legacy coder", type: "coding", integrationId: "copilot-cached",
      enabled: true, maxConcurrent: null, model: "legacy-model", reviewStrategy: "ve_direct",
      systemPromptId: "system", instructionsPromptId: "instructions", feedbackInstructionsPromptId: null,
      modelConfig: { model: "legacy-model", providerOptions: { otherOption: "keep" } },
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(screen.getByText("Custom prompts")).toBeTruthy();
    expect(screen.getByLabelText("Model")).toHaveProperty("value", "legacy-model");
    const payload = await save("Save changes");
    expect(payload).toMatchObject({
      systemPromptId: "system", instructionsPromptId: "instructions", feedbackInstructionsPromptId: null,
      modelConfig: { model: "legacy-model", providerOptions: { otherOption: "keep" } },
    });
    expect(payload).not.toHaveProperty("maxConcurrent");
  });

  it("honors provider-native restrictions without replacing a direct review prompt override", async () => {
    renderForm([...prompts, ...builtIns]);
    fireEvent.change(screen.getByRole("combobox", { name: /^Type/ }), { target: { value: "review" } });
    openAdvanced();
    const strategy = screen.getByRole("combobox", { name: /Review strategy/ });
    const system = screen.getByRole("combobox", { name: /^System Prompt/ });
    fireEvent.change(system, { target: { value: "system" } });
    fireEvent.change(strategy, { target: { value: "copilot_native" } });
    expect(screen.getByText("Copilot native review")).toBeTruthy();
    expect(system).toHaveProperty("value", "system_review");
    expect(system).toHaveProperty("disabled", true);
    expect(screen.queryByLabelText("Model")).toBeNull();
    expect(screen.queryByRole("combobox", { name: /Review depth|Feedback Instructions Prompt/ })).toBeNull();
    fireEvent.change(strategy, { target: { value: "ve_direct" } });
    expect(system).toHaveProperty("value", "system");
    fireEvent.change(strategy, { target: { value: "copilot_native" } });
    const payload = await save();
    expect(payload).toMatchObject({
      systemPromptId: "system_review", instructionsPromptId: "instructions_review", feedbackInstructionsPromptId: null,
      modelConfig: { providerOptions: { reviewStrategy: "copilot_native" } },
    });
    expect(payload["modelConfig"]).not.toHaveProperty("model");
  });

  it("blocks native review when the provider-required system prompt is not readable", () => {
    renderForm([...prompts, ...builtIns.filter(({ id }) => id !== "system_review")]);
    fireEvent.change(screen.getByRole("combobox", { name: /^Type/ }), { target: { value: "review" } });
    openAdvanced();
    fireEvent.change(screen.getByRole("combobox", { name: /Review strategy/ }), { target: { value: "copilot_native" } });
    expect(screen.getByRole("alert").textContent).toMatch(/required System Prompt.*not available.*switch.*VE direct/i);
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("AgentFormModal model discovery", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("distinguishes duplicate labels in every prompt selector", () => {
    render(<AgentFormModal
      integrations={[]}
      plugins={[]}
      prompts={prompts.flatMap(prompt => [
        { ...prompt, builtin: true },
        { ...prompt, id: `${prompt.id}-copy-one` },
        { ...prompt, id: `${prompt.id}-copy-two` },
      ])}
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />);
    openAdvanced();
    for (const [field, type, label] of [
      ["System Prompt", "system", "System"],
      ["Instructions Prompt", "instructions", "Instructions"],
      ["Feedback Instructions Prompt", "instructions", "Instructions"],
    ]) {
      const select = screen.getByRole("combobox", { name: new RegExp(`^${field}`) }) as HTMLSelectElement;
      expect(Array.from(select.options).slice(1).map(option => [option.value, option.text])).toEqual([
        [type, `${label} (built-in)`],
        [`${type}-copy-one`, `${label} (${type}-copy-one)`],
        [`${type}-copy-two`, `${label} (${type}-copy-two)`],
      ]);
    }
  });

  it("loads Copilot models through the model discovery endpoint", async () => {
    const requestedPaths: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const path = String(input);
      requestedPaths.push(path);
      if (path === "/api/admin/integrations/copilot-1/models/discover") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (path === "/api/admin/integrations/copilot-1/models") {
        return new Response(JSON.stringify({
          models: [{ id: "gpt-4o", name: "GPT-4o", vendor: "OpenAI", version: "gpt-4o" }],
        }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));

    render(
      <AgentFormModal
        integrations={[copilotIntegration]}
        plugins={[copilotPlugin]}
        prompts={prompts}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    selectIntegration("copilot-1");

    await waitFor(() => {
      expect(screen.getByRole("option", { name: /GPT-4o/ })).toBeTruthy();
    });
    expect(screen.getByLabelText("Model").tagName).toBe("SELECT");
    expect(requestedPaths).toEqual([
      "/api/admin/integrations/copilot-1/models/discover",
      "/api/admin/integrations/copilot-1/models",
    ]);
  });

  it("refreshes cached Copilot models on demand", async () => {
    const requestedPaths: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const path = String(input);
      requestedPaths.push(path);
      if (path === "/api/admin/integrations/copilot-cached/models/discover") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (path === "/api/admin/integrations/copilot-cached/models") {
        return new Response(JSON.stringify({ models: [{ id: "gpt-4.1", name: "GPT-4.1" }] }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));

    render(
      <AgentFormModal
        integrations={[cachedCopilotIntegration]}
        plugins={[copilotPlugin]}
        prompts={prompts}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    selectIntegration("copilot-cached");

    expect(screen.getByRole("option", { name: "Claude Sonnet" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh models" }));

    await waitFor(() => {
      expect(screen.getByRole("option", { name: "GPT-4.1" })).toBeTruthy();
    });
    expect(requestedPaths).toEqual([
      "/api/admin/integrations/copilot-cached/models/discover",
      "/api/admin/integrations/copilot-cached/models",
    ]);
  });

  it("uses each Copilot model's reasoning efforts and defaults unsupported models", () => {
    render(<AgentFormModal
      integrations={[{
        ...cachedCopilotIntegration,
        discoveredResources: {
          models: [
            { id: "reasoning", name: "Reasoning", supportedReasoningEfforts: ["low", "high"] },
            { id: "no-reasoning", name: "No reasoning" },
          ],
        },
      }]}
      plugins={[{
        ...copilotPlugin,
        agentConfigFields: [{
          key: "reasoningEffort", label: "Reasoning Effort", type: "select", required: false,
          options: [
            { value: "low", label: "Low" },
            { value: "medium", label: "Medium" },
            { value: "high", label: "High" },
          ],
        }],
      }]}
      prompts={prompts}
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />);
    selectIntegration("copilot-cached");

    openAdvanced();
    const effort = screen.getByLabelText("Reasoning Effort") as HTMLSelectElement;
    expect(Array.from(effort.options).map(option => option.value)).toEqual([""]);

    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "reasoning" } });
    expect(Array.from(effort.options).map(option => option.value)).toEqual(["", "low", "high"]);
    fireEvent.change(effort, { target: { value: "high" } });
    expect(effort.value).toBe("high");

    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "no-reasoning" } });
    expect(Array.from(effort.options).map(option => option.value)).toEqual([""]);
    expect(effort.value).toBe("");
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "reasoning" } });
    expect(effort.value).toBe("");
  });

  it("enables cached models after switching away from a pending discovery", async () => {
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request) => {
      const path = String(input);
      if (path === "/api/admin/integrations/copilot-1/models/discover") {
        return new Promise<Response>(() => {});
      }
      throw new Error(`Unexpected request: ${path}`);
    }));

    render(
      <AgentFormModal
        integrations={[copilotIntegration, cachedCopilotIntegration]}
        plugins={[copilotPlugin]}
        prompts={prompts}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    selectIntegration("copilot-1");

    await waitFor(() => {
      expect((screen.getByLabelText("Model") as HTMLInputElement).disabled).toBe(true);
    });
    fireEvent.change(screen.getByRole("combobox", { name: /Agent Integration/ }), {
      target: { value: "copilot-cached" },
    });

    await waitFor(() => {
      expect(screen.getByRole("option", { name: "Claude Sonnet" })).toBeTruthy();
    });
    expect((screen.getByLabelText("Model") as HTMLSelectElement).disabled).toBe(false);
  });

  it("does not retain the previous integration's models when discovery fails", async () => {
    const nextIntegration: ApiIntegration = {
      ...copilotIntegration,
      id: "copilot-no-cache",
      name: "Copilot without cached models",
    };
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ error: "Model discovery unavailable" }),
      { status: 502, headers: { "content-type": "application/json" } },
    ));
    vi.stubGlobal("fetch", fetchMock);

    render(
      <AgentFormModal
        integrations={[cachedCopilotIntegration, nextIntegration]}
        plugins={[copilotPlugin]}
        prompts={prompts}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    selectIntegration("copilot-cached");

    expect(screen.getByRole("option", { name: "Claude Sonnet" })).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: /Agent Integration/ }), {
      target: { value: "copilot-no-cache" },
    });

    await waitFor(() => expect(screen.getByText("Model discovery unavailable")).toBeTruthy());
    expect(screen.queryByRole("option", { name: "Claude Sonnet" })).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/integrations/copilot-no-cache/models/discover",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("keeps current integration models after a failed manual refresh", async () => {
    let failDiscovery = false;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const path = String(input);
      if (path === "/api/admin/integrations/copilot-cached/models/discover") {
        return failDiscovery
          ? new Response(JSON.stringify({ error: "Model refresh unavailable" }), {
            status: 502,
            headers: { "content-type": "application/json" },
          })
          : new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (path === "/api/admin/integrations/copilot-cached/models") {
        return new Response(JSON.stringify({ models: [{ id: "claude-sonnet", name: "Claude Sonnet" }] }), {
          status: 200,
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));

    render(
      <AgentFormModal
        integrations={[cachedCopilotIntegration]}
        plugins={[copilotPlugin]}
        prompts={prompts}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    selectIntegration("copilot-cached");

    expect(screen.getByRole("option", { name: "Claude Sonnet" })).toBeTruthy();
    failDiscovery = true;
    fireEvent.click(screen.getByRole("button", { name: "Refresh models" }));

    await waitFor(() => expect(screen.getByText("Model refresh unavailable")).toBeTruthy());
    expect(screen.getByRole("option", { name: "Claude Sonnet" })).toBeTruthy();
  });

  it.each([
    { efforts: ["low", "high"], expected: "high" },
    { efforts: ["low"], expected: undefined },
    { efforts: [], expected: undefined },
  ])("saves only supported reasoning from existing agent settings: $efforts", async ({ efforts, expected }) => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const onSaved = vi.fn();
    render(<AgentFormModal
      agent={{
        id: "agent-1", name: "Reviewer", type: "review", integrationId: "copilot-cached",
        enabled: true, maxConcurrent: 1, model: "model", reviewStrategy: "ve_direct",
        systemPromptId: "system", instructionsPromptId: "instructions", feedbackInstructionsPromptId: null,
        modelConfig: { model: "model", providerOptions: { reasoningEffort: "high", otherOption: "keep" } },
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      }}
      integrations={[{
        ...cachedCopilotIntegration,
        discoveredResources: { models: [{ id: "model", name: "Model", supportedReasoningEfforts: efforts }] },
      }]}
      plugins={[{
        ...copilotPlugin,
        agentConfigFields: [{
          key: "reasoningEffort", label: "Reasoning Effort", type: "select", required: false,
          options: [{ value: "low", label: "Low" }, { value: "high", label: "High" }],
        }],
      }]}
      prompts={prompts}
      onClose={vi.fn()}
      onSaved={onSaved}
    />);

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/agents/agent-1", expect.objectContaining({
      method: "PUT",
      body: expect.any(String),
    }));
    const request = (fetchMock.mock.calls as unknown[][])[0]?.[1] as RequestInit;
    const body = JSON.parse(String(request.body)) as { modelConfig: { providerOptions: Record<string, unknown> } };
    expect(body.modelConfig.providerOptions["reasoningEffort"]).toBe(expected);
    expect(body.modelConfig.providerOptions["otherOption"]).toBe("keep");
  });

  it("keeps an existing reasoning effort while model discovery is pending", async () => {
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) =>
      init?.method === "PUT" ? Promise.resolve(new Response("{}", { status: 200 })) : new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    const onSaved = vi.fn();
    render(<AgentFormModal
      agent={{
        id: "agent-1", name: "Coder", type: "coding", integrationId: "copilot-1",
        enabled: true, maxConcurrent: 1, model: "model", reviewStrategy: "ve_direct",
        systemPromptId: "system", instructionsPromptId: "instructions", feedbackInstructionsPromptId: null,
        modelConfig: { model: "model", providerOptions: { reasoningEffort: "high" } },
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      }}
      integrations={[copilotIntegration]}
      plugins={[copilotPlugin]}
      prompts={prompts}
      onClose={vi.fn()}
      onSaved={onSaved}
    />);
    expect(screen.getByLabelText("Model")).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(JSON.parse(String(put?.[1]?.body))).toMatchObject({
      modelConfig: { model: "model", providerOptions: { reasoningEffort: "high" } },
    });
  });

  it("reveals integration-dependent fields only after an integration is chosen", () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    render(<AgentFormModal
      integrations={[cachedCopilotIntegration]}
      plugins={[{ ...copilotPlugin, reviewStrategies: [{
        id: "copilot_native", label: "Copilot native", description: "", experimental: false,
        modelSelection: "provider", requiredSystemPromptId: "system",
      }] }]}
      prompts={prompts}
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />);
    fireEvent.change(screen.getByRole("combobox", { name: /^Type/ }), { target: { value: "review" } });
    openAdvanced();

    expect(screen.getByRole("combobox", { name: /Agent Integration/ })).toHaveProperty("value", "");
    expect(screen.queryByLabelText("Model")).toBeNull();
    expect(screen.queryByRole("combobox", { name: /Review strategy/ })).toBeNull();

    selectIntegration("copilot-cached");

    expect(screen.getByLabelText("Model")).toBeTruthy();
    const fields = Array.from(document.querySelectorAll("label")).map((label) => label.textContent ?? "");
    const integrationIndex = fields.findIndex((text) => text.startsWith("Agent Integration"));
    const strategyIndex = fields.findIndex((text) => text.startsWith("Review strategy"));
    expect(strategyIndex).toBeGreaterThan(integrationIndex);
  });

  it.each([
    { provider: "aider", hidden: "Git integration", visible: "Playwright" },
    { provider: "goose", hidden: "Developer extension", visible: undefined },
  ])("hides codegen-only $provider tool toggles for review agents", ({ provider, hidden, visible }) => {
    const integration: ApiIntegration = { ...copilotIntegration, id: `${provider}-1`, provider, name: provider };
    const plugin: ApiPlugin = { ...copilotPlugin, provider, name: provider };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ models: [] }), { status: 200 })));
    render(<AgentFormModal integrations={[integration]} plugins={[plugin]} prompts={prompts} onClose={vi.fn()} onSaved={vi.fn()} />);
    selectIntegration(integration.id);
    openAdvanced();
    expect(screen.getByText(hidden)).toBeTruthy();

    fireEvent.change(screen.getByRole("combobox", { name: /^Type/ }), { target: { value: "review" } });

    expect(screen.queryByText(hidden)).toBeNull();
    if (visible) expect(screen.getByText(visible)).toBeTruthy();
    else expect(screen.queryByText("Tool authorization")).toBeNull();
  });
});

describe("AgentFormModal MCP servers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    { enabled: false, codingAccess: "read" as const, remove: false },
    { enabled: true, codingAccess: "none" as const, remove: false },
    { enabled: false, codingAccess: "read" as const, remove: true },
    { enabled: true, codingAccess: "none" as const, remove: true },
  ])("lets admins remove an unavailable binding without changing others: %j", async ({ remove, ...availability }) => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<AgentFormModal
      agent={{
        id: "agent-1", name: "Coder", type: "coding", integrationId: "copilot-cached",
        enabled: true, maxConcurrent: 1, model: null, reviewStrategy: "ve_direct",
        systemPromptId: "system", instructionsPromptId: "instructions", feedbackInstructionsPromptId: null,
        mcpServers: [{ id: "mcp-tracker", allowWrite: false }, { id: "mcp-other", allowWrite: true }],
        modelConfig: {}, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      }}
      integrations={[cachedCopilotIntegration]}
      plugins={[copilotPlugin]}
      prompts={prompts}
      mcpServerOptions={["tracker", "other"].map((name) => ({
        id: `mcp-${name}`, name, description: "", tools: [],
        reviewAccess: "read", ...availability,
      }))}
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />);
    openAdvanced();
    if (remove) {
      fireEvent.click(screen.getByRole("checkbox", { name: "Use MCP server tracker" }));
      expect(screen.queryByRole("checkbox", { name: "Use MCP server tracker" })).toBeNull();
    }
    fireEvent.change(screen.getByRole("textbox", { name: /Name/ }), { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    if (remove) expect(body["mcpServers"]).toEqual([{ id: "mcp-other", allowWrite: true }]);
    else expect(body).not.toHaveProperty("mcpServers");
  });

  it("offers the servers open to the agent type and saves the selection with its write unlock", async () => {
    const tracker: ApiMcpServerOption = {
      id: "mcp-tracker", name: "tracker", description: "Issue tracker", enabled: true,
      tools: [{ name: "search", access: "read", enabled: true }, { name: "create_issue", access: "write", enabled: true }],
      codingAccess: "write", reviewAccess: "read",
    };
    const closed: ApiMcpServerOption = { ...tracker, id: "mcp-closed", name: "closed", codingAccess: "none" };
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<AgentFormModal
      agent={{
        id: "agent-1", name: "Coder", type: "coding", integrationId: "copilot-cached",
        enabled: true, maxConcurrent: 1, model: null, reviewStrategy: "ve_direct",
        systemPromptId: "system", instructionsPromptId: "instructions", feedbackInstructionsPromptId: null,
        modelConfig: {}, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      }}
      integrations={[cachedCopilotIntegration]}
      plugins={[copilotPlugin]}
      prompts={prompts}
      mcpServerOptions={[tracker, closed]}
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />);

    openAdvanced();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Use MCP server tracker" }));
    expect(screen.queryByRole("checkbox", { name: "Use MCP server closed" })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Allow write tools on tracker" }));
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/admin/agents/agent-1", expect.objectContaining({ method: "PUT" })));
    const put = fetchMock.mock.calls.find(([input]) => String(input) === "/api/admin/agents/agent-1");
    expect(JSON.parse(String(put?.[1]?.body))).toMatchObject({ mcpServers: [{ id: "mcp-tracker", allowWrite: true }] });
  });
});
