import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runHelper(script: string, args: string[] = [], env?: NodeJS.ProcessEnv): string {
  return execFileSync("bash", ["-c", `source scripts/start-lib.sh; ${script}`, "test", ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    ...(env ? { env: { ...process.env, ...env } } : {}),
  }).trim();
}

function runDeployHelper(script: string, args: string[] = []): string {
  return execFileSync("bash", ["-c", `source deploy/k8s/deploy-lib.sh; ${script}`, "test", ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
  }).trim();
}

function createInstallerFixture(): { fixtureDir: string; argsFile: string } {
  const fixtureDir = mkdtempSync(join(tmpdir(), "ve-install-fixture-"));
  tempDirs.push(fixtureDir);
  const scriptsDir = join(fixtureDir, "scripts");
  const argsDir = mkdtempSync(join(tmpdir(), "ve-install-args-"));
  tempDirs.push(argsDir);
  const argsFile = join(argsDir, "start-args.txt");
  mkdirSync(scriptsDir, { recursive: true });
  writeFileSync(join(fixtureDir, ".env.example"), "ADMIN_AUTH_SECRET=\nLOG_LEVEL=info\n");
  writeFileSync(
    join(scriptsDir, "start.sh"),
    '#!/usr/bin/env bash\nprintf \'%s\' "$*" > "$VE_TEST_START_ARGS_FILE"\n',
  );
  chmodSync(join(scriptsDir, "start.sh"), 0o755);
  execFileSync("git", ["init", "--initial-branch=main"], { cwd: fixtureDir, encoding: "utf8" });
  execFileSync("git", ["config", "user.email", "tests@example.invalid"], { cwd: fixtureDir });
  execFileSync("git", ["config", "user.name", "Virtual Engineer Tests"], { cwd: fixtureDir });
  execFileSync("git", ["add", ".env.example", "scripts/start.sh"], { cwd: fixtureDir });
  execFileSync("git", ["commit", "-m", "fixture"], { cwd: fixtureDir, encoding: "utf8" });
  return { fixtureDir, argsFile };
}

function createFakeDockerBin(): string {
  const binDir = mkdtempSync(join(tmpdir(), "ve-install-bin-"));
  tempDirs.push(binDir);
  const dockerPath = join(binDir, "docker");
  writeFileSync(
    dockerPath,
    '#!/usr/bin/env bash\ncase "${1:-}" in\n  --version) printf "Docker version 99.0.0\\n" ;;\n  info) exit 0 ;;\n  *) exit 0 ;;\nesac\n',
  );
  chmodSync(dockerPath, 0o755);
  return binDir;
}

