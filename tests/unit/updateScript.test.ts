import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runLib(script: string, args: string[] = [], env: Record<string, string> = {}): string {
  return execFileSync(
    "bash",
    ["-c", `source scripts/start-lib.sh; source scripts/update-lib.sh; ${script}`, "test", ...args],
    { cwd: process.cwd(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } },
  ).trim();
}

describe("update.sh helpers", () => {
  it("replaces or appends one dotenv key and keeps every other line", () => {
    const dir = tempDir("ve-update-env-");
    const env = join(dir, ".env");
    writeFileSync(env, "# comment\nA=1\nexport VE_IMAGE_TAG=0.1.0\nB='two words'\n");
    chmodSync(env, 0o600);

    runLib('set_env_value "$1" VE_IMAGE_TAG 0.4.0', [env]);
    runLib('set_env_value "$1" NEW_KEY value', [env]);

    expect(readFileSync(env, "utf8")).toBe("# comment\nA=1\nVE_IMAGE_TAG=0.4.0\nB='two words'\nNEW_KEY=value\n");
    expect(execFileSync("stat", ["-c", "%a", env], { encoding: "utf8" }).trim()).toBe("600");
  });

  it.each(["0.4.0;id", "$(id)", "a b"])("refuses to write an unsafe dotenv value: %s", (value) => {
    const env = join(tempDir("ve-update-env-"), ".env");
    writeFileSync(env, "A=1\n");
    expect(() => runLib('set_env_value "$1" VE_IMAGE_TAG "$2"', [env, value])).toThrow();
    expect(readFileSync(env, "utf8")).toBe("A=1\n");
  });

  it("reads only a valid version from an update request", () => {
    const dir = tempDir("ve-update-request-");
    const request = join(dir, "update.request");
    writeFileSync(request, "requested_by=admin\nversion=v0.4.0\n");
    expect(runLib('read_update_request "$1"', [request])).toBe("0.4.0");
    writeFileSync(request, "version=0.4.0; touch /tmp/pwned\n");
    expect(() => runLib('read_update_request "$1" 2>/dev/null', [request])).toThrow();
  });

  it("reads only a safe log basename from an update request", () => {
    const request = join(tempDir("ve-update-request-"), "update.request");
    const logFile = "update-20261210T183721Z-abcdef12.log";
    writeFileSync(request, `version=0.4.0\nlog_file=${logFile}\n`);
    expect(runLib('read_update_log_file "$1"', [request])).toBe(logFile);

    writeFileSync(request, "log_file=../../outside.log\n");
    expect(() => runLib('read_update_log_file "$1"', [request])).toThrow();
  });

  it("creates a distinct timestamped log file for every update run", () => {
    const dir = tempDir("ve-update-logs-");
    const first = runLib('create_update_log "$1"', [dir]);
    writeFileSync(first, "first update\n");

    const second = runLib('create_update_log "$1"', [dir]);

    expect(first).toMatch(/\/update-\d{8}T\d{6}Z-[^/]+\.log$/);
    expect(second).toMatch(/\/update-\d{8}T\d{6}Z-[^/]+\.log$/);
    expect(second).not.toBe(first);
    expect(readFileSync(first, "utf8")).toBe("first update\n");
    expect(existsSync(second)).toBe(true);
  });

  it("creates an admin-requested log file without overwriting an existing file", () => {
    const dir = tempDir("ve-update-logs-");
    const name = "update-20261210T183721Z-abcdef12.log";
    const first = runLib('create_update_log "$1" "$2"', [dir, name]);
    expect(first).toBe(join(dir, name));
    writeFileSync(first, "first update\n");

    expect(() => runLib('create_update_log "$1" "$2"', [dir, name])).toThrow();
    expect(() => runLib('create_update_log "$1" "$2"', [dir, "../../outside.log"])).toThrow();
    expect(readFileSync(first, "utf8")).toBe("first update\n");
  });

  it("writes the installed marker using a supplied updater-state path", () => {
    const dir = tempDir("ve-update-state-");
    const marker = join(dir, "shared", "updater.installed");
    const secret = join(dir, "host-secret");
    mkdirSync(join(dir, "shared"));
    writeFileSync(secret, "host-only secret\n");
    symlinkSync(secret, marker);

    runLib('write_updater_installed "$1" 1800000000', [marker]);

    expect(readFileSync(marker, "utf8")).toBe("installed_at=1800000000\nunit=virtual-engineer-updater\n");
    expect(readFileSync(secret, "utf8")).toBe("host-only secret\n");
    expect(execFileSync("stat", ["-c", "%a", marker], { encoding: "utf8" }).trim()).toBe("644");
  });

  it("writes a single-line status file the orchestrator can parse", () => {
    const status = join(tempDir("ve-update-status-"), "update.status");
    runLib('write_update_status "$1" failed 0.3.0 0.4.0 "$2"', [status, "line one\nline two"]);
    const text = readFileSync(status, "utf8");
    expect(text).toMatch(/^state=failed\nfrom=0\.3\.0\nto=0\.4\.0\nmessage=line one line two\nupdated_at=\d+\n$/);
  });

  it("replaces a symlinked status destination without writing through it", () => {
    const dir = tempDir("ve-update-status-");
    const status = join(dir, "update.status");
    const secret = join(dir, "host-secret");
    writeFileSync(secret, "host-only secret\n");
    symlinkSync(secret, status);

    runLib('write_update_status "$1" succeeded 0.3.0 0.4.0 Updated', [status]);

    expect(readFileSync(status, "utf8")).toContain("state=succeeded\n");
    expect(readFileSync(secret, "utf8")).toBe("host-only secret\n");
  });

  it("extracts the tag of the latest GitHub release", () => {
    const json = '{"url":"x","tag_name": "v0.4.0","name":"v0.4.0","body":"\\"tag_name\\": \\"v9.9.9\\""}';
    expect(execFileSync("bash", ["-c", "source scripts/update-lib.sh; parse_release_tag"], { input: json, encoding: "utf8" }).trim())
      .toBe("v0.4.0");
  });

  it.each([
    ["0.3.0", "0.4.0", "yes"],
    ["0.10.0", "0.9.9", "no"],
    ["1.0.0", "1.0.0", "no"],
    ["0.9.10", "0.10.0", "yes"],
  ])("compares release versions numerically: %s < %s", (left, right, expected) => {
    expect(runLib('if version_lt "$1" "$2"; then printf yes; else printf no; fi', [left, right])).toBe(expected);
  });

  it.each([
    ["", "", "http://127.0.0.1:3100/health"],
    ["localhost", "3100", "http://localhost:3100/health"],
    ["0.0.0.0", "8080", "http://127.0.0.1:8080/health"],
    ["10.0.0.5", "3100", "http://10.0.0.5:3100/health"],
    ["::", "3100", "http://[::1]:3100/health"],
    ["fd00::5", "3100", "http://[fd00::5]:3100/health"],
  ])("probes health for ADMIN_API_HOST=%s port=%s", (host, port, expected) => {
    expect(runLib('health_url "$1" "$2"', [host, port])).toBe(expected);
  });

  it.each([
    ["virtual-engineer:latest", "virtual-engineer:ve-rollback"],
    ["virtual-engineer-workspace-claude:latest", "virtual-engineer-workspace-claude:ve-rollback"],
    ["registry.local:5000/ve/workspace", "registry.local:5000/ve/workspace:ve-rollback"],
  ])("names the rollback tag of %s", (image, expected) => {
    expect(runLib('rollback_image_tag "$1"', [image])).toBe(expected);
  });

  it("keeps only the newest update backups", () => {
    const dir = tempDir("ve-update-backups-");
    for (const name of ["update-20260101T000000Z", "update-20260301T000000Z", "update-20260201T000000Z", "manual"]) {
      mkdirSync(join(dir, name));
    }
    runLib('prune_update_backups "$1" 2', [dir]);
    expect(readdirSync(dir).sort()).toEqual(["manual", "update-20260201T000000Z", "update-20260301T000000Z"]);
  });

  it("generates systemd units that run the updater as the deploying user", () => {
    const units = runLib('updater_units /srv/ve /srv/ve/data deploy docker /home/deploy /usr/bin:/bin /var/lib/ve/openshell /home/deploy/.local/state/virtual-engineer/updater');
    expect(units).toContain("PathExists=/srv/ve/data/update.request");
    expect(units).toContain("User=deploy\nGroup=docker");
    expect(units).toContain("ExecStart=/srv/ve/scripts/update.sh --from-request");
    expect(units).toContain("Environment=DATA_DIR=/srv/ve/data");
    expect(units).toContain("Environment=OPENSHELL_STATE_DIR=/var/lib/ve/openshell");
    expect(units).toContain("Environment=UPDATER_STATE_DIR=/home/deploy/.local/state/virtual-engineer/updater");
    expect(() => runLib('updater_units "/srv/my ve" /srv/ve/data deploy docker /home/deploy /usr/bin 2>/dev/null /home/deploy/.local/state/virtual-engineer/updater')).toThrow();
  });

  it("resolves the effective OpenShell state directory from environment and dotenv overrides", () => {
    const dir = tempDir("ve-update-state-");
    const env = join(dir, ".env");
    writeFileSync(env, "OPENSHELL_STATE_DIR=/dotenv/openshell\nXDG_STATE_HOME=/dotenv/state\n");

    expect(runLib('updater_openshell_state_dir "$1" "$2"', [env, "/home/deploy"]))
      .toBe("/dotenv/openshell");
    expect(runLib('updater_openshell_state_dir "$1" "$2"', [env, "/home/deploy"], {
      OPENSHELL_STATE_DIR: "/shell/openshell",
    })).toBe("/shell/openshell");
    writeFileSync(env, "XDG_STATE_HOME=/custom/state\n");
    expect(runLib('updater_openshell_state_dir "$1" "$2"', [env, "/home/deploy"]))
      .toBe("/custom/state/virtual-engineer");
  });
});

