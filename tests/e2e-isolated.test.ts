import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const BB_VERSION = "0.50.1";
const TOOLCHAIN_DIR_NAME = "toolchain-0.28.2-4.3.0-4.3.0-4.3.0";
const HEALTH_TIMEOUT_MS = 120_000;
const PLUGIN_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 15_000;
const POLL_MS = 500;

interface RuntimePaths {
  runtimeDir: string;
  bbAppEntry: string;
  bbCliEntry: string;
  toolchainCacheDir: string;
}

interface BbCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function reserveFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("Expected TCP address with port"));
        return;
      }
      server.close(() => resolvePort(address.port));
    });
  });
}

async function isHealthy(serverUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${serverUrl}/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { ok?: unknown };
    return body.ok === true;
  } catch {
    return false;
  }
}

async function removeDirectory(directory: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(directory, { force: true, recursive: true });
      return;
    } catch (error) {
      if (attempt === 19) throw error;
      await delay(250);
    }
  }
}

async function stopProcessTree(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise<void>((resolveExit) => {
    child.once("exit", () => resolveExit());
  });
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      exited,
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("bb-app did not exit on SIGTERM"));
        }, STOP_TIMEOUT_MS);
      }),
    ]);
  } catch {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
    await exited.catch(() => undefined);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function isValidRuntime(runtimeDir: string): Promise<boolean> {
  const pkgPath = path.join(
    runtimeDir,
    "node_modules",
    "bb-app",
    "package.json",
  );
  const bbAppEntry = path.join(
    runtimeDir,
    "node_modules",
    "bb-app",
    "dist",
    "bb-app.js",
  );
  const bbCliEntry = path.join(
    runtimeDir,
    "node_modules",
    "bb-app",
    "dist",
    "bb.js",
  );
  const serverEntry = path.join(
    runtimeDir,
    "node_modules",
    "bb-app",
    "server",
    "dist",
    "index.js",
  );
  if (
    !(await pathExists(pkgPath)) ||
    !(await pathExists(bbAppEntry)) ||
    !(await pathExists(bbCliEntry)) ||
    !(await pathExists(serverEntry))
  ) {
    return false;
  }
  try {
    const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as {
      version?: unknown;
    };
    return pkg.version === BB_VERSION;
  } catch {
    return false;
  }
}

async function ensureBbAppRuntime(): Promise<RuntimePaths> {
  const runtimeDir =
    process.env.BB_E2E_RUNTIME_DIR ??
    path.join(os.homedir(), ".cache", "bb-alliance-work-e2e-runtime");
  const toolchainCacheDir = path.join(
    runtimeDir,
    "plugins-toolchain",
    TOOLCHAIN_DIR_NAME,
  );
  if (!(await isValidRuntime(runtimeDir))) {
    await mkdir(path.dirname(runtimeDir), { recursive: true });
    const stagingDir = `${runtimeDir}.staging-${process.pid}-${Date.now()}`;
    await mkdir(stagingDir, { recursive: true });
    try {
      await execFileAsync(
        "npm",
        [
          "install",
          "--prefix",
          stagingDir,
          "--no-save",
          "--no-audit",
          "--no-fund",
          `bb-app@${BB_VERSION}`,
        ],
        {
          env: { ...process.env, BB_TELEMETRY: "false" },
          maxBuffer: 32 * 1024 * 1024,
          timeout: 300_000,
        },
      );
      if (await isValidRuntime(runtimeDir)) {
        await removeDirectory(stagingDir);
      } else {
        await removeDirectory(runtimeDir);
        await rename(stagingDir, runtimeDir);
      }
    } catch (error) {
      await removeDirectory(stagingDir);
      if (!(await isValidRuntime(runtimeDir))) {
        throw error;
      }
    }
  }
  return {
    runtimeDir,
    bbAppEntry: path.join(
      runtimeDir,
      "node_modules",
      "bb-app",
      "dist",
      "bb-app.js",
    ),
    bbCliEntry: path.join(
      runtimeDir,
      "node_modules",
      "bb-app",
      "dist",
      "bb.js",
    ),
    toolchainCacheDir,
  };
}

async function createIsolatedHome(
  tempRoot: string,
): Promise<Record<string, string>> {
  const home = path.join(tempRoot, "home");
  const envMap: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    CODEX_HOME: path.join(home, ".codex"),
    PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent"),
  };
  for (const dir of Object.values(envMap)) {
    await mkdir(dir, { recursive: true });
  }
  return envMap;
}

