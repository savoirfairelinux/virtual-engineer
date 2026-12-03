import { useEffect, useState, useCallback, useRef } from "react";
import { Modal, Field, FieldInput, FieldSelect, FormError, FormRow, FieldTextarea } from "../../components/Modal.tsx";
import { Icon } from "../../components/Icon.tsx";
import { ProviderGlyph, ProviderMark } from "../../components/ProviderGlyph.tsx";
import { api, generateSshKeyPair, listAgentKeys } from "../../api.ts";
import { copyText } from "../../clipboard.ts";
import type { AgentKey } from "../../api.ts";
import type { ApiIntegration, ApiPlugin, ApiPluginOAuth, DomainCapability, PluginField } from "../../types.ts";

interface Props {
  integration?: ApiIntegration | undefined;
  plugins: ApiPlugin[];
  onClose: () => void;
  onSaved: () => void;
  onDirtyChange: (dirty: boolean) => void;
}

type Config = Record<string, string>;

interface IntegrationFormSnapshot {
  provider: string;
  name: string;
  config: Config;
}

/** Capability order and labels follow the landing page's integrations grid. */
const CAPABILITIES: { id: DomainCapability; filter: string; pill: string }[] = [
  { id: "issue_tracking",  filter: "Ticketing",      pill: "ticketing" },
  { id: "code_review",     filter: "Code review",    pill: "code review" },
  { id: "source_control",  filter: "Source control", pill: "source control" },
  { id: "agent_execution", filter: "Agents",         pill: "agent" },
];

const CAPABILITY_PILL: Record<string, string> = Object.fromEntries(CAPABILITIES.map((c) => [c.id, c.pill]));

/** Pills read as one comma-separated list to assistive tech, as on the landing page. */
function CapabilityPills({ capabilities, extra }: { capabilities: readonly string[]; extra?: string | undefined }) {
  const tags = [
    ...capabilities.map((capability) => ({
      key: capability, label: CAPABILITY_PILL[capability] ?? capability, className: `cap-${capability}`,
    })),
    ...(extra ? [{ key: "extra", label: extra, className: "cap-outline" }] : []),
  ];
  return (
    <span className="capability-pills">
      {tags.map((tag, index) => (
        <span key={tag.key}>
          {index > 0 && <span className="visually-hidden">, </span>}
          <span className={`capability-pill ${tag.className}`}>{tag.label}</span>
        </span>
      ))}
    </span>
  );
}

function TypePicker({ plugins, onSelect }: { plugins: ApiPlugin[]; onSelect: (provider: string) => void }) {
  const [search, setSearch] = useState("");
  const [capability, setCapability] = useState<DomainCapability | null>(null);
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const orderedPlugins = [
    ...plugins.filter((plugin) => plugin.unavailableReason === undefined),
    ...plugins.filter((plugin) => plugin.unavailableReason !== undefined),
  ];
  const availableCapabilities = CAPABILITIES.filter((c) =>
    plugins.some((plugin) => plugin.domainCapabilities.includes(c.id)));
  const filteredPlugins = orderedPlugins.filter((plugin) => {
    if (capability !== null && !plugin.domainCapabilities.includes(capability)) return false;
    if (normalizedSearch.length === 0) return true;
    const capabilityTerms = plugin.domainCapabilities.flatMap((id) => {
      const meta = CAPABILITIES.find((c) => c.id === id);
      return meta ? [id, meta.filter, meta.pill] : [id];
    });
    return [plugin.name, plugin.provider, ...plugin.capabilities, ...capabilityTerms]
      .join(" ")
      .toLocaleLowerCase()
      .includes(normalizedSearch);
  });
  const clearFilters = () => { setSearch(""); setCapability(null); };

  return (
    <div className="config-provider-picker" data-tour="integration-provider-picker">
      <label className="config-provider-search">
        <Icon name="search" size={16} />
        <input
          type="search"
          aria-label="Search integrations"
          autoComplete="off"
          data-config-ignore-dirty
          placeholder="Search integrations…"
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
        />
        {search.length > 0 && (
          <button type="button" className="iconbtn" aria-label="Clear search" onClick={() => setSearch("")}>
            <Icon name="x" size={14} />
          </button>
        )}
      </label>

      {availableCapabilities.length > 1 && (
        <div className="config-provider-filters" role="group" aria-label="Filter by capability">
          <button
            type="button"
            className="config-provider-filter"
            aria-pressed={capability === null}
            onClick={() => setCapability(null)}
          >
            All
          </button>
          {availableCapabilities.map((c) => (
            <button
              key={c.id}
              type="button"
              className="config-provider-filter"
              aria-pressed={capability === c.id}
              onClick={() => setCapability(capability === c.id ? null : c.id)}
            >
              {c.filter}
            </button>
          ))}
        </div>
      )}

      {filteredPlugins.length > 0 ? (
        <div className="config-provider-grid">
          {filteredPlugins.map((plugin) => {
            const unavailable = plugin.unavailableReason !== undefined;
            return (
              <button
                key={plugin.provider}
                type="button"
                className="config-provider-card"
                disabled={unavailable}
                onClick={() => onSelect(plugin.provider)}
              >
                <span className="config-provider-media" aria-hidden="true">
                  <ProviderMark provider={plugin.provider} />
                </span>
                <span className="config-provider-name">{plugin.name}</span>
                <span className="visually-hidden">: </span>
                <CapabilityPills
                  capabilities={plugin.domainCapabilities}
                  extra={unavailable ? "not installed" : undefined}
                />
              </button>
            );
          })}
        </div>
      ) : (
        <div className="config-provider-empty" role="status">
          <Icon name="search" size={20} />
          <span>
            {normalizedSearch.length > 0
              ? `No integrations match "${search.trim()}".`
              : "No integrations match this capability."}
          </span>
          <button type="button" className="btn sm" onClick={clearFilters}>
            {capability === null ? "Clear search" : "Clear filters"}
          </button>
        </div>
      )}
    </div>
  );
}

