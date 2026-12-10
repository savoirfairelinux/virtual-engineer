#!/usr/bin/env bash

load_dotenv() {
  local env_file="$1"
  [[ -f "$env_file" ]] || return 0

  local line key value
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*$ || "$line" =~ ^[[:space:]]*# ]] && continue
    if [[ ! "$line" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=(.*)$ ]]; then
      continue
    fi

    key="${BASH_REMATCH[2]}"
    [[ -n "${!key+x}" ]] && continue
    value="${BASH_REMATCH[3]}"
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    if [[ ${#value} -ge 2 ]]; then
      if [[ "${value:0:1}" == "'" && "${value: -1}" == "'" ]] \
        || [[ "${value:0:1}" == '"' && "${value: -1}" == '"' ]]; then
        value="${value:1:${#value}-2}"
      fi
    fi
    printf -v "$key" '%s' "$value"
    export "$key"
  done < "$env_file"
}

oidc_mode() {
  local issuer="$1"
  local client_secret="$2"
  if [[ -z "$issuer" && -z "$client_secret" ]]; then
    printf 'local\n'
    return 0
  fi
  if [[ -n "$issuer" && -n "$client_secret" ]]; then
    printf 'external\n'
    return 0
  fi
  printf 'OPENSHELL_OIDC_ISSUER and OPENSHELL_OIDC_CLIENT_SECRET must be set together.\n' >&2
  return 1
}

normalize_review_diff_tmpfs_size() {
  local value="${1:-2g}"
  if [[ ! "$value" =~ ^[1-9][0-9]*[mg]$ ]]; then
    printf 'REVIEW_DIFF_TMPFS_SIZE must be a positive integer followed by m or g (for example 512m or 2g).\n' >&2
    return 1
  fi
  printf '%s\n' "$value"
}

# Keep in sync with shutdownDrainTimeoutMs in src/config.ts.
DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS=900000

# Seconds `docker stop` waits for the orchestrator: its agent drain window
# (SHUTDOWN_DRAIN_TIMEOUT_MS) plus a grace period for the rest of shutdown.
orchestrator_stop_timeout() {
  local drain_ms="${1:-$DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS}"
  if [[ ! "$drain_ms" =~ ^[0-9]+$ ]]; then
    printf 'SHUTDOWN_DRAIN_TIMEOUT_MS must be a non-negative integer, got: %s\n' "$drain_ms" >&2
    return 1
  fi
  printf '%s\n' $(( (10#$drain_ms + 999) / 1000 + 30 ))
}

normalize_openshell_compute_driver() {
  local value="${1:-}"
  case "$value" in
    ""|docker)
      printf 'docker\n'
      ;;
    kubernetes)
      printf 'kubernetes\n'
      ;;
    *)
      printf 'OPENSHELL_COMPUTE_DRIVER must be docker or kubernetes, got: %s\n' "$value" >&2
      return 1
      ;;
  esac
}

resolve_openshell_state_dir() {
  local configured_dir="$1"
  local xdg_state_home="$2"
  local home_dir="$3"
  if [[ -n "$configured_dir" ]]; then
    printf '%s\n' "$configured_dir"
  elif [[ -n "$xdg_state_home" ]]; then
    printf '%s/virtual-engineer\n' "$xdg_state_home"
  elif [[ -n "$home_dir" ]]; then
    printf '%s/.local/state/virtual-engineer\n' "$home_dir"
  else
    printf 'Set OPENSHELL_STATE_DIR, XDG_STATE_HOME, or HOME: managed OpenShell state must outlive the checkout.\n' >&2
    return 1
  fi
}

resolve_updater_state_dir() {
  local configured_dir="$1"
  local xdg_state_home="$2"
  local home_dir="$3"
  if [[ -n "$configured_dir" ]]; then
    printf '%s\n' "$configured_dir"
  elif [[ -n "$xdg_state_home" ]]; then
    printf '%s/virtual-engineer/updater\n' "$xdg_state_home"
  elif [[ -n "$home_dir" ]]; then
    printf '%s/.local/state/virtual-engineer/updater\n' "$home_dir"
  else
    printf 'Set UPDATER_STATE_DIR, XDG_STATE_HOME, or HOME: updater state must be stored outside DATA_DIR.\n' >&2
    return 1
  fi
}

migrate_local_oidc_state() {
  local legacy_dir="$1"
  local state_dir="$2"
  local secret_name target

  [[ "$legacy_dir" != "$state_dir" ]] || return 0
  [[ -d "$legacy_dir" && ! -L "$legacy_dir" ]] || return 0
  # Fail closed rather than let a symlink or non-directory redirect secrets.
  if [[ -e "$state_dir" || -L "$state_dir" ]]; then
    [[ -d "$state_dir" && ! -L "$state_dir" ]] || return 1
  fi
  mkdir -p "$state_dir"
  [[ -d "$state_dir" && ! -L "$state_dir" ]] || return 1
  chmod 700 "$state_dir"
  for secret_name in client-secret admin-password; do
    target="$state_dir/$secret_name"
    if [[ -e "$target" || -L "$target" ]]; then
      [[ -f "$target" && ! -L "$target" ]] || return 1
      continue
    fi
    [[ -f "$legacy_dir/$secret_name" && ! -L "$legacy_dir/$secret_name" ]] || continue
    install -m 600 "$legacy_dir/$secret_name" "$target"
  done
}

toml_escape_string() {
  local value="$1"
  if [[ "$value" =~ [[:cntrl:]] ]]; then
    printf 'OpenShell gateway configuration values must not contain control characters.\n' >&2
    return 1
  fi
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  printf '%s' "$value"
}

write_docker_gateway_config() {
  local config_path="$1"
  local oidc_issuer="$2"
  local sandbox_image="$3"
  local supervisor_image="$4"
  local gateway_port="$5"
  local jwt_dir="$6"
  local health_port
  local escaped_issuer escaped_sandbox_image escaped_supervisor_image escaped_jwt_dir

  [[ -n "$config_path" ]] || return 1
  [[ -n "$oidc_issuer" ]] || return 1
  [[ -n "$sandbox_image" ]] || return 1
  [[ -n "$supervisor_image" ]] || return 1
  [[ -n "$jwt_dir" ]] || return 1
  if [[ ! "$gateway_port" =~ ^[0-9]+$ ]] \
    || (( gateway_port < 1 || gateway_port >= 65535 )); then
    printf 'OpenShell gateway port must be an integer between 1 and 65534.\n' >&2
    return 1
  fi
  health_port=$((gateway_port + 1))

  escaped_issuer=$(toml_escape_string "$oidc_issuer") || return 1
  escaped_sandbox_image=$(toml_escape_string "$sandbox_image") || return 1
  escaped_supervisor_image=$(toml_escape_string "$supervisor_image") || return 1
  escaped_jwt_dir=$(toml_escape_string "$jwt_dir") || return 1

  mkdir -p "$(dirname "$config_path")"
  cat > "$config_path" <<EOF
[openshell]
version = 1

[openshell.gateway]
bind_address = "0.0.0.0:${gateway_port}"
health_bind_address = "0.0.0.0:${health_port}"
log_level = "info"
compute_drivers = ["docker"]
disable_tls = true

[openshell.gateway.auth]
allow_unauthenticated_users = false

[openshell.gateway.oidc]
issuer = "${escaped_issuer}"
audience = "openshell-cli"
jwks_ttl_secs = 3600
roles_claim = "realm_access.roles"
admin_role = "openshell-admin"
user_role = "openshell-user"
scopes_claim = ""

[openshell.gateway.gateway_jwt]
signing_key_path = "${escaped_jwt_dir}/signing.pem"
public_key_path = "${escaped_jwt_dir}/public.pem"
kid_path = "${escaped_jwt_dir}/kid"
gateway_id = "virtual-engineer"
ttl_secs = 7200

[openshell.drivers.docker]
default_image = "${escaped_sandbox_image}"
supervisor_image = "${escaped_supervisor_image}"
image_pull_policy = "IfNotPresent"
sandbox_namespace = "virtual-engineer"
grpc_endpoint = "http://host.openshell.internal:${gateway_port}"
network_name = "openshell-docker"
enable_bind_mounts = false
sandbox_pids_limit = 2048
EOF
  chmod 600 "$config_path"
}

load_or_create_secret() {
  local secret_file="$1"
  if [[ ! -s "$secret_file" ]]; then
    mkdir -p "$(dirname "$secret_file")"
    umask 077
    openssl rand -hex 32 | tr -d '\r\n' > "$secret_file"
  else
    local normalized
    normalized=$(tr -d '\r\n' < "$secret_file")
    printf '%s' "$normalized" > "$secret_file"
  fi
  chmod 600 "$secret_file"
  tr -d '\r\n' < "$secret_file"
}

restore_kubernetes_secret_value() {
  local kubeconfig="$1"
  local namespace="$2"
  local secret_name="$3"
  local key="$4"
  local destination="$5"
  [[ -s "$destination" ]] && return 0
  mkdir -p "$(dirname "$destination")"
  umask 077
  KUBECONFIG="$kubeconfig" kubectl get secret "$secret_name" -n "$namespace" \
    -o "jsonpath={.data.${key}}" 2>/dev/null | base64 --decode > "$destination" \
    || rm -f "$destination"
  [[ -s "$destination" ]] || { rm -f "$destination"; return 1; }
  chmod 600 "$destination"
}

can_prepare_k3s() {
  local cluster_ready="$1"
  local no_new_privileges="$2"
  [[ "$cluster_ready" == "true" || "$no_new_privileges" != "true" ]]
}

image_ids_match() {
  local docker_id="$1"
  local runtime_id="$2"
  [[ -n "$docker_id" && -n "$runtime_id" ]] \
    && [[ "$runtime_id" == *"${docker_id#sha256:}"* ]]
}

wait_for_tcp_listener() {
  local pid="$1"
  local host="$2"
  local port="$3"
  local attempts="${4:-30}"
  while (( attempts > 0 )); do
    kill -0 "$pid" 2>/dev/null || return 1
    if (exec 3<>"/dev/tcp/${host}/${port}") 2>/dev/null; then
      exec 3>&-
      exec 3<&-
      return 0
    fi
    sleep 1
    ((attempts--)) || true
  done
  return 1
}

wait_for_tcp_port() {
  local host="$1"
  local port="$2"
  local attempts="${3:-30}"
  while (( attempts > 0 )); do
    if (exec 3<>"/dev/tcp/${host}/${port}") 2>/dev/null; then
      exec 3>&-
      exec 3<&-
      return 0
    fi
    sleep 1
    ((attempts--)) || true
  done
  return 1
}

wait_for_container_log() {
  local container="$1"
  local pattern="$2"
  local attempts="${3:-30}"
  while (( attempts > 0 )); do
    # Consume the full stream so pipefail preserves genuine docker errors.
    if docker logs "$container" 2>&1 | grep -F -- "$pattern" >/dev/null; then
      return 0
    fi
    sleep 1
    ((attempts--)) || true
  done
  return 1
}

is_managed_openshell_port_forward() {
  local pid="$1"
  local workspace="$2"
  local process_uid process_name process_cwd
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  [[ -r "/proc/${pid}/status" && -r "/proc/${pid}/comm" ]] || return 1
  process_uid=$(awk '$1 == "Uid:" { print $2; exit }' "/proc/${pid}/status")
  process_name=$(cat "/proc/${pid}/comm")
  process_cwd=$(readlink "/proc/${pid}/cwd" 2>/dev/null || true)
  [[ "$process_uid" == "$(id -u)" ]] \
    && [[ "$process_name" == "kubectl" ]] \
    && [[ "$process_cwd" == "$workspace" ]]
}

stop_managed_openshell_port_forward() {
  local pid_file="$1"
  local port="$2"
  local workspace="$3"
  local pid pid_file_value listener_pids
  local -A seen=()

  pid_file_value=$(cat "$pid_file" 2>/dev/null || true)
  listener_pids=""
  if command -v fuser >/dev/null 2>&1; then
    listener_pids=$(fuser -n tcp "$port" 2>/dev/null || true)
  fi

  for pid in $pid_file_value $listener_pids; do
    [[ "$pid" =~ ^[1-9][0-9]*$ ]] || continue
    [[ -z "${seen[$pid]:-}" ]] || continue
    seen[$pid]=1
    is_managed_openshell_port_forward "$pid" "$workspace" || continue
    kill "$pid" 2>/dev/null || true
    for _ in {1..20}; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || return 1
    fi
  done
  rm -f "$pid_file"
}

run_config_hash() {
  local env_file="$1"
  shift
  {
    printf 'virtual-engineer-run-config-v1\0'
    if [[ -f "$env_file" ]]; then
      printf 'env-present\0'
      cat "$env_file"
    else
      printf 'env-missing\0'
    fi
    printf '\0docker-args\0'
    printf '%s\0' "$@"
  } | sha256sum | cut -d' ' -f1
}

should_reuse_container() {
  local running="$1"
  local running_image="$2"
  local latest_image="$3"
  local stored_config_hash="$4"
  local current_config_hash="$5"

  [[ "$running" == "true" ]] \
    && [[ -n "$running_image" ]] \
    && [[ -n "$latest_image" ]] \
    && [[ "$running_image" == "$latest_image" ]] \
    && [[ "$stored_config_hash" == "$current_config_hash" ]]
}

# ─── Published release images ────────────────────────────────────────────────
# With VE_IMAGE_TAG set, start.sh pulls release images instead of building
# them. Keep in sync with docker-bake.hcl.
DEFAULT_VE_IMAGE_REPO="docker.io/sflinux/virtual-engineer"
DEFAULT_VE_AGENT_IMAGE_REPO="docker.io/sflinux/virtual-engineer-workspace"

# Prints the published image of an agent engine: every engine shares one
# repository, tagged <version> for Copilot and <version>-<engine> otherwise.
published_agent_image() {
  local repo="$1" version="$2" engine="$3"
  if [[ "$engine" == "copilot" ]]; then
    printf '%s:%s\n' "$repo" "$version"
  else
    printf '%s:%s-%s\n' "$repo" "$version" "$engine"
  fi
}

# Prints a release version without its leading "v"; rejects anything but X.Y.Z.
normalize_release_version() {
  local value="${1#v}"
  if [[ ! "$value" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
    printf 'Release version must look like 1.2.3 or v1.2.3, got: %s\n' "$1" >&2
    return 1
  fi
  printf '%s\n' "$value"
}

# Makes a release image available under its local name. Release tags are
# immutable, so an image already present is reused without contacting the
# registry (offline restarts keep working).
use_published_image() {
  local remote="$1" local_name="$2"
  if ! docker image inspect "$remote" >/dev/null 2>&1; then
    printf '[INFO]  Pulling %s...\n' "$remote"
    docker pull "$remote" >/dev/null || return 1
  fi
  docker tag "$remote" "$local_name"
}
# ─── Agent engines ───────────────────────────────────────────────────────────
# Copilot ships in the base agent image; every other engine is an opt-in
# image built from its own Dockerfile.agent target. Keep in sync with
# AGENT_ENGINES in src/agents/agentEngines.ts.
AGENT_ENGINE_CATALOG=(copilot claude aider goose codex gemini opencode cursor)

agent_engine_image() {
  local base="$1" engine="$2"
  if [[ "$engine" == "copilot" ]]; then
    printf '%s\n' "$base"
    return
  fi
  local name="${base%:*}" tag="${base##*:}"
  [[ "$base" == *:* && "$tag" != */* ]] || { name="$base"; tag="latest"; }
  printf '%s-%s:%s\n' "$name" "$engine" "$tag"
}

# Prints the known engine ids listed in a handshake file (one per line,
# `#` comments allowed); prints nothing when the file is absent.
read_agent_engine_file() {
  local file="$1" line known
  [[ -f "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%%#*}"
    line="${line//[[:space:]]/}"
    [[ -n "$line" ]] || continue
    for known in "${AGENT_ENGINE_CATALOG[@]}"; do
      if [[ "$line" == "$known" ]]; then printf '%s\n' "$line"; fi
    done
  done < "$file"
}

# Prints the engines to install, one per line, in catalog order.
#   $1 data dir holding agent-engines.requested (written by the admin UI) and
#      agent-engines.in-use (engines agent integrations use; never pruned)
#   $2 extra engines (AGENT_ENGINES: comma/space separated, or "all")
# Without a saved selection, an existing database means an upgraded instance
# that previously had every engine, so all are kept; a fresh install gets
# Copilot only.
resolve_agent_engines() {
  local data_dir="$1" extra="${2:-}" requested_file="$1/agent-engines.requested"
  local -A wanted=([copilot]=1)
  local engine known
  if [[ -f "$requested_file" ]]; then
    while IFS= read -r engine; do
      [[ -n "$engine" ]] && wanted[$engine]=1
    done < <(read_agent_engine_file "$requested_file")
  elif [[ -f "$data_dir/virtual-engineer.db" ]]; then
    for engine in "${AGENT_ENGINE_CATALOG[@]}"; do wanted[$engine]=1; done
  fi
  while IFS= read -r engine; do
    [[ -n "$engine" ]] || continue
    if [[ -z "${wanted[$engine]:-}" ]]; then
      echo "Keeping agent engine $engine: an agent integration still uses it." >&2
      wanted[$engine]=1
    fi
  done < <(read_agent_engine_file "$data_dir/agent-engines.in-use")
  for engine in ${extra//,/ }; do
    if [[ "$engine" == "all" ]]; then
      for known in "${AGENT_ENGINE_CATALOG[@]}"; do wanted[$known]=1; done
      continue
    fi
    if [[ " ${AGENT_ENGINE_CATALOG[*]} " != *" $engine "* ]]; then
      echo "Unknown agent engine in AGENT_ENGINES: $engine (expected: ${AGENT_ENGINE_CATALOG[*]} or all)" >&2
      return 1
    fi
    wanted[$engine]=1
  done
  for engine in "${AGENT_ENGINE_CATALOG[@]}"; do
    [[ -n "${wanted[$engine]:-}" ]] && printf '%s\n' "$engine"
  done
  return 0
}

# Records installed engines that were not requested (kept by AGENT_ENGINES or
# because an integration uses them) so the admin UI does not report them as
# pending removal. Without a saved selection nothing is forced.
write_forced_agent_engines() {
  local data_dir="$1"; shift
  local target="$data_dir/agent-engines.forced" requested_file="$data_dir/agent-engines.requested"
  local engine requested=""
  if [[ -f "$requested_file" ]]; then
    requested=" $(read_agent_engine_file "$requested_file" | tr '\n' ' ') "
  fi
  {
    echo "# Written by scripts/start.sh: installed agent engines kept without a request."
    if [[ -f "$requested_file" ]]; then
      for engine in "$@"; do
        [[ "$engine" == "copilot" || "$requested" == *" $engine "* ]] || printf '%s\n' "$engine"
      done
    fi
  } > "$target.tmp"
  mv "$target.tmp" "$target"
}

write_installed_agent_engines() {
  local data_dir="$1"; shift
  local target="$data_dir/agent-engines.installed"
  {
    echo "# Written by scripts/start.sh: agent engine images present after the last run."
    printf '%s\n' "$@"
  } > "$target.tmp"
  mv "$target.tmp" "$target"
}