function runInstaller(
  cwd: string,
  fixtureDir: string,
  argsFile: string,
  args: string[] = [],
  expectedCommit?: string,
): string {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${createFakeDockerBin()}:${process.env["PATH"] ?? ""}`,
    VE_REPOSITORY_URL: fixtureDir,
    VE_ALLOW_CUSTOM_REPOSITORY: "true",
    VE_TEST_START_ARGS_FILE: argsFile,
  };
  if (expectedCommit) env["VE_EXPECTED_COMMIT"] = expectedCommit;
  return execFileSync("bash", [join(process.cwd(), "scripts/install.sh"), ...args], {
    cwd,
    encoding: "utf8",
    env,
  });
}

describe("install.sh bootstrap", () => {
  it("clones into ./virtual-engineer from a non-empty directory and delegates arguments", () => {
    const workDir = mkdtempSync(join(tmpdir(), "ve-install-"));
    tempDirs.push(workDir);
    writeFileSync(join(workDir, "unrelated.txt"), "keep me");
    const checkoutDir = join(workDir, "virtual-engineer");
    const { fixtureDir, argsFile } = createInstallerFixture();
    const expectedCommit = execFileSync("git", ["-C", fixtureDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    const firstOutput = runInstaller(workDir, fixtureDir, argsFile, ["--no-k3s-install"], expectedCommit);
    const envContent = readFileSync(join(checkoutDir, ".env"), "utf8");
    const secret = envContent.match(/^ADMIN_AUTH_SECRET=([a-f0-9]{64})$/m)?.[1];

    if (!secret) throw new Error("Expected generated ADMIN_AUTH_SECRET");
    expect(firstOutput).not.toContain(secret);
    expect(statSync(join(checkoutDir, ".env")).mode & 0o777).toBe(0o600);
    expect(readFileSync(argsFile, "utf8")).toBe("--no-k3s-install");
    expect(readFileSync(join(workDir, "unrelated.txt"), "utf8")).toBe("keep me");

    rmSync(fixtureDir, { recursive: true, force: true });
    const secondOutput = runInstaller(workDir, fixtureDir, argsFile, [], expectedCommit);
    const secondEnvContent = readFileSync(join(checkoutDir, ".env"), "utf8");

    expect(secondOutput).toContain("existing Virtual Engineer checkout");
    expect(secondEnvContent).toBe(envContent);
    expect(secondEnvContent.match(/^ADMIN_AUTH_SECRET=/gm)).toHaveLength(1);
  });

  it("reuses the current directory when it already is a Virtual Engineer checkout", () => {
    const workDir = mkdtempSync(join(tmpdir(), "ve-install-"));
    tempDirs.push(workDir);
    const checkoutDir = join(workDir, "virtual-engineer");
    const { fixtureDir, argsFile } = createInstallerFixture();
    const expectedCommit = execFileSync("git", ["-C", fixtureDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    runInstaller(workDir, fixtureDir, argsFile, [], expectedCommit);

    const output = runInstaller(checkoutDir, fixtureDir, argsFile, [], expectedCommit);

    expect(output).toContain("existing Virtual Engineer checkout");
    expect(existsSync(join(checkoutDir, "virtual-engineer"))).toBe(false);
  });

  it("refuses to clone when ./virtual-engineer exists and is not Virtual Engineer", () => {
    const workDir = mkdtempSync(join(tmpdir(), "ve-install-"));
    tempDirs.push(workDir);
    const checkoutDir = join(workDir, "virtual-engineer");
    mkdirSync(checkoutDir);
    writeFileSync(join(checkoutDir, "keep.txt"), "do not delete");
    const { fixtureDir, argsFile } = createInstallerFixture();
    const expectedCommit = execFileSync("git", ["-C", fixtureDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    expect(() => runInstaller(workDir, fixtureDir, argsFile, [], expectedCommit)).toThrow();
    expect(readFileSync(join(checkoutDir, "keep.txt"), "utf8")).toBe("do not delete");
  });

  it("documents a fixed installation directory without a directory option", () => {
    const workDir = mkdtempSync(join(tmpdir(), "ve-install-"));
    tempDirs.push(workDir);
    const { fixtureDir, argsFile } = createInstallerFixture();

    const usage = runInstaller(workDir, fixtureDir, argsFile, ["--help"]);

    expect(usage).toContain("virtual-engineer");
    expect(usage).not.toContain("--dir");
    expect(usage).not.toContain("VE_INSTALL_DIR");
  });
});

describe("start.sh agent engine selection", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function dataDir(files: Record<string, string> = {}): string {
    const dir = mkdtempSync(join(tmpdir(), "ve-engines-"));
    dirs.push(dir);
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    return dir;
  }
  const resolve = (dir: string, extra = ""): string =>
    runHelper('resolve_agent_engines "$1" "$2" | tr "\\n" " "', [dir, extra]).trim();

  it("installs only Copilot on a fresh instance", () => {
    expect(resolve(dataDir())).toBe("copilot");
  });

  it("keeps every engine for an upgraded instance without a saved selection", () => {
    expect(resolve(dataDir({ "virtual-engineer.db": "" }))).toBe("copilot claude aider goose codex gemini opencode cursor");
  });

  it("follows the admin selection and adds AGENT_ENGINES extras", () => {
    const dir = dataDir({ "virtual-engineer.db": "", "agent-engines.requested": "# saved\ncursor\nbogus\n" });
    expect(resolve(dir)).toBe("copilot cursor");
    expect(resolve(dir, "aider, goose")).toBe("copilot aider goose cursor");
    expect(resolve(dir, "all")).toBe("copilot claude aider goose codex gemini opencode cursor");
  });

  it("never drops an engine an agent integration still uses", () => {
    const dir = dataDir({ "agent-engines.requested": "copilot\n", "agent-engines.in-use": "# in use\ngoose\n" });
    expect(resolve(dir)).toBe("copilot goose");
  });

  it("records installed engines kept without a request as forced", () => {
    const dir = dataDir({ "agent-engines.requested": "copilot\ncodex\n" });
    runHelper('write_forced_agent_engines "$1" copilot goose codex', [dir]);
    expect(readFileSync(join(dir, "agent-engines.forced"), "utf8")).toMatch(/\ngoose\n$/u);
    const fresh = dataDir();
    runHelper('write_forced_agent_engines "$1" copilot goose', [fresh]);
    expect(readFileSync(join(fresh, "agent-engines.forced"), "utf8")).not.toContain("goose");
  });

  it("rejects unknown AGENT_ENGINES values", () => {
    expect(() => runHelper('resolve_agent_engines "$1" "$2"', [dataDir(), "nope"])).toThrow();
  });

  it("derives per-engine image names from the base image", () => {
    expect(runHelper('agent_engine_image "$1" "$2"', ["virtual-engineer-workspace:latest", "copilot"])).toBe("virtual-engineer-workspace:latest");
    expect(runHelper('agent_engine_image "$1" "$2"', ["virtual-engineer-workspace:latest", "aider"])).toBe("virtual-engineer-workspace-aider:latest");
    expect(runHelper('agent_engine_image "$1" "$2"', ["localhost:5000/ve", "codex"])).toBe("localhost:5000/ve-codex:latest");
  });

  it("reports installed engines for the orchestrator", () => {
    const dir = dataDir();
    runHelper('write_installed_agent_engines "$1" copilot goose', [dir]);
    expect(readFileSync(join(dir, "agent-engines.installed"), "utf8")).toMatch(/\ncopilot\ngoose\n$/u);
  });

  it("builds and prunes engine images in start.sh", () => {
    const script = readFileSync("scripts/start.sh", "utf8");
    expect(script).toContain('docker build -f Dockerfile.agent --target "$target" -t "$image" .');
    expect(script).toContain('write_installed_agent_engines "$DATA_DIR"');
    expect(script).toContain('write_forced_agent_engines "$DATA_DIR"');
    expect(script).toContain('docker image rm "$image"');
    expect(script).toContain('AGENT_BASE_IMAGE="${AGENT_CONTAINER_IMAGE:-virtual-engineer-workspace:latest}"');
    expect(script).toContain('if [[ "$AGENT_BASE_IMAGE" == *@* ]]; then');
  });
});

describe("start.sh helpers", () => {
  it.each([
    { value: "0.4.0", expected: "0.4.0" },
    { value: "v1.12.3", expected: "1.12.3" },
  ])("normalizes release version $value", ({ value, expected }) => {
    expect(runHelper('normalize_release_version "$1"', [value])).toBe(expected);
  });

  it.each(["", "latest", "1.2", "01.2.3", "1.2.3-rc.1", "1.2.3;id", "../1.2.3"])(
    "rejects a release version that is not an immutable X.Y.Z tag: '%s'",
    (value) => {
      expect(() => runHelper('normalize_release_version "$1" 2>/dev/null', [value])).toThrow();
    },
  );

  it.each([
    { present: true, pullFails: false, expected: ["image inspect repo/ve:1.0.0", "tag repo/ve:1.0.0 ve:latest"] },
    { present: false, pullFails: false, expected: ["image inspect repo/ve:1.0.0", "pull repo/ve:1.0.0", "tag repo/ve:1.0.0 ve:latest"] },
    { present: false, pullFails: true, expected: ["image inspect repo/ve:1.0.0", "pull repo/ve:1.0.0"] },
  ])("reuses a local release image and pulls only when missing (present=$present, pullFails=$pullFails)", ({ present, pullFails, expected }) => {
    const binDir = mkdtempSync(join(tmpdir(), "ve-start-bin-"));
    tempDirs.push(binDir);
    const logFile = join(binDir, "docker.log");
    writeFileSync(
      join(binDir, "docker"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${logFile}"
case "$1" in
  image) exit ${present ? 0 : 1} ;;
  pull) exit ${pullFails ? 1 : 0} ;;
esac
`,
    );
    chmodSync(join(binDir, "docker"), 0o755);
    const run = (): string => runHelper(
      'use_published_image repo/ve:1.0.0 ve:latest && printf ok',
      [],
      { PATH: `${binDir}:${process.env["PATH"] ?? ""}` },
    );

    if (pullFails) expect(run).toThrow();
    else expect(run()).toMatch(/ok$/);
    expect(readFileSync(logFile, "utf8").trim().split("\n")).toEqual(expected);
  });

  it.each([
    { value: "", expected: "2g" },
    { value: "512m", expected: "512m" },
    { value: "4g", expected: "4g" },
  ])("resolves a bounded review diff tmpfs size: '$value'", ({ value, expected }) => {
    expect(runHelper('normalize_review_diff_tmpfs_size "$1"', [value])).toBe(expected);
  });

  it.each(["0", "0m", "0g", "-1g", "unlimited", "2.5g", "2g,exec", "100%"])(
    "rejects an invalid review diff tmpfs size: %s",
    (value) => {
      expect(() => runHelper('normalize_review_diff_tmpfs_size "$1"', [value])).toThrow();
    },
  );

  it.each([
    { value: "", expected: "930" },
    { value: "0", expected: "30" },
    { value: "1500", expected: "32" },
    { value: "0900000", expected: "930" },
  ])("derives the orchestrator stop timeout from the drain window '$value'", ({ value, expected }) => {
    expect(runHelper('orchestrator_stop_timeout "$1"', [value])).toBe(expected);
  });

  it.each(["-1", "15m", "1e3"])("rejects an invalid drain window: %s", (value) => {
    expect(() => runHelper('orchestrator_stop_timeout "$1" 2>/dev/null', [value])).toThrow();
  });

  it.each([
    { clusterReady: "true", noNewPrivileges: "true", expected: "yes" },
    { clusterReady: "false", noNewPrivileges: "false", expected: "yes" },
    { clusterReady: "false", noNewPrivileges: "true", expected: "no" },
  ])("privilege preflight permits accessible cluster: $expected", ({ clusterReady, noNewPrivileges, expected }) => {
    const actual = runHelper(
      'if can_prepare_k3s "$1" "$2"; then printf yes; else printf no; fi',
      [clusterReady, noNewPrivileges],
    );
    expect(actual).toBe(expected);
  });

  it.each([
    { dockerId: "sha256:abc123", runtimeId: "sha256:abc123", expected: "yes" },
    { dockerId: "sha256:abc123", runtimeId: "docker-pullable://repo@sha256:abc123", expected: "yes" },
    { dockerId: "sha256:abc123", runtimeId: "sha256:def456", expected: "no" },
    { dockerId: "", runtimeId: "sha256:abc123", expected: "no" },
  ])("compares exact runtime image identity: $expected", ({ dockerId, runtimeId, expected }) => {
    const actual = runHelper(
      'if image_ids_match "$1" "$2"; then printf yes; else printf no; fi',
      [dockerId, runtimeId],
    );
    expect(actual).toBe(expected);
  });

  it("waits until the container log reports the expected line", () => {
    const binDir = mkdtempSync(join(tmpdir(), "ve-start-bin-"));
    tempDirs.push(binDir);
    const counterFile = join(binDir, "attempts");
    writeFileSync(
      join(binDir, "docker"),
      [
        "#!/usr/bin/env bash",
        `count=$(cat "${counterFile}" 2>/dev/null || true)`,
        'count=${count:-0}',
        `printf '%s' "$((count + 1))" > "${counterFile}"`,
        '[ "$count" -ge 1 ] && printf \'Server listening address=0.0.0.0:30808\\n\'',
        "exit 0",
      ].join("\n"),
    );
    chmodSync(join(binDir, "docker"), 0o755);
    const env = { PATH: `${binDir}:${process.env["PATH"] ?? ""}` };

    const found = runHelper(
      'if wait_for_container_log ve-openshell-gateway "Server listening" 5; then printf yes; else printf no; fi',
      [],
      env,
    );
    const missing = runHelper(
      'if wait_for_container_log ve-openshell-gateway "Compute driver connected" 2; then printf yes; else printf no; fi',
      [],
      env,
    );

    expect(found).toBe("yes");
    expect(missing).toBe("no");
  });

  it("consumes the full container log stream without hiding docker failures", () => {
    const binDir = mkdtempSync(join(tmpdir(), "ve-start-bin-"));
    tempDirs.push(binDir);
    writeFileSync(
      join(binDir, "docker"),
      [
        "#!/usr/bin/env bash",
        "printf 'Server listening address=0.0.0.0:30808\\n'",
        'if [[ "${VE_TEST_DOCKER_FAILURE:-}" == "true" ]]; then exit 42; fi',
        "trap 'exit 141' PIPE",
        "for ((line = 0; line < 10000; line++)); do",
        "  printf 'post-match log line %s padding padding padding\\n' \"$line\" || exit 141",
        "done",
      ].join("\n"),
    );
    chmodSync(join(binDir, "docker"), 0o755);
    const baseEnv = { PATH: `${binDir}:${process.env["PATH"] ?? ""}` };
    const script =
      'set -o pipefail; if wait_for_container_log ve-openshell-gateway "Server listening" 1; then printf yes; else printf no; fi';

    expect(runHelper(script, [], baseEnv)).toBe("yes");
    expect(runHelper(script, [], { ...baseEnv, VE_TEST_DOCKER_FAILURE: "true" })).toBe("no");
  });

  it("waits for a live process to open the expected TCP port", async () => {
    const server = spawn("node", [
      "-e",
      "const net=require('node:net');const s=net.createServer();s.listen(0,'127.0.0.1',()=>console.log(s.address().port));setTimeout(()=>{},10000)",
    ], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const port = await new Promise<string>((resolve, reject) => {
        server.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
        server.once("error", reject);
      });
      expect(runHelper(
        'if wait_for_tcp_listener "$1" 127.0.0.1 "$2" 5; then printf yes; else printf no; fi',
        [String(server.pid), port],
      )).toBe("yes");
    } finally {
      server.kill();
    }
  });

  it("waits for a TCP port without requiring access to the server process", async () => {
    const server = spawn("node", [
      "-e",
      "const net=require('node:net');const s=net.createServer();s.listen(0,'127.0.0.1',()=>console.log(s.address().port));setTimeout(()=>{},10000)",
    ], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const port = await new Promise<string>((resolve, reject) => {
        server.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
        server.once("error", reject);
      });
      expect(runHelper(
        'if wait_for_tcp_port 127.0.0.1 "$1" 5; then printf yes; else printf no; fi',
        [port],
      )).toBe("yes");
    } finally {
      server.kill();
    }
  });

  it("recognizes a kubectl process owned by the current workspace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ve-start-test-"));
    tempDirs.push(dir);
    const kubectlPath = join(dir, "kubectl");
    // A script keeps comm=kubectl; copying /bin/sleep breaks on multicall coreutils (uutils) that dispatch on argv[0].
    writeFileSync(kubectlPath, "#!/bin/sh\nsleep \"$1\" &\nwait\n");
    chmodSync(kubectlPath, 0o755);
    const process = spawn(kubectlPath, ["10"], { cwd: dir, stdio: "ignore", detached: true });
    await new Promise<void>((resolve, reject) => {
      process.once("spawn", resolve);
      process.once("error", reject);
    });

    try {
      expect(runHelper(
        'if is_managed_openshell_port_forward "$1" "$2"; then printf yes; else printf no; fi',
        [String(process.pid), dir],
      )).toBe("yes");
      expect(runHelper(
        'if is_managed_openshell_port_forward "$1" "$2"; then printf yes; else printf no; fi',
        [String(process.pid), `${dir}-other`],
      )).toBe("no");
    } finally {
      if (process.pid !== undefined) globalThis.process.kill(-process.pid);
    }
  });

  it.each([
    { issuer: "", secret: "", expected: "local" },
    { issuer: "https://id.example/realms/openshell", secret: "client-secret", expected: "external" },
  ])("selects $expected OIDC mode", ({ issuer, secret, expected }) => {
    expect(runHelper('oidc_mode "$1" "$2"', [issuer, secret])).toBe(expected);
  });

  it.each([
    { issuer: "https://id.example/realms/openshell", secret: "" },
    { issuer: "", secret: "client-secret" },
  ])("rejects partial external OIDC configuration", ({ issuer, secret }) => {
    expect(() => runHelper('oidc_mode "$1" "$2"', [issuer, secret])).toThrow();
  });

  it("creates a persistent owner-only local OIDC secret", () => {
    const dir = mkdtempSync(join(tmpdir(), "ve-start-test-"));
    tempDirs.push(dir);
    const secretFile = join(dir, "nested", "client-secret");

    const first = runHelper('load_or_create_secret "$1"', [secretFile]);
    const second = runHelper('load_or_create_secret "$1"', [secretFile]);
    const mode = runHelper('stat -c "%a" "$1"', [secretFile]);
    const bytes = runHelper('wc -c < "$1"', [secretFile]);

    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(second).toBe(first);
    expect(mode).toBe("600");
    expect(bytes.trim()).toBe("64");
  });

  it.each([
    {
      configuredDir: "/tmp/ve-state",
      xdgStateHome: "/tmp/xdg-state",
      homeDir: "/home/test",
      expected: "/tmp/ve-state",
    },
    {
      configuredDir: "",
      xdgStateHome: "/tmp/xdg-state",
      homeDir: "/home/test",
      expected: "/tmp/xdg-state/virtual-engineer",
    },
    {
      configuredDir: "",
      xdgStateHome: "",
      homeDir: "/home/test",
      expected: "/home/test/.local/state/virtual-engineer",
    },
  ])("resolves managed OpenShell state outside the checkout", ({ configuredDir, xdgStateHome, homeDir, expected }) => {
    expect(runHelper(
      'resolve_openshell_state_dir "$1" "$2" "$3"',
      [configuredDir, xdgStateHome, homeDir],
    )).toBe(expected);
  });

  it("refuses to resolve managed OpenShell state without a location outside the checkout", () => {
    expect(() => runHelper('resolve_openshell_state_dir "$1" "$2" "$3"', ["", "", ""])).toThrow();
  });

  it("refuses to migrate local OIDC secrets into a symlinked state directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "ve-start-test-"));
    tempDirs.push(dir);
    const legacyDir = join(dir, "legacy", "local-oidc");
    const elsewhere = join(dir, "elsewhere");
    const stateDir = join(dir, "state", "local-oidc");
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(elsewhere, { recursive: true });
    mkdirSync(join(dir, "state"), { recursive: true });
    symlinkSync(elsewhere, stateDir);
    writeFileSync(join(legacyDir, "client-secret"), "legacy-client-secret\n");

    expect(() => runHelper('migrate_local_oidc_state "$1" "$2"', [legacyDir, stateDir])).toThrow();
    expect(existsSync(join(elsewhere, "client-secret"))).toBe(false);
  });

  it("refuses to migrate local OIDC secrets over a non-regular target", () => {
    const dir = mkdtempSync(join(tmpdir(), "ve-start-test-"));
    tempDirs.push(dir);
    const legacyDir = join(dir, "legacy", "local-oidc");
    const stateDir = join(dir, "state", "local-oidc");
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(join(stateDir, "client-secret"), { recursive: true });
    writeFileSync(join(legacyDir, "client-secret"), "legacy-client-secret\n");

    expect(() => runHelper('migrate_local_oidc_state "$1" "$2"', [legacyDir, stateDir])).toThrow();
  });

  it("migrates legacy local OIDC secrets without overwriting newer state", () => {
    const dir = mkdtempSync(join(tmpdir(), "ve-start-test-"));
    tempDirs.push(dir);
    const legacyDir = join(dir, "legacy", "local-oidc");
    const stateDir = join(dir, "state", "local-oidc");
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(legacyDir, "client-secret"), "legacy-client-secret\n");
    writeFileSync(join(legacyDir, "admin-password"), "legacy-admin-password\n");
    writeFileSync(join(stateDir, "client-secret"), "new-client-secret\n");

    runHelper('migrate_local_oidc_state "$1" "$2"', [legacyDir, stateDir]);

    expect(readFileSync(join(stateDir, "client-secret"), "utf8")).toBe("new-client-secret\n");
    expect(readFileSync(join(stateDir, "admin-password"), "utf8")).toBe("legacy-admin-password\n");
    expect(statSync(join(stateDir, "admin-password")).mode & 0o777).toBe(0o600);
  });

  it("loads startup variables from a dotenv file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ve-start-test-"));
    tempDirs.push(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, [
      "OPENSHELL_OIDC_ISSUER=https://keycloak.example/realms/openshell",
      "OPENSHELL_OIDC_CLIENT_SECRET='literal secret value'",
      "",
    ].join("\n"));

    const actual = runHelper(
      'unset OPENSHELL_OIDC_ISSUER OPENSHELL_OIDC_CLIENT_SECRET; load_dotenv "$1"; printf "%s|%s" "$OPENSHELL_OIDC_ISSUER" "$OPENSHELL_OIDC_CLIENT_SECRET"',
      [envFile],
    );

    expect(actual).toBe("https://keycloak.example/realms/openshell|literal secret value");
  });

  it("does not override variables already exported by the caller", () => {
    const dir = mkdtempSync(join(tmpdir(), "ve-start-test-"));
    tempDirs.push(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, "OPENSHELL_OIDC_ISSUER=https://dotenv.example/realms/openshell\n");

    const actual = runHelper(
      'export OPENSHELL_OIDC_ISSUER=https://shell.example/realms/openshell; load_dotenv "$1"; printf "%s" "$OPENSHELL_OIDC_ISSUER"',
      [envFile],
    );

    expect(actual).toBe("https://shell.example/realms/openshell");
  });

  it("never evaluates dotenv values as shell code", () => {
    const dir = mkdtempSync(join(tmpdir(), "ve-start-test-"));
    tempDirs.push(dir);
    const envFile = join(dir, ".env");
    const marker = join(dir, "executed");
    writeFileSync(envFile, `OPENSHELL_OIDC_CLIENT_SECRET=$(touch ${marker})\n`);

    const actual = runHelper(
      'unset OPENSHELL_OIDC_CLIENT_SECRET; load_dotenv "$1"; printf "%s" "$OPENSHELL_OIDC_CLIENT_SECRET"',
      [envFile],
    );

    expect(actual).toBe(`$(touch ${marker})`);
    expect(() => readFileSync(marker)).toThrow();
  });

  it("hashes env contents and effective docker arguments deterministically", () => {
    const dir = mkdtempSync(join(tmpdir(), "ve-start-test-"));
    tempDirs.push(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, "ADMIN_API_PORT=3100\n");

    const first = runHelper('run_config_hash "$1" "${@:2}"', [envFile, "--network", "host"]);
    const unchanged = runHelper('run_config_hash "$1" "${@:2}"', [envFile, "--network", "host"]);
    writeFileSync(envFile, "ADMIN_API_PORT=3200\n");
    const envChanged = runHelper('run_config_hash "$1" "${@:2}"', [envFile, "--network", "host"]);
    const argsChanged = runHelper('run_config_hash "$1" "${@:2}"', [envFile, "--network", "bridge"]);

    expect(unchanged).toBe(first);
    expect(envChanged).not.toBe(first);
    expect(argsChanged).not.toBe(envChanged);
  });

  it("distinguishes a missing env file from an empty one", () => {
    const dir = mkdtempSync(join(tmpdir(), "ve-start-test-"));
    tempDirs.push(dir);
    const envFile = join(dir, ".env");
    const missing = runHelper('run_config_hash "$1"', [envFile]);
    writeFileSync(envFile, "");
    const empty = runHelper('run_config_hash "$1"', [envFile]);

    expect(missing).not.toBe(empty);
  });

  it.each([
    { name: "unchanged", expected: "yes", running: "true", runningImage: "sha256:new", latestImage: "sha256:new", marker: "cfg", current: "cfg" },
    { name: "changed env marker", expected: "no", running: "true", runningImage: "sha256:new", latestImage: "sha256:new", marker: "old", current: "cfg" },
    { name: "missing image", expected: "no", running: "true", runningImage: "", latestImage: "", marker: "cfg", current: "cfg" },
    { name: "stopped container", expected: "no", running: "false", runningImage: "sha256:new", latestImage: "sha256:new", marker: "cfg", current: "cfg" },
  ])("container reuse decision: $name", ({ expected, running, runningImage, latestImage, marker, current }) => {
    const actual = runHelper(
      'if should_reuse_container "$1" "$2" "$3" "$4" "$5"; then printf yes; else printf no; fi',
      [running, runningImage, latestImage, marker, current],
    );
    expect(actual).toBe(expected);
  });

  it.each([
    { input: "", expected: "docker" },
    { input: "docker", expected: "docker" },
    { input: "kubernetes", expected: "kubernetes" },
  ])("normalizes OpenShell compute driver $input to $expected", ({ input, expected }) => {
    expect(runHelper('normalize_openshell_compute_driver "$1"', [input])).toBe(expected);
  });

  it("rejects unsupported OpenShell compute drivers", () => {
    expect(() => runHelper('normalize_openshell_compute_driver "$1"', ["podman"])).toThrow();
  });

  it("writes an authenticated Docker-driver gateway configuration", () => {
    const dir = mkdtempSync(join(tmpdir(), "ve-start-test-"));
    tempDirs.push(dir);
    const configPath = join(dir, "gateway.toml");
    const supervisorImage = "ghcr.io/nvidia/openshell/supervisor:0.0.83@sha256:9f5c14d914731f84ce38e61cba4cec425a59f0aad4be0c0906342c68ba65a86f";

    runHelper(
      'write_docker_gateway_config "$1" "$2" "$3" "$4" "$5" "$6"',
      [
        configPath,
        "https://keycloak.example/realms/openshell",
        "virtual-engineer-workspace:latest",
        supervisorImage,
        "30808",
        "/var/lib/openshell/pki/jwt",
      ],
    );

    const config = readFileSync(configPath, "utf8");
    expect(config).toContain("[openshell]\nversion = 1");
    expect(config).toContain('bind_address = "0.0.0.0:30808"');
    expect(config).toContain('health_bind_address = "0.0.0.0:30809"');
    expect(config).toContain('compute_drivers = ["docker"]');
    expect(config).toContain("disable_tls = true");
    expect(config).toContain("[openshell.gateway.auth]");
    expect(config).toContain("allow_unauthenticated_users = false");
    expect(config).toContain("[openshell.gateway.oidc]");
    expect(config).toContain('issuer = "https://keycloak.example/realms/openshell"');
    expect(config).toContain('audience = "openshell-cli"');
    expect(config).toContain('roles_claim = "realm_access.roles"');
    expect(config).toContain('admin_role = "openshell-admin"');
    expect(config).toContain('user_role = "openshell-user"');
    expect(config).toContain('scopes_claim = ""');
    expect(config).toContain("[openshell.gateway.gateway_jwt]");
    expect(config).toContain('signing_key_path = "/var/lib/openshell/pki/jwt/signing.pem"');
    expect(config).toContain('public_key_path = "/var/lib/openshell/pki/jwt/public.pem"');
    expect(config).toContain('kid_path = "/var/lib/openshell/pki/jwt/kid"');
    expect(config).toContain('gateway_id = "virtual-engineer"');
    expect(config).toContain("ttl_secs = 7200");
    expect(config).toContain("[openshell.drivers.docker]");
    expect(config).not.toContain("socket_path");
    expect(config).toContain('default_image = "virtual-engineer-workspace:latest"');
    expect(config).toContain(`supervisor_image = "${supervisorImage}"`);
    expect(config).toContain('image_pull_policy = "IfNotPresent"');
    expect(config).toContain('sandbox_namespace = "virtual-engineer"');
    expect(config).toContain('grpc_endpoint = "http://host.openshell.internal:30808"');
    expect(config).toContain('network_name = "openshell-docker"');
    expect(config).toContain("enable_bind_mounts = false");
    expect(config).toContain("sandbox_pids_limit = 2048");
  });
});

