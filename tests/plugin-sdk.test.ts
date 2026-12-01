import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  createFakePluginHost,
  makeHostResponse,
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import hostEntry from "../src/host/index.js";
import plugin from "../src/server/index.js";
import type {
  EvidenceReport,
  Member,
  MonitorSnapshot,
  ThreadRowSummary,
} from "../src/shared/contracts.js";

const execFileAsync = promisify(execFile);

const BUNDLED_SKILL_IDS = [
  "alliance-test-audit",
  "alliance-blast-radius",
  "alliance-friction",
];

describe("Alliance Work plugin SDK integration", () => {
  const disposers: Array<() => Promise<void>> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const fn = disposers.pop();
      if (fn) await fn();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("configures bare role skills & SLP instructions for Alliance threads and skips non-Alliance threads", async () => {
    const host = createFakePluginHost({
      pluginId: "alliance-work",
      agentSkillIds: BUNDLED_SKILL_IDS,
    });
    disposers.push(() => host.harness.dispose());
    await plugin(host.bb);

    const plainCtx = makePluginAgentConfigurationContext({
      thread: makeThreadResponse({ id: "plain-thread-1" }),
      pluginMetadata: {},
    });
    const plainRes =
      await host.harness.behavior.resolveAgentConfiguration(plainCtx);
    expect(plainRes.skills).toEqual([]);
    expect(plainRes.tools).toEqual([]);
    expect(plainRes.instructions).toBeNull();

    const lensCtx = makePluginAgentConfigurationContext({
      thread: makeThreadResponse({ id: "lens-thread-1" }),
      pluginMetadata: { role: "lens", roomId: "room-1" },
    });
    const lensRes =
      await host.harness.behavior.resolveAgentConfiguration(lensCtx);
    expect(lensRes.skills).toEqual([
      "alliance-test-audit",
      "alliance-blast-radius",
    ]);
    expect(lensRes.instructions).toContain("# Lens");
    expect(lensRes.instructions).not.toContain("# Operating contract");

    const leadCtx = makePluginAgentConfigurationContext({
      thread: makeThreadResponse({ id: "lead-thread-1" }),
      pluginMetadata: { role: "lead", roomId: "room-1" },
    });
    const leadRes =
      await host.harness.behavior.resolveAgentConfiguration(leadCtx);
    expect(leadRes.skills).toEqual([
      "alliance-test-audit",
      "alliance-blast-radius",
      "alliance-friction",
    ]);
    expect(leadRes.instructions).toContain("# Owner duties");
    expect(leadRes.instructions).toContain("# Model routing");
  });

  it("handles room, spawn, handback, obligations, alerts, and RPC overview end-to-end", async () => {
    const host = createFakePluginHost({
      pluginId: "alliance-work",
      agentSkillIds: BUNDLED_SKILL_IDS,
    });
    disposers.push(() => host.harness.dispose());
    await plugin(host.bb);

    host.harness.inspection.sdk.stub(
      "threads.spawn",
      async (args: { projectId: string; title?: string }) =>
        makeThreadResponse({
          id: "thread-lead-1",
          projectId: args.projectId,
          title: args.title ?? null,
          status: "idle",
        }),
    );
    host.harness.inspection.sdk.stub("threads.list", async () => [
      makeThreadResponse({
        id: "thread-lead-1",
        projectId: "proj-1",
        title: "Lead Lane",
        status: "idle",
      }),
    ]);
    host.harness.inspection.sdk.stub("hosts.list", async () => []);

    const roomCli = await host.harness.behavior.runCli([
      "room",
      "create",
      "--id",
      "room-1",
      "--name",
      "Main Room",
      "--cwd",
      "/workspace/repo",
      "--project",
      "proj-1",
      "--json",
    ]);
    expect(roomCli.exitCode).toBe(0);

    const spawnCli = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "lead",
      "--project",
      "proj-1",
      "--room",
      "room-1",
      "--prompt",
      "Lead this repo",
      "--title",
      "Lead Lane",
      "--json",
    ]);
    expect(spawnCli.exitCode).toBe(0);

    const spawnCall = host.harness.inspection.sdk.callsTo("threads.spawn")[0];
    expect(spawnCall?.[0]).toMatchObject({
      projectId: "proj-1",
      pluginMetadata: {
        role: "lead",
        roomId: "room-1",
      },
    });

    const handbackCli = await host.harness.behavior.runCli([
      "handback",
      "--thread",
      "thread-lead-1",
      "--phase",
      "review",
      "--reason",
      "Ready for inspection",
      "--json",
    ]);
    expect(handbackCli.exitCode).toBe(0);

    const obAdd = await host.harness.behavior.runCli([
      "obligations",
      "add",
      "--key",
      "ob-1",
      "--room",
      "room-1",
      "--owner",
      "thread-lead-1",
      "--next-action",
      "Verify release tag",
      "--authority",
      "Human",
      "--json",
    ]);
    expect(obAdd.exitCode).toBe(0);

    const overview = (await host.harness.behavior.callRpc(
      "rooms.overview",
      null,
    )) as MonitorSnapshot;
    expect(overview.rooms).toHaveLength(1);
    expect(overview.members).toHaveLength(1);
    expect(overview.members[0]?.id).toBe("thread-lead-1");
    expect(overview.members[0]?.handbackPhase).toBe("review");
    expect(overview.obligations).toHaveLength(1);

    const threadMeta = (await host.harness.behavior.callRpc(
      "threads.metadata",
      { keys: ["thread-lead-1", "other-thread"] },
    )) as Record<string, ThreadRowSummary | null>;
    expect(threadMeta["thread-lead-1"]?.role).toBe("lead");
    expect(threadMeta["other-thread"]).toBeNull();

    expect(
      host.harness.inspection.experimental_rpcInvalidations.some(
        (tags) =>
          Array.isArray(tags) &&
          tags.includes("alliance:thread:thread-lead-1") &&
          tags.includes("alliance:overview"),
      ),
    ).toBe(true);

    await host.harness.behavior.runSchedule("watcher");
  });

  it("supports --worktree spawn -> verify -> accept end-to-end and reconciles worktree cwd", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "bb-alliance-plugin-sdk-"),
    );
    tempDirs.push(root);

    const mainRepo = path.join(root, "main-repo");
    const worktreeDir = path.join(root, "managed-wt-1");
    const outDir = path.join(root, "evidence");
    await mkdir(mainRepo, { recursive: true });

    await execFileAsync("git", ["init", "-b", "main"], { cwd: mainRepo });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], {
      cwd: mainRepo,
    });
    await execFileAsync("git", ["config", "user.name", "Test"], {
      cwd: mainRepo,
    });
    await writeFile(path.join(mainRepo, "index.ts"), "export const v = 1;\n");
    await execFileAsync("git", ["add", "index.ts"], { cwd: mainRepo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: mainRepo });
    await execFileAsync(
      "git",
      ["worktree", "add", "-b", "feat/wt-1", worktreeDir],
      { cwd: mainRepo },
    );

    const realWorktreeDir = await realpath(worktreeDir);
    const host = createFakePluginHost({
      pluginId: "alliance-work",
      agentSkillIds: BUNDLED_SKILL_IDS,
    });
    disposers.push(() => host.harness.dispose());
    await plugin(host.bb);

    let spawnSeq = 0;
    host.harness.inspection.sdk.stub(
      "threads.spawn",
      async (args: { projectId: string }) => {
        spawnSeq += 1;
        const isLead = spawnSeq === 1;
        return makeThreadResponse({
          id: isLead ? "lead-main" : `peer-wt-${spawnSeq}`,
          projectId: args.projectId,
          environmentId: isLead ? "env-main" : "env-wt-1",
          status: "idle",
        });
      },
    );
    host.harness.inspection.sdk.stub(
      "environments.get",
      async ({ environmentId }) => ({
        id: environmentId,
        projectId: "proj-1",
        hostId: "host-1",
        name: environmentId,
        path: environmentId === "env-wt-1" ? realWorktreeDir : mainRepo,
        baseBranch: "main",
        branchName: environmentId === "env-wt-1" ? "feat/wt-1" : "main",
        defaultBranch: "main",
        workspaceProvisionType:
          environmentId === "env-wt-1" ? "managed-worktree" : "unmanaged",
        isWorktree: environmentId === "env-wt-1",
        isGitRepo: true,
        managed: environmentId === "env-wt-1",
        mergeBaseBranch: null,
        environmentProviderId: null,
        environmentProviderInstanceKey: null,
        environmentProviderSelection: null,
        hostLifecycle: "active",
        lifecycle: { phase: "active", retireAt: null, teardown: null },
        status: "ready",
        createdAt: 0,
        updatedAt: 0,
      }),
    );
    host.harness.inspection.sdk.stub(
      "threads.updatePluginMetadata",
      async () => ({
        threadId: "peer-wt-2",
        pluginId: "alliance-work",
        metadata: {},
      }),
    );

    const spawnLead = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "lead",
      "--project",
      "proj-1",
      "--cwd",
      mainRepo,
      "--prompt",
      "Lead main repo",
      "--json",
    ]);
    expect(spawnLead.exitCode).toBe(0);

    const spawnPeer = await host.harness.behavior.runCli(
      [
        "spawn",
        "--role",
        "peer",
        "--project",
        "proj-1",
        "--worktree",
        "--prompt",
        "Work in worktree",
        "--json",
      ],
      { threadId: "lead-main", cwd: mainRepo },
    );
    expect(spawnPeer.exitCode).toBe(0);
    const peerSpawnData = JSON.parse(spawnPeer.stdout).data as {
      member: Member;
    };
    expect(peerSpawnData.member.cwd).toBe(realWorktreeDir);
    expect(peerSpawnData.member.isWorktree).toBe(true);

    const verifyCli = await host.harness.behavior.runCli(
      [
        "verify",
        "--cwd",
        worktreeDir,
        "--out",
        outDir,
        "--scenario",
        "wt-pass",
        "--json",
        "--",
        process.execPath,
        "-e",
        "process.exit(0)",
      ],
      { threadId: "peer-wt-2", cwd: worktreeDir },
    );
    expect(verifyCli.exitCode).toBe(0);

    const acceptCli = await host.harness.behavior.runCli(
      ["accept", "--thread", "peer-wt-2", "--json"],
      { threadId: "lead-main" },
    );
    expect(acceptCli.exitCode).toBe(0);
    expect(JSON.parse(acceptCli.stdout).data.decision).toBe("accepted");

    const dispatchHook =
      host.harness.inspection.registrations.hooks["message.dispatch"];
    expect(dispatchHook).not.toBeNull();

    const spawnPeer2 = await host.harness.behavior.runCli(
      [
        "spawn",
        "--role",
        "peer",
        "--project",
        "proj-1",
        "--worktree",
        "--prompt",
        "Second worktree",
        "--json",
      ],
      { threadId: "lead-main", cwd: mainRepo },
    );
    expect(spawnPeer2.exitCode).toBe(0);
    const peer3Id = (JSON.parse(spawnPeer2.stdout).data as { member: Member })
      .member.id;

    const hookDecision = await dispatchHook?.(
      makeMessageDispatchHookContext({
        attempt: "start-turn",
        thread: makeThreadResponse({
          id: peer3Id,
          parentThreadId: "lead-main",
        }),
        environment: {
          id: "env-wt-3",
          projectId: "proj-1",
          hostId: "host-1",
          name: "env-wt-3",
          path: realWorktreeDir,
          baseBranch: "main",
          branchName: "feat/wt-1",
          defaultBranch: "main",
          workspaceProvisionType: "managed-worktree",
          isWorktree: true,
          isGitRepo: true,
          managed: true,
          mergeBaseBranch: null,
          environmentProviderId: null,
          environmentProviderInstanceKey: null,
          environmentProviderSelection: null,
          hostLifecycle: "active",
          lifecycle: { phase: "active", retireAt: null, teardown: null },
          status: "ready",
          createdAt: 0,
          updatedAt: 0,
        },
      }),
    );
    expect(hookDecision).toEqual({ action: "proceed" });

    const wt2Dir = path.join(root, "managed-wt-2");
    await execFileAsync("git", ["worktree", "add", "-b", "feat/wt-2", wt2Dir], {
      cwd: mainRepo,
    });
    const realWt2Dir = await realpath(wt2Dir);
    await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: makeThreadResponse({
          id: peer3Id,
          parentThreadId: "lead-main",
        }),
        pluginMetadata: { role: "peer", roomId: mainRepo },
        environment: {
          id: "env-wt-3",
          name: "env-wt-3",
          path: realWt2Dir,
          branchName: "feat/wt-2",
          workspaceProvisionType: "managed-worktree",
        },
      }),
    );
    const overviewAfterConfig = (await host.harness.behavior.callRpc(
      "rooms.overview",
      null,
    )) as MonitorSnapshot;
    expect(overviewAfterConfig.members.find((m) => m.id === peer3Id)?.cwd).toBe(
      realWt2Dir,
    );
  });

  it("blocks restricted callers from bypassing role-gate via --parent <hq-id> and forwards senderThreadId", async () => {
    const host = createFakePluginHost({
      pluginId: "alliance-work",
      agentSkillIds: BUNDLED_SKILL_IDS,
    });
    disposers.push(() => host.harness.dispose());
    await plugin(host.bb);

    let seq = 0;
    host.harness.inspection.sdk.stub(
      "threads.spawn",
      async (args: { projectId: string }) => {
        seq += 1;
        return makeThreadResponse({
          id: `thread-${seq}`,
          projectId: args.projectId,
          status: "idle",
        });
      },
    );

    const hqRes = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "hq",
      "--project",
      "proj-1",
      "--cwd",
      "/workspace/repo",
      "--prompt",
      "HQ",
      "--json",
    ]);
    expect(hqRes.exitCode).toBe(0);

    const supRes = await host.harness.behavior.runCli(
      [
        "spawn",
        "--role",
        "supervisor",
        "--project",
        "proj-1",
        "--cwd",
        "/workspace/repo",
        "--prompt",
        "Supervisor",
        "--json",
      ],
      { threadId: "thread-1" },
    );
    expect(supRes.exitCode).toBe(0);

    const leadRes = await host.harness.behavior.runCli(
      [
        "spawn",
        "--role",
        "lead",
        "--project",
        "proj-1",
        "--cwd",
        "/workspace/repo",
        "--prompt",
        "Lead",
        "--json",
      ],
      { threadId: "thread-1" },
    );
    expect(leadRes.exitCode).toBe(0);

    const peerRes = await host.harness.behavior.runCli(
      [
        "spawn",
        "--role",
        "peer",
        "--project",
        "proj-1",
        "--cwd",
        "/workspace/repo",
        "--prompt",
        "Peer",
        "--json",
      ],
      { threadId: "thread-3" },
    );
    expect(peerRes.exitCode).toBe(0);

    const lensRes = await host.harness.behavior.runCli(
      [
        "spawn",
        "--role",
        "lens",
        "--project",
        "proj-1",
        "--cwd",
        "/workspace/repo",
        "--prompt",
        "Lens",
        "--json",
      ],
      { threadId: "thread-3" },
    );
    expect(lensRes.exitCode).toBe(0);

    const lastAuthorizedSpawn = host.harness.inspection.sdk
      .callsTo("threads.spawn")
      .at(-1)?.[0] as { senderThreadId?: string };
    expect(lastAuthorizedSpawn.senderThreadId).toBe("thread-3");

    const spawnCallsBeforeBypass =
      host.harness.inspection.sdk.callsTo("threads.spawn").length;

    for (const callerId of ["thread-2", "thread-4", "thread-5"]) {
      const bypass = await host.harness.behavior.runCli(
        [
          "spawn",
          "--role",
          "peer",
          "--project",
          "proj-1",
          "--parent",
          "thread-1",
          "--worktree",
          "--prompt",
          "Bypass",
        ],
        { threadId: callerId },
      );
      expect(bypass.exitCode).toBe(1);
    }

    expect(host.harness.inspection.sdk.callsTo("threads.spawn").length).toBe(
      spawnCallsBeforeBypass,
    );
  });

  it("resolves hostId for --worktree, passes path:null for --machine without --cwd, and guards remote verify", async () => {
    const host = createFakePluginHost({
      pluginId: "alliance-work",
      agentSkillIds: BUNDLED_SKILL_IDS,
    });
    disposers.push(() => host.harness.dispose());
    await plugin(host.bb);

    host.harness.inspection.sdk.stub("system.config", async () => ({
      primaryHostId: "host-hub",
    }));
    host.harness.inspection.sdk.stub("hosts.list", async () => [
      makeHostResponse({
        id: "host-hub",
        name: "hub-linux",
        status: "connected",
      }),
      makeHostResponse({
        id: "host-mini",
        name: "macos-mini",
        status: "connected",
      }),
      makeHostResponse({
        id: "host-dead",
        name: "linux-worker",
        status: "disconnected",
        lifecycle: {
          phase: "destroyed",
          suspendedAt: null,
          message: null,
          pendingLog: "",
          teardown: null,
        },
      }),
    ]);

    let seq = 0;
    host.harness.inspection.sdk.stub(
      "threads.spawn",
      async (args: { projectId: string }) => {
        seq += 1;
        return makeThreadResponse({
          id: `t-${seq}`,
          projectId: args.projectId,
          environmentId: seq === 1 ? "env-wt" : "env-mini",
          status: "pending",
        });
      },
    );
    host.harness.inspection.sdk.stub(
      "environments.get",
      async ({ environmentId }) => ({
        id: environmentId,
        projectId: "proj-1",
        hostId: environmentId === "env-mini" ? "host-mini" : "host-hub",
        name: environmentId,
        path:
          environmentId === "env-mini"
            ? "/workspace/remote/nonexistent-remote-repo-xyz"
            : "/tmp/wt-1",
        baseBranch: "main",
        branchName: "main",
        defaultBranch: "main",
        workspaceProvisionType:
          environmentId === "env-wt" ? "managed-worktree" : "unmanaged",
        isWorktree: environmentId === "env-wt",
        isGitRepo: true,
        managed: environmentId === "env-wt",
        mergeBaseBranch: null,
        environmentProviderId: null,
        environmentProviderInstanceKey: null,
        environmentProviderSelection: null,
        hostLifecycle: "active",
        lifecycle: { phase: "active", retireAt: null, teardown: null },
        status: "ready",
        createdAt: 0,
        updatedAt: 0,
      }),
    );

    const wtRes = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "peer",
      "--project",
      "proj-1",
      "--worktree",
      "--prompt",
      "Worktree peer",
      "--send-at",
      "2099-01-01T00:00:00Z",
      "--json",
    ]);
    expect(wtRes.exitCode).toBe(0);
    const wtSpawnArgs = host.harness.inspection.sdk.callsTo(
      "threads.spawn",
    )[0]?.[0] as {
      environment?: { hostId?: string; workspace?: { type: string } };
      sendAt?: number;
    };
    expect(wtSpawnArgs.environment?.hostId).toBe("host-hub");
    expect(wtSpawnArgs.environment?.workspace?.type).toBe("managed-worktree");
    expect(wtSpawnArgs.sendAt).toBe(Date.parse("2099-01-01T00:00:00Z"));

    const miniRes = await host.harness.behavior.runCli(
      [
        "spawn",
        "--role",
        "lead",
        "--project",
        "proj-1",
        "--machine",
        "macos-worker",
        "--prompt",
        "Remote lead",
        "--json",
      ],
      { cwd: "/caller/local/path-should-not-leak" },
    );
    expect(miniRes.exitCode).toBe(0);
    const miniSpawnArgs = host.harness.inspection.sdk.callsTo(
      "threads.spawn",
    )[1]?.[0] as {
      environment?: {
        hostId?: string;
        workspace?: { type: string; path: string | null };
      };
    };
    expect(miniSpawnArgs.environment).toEqual({
      type: "host",
      hostId: "host-mini",
      workspace: { type: "unmanaged", path: null },
    });
    const miniMember = (JSON.parse(miniRes.stdout).data as { member: Member })
      .member;
    expect(miniMember.cwd).toBe(
      "/workspace/remote/nonexistent-remote-repo-xyz",
    );
    expect(miniMember.hostId).toBe("host-mini");

    const deadRes = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "lead",
      "--project",
      "proj-1",
      "--machine",
      "linux-worker",
      "--prompt",
      "Should fail",
    ]);
    expect(deadRes.exitCode).toBe(1);

    const remoteVerify = await host.harness.behavior.runCli(
      [
        "verify",
        "--thread",
        "t-2",
        "--cwd",
        "/workspace/remote/nonexistent-remote-repo-xyz",
        "--scenario",
        "remote-check",
        "--",
        process.execPath,
        "-e",
        "process.exit(0)",
      ],
      { threadId: "t-2" },
    );
    expect(remoteVerify.exitCode).toBe(1);
    expect(remoteVerify.stderr).toContain(
      "Remote verification on host host-mini failed",
    );

    const hubExistingDir = await mkdtemp(
      path.join(os.tmpdir(), "bb-alliance-hub-match-"),
    );
    tempDirs.push(hubExistingDir);
    const remoteVerifyMatchingHubPath = await host.harness.behavior.runCli(
      [
        "verify",
        "--thread",
        "t-2",
        "--cwd",
        hubExistingDir,
        "--scenario",
        "remote-check-same-path",
        "--",
        process.execPath,
        "-e",
        "process.exit(0)",
      ],
      { threadId: "t-2" },
    );
    expect(remoteVerifyMatchingHubPath.exitCode).toBe(1);
    expect(remoteVerifyMatchingHubPath.stderr).toContain(
      "Remote verification on host host-mini failed",
    );
  });

  it("rejects spawn --machine without --cwd or --worktree before threads.spawn when same-host room writer exists", async () => {
    const host = createFakePluginHost({
      pluginId: "alliance-work",
      agentSkillIds: BUNDLED_SKILL_IDS,
    });
    disposers.push(() => host.harness.dispose());
    await plugin(host.bb);

    host.harness.inspection.sdk.stub("system.config", async () => ({
      primaryHostId: "host-hub",
    }));
    host.harness.inspection.sdk.stub("hosts.list", async () => [
      makeHostResponse({
        id: "host-hub",
        name: "hub-linux",
        status: "connected",
      }),
      makeHostResponse({
        id: "host-mini",
        name: "macos-mini",
        status: "connected",
      }),
    ]);

    let seq = 0;
    host.harness.inspection.sdk.stub(
      "threads.spawn",
      async (args: {
        projectId: string;
        environment?: { hostId?: string; workspace?: { type?: string } };
      }) => {
        seq += 1;
        const hostId = args.environment?.hostId ?? "host-hub";
        const isWt = args.environment?.workspace?.type === "managed-worktree";
        return makeThreadResponse({
          id: `t-${seq}`,
          projectId: args.projectId,
          environmentId: `env-${seq}:${hostId}:${String(isWt)}`,
          status: "idle",
        });
      },
    );
    host.harness.inspection.sdk.stub(
      "environments.get",
      async ({ environmentId }: { environmentId: string }) => {
        const [, hostId, wtFlag] = environmentId.split(":");
        const isWt = wtFlag === "true";
        return {
          id: environmentId,
          projectId: "proj-1",
          hostId: hostId ?? "host-hub",
          name: environmentId,
          path: isWt
            ? "/workspace/remote/wt-repo"
            : "/workspace/remote/shared-repo",
          baseBranch: "main",
          branchName: "main",
          defaultBranch: "main",
          workspaceProvisionType: isWt ? "managed-worktree" : "unmanaged",
          isWorktree: isWt,
          isGitRepo: true,
          managed: isWt,
          mergeBaseBranch: null,
          environmentProviderId: null,
          environmentProviderInstanceKey: null,
          environmentProviderSelection: null,
          hostLifecycle: "active",
          lifecycle: { phase: "active", retireAt: null, teardown: null },
          status: "ready",
          createdAt: 0,
          updatedAt: 0,
        };
      },
    );

    const roomCli = await host.harness.behavior.runCli([
      "room",
      "create",
      "--id",
      "room-mini",
      "--name",
      "Mini Room",
      "--cwd",
      "/workspace/remote/shared-repo",
      "--project",
      "proj-1",
      "--json",
    ]);
    expect(roomCli.exitCode).toBe(0);

    const firstPeer = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "peer",
      "--project",
      "proj-1",
      "--room",
      "room-mini",
      "--machine",
      "macos-worker",
      "--prompt",
      "First peer on macos-worker",
      "--json",
    ]);
    expect(firstPeer.exitCode).toBe(0);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(
      1,
    );

    const secondPeerSameHost = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "peer",
      "--project",
      "proj-1",
      "--machine",
      "macos-worker",
      "--prompt",
      "Second peer on macos-worker without cwd or worktree",
    ]);
    expect(secondPeerSameHost.exitCode).toBe(1);
    expect(secondPeerSameHost.stderr).toContain("Concurrent writer collision");
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(
      1,
    );

    const peerOnHub = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "peer",
      "--project",
      "proj-1",
      "--room",
      "room-mini",
      "--machine",
      "hub",
      "--prompt",
      "Peer on hub",
      "--json",
    ]);
    expect(peerOnHub.exitCode).toBe(0);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(
      2,
    );

    const worktreePeerOnMini = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "peer",
      "--project",
      "proj-1",
      "--room",
      "room-mini",
      "--machine",
      "macos-worker",
      "--worktree",
      "--prompt",
      "Worktree peer on macos-worker",
      "--json",
    ]);
    expect(worktreePeerOnMini.exitCode).toBe(0);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(
      3,
    );
  });

  it("executes remote verify/accept via bb.host RPC, validates host binding, worktree fallback, files.read evidence, and remote lessons cache", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bb-alliance-multidev-"));
    tempDirs.push(root);
    const dataDir = path.join(root, "hub-data");
    const workerTempDir = path.join(root, "worker-tmp");
    const workerDataDir = path.join(root, "worker-data");
    const remoteRepoDir = path.join(root, "remote-repo");
    const remoteWtDir = path.join(root, "remote-repo-wt");
    const hubRepoDir = path.join(root, "hub-repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workerTempDir, { recursive: true });
    await mkdir(workerDataDir, { recursive: true });
    await mkdir(remoteRepoDir, { recursive: true });
    await mkdir(hubRepoDir, { recursive: true });

    const initRepo = async (dir: string, label: string) => {
      await execFileAsync("git", ["init", "-b", "main"], { cwd: dir });
      await execFileAsync("git", ["config", "user.email", "t@example.com"], {
        cwd: dir,
      });
      await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir });
      await writeFile(
        path.join(dir, "index.ts"),
        `export const x = "${label}";\n`,
        "utf8",
      );
      await writeFile(
        path.join(dir, "proof.txt"),
        `artifact-${label}\n`,
        "utf8",
      );
      await execFileAsync("git", ["add", "."], { cwd: dir });
      await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });
      return realpath(dir);
    };

    const realRemoteRepo = await initRepo(remoteRepoDir, "remote");
    const realHubRepo = await initRepo(hubRepoDir, "hub");
    await execFileAsync(
      "git",
      ["worktree", "add", "-b", "feat/remote-wt", remoteWtDir],
      { cwd: realRemoteRepo },
    );
    const realRemoteWt = await realpath(remoteWtDir);

    await mkdir(path.join(realRemoteRepo, ".alliance"), { recursive: true });
    await writeFile(
      path.join(realRemoteRepo, ".alliance", "lessons.md"),
      "HUB DECOY SHOULD NEVER BE READ",
      "utf8",
    );

    const hostRpcCalls: Array<{ hostId: string; method: string }> = [];
    const fileReadCalls: Array<{ hostId?: string; path: string }> = [];

    const host = createFakePluginHost({
      pluginId: "alliance-work",
      dataDir,
      agentSkillIds: BUNDLED_SKILL_IDS,
      experimental_callHostRpc: async (call) => {
        hostRpcCalls.push({ hostId: call.hostId, method: call.method });
        const ctrl = new AbortController();
        const rpcCtx = {
          signal: call.signal ?? ctrl.signal,
          lifecycle: { signal: ctrl.signal },
          experimental_paths: {
            tempDir: workerTempDir,
            dataDir: workerDataDir,
          },
          experimental_emitSignal: async () => undefined,
          experimental_watch: async () => ({ dispose: async () => undefined }),
          experimental_retainWorker: () => ({ dispose: async () => undefined }),
        };
        if (call.method === "verify") {
          return hostEntry.handlers.verify(
            call.input as Parameters<typeof hostEntry.handlers.verify>[0],
            rpcCtx,
          );
        }
        if (call.method === "captureCandidate") {
          return hostEntry.handlers.captureCandidate(
            call.input as Parameters<
              typeof hostEntry.handlers.captureCandidate
            >[0],
            rpcCtx,
          );
        }
        if (call.method === "inspectWorktree") {
          return hostEntry.handlers.inspectWorktree(
            call.input as Parameters<
              typeof hostEntry.handlers.inspectWorktree
            >[0],
            rpcCtx,
          );
        }
        throw new Error(`Unexpected host RPC method: ${call.method}`);
      },
    });
    disposers.push(() => host.harness.dispose());
    await plugin(host.bb);

    host.harness.inspection.sdk.stub("system.config", async () => ({
      primaryHostId: "host-hub",
    }));
    host.harness.inspection.sdk.stub("hosts.list", async () => [
      makeHostResponse({
        id: "host-hub",
        name: "hub-linux",
        status: "connected",
      }),
      makeHostResponse({
        id: "host-mini",
        name: "macos-mini",
        status: "connected",
      }),
    ]);

    const remoteLessonsPath = path.join(
      realRemoteRepo,
      ".alliance",
      "lessons.md",
    );
    host.harness.inspection.sdk.stub(
      "files.read",
      async (args: { hostId?: string; path: string }) => {
        fileReadCalls.push({ hostId: args.hostId, path: args.path });
        if (args.hostId === "host-mini" && args.path === remoteLessonsPath) {
          const content = "REMOTE MINI LESSON CONTENT";
          return {
            content,
            contentEncoding: "utf8" as const,
            path: args.path,
            sha256: createHash("sha256").update(content).digest("hex"),
            sizeBytes: Buffer.byteLength(content),
          };
        }
        const bytes = await readFile(args.path);
        return {
          content: bytes.toString("base64"),
          contentEncoding: "base64" as const,
          path: args.path,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          sizeBytes: bytes.length,
        };
      },
    );

    const envMap = new Map<
      string,
      { hostId: string; path: string; isWorktree: boolean }
    >();
    let seq = 0;
    host.harness.inspection.sdk.stub(
      "threads.spawn",
      async (args: {
        projectId: string;
        environment?: { hostId?: string; workspace?: { type?: string } };
      }) => {
        seq += 1;
        const targetHost = args.environment?.hostId ?? "host-hub";
        const isWt = args.environment?.workspace?.type === "managed-worktree";
        const envId = `env-${seq}`;
        envMap.set(envId, {
          hostId: targetHost,
          path: targetHost === "host-mini" ? realRemoteRepo : realHubRepo,
          isWorktree: isWt,
        });
        return makeThreadResponse({
          id: `t-${seq}`,
          projectId: args.projectId,
          environmentId: envId,
          status: "idle",
        });
      },
    );
    host.harness.inspection.sdk.stub(
      "environments.get",
      async ({ environmentId }: { environmentId: string }) => {
        const entry = envMap.get(environmentId) ?? {
          hostId: "host-hub",
          path: realHubRepo,
          isWorktree: false,
        };
        return {
          id: environmentId,
          projectId: "proj-md",
          hostId: entry.hostId,
          name: environmentId,
          path: entry.path,
          baseBranch: "main",
          branchName: "main",
          defaultBranch: "main",
          workspaceProvisionType: entry.isWorktree
            ? "managed-worktree"
            : "unmanaged",
          isWorktree: entry.isWorktree,
          isGitRepo: true,
          managed: entry.isWorktree,
          mergeBaseBranch: null,
          environmentProviderId: null,
          environmentProviderInstanceKey: null,
          environmentProviderSelection: null,
          hostLifecycle: "active",
          lifecycle: { phase: "active", retireAt: null, teardown: null },
          status: "ready",
          createdAt: 0,
          updatedAt: 0,
        };
      },
    );
    host.harness.inspection.sdk.stub(
      "threads.updatePluginMetadata",
      async () => ({
        threadId: "t-1",
        pluginId: "alliance-work",
        metadata: {},
      }),
    );

    const roomRes = await host.harness.behavior.runCli([
      "room",
      "create",
      "--id",
      "room-md",
      "--cwd",
      realRemoteRepo,
      "--machine",
      "macos-worker",
      "--project",
      "proj-md",
      "--json",
    ]);
    expect(roomRes.exitCode).toBe(0);

    const spawnRemotePeer = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "peer",
      "--project",
      "proj-md",
      "--room",
      "room-md",
      "--host",
      "macos-worker",
      "--cwd",
      realRemoteRepo,
      "--prompt",
      "Remote peer task",
      "--json",
    ]);
    expect(spawnRemotePeer.exitCode, spawnRemotePeer.stderr).toBe(0);
    const remotePeerId = (
      JSON.parse(spawnRemotePeer.stdout).data as { member: Member }
    ).member.id;

    const remoteConfig = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: makeThreadResponse({ id: remotePeerId }),
        pluginMetadata: { role: "peer", roomId: "room-md" },
        environment: {
          id: "env-1",
          name: "env-1",
          path: realRemoteRepo,
          workspaceProvisionType: "unmanaged",
        },
        host: { id: "host-mini", name: "macos-mini" },
      }),
    );
    expect(remoteConfig.instructions).toContain("REMOTE MINI LESSON CONTENT");
    expect(remoteConfig.instructions).not.toContain(
      "HUB DECOY SHOULD NEVER BE READ",
    );

    const remoteVerify = await host.harness.behavior.runCli(
      [
        "verify",
        "--thread",
        remotePeerId,
        "--artifact",
        "proof.txt",
        "--scenario",
        "remote-suite",
        "--json",
        "--",
        process.execPath,
        "-e",
        "console.log('remote-pass')",
      ],
      { cwd: realHubRepo },
    );
    expect(remoteVerify.exitCode, remoteVerify.stderr).toBe(0);
    const verifyPayload = JSON.parse(remoteVerify.stdout) as {
      ok: boolean;
      path: string;
      report: EvidenceReport;
    };
    expect(verifyPayload.ok).toBe(true);
    expect(verifyPayload.path.startsWith(await realpath(dataDir))).toBe(true);
    expect(verifyPayload.report.candidate.hostId).toBe("host-mini");
    expect(verifyPayload.report.artifacts).toHaveLength(2);
    expect(verifyPayload.report.artifacts[0]?.hostId).toBeUndefined();
    expect(verifyPayload.report.artifacts[1]?.hostId).toBe("host-mini");
    expect(hostRpcCalls).toContainEqual({
      hostId: "host-mini",
      method: "verify",
    });

    const spawnHubPeer = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "peer",
      "--project",
      "proj-md",
      "--room",
      "room-md",
      "--machine",
      "hub",
      "--cwd",
      realHubRepo,
      "--prompt",
      "Hub peer task",
      "--json",
    ]);
    expect(spawnHubPeer.exitCode, spawnHubPeer.stderr).toBe(0);
    const hubPeerId = (
      JSON.parse(spawnHubPeer.stdout).data as { member: Member }
    ).member.id;

    const crossHostReject = await host.harness.behavior.runCli([
      "accept",
      "--thread",
      hubPeerId,
      "--report",
      verifyPayload.path,
    ]);
    expect(crossHostReject.exitCode).toBe(1);
    expect(crossHostReject.stderr).toContain("Candidate host mismatch");

    const remoteAccept = await host.harness.behavior.runCli([
      "accept",
      "--thread",
      remotePeerId,
      "--json",
    ]);
    expect(remoteAccept.exitCode, remoteAccept.stderr).toBe(0);
    expect(hostRpcCalls).toContainEqual({
      hostId: "host-mini",
      method: "captureCandidate",
    });
    expect(
      fileReadCalls.some(
        (c) =>
          c.hostId === "host-mini" &&
          c.path === path.join(realRemoteRepo, "proof.txt"),
      ),
    ).toBe(true);

    await writeFile(
      path.join(realRemoteRepo, "index.ts"),
      "export const x = 'dirty';\n",
      "utf8",
    );
    const dirtyReject = await host.harness.behavior.runCli([
      "accept",
      "--thread",
      remotePeerId,
      "--report",
      verifyPayload.path,
    ]);
    expect(dirtyReject.exitCode).toBe(1);
    expect(dirtyReject.stderr).toContain(
      "Candidate changed after verification",
    );

    const spawnRemoteWt = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "peer",
      "--project",
      "proj-md",
      "--room",
      "room-md",
      "--machine",
      "macos-worker",
      "--worktree",
      "--prompt",
      "Remote worktree peer",
      "--json",
    ]);
    expect(spawnRemoteWt.exitCode, spawnRemoteWt.stderr).toBe(0);
    const remoteWtPeerId = (
      JSON.parse(spawnRemoteWt.stdout).data as { member: Member }
    ).member.id;

    const wtVerify = await host.harness.behavior.runCli([
      "verify",
      "--thread",
      remoteWtPeerId,
      "--cwd",
      realRemoteWt,
      "--scenario",
      "remote-wt-pass",
      "--json",
      "--",
      process.execPath,
      "-e",
      "process.exit(0)",
    ]);
    expect(wtVerify.exitCode, wtVerify.stderr).toBe(0);

    const wtAccept = await host.harness.behavior.runCli([
      "accept",
      "--thread",
      remoteWtPeerId,
      "--json",
    ]);
    expect(wtAccept.exitCode, wtAccept.stderr).toBe(0);
    expect(hostRpcCalls).toContainEqual({
      hostId: "host-mini",
      method: "inspectWorktree",
    });

    const obAdd = await host.harness.behavior.runCli([
      "obligations",
      "add",
      "--key",
      "ob-remote",
      "--room",
      "room-md",
      "--owner",
      remotePeerId,
      "--next-action",
      "Check remote proof",
      "--authority",
      "Human",
      "--condition",
      "c1=proof verified",
      "--json",
    ]);
    expect(obAdd.exitCode).toBe(0);

    const obObserve = await host.harness.behavior.runCli(
      [
        "obligations",
        "observe",
        "--key",
        "ob-remote",
        "--condition",
        "c1",
        "--valid-until",
        String(Date.now() + 3_600_000),
        "--evidence",
        "proof.txt",
        "--revision",
        "1",
        "--json",
      ],
      { threadId: remotePeerId, cwd: realRemoteRepo },
    );
    expect(obObserve.exitCode, obObserve.stderr).toBe(0);
    expect(
      fileReadCalls.filter(
        (c) =>
          c.hostId === "host-mini" &&
          c.path === path.join(realRemoteRepo, "proof.txt"),
      ).length,
    ).toBeGreaterThanOrEqual(2);

    const ownerTransfer = await host.harness.behavior.runCli([
      "member",
      "owner",
      "--thread",
      remotePeerId,
      "--owner",
      "human",
      "--revision",
      "1",
      "--host",
      "macos-worker",
      "--evidence",
      path.join(realRemoteRepo, "proof.txt"),
      "--json",
    ]);
    expect(ownerTransfer.exitCode, ownerTransfer.stderr).toBe(0);
  });

  it("resolves --worktree hostId from project.sources, rejects unresolvable hosts and ambiguous machine names", async () => {
    const host = createFakePluginHost({
      pluginId: "alliance-work",
      agentSkillIds: BUNDLED_SKILL_IDS,
    });
    disposers.push(() => host.harness.dispose());
    await plugin(host.bb);

    host.harness.inspection.sdk.stub("system.config", async () => ({
      primaryHostId: "host-hub",
    }));
    host.harness.inspection.sdk.stub("hosts.list", async () => [
      makeHostResponse({
        id: "host-hub",
        name: "hub-linux",
        status: "connected",
      }),
      makeHostResponse({
        id: "host-mini",
        name: "macos-mini",
        status: "connected",
      }),
      makeHostResponse({
        id: "host-dup-1",
        name: "dup-box",
        status: "connected",
      }),
      makeHostResponse({
        id: "host-dup-2",
        name: "dup-box",
        status: "connected",
      }),
    ]);
    host.harness.inspection.sdk.stub("projects.get", async ({ projectId }) => ({
      id: projectId,
      name: projectId,
      sources:
        projectId === "proj-remote-only"
          ? [
              {
                id: "src-mini",
                projectId,
                hostId: "host-mini",
                type: "local_path" as const,
                path: "/Users/dev/remote-only",
                isDefault: true,
                createdAt: 0,
                updatedAt: 0,
              },
            ]
          : [],
      createdAt: 0,
      updatedAt: 0,
      sortOrder: 0,
      defaultExecutionOptions: null,
      icon: null,
      color: null,
      isPersonal: false,
      setupScript: null,
      teardownScript: null,
    }));

    let seq = 0;
    host.harness.inspection.sdk.stub(
      "threads.spawn",
      async (args: {
        projectId: string;
        environment?: { hostId?: string };
      }) => {
        seq += 1;
        return makeThreadResponse({
          id: `t-${seq}`,
          projectId: args.projectId,
          environmentId: null,
          status: "idle",
        });
      },
    );

    const remoteOnlyWt = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "peer",
      "--project",
      "proj-remote-only",
      "--worktree",
      "--prompt",
      "Use remote-only project source host",
      "--json",
    ]);
    expect(remoteOnlyWt.exitCode, remoteOnlyWt.stderr).toBe(0);
    const firstCall = host.harness.inspection.sdk.callsTo(
      "threads.spawn",
    )[0]?.[0] as {
      environment?: { hostId?: string };
    };
    expect(firstCall.environment?.hostId).toBe("host-mini");

    const ambiguousRes = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "peer",
      "--project",
      "proj-remote-only",
      "--machine",
      "dup-box",
      "--prompt",
      "Should reject ambiguous name",
    ]);
    expect(ambiguousRes.exitCode).toBe(1);
    expect(ambiguousRes.stderr).toContain("Ambiguous machine name");

    const exactIdRes = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "peer",
      "--project",
      "proj-remote-only",
      "--machine",
      "host-dup-2",
      "--prompt",
      "Exact ID wins",
      "--json",
    ]);
    expect(exactIdRes.exitCode, exactIdRes.stderr).toBe(0);
    const secondCall = host.harness.inspection.sdk.callsTo(
      "threads.spawn",
    )[1]?.[0] as {
      environment?: { hostId?: string };
    };
    expect(secondCall.environment?.hostId).toBe("host-dup-2");

    host.harness.inspection.sdk.stub("system.config", async () => ({
      primaryHostId: null,
    }));
    host.harness.inspection.sdk.stub("hosts.list", async () => []);

    const noHostWt = await host.harness.behavior.runCli([
      "spawn",
      "--role",
      "peer",
      "--project",
      "proj-empty",
      "--worktree",
      "--prompt",
      "No host available",
    ]);
    expect(noHostWt.exitCode).toBe(1);
    expect(noHostWt.stderr).toContain(
      "Cannot resolve target host for --worktree",
    );
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(
      2,
    );
  });

  it("supports queue-safe tell with cross-host --file, rejects '-' trap, and manages opt-in heartbeat", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bb-alliance-tell-hb-"));
    tempDirs.push(root);
    const localMsgPath = path.join(root, "msg.txt");
    await writeFile(localMsgPath, "\uFEFFLocal feedback body\n", "utf8");

    const host = createFakePluginHost({
      pluginId: "alliance-work",
      agentSkillIds: BUNDLED_SKILL_IDS,
    });
    disposers.push(() => host.harness.dispose());
    await plugin(host.bb);

    host.harness.inspection.sdk.stub("system.config", async () => ({
      primaryHostId: "host-hub",
    }));
    host.harness.inspection.sdk.stub("hosts.list", async () => [
      makeHostResponse({
        id: "host-hub",
        name: "hub-linux",
        status: "connected",
      }),
      makeHostResponse({
        id: "host-mini",
        name: "macos-mini",
        status: "connected",
      }),
    ]);
    host.harness.inspection.sdk.stub(
      "files.read",
      async (args: { hostId?: string; path: string }) => {
        const content = `Remote message from ${args.hostId}:${args.path}`;
        return {
          content,
          contentEncoding: "utf8" as const,
          path: args.path,
          sha256: createHash("sha256").update(content).digest("hex"),
          sizeBytes: Buffer.byteLength(content),
        };
      },
    );

    const sendCalls: Array<{
      threadId: string;
      mode: string;
      text: string;
      senderThreadId?: string;
    }> = [];
    host.harness.inspection.sdk.stub(
      "threads.send",
      async (args: {
        threadId: string;
        mode: string;
        senderThreadId?: string;
        input: Array<{ type: string; text?: string }>;
      }) => {
        sendCalls.push({
          threadId: args.threadId,
          mode: args.mode,
          text: args.input[0]?.text ?? "",
          senderThreadId: args.senderThreadId,
        });
        return {
          ok: true as const,
          delivery: "queued" as const,
          queuedMessage: {
            id: "qm-1",
            threadId: args.threadId,
            content: [],
            createdAt: Date.now(),
            sendAt: null,
          },
        };
      },
    );
    host.harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, projectId: "proj-1", status: "idle" }),
    );
    host.harness.inspection.sdk.stub(
      "threads.updatePluginMetadata",
      async () => ({
        threadId: "lead-1",
        pluginId: "alliance-work",
        metadata: {},
      }),
    );

    const bindLead = await host.harness.behavior.runCli([
      "member",
      "bind",
      "--thread",
      "lead-1",
      "--role",
      "lead",
      "--cwd",
      root,
      "--json",
    ]);
    expect(bindLead.exitCode, bindLead.stderr).toBe(0);

    const bindPeer = await host.harness.behavior.runCli([
      "member",
      "bind",
      "--thread",
      "peer-1",
      "--role",
      "peer",
      "--parent",
      "lead-1",
      "--cwd",
      root,
      "--json",
    ]);
    expect(bindPeer.exitCode, bindPeer.stderr).toBe(0);

    const queueTell = await host.harness.behavior.runCli(
      ["tell", "peer-1", "Check", "the", "diff", "--json"],
      { threadId: "lead-1", cwd: root },
    );
    expect(queueTell.exitCode, queueTell.stderr).toBe(0);
    expect(sendCalls[0]).toEqual({
      threadId: "peer-1",
      mode: "queue-if-active",
      text: "Check the diff",
      senderThreadId: "lead-1",
    });

    const steerTell = await host.harness.behavior.runCli(
      ["tell", "peer-1", "--steer", "Stop", "loop", "--json"],
      { threadId: "lead-1", cwd: root },
    );
    expect(steerTell.exitCode, steerTell.stderr).toBe(0);
    expect(sendCalls[1]?.mode).toBe("steer-if-active");

    const dashTrap = await host.harness.behavior.runCli(
      ["tell", "peer-1", "-"],
      {
        threadId: "lead-1",
      },
    );
    expect(dashTrap.exitCode).toBe(1);
    expect(dashTrap.stderr).toContain("stdin '-' is not read");

    const bothTrap = await host.harness.behavior.runCli([
      "tell",
      "peer-1",
      "--file",
      localMsgPath,
      "inline",
    ]);
    expect(bothTrap.exitCode).toBe(1);

    const localFileTell = await host.harness.behavior.runCli(
      ["tell", "peer-1", "--file", localMsgPath, "--json"],
      { threadId: "lead-1", cwd: root },
    );
    expect(localFileTell.exitCode, localFileTell.stderr).toBe(0);
    expect(sendCalls[2]?.text).toBe("Local feedback body\n");

    const remoteFileTell = await host.harness.behavior.runCli(
      [
        "tell",
        "peer-1",
        "--host",
        "macos-worker",
        "--file",
        "/Users/dev/note.md",
        "--json",
      ],
      { threadId: "lead-1" },
    );
    expect(remoteFileTell.exitCode, remoteFileTell.stderr).toBe(0);
    expect(sendCalls[3]?.text).toBe(
      "Remote message from host-mini:/Users/dev/note.md",
    );

    const peerHbReject = await host.harness.behavior.runCli(
      ["heartbeat", "--every", "15"],
      { threadId: "peer-1" },
    );
    expect(peerHbReject.exitCode).toBe(1);
    expect(peerHbReject.stderr).toContain("only HQ or Lead");

    const fastHbReject = await host.harness.behavior.runCli(
      ["heartbeat", "--every", "1"],
      { threadId: "lead-1" },
    );
    expect(fastHbReject.exitCode).toBe(1);

    const leadHbOn = await host.harness.behavior.runCli(
      [
        "heartbeat",
        "--every",
        "15",
        "--hours",
        "2",
        "--max-ticks",
        "3",
        "--json",
      ],
      { threadId: "lead-1" },
    );
    expect(leadHbOn.exitCode, leadHbOn.stderr).toBe(0);

    const hbStatus = await host.harness.behavior.runCli([
      "heartbeat",
      "status",
      "--json",
    ]);
    expect(hbStatus.exitCode, hbStatus.stderr).toBe(0);
    const activeHbs = JSON.parse(hbStatus.stdout).data as Array<{
      threadId: string;
      everyMinutes: number;
      maxTicks: number;
      ticksSent: number;
    }>;
    expect(activeHbs).toHaveLength(1);
    expect(activeHbs[0]?.threadId).toBe("lead-1");
    expect(activeHbs[0]?.everyMinutes).toBe(15);
    expect(activeHbs[0]?.maxTicks).toBe(3);
    expect(activeHbs[0]?.ticksSent).toBe(0);

    const leadHbOff = await host.harness.behavior.runCli(
      ["heartbeat", "off", "--json"],
      { threadId: "lead-1" },
    );
    expect(leadHbOff.exitCode, leadHbOff.stderr).toBe(0);

    const hbAfterOff = await host.harness.behavior.runCli([
      "heartbeat",
      "status",
      "--json",
    ]);
    expect(JSON.parse(hbAfterOff.stdout).data).toEqual([]);
  });
});
