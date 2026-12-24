# Configure a project

Repository, branch, bindings, agent.

A project is the object that ties a repository, a branch, a set of integrations, and an agent together.

- Set the repository and the base branch VE should work from.
- Bind one integration per capability the project needs. A coding project needs `issue_tracking`; a review project does not.
- Scope `issue_tracking` to a ticket project key, and `code_review` to the repositories it may act on.
- Bind an enabled agent of the matching type, then enable the project to accept new work. Coding projects poll their ticket source; review projects accept review tasks for the configured repositories.

If the project form reports missing prerequisites, use **Open Agents Library** or **Open Integrations** (when you have access) to set up the dependency. Leaving an edited form asks whether to discard unsaved changes. A disabled agent already bound to a project remains visible, but you must re-enable it or choose another enabled agent before saving. Changing the agent asks before clearing additional skill sources from the draft.

When an execution configuration change affects active tasks, the save confirmation lists the affected task IDs. They continue their current cycle and may fail if a later step is incompatible with the new configuration. Cancel the confirmation to keep editing without saving.

Concurrency is per agent, not global: each agent carries its own limit for how many cycles may run at once.

Open **Configuration → Projects** and select a project to see its saved
settings, grouped by trigger, repositories, and workflow. If you can edit the
project, the edit links take you to the corresponding field in the project
editor. **Advanced settings** is expandable and starts open when a non-default
option is configured. Manage integrations under **Connections**, and reuse
agents and prompts from **Library**.

**What will run** is a read-only preview of the saved configuration. It shows
where the effective agent, provider, model, and instructions come from, along
with retry behavior for coding projects or strategy and depth for review
projects. Provider defaults and native-review model selection are identified
separately. Linked settings you do not have access to, or that cannot be
resolved, are marked **Unavailable**. The preview does not expose credentials,
prompt content, or script contents.
