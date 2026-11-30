import {
  createFakePluginHost,
  makeHostResponse,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { runConfigure } from "../../src/server/configure.js";
import plugin from "../../src/server/index.js";
import {
  auditPluginPolicy,
  getPluginPolicy,
} from "../../src/shared/bb-plugins.js";
import {
  buildFleetStatus,
  formatFleetTable,
  resolveMachineName,
} from "../../src/shared/fleet.js";
import {
  activityState,
  projectMonitorMember,
  relativeTime,
} from "../../src/shared/monitor.js";
import type { FleetStatus, Member } from "../../src/shared/contracts.js";

describe("fleet, monitor & plugin policy configure", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const fn = disposers.pop();
      if (fn) await fn();
    }
  });

  it("resolves multi-machine fleet aliases and formats readiness table", () => {
    expect(resolveMachineName("macos-worker")).toBe("macos-mini");
    expect(resolveMachineName("LAPTOP")).toBe("macos-laptop");
    expect(resolveMachineName("hub")).toBe("hub-linux");
    expect(resolveMachineName("linux-worker")).toBe("linux-worker");

    const hosts = [
      makeHostResponse({
        id: "h-hub",
        name: "hub-linux",
        status: "connected",
      }),
      makeHostResponse({
        id: "h-mini",
        name: "macos-mini",
        status: "disconnected",
      }),
    ];
    const providerMap = new Map([
      [
        "h-hub",
        [
          { providerId: "codex", ready: true },
          { providerId: "claude-code", ready: true },
          { providerId: "pi", ready: true },
        ],
      ],
    ]);

    const status = buildFleetStatus(hosts, providerMap, undefined, 10_000);
    const hub = status.machines.find((m) => m.alias === "hub");
    const macosWorker = status.machines.find((m) => m.alias === "macos-worker");
    const linuxWorker = status.machines.find((m) => m.alias === "linux-worker");

    expect(hub?.status).toBe("connected");
    expect(hub?.missingProviders).toEqual([]);
    expect(macosWorker?.status).toBe("disconnected");
    expect(linuxWorker?.status).toBe("unknown");

    const table = formatFleetTable(status);
    expect(table).toContain("hub (hub-linux)");
    expect(table).toContain("macos-worker (macos-mini)");
  });

  it("projects Monitor activity states and relative times deterministically", () => {
    expect(activityState({ archivedAt: 123 }).label).toBe("Archived");
    expect(activityState({ pendingInteractionCount: 1 }).label).toBe(
      "Permission",
    );
    expect(activityState({ status: "error" }).label).toBe("Error");
    expect(activityState({ status: "active" }).label).toBe("Working");
    expect(activityState({ status: "starting" }).label).toBe("Starting");
    expect(activityState({ status: "idle" }).label).toBe("Idle");
    expect(activityState({ status: "mystery" }).label).toBe("Unavailable");

    expect(relativeTime(100_000, 105_000)).toBe("5s");
    expect(relativeTime(100_000, 220_000)).toBe("2m");
    expect(relativeTime(null, 220_000)).toBe("—");

    const baseMember: Member = {
      id: "peer-u1",
      roomId: "room-1",
      role: "peer",
      parentId: "lead-1",
      ownerId: "lead-1",
      ownershipRevision: 1,
      cwd: "/repo",
      isWorktree: false,
      environmentId: null,
      hostId: null,
      providerId: "codex",
      model: null,
      briefPath: null,
      handbackPhase: "active",
      handbackReason: null,
      decision: "open",
      decisionScope: null,
      decisionBy: null,
      decisionAt: null,
      decisionEvidence: null,
      candidateDigest: null,
      lastOutcome: null,
      lastTurnEndedAt: null,
      activeTurnStartedAt: null,
      pendingInteractionCount: 0,
      pendingInteractionSince: null,
      errorCount: 0,
      lastError: null,
      quiescentAlerts: 0,
      lastQuiescentAlertAt: null,
      needsHumanSince: null,
      needsHumanReason: null,
      archivedAt: null,
      createdAt: 1000,
      updatedAt: 1000,
    };

    expect(
      projectMonitorMember(baseMember, undefined, "Missing Live", 0, 0)
        .monitorState,
    ).toBe("Unavailable");
    expect(
      projectMonitorMember(
        { ...baseMember, archivedAt: 2000 },
        undefined,
        "Archived",
        0,
        0,
      ).monitorState,
    ).toBe("Archived");
  });

  it("audits and applies config/bb-plugins.json enable/disable and provider settings", async () => {
    const policy = getPluginPolicy();
    const state = new Map<string, boolean>(
      policy.plugins.map((p) => [p.pluginId, p.defaultEnabled]),
    );
    const settingsState: Record<string, Record<string, unknown>> = {
      "provider-claude-code": {
        subagentsDisabled: false,
        workflowsDisabled: false,
        memoryEnabled: true,
      },
      "provider-codex": {
        subagentsDisabled: false,
        memoryEnabled: true,
      },
    };

    const initialAudit = auditPluginPolicy(
      [...state.entries()].map(([pluginId, enabled]) => ({
        pluginId,
        enabled,
      })),
      settingsState,
    );
    expect(initialAudit.drift.length).toBeGreaterThan(10);

    const host = createFakePluginHost({ pluginId: "alliance-work" });
    disposers.push(() => host.harness.dispose());

    host.harness.inspection.sdk.stub("plugins.list", async () => ({
      plugins: [...state.entries()].map(([id, enabled]) => ({
        id,
        name: id,
        version: "0.50.1",
        enabled,
        builtin: true,
        source: "builtin" as const,
        description: null,
        status: enabled ? ("running" as const) : ("disabled" as const),
        error: null,
        needsConfigurationMessage: null,
        hasApp: false,
        hasServer: true,
        capabilities: [],
        skills: [],
        settingsCount: 0,
        cliCommandCount: 0,
        rpcMethodCount: 0,
        schedules: [],
        services: [],
      })),
    }));
    host.harness.inspection.sdk.stub("plugins.enable", async ({ pluginId }) => {
      state.set(pluginId, true);
      return { id: pluginId, enabled: true };
    });
    host.harness.inspection.sdk.stub(
      "plugins.disable",
      async ({ pluginId }) => {
        state.set(pluginId, false);
        return { id: pluginId, enabled: false };
      },
    );
    host.harness.inspection.sdk.stub(
      "plugins.getSettings",
      async ({ pluginId }) => ({
        ok: true,
        pluginId,
        schema: {},
        values: settingsState[pluginId] ?? {},
      }),
    );
    host.harness.inspection.sdk.stub(
      "plugins.updateSettings",
      async ({ pluginId, values }) => {
        settingsState[pluginId] = {
          ...(settingsState[pluginId] ?? {}),
          ...(values as Record<string, unknown>),
        };
        return {
          ok: true,
          pluginId,
          schema: {},
          values: settingsState[pluginId] ?? {},
        };
      },
    );

    const dryRun = await runConfigure(host.bb, { apply: false });
    expect(dryRun.appliedChanges).toEqual([]);
    expect(dryRun.drift.length).toBeGreaterThan(10);

    const applied = await runConfigure(host.bb, { apply: true });
    expect(applied.drift).toEqual([]);
    expect(applied.appliedChanges.length).toBeGreaterThan(10);
    expect(settingsState["provider-claude-code"]?.subagentsDisabled).toBe(true);
    expect(settingsState["provider-codex"]?.subagentsDisabled).toBe(true);
  });

  it("refreshes provider settings when a disabled provider plugin is newly enabled by configure --apply", async () => {
    const policy = getPluginPolicy();
    const state = new Map<string, boolean>(
      policy.plugins.map((p) => [
        p.pluginId,
        p.pluginId === "provider-claude-code" ? false : p.decision === "enable",
      ]),
    );
    const settingsState: Record<string, Record<string, unknown>> = {
      "provider-claude-code": {
        subagentsDisabled: false,
        workflowsDisabled: false,
        memoryEnabled: true,
      },
      "provider-codex": {
        subagentsDisabled: true,
        memoryEnabled: false,
      },
    };

    const host = createFakePluginHost({ pluginId: "alliance-work" });
    disposers.push(() => host.harness.dispose());

    host.harness.inspection.sdk.stub("plugins.list", async () => ({
      plugins: [...state.entries()].map(([id, enabled]) => ({
        id,
        name: id,
        version: "0.50.1",
        enabled,
        builtin: true,
        source: "builtin" as const,
        description: null,
        status: enabled ? ("running" as const) : ("disabled" as const),
        error: null,
        needsConfigurationMessage: null,
        hasApp: false,
        hasServer: true,
        capabilities: [],
        skills: [],
        settingsCount: 0,
        cliCommandCount: 0,
        rpcMethodCount: 0,
        schedules: [],
        services: [],
      })),
    }));
    host.harness.inspection.sdk.stub("plugins.enable", async ({ pluginId }) => {
      state.set(pluginId, true);
      return { id: pluginId, enabled: true };
    });
    host.harness.inspection.sdk.stub(
      "plugins.disable",
      async ({ pluginId }) => {
        state.set(pluginId, false);
        return { id: pluginId, enabled: false };
      },
    );
    host.harness.inspection.sdk.stub(
      "plugins.getSettings",
      async ({ pluginId }) => {
        if (!state.get(pluginId)) {
          throw new Error(`Plugin ${pluginId} is not loaded`);
        }
        return {
          ok: true,
          pluginId,
          schema: {},
          values: settingsState[pluginId] ?? {},
        };
      },
    );
    host.harness.inspection.sdk.stub(
      "plugins.updateSettings",
      async ({ pluginId, values }) => {
        if (!state.get(pluginId)) {
          throw new Error(`Plugin ${pluginId} is not loaded`);
        }
        settingsState[pluginId] = {
          ...(settingsState[pluginId] ?? {}),
          ...(values as Record<string, unknown>),
        };
        return {
          ok: true,
          pluginId,
          schema: {},
          values: settingsState[pluginId] ?? {},
        };
      },
    );

    const applied = await runConfigure(host.bb, { apply: true });
    expect(applied.drift).toEqual([]);
    expect(settingsState["provider-claude-code"]?.subagentsDisabled).toBe(true);
    expect(settingsState["provider-claude-code"]?.workflowsDisabled).toBe(true);
    expect(settingsState["provider-claude-code"]?.memoryEnabled).toBe(false);
  });

  it("filters ephemeral/non-active hosts and versionUnsupported providers in fleet.status", async () => {
    const host = createFakePluginHost({ pluginId: "alliance-work" });
    disposers.push(() => host.harness.dispose());
    await plugin(host.bb);

    host.harness.inspection.sdk.stub("hosts.list", async () => [
      makeHostResponse({
        id: "h-hub",
        name: "hub-linux",
        type: "persistent",
        status: "connected",
      }),
      makeHostResponse({
        id: "h-worker",
        name: "linux-worker",
        type: "persistent",
        status: "connected",
        lifecycle: {
          phase: "suspending",
          suspendedAt: null,
          message: null,
          pendingLog: "",
          teardown: null,
        },
      }),
      makeHostResponse({
        id: "h-ephem",
        name: "ephem-1",
        type: "ephemeral",
        status: "connected",
      }),
    ]);
    host.harness.inspection.sdk.stub(
      "hosts.providerCliStatus",
      async ({ hostId }) => {
        if (hostId === "h-hub") {
          return {
            codex: {
              installed: true,
              needsUpdate: true,
              versionUnsupported: true,
              currentVersion: "0.100.0",
            },
            "claude-code": {
              installed: true,
              needsUpdate: false,
              versionUnsupported: false,
              currentVersion: "2.1.332",
            },
            pi: {
              installed: true,
              needsUpdate: false,
              versionUnsupported: false,
              currentVersion: "1.7.0",
            },
          };
        }
        return {};
      },
    );

    const fleet = (await host.harness.behavior.callRpc(
      "fleet.status",
      null,
    )) as FleetStatus;
    const hub = fleet.machines.find((m) => m.alias === "hub");
    const linuxWorker = fleet.machines.find((m) => m.alias === "linux-worker");
    expect(fleet.machines.some((m) => m.bbName === "ephem-1")).toBe(false);
    expect(hub?.missingProviders).toEqual(["codex"]);
    expect(linuxWorker?.missingProviders).toEqual([
      "codex",
      "claude-code",
      "pi",
    ]);
  });

  it("reports provider_setting drift when an enabled provider has unavailable settings", async () => {
    const policy = getPluginPolicy();
    const installed = policy.plugins.map((p) => ({
      pluginId: p.pluginId,
      enabled: p.decision === "enable",
    }));

    const audit = auditPluginPolicy(installed, {
      "provider-codex": {
        subagentsDisabled: true,
        memoryEnabled: false,
      },
    });
    expect(audit.drift).toEqual([
      {
        pluginId: "provider-claude-code.subagentsDisabled",
        kind: "provider_setting",
        desired: "true",
        actual: "unavailable",
      },
      {
        pluginId: "provider-claude-code.workflowsDisabled",
        kind: "provider_setting",
        desired: "true",
        actual: "unavailable",
      },
      {
        pluginId: "provider-claude-code.memoryEnabled",
        kind: "provider_setting",
        desired: "false",
        actual: "unavailable",
      },
    ]);
    expect(audit.compliantCount).toBe(50);

    const host = createFakePluginHost({ pluginId: "alliance-work" });
    disposers.push(() => host.harness.dispose());

    host.harness.inspection.sdk.stub("plugins.list", async () => ({
      plugins: installed.map(({ pluginId, enabled }) => ({
        id: pluginId,
        name: pluginId,
        version: "0.50.1",
        enabled,
        builtin: true,
        source: "builtin" as const,
        description: null,
        status: enabled ? ("running" as const) : ("disabled" as const),
        error: null,
        needsConfigurationMessage: null,
        hasApp: false,
        hasServer: true,
        capabilities: [],
        skills: [],
        settingsCount: 0,
        cliCommandCount: 0,
        rpcMethodCount: 0,
        schedules: [],
        services: [],
      })),
    }));
    host.harness.inspection.sdk.stub(
      "plugins.getSettings",
      async ({ pluginId }) => {
        if (pluginId === "provider-claude-code") {
          throw new Error("Simulated unloaded/crashed provider-claude-code");
        }
        return {
          ok: true,
          pluginId,
          schema: {},
          values: {
            subagentsDisabled: true,
            memoryEnabled: false,
          },
        };
      },
    );

    const dryRun = await runConfigure(host.bb, { apply: false });
    expect(dryRun.drift).toHaveLength(3);
    expect(dryRun.drift.every((d) => d.actual === "unavailable")).toBe(true);

    const applied = await runConfigure(host.bb, { apply: true });
    expect(applied.drift).toHaveLength(3);
    expect(applied.drift.every((d) => d.actual === "unavailable")).toBe(true);
  });

  it("refreshes and applies provider settings in one configure --apply pass after transient beforeSettings failure", async () => {
    const policy = getPluginPolicy();
    const state = new Map<string, boolean>(
      policy.plugins.map((p) => [p.pluginId, p.decision === "enable"]),
    );
    const settingsState: Record<string, Record<string, unknown>> = {
      "provider-claude-code": {
        subagentsDisabled: false,
        workflowsDisabled: false,
        memoryEnabled: true,
      },
      "provider-codex": {
        subagentsDisabled: true,
        memoryEnabled: false,
      },
    };

    const host = createFakePluginHost({ pluginId: "alliance-work" });
    disposers.push(() => host.harness.dispose());

    host.harness.inspection.sdk.stub("plugins.list", async () => ({
      plugins: [...state.entries()].map(([id, enabled]) => ({
        id,
        name: id,
        version: "0.50.1",
        enabled,
        builtin: true,
        source: "builtin" as const,
        description: null,
        status: enabled ? ("running" as const) : ("disabled" as const),
        error: null,
        needsConfigurationMessage: null,
        hasApp: false,
        hasServer: true,
        capabilities: [],
        skills: [],
        settingsCount: 0,
        cliCommandCount: 0,
        rpcMethodCount: 0,
        schedules: [],
        services: [],
      })),
    }));

    let claudeReadCount = 0;
    host.harness.inspection.sdk.stub(
      "plugins.getSettings",
      async ({ pluginId }) => {
        if (pluginId === "provider-claude-code") {
          claudeReadCount += 1;
          if (claudeReadCount === 1) {
            throw new Error("Transient startup error");
          }
        }
        return {
          ok: true,
          pluginId,
          schema: {},
          values: settingsState[pluginId] ?? {},
        };
      },
    );
    host.harness.inspection.sdk.stub(
      "plugins.updateSettings",
      async ({ pluginId, values }) => {
        settingsState[pluginId] = {
          ...(settingsState[pluginId] ?? {}),
          ...(values as Record<string, unknown>),
        };
        return {
          ok: true,
          pluginId,
          schema: {},
          values: settingsState[pluginId] ?? {},
        };
      },
    );

    const applied = await runConfigure(host.bb, { apply: true });
    expect(applied.drift).toEqual([]);
    expect(
      applied.appliedChanges.some((c) => c.includes("provider-claude-code")),
    ).toBe(true);
    expect(settingsState["provider-claude-code"]).toEqual({
      subagentsDisabled: true,
      workflowsDisabled: true,
      memoryEnabled: false,
    });
  });
});
