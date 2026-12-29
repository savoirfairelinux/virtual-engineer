#!/usr/bin/env bash
# update.sh — Update a scripts/start.sh deployment to a published release.
#
# Usage:
#   ./scripts/update.sh                      # update to the latest release
#   ./scripts/update.sh 0.4.0                # update to a specific release
#   ./scripts/update.sh --check              # print the running and latest versions
#   ./scripts/update.sh --install-service    # let System settings request updates (systemd, sudo)
#   ./scripts/update.sh --uninstall-service
#   ./scripts/update.sh --from-request       # run by the systemd service
#
# The release must have published images (.github/workflows/publish-images.yml).
# While the current version keeps running, the release tag is fetched and its
# images pulled. The orchestrator is then stopped with docker stop, which waits
# up to the container's own stop timeout. Next the database is backed up, the
# release tag checked out, and start.sh run with VE_IMAGE_TAG; the
# update succeeds once /health answers with the new version. On failure the
# database, .env, Git checkout and images are restored and the previous version
# restarted.
#
# Optional environment variables (shell values override matching entries in .env):
#   DATA_DIR                   (default: ./data)
#   UPDATER_STATE_DIR          (default: $XDG_STATE_HOME/virtual-engineer/updater
#                               or ~/.local/state/virtual-engineer/updater)
#   VE_UPDATE_REMOTE           Git remote holding release tags (default: origin)
#   VE_UPDATE_HEALTH_TIMEOUT   seconds to wait for /health (default: 300)
#   VE_UPDATE_KEEP_BACKUPS     update backups to keep (default: 3)
#   VE_RELEASES_API            latest-release endpoint (default: GitHub API)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
source "$SCRIPT_DIR/start-lib.sh"
source "$SCRIPT_DIR/update-lib.sh"

info()  { echo "[INFO]  $*"; }
warn()  { echo "[WARN]  $*" >&2; }

ENV_FILE="$ROOT_DIR/.env"
RELEASES_API=$(dotenv_value "$ENV_FILE" VE_RELEASES_API)
RELEASES_API="${RELEASES_API:-https://api.github.com/repos/savoirfairelinux/virtual-engineer/releases/latest}"
REMOTE=$(dotenv_value "$ENV_FILE" VE_UPDATE_REMOTE)
REMOTE="${REMOTE:-origin}"
HEALTH_TIMEOUT=$(dotenv_value "$ENV_FILE" VE_UPDATE_HEALTH_TIMEOUT)
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-300}"
KEEP_BACKUPS=$(dotenv_value "$ENV_FILE" VE_UPDATE_KEEP_BACKUPS)
KEEP_BACKUPS="${KEEP_BACKUPS:-3}"
SERVICE_NAME="virtual-engineer-updater"

CURRENT_VERSION=""
TARGET_VERSION=""
STATUS_PATH=""
UPDATE_LOG_PATH=""

fail() {
  echo "[ERROR] $*" >&2
  if [[ -n "$STATUS_PATH" ]]; then
    write_update_status "$STATUS_PATH" failed "$CURRENT_VERSION" "$TARGET_VERSION" "$*" || true
  fi
  exit 1
}

set_status() {
  write_update_status "$STATUS_PATH" "$1" "$CURRENT_VERSION" "$TARGET_VERSION" "$2" \
    || warn "Could not write ${STATUS_PATH}."
  info "$2"
}

