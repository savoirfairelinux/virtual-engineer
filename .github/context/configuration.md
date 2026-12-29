# Configuration Reference

**Source:** [src/config.ts](../../src/config.ts) — Zod-validated `AppConfig`. Empty strings are preprocessed to `undefined`, so env overrides like `FIELD=""` do not poison optional settings. A `.env` file in `process.cwd()` is loaded if present; existing `process.env` values win.

## Layered configuration

1. **Environment variables** populate `AppConfig` (system/infra settings only).
2. **All provider config** (Redmine, Gerrit, GitLab, GitHub, Copilot, Claude, Aider, Goose, Codex, Gemini, OpenCode, and Cursor credentials) lives exclusively in the `integrations` database table, managed via the admin UI.
3. **Admin authentication sources** (LDAP directories for dashboard sign-in) live in the `auth_sources` table and are managed under Configuration → Authentication. There are no LDAP environment variables; storing a bind password requires `ADMIN_AUTH_SECRET`.
4. `src/index.ts` hot-refreshes runtime dependencies after integration changes, so admin edits are picked up without a process restart.

## Environment variables

All variables are optional. Only system/infra settings remain in the environment layer.

### Application

| Var | Default | Notes |
|---|---|---|
| `NODE_ENV` | `development` | `development` \| `production` \| `test`. `test` silences the logger by default. |
| `LOG_LEVEL` | `info` | Pino level. Log records are enriched from the database (wired in `src/index.ts`): `integrationId`, `projectId`, `agentId`, `userId`, `promptId` gain `integrationName` / `projectName` / `agentName` / `userName` / `promptName`; `taskId` gains `ticketId`, `ticketTitle` (≤80 chars), `projectId`, and `projectName`. Explicit fields win. |
| `DATABASE_PATH` | `./data/virtual-engineer.db` | SQLite file path. Its directory also holds `ssh/known_hosts`, the VE-managed trust-on-first-use file used for SSH hosts without a configured known_hosts path. |

### Admin server

| Var | Default | Notes |
|---|---|---|
| `ADMIN_API_ENABLED` | `true` | Boolean. |
| `ADMIN_API_HOST` | `127.0.0.1` | Bind host. |
| `ADMIN_API_PORT` | `3100` | Port. |
| `ADMIN_AUTH_SECRET` | — | Required whenever provider credentials or LDAP bind passwords are created or already stored. Encrypts OAuth/password fields at rest with AES-256-GCM; startup fails closed if credentials exist without it. `ConfigSchema` enforces a 32-character minimum when set (throws `Invalid configuration` with a message pointing to `openssl rand -hex 32`); the documented generation command produces a 64-character value. Admin auth itself uses DB-backed user accounts + session tokens (opaque Bearer token, sha256-hashed in `user_sessions`), **not** HMAC. |
| `ADMIN_TRUST_PROXY` | `false` | When `true`, derive the client IP from the first `X-Forwarded-For` value for login rate-limiting and webhook IP restrictions. Enable only behind a trusted reverse proxy that overwrites inbound forwarding headers. Webhook signatures remain mandatory. |

There is no `PUBLIC_BASE_URL` env var in `ConfigSchema`; a `publicBaseUrl` value exists only as an optional dependency field wired into the admin server (used to render webhook URLs), not as configuration parsed by `src/config.ts`.

### Workflow

