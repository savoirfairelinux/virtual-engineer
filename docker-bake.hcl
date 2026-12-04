# Release images that scripts/start.sh pulls when VE_IMAGE_TAG is set, built in
# one bake so the agent targets share their base and worker layers. Published
# by .github/workflows/publish-images.yml; to try it against a local registry:
#
#   VERSION=0.4.0 REGISTRY=localhost:5000/ve docker buildx bake --push
#
# Two repositories: the orchestrator as virtual-engineer:<version>, and every
# agent engine in virtual-engineer-workspace, tagged <version> for Copilot and
# <version>-<engine> for the others. Names must match DEFAULT_VE_IMAGE_REPO,
# DEFAULT_VE_AGENT_IMAGE_REPO and published_agent_image in scripts/start-lib.sh,
# and AGENT_ENGINE_CATALOG must list the same engines (startScript.test.ts).
#
# The build cache lives next to the images (buildcache tags), not in the
# GitHub Actions cache, which evicts entries unused for a week. Reusing cached
# layers across releases keeps their digests stable, so hosts only download
# the layers that changed.

variable "REGISTRY" {
  default = "docker.io/savoirfairelinux"
}

variable "VERSION" {
  default = ""
  validation {
    condition     = can(regex("^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$", VERSION))
    error_message = "Set VERSION to a release version such as 1.2.3."
  }
}

variable "VE_GIT_SHA" {
  default = ""
}

variable "VE_BUILD_DATE" {
  default = ""
}

variable "AGENT_ENGINE_CATALOG" {
  default = ["copilot", "claude", "aider", "goose", "codex", "gemini", "opencode", "cursor"]
}

function "agent_tag" {
  params = [engine]
  result = engine == "copilot" ? VERSION : "${VERSION}-${engine}"
}

group "default" {
  targets = ["orchestrator", "agent"]
}

target "_release" {
  context   = "."
  platforms = ["linux/amd64"]
}

target "orchestrator" {
  inherits   = ["_release"]
  dockerfile = "Dockerfile.orchestrator"
  tags       = ["${REGISTRY}/virtual-engineer:${VERSION}"]
  # The orchestrator always ships the OpenShell CLI, as scripts/start.sh builds
  # it; its pinned version comes from Dockerfile.orchestrator.
  args = {
    INSTALL_OPENSHELL = "true"
    VE_VERSION        = VERSION
    VE_GIT_SHA        = VE_GIT_SHA
    VE_BUILD_DATE     = VE_BUILD_DATE
  }
  cache-from = ["type=registry,ref=${REGISTRY}/virtual-engineer:buildcache"]
  cache-to   = ["type=registry,ref=${REGISTRY}/virtual-engineer:buildcache,mode=max"]
}

target "agent" {
  name       = "agent-${engine}"
  matrix     = { engine = AGENT_ENGINE_CATALOG }
  inherits   = ["_release"]
  dockerfile = "Dockerfile.agent"
  target     = engine == "copilot" ? "workspace" : engine
  tags       = ["${REGISTRY}/virtual-engineer-workspace:${agent_tag(engine)}"]
  cache-from = ["type=registry,ref=${REGISTRY}/virtual-engineer-workspace:buildcache-${engine}"]
  cache-to   = ["type=registry,ref=${REGISTRY}/virtual-engineer-workspace:buildcache-${engine},mode=max"]
}
