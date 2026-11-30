import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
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
import plugin from "../src/server/index.js";
import type {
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
    expect(remoteVerify.stderr).toContain("bb terminal run");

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
    expect(remoteVerifyMatchingHubPath.stderr).toContain("bb terminal run");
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
});
