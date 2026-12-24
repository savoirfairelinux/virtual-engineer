import { useState, useEffect, useRef } from "react";
import { Modal, Field, FieldInput, FieldSelect, FormError, FormRow, FormActions } from "../../components/Modal.tsx";
import { Icon } from "../../components/Icon.tsx";
import { api } from "../../api.ts";
import { promptLabel } from "./promptLabel.ts";
import { readableStandardPrompts, type AgentPromptBindings } from "./agentFormPresets.ts";
import { loadAgentBindingImpact, SharedChangeConfirmation, type PendingSharedChange } from "./SharedChangeConfirmation.tsx";
import type { ApiAgent, ApiIntegration, ApiMcpServerOption, ApiPlugin, ApiPrompt, ReviewCodeTool, ReviewDepth, ReviewStrategy } from "../../types.ts";
import {
  loadToolAuthorization,
  serializeToolAuthorization,
  supportsToolAuthorization,
  type ToolAuthorizationState,
} from "./toolAuthorizationHelpers.ts";
import { ToolAuthorizationSection } from "./ToolAuthorizationSection.tsx";
import {
  availableMcpServers,
  buildAgentModelConfig,
  mcpSelectionsForSave,
  mcpServerCeiling,
  normalizeAgentReviewForm,
  REVIEW_CODE_TOOL_PROVIDERS,
  serializeProviderOptions,
  type McpServerSelection,
} from "./agentFormProviderOptions.ts";

const REVIEW_CODE_TOOL_OPTIONS: ReadonlyArray<{ id: ReviewCodeTool; label: string; hint: string }> = [
  { id: "code_graph", label: "Code graph", hint: "callers, callees and related code (CodeGraph)" },
  { id: "git_history", label: "Git history", hint: "log, show, blame and history search of the checkout" },
];

interface AvailableModel {
  id: string;
  name: string;
  vendor?: string;
  version?: string;
  category?: string;
  contextWindowTokens?: number;
  supportedReasoningEfforts?: string[];
}

interface Props {
  agent?: ApiAgent | undefined;
  projectPurpose?: ApiAgent["type"];
  integrations: ApiIntegration[];
  plugins: ApiPlugin[];
  prompts: ApiPrompt[];
  /** Selectable MCP servers; absent until loaded, in which case the agent's selections are left unchanged. */
  mcpServerOptions?: ApiMcpServerOption[] | undefined;
  onClose: () => void;
  onSaved: (createdAgentId?: string) => void;
  onCreated?: (agent: ApiAgent) => void;
}

interface AgentForm extends Record<keyof AgentPromptBindings, string | undefined> {
  name: string;
  type: "coding" | "review";
  reviewStrategy: ReviewStrategy;
  reviewDepth: ReviewDepth;
  reviewCodeTools: ReviewCodeTool[];
  integrationId: string;
  model: string;
  maxConcurrent: string;
  providerOptions: Record<string, string>;
}

function normalizeExecution(form: AgentForm, plugin: ApiPlugin | undefined): AgentForm {
  return {
    ...normalizeAgentReviewForm(form, plugin),
    systemPromptId: form.systemPromptId,
    feedbackInstructionsPromptId: form.feedbackInstructionsPromptId,
  };
}

function initialProviderOptions(agent: ApiAgent | undefined): Record<string, string> {
  const raw = agent?.modelConfig?.["providerOptions"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).map(([key, value]) => [key, String(value)])
  );
}