resolve_data_dir() {
  local data_dir
  data_dir=$(dotenv_value "$ENV_FILE" DATA_DIR)
  data_dir="${data_dir:-$ROOT_DIR/data}"
  [[ "$data_dir" == /* ]] || data_dir="$ROOT_DIR/$data_dir"
  mkdir -p "$data_dir"
  (cd "$data_dir" && pwd)
}

running_version() {
  local version
  version=$(docker inspect ve-orchestrator \
    --format '{{index .Config.Labels "org.opencontainers.image.version"}}' 2>/dev/null || true)
  if [[ -z "$version" || "$version" == "unknown" ]]; then
    version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$ROOT_DIR/package.json" | head -n1)
  fi
  printf '%s\n' "$version"
}

latest_release() {
  local tag
  tag=$(curl -fsSL --max-time 20 -H 'Accept: application/vnd.github+json' "$RELEASES_API" | parse_release_tag) \
    || return 1
  normalize_release_version "$tag"
}

# Prints the ve-orchestrator container state (running, exited, ...) or
# "absent"; fails when Docker cannot be queried, so callers never mistake an
# unreachable daemon for a stopped container.
orchestrator_state() {
  local state
  state=$(docker ps --all --filter 'name=^/ve-orchestrator$' --format '{{.State}}') || return 1
  printf '%s\n' "${state:-absent}"
}

# Succeeds when STATE guarantees the orchestrator is not using the database.
orchestrator_stopped() {
  [[ "$1" =~ ^(absent|created|exited|dead)$ ]]
}

wait_for_health() {
  local url="$1" deadline=$((SECONDS + HEALTH_TIMEOUT))
  while (( SECONDS < deadline )); do
    if curl -fsS --max-time 5 -o /dev/null "$url" 2>/dev/null; then
      return 0
    fi
    sleep 3
  done
  return 1
}

# ─── systemd service ─────────────────────────────────────────────────────────

install_service() {
  local data_dir="$1" state_dir="$2" units openshell_state_dir unit_dir="/etc/systemd/system" temporary_dir
  command -v systemctl >/dev/null 2>&1 || fail "systemd is required to let the admin UI request updates."
  openshell_state_dir=$(updater_openshell_state_dir "$ENV_FILE" "$HOME") \
    || fail "Cannot resolve the managed OpenShell state directory."
  units=$(updater_units "$ROOT_DIR" "$data_dir" "$(id -un)" "$(id -gn)" "$HOME" "$PATH" "$openshell_state_dir" "$state_dir") \
    || fail "Cannot generate the updater service."
  temporary_dir=$(mktemp -d)
  awk -v dir="$temporary_dir" '
    /^# --- / { file = dir "/" $3; next }
    { print > file }
  ' <<< "$units"
  info "Installing ${SERVICE_NAME}.path and ${SERVICE_NAME}.service (requires sudo)..."
  sudo install -m 644 "$temporary_dir/${SERVICE_NAME}.path" "$temporary_dir/${SERVICE_NAME}.service" "$unit_dir/"
  rm -rf "$temporary_dir"
  sudo systemctl daemon-reload
  sudo systemctl enable --now "${SERVICE_NAME}.path"
  write_updater_installed "$state_dir/shared/$UPDATER_INSTALLED_FILE" \
    || fail "Could not write the updater-installed marker."
  info "Done. Configuration → System → Updates can now start updates."
}

uninstall_service() {
  local data_dir="$1" state_dir="$2"
  if command -v systemctl >/dev/null 2>&1; then
    sudo systemctl disable --now "${SERVICE_NAME}.path" 2>/dev/null || true
    sudo rm -f "/etc/systemd/system/${SERVICE_NAME}.path" "/etc/systemd/system/${SERVICE_NAME}.service"
    sudo systemctl daemon-reload
  fi
  rm -f "$state_dir/shared/$UPDATER_INSTALLED_FILE" "$data_dir/$UPDATER_INSTALLED_FILE" \
    "$data_dir/$UPDATE_REQUEST_FILE"
  info "Updater service removed."
}

prepare_updater_state_dir() {
  local data_dir="$1" requested_dir="$2" canonical_data_dir canonical_state_dir path
  [[ "$requested_dir" == /* ]] || requested_dir="$ROOT_DIR/$requested_dir"
  canonical_data_dir=$(realpath -e -- "$data_dir") || return 1
  canonical_state_dir=$(realpath -m -- "$requested_dir") || return 1
  if [[ "$canonical_state_dir" == "/" || "$canonical_state_dir" == "$canonical_data_dir" \
      || "$canonical_state_dir/" == "$canonical_data_dir/"* ]]; then
    warn "Updater state must be stored outside the container-writable data directory: ${canonical_state_dir}"
    return 1
  fi
  for path in "$canonical_state_dir" "$canonical_state_dir/shared" "$canonical_state_dir/logs"; do
    if [[ -L "$path" || ( -e "$path" && ! -d "$path" ) ]]; then
      warn "Updater state path must not be a symlink or non-directory: ${path}"
      return 1
    fi
  done
  mkdir -p "$canonical_state_dir/shared" "$canonical_state_dir/logs" || return 1
  chmod 700 "$canonical_state_dir" "$canonical_state_dir/logs" || return 1
  chmod 755 "$canonical_state_dir/shared" || return 1
  printf '%s\n' "$canonical_state_dir"
}

# ─── Snapshot and rollback ───────────────────────────────────────────────────

BACKUP_DIR=""
PREVIOUS_REF=""
PREVIOUS_IMAGE_TAG=""
ROLLBACK_IMAGES=()
BACKUP_ROOT=""

# The release whose published images the current version runs, or nothing for
# local builds. VE_IMAGE_TAG may have come from the shell rather than .env;
# start.sh then left an image: marker instead of a build hash.
previous_image_tag() {
  local marker_dir="$1" tag
  tag=$(dotenv_value "$ENV_FILE" VE_IMAGE_TAG)
  if [[ -z "$tag" && "$(cat "$marker_dir/.orchestrator-image-hash" 2>/dev/null || true)" == image:* ]]; then
    tag="$CURRENT_VERSION"
  fi
  [[ -z "$tag" ]] || normalize_release_version "$tag"
}

resolve_update_backup_root() {
  local state_dir
  state_dir=$(resolve_openshell_state_dir "" "$(dotenv_value "$ENV_FILE" XDG_STATE_HOME)" "${HOME:-}") || return 1
  printf '%s/update-backups\n' "$state_dir"
}

local_images() {
  local data_dir="$1" agent_base engine engines
  printf '%s\n' virtual-engineer:latest
  agent_base=$(dotenv_value "$ENV_FILE" AGENT_CONTAINER_IMAGE)
  agent_base="${agent_base:-virtual-engineer-workspace:latest}"
  [[ "$agent_base" == *@* ]] && return 0
  engines=$(resolve_agent_engines "$data_dir" "$(dotenv_value "$ENV_FILE" AGENT_ENGINES)") || return 1
  while IFS= read -r engine; do
    [[ -n "$engine" ]] || continue
    agent_engine_image "$agent_base" "$engine"
  done <<< "$engines"
}

validate_snapshot_input() {
  local source="$1"
  if [[ -L "$source" ]]; then
    warn "Refusing to snapshot symlinked data file: ${source}"
    return 1
  fi
  if [[ -e "$source" && ! -f "$source" ]]; then
    warn "Refusing to snapshot non-regular data file: ${source}"
    return 1
  fi
  return 0
}

copy_snapshot_input() {
  local source="$1" destination="$2"
  validate_snapshot_input "$source" || return 1
  [[ ! -L "$source" && -f "$source" ]] || return 1
  dd if="$source" of="$destination" iflag=nofollow,nonblock conv=excl status=none || return 1
  chmod 600 "$destination"
}

snapshot() {
  local data_dir="$1" state="$2" image marker suffix running_image="" images canonical_data_dir
  BACKUP_ROOT=$(resolve_update_backup_root) || return 1
  canonical_data_dir=$(realpath -e "$data_dir") || return 1
  BACKUP_ROOT=$(realpath -m "$BACKUP_ROOT") || return 1
  if [[ "$canonical_data_dir" == "/" || "$BACKUP_ROOT/" == "$canonical_data_dir/"* ]]; then
    warn "Update backups must be stored outside the container-writable data directory: ${BACKUP_ROOT}"
    return 1
  fi
  for marker in "$data_dir"/.orchestrator-image-hash "$data_dir"/.orchestrator-run-config-hash \
      "$data_dir"/.agent-image-hash* "$data_dir"/agent-engines.installed "$data_dir"/agent-engines.forced; do
    if [[ -e "$marker" || -L "$marker" ]]; then validate_snapshot_input "$marker" || return 1; fi
  done
  for suffix in "" -wal -shm; do
    validate_snapshot_input "$data_dir/virtual-engineer.db${suffix}" || return 1
  done
  mkdir -p "$BACKUP_ROOT" || return 1
  chmod 700 "$BACKUP_ROOT" || return 1
  BACKUP_DIR="$BACKUP_ROOT/update-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$BACKUP_DIR/markers" || return 1
  chmod 700 "$BACKUP_DIR" || return 1
  PREVIOUS_REF=$(git -C "$ROOT_DIR" symbolic-ref -q --short HEAD || git -C "$ROOT_DIR" rev-parse HEAD) || return 1
  printf '%s\n' "$PREVIOUS_REF" > "$BACKUP_DIR/git-ref" || return 1
  for marker in "$data_dir"/.orchestrator-image-hash "$data_dir"/.orchestrator-run-config-hash \
      "$data_dir"/.agent-image-hash* "$data_dir"/agent-engines.installed "$data_dir"/agent-engines.forced; do
    if [[ -e "$marker" || -L "$marker" ]]; then
      copy_snapshot_input "$marker" "$BACKUP_DIR/markers/$(basename "$marker")" || return 1
    fi
  done
  PREVIOUS_IMAGE_TAG=$(previous_image_tag "$BACKUP_DIR/markers") || return 1
  printf '%s\n' "$PREVIOUS_IMAGE_TAG" > "$BACKUP_DIR/image-tag" || return 1
  cp -p "$ENV_FILE" "$BACKUP_DIR/env" || return 1
  if [[ "$state" != "absent" ]]; then
    running_image=$(docker inspect ve-orchestrator --format '{{.Image}}') || return 1
    [[ -n "$running_image" ]] || return 1
  fi
  images=$(local_images "$data_dir") || return 1
  while IFS= read -r image; do
    if [[ "$image" == "virtual-engineer:latest" && -n "$running_image" ]]; then
      docker tag "$running_image" "$(rollback_image_tag "$image")" || return 1
      ROLLBACK_IMAGES+=("$image")
    elif docker image inspect "$image" >/dev/null 2>&1; then
      docker tag "$image" "$(rollback_image_tag "$image")" || return 1
      ROLLBACK_IMAGES+=("$image")
    else
      warn "Required rollback image is unavailable: ${image}"
      return 1
    fi
  done <<< "$images"
}

# The backup only appears as $BACKUP_DIR/database once every file is copied,
# so a partial copy can never be restored over the live database.
backup_database() {
  local data_dir="$1" suffix source partial="$BACKUP_DIR/database.partial"
  rm -rf "$partial" && mkdir -p "$partial" || return 1
  for suffix in "" -wal -shm; do
    source="$data_dir/virtual-engineer.db${suffix}"
    if [[ -e "$source" || -L "$source" ]]; then
      copy_snapshot_input "$source" "$partial/virtual-engineer.db${suffix}" || return 1
    fi
  done
  mv "$partial" "$BACKUP_DIR/database"
}

restore_snapshot() {
  local data_dir="$1" suffix image marker
  # Without a complete backup the new version never ran, so the live database
  # is still the previous version's and stays in place.
  if [[ -d "$BACKUP_DIR/database" ]]; then
    for suffix in "" -wal -shm; do
      rm -f "$data_dir/virtual-engineer.db${suffix}" || return 1
      if [[ -f "$BACKUP_DIR/database/virtual-engineer.db${suffix}" ]]; then
        cp -p "$BACKUP_DIR/database/virtual-engineer.db${suffix}" "$data_dir/" || return 1
      fi
    done
  fi
  cp -p "$BACKUP_DIR/env" "$ENV_FILE" || return 1
  rm -f "$data_dir"/.orchestrator-image-hash "$data_dir"/.orchestrator-run-config-hash \
    "$data_dir"/.agent-image-hash* "$data_dir"/agent-engines.installed "$data_dir"/agent-engines.forced || return 1
  for marker in "$BACKUP_DIR"/markers/.[!.]* "$BACKUP_DIR"/markers/*; do
    if [[ -f "$marker" ]]; then cp -p "$marker" "$data_dir/" || return 1; fi
  done
  for image in "${ROLLBACK_IMAGES[@]}"; do
    docker tag "$(rollback_image_tag "$image")" "$image" \
      || { warn "Could not restore ${image}."; return 1; }
  done
  git -C "$ROOT_DIR" checkout --quiet "$PREVIOUS_REF" || return 1
}

start_previous_version() {
  cd "$ROOT_DIR" || return 1
  if [[ -n "$PREVIOUS_IMAGE_TAG" ]]; then
    VE_IMAGE_TAG="$PREVIOUS_IMAGE_TAG" ./scripts/start.sh
  else
    env -u VE_IMAGE_TAG VE_ROLLBACK_REUSE_IMAGES=1 ./scripts/start.sh
  fi
}

rollback() {
  local data_dir="$1" reason="$2" url="$3" state running_label
  set_status rolling_back "${reason} Restoring ${CURRENT_VERSION}..."
  docker rm -f ve-orchestrator >/dev/null 2>&1 || true
  # A container that may still be running could keep writing the database
  # while its files are replaced.
  state=$(orchestrator_state) || state="unknown"
  if [[ "$state" != "absent" ]]; then
    fail "${reason} The rollback stopped because Docker did not confirm the orchestrator container was removed (state: ${state}); the database was left untouched and the backup is in ${BACKUP_DIR}."
  fi
  if ! restore_snapshot "$data_dir"; then
    fail "${reason} Restoring the snapshot in ${BACKUP_DIR} also failed; see ${UPDATE_LOG_PATH}."
  fi
  # Restart in the previous image mode so start.sh reuses the restored images
  # instead of rebuilding them from the checkout.
  if (start_previous_version) && wait_for_health "$url"; then
    state=$(orchestrator_state) || state="unknown"
    if [[ "$state" == "running" ]]; then
      running_label=$(docker inspect ve-orchestrator \
        --format '{{index .Config.Labels "org.opencontainers.image.version"}}' 2>/dev/null || true)
      if [[ "$running_label" == "$CURRENT_VERSION" ]]; then
        if [[ -d "$BACKUP_DIR/database" ]]; then
          set_status rolled_back "${reason} Restored ${CURRENT_VERSION}; the database was reset to its pre-update backup."
        else
          set_status rolled_back "${reason} Restarted ${CURRENT_VERSION}; its database was left untouched."
        fi
        exit 1
      fi
      warn "Rollback image reports version '${running_label}', not ${CURRENT_VERSION}."
    else
      warn "Rollback health endpoint answered, but Docker reports the orchestrator state as '${state}'."
    fi
  fi
  fail "${reason} The rollback to ${CURRENT_VERSION} did not come up either (Docker state: ${state:-unknown}); the backup is in ${BACKUP_DIR}."
}

# ─── Update ──────────────────────────────────────────────────────────────────

prefetch_images() {
  local orchestrator_repo agent_repo agent_base engines engine image
  local -a images
  orchestrator_repo=$(dotenv_value "$ENV_FILE" VE_IMAGE_REPO)
  agent_repo=$(dotenv_value "$ENV_FILE" VE_AGENT_IMAGE_REPO)
  agent_base=$(dotenv_value "$ENV_FILE" AGENT_CONTAINER_IMAGE)
  orchestrator_repo="${orchestrator_repo:-$DEFAULT_VE_IMAGE_REPO}"
  agent_repo="${agent_repo:-$DEFAULT_VE_AGENT_IMAGE_REPO}"
  images=("${orchestrator_repo}:${TARGET_VERSION}")
  # start.sh leaves digest-pinned agent images to the operator.
  if [[ "$agent_base" != *@* ]]; then
    engines=$(resolve_agent_engines "$1" "$(dotenv_value "$ENV_FILE" AGENT_ENGINES)") || return 1
    for engine in $engines; do
      images+=("$(published_agent_image "$agent_repo" "$TARGET_VERSION" "$engine")")
    done
  fi
  for image in "${images[@]}"; do
    if ! docker image inspect "$image" >/dev/null 2>&1; then
      info "Pulling ${image}..."
      docker pull "$image" >/dev/null || return 1
    fi
  done
}

append_path_prefixes() {
  local path="$1" full_file="$2" prefixes_file="$3"
  local remaining="$1" component prefix=""
  printf '%s\0' "$path" >> "$full_file" || return 1
  while [[ "$remaining" == */* ]]; do
    component="${remaining%%/*}"
    remaining="${remaining#*/}"
    prefix="${prefix:+$prefix/}$component"
    printf '%s\0' "$prefix" >> "$prefixes_file" || return 1
  done
  printf '%s\0' "$path" >> "$prefixes_file"
}

