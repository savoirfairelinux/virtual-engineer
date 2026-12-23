# Give agents MCP tools

Let Copilot and Claude agents call tools on a remote MCP server, such as an issue tracker or a documentation search.

An administrator registers the server once; each agent then opts in. A run only reaches the servers its agent selected, and only their listed tools.

## Register a server

Open **Configuration → MCP Servers** (needs the `policy.manage` permission) and add a server:

- **Name**: a lower-case slug the agent sees, for example `issue-tracker`.
- **URL**: the server's streamable HTTP endpoint. Only HTTPS is accepted; the agent sandbox gets network access to this host only, for the duration of the run.
- **Headers**: for example `Authorization: Bearer …`. Values are encrypted at rest and never enter the sandbox: the agent sees a placeholder that the sandbox proxy replaces on requests to the server. Changing the URL clears them, so credentials never follow a server to another host.
- **Tools**: every tool agents may call, each marked **read** or **write**. Tools that are not listed, or not enabled, are refused even if the server offers them.
- **Coding agents** and **Review agents**: the most each agent type can get: no tools, read tools, or read and write tools.

Agents may call the listed tools whenever the task calls for it, including when a ticket or change asks them to. Tickets and reviewed changes can carry instructions aimed at the agent, so only unlock write tools where that is acceptable, and keep review access to read tools unless you trust every change the agent reviews.

## Select servers for an agent

Edit a Copilot or Claude agent and tick the servers it should use under **MCP servers**. Write tools stay locked unless you also tick **Allow write tools**, which is offered only where the server's ceiling for that agent type allows writes. Review agents need the VE direct review strategy.

The agent's prompt names the selected servers and their tools. Projects use the servers of the agent they are bound to.

## What changes when you edit a server

Runs pick up the current server settings when they start. For reviews, this includes each separate deep-review stage, even if it was already queued. Disabling a server, closing it to an agent type, or removing a tool takes effect on the next run of every agent that selected it; lowering a ceiling from write to read relocks write tools even for agents that allowed them.

Unavailable selections stay visible in the agent editor. Uncheck one to remove the binding and prevent it from taking effect again if the server is reopened. Deleting a server removes it from every agent.
