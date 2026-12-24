# Author a prompt

Clone a built-in and bind the clone.

Prompts are database records, not files. Clone a built-in rather than editing it, so a fresh seed stays comparable.

- A `system` prompt sets the role and constraints. An `instructions` prompt sets the procedure for one workflow.
- Both are mandatory on every agent, and resolution is fail-closed.
- The user prompt is generated per cycle and never stored, so never put per-ticket detail in a stored prompt.
- Feedback cycles use `instructions_feedback_code`, which is a separate record from the first-pass instructions.

## Compare and restore versions

Open a custom prompt under **Configuration → Prompts** and select **View version history**. Choose any two versions to compare: `−` marks removed lines and `+` marks added lines. Existing custom prompts start with a baseline of their current text when history is installed; earlier edits cannot be recovered. Built-ins do not have editable history.

To restore an older version, compare from the current version to the one you want, select **Review rollback**, and confirm. A rollback creates a new current version; it does not edit old entries or affect past runs. If the current version changed in the meantime, reload history and review the new comparison before confirming again.

Saving a new prompt or a private copy only adds it to the library. Saving or rolling back an **existing** prompt replaces its active content. Agents and projects that already reference it can use that content on subsequent runs without rebinding or a separate production deployment. Confirm rollback even for a private prompt: other users or workflows may have access that is not shown in the prompt’s usage list.