find_untracked_checkout_conflict() {
  local target_ref="$1" target_path untracked_path source_file path_file temp_dir
  temp_dir=$(mktemp -d "$UPDATER_STATE_DIR/.checkout-conflicts.XXXXXX") || return 2
  : > "$temp_dir/target-full" && : > "$temp_dir/target-prefixes" \
    && : > "$temp_dir/untracked-full" && : > "$temp_dir/untracked-prefixes" \
    || { rm -rf "$temp_dir"; return 2; }
  if ! git -C "$ROOT_DIR" ls-tree -r -z --name-only "$target_ref" > "$temp_dir/target-paths" \
      || ! git -C "$ROOT_DIR" ls-files --others --exclude-standard -z > "$temp_dir/untracked-paths" \
      || ! git -C "$ROOT_DIR" ls-files --others --ignored --exclude-standard -z > "$temp_dir/ignored-paths"; then
    rm -rf "$temp_dir"
    return 2
  fi
  while IFS= read -r -d '' target_path; do
    append_path_prefixes "$target_path" "$temp_dir/target-full" "$temp_dir/target-prefixes" \
      || { rm -rf "$temp_dir"; return 2; }
  done < "$temp_dir/target-paths"
  for source_file in "$temp_dir/untracked-paths" "$temp_dir/ignored-paths"; do
    while IFS= read -r -d '' untracked_path; do
      append_path_prefixes "$untracked_path" "$temp_dir/untracked-full" "$temp_dir/untracked-prefixes" \
        || { rm -rf "$temp_dir"; return 2; }
    done < "$source_file"
  done
  for path_file in target-full target-prefixes untracked-full untracked-prefixes; do
    LC_ALL=C sort -zu "$temp_dir/$path_file" -o "$temp_dir/$path_file.sorted" \
      || { rm -rf "$temp_dir"; return 2; }
  done
  if ! LC_ALL=C comm -z -12 "$temp_dir/target-full.sorted" "$temp_dir/untracked-prefixes.sorted" \
      > "$temp_dir/conflicts" \
      || ! LC_ALL=C comm -z -12 "$temp_dir/untracked-full.sorted" "$temp_dir/target-prefixes.sorted" \
      >> "$temp_dir/conflicts"; then
    rm -rf "$temp_dir"
    return 2
  fi
  if [[ -s "$temp_dir/conflicts" ]]; then
    IFS= read -r -d '' target_path < "$temp_dir/conflicts" || true
    printf '%s\n' "$target_path"
    rm -rf "$temp_dir"
    return 0
  fi
  rm -rf "$temp_dir"
  return 1
}