describe("isolated bb-app@0.50.1 server E2E", () => {
  let runtime: RuntimePaths;
  let tempRoot = "";
  let dataDir = "";
  let repoDir = "";
  let serverUrl = "";
  let daemonPort = 0;
  let homeEnv: Record<string, string> = {};
  let launcher: ChildProcess | null = null;
  let serverOutput = "";

  async function runBb(
    args: string[],
    extraEnv: Record<string, string> = {},
  ): Promise<BbCliResult> {
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [runtime.bbCliEntry, ...args],
        {
          env: {
            ...process.env,
            ...homeEnv,
            BB_DATA_DIR: dataDir,
            BB_HOST_DAEMON_PORT: String(daemonPort),
            BB_SERVER_URL: serverUrl,
            BB_TELEMETRY: "false",
            ...extraEnv,
          },
          maxBuffer: 16 * 1024 * 1024,
          timeout: 120_000,
        },
      );
      return { exitCode: 0, stdout, stderr };
    } catch (error) {
      const err = error as {
        code?: unknown;
        stdout?: unknown;
        stderr?: unknown;
        message?: string;
      };
      return {
        exitCode: typeof err.code === "number" ? err.code : 1,
        stdout: typeof err.stdout === "string" ? err.stdout : "",
        stderr:
          typeof err.stderr === "string"
            ? err.stderr
            : (err.message ?? "Command failed"),
      };
    }
  }

  async function waitForBuiltinPlugins(): Promise<void> {
    const expected = [
      "provider-claude-code",
      "provider-codex",
      "provider-pi",
      "environment-git-worktree",
      "environment-project-checkout",
    ];
    const deadline = Date.now() + PLUGIN_TIMEOUT_MS;
    let summary = "no output yet";
    while (Date.now() <= deadline) {
      const res = await runBb(["plugin", "list", "--json"]);
      if (res.exitCode === 0 && res.stdout.trim().length > 0) {
        const parsed = JSON.parse(res.stdout) as {
          plugins?: Array<{
            id: string;
            status: string;
            statusDetail?: string;
          }>;
        };
        const plugins = parsed.plugins ?? [];
        const byId = new Map(plugins.map((p) => [p.id, p]));
        const pending = expected.filter(
          (id) => byId.get(id)?.status !== "running",
        );
        if (pending.length === 0) return;
        summary = pending
          .map((id) => `${id}=${byId.get(id)?.status ?? "missing"}`)
          .join(", ");
      }
      await delay(POLL_MS);
    }
    throw new Error(
      `Timed out waiting for builtin plugins (${summary})\n${serverOutput}`,
    );
  }

  async function waitForLocalHost(): Promise<string> {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    while (Date.now() <= deadline) {
      const res = await runBb(["machine", "list", "--json"]);
      if (res.exitCode === 0 && res.stdout.trim().length > 0) {
        const hosts = JSON.parse(res.stdout) as Array<{
          id: string;
          status: string;
        }>;
        if (hosts.length === 1 && hosts[0]?.status === "connected") {
          return hosts[0].id;
        }
      }
      await delay(POLL_MS);
    }
    throw new Error(`Timed out waiting for local host\n${serverOutput}`);
  }

  beforeAll(async () => {
    runtime = await ensureBbAppRuntime();
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "bb-alliance-e2e-"));
    dataDir = path.join(tempRoot, "bb-data");
    repoDir = path.join(tempRoot, "sample-repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    homeEnv = await createIsolatedHome(tempRoot);

    if (await pathExists(runtime.toolchainCacheDir)) {
      const targetToolchain = path.join(dataDir, "plugins", TOOLCHAIN_DIR_NAME);
      await mkdir(path.dirname(targetToolchain), { recursive: true });
      await cp(runtime.toolchainCacheDir, targetToolchain, { recursive: true });
    }

    const serverPort = await reserveFreePort();
    daemonPort = await reserveFreePort();
    serverUrl = `http://127.0.0.1:${serverPort}`;

    launcher = spawn(
      process.execPath,
      [
        runtime.bbAppEntry,
        "--data-dir",
        dataDir,
        "--server-bind-host",
        "127.0.0.1",
        "--server-port",
        String(serverPort),
        "--host-daemon-port",
        String(daemonPort),
        "--no-in-app-updates",
        "--bundled",
      ],
      {
        detached: process.platform !== "win32",
        env: {
          ...process.env,
          ...homeEnv,
          BB_TELEMETRY: "false",
          NODE_ENV: "production",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    launcher.stdout?.on("data", (chunk: Buffer) => {
      serverOutput += chunk.toString("utf8");
    });
    launcher.stderr?.on("data", (chunk: Buffer) => {
      serverOutput += chunk.toString("utf8");
    });

    const healthDeadline = Date.now() + HEALTH_TIMEOUT_MS;
    while (!(await isHealthy(serverUrl))) {
      if (launcher.exitCode !== null) {
        throw new Error(
          `bb-app exited (${String(launcher.exitCode)}) before /health\n${serverOutput}`,
        );
      }
      if (Date.now() > healthDeadline) {
        throw new Error(`Timed out waiting for /health\n${serverOutput}`);
      }
      await delay(POLL_MS);
    }

    await waitForBuiltinPlugins();
    await waitForLocalHost();
  }, 360_000);

  afterAll(async () => {
    try {
      await stopProcessTree(launcher);
      if (serverUrl) {
        expect(await isHealthy(serverUrl)).toBe(false);
      }
    } finally {
      if (tempRoot) {
        await removeDirectory(tempRoot);
      }
    }
  }, 60_000);

  it("installs alliance-work plugin, registers CLI, skills, and RPC methods", async () => {
    const installRes = await runBb([
      "plugin",
      "install",
      REPO_ROOT,
      "--yes",
      "--json",
    ]);
    expect(installRes.exitCode, installRes.stderr).toBe(0);

    const dataToolchain = path.join(dataDir, "plugins", TOOLCHAIN_DIR_NAME);
    if (
      (await pathExists(dataToolchain)) &&
      !(await pathExists(runtime.toolchainCacheDir))
    ) {
      await mkdir(path.dirname(runtime.toolchainCacheDir), {
        recursive: true,
      });
      await cp(dataToolchain, runtime.toolchainCacheDir, { recursive: true });
    }

    const listRes = await runBb(["plugin", "list", "--json"]);
    expect(listRes.exitCode, listRes.stderr).toBe(0);
    const listJson = JSON.parse(listRes.stdout) as {
      plugins: Array<{
        id: string;
        enabled: boolean;
        status: string;
        cliCommand?: { name: string } | null;
        capabilities?: Array<{ kind: string; id: string }>;
      }>;
    };
    const alliance = listJson.plugins.find((p) => p.id === "alliance-work");
    expect(alliance).toBeDefined();
    expect(alliance?.enabled).toBe(true);
    expect(alliance?.status).toBe("running");
    expect(alliance?.cliCommand?.name).toBe("alliance");
    const skillNames = (alliance?.capabilities ?? [])
      .filter((c) => c.kind === "skill")
      .map((c) => c.id);
    expect(skillNames).toEqual(
      expect.arrayContaining([
        "alliance-test-audit",
        "alliance-blast-radius",
        "alliance-friction",
      ]),
    );

    const statusRes = await runBb(["alliance", "status", "--json"]);
    expect(statusRes.exitCode, statusRes.stderr).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as {
      ok: boolean;
      pluginId: string;
      bbTarget: string;
    };
    expect(statusJson.ok).toBe(true);
    expect(statusJson.pluginId).toBe("alliance-work");
    expect(statusJson.bbTarget).toBe("0.50.1");

    const rpcListRes = await runBb([
      "plugin",
      "rpc",
      "list",
      "alliance-work",
      "--json",
    ]);
    expect(rpcListRes.exitCode, rpcListRes.stderr).toBe(0);
    const rpcMethods = (
      JSON.parse(rpcListRes.stdout) as Array<{ method: string }>
    ).map((m) => m.method);
    expect(rpcMethods).toEqual(
      expect.arrayContaining([
        "status",
        "rooms.overview",
        "obligations.list",
        "alerts.ack",
        "fleet.status",
        "policy.audit",
        "threads.metadata",
      ]),
    );
  }, 180_000);

  it("audits and applies bb-plugins.json enable/disable policy and subagentsDisabled settings", async () => {
    const dryRun = await runBb(["alliance", "configure", "--json"]);
    expect(dryRun.exitCode, dryRun.stderr).toBe(0);
    const dryData = (
      JSON.parse(dryRun.stdout) as {
        ok: boolean;
        data: { drift: unknown[]; appliedChanges: string[] };
      }
    ).data;
    expect(dryData.drift.length).toBeGreaterThan(0);

    const applied = await runBb(["alliance", "configure", "--apply", "--json"]);
    expect(applied.exitCode, applied.stderr).toBe(0);
    const appliedData = (
      JSON.parse(applied.stdout) as {
        ok: boolean;
        data: { drift: unknown[]; appliedChanges: string[] };
      }
    ).data;
    expect(appliedData.drift).toEqual([]);
    expect(appliedData.appliedChanges.length).toBeGreaterThan(10);

    const policyConfig = JSON.parse(
      await readFile(path.join(REPO_ROOT, "config", "bb-plugins.json"), "utf8"),
    ) as {
      providerSettings: {
        "provider-claude-code": Record<string, boolean>;
        "provider-codex": Record<string, boolean>;
      };
      plugins: Array<{
        pluginId: string;
        category: "builtin" | "official";
        decision: "enable" | "disable";
      }>;
    };
    const builtins = policyConfig.plugins.filter(
      (p) => p.category === "builtin",
    );
    const officials = policyConfig.plugins.filter(
      (p) => p.category === "official",
    );
    expect(builtins).toHaveLength(41);
    expect(officials).toHaveLength(7);

    const listRes = await runBb(["plugin", "list", "--json"]);
    expect(listRes.exitCode, listRes.stderr).toBe(0);
    const byId = new Map(
      (
        JSON.parse(listRes.stdout) as {
          plugins: Array<{ id: string; enabled: boolean }>;
        }
      ).plugins.map((p) => [p.id, p]),
    );

    for (const entry of builtins) {
      const actual = byId.get(entry.pluginId);
      expect(
        actual,
        `${entry.pluginId} present in bb plugin list`,
      ).toBeDefined();
      expect(actual?.enabled, `${entry.pluginId} enabled`).toBe(
        entry.decision === "enable",
      );
    }

    for (const entry of officials) {
      const actual = byId.get(entry.pluginId);
      if (actual) {
        expect(actual.enabled, `${entry.pluginId} official disabled`).toBe(
          false,
        );
      }
    }

    const claudeCfg = await runBb([
      "plugin",
      "config",
      "provider-claude-code",
      "--json",
    ]);
    expect(claudeCfg.exitCode, claudeCfg.stderr).toBe(0);
    const claudeValues = (
      JSON.parse(claudeCfg.stdout) as { values: Record<string, unknown> }
    ).values;
    expect(claudeValues).toMatchObject(
      policyConfig.providerSettings["provider-claude-code"],
    );
    expect(claudeValues.subagentsDisabled).toBe(true);
    expect(claudeValues.workflowsDisabled).toBe(true);
    expect(claudeValues.memoryEnabled).toBe(false);

    const codexCfg = await runBb([
      "plugin",
      "config",
      "provider-codex",
      "--json",
    ]);
    expect(codexCfg.exitCode, codexCfg.stderr).toBe(0);
    const codexValues = (
      JSON.parse(codexCfg.stdout) as { values: Record<string, unknown> }
    ).values;
    expect(codexValues).toMatchObject(
      policyConfig.providerSettings["provider-codex"],
    );
    expect(codexValues.subagentsDisabled).toBe(true);
    expect(codexValues.memoryEnabled).toBe(false);

    const auditRpc = await runBb([
      "plugin",
      "rpc",
      "call",
      "alliance-work",
      "policy.audit",
      "--json",
    ]);
    expect(auditRpc.exitCode, auditRpc.stderr).toBe(0);
    const auditJson = JSON.parse(auditRpc.stdout) as { drift: unknown[] };
    expect(auditJson.drift).toEqual([]);
  }, 120_000);

  it("executes room, deferred threads, --worktree spawn, role-gate, verify, owner-gate accept, obligations, fleet, and RPC round-trips", async () => {
    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "e2e@example.com"], {
      cwd: repoDir,
    });
    await execFileAsync("git", ["config", "user.name", "E2E"], {
      cwd: repoDir,
    });
    await writeFile(path.join(repoDir, "README.md"), "# E2E Sample\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });

    const projRes = await runBb([
      "project",
      "create",
      "--name",
      "e2e-repo",
      "--root",
      repoDir,
      "--json",
    ]);
    expect(projRes.exitCode, projRes.stderr).toBe(0);
    const projectId = (JSON.parse(projRes.stdout) as { id: string }).id;

    const roomRes = await runBb([
      "alliance",
      "room",
      "create",
      "--id",
      "room-e2e",
      "--name",
      "E2E Room",
      "--cwd",
      repoDir,
      "--project",
      projectId,
      "--json",
    ]);
    expect(roomRes.exitCode, roomRes.stderr).toBe(0);

    const spawnThread = async (prompt: string) => {
      const res = await runBb([
        "thread",
        "spawn",
        "--project",
        projectId,
        "--provider",
        "claude-code",
        "--model",
        "claude-sonnet-4-6",
        "--send-at",
        "2099-01-01T00:00:00Z",
        "--prompt",
        prompt,
        "--json",
      ]);
      expect(res.exitCode, res.stderr).toBe(0);
      return (JSON.parse(res.stdout) as { id: string }).id;
    };

    const hqId = await spawnThread("hq stub");
    const supId = await spawnThread("supervisor stub");
    const peerId = await spawnThread("peer stub");

    const bindHq = await runBb([
      "alliance",
      "member",
      "bind",
      "--thread",
      hqId,
      "--role",
      "hq",
      "--room",
      "room-e2e",
      "--cwd",
      repoDir,
      "--json",
    ]);
    expect(bindHq.exitCode, bindHq.stderr).toBe(0);

    const bindSup = await runBb([
      "alliance",
      "member",
      "bind",
      "--thread",
      supId,
      "--role",
      "supervisor",
      "--room",
      "room-e2e",
      "--parent",
      hqId,
      "--cwd",
      repoDir,
      "--json",
    ]);
    expect(bindSup.exitCode, bindSup.stderr).toBe(0);

    const bindPeer = await runBb([
      "alliance",
      "member",
      "bind",
      "--thread",
      peerId,
      "--role",
      "peer",
      "--room",
      "room-e2e",
      "--parent",
      hqId,
      "--cwd",
      repoDir,
      "--json",
    ]);
    expect(bindPeer.exitCode, bindPeer.stderr).toBe(0);

    const illegalSpawn = await runBb(
      [
        "alliance",
        "spawn",
        "--role",
        "peer",
        "--project",
        projectId,
        "--prompt",
        "illegal supervisor spawn",
      ],
      { BB_THREAD_ID: supId },
    );
    expect(illegalSpawn.exitCode).not.toBe(0);
    expect(`${illegalSpawn.stdout}\n${illegalSpawn.stderr}`).toContain(
      "Supervisor creates zero threads",
    );

    const wtSpawn = await runBb(
      [
        "alliance",
        "spawn",
        "--role",
        "peer",
        "--project",
        projectId,
        "--room",
        "room-e2e",
        "--provider",
        "claude-code",
        "--model",
        "claude-sonnet-4-6",
        "--worktree",
        "--send-at",
        "2099-01-01T00:00:00Z",
        "--prompt",
        "worktree peer stub",
        "--json",
      ],
      { BB_THREAD_ID: hqId },
    );
    expect(wtSpawn.exitCode, wtSpawn.stderr).toBe(0);
    const wtData = (
      JSON.parse(wtSpawn.stdout) as {
        ok: boolean;
        data: {
          thread: { id: string };
          member: { id: string; hostId: string | null; isWorktree: boolean };
        };
      }
    ).data;
    expect(wtData.member.hostId).toBeTruthy();
    expect(wtData.member.isWorktree).toBe(true);

    const verifyRes = await runBb([
      "alliance",
      "verify",
      "--cwd",
      repoDir,
      "--thread",
      peerId,
      "--base",
      "main",
      "--scenario",
      "e2e-pass",
      "--json",
      "--",
      process.execPath,
      "-e",
      "process.exit(0)",
    ]);
    expect(verifyRes.exitCode, verifyRes.stderr).toBe(0);
    const verifyJson = JSON.parse(verifyRes.stdout) as {
      ok: boolean;
      path: string;
      report: {
        verdict: string;
        candidate: { digest: string; hostId?: string | null };
        contribution: { source: string };
      };
    };
    expect(verifyJson.ok).toBe(true);
    expect(verifyJson.report.verdict).toBe("PASS");
    expect(verifyJson.report.contribution.source).toBe("git");
    expect(verifyJson.report.candidate.hostId).toBeTruthy();
    const realDataDir = await realpath(dataDir);
    expect(verifyJson.path.startsWith(realDataDir)).toBe(true);
    expect(await pathExists(verifyJson.path)).toBe(true);
    expect(await pathExists(path.join(REPO_ROOT, "dist", "host.js"))).toBe(
      true,
    );
    expect(
      await pathExists(path.join(REPO_ROOT, "dist", "host.meta.json")),
    ).toBe(true);

    const peerAccept = await runBb(
      [
        "alliance",
        "accept",
        "--thread",
        peerId,
        "--report",
        verifyJson.path,
        "--json",
      ],
      { BB_THREAD_ID: peerId },
    );
    expect(peerAccept.exitCode).not.toBe(0);

    const supAccept = await runBb(
      [
        "alliance",
        "accept",
        "--thread",
        peerId,
        "--report",
        verifyJson.path,
        "--json",
      ],
      { BB_THREAD_ID: supId },
    );
    expect(supAccept.exitCode).not.toBe(0);

    const hqAccept = await runBb(
      [
        "alliance",
        "accept",
        "--thread",
        peerId,
        "--report",
        verifyJson.path,
        "--json",
      ],
      { BB_THREAD_ID: hqId },
    );
    expect(hqAccept.exitCode, hqAccept.stderr).toBe(0);
    const acceptData = (
      JSON.parse(hqAccept.stdout) as {
        ok: boolean;
        data: { decision: string; candidateDigest: string };
      }
    ).data;
    expect(acceptData.decision).toBe("accepted");
    expect(acceptData.candidateDigest).toBe(verifyJson.report.candidate.digest);

    const obAdd = await runBb([
      "alliance",
      "obligations",
      "add",
      "--key",
      "ob-e2e",
      "--room",
      "room-e2e",
      "--owner",
      hqId,
      "--next-action",
      "Complete E2E verification",
      "--authority",
      "Human",
      "--condition",
      "c1=Verify passed",
      "--json",
    ]);
    expect(obAdd.exitCode, obAdd.stderr).toBe(0);

    const obObs = await runBb([
      "alliance",
      "obligations",
      "observe",
      "--key",
      "ob-e2e",
      "--condition",
      "c1",
      "--valid-until",
      String(Date.now() + 3_600_000),
      "--evidence",
      verifyJson.path,
      "--revision",
      "1",
      "--json",
    ]);
    expect(obObs.exitCode, obObs.stderr).toBe(0);

    const obFulfill = await runBb([
      "alliance",
      "obligations",
      "fulfill",
      "--key",
      "ob-e2e",
      "--evidence",
      verifyJson.path,
      "--revision",
      "2",
      "--json",
    ]);
    expect(obFulfill.exitCode, obFulfill.stderr).toBe(0);

    const obList = await runBb([
      "alliance",
      "obligations",
      "list",
      "--room",
      "room-e2e",
      "--json",
    ]);
    expect(obList.exitCode, obList.stderr).toBe(0);
    const obs = (
      JSON.parse(obList.stdout) as {
        data: Array<{ key: string; state: string }>;
      }
    ).data;
    expect(obs.find((o) => o.key === "ob-e2e")?.state).toBe("fulfilled");

    const fleetCli = await runBb(["alliance", "fleet", "--json"]);
    expect(fleetCli.exitCode, fleetCli.stderr).toBe(0);
    const fleetData = (
      JSON.parse(fleetCli.stdout) as {
        data: {
          machines: Array<{ alias: string; bbName: string; status: string }>;
        };
      }
    ).data;
    expect(fleetData.machines.map((m) => m.alias)).toEqual(
      expect.arrayContaining(["hub", "macos-worker", "linux-worker", "laptop"]),
    );

    const tellDashFail = await runBb(["alliance", "tell", peerId, "-"], {
      BB_THREAD_ID: hqId,
    });
    expect(tellDashFail.exitCode).not.toBe(0);

    const tellFilePath = path.join(tempRoot, "tell-note.txt");
    await writeFile(tellFilePath, "Queued note from E2E", "utf8");
    const tellQueued = await runBb(
      [
        "alliance",
        "tell",
        peerId,
        "--file",
        tellFilePath,
        "--send-at",
        "2099-01-01T00:00:00Z",
        "--json",
      ],
      { BB_THREAD_ID: hqId },
    );
    expect(tellQueued.exitCode, tellQueued.stderr).toBe(0);
    const tellData = (
      JSON.parse(tellQueued.stdout) as {
        data: { mode: string; delivery: string };
      }
    ).data;
    expect(tellData.mode).toBe("queue-if-active");

    const hbSupFail = await runBb(["alliance", "heartbeat", "--every", "15"], {
      BB_THREAD_ID: supId,
    });
    expect(hbSupFail.exitCode).not.toBe(0);

    const hbOn = await runBb(
      ["alliance", "heartbeat", "--every", "15", "--hours", "2", "--json"],
      { BB_THREAD_ID: hqId },
    );
    expect(hbOn.exitCode, hbOn.stderr).toBe(0);

    const hbStatus = await runBb(["alliance", "heartbeat", "status", "--json"]);
    expect(hbStatus.exitCode, hbStatus.stderr).toBe(0);
    expect(
      (JSON.parse(hbStatus.stdout).data as Array<{ threadId: string }>).some(
        (h) => h.threadId === hqId,
      ),
    ).toBe(true);

    const hbOff = await runBb(["alliance", "heartbeat", "off", "--json"], {
      BB_THREAD_ID: hqId,
    });
    expect(hbOff.exitCode, hbOff.stderr).toBe(0);

    for (const method of [
      "status",
      "rooms.overview",
      "obligations.list",
      "fleet.status",
    ]) {
      const rpcRes = await runBb([
        "plugin",
        "rpc",
        "call",
        "alliance-work",
        method,
        "--json",
      ]);
      expect(rpcRes.exitCode, `${method}: ${rpcRes.stderr}`).toBe(0);
    }

    const metaInputPath = path.join(tempRoot, "threads-meta.json");
    await writeFile(
      metaInputPath,
      JSON.stringify({ keys: [peerId, "missing-id"] }),
      "utf8",
    );
    const metaRpc = await runBb([
      "plugin",
      "rpc",
      "call",
      "alliance-work",
      "threads.metadata",
      "--input-file",
      metaInputPath,
      "--json",
    ]);
    expect(metaRpc.exitCode, metaRpc.stderr).toBe(0);
    const metaJson = JSON.parse(metaRpc.stdout) as Record<
      string,
      { role: string; decision: string } | null
    >;
    expect(metaJson[peerId]?.role).toBe("peer");
    expect(metaJson[peerId]?.decision).toBe("accepted");
    expect(metaJson["missing-id"]).toBeNull();
  }, 180_000);
});