describe("OpenShell deployment contract", () => {
  it("mounts updater status from host-only state as read-only", () => {
    const script = readFileSync("scripts/start.sh", "utf8");

    expect(script).toContain('UPDATER_STATE_DIR=$(resolve_updater_state_dir');
    expect(script).toContain("outside the container-writable data directory");
    expect(script).toContain('-v "$UPDATER_STATE_DIR/shared:/app/updater-state:ro,Z"');
    expect(script).toContain("-e VE_UPDATER_SHARED_DIR=/app/updater-state");
  });

  it("keeps review diffs in a configurable size-limited tmpfs", () => {
    const script = readFileSync("scripts/start.sh", "utf8");

    expect(script).toContain('REVIEW_DIFF_TMPFS_SIZE=$(normalize_review_diff_tmpfs_size "${REVIEW_DIFF_TMPFS_SIZE:-}")');
    expect(script).toContain('--tmpfs "/tmp/ve-review-diffs:rw,size=${REVIEW_DIFF_TMPFS_SIZE}"');
    expect(script.indexOf("REVIEW_DIFF_TMPFS_SIZE=$("))
      .toBeLessThan(script.indexOf('ensure_dir "$DATA_DIR"'));
    expect(script).toContain('run_config_hash "$ROOT_DIR/.env" "${DOCKER_RUN_ARGS[@]}"');
  });

  it("excludes runtime data from Docker build contexts", () => {
    const dockerignore = readFileSync(".dockerignore", "utf8");

    expect(dockerignore).toMatch(/^data\/$/m);
    expect(dockerignore).toMatch(/^node_modules\/$/m);
    expect(dockerignore).toMatch(/^dist\/$/m);
  });

  it("uses the OpenShell Docker driver by default and keeps Kubernetes opt-in", () => {
    const script = readFileSync("scripts/start.sh", "utf8");

    expect(script).toContain('OPENSHELL_COMPUTE_DRIVER=$(normalize_openshell_compute_driver');
    expect(script).toContain('if [[ "$OPENSHELL_COMPUTE_DRIVER" == "kubernetes" ]]');
    expect(script).toContain('write_docker_gateway_config');
    expect(script).toContain('OPENSHELL_GATEWAY_IMAGE="ghcr.io/nvidia/openshell/gateway:0.0.83@sha256:');
    expect(script).toContain('OPENSHELL_SUPERVISOR_IMAGE="ghcr.io/nvidia/openshell/supervisor:0.0.83@sha256:');
    expect(script).toContain('--name ve-openshell-gateway');
    expect(script).toContain('--security-opt label=disable');
    expect(script).toContain('-v /var/run/docker.sock:/var/run/docker.sock');
    expect(script).toContain('OPENSHELL_GATEWAY_PKI_DIR=');
    expect(script).toContain('generate-certs --output-dir "$OPENSHELL_GATEWAY_PKI_DIR"');
    expect(script.match(/stop_managed_openshell_port_forward/g)).toHaveLength(2);
    expect(script).toContain('OPENSHELL_GATEWAY_JWT_HASH=$(docker run --rm');
    expect(script).not.toContain('sha256sum "${OPENSHELL_GATEWAY_PKI_DIR}/jwt/public.pem"');
    expect(script).toContain("docker network inspect openshell-docker");
    expect(script).toContain("OPENSHELL_DOCKER_BRIDGE_IP=");
    expect(script).toContain('-p "${OPENSHELL_DOCKER_BRIDGE_IP}:${OPENSHELL_GW_LOCAL_PORT}:${OPENSHELL_GW_LOCAL_PORT}"');
  });

  it("gates gateway registration on a listening gateway and retries the status call", () => {
    const script = readFileSync("scripts/start.sh", "utf8");

    expect(script).toContain('wait_for_container_log ve-openshell-gateway "Server listening"');
    expect(script).toContain('[[ "$_gateway_up" != "true" ]]');
    expect(script).toContain("OpenShell Docker gateway OIDC authentication failed");
    expect(script).toContain("did not accept an authenticated connection");
    const registrationIdx = script.indexOf("OpenShell Docker gateway OIDC authentication failed");
    const statusIdx = script.indexOf("did not accept an authenticated connection");
    expect(registrationIdx).toBeGreaterThan(-1);
    expect(statusIdx).toBeGreaterThan(registrationIdx);
    expect(script).toContain('openshell status 2>&1)');
  });

  it("reclaims root-owned CLI config before creating the mTLS directory", () => {
    const script = readFileSync("scripts/start.sh", "utf8");

    expect(script).toContain('reclaim_root_owned_tree "${OPENSHELL_CONFIG_DIR}/openshell"');
    const reclaimIdx = script.indexOf('reclaim_root_owned_tree "${OPENSHELL_CONFIG_DIR}/openshell"');
    const installIdx = script.indexOf('install -d -m 0700 "$OPENSHELL_MTLS_DIR"');
    expect(reclaimIdx).toBeGreaterThan(-1);
    expect(installIdx).toBeGreaterThan(reclaimIdx);
  });

  it("detects a stale Kubernetes-mode Keycloak realm before registering the gateway", () => {
    const script = readFileSync("scripts/start.sh", "utf8");

    expect(script).toContain("its PVC-persisted realm predates that file");
    expect(script).toContain("kubectl delete deployment/ve-local-keycloak pvc/ve-local-keycloak-data");
  });

  it("provides a Docker-local Keycloak realm for the default driver", () => {
    const script = readFileSync("scripts/start.sh", "utf8");
    const realm = readFileSync("deploy/docker/keycloak-realm.json", "utf8");

    expect(script).toContain('--name ve-local-keycloak');
    expect(script).toContain('KC_HTTP_PORT=18081');
    expect(script).toContain('deploy/docker/keycloak-realm.json');
    expect(script).toContain('_keycloak_timeout="${KEYCLOAK_READY_TIMEOUT_SECONDS:-420}"');
    expect(script).toContain("Managed local Keycloak exited during startup");
    expect(realm).toContain('"clientId": "openshell-ci"');
    expect(realm).toContain('"serviceAccountsEnabled": true');
    expect(realm).toContain('"openshell-admin"');
    expect(realm).toContain('"openshell-user"');
  });

  it("keeps managed local OIDC state outside the replaceable checkout", () => {
    const script = readFileSync("scripts/start.sh", "utf8");
    const envExample = readFileSync(".env.example", "utf8");

    expect(script).toContain("resolve_openshell_state_dir");
    expect(script).not.toContain('"${HOME:-$ROOT_DIR}"');
    expect(script).toContain('LOCAL_OIDC_DIR="${OPENSHELL_STATE_DIR}/local-oidc"');
    expect(script).toContain('LEGACY_LOCAL_OIDC_DIR="${DATA_DIR}/local-oidc"');
    expect(script).toContain('migrate_local_oidc_state "$LEGACY_LOCAL_OIDC_DIR" "$LOCAL_OIDC_DIR"');
    expect(envExample).toContain("OPENSHELL_STATE_DIR=");
  });

  it("builds the agent image with the account required by OpenShell", () => {
    const dockerfile = readFileSync("Dockerfile.agent", "utf8");

    expect(dockerfile).toContain("groupadd --system sandbox");
    expect(dockerfile).toContain("useradd --system --gid sandbox");
    expect(dockerfile).toContain("--home-dir /sandbox");
    expect(dockerfile).toContain("npm install -g opencode-ai@1.18.16");
  });

  it("keeps the default agent image Copilot-only with opt-in engine targets", () => {
    const dockerfile = readFileSync("Dockerfile.agent", "utf8");

    for (const engine of ["claude", "aider", "goose", "codex", "gemini", "opencode", "cursor"]) {
      expect(dockerfile).toContain(`FROM base AS ${engine}`);
    }
    expect(dockerfile.trimEnd().split("\n").filter((line) => line.startsWith("FROM ")).at(-1)).toBe("FROM base AS workspace");
  });

  it("materializes the Cursor CLI outside root's home", () => {
    const dockerfile = readFileSync("Dockerfile.agent", "utf8");

    expect(dockerfile).toContain(
      "| tar --strip-components=1 -xzf - -C /usr/local/lib/cursor-agent"
    );
    expect(dockerfile).toContain(
      "ln -s ../lib/cursor-agent/cursor-agent /usr/local/bin/cursor-agent"
    );
    expect(dockerfile).not.toContain(
      "ln -s /root/.local/bin/cursor-agent /usr/local/bin/cursor-agent"
    );
  });

  it("provides an authenticated local Keycloak fallback", () => {
    const script = readFileSync("scripts/start.sh", "utf8");
    const manifest = readFileSync("deploy/k8s/17-keycloak-local.yaml", "utf8");

    expect(script).toContain('OIDC_MODE=$(oidc_mode "$OPENSHELL_OIDC_ISSUER" "${OPENSHELL_OIDC_CLIENT_SECRET:-}")');
    expect(script).toContain("deploy/k8s/17-keycloak-local.yaml");
    expect(script).toContain("export OPENSHELL_OIDC_CLIENT_SECRET");
    expect(script).toContain('--from-file="OPENSHELL_OIDC_CLIENT_SECRET=${LOCAL_OIDC_DIR}/client-secret"');
    expect(script).not.toContain('--from-literal="OPENSHELL_OIDC_CLIENT_SECRET=');
    expect(script).toContain("--add-host");
    expect(manifest).toContain("quay.io/keycloak/keycloak@sha256:");
    expect(manifest).not.toContain("allowUnauthenticatedUsers: true");
    expect(manifest).toContain('"serviceAccountsEnabled": true');
    expect(manifest).toContain('"openshell-admin"');
    expect(manifest).toContain('"openshell-user"');
    expect(manifest).not.toContain("REPLACE_ME");
  });

  it("copies shared test helpers before typechecking admin UI tests in the orchestrator builder", () => {
    const dockerfile = readFileSync("Dockerfile.orchestrator", "utf8");
    const compilePosition = dockerfile.indexOf("RUN npx tsc && npm run typecheck:ui && npm run build:ui");
    expect(compilePosition).toBeGreaterThan(0);
    for (const directory of ["admin-ui", "helpers"]) {
      const copyInstruction = `COPY tests/unit/${directory}/ ./tests/unit/${directory}/`;
      expect(dockerfile).toContain(copyInstruction);
      expect(dockerfile.indexOf(copyInstruction)).toBeLessThan(compilePosition);
    }
    expect(dockerfile).not.toContain("COPY --from=builder /app/tests");
  });

  it("pins OpenShell 0.0.83 and the verified Helm chart digest", () => {
    const script = readFileSync("scripts/start.sh", "utf8");
    const dockerfile = readFileSync("Dockerfile.orchestrator", "utf8");
    const values = readFileSync("deploy/k8s/openshell-gateway-values.yaml", "utf8");

    expect(script).toContain('OPENSHELL_VERSION="v0.0.83"');
    expect(script).not.toContain("--openshell-version");
    expect(script).not.toContain("${OPENSHELL_VERSION:-");
    expect(script).toContain("sha256:583bcd4eecf7a255c6201ba3b571b5207ee0f643630dfa4835e981e62c754cc7");
    expect(script).toContain('oci://ghcr.io/nvidia/openshell/helm-chart@${OPENSHELL_CHART_DIGEST}');
    expect(dockerfile).toContain("ARG OPENSHELL_VERSION=v0.0.83");
    expect(values).toContain("0.0.83@sha256:80e898dc9ad46e4f40b8b0e8648658d0e51b83f1c2071cf4983ac6d52b9c95d6");
    expect(values).toContain("0.0.83@sha256:9f5c14d914731f84ce38e61cba4cec425a59f0aad4be0c0906342c68ba65a86f");
  });

  it("includes UI test sources, helpers, and test configuration in the orchestrator image cache", () => {
    const script = readFileSync("scripts/start.sh", "utf8");
    const hashInputs = script.slice(script.indexOf("ORCH_HASH="), script.indexOf("ORCH_MARKER="));
    for (const input of ["tests/unit/admin-ui", "tests/unit/helpers", "tsconfig.admin-ui-tests.json"]) {
      expect(hashInputs).toContain(input);
    }
  });

  it("invalidates the orchestrator image cache when only the commit changes", () => {
    const script = readFileSync("scripts/start.sh", "utf8");
    const hashScript = script.slice(
      script.indexOf("# Skip the build when its inputs"),
      script.indexOf("ORCH_MARKER="),
    );
    const calculateHash = (commit: string): string => runHelper(
      `git() { printf '%s' "$VE_TEST_SHA"; }
       build_inputs_hash() { printf 'unchanged-sources'; }
       OPENSHELL_VERSION=v0.0.83
       OPENSHELL_INSTALLER_SHA256=unchanged-installer
       ${hashScript}
       printf '%s' "$ORCH_HASH"`,
      [],
      { VE_TEST_SHA: commit },
    );

    expect(calculateHash("abc1234")).toBe(calculateHash("abc1234"));
    expect(calculateHash("def5678")).not.toBe(calculateHash("abc1234"));
  });

  it("publishes release images under the names start.sh pulls, for every agent engine", () => {
    const bake = readFileSync("docker-bake.hcl", "utf8");
    const workflow = readFileSync(".github/workflows/publish-images.yml", "utf8");
    const release = readFileSync(".github/workflows/release-please.yml", "utf8");
    const catalog = runHelper('printf "%s " "${AGENT_ENGINE_CATALOG[@]}"').trim().split(" ");
    const orchestratorRepo = runHelper('printf "%s" "$DEFAULT_VE_IMAGE_REPO"');
    const agentRepo = runHelper('printf "%s" "$DEFAULT_VE_AGENT_IMAGE_REPO"');
    const registry = /variable "REGISTRY" \{\s*default = "([^"]+)"/.exec(bake)?.[1];
    const bakeEngines = /variable "AGENT_ENGINE_CATALOG" \{\s*default = (\[[^\]]*\])/.exec(bake)?.[1];

    expect(JSON.parse(bakeEngines ?? "[]")).toEqual(catalog);
    expect(bake).toContain('tags       = ["${REGISTRY}/virtual-engineer:${VERSION}"]');
    expect(`${registry}/virtual-engineer`).toBe(orchestratorRepo);
    expect(bake).toContain('tags       = ["${REGISTRY}/virtual-engineer-workspace:${agent_tag(engine)}"]');
    expect(`${registry}/virtual-engineer-workspace`).toBe(agentRepo);
    expect(bake).toContain('result = engine == "copilot" ? VERSION : "${VERSION}-${engine}"');
    expect(runHelper('published_agent_image "$1" 1.0.0 copilot', [agentRepo])).toBe(`${agentRepo}:1.0.0`);
    expect(runHelper('published_agent_image "$1" 1.0.0 claude', [agentRepo])).toBe(`${agentRepo}:1.0.0-claude`);
    expect(bake).toContain('INSTALL_OPENSHELL = "true"');
    expect(workflow).toContain("uses: docker/bake-action@v6");
    expect(workflow).toContain("source: .");
    expect(workflow).toContain("files: docker-bake.hcl");
    expect(release).toContain("uses: ./.github/workflows/publish-images.yml");
    expect(release).toContain("if: needs.release-please.outputs.release_created == 'true'");
  });

  it("adds the agent worker last in every agent image target", () => {
    const dockerfile = readFileSync("Dockerfile.agent", "utf8");
    const catalog = runHelper('printf "%s " "${AGENT_ENGINE_CATALOG[@]}"').trim().split(" ");
    const stages = new Map(
      dockerfile.split(/^(?=FROM )/m).map((stage) => {
        const instructions = stage.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("#"));
        return [/^FROM \S+ AS (\S+)/.exec(stage)?.[1] ?? "", instructions] as const;
      }),
    );

    for (const engine of catalog) {
      const target = engine === "copilot" ? "workspace" : engine;
      expect(stages.get(target)?.[0], target).toBe(`FROM base AS ${target}`);
      expect(stages.get(target)?.slice(-2), target).toEqual([
        "COPY --link --from=worker-deps /deps/ /",
        "COPY --link --from=worker-build /worker/ /",
      ]);
    }
    expect(stages.get("base")?.join("\n")).not.toContain("agent-worker");
    expect(stages.get("base")).toContain("COPY --from=code-tools /ve-tools/ /app/ve-tools/");
    expect(stages.get("code-tools")?.join("\n")).toContain("sha256sum -c -");
  });

  it("pulls instead of building in release-image mode", () => {
    const script = readFileSync("scripts/start.sh", "utf8");

    expect(script).toContain('if [[ -z "$VE_IMAGE_TAG" ]]; then\n    info "Building agent image ${image}..."');
    expect(script).toContain('use_published_image "${VE_IMAGE_REPO}:${VE_IMAGE_TAG}" virtual-engineer:latest');
  });

  it("reuses saved local images in rollback mode", () => {
    const script = readFileSync("scripts/start.sh", "utf8");

    expect(script).toContain('if [[ "${VE_ROLLBACK_REUSE_IMAGES:-}" == "1" ]]; then');
    expect(script).toContain("Saved rollback agent image ${image} is unavailable.");
    expect(script).toContain("Saved rollback orchestrator image virtual-engineer:latest is unavailable.");
    expect(script).toContain("Reusing saved rollback orchestrator image.");
  });

  it("stamps the orchestrator image with version, commit, and build date", () => {
    const script = readFileSync("scripts/start.sh", "utf8");
    const dockerfile = readFileSync("Dockerfile.orchestrator", "utf8");

    expect(script).toContain('ORCH_GIT_SHA=$(git rev-parse --short HEAD 2>/dev/null || true)');
    expect(script).toContain('--build-arg VE_GIT_SHA="$ORCH_GIT_SHA"');
    expect(script).toContain('--build-arg VE_BUILD_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"');
    expect(script).toContain("--build-arg VE_VERSION=");
    expect(dockerfile).toContain("COPY package.json ./");
    expect(dockerfile).toMatch(/ENV VE_GIT_SHA=\$\{VE_GIT_SHA\}/);
    expect(dockerfile).toContain('org.opencontainers.image.revision="${VE_GIT_SHA}"');
  });

  it("lets running agent cycles drain before changing the gateway or replacing the orchestrator", () => {
    const script = readFileSync("scripts/start.sh", "utf8");

    expect(script).toContain('--stop-timeout "$ORCH_STOP_TIMEOUT"');
    expect(script).toContain('ORCH_STOP_TIMEOUT=$(orchestrator_stop_timeout "$SHUTDOWN_DRAIN_TIMEOUT_MS")');
    expect(script).toContain('-e "SHUTDOWN_DRAIN_TIMEOUT_MS=${SHUTDOWN_DRAIN_TIMEOUT_MS}"');
    expect(script).toContain('docker stop --time "$ORCH_STOP_TIMEOUT" ve-orchestrator');
    expect(script).toMatch(/drain_orchestrator\n  info "Deploying OpenShell gateway via Helm/);
    expect(script).toMatch(/drain_orchestrator\nstop_managed_openshell_port_forward/);
    expect(script).toMatch(/else\n  drain_orchestrator\n  stop_managed_openshell_port_forward/);
    expect(script).toMatch(/drain_orchestrator\n  info "Removing existing ve-orchestrator container/);
  });

  it("fails closed with named-profile Keycloak OIDC", () => {
    const script = readFileSync("scripts/start.sh", "utf8");
    const values = readFileSync("deploy/k8s/openshell-gateway-values.yaml", "utf8");

    expect(values).toContain("allowUnauthenticatedUsers: false");
    expect(values).toContain("rolesClaim: realm_access.roles");
    expect(values).toContain("adminRole: openshell-admin");
    expect(values).toContain("userRole: openshell-user");
    expect(values).not.toContain("OPENSHELL_OIDC_CLIENT_SECRET");
    expect(script).toContain('OPENSHELL_GATEWAY_NAME="${OPENSHELL_GATEWAY_NAME:-virtual-engineer}"');
    expect(script).toContain("--oidc-issuer");
    expect(script).toContain("--oidc-client-id");
    expect(script).toContain("--oidc-audience");
    expect(script).toContain('-e "OPENSHELL_GATEWAY=${OPENSHELL_GATEWAY_NAME}"');
  });

  it("requires immutable GHCR image references for production", () => {
    const digest = "a".repeat(64);
    expect(runDeployHelper(
      'if require_ghcr_digest_ref "$1"; then printf yes; else printf no; fi',
      [`ghcr.io/example/virtual-engineer@sha256:${digest}`],
    )).toBe("yes");
    expect(runDeployHelper(
      'if require_ghcr_digest_ref "$1"; then printf yes; else printf no; fi',
      ["ghcr.io/example/virtual-engineer:latest"],
    )).toBe("no");
    expect(runDeployHelper(
      'if require_ghcr_digest_ref "$1"; then printf yes; else printf no; fi',
      [`registry.example.com/virtual-engineer@sha256:${digest}`],
    )).toBe("no");
  });

  it("mirrors the GHCR pull secret and pins both VE workloads", () => {
    const deployScript = readFileSync("deploy/k8s/deploy.sh", "utf8");

    expect(deployScript).toContain('for namespace in virtual-engineer ve-agents');
    expect(deployScript).toContain('server.sandboxImage=${VE_AGENT_IMAGE}');
    expect(deployScript).toContain('server.sandboxImagePullSecrets[0].name=${IMAGE_PULL_SECRET}');
    expect(deployScript).toContain('imagePullSecrets[0].name=${IMAGE_PULL_SECRET}');
    expect(deployScript).toContain('kubectl create secret generic openshell-client-tls');
    expect(deployScript).toContain('--namespace ve-agents');
    expect(deployScript).toContain('kubectl delete rolebinding ve-openshell-gateway role ve-agent-pod-manager');
    expect(deployScript).toContain('"*=${VE_ORCHESTRATOR_IMAGE}"');
    expect(deployScript).toContain('kubectl rollout restart deployment/virtual-engineer-orchestrator');
    expect(deployScript).toContain('kubectl rollout status deployment/virtual-engineer-orchestrator');
    expect(deployScript).not.toContain("REPLACE_ME");
  });

  it("allows OpenShell sandbox capabilities while auditing restricted violations", () => {
    const rbacManifest = readFileSync("deploy/k8s/15-rbac-openshell.yaml", "utf8");

    expect(rbacManifest).toContain("pod-security.kubernetes.io/enforce: privileged");
    expect(rbacManifest).toContain("pod-security.kubernetes.io/audit: restricted");
    expect(rbacManifest).toContain("pod-security.kubernetes.io/warn: restricted");
    expect(rbacManifest).not.toContain("pod-security.kubernetes.io/enforce: baseline");
  });
});

