# Prompts

System, instructions, and the per-cycle user prompt.

Every agent references one `system` prompt and one `instructions` prompt. Both are mandatory and resolution is fail-closed: there is no generic or provider-specific fallback, so a missing prompt stops the cycle instead of silently degrading it.

The user prompt is generated per cycle from the ticket or the review and is never stored.

## Seeded built-ins

```
system_generic_code
instructions_generic_code
instructions_feedback_code
system_review
instructions_review
```

A fresh database seeds exactly these five. Built-ins are refreshed from `prompts/` at startup, so agents bound to `instructions_review` pick up a new version on upgrade, while private copies keep their own text. To change behavior, clone one and bind the clone — see [Author a prompt](../guides/author-prompt.md).

In **Configuration → Agents**, a new agent starts with the standard coding or review preset and lets you preview its selected instructions. The form preselects only built-ins you can read; if a required prompt is unavailable, choose a readable replacement in **Advanced settings** or ask an administrator for access. The coding retry prompt is optional. Advanced settings also contain concurrency, provider options, and supported review strategies. Provider-native review requires its designated system prompt and chooses its own model. Editing an agent does not reapply the standard defaults.