# A systemd service has no login SSH agent; reuse the one the running
# orchestrator was started with while its socket still exists.
adopt_orchestrator_ssh_agent() {
  local socket
  [[ -z "${SSH_AUTH_SOCK:-}" ]] || return 0
  socket=$(docker inspect ve-orchestrator --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null \
    | sed -n 's/^SSH_AUTH_SOCK=//p' | head -n1) || socket=""
  if [[ -n "$socket" && -S "$socket" ]]; then
    export SSH_AUTH_SOCK="$socket"
  fi
  return 0
}

run_update() {
  local data_dir="$1" host port url state was_running=0 stopped=1 running_label admin_api_enabled
  local untracked_conflict="" conflict_status=0

  [[ -f "$ENV_FILE" ]] || fail "Missing ${ENV_FILE}; run ./scripts/start.sh once first."
  git -C "$ROOT_DIR" diff --quiet HEAD -- \
    || fail "The checkout has local changes to tracked files; commit or stash them first."
  admin_api_enabled=$(dotenv_value "$ENV_FILE" ADMIN_API_ENABLED)
  if [[ "${admin_api_enabled,,}" == "false" ]]; then
    fail "ADMIN_API_ENABLED=false disables the /health endpoint required to verify updates."
  fi
  adopt_orchestrator_ssh_agent

  set_status preparing "Fetching release v${TARGET_VERSION}..."
  git -C "$ROOT_DIR" fetch --quiet "$REMOTE" "refs/tags/v${TARGET_VERSION}:refs/tags/v${TARGET_VERSION}" \
    || fail "Release tag v${TARGET_VERSION} was not found on ${REMOTE}."
  untracked_conflict=$(find_untracked_checkout_conflict "v${TARGET_VERSION}") || conflict_status=$?
  if (( conflict_status == 0 )); then
    fail "The target release would overwrite untracked path '${untracked_conflict}'; move it before updating."
  elif (( conflict_status != 1 )); then
    fail "Could not inspect the target release tree; nothing was changed."
  fi
  set_status preparing "Pulling the v${TARGET_VERSION} images; the current version keeps running..."
  prefetch_images "$data_dir" \
    || fail "The v${TARGET_VERSION} images are not available (not published yet, or no registry access). Nothing was changed."

  host=$(dotenv_value "$ENV_FILE" ADMIN_API_HOST)
  port=$(dotenv_value "$ENV_FILE" ADMIN_API_PORT)
  url=$(health_url "$host" "$port")
  state=$(orchestrator_state) || fail "Could not query Docker for the orchestrator container. Nothing was changed."
  orchestrator_stopped "$state" || was_running=1

  snapshot "$data_dir" "$state" || fail "Could not snapshot the current installation. Nothing was changed."
  info "Snapshot saved in ${BACKUP_DIR}."

  if (( was_running )); then
    set_status stopping "Stopping the orchestrator..."
    # Without --time, Docker waits up to the container's own --stop-timeout.
    docker stop ve-orchestrator >/dev/null || stopped=0
    # The database is copied only once Docker positively reports the container
    # stopped; a failed query must not pass for "not running".
    state=$(orchestrator_state) \
      || fail "Docker did not confirm the orchestrator stopped, so the database was not backed up. Check 'docker ps' and run ./scripts/start.sh if ${CURRENT_VERSION} is not running."
    if ! orchestrator_stopped "$state"; then
      fail "Could not stop the orchestrator; ${CURRENT_VERSION} keeps running. Nothing was changed."
    fi
    (( stopped )) || rollback "$data_dir" "Could not stop the orchestrator." "$url"
  fi
  backup_database "$data_dir" || rollback "$data_dir" "Could not back up the database." "$url"

  set_status starting "Starting v${TARGET_VERSION}..."
  git -C "$ROOT_DIR" checkout --quiet --detach "v${TARGET_VERSION}" \
    || rollback "$data_dir" "Could not check out v${TARGET_VERSION}." "$url"
  set_env_value "$ENV_FILE" VE_IMAGE_TAG "$TARGET_VERSION" \
    || rollback "$data_dir" "Could not record VE_IMAGE_TAG in .env." "$url"
  (cd "$ROOT_DIR" && VE_IMAGE_TAG="$TARGET_VERSION" ./scripts/start.sh) \
    || rollback "$data_dir" "start.sh failed for v${TARGET_VERSION}." "$url"

  set_status verifying "Waiting for v${TARGET_VERSION} to report healthy..."
  wait_for_health "$url" \
    || rollback "$data_dir" "v${TARGET_VERSION} did not become healthy within ${HEALTH_TIMEOUT}s." "$url"
  state=$(orchestrator_state) \
    || rollback "$data_dir" "Docker could not confirm the new orchestrator is running after its health check." "$url"
  [[ "$state" == "running" ]] \
    || rollback "$data_dir" "The health endpoint responded, but Docker reports the new orchestrator is not running (state: ${state})." "$url"
  running_label=$(docker inspect ve-orchestrator \
    --format '{{index .Config.Labels "org.opencontainers.image.version"}}' 2>/dev/null || true)
  [[ "$running_label" == "$TARGET_VERSION" ]] \
    || rollback "$data_dir" "The running image reports version '${running_label}', not ${TARGET_VERSION}." "$url"

  prune_update_backups "$BACKUP_ROOT" "$KEEP_BACKUPS" || warn "Could not prune old update backups."
  set_status succeeded "Updated from ${CURRENT_VERSION} to ${TARGET_VERSION}."
}