describe("reset-instance.sh", () => {
  it("parses quoted .env values without an invalid awk regex escape", () => {
    const script = readFileSync("scripts/reset-instance.sh", "utf8");

    expect(script).toContain('gsub(/^"|"$/, "", value)');
    expect(script).not.toContain('gsub(/^\\"|\\"$/, "", value)');

    const tmpDir = mkdtempSync(join(tmpdir(), "ve-reset-instance-"));
    tempDirs.push(tmpDir);
    const envFile = join(tmpDir, "test.env");
    writeFileSync(envFile, 'TEST_KEY = "hello world"\n');
    const result = execFileSync("awk", [
      "-F=", "-v", "key=TEST_KEY",
      `/^[[:space:]]*#/ { next }
       $1 ~ "^[[:space:]]*" key "[[:space:]]*$" {
         value = substr($0, index($0, "=") + 1)
         gsub(/^[[:space:]]+|[[:space:]]+$/, "", value)
         gsub(/^"|"$/, "", value)
         print value
         exit
       }`,
      envFile,
    ], { encoding: "utf8" });
    expect(result.trim()).toBe("hello world");
  });

  it("clears the agent engine selection next to the database", () => {
    const script = readFileSync("scripts/reset-instance.sh", "utf8");

    expect(script).toContain("for state_file in agent-engines.requested agent-engines.installed agent-engines.forced agent-engines.in-use; do");
    expect(script).toContain('remove_path "${DATA_STATE_DIR}/${state_file}"');
    expect(script).toContain('"${DATA_STATE_DIR}"/.agent-image-hash*');
    expect(script).toContain('if [[ -e "$marker" ]]; then');
  });

  it("resolves the same kubeconfig start.sh uses before uninstalling the Helm release", () => {
    const script = readFileSync("scripts/reset-instance.sh", "utf8");

    expect(script).toContain('K3S_KUBECONFIG="${ROOT_DIR}/data/kubeconfig"');
    expect(script).toContain('K3S_KUBECONFIG="/etc/rancher/k3s/k3s.yaml"');
    const dataKubeconfigIdx = script.indexOf('K3S_KUBECONFIG="${ROOT_DIR}/data/kubeconfig"');
    const helmStatusIdx = script.indexOf('"$HELM_BIN" status openshell');
    expect(dataKubeconfigIdx).toBeGreaterThan(-1);
    expect(helmStatusIdx).toBeGreaterThan(dataKubeconfigIdx);
  });
});