| Var | Default | Notes |
|---|---|---|
| `POLLING_INTERVAL_MS` | `30000` | **DB-managed** seed only. Tick interval for the polling loop (ms); the live value lives in `app_settings` and is edited at runtime via admin UI → System Settings. |
| `MAX_AGENT_CYCLES` | `3` | **DB-managed** seed only. Per-task cap for ticket-driven codegen tasks. |
| `MAX_RETRY_ATTEMPTS` | `5` | **DB-managed** seed only. Per-ticket cap; polling skips tickets once exceeded. |
| `MAX_COMMITS_PER_CYCLE` | `10` | Upper bound on commits the agent may create in one cycle. |
| `AGENT_TIMEOUT_MS` | `3_600_000` | **DB-managed** seed only. Host-side agent timeout (60 min); the live value lives in `app_settings` and is edited at runtime via admin UI → System Settings. |
| `SHUTDOWN_DRAIN_TIMEOUT_MS` | `900_000` | On SIGTERM/SIGINT, how long running agent workflows may finish (15 min), measured from shutdown initiation. No new cycle starts while draining; queued tasks can resume after restart. `0` skips the workflow wait but still shuts down intake; a second signal abandons the wait. `scripts/start.sh` derives the container's `--stop-timeout` from it (plus 30 s), stops the running orchestrator before gateway changes or container replacement, and passes the same effective value to the container with `-e`. |
| `TICKET_CLOSE_MAX_RETRIES` | `5` | **DB-managed** seed only. `pRetry` retry count for `closeTicket()`'s ticket-closing call after MERGED; the live value lives in `app_settings` and is edited at runtime via admin UI → System Settings. |
| `TICKET_CLOSE_RETRY_MIN_TIMEOUT_MS` | `5000` | **DB-managed** seed only. `pRetry` minimum backoff (ms) between ticket-close retries; the live value lives in `app_settings` and is edited at runtime via admin UI → System Settings. |
| `MAX_REVIEW_COMMENTS` | `20` | Max inline comments posted per review pass; the rest are folded into the summary. |
| `MAX_REVIEW_REPLIES` | `20` | Max discussion-thread replies VE posts per review pass. |
| `REVIEW_MIN_SEVERITY` | `info` | Minimum severity (`nit` < `info` < `warning` < `error`) for an inline comment; lower severities are folded into the summary. |

### Agent runtime / workspace

| Var | Default | Notes |
|---|---|---|
| `AGENT_CONTAINER_IMAGE` | `virtual-engineer-workspace:latest` | Base image the OpenShell sandbox is created from (`sandbox create --from`). It ships only Copilot; every other engine uses `<name>-<engine>:<tag>` derived from it (`agentEngineImage()` in `src/agents/agentEngines.ts`). `scripts/start.sh` builds images under the same names; a digest-pinned value is treated as externally managed (no local builds or pruning). |
| `WORKSPACE_BASE_DIR` | `/tmp/virtual-engineer/workspaces` | Host scratch directory for the per-task git workspace. The workspace is uploaded into the sandbox at `/sandbox` and (for coding runs) downloaded back; there are no Docker named volumes or bind mounts. |

There is **no** `AGENT_DOCKER_NETWORK` variable — sandbox egress is opened per run through OpenShell (`allowEgress`), not by attaching a Docker bridge network. `ConfigSchema` / `fromEnv()` cover exactly the 21 keys in the four tables above; nothing else in `src/config.ts` is env-backed.

### Read outside `ConfigSchema`

These are read directly from `process.env` and are **not** part of `AppConfig`:

| Var | Default | Read by | Notes |
|---|---|---|---|
| `SKILLS_CLI_PACKAGE` | `skills@1.5.16` | `src/admin/skillSourceDiscovery.ts`, `src/workspace/skillSources.ts`, `src/workspace/skillSourceInstaller.ts` | `npx` package used both to **list** installable skills for the project form and to **install** them host-side before workspace upload — see [modules/workspace.md](modules/workspace.md#external-skill-sources). |
| `OPENSHELL_GATEWAY` / `OPENSHELL_GATEWAY_ENDPOINT` | — | `src/runtime/runtimeStartup.ts` (`resolveOpenShellGateway`) | Gateway endpoint used for the startup health probe; `OPENSHELL_GATEWAY` wins. |
| `OPENSHELL_OIDC_CLIENT_SECRET` | — | `src/index.ts` | Presence enables the OpenShell client-credentials re-login path. |
| `VE_GIT_SHA` / `VE_BUILD_DATE` | — | `src/version.ts` | Build metadata reported at startup, by `GET /api/admin/status`, and in the admin top bar. `scripts/start.sh` passes them as orchestrator image build args. Without `VE_GIT_SHA`, a local checkout uses `git rev-parse --short HEAD`. The version always comes from the root `package.json`. |
| `COPILOT_DISABLE_BUILTIN_MCPS` | — | `src/agents/copilotAdapter.ts`, `agent-worker/src/providers/copilot.ts` (`disableBuiltinGitHubMcp`) | When `1`, the Copilot adapter forwards it to review sandboxes and the worker adds `github-mcp-server` to `disabledMcpServers` in `$HOME/.copilot/settings.json` before starting the CLI, so the agent cannot read live GitHub content. Intended for offline replays and benchmarks of past changes; leave unset in production. |
| `SSH_AUTH_SOCK` | — | `src/admin/adminIntegrationRoutes.ts`, `src/admin/skillSourceDiscovery.ts` | Host-side SSH agent for admin-side discovery/validation only; never forwarded into a sandbox. |

### Docker launcher

`scripts/start.sh` reads `.env` without overriding existing environment variables.
These launcher settings are not part of `AppConfig`:

| Var | Default | Notes |
|---|---|---|
| `AGENT_ENGINES` | _(empty)_ | Extra engine images to build on top of the admin selection: comma-separated engine ids or `all`. Unknown ids abort the launcher. |
| `REVIEW_DIFF_TMPFS_SIZE` | `2g` | Size limit for the orchestrator's `/tmp/ve-review-diffs` tmpfs, shared by concurrent Gerrit diff fetches. Accepts a positive integer followed by `m` (MiB) or `g` (GiB); empty uses the default, zero and malformed values fail before startup side effects. |
| `VE_IMAGE_TAG` | _(empty)_ | Release version (`X.Y.Z` or `vX.Y.Z`). When set, the launcher pulls the published orchestrator and agent-engine images for that release and tags them under the local names instead of building this checkout; an image already present is reused offline. `scripts/update.sh` sets it. Empty builds locally. |
| `VE_IMAGE_REPO` | `docker.io/sflinux/virtual-engineer` | Orchestrator image repository for `VE_IMAGE_TAG`. |
| `VE_AGENT_IMAGE_REPO` | `docker.io/sflinux/virtual-engineer-workspace` | Agent image repository for `VE_IMAGE_TAG`, shared by every engine: Copilot is tagged `<version>`, other engines `<version>-<engine>`. |

`scripts/update.sh` (see [architecture.md](architecture.md#deployment)) reads the
same `.env` plus `VE_UPDATE_REMOTE` (Git remote with release tags, default
`origin`), `VE_UPDATE_HEALTH_TIMEOUT` (seconds, default 300),
`VE_UPDATE_KEEP_BACKUPS` (default 3) and `VE_RELEASES_API` (latest-release
endpoint, default the GitHub API). `VE_RELEASES_API` also configures the
release checker used by the Admin API and Updates panel; shell environment
values override `.env` for the host updater.

This remains RAM-backed storage (potentially swapped), not a disk quota. Size it
for available memory and concurrent reviews; Git shallow fetches can still be
large, and merge-commit reviews deepen the fetch until the merge base is present
(up to the full history). Review diff directories are cleaned after success or
failure. Set, for example, `REVIEW_DIFF_TMPFS_SIZE=4g` in `.env` and rerun
`./scripts/start.sh` while no tasks are active. The mount option participates in
the existing run-config hash, so changing it recreates the orchestrator
container. This setting does not change OpenShell sandbox limits or Kubernetes
deployment storage.

## Boot-time validation

`getConfig()` parses `process.env` once and throws on invalid combinations, listing all offending fields. Tests call `resetConfig()` to invalidate the singleton cache between cases.

Validation rules:
- `NODE_ENV` must be `development`, `production`, or `test`.
- `ADMIN_API_PORT` must be a positive integer.
- All numeric fields must be positive integers.

## Testing patterns

- Unit tests use `vi.stubEnv("KEY", "VALUE")` or temporary `process.env` mutation plus `resetConfig()`.
- Integration tests seed DB-backed integrations and agents via the admin API.
- Unit tests use Vitest mocks and local fakes, so the test suite does not require external provider systems.

## Related docs

- [INDEX.md](INDEX.md) — navigable context index
- [architecture.md](architecture.md) — layered architecture and data flow
- [database.md](database.md) — `app_settings` (DB-managed workflow settings, including the agent timeout)
- [testing.md](testing.md) — env-var stubbing patterns (`resetConfig`)
- [copilot-instructions.md](../copilot-instructions.md) — always-loaded routing and the rule that provider config lives in the database