main() {
  local mode="update" requested="" requested_log_file="" data_dir backup_root requested_state_dir
  case "${1:-}" in
    --help|-h) sed -n '2,26p' "$0"; return 0 ;;
    --check|--install-service|--uninstall-service|--from-request) mode="${1#--}"; shift ;;
    -*) echo "Unknown option: $1. Run ./scripts/update.sh --help" >&2; return 1 ;;
    "") ;;
    *) requested="$1"; shift ;;
  esac
  [[ $# -eq 0 ]] || { echo "Unexpected arguments: $*" >&2; return 1; }
  [[ "$HEALTH_TIMEOUT" =~ ^[1-9][0-9]*$ ]] || { echo "VE_UPDATE_HEALTH_TIMEOUT must be a positive integer." >&2; return 1; }
  [[ "$KEEP_BACKUPS" =~ ^[1-9][0-9]*$ ]] || { echo "VE_UPDATE_KEEP_BACKUPS must be a positive integer." >&2; return 1; }

  data_dir=$(resolve_data_dir)
  if [[ "$mode" == "check" ]]; then
    echo "Running version: $(running_version)"
    echo "Latest release:  $(latest_release || echo unavailable)"
    return 0
  fi
  requested_state_dir=$(updater_state_path "$ENV_FILE" "${HOME:-}") \
    || { echo "[ERROR] Cannot resolve the updater state directory." >&2; return 1; }
  UPDATER_STATE_DIR=$(prepare_updater_state_dir "$data_dir" "$requested_state_dir") \
    || { echo "[ERROR] Could not prepare host-only updater state." >&2; return 1; }
  UPDATER_SHARED_DIR="$UPDATER_STATE_DIR/shared"
  UPDATE_LOG_DIR="$UPDATER_STATE_DIR/logs"
  case "$mode" in
    install-service) install_service "$data_dir" "$UPDATER_STATE_DIR"; return 0 ;;
    uninstall-service) uninstall_service "$data_dir" "$UPDATER_STATE_DIR"; return 0 ;;
  esac

  local lock_path="$UPDATER_STATE_DIR/.update.lock"
  if [[ -L "$lock_path" || ( -e "$lock_path" && ! -f "$lock_path" ) ]]; then
    echo "[ERROR] Updater lock file must not be a symlink or non-regular file: ${lock_path}" >&2
    return 1
  fi
  umask 077
  exec 9>>"$lock_path"
  chmod 600 "$lock_path" || { echo "[ERROR] Could not secure the updater lock file." >&2; return 1; }
  if [[ "$mode" == "from-request" ]]; then
    flock 9 || { echo "[ERROR] Could not acquire the update lock for the queued request." >&2; return 1; }
  else
    flock -n 9 || { echo "[ERROR] Another update is already running." >&2; return 1; }
  fi

  if [[ "$mode" == "from-request" ]]; then
    requested_log_file=$(read_update_log_file "$data_dir/$UPDATE_REQUEST_FILE" 2>/dev/null || true)
  fi

  STATUS_PATH="$UPDATER_SHARED_DIR/$UPDATE_STATUS_FILE"
  UPDATE_LOG_PATH=$(create_update_log "$UPDATE_LOG_DIR" "$requested_log_file") \
    || fail "Could not create an update log in ${UPDATE_LOG_DIR}."
  exec > >(tee "$UPDATE_LOG_PATH" 9>&-) 2>&1
  info "Writing updater output to ${UPDATE_LOG_PATH}"

  CURRENT_VERSION=$(running_version)
  if [[ "$mode" == "from-request" ]]; then
    requested=$(read_update_request "$data_dir/$UPDATE_REQUEST_FILE" 2>/dev/null || true)
    if [[ -z "$requested" ]]; then
      [[ ! -f "$data_dir/$UPDATE_REQUEST_FILE" ]] || rm -f "$data_dir/$UPDATE_REQUEST_FILE"
      fail "The update request from the admin UI was missing or invalid."
    fi
  fi
  if [[ -n "$requested" ]]; then
    TARGET_VERSION=$(normalize_release_version "$requested") || fail "Invalid release version: ${requested}"
  else
    TARGET_VERSION=$(latest_release) || fail "Could not determine the latest release from ${RELEASES_API}."
  fi

  if [[ "$mode" == "from-request" ]]; then
    write_update_status "$STATUS_PATH" preparing "$CURRENT_VERSION" "$TARGET_VERSION" \
      "Processing the update requested from the admin UI." \
      || fail "Could not record the update status; the request was left queued."
    info "Processing the update requested from the admin UI."
    rm -f "$data_dir/$UPDATE_REQUEST_FILE"
  fi

  if [[ "$TARGET_VERSION" == "$CURRENT_VERSION" ]]; then
    set_status succeeded "Already running ${CURRENT_VERSION}."
    return 0
  fi
  if [[ "$CURRENT_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && version_lt "$TARGET_VERSION" "$CURRENT_VERSION"; then
    backup_root=$(resolve_update_backup_root) || fail "Could not resolve the host update-backup directory."
    fail "Refusing to downgrade from ${CURRENT_VERSION} to ${TARGET_VERSION}: the database may already use newer migrations. Restore a backup from ${backup_root} instead."
  fi
  (exec 9>&-; run_update "$data_dir")
}

main "$@"; exit $?