export function AgentFormModal({ agent, projectPurpose, integrations, plugins, prompts, mcpServerOptions, onClose, onSaved, onCreated }: Props): React.JSX.Element {
  const isEdit = !!agent;
  const systemPrompts = prompts.filter((prompt) => prompt.promptType === "system");
  const instructionsPrompts = prompts.filter((prompt) => prompt.promptType === "instructions");
  const agentIntegrations = integrations.filter((i) => i.domainCapabilities.includes("agent_execution") && i.enabled);

  const [form, setForm] = useState<AgentForm>({
    name: agent?.name ?? "",
    type: agent?.type ?? projectPurpose ?? "coding",
    reviewStrategy: agent?.reviewStrategy ?? "ve_direct",
    reviewDepth: agent?.reviewDepth ?? "standard",
    reviewCodeTools: agent?.reviewCodeTools ?? [],
    integrationId: agent?.integrationId ?? "",
    model: agent?.model ?? "",
    maxConcurrent: agent ? agent.maxConcurrent?.toString() ?? "" : "1",
    systemPromptId: agent ? agent.systemPromptId ?? "" : undefined,
    instructionsPromptId: agent ? agent.instructionsPromptId ?? "" : undefined,
    feedbackInstructionsPromptId: agent ? agent.feedbackInstructionsPromptId ?? "" : undefined,
    providerOptions: initialProviderOptions(agent),
  });

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingSharedChange | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [availableModels, setAvailableModels] = useState<AvailableModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const modelsRequestId = useRef(0);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [toolAuth, setToolAuth] = useState<ToolAuthorizationState>(() =>
    loadToolAuthorization(
      (agent?.modelConfig?.["providerOptions"] as Record<string, unknown> | undefined)?.["toolAuthorization"],
      agent?.integrationId
        ? integrations.find((i) => i.id === agent.integrationId)?.provider
        : undefined,
    ),
  );
  const selectedIntegration = agentIntegrations.find((integration) => integration.id === form.integrationId);
  const selectedPlugin = plugins.find((plugin) => plugin.provider === selectedIntegration?.provider);
  const selectedModel = availableModels.find((model) => model.id === form.model);
  const supportedReasoningEfforts = selectedModel?.supportedReasoningEfforts ?? [];
  const agentConfigFields = (selectedPlugin?.agentConfigFields ?? []).map((field) =>
    selectedIntegration?.provider === "copilot" && field.key === "reasoningEffort"
      ? { ...field, options: (field.options ?? []).filter((option) => supportedReasoningEfforts.includes(option.value)) }
      : field
  );
  const reviewStrategies = form.type === "review" ? selectedPlugin?.reviewStrategies ?? [] : [];
  const nativeReview = form.type === "review" && form.reviewStrategy === "copilot_native";
  const nativeStrategy = nativeReview ? reviewStrategies.find(({ id }) => id === form.reviewStrategy) : undefined;
  const standardPrompts = readableStandardPrompts(form.type, prompts);
  const promptBindings: AgentPromptBindings = {
    systemPromptId: nativeStrategy?.requiredSystemPromptId ?? form.systemPromptId ?? standardPrompts.systemPromptId,
    instructionsPromptId: form.instructionsPromptId ?? standardPrompts.instructionsPromptId,
    feedbackInstructionsPromptId: nativeReview ? "" : form.feedbackInstructionsPromptId ?? standardPrompts.feedbackInstructionsPromptId,
  };
  const systemPromptAvailable = systemPrompts.some(({ id }) => id === promptBindings.systemPromptId);
  const instructionsPrompt = instructionsPrompts.find(({ id }) => id === promptBindings.instructionsPromptId);
  const feedbackPromptAvailable = instructionsPrompts.some(({ id }) => id === promptBindings.feedbackInstructionsPromptId);
  const customPrompts = promptBindings.systemPromptId !== standardPrompts.systemPromptId
    || promptBindings.instructionsPromptId !== standardPrompts.instructionsPromptId
    || promptBindings.feedbackInstructionsPromptId !== standardPrompts.feedbackInstructionsPromptId;
  const presetLabel = nativeReview
    ? `${nativeStrategy?.label ?? "Provider-native"} review`
    : customPrompts ? "Custom prompts" : `Standard ${form.type}`;
  const missingRequiredPrompt = !systemPromptAvailable || !instructionsPrompt;
  const missingFeedbackPrompt = !!promptBindings.feedbackInstructionsPromptId && !feedbackPromptAvailable;
  const missingBuiltIn = !isEdit && (
    (form.systemPromptId === undefined && !standardPrompts.systemPromptId)
    || (form.instructionsPromptId === undefined && !standardPrompts.instructionsPromptId)
  );
  const promptProblem = nativeReview && !nativeStrategy
    ? "This integration does not expose the provider-native strategy. Select a supported integration or switch to VE direct in Advanced settings."
    : nativeReview && !systemPromptAvailable
      ? "The provider’s required System Prompt is not available. Ask an administrator for access or switch to VE direct in Advanced settings."
      : missingRequiredPrompt
        ? `${missingBuiltIn ? "The required built-in prompts are not available." : "A required prompt is not selected or available."} Choose a readable System Prompt and Instructions Prompt in Advanced settings, or ask an administrator for access.`
        : missingFeedbackPrompt
          ? "The selected Feedback Instructions Prompt is not available. Choose another or select None in Advanced settings."
          : null;

  // Rehydrate toolAuth when the selected integration's provider changes, so
  // switching integration resets the tool-authorization form for the new
  // provider instead of serializing the wrong shape.
  const selectedProvider = selectedIntegration?.provider;
  const initialProvider = agent?.integrationId
    ? integrations.find((i) => i.id === agent.integrationId)?.provider
    : undefined;
  useEffect(() => {
    if (selectedProvider === initialProvider) return;
    setToolAuth(loadToolAuthorization(undefined, selectedProvider));
  }, [selectedProvider, initialProvider]);

  const [mcpSelections, setMcpSelections] = useState<McpServerSelection[]>(agent?.mcpServers ?? []);
  const offeredMcpServers = availableMcpServers(mcpServerOptions ?? [], {
    type: form.type,
    provider: selectedProvider,
    reviewStrategy: form.reviewStrategy,
  });
  const unavailableMcpServers = mcpServerOptions?.filter((server) =>
    mcpSelections.some(({ id }) => id === server.id) && !offeredMcpServers.includes(server)) ?? [];

  const discoverModels = async (integrationId: string): Promise<void> => {
    const requestId = ++modelsRequestId.current;
    setModelsLoading(true);
    setModelsError(null);
    try {
      await api.post(`/api/admin/integrations/${integrationId}/models/discover`, {});
      const response = await api.get<{ models: AvailableModel[] }>(`/api/admin/integrations/${integrationId}/models`);
      if (requestId !== modelsRequestId.current) return;
      const models = Array.isArray(response.models)
        ? response.models.map((model) => typeof model === "string" ? { id: model, name: model } : model)
        : [];
      setAvailableModels(models);
    } catch (error: unknown) {
      if (requestId !== modelsRequestId.current) return;
      setModelsError(error instanceof Error ? error.message : "Model discovery failed");
    } finally {
      if (requestId === modelsRequestId.current) setModelsLoading(false);
    }
  };

  // Fetch available models whenever the selected integration changes
  useEffect(() => {
    const integrationId = form.integrationId;
    if (!integrationId || nativeReview) {
      modelsRequestId.current += 1;
      setAvailableModels([]);
      setModelsLoading(false);
      setModelsError(null);
      return;
    }

    // Fast path: models already embedded in the loaded integration list
    const integration = agentIntegrations.find((i) => i.id === integrationId);
    const cached = integration?.discoveredResources?.models;
    if (Array.isArray(cached) && cached.length > 0) {
      modelsRequestId.current += 1;
      setAvailableModels(cached.map((model) => typeof model === "string" ? { id: model, name: model } : model));
      setModelsLoading(false);
      setModelsError(null);
      return;
    }

    void discoverModels(integrationId);
    return () => { modelsRequestId.current += 1; };
  }, [form.integrationId, nativeReview]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (k: keyof AgentForm) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const value = e.target.value;
    setForm((prev) => {
      const providerOptions = { ...prev.providerOptions };
      if (k === "model" && selectedProvider === "copilot") {
        const efforts = availableModels.find((model) => model.id === value)?.supportedReasoningEfforts ?? [];
        if (!efforts.includes(providerOptions["reasoningEffort"] ?? "")) {
          delete providerOptions["reasoningEffort"];
        }
      }
      return { ...prev, [k]: value, providerOptions };
    });
  };

  const setIntegration = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const integrationId = event.target.value;
    const integration = agentIntegrations.find((candidate) => candidate.id === integrationId);
    const plugin = plugins.find((candidate) => candidate.provider === integration?.provider);
    modelsRequestId.current += 1;
    setAvailableModels([]);
    setModelsLoading(false);
    setModelsError(null);
    setForm((prev) => normalizeExecution({
      ...prev,
      integrationId,
      model: "",
      providerOptions: {},
    }, plugin));
  };

  const setType = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const type = event.target.value === "review" ? "review" : "coding";
    setForm((prev) => normalizeExecution({
      ...prev,
      type,
      ...(!isEdit && type !== prev.type ? {
        systemPromptId: undefined,
        instructionsPromptId: undefined,
        feedbackInstructionsPromptId: undefined,
      } : {}),
    }, selectedPlugin));
  };

  const setReviewStrategy = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const reviewStrategy = event.target.value === "copilot_native" ? "copilot_native" : "ve_direct";
    setForm((prev) => normalizeExecution({
      ...prev,
      reviewStrategy,
    }, selectedPlugin));
  };

  const setProviderOption = (key: string, value: string) => {
    setForm((prev) => ({
      ...prev,
      providerOptions: { ...prev.providerOptions, [key]: value },
    }));
  };

  const handleSave = async () => {
    setError(null);
    if (!form.name.trim()) { setError("Agent name is required"); return; }
    if (!form.integrationId) { setError("Select an agent integration"); return; }
    if (promptProblem) { setShowAdvanced(true); return; }
    setSaving(true);
    try {
      const maxConcurrent = parseInt(form.maxConcurrent, 10);
      const rawExistingOptions = agent?.modelConfig?.["providerOptions"];
      const existingProviderOptions = agent?.integrationId === form.integrationId
        && typeof rawExistingOptions === "object"
        && rawExistingOptions !== null
        && !Array.isArray(rawExistingOptions)
        ? rawExistingOptions as Record<string, unknown>
        : {};
      const providerOptions = serializeProviderOptions(
        agentConfigFields,
        form.providerOptions,
        existingProviderOptions,
      );
      if (selectedProvider === "copilot" && selectedModel
        && !supportedReasoningEfforts.includes(String(providerOptions["reasoningEffort"] ?? ""))) {
        delete providerOptions["reasoningEffort"];
      }
      const toolAuthorization = serializeToolAuthorization(toolAuth, selectedIntegration?.provider);
      if (toolAuthorization !== undefined) {
        providerOptions["toolAuthorization"] = toolAuthorization;
      } else {
        delete providerOptions["toolAuthorization"];
      }
      const normalizedForm = normalizeAgentReviewForm({ ...form, ...promptBindings }, selectedPlugin);
      const originalSelections = agent?.mcpServers ?? [];
      const selectionsChanged = mcpSelections.length !== originalSelections.length
        || mcpSelections.some((selection) => !originalSelections.some((original) =>
          original.id === selection.id && original.allowWrite === selection.allowWrite));
      const contextChanged = agent !== undefined && (
        normalizedForm.type !== agent.type
        || normalizedForm.integrationId !== (agent.integrationId ?? "")
        || normalizedForm.reviewStrategy !== (agent.reviewStrategy ?? "ve_direct")
      );
      const payload = {
        name: normalizedForm.name,
        type: normalizedForm.type,
        integrationId: normalizedForm.integrationId || null,
        modelConfig: buildAgentModelConfig({
          reviewStrategy: normalizedForm.reviewStrategy,
          reviewDepth: normalizedForm.reviewDepth,
          reviewCodeTools: REVIEW_CODE_TOOL_PROVIDERS.includes(selectedIntegration?.provider ?? "")
            ? normalizedForm.reviewCodeTools
            : [],
          model: normalizedForm.model,
          providerOptions,
          isEdit,
        }),
        ...(!isEdit || form.maxConcurrent !== (agent.maxConcurrent?.toString() ?? "")
          ? { maxConcurrent: isNaN(maxConcurrent) ? 1 : maxConcurrent } : {}),
        ...(mcpServerOptions !== undefined && (!isEdit || selectionsChanged || contextChanged)
          ? { mcpServers: isEdit && !contextChanged
              ? mcpSelections
              : mcpSelectionsForSave(mcpSelections, offeredMcpServers, normalizedForm.type) }
          : {}),
        systemPromptId: normalizedForm.systemPromptId,
        instructionsPromptId: normalizedForm.instructionsPromptId,
        feedbackInstructionsPromptId: normalizedForm.feedbackInstructionsPromptId || null,
      };
      if (agent) {
        const apply = async (): Promise<void> => {
          await api.put(`/api/admin/agents/${agent.id}`, payload);
          onSaved();
        };
        const strategy = normalizedForm.reviewStrategy;
        const wasNative = agent.type === "review" && (agent.reviewStrategy ?? "ve_direct") !== "ve_direct";
        const isNative = normalizedForm.type === "review" && strategy !== "ve_direct";
        if (payload.systemPromptId !== agent.systemPromptId || payload.instructionsPromptId !== agent.instructionsPromptId
          || payload.feedbackInstructionsPromptId !== agent.feedbackInstructionsPromptId || isNative !== wasNative) {
          setPreviewing(true);
          const impact = await loadAgentBindingImpact(agent.id, {
            type: payload.type, reviewStrategy: strategy,
            systemPromptId: payload.systemPromptId, instructionsPromptId: payload.instructionsPromptId,
            feedbackInstructionsPromptId: payload.feedbackInstructionsPromptId,
          });
          setPending({ impact, apply });
        } else {
          await apply();
        }
      } else {
        const response = await api.post<{ agent: ApiAgent }>("/api/admin/agents", payload);
        if (response?.agent) onCreated?.(response.agent);
        onSaved(response?.agent?.id);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Save failed");
    } finally {
      setSaving(false);
      setPreviewing(false);
    }
  };

  const advancedSettings = showAdvanced && (
      <FormRow>
        {(reviewStrategies.length > 0 || nativeReview) && (
          <Field label="Review strategy" required hint="Choose how this provider performs code review">
            <FieldSelect value={form.reviewStrategy} onChange={setReviewStrategy}>
              <option value="ve_direct">VE direct</option>
              {nativeReview && !nativeStrategy && <option value="copilot_native" disabled>Provider-native (unavailable)</option>}
              {reviewStrategies.map((strategy) => (
                <option key={strategy.id} value={strategy.id}>
                  {strategy.label}{strategy.experimental ? " (experimental)" : ""}
                </option>
              ))}
            </FieldSelect>
          </Field>
        )}

        {form.type === "review" && form.reviewStrategy === "ve_direct" && (
          <Field
            label="Review depth"
            hint="Deep review runs its own staged prompts and ignores the Instructions Prompt"
          >
            <FieldSelect
              aria-label="Review depth"
              value={form.reviewDepth}
              onChange={(event) => setForm((prev) => ({ ...prev, reviewDepth: event.target.value as ReviewDepth }))}
            >
              <option value="standard">Standard</option>
              <option value="deep">Deep — 6 agent runs per review, about 4 to 5 times the cost</option>
            </FieldSelect>
          </Field>
        )}

        {(offeredMcpServers.length > 0 || unavailableMcpServers.length > 0) && (
          <Field label="MCP servers" hint="Tools this agent may call. Write tools stay locked unless allowed here.">
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {offeredMcpServers.map((server) => {
                const selection = mcpSelections.find(({ id }) => id === server.id);
                const canWrite = mcpServerCeiling(server, form.type) === "write";
                const tools = server.tools.filter((tool) => tool.enabled);
                return (
                  <div key={server.id} style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                    <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px" }}>
                      <input
                        type="checkbox"
                        aria-label={`Use MCP server ${server.name}`}
                        checked={selection !== undefined}
                        onChange={(event) => setMcpSelections((prev) => event.target.checked
                          ? [...prev, { id: server.id, allowWrite: false }]
                          : prev.filter(({ id }) => id !== server.id))}
                      />
                      <span>
                        {server.name}
                        <span style={{ color: "var(--text-faint)" }}>
                          {` · ${tools.filter((tool) => tool.access === "read").length} read`}
                          {canWrite ? `, ${tools.filter((tool) => tool.access === "write").length} write` : ""}
                          {server.description ? ` · ${server.description}` : ""}
                        </span>
                      </span>
                    </label>
                    {selection !== undefined && canWrite && (
                      <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px", marginLeft: "24px" }}>
                        <input
                          type="checkbox"
                          aria-label={`Allow write tools on ${server.name}`}
                          checked={selection.allowWrite}
                          onChange={(event) => setMcpSelections((prev) => prev.map((item) =>
                            item.id === server.id ? { ...item, allowWrite: event.target.checked } : item))}
                        />
                        Allow write tools
                      </label>
                    )}
                  </div>
                );
              })}
              {unavailableMcpServers.map((server) => (
                <label key={server.id} style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px" }}>
                  <input
                    type="checkbox"
                    aria-label={`Use MCP server ${server.name}`}
                    checked
                    onChange={() => setMcpSelections((prev) => prev.filter(({ id }) => id !== server.id))}
                  />
                  <span>{server.name} <span style={{ color: "var(--text-faint)" }}>· Unavailable (uncheck to remove)</span></span>
                </label>
              ))}
            </div>
          </Field>
        )}

        {form.type === "review" && form.reviewStrategy === "ve_direct"
          && REVIEW_CODE_TOOL_PROVIDERS.includes(selectedIntegration?.provider ?? "") && (
          <Field
            label="Code tools"
            hint="Read-only tools the agent can call during a review, prepared in its sandbox"
          >
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              {REVIEW_CODE_TOOL_OPTIONS.map((tool) => (
                <label key={tool.id} style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px" }}>
                  <input
                    type="checkbox"
                    aria-label={tool.label}
                    checked={form.reviewCodeTools.includes(tool.id)}
                    onChange={(event) => setForm((prev) => ({
                      ...prev,
                      reviewCodeTools: event.target.checked
                        ? REVIEW_CODE_TOOL_OPTIONS.map(({ id }) => id).filter((id) => id === tool.id || prev.reviewCodeTools.includes(id))
                        : prev.reviewCodeTools.filter((id) => id !== tool.id),
                    }))}
                  />
                  <span>{tool.label}<span style={{ color: "var(--text-faint)" }}> · {tool.hint}</span></span>
                </label>
              ))}
            </div>
          </Field>
        )}

        <Field label="Max Concurrent" hint={agent?.maxConcurrent === null
          ? "Leave blank to keep the existing unlimited setting, or specify a cycle limit"
          : "Maximum simultaneous agent cycles (≥1)"}>
          <FieldInput data-tour="agent-form-concurrency" type="number" min={1} value={form.maxConcurrent} onChange={set("maxConcurrent")} />
        </Field>

        <FormRow>
          <Field label="System Prompt" required hint="Permanent policy appended to the provider's native agent foundation">
            <FieldSelect value={promptBindings.systemPromptId} onChange={set("systemPromptId")} disabled={nativeReview}>
              <option value="">— select a prompt —</option>
              {promptBindings.systemPromptId && !systemPromptAvailable && (
                <option value={promptBindings.systemPromptId} disabled>— unavailable —</option>
              )}
              {systemPrompts.map((p) => (
                <option key={p.id} value={p.id}>{promptLabel(p, prompts)}</option>
              ))}
            </FieldSelect>
          </Field>

          <Field label="Instructions Prompt" required hint="Task-specific guidance included in the generated user request">
            <FieldSelect value={promptBindings.instructionsPromptId} onChange={set("instructionsPromptId")}>
              <option value="">— select a prompt —</option>
              {promptBindings.instructionsPromptId && !instructionsPrompt && (
                <option value={promptBindings.instructionsPromptId} disabled>— unavailable —</option>
              )}
              {instructionsPrompts.map((p) => (
                <option key={p.id} value={p.id}>{promptLabel(p, prompts)}</option>
              ))}
            </FieldSelect>
          </Field>

          {(form.type === "coding" || promptBindings.feedbackInstructionsPromptId) && !nativeReview && <Field label="Feedback Instructions Prompt" hint="Replaces the Instructions Prompt on retry cycles">
            <FieldSelect value={promptBindings.feedbackInstructionsPromptId} onChange={set("feedbackInstructionsPromptId")}>
              <option value="">— none —</option>
              {missingFeedbackPrompt && <option value={promptBindings.feedbackInstructionsPromptId} disabled>— unavailable —</option>}
              {instructionsPrompts.map((p) => (
                <option key={p.id} value={p.id}>{promptLabel(p, prompts)}</option>
              ))}
            </FieldSelect>
          </Field>}
        </FormRow>

        {agentConfigFields.length > 0 && (
          <div data-tour="agent-form-provider-settings" style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
            {agentConfigFields.map((field) => {
              if (nativeReview && field.key === "reasoningEffort") return null;
              if (field.dependsOn && form.providerOptions[field.dependsOn.field] !== field.dependsOn.value) return null;
              const rawValue = form.providerOptions[field.key] ?? "";
              const value = selectedProvider === "copilot" && field.key === "reasoningEffort"
                && selectedModel && !supportedReasoningEfforts.includes(rawValue) ? "" : rawValue;
              return field.type === "select" ? (
                <Field key={field.key} label={field.label} required={field.required} hint={field.description}>
                  <FieldSelect value={value} onChange={(event) => setProviderOption(field.key, event.currentTarget.value)}>
                    {!field.required && <option value="">— provider default —</option>}
                    {value && field.key === "reasoningEffort" && !selectedModel && !field.options?.some((option) => option.value === value) && (
                      <option value={value}>{value} (current setting)</option>
                    )}
                    {field.options?.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </FieldSelect>
                </Field>
              ) : (
                <Field key={field.key} label={field.label} required={field.required} hint={field.description}>
                  <FieldInput
                    type={field.type === "number" ? "number" : "text"}
                    min={field.type === "number" ? 1 : undefined}
                    value={value}
                    placeholder={field.placeholder ?? "Provider default"}
                    onChange={(event) => setProviderOption(field.key, event.currentTarget.value)}
                  />
                </Field>
              );
            })}
          </div>
        )}

        {supportsToolAuthorization(selectedIntegration?.provider) && (
          <div data-tour="agent-form-tool-authorization">
            <ToolAuthorizationSection
              state={toolAuth}
              onChange={setToolAuth}
              provider={selectedIntegration?.provider}
              plugin={selectedPlugin}
              agentType={form.type}
            />
          </div>
        )}
      </FormRow>
  );

  const title = agent ? `Edit Agent — ${agent.name}` : "New Agent";
  if (pending || previewing) {
    return (
      <Modal title={title} onClose={onClose}>
        {pending ? <SharedChangeConfirmation pending={pending} onBack={() => setPending(null)} />
          : <p role="status">Loading impact preview…</p>}
      </Modal>
    );
  }

  return (
    <Modal title={title} onClose={projectPurpose && saving ? () => undefined : onClose}>
      <FormRow>
        <div data-tour="agent-form-basics" style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          <Field label="Name" required>
            <FieldInput value={form.name} placeholder="My coding agent" onChange={set("name")} />
          </Field>

          <Field label="Type" required hint={projectPurpose ? "Matches this project's purpose" : isEdit ? undefined : "Changing the type selects its standard prompts"}>
            <FieldSelect value={form.type} onChange={setType} disabled={projectPurpose !== undefined}>
              <option value="coding">Coding</option>
              <option value="review">Review</option>
            </FieldSelect>
          </Field>
        </div>

        <Field label="Agent Integration" required hint="An enabled agent-execution integration (e.g. Copilot, Claude, Aider)">
          <FieldSelect data-tour="agent-form-integration" value={form.integrationId} onChange={setIntegration}>
            {agentIntegrations.length === 0 && <option value="">— no agent integrations —</option>}
            {agentIntegrations.length > 0 && <option value="">— select —</option>}
            {agentIntegrations.map((i) => (
              <option key={i.id} value={i.id}>{i.name} ({i.provider})</option>
            ))}
          </FieldSelect>
        </Field>

        {form.integrationId && !nativeReview && <Field
          label="Model"
          hint={availableModels.length > 0 ? "Select a model or leave on default" : "Leave blank to use default (auto)"}
          labelAction={selectedIntegration?.provider === "copilot" && (
            <button
              type="button"
              className="iconbtn"
              aria-label="Refresh models"
              title="Refresh models"
              disabled={modelsLoading}
              onClick={() => { void discoverModels(form.integrationId); }}
            >
              <Icon name="refresh" size={14} {...(modelsLoading ? { className: "spin" } : {})} />
            </button>
          )}
        >
          {availableModels.length > 0 ? (
            <FieldSelect data-tour="agent-form-model" value={form.model} onChange={set("model")} disabled={modelsLoading}>
              <option value="">— default (auto) —</option>
              {form.model && !availableModels.some(({ id }) => id === form.model) && (
                <option value={form.model}>{form.model} (not in model catalog)</option>
              )}
              {availableModels.map((model) => {
                const label = [model.name, model.vendor, model.version].filter(Boolean).join(" · ");
                return (
                  <option key={model.id} value={model.id}>
                    {label || model.id}
                  </option>
                );
              })}
            </FieldSelect>
          ) : (
            <FieldInput data-tour="agent-form-model" value={form.model} placeholder={modelsLoading ? "Loading models…" : "auto"} onChange={set("model")} disabled={modelsLoading} />
          )}
        </Field>}
        {form.integrationId && !nativeReview && modelsError && <FormError msg={modelsError} />}

        <section data-tour="agent-form-prompts" aria-label="Agent preset">
          <strong>{presetLabel}</strong>
          {nativeReview && <p>The provider chooses the model and requires a fixed system prompt.</p>}
          {form.type === "review" && !nativeReview && form.reviewDepth === "deep" && (
            <p>Deep review uses staged prompts instead of the selected instructions.</p>
          )}
          {instructionsPrompt && (
            <details>
              <summary>Preview instructions</summary>
              <p>{instructionsPrompt.label}</p>
              <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "16rem", overflow: "auto" }}>
                {instructionsPrompt.content}
              </div>
            </details>
          )}
          {!isEdit && form.type === "coding" && form.feedbackInstructionsPromptId === undefined
            && !standardPrompts.feedbackInstructionsPromptId && (
              <p>Built-in retry instructions are not available. They are optional; choose a readable prompt in Advanced settings if needed.</p>
            )}
        </section>

        <FormError msg={promptProblem} />

        <button
          type="button"
          className="btn sm"
          data-tour="agent-form-provider-settings-toggle"
          aria-expanded={showAdvanced}
          onClick={() => setShowAdvanced((previous) => !previous)}
          style={{ alignSelf: "flex-start", gap: "6px" }}
        >
          <Icon name="config" size={13} />
          Advanced settings
          <Icon name="chevdown" size={12} style={{ transform: showAdvanced ? "rotate(180deg)" : "none" }} />
        </button>
        {advancedSettings}

        <FormError msg={error} />

        <FormActions>
          <button className="btn ghost" onClick={onClose} disabled={projectPurpose !== undefined && saving}>Cancel</button>
          <button className="btn primary" data-tour="agent-form-actions" onClick={handleSave} disabled={saving}>
            {saving ? "Saving…" : isEdit ? "Save changes" : "Create agent"}
          </button>
        </FormActions>
      </FormRow>
    </Modal>
  );
}
