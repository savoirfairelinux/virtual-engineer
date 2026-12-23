# Update

Move a `start.sh` deployment to a new release, from the host or from System settings.

Every release publishes ready-built images to Docker Hub, so an update pulls images instead of rebuilding them. The orchestrator is `sflinux/virtual-engineer:<version>`; the agent images share `sflinux/virtual-engineer-workspace`, tagged `<version>` for Copilot and `<version>-<engine>` for the other engines. Only the engines the deployment uses are pulled, and only the layers a release changed are downloaded.

## From the host

```
./scripts/update.sh            # latest release
./scripts/update.sh 0.4.0      # a specific release
./scripts/update.sh --check    # running and latest versions
```

The update runs these steps:

1. It fetches the release tag and pulls its images while the current version keeps running. If they are not published yet, nothing changes.
2. It snapshots `.env`, the Git checkout, and the current images, using the running container's immutable image ID for the orchestrator rollback image. Update backups are stored outside the container-writable data directory at `$XDG_STATE_HOME/virtual-engineer/update-backups/` (default: `~/.local/state/virtual-engineer/update-backups/`).
3. It stops the orchestrator with `docker stop`, which waits up to the container's own stop timeout.
4. Once Docker confirms the orchestrator stopped, it copies the database to the host-owned backup directory. Snapshot inputs in the shared data directory must be regular files, not symlinks. If Docker cannot be queried, the update stops without copying or touching the database.
5. It checks out the release tag, sets `VE_IMAGE_TAG` in `.env`, and runs `start.sh`.
6. It waits for `/health` using the configured host (preserving `localhost` for dual-stack name resolution), then confirms Docker reports the orchestrator as running and that its image has the new version.

If anything fails after the orchestrator stops, the script removes the new orchestrator container, restores the database, `.env`, checkout, and images, then restarts the previous version with the images it ran (published release images or saved local images, without rebuilding from the checkout). Rollback is reported only after `/health`, Docker's `running` state, and the previous image version are all confirmed. Before stopping, the updater verifies that every selected previous agent image is available for rollback. It also checks the target tag for untracked or ignored paths that checkout would overwrite, including descendants of a directory being replaced by a file, before pulling images or stopping the orchestrator. If Git cannot complete this conflict check or Docker does not confirm the container is gone, the update aborts safely. Updates require `ADMIN_API_ENABLED=true` so `/health` can verify both versions. Downgrades and checkouts with tracked local changes are refused.

The update request remains in `data/update.request`. Status and the installed marker are stored in the host-only updater state directory's `shared/` subdirectory (default: `~/.local/state/virtual-engineer/updater/shared/`) and mounted read-only in the orchestrator. Logs and the non-truncating update lock stay in the host-only updater state directory (logs under `logs/`); set `UPDATER_STATE_DIR` to change it, or let it follow `XDG_STATE_HOME`. Re-run `./scripts/update.sh --install-service` once after upgrading to refresh the service's state path and publish the installed marker. For updates requested from System settings, the `system.update_requested` audit entry includes the log basename only, not its contents. The last three backups are kept.

`VE_RELEASES_API`, `VE_UPDATE_REMOTE`, `VE_UPDATE_HEALTH_TIMEOUT`, and
`VE_UPDATE_KEEP_BACKUPS` can be set in `.env`; matching shell environment
values take precedence. `VE_RELEASES_API` is also used by the Admin Updates
panel so both update paths check the same release source.

After an update the checkout is on the release tag. To return to building from a branch, remove `VE_IMAGE_TAG` from `.env`, check out the branch, and run `./scripts/start.sh`.

## From System settings

Configuration → System settings → **Updates** shows the running version and the latest release. To enable the **Update** button, install the host updater once:

```
./scripts/update.sh --install-service    # needs sudo; --uninstall-service removes it
```

This installs a systemd path unit that runs `update.sh` as your user when an admin requests an update. The service preserves the effective OpenShell state directory from `OPENSHELL_STATE_DIR` or `XDG_STATE_HOME` and the updater state directory from `UPDATER_STATE_DIR` or `XDG_STATE_HOME`; the orchestrator itself never gets access to Docker. The panel follows the update through the restart and offers to reload the page once the updater reports success.
The updater acquires its lock before consuming a queued request and records the update as preparing first. A queued request waits for an existing updater to release the lock, so lock contention cannot discard a request or leave the panel appearing idle. Rollback success is reported only after `/health` is healthy and the restarted image reports the previous version.

The service has no login session. If the running orchestrator was started with an SSH agent, the updater reuses that socket while it still exists; otherwise prefer integration-managed SSH keys. `start.sh` steps that need `sudo` (for example the experimental Kubernetes driver) cannot run unattended.