// ─── End-to-end update runs against a Git fixture with fake docker/curl/start.sh ───

const FAKE_DOCKER = `#!/usr/bin/env bash
state="$FAKE_STATE"
printf 'docker %s\\n' "$*" >> "$state/log"
case "$1" in
  ps)
    [[ -e "$state/ps-fails" ]] && exit 1
    container=$(cat "$state/container" 2>/dev/null || echo running)
    [[ "$container" == absent ]] || echo "$container" ;;
  inspect)
    case "$*" in
      *image.version*) cat "$state/version" ;;
      *Config.Env*)
        [[ -n "\${FAKE_INSPECT_FAILS:-}" ]] && exit 1
        printf 'PATH=/usr/bin\\n' ;;
      *.Image*) printf 'sha256:running-container\\n' ;;
    esac ;;
  stop)
    case "\${FAKE_STOP_FAILS:-}" in
      running) exit 1 ;;
      exited) echo exited > "$state/container"; exit 1 ;;
      unreachable) touch "$state/ps-fails"; exit 1 ;;
    esac
    echo exited > "$state/container" ;;
  rm)
    if [[ -n "\${FAKE_RM_FAILS:-}" ]]; then exit 1; fi
    echo absent > "$state/container" ;;
  image)
    if [[ -n "\${FAKE_MISSING_RELEASE_IMAGES:-}" && "$*" == *:0.4.0* ]]; then exit 1; fi
    if [[ -n "\${FAKE_MISSING_PREVIOUS_IMAGE:-}" && "$*" == *"\${FAKE_MISSING_PREVIOUS_IMAGE}"* ]]; then exit 1; fi ;;
  tag)
    if [[ -n "\${FAKE_ROLLBACK_TAG_FAILS:-}" && "$*" == *"ve-rollback virtual-engineer:latest"* ]]; then exit 1; fi ;;
  pull)
    if [[ -n "\${FAKE_MISSING_RELEASE_IMAGES:-}" ]]; then exit 1; fi ;;
esac
exit 0
`;

