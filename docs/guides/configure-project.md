# Configure a project

Repository, branch, bindings, agent.

A project is the object that ties a repository, a branch, a set of integrations, and an agent together.

In **Configuration → Projects → New project**, choose **Implement tickets** or **Review code changes**. For tickets, choose the ticketing connection and project key, then add one or more push targets with their own repository connection and branch. VE polls the ticket source for assigned tickets. For reviews, choose a review connection, one or more repositories, and optional exact branch names. Leave branches blank to review all branches. Manual assignment waits for VE to be added as a reviewer; supported connections can also add VE automatically on new revisions.

Pick a discovered repository or enter its key manually, including when the repository is missing from discovery. Select an enabled agent that matches the project's purpose. If a connection or agent is missing, operators with the required permissions can create it from the setup page and return to the same draft. New agents start with the standard configuration for that purpose. Cancelling a dependency form keeps the project draft; dependencies already saved are separate resources and are not deleted if you cancel project setup.

Open the advanced settings only if you need them. Select **Preview behavior** to check what will start the workflow, which repositories and branches it will affect, and which agent will run. Go back to adjust the draft or select **Create project** to save. New projects start enabled and open in their detail view if you have permission to read them.

Existing projects still use the edit form. Leaving an edited form asks whether to discard unsaved changes. A disabled agent already bound to a project remains visible, but you must re-enable it or choose another enabled agent before saving. Changing the agent asks before clearing additional skill sources from the draft.

## Use different task instructions for one project

Open the project's detail and choose **Manage task instructions**. If you can
read the effective instructions, edit the project and create prompts,
**Customize for this project** opens an editor seeded with the current text.
**Save replacement** creates a new prompt and links it to this project in one
operation. This replaces the whole task instructions prompt; it does not append
text or modify the original prompt, the bound agent, or other projects.

**Reset to agent instructions** removes the project override and uses the
agent's current instructions again. The replacement stays in the Prompts
library. Reset requires project edit access and readable agent instructions,
but does not require permission to create or delete prompts. Neither operation
changes standing rules, native review strategy, or an explicit retry prompt.
When a coding project has no explicit retry prompt, retry cycles still fall
back to the effective task instructions.

If active tasks are listed, confirm before applying the change or cancel to
keep the current settings. If another edit changes the source or binding while
you are editing, close and reopen the editor to load the latest instructions
before applying changes.

## Save and run the project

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

**Configuration diagnostics** next to the preview identifies problems in saved
settings, such as a disabled agent or integration, an unresolved prompt, or a
missing ticket source, push target, or review source. Use the edit links to fix
project settings you can change, or open the linked agent's settings. If a
dependency could not be checked, you may not have access to it; ask someone
with access to review the configuration. No issues found means only that the
saved settings checked had no issues. The preview does not test provider
connectivity, poll for work, clone a repository, or start a run.