function base64UrlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Generate a PKCE verifier + S256 challenge pair using the Web Crypto API. */
async function generatePkce(): Promise<{ verifier: string; challenge: string }> {
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  const verifier = base64UrlEncode(randomBytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = base64UrlEncode(new Uint8Array(digest));
  return { verifier, challenge };
}

function useOAuthFlow(
  oauth: ApiPluginOAuth | undefined,
  onToken: (token: string) => void
) {
  const [pending, setPending] = useState(false);
  const [userCode, setUserCode] = useState<string | null>(null);
  const [verificationUri, setVerificationUri] = useState<string | null>(null);
  const [deviceCode, setDeviceCode] = useState<string | null>(null);
  const [oauthError, setOauthError] = useState<string | null>(null);
  // Redirect (manual-code) flow state.
  const [authorizationUrl, setAuthorizationUrl] = useState<string | null>(null);
  const [awaitingCode, setAwaitingCode] = useState(false);
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const pkceRef = useRef<{ verifier: string; state: string } | null>(null);

  const reset = useCallback(() => {
    setPending(false);
    setUserCode(null);
    setVerificationUri(null);
    setDeviceCode(null);
    setAuthorizationUrl(null);
    setAwaitingCode(false);
    setCode("");
    setSubmitting(false);
    pkceRef.current = null;
  }, []);

  const start = useCallback(async () => {
    if (!oauth) return;
    setOauthError(null);
    setPending(true);
    try {
      if (oauth.mode === "redirect") {
        // Manual authorization-code flow: request an authorization URL, then the
        // user pastes back the code shown on the provider's callback page.
        const { verifier, challenge } = await generatePkce();
        const state = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
        pkceRef.current = { verifier, state };
        const res = await api.post<{ authorizationUrl: string }>(oauth.startPath, {
          redirectUri: window.location.origin,
          state,
          codeChallenge: challenge,
          codeChallengeMethod: "S256",
        });
        setAuthorizationUrl(res.authorizationUrl);
        setAwaitingCode(true);
        return;
      }
      const res = await api.post<{ userCode: string; verificationUri: string; deviceCode: string }>(
        oauth.startPath,
        {}
      );
      setUserCode(res.userCode);
      setVerificationUri(res.verificationUri);
      setDeviceCode(res.deviceCode);
    } catch (e) {
      setOauthError(e instanceof Error ? e.message : "Failed to start OAuth flow");
      setPending(false);
    }
  }, [oauth]);

  const submitCode = useCallback(async () => {
    if (!oauth || !pkceRef.current) return;
    const trimmed = code.trim();
    if (!trimmed) { setOauthError("Paste the authorization code from the provider."); return; }
    setOauthError(null);
    setSubmitting(true);
    try {
      const res = await api.post<{ encryptedToken?: string; isPlaintext?: boolean }>(
        oauth.completePath,
        {
          code: trimmed,
          redirectUri: window.location.origin,
          state: pkceRef.current.state,
          codeVerifier: pkceRef.current.verifier,
        }
      );
      if (res.encryptedToken) {
        onToken(res.encryptedToken);
        reset();
      } else {
        setOauthError("No token returned by the provider.");
        setSubmitting(false);
      }
    } catch (e) {
      setOauthError(e instanceof Error ? e.message : "Failed to exchange authorization code");
      setSubmitting(false);
    }
  }, [oauth, code, onToken, reset]);

  // Poll for completion (device flow only).
  useEffect(() => {
    if (!oauth || oauth.mode !== "device" || !deviceCode) return;
    let active = true;
    const poll = async () => {
      try {
        // Server returns { encryptedToken, isPlaintext } on success
        const res = await api.post<{ encryptedToken?: string; isPlaintext?: boolean; status?: string; [k: string]: unknown }>(
          oauth.completePath,
          { deviceCode }
        );
        if (!active) return;
        // Primary: server sends back encryptedToken (the canonical success shape)
        // Fallback: some providers may still embed the token under tokenField or status=="success"
        const receivedToken = res.encryptedToken ?? (res[oauth.tokenField] as string | undefined);
        if (receivedToken) {
          onToken(receivedToken);
          reset();
        } else {
          setTimeout(poll, 3000);
        }
      } catch {
        if (active) setTimeout(poll, 5000);
      }
    };
    const t = setTimeout(poll, 3000);
    return () => { active = false; clearTimeout(t); };
  }, [oauth, deviceCode, onToken, reset]);

  const cancel = useCallback(() => {
    reset();
  }, [reset]);

  return {
    pending,
    userCode,
    verificationUri,
    oauthError,
    start,
    cancel,
    mode: oauth?.mode ?? "device",
    authorizationUrl,
    awaitingCode,
    code,
    setCode,
    submitCode,
    submitting,
  };
}

function DynamicField({
  field,
  value,
  onChange,
  allValues,
}: {
  field: PluginField;
  value: string;
  onChange: (v: string) => void;
  allValues: Config;
}) {
  // Hidden fields (managed by OAuth flows) are never rendered
  if (field.hidden) return null;

  // If dependsOn is set and condition not met, hide
  if (field.dependsOn) {
    if (allValues[field.dependsOn.field] !== field.dependsOn.value) return null;
  }

  if (field.type === "select") {
    return (
      <Field label={field.label} required={field.required}>
        <FieldSelect value={value} onChange={(e) => onChange(e.currentTarget.value)}>
          {!field.required && <option value="">— select —</option>}
          {field.options?.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </FieldSelect>
      </Field>
    );
  }

  if (field.type === "textarea") {
    return (
      <Field label={field.label} required={field.required}>
        <FieldTextarea
          value={value}
          placeholder={field.placeholder ?? ""}
          onChange={(e) => onChange(e.currentTarget.value)}
          style={{ minHeight: "80px" }}
        />
      </Field>
    );
  }

  return (
    <Field label={field.label} required={field.required}>
      <FieldInput
        type={field.type === "password" ? "password" : field.type === "number" ? "number" : "text"}
        value={value}
        placeholder={field.placeholder ?? ""}
        autoComplete={field.type === "password" ? "off" : undefined}
        onChange={(e) => onChange(e.currentTarget.value)}
      />
    </Field>
  );
}

// ─── Generic SSH Authentication section (agent / generated key) ──────────────

type SshAuthMode = "agent" | "generated";

interface SshAuthSectionProps {
  provider: string;
  providerName: string;
  config: Config;
  onConfigChange: (key: string, value: string) => void;
}

function SshAuthSection({ provider, providerName, config, onConfigChange }: SshAuthSectionProps) {
  const detectMode = (): SshAuthMode => {
    // Generated-key auth is selected by sshPrivateKeyEnc (the actual auth
    // material, exposed as a masked placeholder on read); sshPublicKey is only
    // for display. Check for non-empty strings, not just presence of the key —
    // an empty string (e.g. a cleared field) must not be mistaken for a
    // configured value.
    const hasPrivateKey = typeof config["sshPrivateKeyEnc"] === "string" && config["sshPrivateKeyEnc"].trim().length > 0;
    if (hasPrivateKey) return "generated";
    return "agent";
  };

  const [mode, setMode] = useState<SshAuthMode>(detectMode);
  const [agentKeys, setAgentKeys] = useState<AgentKey[]>([]);
  const [agentAvailable, setAgentAvailable] = useState<boolean>(false);
  const [agentLoading, setAgentLoading] = useState(false);
  // pubKey comes from form state (config["sshPublicKey"]) so it survives re-renders.
  // We only need local state as a mirror for display updates.
  const pubKey = (config["sshPublicKey"] as string | undefined) ?? "";
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  // Load agent keys when switching to agent mode.
  // The cleanup function sets a `cancelled` flag so that state setters are not
  // called on an already-unmounted component (React warning prevention).
  useEffect(() => {
    if (mode === "agent") {
      let cancelled = false;
      setAgentLoading(true);
      listAgentKeys().then((r) => {
        if (!cancelled) {
          setAgentKeys(r.keys);
          setAgentAvailable(r.agentAvailable);
        }
      }).catch(() => {
        if (!cancelled) setAgentAvailable(false);
      }).finally(() => {
        if (!cancelled) setAgentLoading(false);
      });
      return () => { cancelled = true; };
    }
  }, [mode]);

  const handleModeChange = (m: SshAuthMode) => {
    setCopied(false);
    setCopyError(null);
    setMode(m);
    if (m !== "generated") {
      onConfigChange("sshPrivateKeyEnc", "");
      onConfigChange("sshPublicKey", "");
    }
    if (m !== "agent") {
      onConfigChange("sshAgentPublicKey", "");
    }
  };

  const handleGenerate = async () => {
    setCopied(false);
    setCopyError(null);
    setGenerating(true);
    setGenError(null);
    try {
      const result = await generateSshKeyPair(provider, config["sshUser"] as string | undefined);
      onConfigChange("sshPrivateKeyEnc", result.sshPrivateKeyEnc);
      onConfigChange("sshPublicKey", result.sshPublicKey);
    } catch (e) {
      setGenError(e instanceof Error ? e.message : "Key generation failed");
    } finally {
      setGenerating(false);
    }
  };

  const handleCopy = () => {
    if (!pubKey) return;
    setCopyError(null);
    void copyText(pubKey).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => {
      setCopied(false);
      setCopyError("Copy failed. Select the public key and copy it manually.");
    });
  };

  const modeBtn = (m: SshAuthMode, label: string) => (
    <button
      type="button"
      onClick={() => handleModeChange(m)}
      aria-pressed={mode === m}
      style={{
        flex: 1, padding: "7px 10px", fontSize: "12.5px", fontWeight: mode === m ? 600 : 400,
        borderRadius: "6px", border: "none", cursor: "pointer",
        background: mode === m ? "var(--accent)" : "transparent",
        color: mode === m ? "var(--accent-fg)" : "var(--text-dim)",
        transition: "background .12s, color .12s",
      }}
    >
      {label}
    </button>
  );

  return (
    <div
      data-tour="integration-form-ssh"
      style={{
        display: "flex", flexDirection: "column", gap: "12px",
        padding: "14px 16px",
        background: "var(--panel-2)",
        border: "1px solid var(--border-soft)",
        borderRadius: "var(--radius-sm)",
      }}
    >
      <div style={{ fontSize: "13px", fontWeight: 600, marginBottom: "2px" }}>SSH Authentication</div>

      {/* Mode selector */}
      <div
        style={{
          display: "flex", gap: "4px", padding: "4px",
          background: "var(--panel)", borderRadius: "8px",
          border: "1px solid var(--border-soft)",
        }}
      >
        {modeBtn("agent", "SSH Agent")}
        {modeBtn("generated", "Generated key")}
      </div>

      {/* SSH Agent panel */}
      {mode === "agent" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          {agentLoading && <span style={{ fontSize: "12px", color: "var(--text-dim)" }}>Checking SSH agent…</span>}
          {!agentLoading && !agentAvailable && (
            <div style={{ fontSize: "12.5px", color: "var(--warn)", padding: "6px 10px", background: "var(--warn-soft)", borderRadius: "6px" }}>
              No SSH agent detected. Start an agent (<code>eval $(ssh-agent -s)</code>) and restart the orchestrator.
            </div>
          )}
          {!agentLoading && agentAvailable && agentKeys.length === 0 && (
            <div style={{ fontSize: "12.5px", color: "var(--text-dim)" }}>
              SSH agent is available but has no loaded keys. Try <code>ssh-add ~/.ssh/id_ed25519</code>.
            </div>
          )}
          {!agentLoading && agentKeys.length > 0 && (
            <Field label="Agent key (optional — leave blank to try all loaded keys)">
              <FieldSelect
                value={config["sshAgentPublicKey"] ?? ""}
                onChange={(e) => onConfigChange("sshAgentPublicKey", e.currentTarget.value)}
              >
                <option value="">(use any loaded key)</option>
                {agentKeys.map((k) => (
                  <option key={k.publicKey} value={k.publicKey}>{k.comment} [{k.keyType}]</option>
                ))}
              </FieldSelect>
            </Field>
          )}
          <div style={{ fontSize: "11.5px", color: "var(--text-dim)", lineHeight: 1.5 }}>
            The system SSH agent socket is forwarded into agent containers via the same-path trick.
            Keys loaded in the agent are available to all git operations.
          </div>
        </div>
      )}

      {/* Generated key panel */}
      {mode === "generated" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          {pubKey ? (
            <>
              <div style={{ fontSize: "12.5px", color: "var(--ok)", fontWeight: 500 }}>✓ Key configured — save the integration to persist it</div>
              <div style={{ position: "relative" }}>
                <pre
                  aria-label="Generated SSH public key"
                  style={{
                    margin: 0,
                    padding: "10px 72px 10px 12px",
                    fontFamily: "var(--font-mono)",
                    fontSize: "11px",
                    lineHeight: 1.5,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-all",
                    userSelect: "all",
                    background: "var(--panel-2)",
                    border: "1px solid var(--border)",
                    borderRadius: "6px",
                    color: "var(--text)",
                  }}
                >
                  {pubKey}
                </pre>
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={handleCopy}
                  style={{ position: "absolute", top: "6px", right: "6px", fontSize: "11.5px" }}
                >
                  {copied ? "Copied!" : "Copy"}
                </button>
              </div>
              <div style={{ fontSize: "11.5px", color: "var(--text-dim)", lineHeight: 1.5 }}>
                Add this public key to your {providerName} account: <strong>Settings → SSH Keys</strong>
              </div>
              {copyError && <span role="alert" style={{ fontSize: "12px", color: "var(--danger)" }}>{copyError}</span>}
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => { void handleGenerate(); }}
                disabled={generating}
                style={{ alignSelf: "flex-start" }}
              >
                {generating ? "Generating…" : "Regenerate key"}
              </button>
            </>
          ) : (
            <>
              <div style={{ fontSize: "12.5px", color: "var(--text-dim)" }}>No key generated yet.</div>
              <button
                type="button"
                className="btn sm secondary"
                onClick={() => { void handleGenerate(); }}
                disabled={generating}
                style={{ alignSelf: "flex-start" }}
              >
                {generating ? "Generating…" : "Generate key"}
              </button>
            </>
          )}
          {genError && <span style={{ fontSize: "12px", color: "var(--danger)" }}>{genError}</span>}
        </div>
      )}
    </div>
  );
}