const FAKE_CURL = `#!/usr/bin/env bash
for arg; do url="$arg"; done
printf 'curl %s\\n' "$url" >> "$FAKE_STATE/log"
case "$url" in
  */health)
    if [[ -n "\${FAKE_EXIT_ON_HEALTH_ONCE:-}" && ! -e "$FAKE_STATE/health-exited" ]]; then
      touch "$FAKE_STATE/health-exited"
      echo exited > "$FAKE_STATE/container"
    fi
    if [[ -n "\${FAKE_EXIT_ON_HEALTH_VERSION:-}" \
        && "$(cat "$FAKE_STATE/version")" == "$FAKE_EXIT_ON_HEALTH_VERSION" ]]; then
      echo exited > "$FAKE_STATE/container"
    fi
    if [[ "$(cat "$FAKE_STATE/version")" == "\${FAKE_UNHEALTHY_VERSION:-none}" ]]; then exit 22; fi ;;
  *) printf '{"tag_name": "v0.4.0"}' ;;
esac
`;

// Shortens the whole-second poll interval of update.sh's health check so that an
// unhealthy release costs the fixture's 1s health timeout, not a real 3s sleep.
const FAKE_SLEEP = `#!/usr/bin/env bash
[[ "$1" == *.* ]] || set -- 0.1
command -p sleep "$1"
`;

// Stands in for scripts/start.sh: "runs" the version selected by VE_IMAGE_TAG
// (the environment first, then .env), records whether it used published images,
// and lets a new version migrate the database.
const FAKE_START = `#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/start-lib.sh
load_dotenv .env
version="\${VE_IMAGE_TAG:-0.3.0}"
if [[ -e "/proc/$$/fd/9" ]]; then
  echo start-lock-inherited >> "$FAKE_STATE/log"
else
  echo start-lock-closed >> "$FAKE_STATE/log"
fi
if [[ "\${VE_ROLLBACK_REUSE_IMAGES:-}" == "1" ]]; then
  mode=reuse
elif [[ -n "\${VE_IMAGE_TAG:-}" ]]; then
  mode=image
else
  mode=build
fi
if [[ "$mode" == reuse && -n "\${FAKE_ROLLBACK_VERSION:-}" ]]; then version="$FAKE_ROLLBACK_VERSION"; fi
printf 'start-mode %s\\n' "$mode" >> "$FAKE_STATE/log"
printf 'start %s\\n' "$version" >> "$FAKE_STATE/log"
printf '%s\\n' "$version" > "$FAKE_STATE/version"
echo running > "$FAKE_STATE/container"
if [[ "$version" != "0.3.0" ]]; then printf 'migrated-%s\\n' "$version" >> data/virtual-engineer.db; fi
`;

