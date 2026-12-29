# FAQ

Recurring operational questions.

## Can we run it fully self-hosted?

Yes. The orchestrator, SQLite database, OpenShell gateway, and sandboxes all run on your infrastructure. Keep the Admin UI on loopback or behind a trusted reverse proxy.

## What happens if a cycle crashes mid-run?

SQLite runs in WAL mode and the state machine is persisted. A graceful restart (`start.sh` or `docker stop`) gives running agent workflows up to `SHUTDOWN_DRAIN_TIMEOUT_MS` to finish. `start.sh` stops the orchestrator before changing its OpenShell gateway or connection profile, for either compute driver. Queued work can resume, but startup marks tasks left in `AGENT_RUNNING` or `REVIEW_RUNNING` as failed after a crash or an interrupted drain. Automatic retry is not guaranteed.

The admin API and dashboard close before the orchestrator waits for running workflows. Monitor the drain through process logs (for containers, `docker logs -f ve-orchestrator`).

## Can the agent merge its own changes?

No. It proposes changes and votes on review; merging follows your existing branch protection.

## Can we run several engines at once?

Yes. Multiple active integrations of the same provider run in parallel, and each agent selects its own engine and model.

## How do we report a vulnerability?

Privately, to contact@savoirfairelinux.com rather than a public issue. Reports are acknowledged within 48 hours and assessed within 7 days.