export function IntegrationFormModal({ integration, plugins, onClose, onSaved, onDirtyChange }: Props) {
  const isEdit = !!integration;

  const [step, setStep] = useState<"pick" | "form">(isEdit ? "form" : "pick");
  const [selectedType, setSelectedType] = useState<string>(integration?.provider ?? "");
  const [name, setName] = useState(integration?.name ?? "");
  const [config, setConfig] = useState<Config>(() => {
    if (integration?.config) {
      try { return integration.config as Config; } catch { /* ignore */ }
    }
    return {};
  });
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [testLogs, setTestLogs] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const currentFormRef = useRef<IntegrationFormSnapshot>({ provider: selectedType, name, config });
  currentFormRef.current = { provider: selectedType, name, config };

  const plugin = plugins.find((p) => p.provider === selectedType);

  const handleCopyUserCode = useCallback((code: string) => {
    void copyText(code).then(() => {
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2000);
    }).catch(() => {
      setCopiedCode(false);
    });
  }, []);

  const setConfigField = useCallback((key: string, val: string) => {
    setConfig((prev) => ({ ...prev, [key]: val }));
    setTestResult(null);
    setTestLogs([]);
    onDirtyChange(true);
  }, [onDirtyChange]);

  const handleOAuthToken = useCallback((token: string) => {
    if (!plugin?.oauth) return;
    setConfigField(plugin.oauth.tokenField, token);
    setTestResult("OAuth connected — token received.");
  }, [plugin, setConfigField]);

  const oauth = useOAuthFlow(plugin?.oauth, handleOAuthToken);

  const showOAuth = plugin?.oauth
    ? !plugin.oauth.dependsOn || config[plugin.oauth.dependsOn.field] === plugin.oauth.dependsOn.value
    : false;

  const handlePickType = (type: string) => {
    // Pre-seed config with default values for select fields so dependsOn
    // conditions evaluate correctly on first render (no toggling required).
    const newPlugin = plugins.find((p) => p.provider === type);
    const defaults: Config = {};
    for (const f of newPlugin?.requiredFields ?? []) {
      if (f.type === "select" && f.options && f.options.length > 0) {
        defaults[f.key] = f.options[0]!.value;
      }
    }
    setSelectedType(type);
    setConfig(defaults);
    setTestResult(null);
    setTestLogs([]);
    setError(null);
    setStep("form");
    onDirtyChange(true);
  };

  const handleBackToPicker = () => {
    setStep("pick");
    setSelectedType("");
    setConfig({});
    setTestResult(null);
    setTestLogs([]);
    setError(null);
    onDirtyChange(name.trim().length > 0);
  };

  const testConnection = async (snapshot: IntegrationFormSnapshot): Promise<boolean> => {
    setTesting(true);
    setTestResult(null);
    setTestLogs([]);
    setError(null);
    const formChanged = () => {
      const current = currentFormRef.current;
      return current.provider !== snapshot.provider || current.name !== snapshot.name || current.config !== snapshot.config;
    };
    const reportChangedForm = () => {
      setTestLogs([]);
      setTestResult("Configuration changed during testing. Test again before adding the integration.");
    };
    try {
      const payload = { provider: snapshot.provider, name: snapshot.name || "test", config: snapshot.config };
      const body = integration ? { ...payload, integrationId: integration.id } : payload;
      const res = await api.post<{ success: boolean; message?: string; error?: string; logs?: string[] }>(
        "/api/admin/integrations/test",
        body
      );
      if (formChanged()) {
        reportChangedForm();
        return false;
      }
      setTestLogs(res.logs ?? []);
      setTestResult(res.success ? (res.message ?? "Connection successful") : (res.error ?? "Test failed"));
      return res.success;
    } catch (e) {
      if (formChanged()) {
        reportChangedForm();
        return false;
      }
      setTestResult(e instanceof Error ? `Error: ${e.message}` : "Test failed");
      return false;
    } finally {
      setTesting(false);
    }
  };

  const handleTest = async (): Promise<void> => {
    await testConnection({ provider: selectedType, name, config });
  };

  const handleSave = async () => {
    if (!name.trim()) { setError("Integration name is required"); return; }
    setSaving(true);
    setError(null);
    try {
      if (isEdit) {
        await api.put(`/api/admin/integrations/${integration!.id}`, { name, config });
      } else {
        const snapshot = { provider: selectedType, name, config };
        if (!(await testConnection(snapshot))) return;
        await api.post("/api/admin/integrations", snapshot);
      }
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  if (step === "pick") {
    return (
      <Modal
        title="Add Integration"
        sub={plugins.some((plugin) => plugin.unavailableReason !== undefined)
          ? "Choose the provider type to configure. Greyed-out agent engines are not installed: request them under Configuration → System → Agent engines, then rerun ./scripts/start.sh."
          : "Choose the provider type to configure."}
        wide
        onClose={onClose}
        footer={
          <>
            <span className="spacer" />
            <button className="btn" onClick={onClose}>Cancel</button>
          </>
        }
      >
        <TypePicker plugins={plugins} onSelect={handlePickType} />
      </Modal>
    );
  }

  return (
    <Modal
      title={isEdit ? `Edit — ${integration!.name}` : "Add Integration"}
      sub={plugin ? `Configure ${plugin.name} integration` : undefined}
      onClose={onClose}
      footer={
        <div
          data-tour="integration-form-actions"
          style={{ display: "flex", alignItems: "center", gap: "10px", width: "100%" }}
        >
          <button className="btn ghost" onClick={handleTest} disabled={testing || saving}>
            {testing ? "Testing…" : <><Icon name="bolt" size={13} /> Test</>}
          </button>
          <span className="spacer" />
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" onClick={handleSave} disabled={saving || testing}>
            {testing && !isEdit ? "Testing…" : saving ? "Saving…" : isEdit ? "Save changes" : "Add integration"}
          </button>
        </div>
      }
    >
      <FormRow>
        {!isEdit && plugin && (
          <div
            style={{
              display: "flex", alignItems: "center", gap: "10px",
              padding: "10px 14px",
              background: "var(--panel-2)", border: "1px solid var(--border-soft)",
              borderRadius: "var(--radius-sm)",
            }}
          >
            <ProviderGlyph provider={selectedType} size={34} />
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: "13px", fontWeight: 600, marginBottom: "5px" }}>{plugin.name}</div>
              <CapabilityPills capabilities={plugin.domainCapabilities} />
            </div>
            <button
              className="btn ghost"
              onClick={handleBackToPicker}
              style={{ fontSize: "12px", padding: "4px 10px", display: "flex", alignItems: "center", gap: "4px" }}
            >
              <Icon name="chevron" size={13} style={{ transform: "rotate(180deg)" }} />
              Change
            </button>
          </div>
        )}

        <Field label="Name" required>
          <FieldInput
            data-tour="integration-form-name"
            value={name}
            placeholder={`My ${plugin?.name ?? "integration"}`}
            onChange={(e) => setName(e.currentTarget.value)}
          />
        </Field>

        {/* Regular dynamic fields */}
        <div data-tour="integration-form-provider-fields" style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          {plugin?.requiredFields.filter((f) => !f.advanced && !f.hidden).map((field) => (
            <DynamicField
              key={field.key}
              field={field}
              value={config[field.key] ?? ""}
              onChange={(v) => setConfigField(field.key, v)}
              allValues={config}
            />
          ))}
        </div>

        {/* SSH Authentication section — shown for any provider that supports SSH auth */}
        {plugin?.supportsSshAuth && (
          <SshAuthSection
            provider={selectedType}
            providerName={plugin.name}
            config={config}
            onConfigChange={setConfigField}
          />
        )}

        {/* Advanced settings (collapsed by default) */}
        {(plugin?.requiredFields.some((f) => f.advanced)) && (
          <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
            <button
              type="button"
              className="btn sm"
              data-tour="integration-form-advanced-toggle"
              onClick={() => setShowAdvanced((p) => !p)}
              style={{ alignSelf: "flex-start", gap: "6px" }}
            >
              <Icon name="config" size={13} />
              Advanced settings
              <Icon name="chevdown" size={12} style={{ transition: "transform 0.15s", transform: showAdvanced ? "rotate(180deg)" : "none" }} />
            </button>
            {showAdvanced && (
              <div data-tour="integration-form-advanced-fields" style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                {plugin.requiredFields.filter((f) => f.advanced).map((field) => (
                  <DynamicField
                    key={field.key}
                    field={field}
                    value={config[field.key] ?? ""}
                    onChange={(v) => setConfigField(field.key, v)}
                    allValues={config}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {/* OAuth device flow */}
        {showOAuth && plugin?.oauth && (
          <div
            data-tour="integration-form-oauth"
            style={{
              padding: "14px 16px",
              background: "var(--panel-2)",
              border: "1px solid var(--border-soft)",
              borderRadius: "var(--radius-sm)",
              display: "flex",
              flexDirection: "column",
              gap: "10px",
            }}
          >
            <div style={{ fontSize: "13px", fontWeight: 600 }}>{plugin.oauth.heading}</div>
            {oauth.userCode ? (
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                <div style={{ fontSize: "13px" }}>
                  Visit{" "}
                  <a href={oauth.verificationUri ?? "#"} target="_blank" rel="noreferrer" style={{ color: "var(--accent)" }}>
                    {oauth.verificationUri}
                  </a>{" "}
                  and enter code:
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <div
                    style={{
                      fontFamily: "var(--font-mono)",
                      fontSize: "20px",
                      fontWeight: 700,
                      letterSpacing: "0.15em",
                      color: "var(--accent)",
                      padding: "8px 12px",
                      background: "var(--panel)",
                      borderRadius: "var(--radius-sm)",
                      display: "inline-block",
                    }}
                  >
                    {oauth.userCode}
                  </div>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => handleCopyUserCode(oauth.userCode ?? "")}
                    style={{ gap: "6px" }}
                  >
                    {copiedCode && <Icon name="check" size={13} />}
                    {copiedCode ? "Copied" : "Copy"}
                  </button>
                </div>
                <div style={{ fontSize: "12.5px", color: "var(--text-dim)" }}>
                  {plugin.oauth.pendingLabel} — waiting for authorisation…
                </div>
                <button className="btn ghost" onClick={oauth.cancel} style={{ alignSelf: "flex-start" }}>
                  Cancel
                </button>
              </div>
            ) : oauth.awaitingCode ? (
              <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                <div style={{ fontSize: "13px" }}>
                  1. Open the authorization page, sign in, and approve access:
                </div>
                <a
                  href={oauth.authorizationUrl ?? "#"}
                  target="_blank"
                  rel="noreferrer"
                  className="btn secondary"
                  style={{ alignSelf: "flex-start", textDecoration: "none" }}
                >
                  Open {plugin.name} authorization page ↗
                </a>
                <div style={{ fontSize: "13px" }}>
                  2. Copy the authorization code shown afterwards and paste it here:
                </div>
                <FieldInput
                  type="text"
                  value={oauth.code}
                  onChange={(e) => oauth.setCode(e.currentTarget.value)}
                  placeholder="Paste authorization code…"
                />
                <div style={{ display: "flex", gap: "8px" }}>
                  <button
                    className="btn secondary"
                    onClick={oauth.submitCode}
                    disabled={oauth.submitting || !oauth.code.trim()}
                  >
                    {oauth.submitting ? "Connecting…" : "Connect"}
                  </button>
                  <button className="btn ghost" onClick={oauth.cancel}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button
                className="btn secondary"
                onClick={oauth.start}
                disabled={oauth.pending}
                style={{ alignSelf: "flex-start" }}
              >
                {config[plugin.oauth.tokenField] ? plugin.oauth.reconnectLabel : plugin.oauth.connectLabel}
              </button>
            )}
            {oauth.oauthError && <span style={{ fontSize: "12.5px", color: "var(--danger)" }}>{oauth.oauthError}</span>}
          </div>
        )}

        {testResult && (
          <div
            style={{
              fontSize: "12.5px",
              padding: "8px 12px",
              background: testResult.toLowerCase().includes("success") || testResult.toLowerCase().includes("connected")
                ? "var(--ok-soft)"
                : "var(--danger-soft)",
              color: testResult.toLowerCase().includes("success") || testResult.toLowerCase().includes("connected")
                ? "var(--ok)"
                : "var(--danger)",
              borderRadius: "var(--radius-sm)",
              display: "flex",
              flexDirection: "column",
              gap: testLogs.length > 0 ? "6px" : "0px",
            }}
          >
            <div>{testResult}</div>
            {testLogs.length > 0 && (
              <div
                style={{
                  fontSize: "12px",
                  fontFamily: "var(--font-mono, monospace)",
                  lineHeight: "1.6",
                  opacity: 0.9,
                }}
              >
                {testLogs.map((line, i) => (
                  <div key={i}>{line}</div>
                ))}
              </div>
            )}
          </div>
        )}

        <FormError msg={error} />
      </FormRow>
    </Modal>
  );
}