interface Fixture {
  deploy: string;
  home: string;
  state: string;
  bin: string;
  releaseCommit: string;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createFixture(): Fixture {
  const root = tempDir("ve-update-e2e-");
  const source = join(root, "source");
  const deploy = join(root, "deploy");
  const home = join(root, "home");
  const state = join(root, "state");
  const bin = join(root, "bin");
  mkdirSync(join(source, "scripts"), { recursive: true });
  mkdirSync(state);
  mkdirSync(bin);
  mkdirSync(home);
  for (const name of ["update.sh", "update-lib.sh", "start-lib.sh"]) {
    cpSync(join("scripts", name), join(source, "scripts", name));
  }
  writeFileSync(join(source, "scripts", "start.sh"), FAKE_START);
  chmodSync(join(source, "scripts", "start.sh"), 0o755);
  writeFileSync(join(source, ".gitignore"), "data/\n.env\nnew-release-ignored.txt\ndirectory/operator-ignored.txt\n");
  mkdirSync(join(source, "directory"));
  writeFileSync(join(source, "directory", "tracked.txt"), "tracked on main\n");
  writeFileSync(join(source, "package.json"), '{\n  "name": "virtual-engineer",\n  "version": "0.3.0",\n}\n');
  git(source, "init", "--initial-branch=main");
  git(source, "config", "user.email", "tests@example.invalid");
  git(source, "config", "user.name", "Virtual Engineer Tests");
  git(source, "add", ".");
  git(source, "commit", "-m", "0.3.0");
  git(source, "checkout", "-q", "-b", "release");
  writeFileSync(join(source, "package.json"), '{\n  "name": "virtual-engineer",\n  "version": "0.4.0",\n}\n');
  rmSync(join(source, "directory", "tracked.txt"));
  rmSync(join(source, "directory"), { recursive: true });
  writeFileSync(join(source, "directory"), "release replaces directory with a file\n");
  writeFileSync(join(source, "new-release-file.txt"), "added by release\n");
  writeFileSync(join(source, "new-release-ignored.txt"), "added by release\n");
  git(source, "add", "-A");
  git(source, "add", "-f", "new-release-ignored.txt");
  git(source, "commit", "-m", "0.4.0");
  git(source, "tag", "v0.4.0");
  const releaseCommit = git(source, "rev-parse", "HEAD");
  git(source, "checkout", "-q", "main");
  execFileSync("git", ["clone", "--quiet", source, deploy]);

  mkdirSync(join(deploy, "data"));
  writeFileSync(join(deploy, "data", "virtual-engineer.db"), "original\n");
  writeFileSync(join(deploy, ".env"), "ADMIN_API_PORT=3100\nVE_UPDATE_HEALTH_TIMEOUT=1\n");
  writeFileSync(join(state, "version"), "0.3.0\n");
  writeFileSync(join(state, "log"), "");
  writeFileSync(join(bin, "docker"), FAKE_DOCKER);
  writeFileSync(join(bin, "curl"), FAKE_CURL);
  writeFileSync(join(bin, "sleep"), FAKE_SLEEP);
  writeFileSync(join(bin, "systemctl"), "#!/usr/bin/env bash\nexit 0\n");
  writeFileSync(join(bin, "sudo"), "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(join(bin, "docker"), 0o755);
  chmodSync(join(bin, "curl"), 0o755);
  chmodSync(join(bin, "sleep"), 0o755);
  chmodSync(join(bin, "systemctl"), 0o755);
  chmodSync(join(bin, "sudo"), 0o755);
  return { deploy, home, state, bin, releaseCommit };
}

function updateStateDir(fixture: Fixture): string {
  return join(fixture.home, ".local", "state", "virtual-engineer", "updater");
}

function updateSharedDir(fixture: Fixture): string {
  return join(updateStateDir(fixture), "shared");
}

function updateLogsDir(fixture: Fixture): string {
  return join(updateStateDir(fixture), "logs");
}

function runUpdate(fixture: Fixture, args: string[], env: Record<string, string> = {}): { status: number; output: string } {
  const result = spawnSync("bash", [join(fixture.deploy, "scripts", "update.sh"), ...args], {
    cwd: fixture.deploy,
    encoding: "utf8",
    env: {
      PATH: `${fixture.bin}:${process.env["PATH"] ?? ""}`,
      HOME: fixture.home,
      FAKE_STATE: fixture.state,
      FAKE_UPDATE_SHARED_DIR: updateSharedDir(fixture),
      ...env,
    },
  });
  return { status: result.status ?? -1, output: `${result.stdout}${result.stderr}` };
}

function readStatus(fixture: Fixture): Record<string, string> {
  const text = readFileSync(join(updateSharedDir(fixture), "update.status"), "utf8");
  return Object.fromEntries(text.trim().split("\n").map((line) => {
    const index = line.indexOf("=");
    return [line.slice(0, index), line.slice(index + 1)];
  }));
}

function dockerLog(fixture: Fixture): string[] {
  return readFileSync(join(fixture.state, "log"), "utf8").trim().split("\n");
}

describe("update.sh", () => {
  it("pulls first, stops the orchestrator, then starts the release from its tag", () => {
    const fixture = createFixture();
    writeFileSync(
      join(fixture.deploy, ".env"),
      "ADMIN_API_PORT=3100\nVE_UPDATE_HEALTH_TIMEOUT=1\nVE_UPDATE_KEEP_BACKUPS=1\n",
    );
    const backupsDir = join(fixture.home, ".local", "state", "virtual-engineer", "update-backups");
    mkdirSync(join(backupsDir, "update-20000101T000000Z"), { recursive: true });
    mkdirSync(join(backupsDir, "update-20010101T000000Z"), { recursive: true });

    const result = runUpdate(fixture, ["0.4.0"]);

    expect(result.status, result.output).toBe(0);
    expect(readStatus(fixture)).toMatchObject({ state: "succeeded", from: "0.3.0", to: "0.4.0" });
    expect(git(fixture.deploy, "rev-parse", "HEAD")).toBe(fixture.releaseCommit);
    expect(readFileSync(join(fixture.deploy, ".env"), "utf8")).toContain("VE_IMAGE_TAG=0.4.0\n");
    const log = dockerLog(fixture);
    const firstImageCheck = log.findIndex((line) => line.includes("image inspect docker.io/sflinux/virtual-engineer:0.4.0"));
    const stop = log.indexOf("docker stop ve-orchestrator");
    const start = log.indexOf("start 0.4.0");
    expect(firstImageCheck).toBeGreaterThanOrEqual(0);
    expect(stop).toBeGreaterThan(firstImageCheck);
    expect(start).toBeGreaterThan(stop);
    expect(log).toContain("start-lock-closed");
    const agentChecks = log.slice(0, stop).filter((line) => line.includes("image inspect docker.io/sflinux/virtual-engineer-workspace:"));
    expect(agentChecks).toContain("docker image inspect docker.io/sflinux/virtual-engineer-workspace:0.4.0");
    expect(agentChecks).toContain("docker image inspect docker.io/sflinux/virtual-engineer-workspace:0.4.0-claude");
    expect(log).toContain("docker tag sha256:running-container virtual-engineer:ve-rollback");
    const backups = readdirSync(backupsDir);
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(backupsDir, backups[0]!, "database", "virtual-engineer.db"), "utf8")).toBe("original\n");
    expect(existsSync(join(fixture.deploy, "data", "backups"))).toBe(false);
  });

  it("refuses a symlinked database snapshot before stopping the orchestrator", () => {
    const fixture = createFixture();
    const secret = join(fixture.state, "host-secret");
    writeFileSync(secret, "host-only secret\n");
    for (const name of [
      "virtual-engineer.db",
      "virtual-engineer.db-wal",
      "virtual-engineer.db-shm",
      ".orchestrator-image-hash",
    ]) {
      const path = join(fixture.deploy, "data", name);
      if (existsSync(path)) rmSync(path);
      symlinkSync(secret, path);
    }

    const result = runUpdate(fixture, ["0.4.0"]);

    expect(result.status).toBe(1);
    expect(result.output).toContain("Could not snapshot the current installation");
    expect(dockerLog(fixture).some((line) => line.startsWith("docker stop"))).toBe(false);
    expect(readFileSync(secret, "utf8")).toBe("host-only secret\n");
    expect(existsSync(join(fixture.home, ".local", "state", "virtual-engineer", "update-backups"))).toBe(false);
  });

  it("refuses a backup directory inside the container-writable data directory", () => {
    const fixture = createFixture();

    const result = runUpdate(fixture, ["0.4.0"], {
      XDG_STATE_HOME: join(fixture.deploy, "data"),
    });

    expect(result.status).toBe(1);
    expect(result.output).toContain("outside the container-writable data directory");
    expect(dockerLog(fixture).some((line) => line.startsWith("docker stop"))).toBe(false);
  });

  it("refuses to stop when a previously selected agent image is unavailable for rollback", () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.deploy, "data", "agent-engines.requested"), "copilot\nclaude\n");

    const result = runUpdate(fixture, ["0.4.0"], {
      FAKE_MISSING_PREVIOUS_IMAGE: "virtual-engineer-workspace-claude:latest",
    });

    expect(result.status).toBe(1);
    expect(result.output).toContain("virtual-engineer-workspace-claude:latest");
    expect(dockerLog(fixture).some((line) => line.startsWith("docker stop"))).toBe(false);
  });

  it("restores the database, .env, checkout and images when the release is unhealthy", () => {
    const fixture = createFixture();

    const result = runUpdate(fixture, ["0.4.0"], { FAKE_UNHEALTHY_VERSION: "0.4.0" });

    expect(result.status, result.output).toBe(1);
    expect(readStatus(fixture)).toMatchObject({ state: "rolled_back", from: "0.3.0", to: "0.4.0" });
    expect(readStatus(fixture)["message"]).toContain("did not become healthy");
    expect(git(fixture.deploy, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(readFileSync(join(fixture.deploy, ".env"), "utf8")).not.toContain("VE_IMAGE_TAG");
    expect(readFileSync(join(fixture.deploy, "data", "virtual-engineer.db"), "utf8")).toBe("original\n");
    const log = dockerLog(fixture);
    expect(log).toContain("docker tag virtual-engineer:ve-rollback virtual-engineer:latest");
    expect(log.filter((line) => line.startsWith("start")).slice(-3)).toEqual([
      "start-lock-closed",
      "start-mode reuse",
      "start 0.3.0",
    ]);
    expect(readFileSync(join(fixture.state, "version"), "utf8").trim()).toBe("0.3.0");
  });

  it("snapshots the running orchestrator image by immutable image ID", () => {
    const fixture = createFixture();

    const result = runUpdate(fixture, ["0.4.0"], { FAKE_UNHEALTHY_VERSION: "0.4.0" });

    expect(result.status).toBe(1);
    expect(dockerLog(fixture)).toContain("docker tag sha256:running-container virtual-engineer:ve-rollback");
  });

  it("does not report rollback success when the restarted container has the wrong version", () => {
    const fixture = createFixture();

    const result = runUpdate(fixture, ["0.4.0"], {
      FAKE_UNHEALTHY_VERSION: "0.4.0",
      FAKE_ROLLBACK_VERSION: "0.9.9",
    });

    expect(result.status).toBe(1);
    expect(readStatus(fixture)).toMatchObject({ state: "failed" });
    expect(readStatus(fixture)["message"]).toContain("rollback to 0.3.0 did not come up");
  });

  it("rolls back to the published images the previous version ran even when VE_IMAGE_TAG was not in .env", () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.deploy, "data", ".orchestrator-image-hash"), "image:sha256:previous\n");

    const result = runUpdate(fixture, ["0.4.0"], { FAKE_UNHEALTHY_VERSION: "0.4.0" });

    expect(result.status, result.output).toBe(1);
    expect(readStatus(fixture)).toMatchObject({ state: "rolled_back" });
    expect(readFileSync(join(fixture.deploy, ".env"), "utf8")).not.toContain("VE_IMAGE_TAG");
    expect(readFileSync(join(fixture.deploy, "data", ".orchestrator-image-hash"), "utf8")).toBe("image:sha256:previous\n");
    expect(dockerLog(fixture).filter((line) => line.startsWith("start")).slice(-2))
      .toEqual(["start-mode image", "start 0.3.0"]);
  });

  it("does not restart after a rollback image tag cannot be restored", () => {
    const fixture = createFixture();

    const result = runUpdate(fixture, ["0.4.0"], {
      FAKE_UNHEALTHY_VERSION: "0.4.0",
      FAKE_ROLLBACK_TAG_FAILS: "1",
    });

    expect(result.status).toBe(1);
    expect(readStatus(fixture)).toMatchObject({ state: "failed" });
    expect(readStatus(fixture)["message"]).toContain("Restoring the snapshot");
    expect(dockerLog(fixture).some((line) => line === "start 0.3.0")).toBe(false);
  });

  it("rejects updates before pulling images when the admin API is disabled", () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.deploy, ".env"), "ADMIN_API_PORT=3100\nADMIN_API_ENABLED=false\n");

    const result = runUpdate(fixture, ["0.4.0"]);

    expect(result.status).toBe(1);
    expect(result.output).toContain("ADMIN_API_ENABLED=false");
    expect(dockerLog(fixture).some((line) => line.startsWith("docker pull"))).toBe(false);
    expect(dockerLog(fixture).some((line) => line.startsWith("docker stop"))).toBe(false);
  });

  it("uses VE_RELEASES_API from .env and lets the process environment override it", () => {
    const fixture = createFixture();
    writeFileSync(
      join(fixture.deploy, ".env"),
      "ADMIN_API_PORT=3100\nVE_RELEASES_API=https://mirror.example/releases/latest\n",
    );

    const fromDotenv = runUpdate(fixture, ["--check"]);
    expect(fromDotenv.status).toBe(0);
    expect(dockerLog(fixture)).toContain("curl https://mirror.example/releases/latest");

    writeFileSync(join(fixture.state, "log"), "");
    const fromEnvironment = runUpdate(fixture, ["--check"], {
      VE_RELEASES_API: "https://override.example/releases/latest",
    });
    expect(fromEnvironment.status).toBe(0);
    expect(dockerLog(fixture)).toContain("curl https://override.example/releases/latest");
  });

  it("uses VE_UPDATE_REMOTE from .env and lets the process environment override it", () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.deploy, ".env"), "ADMIN_API_PORT=3100\nVE_UPDATE_REMOTE=missing-remote\n");

    const fromDotenv = runUpdate(fixture, ["0.4.0"]);
    expect(fromDotenv.status).toBe(1);
    expect(fromDotenv.output).toContain("not found on missing-remote");
    expect(dockerLog(fixture).some((line) => line.startsWith("docker stop"))).toBe(false);

    const fromEnvironment = runUpdate(fixture, ["0.4.0"], { VE_UPDATE_REMOTE: "origin" });
    expect(fromEnvironment.status).toBe(0);
    expect(readStatus(fixture)).toMatchObject({ state: "succeeded", to: "0.4.0" });
  });

  it("leaves the database alone when the rollback cannot remove the new orchestrator", () => {
    const fixture = createFixture();

    const result = runUpdate(fixture, ["0.4.0"], { FAKE_UNHEALTHY_VERSION: "0.4.0", FAKE_RM_FAILS: "1" });

    expect(result.status).toBe(1);
    expect(readStatus(fixture)).toMatchObject({ state: "failed" });
    expect(readStatus(fixture)["message"]).toContain("database was left untouched");
    expect(readFileSync(join(fixture.deploy, "data", "virtual-engineer.db"), "utf8")).toBe("original\nmigrated-0.4.0\n");
    expect(dockerLog(fixture).at(-1)).not.toBe("start 0.3.0");
  });

  it("changes nothing when Docker cannot report whether the orchestrator runs", () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.state, "ps-fails"), "");

    const result = runUpdate(fixture, ["0.4.0"], { FAKE_INSPECT_FAILS: "1" });

    expect(result.status).toBe(1);
    expect(readStatus(fixture)).toMatchObject({ state: "failed" });
    expect(readStatus(fixture)["message"]).toContain("Nothing was changed");
    expect(dockerLog(fixture).some((line) => line.startsWith("docker stop"))).toBe(false);
    expect(existsSync(join(fixture.home, ".local", "state", "virtual-engineer", "update-backups"))).toBe(false);
  });

  it("does not back up the database when Docker cannot confirm the orchestrator stopped", () => {
    const fixture = createFixture();

    const result = runUpdate(fixture, ["0.4.0"], { FAKE_STOP_FAILS: "unreachable" });

    expect(result.status).toBe(1);
    expect(readStatus(fixture)).toMatchObject({ state: "failed" });
    expect(readStatus(fixture)["message"]).toContain("database was not backed up");
    const backupsDir = join(fixture.home, ".local", "state", "virtual-engineer", "update-backups");
    const backups = readdirSync(backupsDir);
    expect(existsSync(join(backupsDir, backups[0]!, "database"))).toBe(false);
    expect(dockerLog(fixture).some((line) => line.startsWith("start"))).toBe(false);
  });

  it("changes nothing when the release images cannot be pulled", () => {
    const fixture = createFixture();

    const result = runUpdate(fixture, [], { FAKE_MISSING_RELEASE_IMAGES: "1" });

    expect(result.status).toBe(1);
    expect(readStatus(fixture)).toMatchObject({ state: "failed", to: "0.4.0" });
    expect(readStatus(fixture)["message"]).toContain("Nothing was changed");
    expect(dockerLog(fixture).some((line) => line.startsWith("docker stop"))).toBe(false);
    expect(git(fixture.deploy, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(existsSync(join(fixture.home, ".local", "state", "virtual-engineer", "update-backups"))).toBe(false);
  });

  it("refuses to downgrade below the running version", () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.state, "version"), "0.5.0\n");

    const result = runUpdate(fixture, ["0.4.0"]);

    expect(result.status).toBe(1);
    expect(readStatus(fixture)).toMatchObject({ state: "failed", from: "0.5.0", to: "0.4.0" });
    expect(dockerLog(fixture).some((line) => line.startsWith("docker stop"))).toBe(false);
  });

  it("consumes an admin UI request before updating", () => {
    const fixture = createFixture();
    const request = join(fixture.deploy, "data", "update.request");
    const logFile = "update-20261210T183721Z-abcdef12.log";
    const secret = join(fixture.state, "host-secret");
    writeFileSync(secret, "host-only secret\n");
    symlinkSync(secret, join(fixture.deploy, "data", logFile));
    writeFileSync(request, `version=0.4.0\nrequested_by=admin\nlog_file=${logFile}\n`);

    const result = runUpdate(fixture, ["--from-request"]);

    expect(result.status, result.output).toBe(0);
    expect(existsSync(request)).toBe(false);
    expect(readStatus(fixture)).toMatchObject({ state: "succeeded", to: "0.4.0" });
    expect(readFileSync(join(updateLogsDir(fixture), logFile), "utf8")).toContain(logFile);
    expect(readFileSync(secret, "utf8")).toBe("host-only secret\n");
  });

  it("waits for another updater's lock before consuming an admin request", () => {
    const fixture = createFixture();
    const request = join(fixture.deploy, "data", "update.request");
    const lock = join(updateStateDir(fixture), ".update.lock");
    const marker = join(fixture.state, "lock-acquired");
    mkdirSync(updateStateDir(fixture), { recursive: true });
    writeFileSync(request, "version=0.4.0\nrequested_by=admin\n");

    const result = spawnSync("bash", ["-c", `
      flock -x "$1" bash -c 'touch "$1"; sleep 0.3' _ "$2" &
      holder=$!
      for _ in {1..100}; do [[ -e "$2" ]] && break; sleep 0.01; done
      [[ -e "$2" ]] || exit 99
      "$3" --from-request
      status=$?
      wait "$holder"
      exit "$status"
    `, "test", lock, marker, join(fixture.deploy, "scripts", "update.sh")], {
      cwd: fixture.deploy,
      encoding: "utf8",
      env: {
        PATH: `${fixture.bin}:${process.env["PATH"] ?? ""}`,
        HOME: fixture.home,
        FAKE_STATE: fixture.state,
        FAKE_UPDATE_SHARED_DIR: updateSharedDir(fixture),
      },
    });

    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(existsSync(request)).toBe(false);
    expect(readStatus(fixture)).toMatchObject({ state: "succeeded", to: "0.4.0" });
  });

  it("marks an admin request in progress before removing its request file", () => {
    const fixture = createFixture();
    const request = join(fixture.deploy, "data", "update.request");
    const observedStatus = join(fixture.state, "status-before-request-removal");
    writeFileSync(request, "version=0.4.0\nrequested_by=admin\n");
    writeFileSync(
      join(fixture.bin, "rm"),
      `#!/usr/bin/env bash
for target; do
  if [[ "$target" == */update.request ]]; then
    sed -n 's/^state=//p' "$FAKE_UPDATE_SHARED_DIR/update.status" > "$FAKE_STATE/status-before-request-removal"
  fi
done
exec /bin/rm "$@"
`,
    );
    chmodSync(join(fixture.bin, "rm"), 0o755);

    const result = runUpdate(fixture, ["--from-request"]);

    expect(result.status, result.output).toBe(0);
    expect(readFileSync(observedStatus, "utf8").trim()).toBe("preparing");
  });

  it("refuses to update a checkout with local changes", () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.deploy, "package.json"), "{}\n");

    const result = runUpdate(fixture, ["0.4.0"]);

    expect(result.status).toBe(1);
    expect(readStatus(fixture)["message"]).toContain("local changes");
  });

  it("refuses an untracked file that the target release would overwrite before stopping", () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.deploy, "new-release-file.txt"), "operator data\n");

    const result = runUpdate(fixture, ["0.4.0"]);

    expect(result.status).toBe(1);
    expect(result.output).toContain("untracked path");
    expect(dockerLog(fixture).some((line) => line.startsWith("docker stop"))).toBe(false);
    expect(readFileSync(join(fixture.deploy, "new-release-file.txt"), "utf8")).toBe("operator data\n");
  });

  it("refuses an ignored file that the target release would overwrite before stopping", () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.deploy, "new-release-ignored.txt"), "operator data\n");

    const result = runUpdate(fixture, ["0.4.0"]);

    expect(result.status).toBe(1);
    expect(result.output).toContain("untracked path");
    expect(dockerLog(fixture).some((line) => line.startsWith("docker stop"))).toBe(false);
    expect(readFileSync(join(fixture.deploy, "new-release-ignored.txt"), "utf8")).toBe("operator data\n");
  });

  it("refuses ignored descendants when the target release replaces a directory with a file", () => {
    const fixture = createFixture();
    const ignored = join(fixture.deploy, "directory", "operator-ignored.txt");
    writeFileSync(ignored, "operator data\n");

    const result = runUpdate(fixture, ["0.4.0"]);

    expect(result.status).toBe(1);
    expect(result.output).toContain("untracked path");
    expect(dockerLog(fixture).some((line) => line.startsWith("docker stop"))).toBe(false);
    expect(readFileSync(ignored, "utf8")).toBe("operator data\n");
  });

  it("refuses untracked descendants when the target release replaces a directory with a file", () => {
    const fixture = createFixture();
    const untracked = join(fixture.deploy, "directory", "operator-untracked.txt");
    writeFileSync(untracked, "operator data\n");

    const result = runUpdate(fixture, ["0.4.0"]);

    expect(result.status).toBe(1);
    expect(result.output).toContain("untracked path");
    expect(dockerLog(fixture).some((line) => line.startsWith("docker stop"))).toBe(false);
    expect(readFileSync(untracked, "utf8")).toBe("operator data\n");
  });

  it("aborts before image pulls when the target-tree conflict query fails", () => {
    const fixture = createFixture();
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    writeFileSync(join(fixture.bin, "git"), `#!/usr/bin/env bash
for arg; do
  if [[ "$arg" == "ls-files" ]]; then exit 42; fi
done
exec "${realGit}" "$@"
`);
    chmodSync(join(fixture.bin, "git"), 0o755);

    const result = runUpdate(fixture, ["0.4.0"]);

    expect(result.status).toBe(1);
    expect(result.output).toContain("Could not inspect the target release tree");
    expect(dockerLog(fixture).some((line) => line.startsWith("docker pull"))).toBe(false);
    expect(dockerLog(fixture).some((line) => line.startsWith("docker stop"))).toBe(false);
  });

  it("does not accept a healthy response when Docker reports the new orchestrator exited", () => {
    const fixture = createFixture();

    const result = runUpdate(fixture, ["0.4.0"], { FAKE_EXIT_ON_HEALTH_ONCE: "1" });

    expect(result.status).toBe(1);
    expect(readStatus(fixture)).toMatchObject({ state: "rolled_back" });
    expect(readStatus(fixture)["message"]).toContain("not running");
  });

  it("does not report rollback success when only an external health endpoint answers", () => {
    const fixture = createFixture();

    const result = runUpdate(fixture, ["0.4.0"], {
      FAKE_UNHEALTHY_VERSION: "0.4.0",
      FAKE_EXIT_ON_HEALTH_VERSION: "0.3.0",
    });

    expect(result.status).toBe(1);
    expect(readStatus(fixture)).toMatchObject({ state: "failed" });
    expect(readStatus(fixture)["message"]).toContain("Docker state: exited");
  });

  it("writes status outside DATA_DIR when it contains a planted symlink", () => {
    const fixture = createFixture();
    const secret = join(fixture.state, "host-secret");
    writeFileSync(secret, "host-only secret\n");
    symlinkSync(secret, join(fixture.deploy, "data", "update.status"));

    const result = runUpdate(fixture, ["0.4.0"]);

    expect(result.status, result.output).toBe(0);
    expect(readStatus(fixture)).toMatchObject({ state: "succeeded", to: "0.4.0" });
    expect(readFileSync(secret, "utf8")).toBe("host-only secret\n");
  });

  it("installs the marker outside DATA_DIR when it contains a planted symlink", () => {
    const fixture = createFixture();
    const secret = join(fixture.state, "host-secret");
    writeFileSync(secret, "host-only secret\n");
    symlinkSync(secret, join(fixture.deploy, "data", "updater.installed"));

    const result = runUpdate(fixture, ["--install-service"]);

    expect(result.status, result.output).toBe(0);
    expect(readFileSync(secret, "utf8")).toBe("host-only secret\n");
    expect(readFileSync(join(updateSharedDir(fixture), "updater.installed"), "utf8"))
      .toContain("unit=virtual-engineer-updater");
  });

  it("does not use a DATA_DIR lock symlink", () => {
    const fixture = createFixture();
    const secret = join(fixture.state, "host-secret");
    writeFileSync(secret, "host-only secret\n");
    symlinkSync(secret, join(fixture.deploy, "data", ".update.lock"));

    const result = runUpdate(fixture, ["0.4.0"]);

    expect(result.status, result.output).toBe(0);
    expect(readFileSync(secret, "utf8")).toBe("host-only secret\n");
  });

  it("refuses a symlinked host updater lock without opening its target", () => {
    const fixture = createFixture();
    const stateDir = updateStateDir(fixture);
    mkdirSync(stateDir, { recursive: true });
    const secret = join(fixture.state, "host-secret");
    writeFileSync(secret, "host-only secret\n");
    symlinkSync(secret, join(stateDir, ".update.lock"));

    const result = runUpdate(fixture, ["0.4.0"]);

    expect(result.status).toBe(1);
    expect(result.output).toContain("lock file must not be a symlink");
    expect(readFileSync(secret, "utf8")).toBe("host-only secret\n");
    expect(dockerLog(fixture).some((line) => line.startsWith("docker stop"))).toBe(false);
  });

  it("leaves the running orchestrator and its database alone when docker stop fails", () => {
    const fixture = createFixture();

    const result = runUpdate(fixture, ["0.4.0"], { FAKE_STOP_FAILS: "running" });

    expect(result.status).toBe(1);
    expect(readStatus(fixture)).toMatchObject({ state: "failed", from: "0.3.0", to: "0.4.0" });
    expect(readStatus(fixture)["message"]).toContain("Nothing was changed");
    expect(readFileSync(join(fixture.deploy, "data", "virtual-engineer.db"), "utf8")).toBe("original\n");
    const log = dockerLog(fixture);
    expect(log).not.toContain("docker rm -f ve-orchestrator");
    expect(log.some((line) => line.startsWith("start "))).toBe(false);
  });

  it("restarts the previous version on its live database when the orchestrator exits but docker stop fails", () => {
    const fixture = createFixture();

    const result = runUpdate(fixture, ["0.4.0"], { FAKE_STOP_FAILS: "exited" });

    expect(result.status).toBe(1);
    expect(readStatus(fixture)).toMatchObject({ state: "rolled_back", from: "0.3.0", to: "0.4.0" });
    expect(readStatus(fixture)["message"]).toContain("database was left untouched");
    expect(readFileSync(join(fixture.deploy, "data", "virtual-engineer.db"), "utf8")).toBe("original\n");
    expect(dockerLog(fixture).filter((line) => line.startsWith("start")).at(-1)).toBe("start 0.3.0");
  });

  it.skipIf(process.getuid?.() === 0)("keeps the live database when its backup is incomplete", () => {
    const fixture = createFixture();
    const wal = join(fixture.deploy, "data", "virtual-engineer.db-wal");
    writeFileSync(wal, "wal\n");
    chmodSync(wal, 0o000);

    const result = runUpdate(fixture, ["0.4.0"]);
    chmodSync(wal, 0o600);

    expect(result.status).toBe(1);
    expect(readStatus(fixture)).toMatchObject({ state: "rolled_back" });
    expect(readStatus(fixture)["message"]).toContain("Could not back up the database");
    expect(readFileSync(join(fixture.deploy, "data", "virtual-engineer.db"), "utf8")).toBe("original\n");
    expect(readFileSync(wal, "utf8")).toBe("wal\n");
  });
});
