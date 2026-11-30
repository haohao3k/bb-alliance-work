// @vitest-environment jsdom
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import appDefinition from "../src/app.js";
import { allianceRpcContract } from "../src/shared/contracts.js";

describe("bb-alliance-work native UI slots", () => {
  afterEach(() => {
    cleanup();
  });

  it("registers navPanel, experimental_tab, threadRowMetadata, and threadHeaderRow for 0.50.1", async () => {
    const captured = await loadPluginApp(appDefinition);

    expect(captured.navPanels).toHaveLength(1);
    expect(captured.navPanels[0]?.id).toBe("alliance");

    expect(captured.tabs).toHaveLength(1);
    expect(captured.tabs[0]?.context).toEqual({ kind: "thread" });
    expect(captured.tabs[0]?.id).toBe("monitor");

    expect(captured.threadRowMetadata).toHaveLength(1);
    expect(captured.threadRowMetadata[0]?.id).toBe("alliance-role");

    expect(captured.threadHeaderRows).toHaveLength(1);
    expect(captured.threadHeaderRows[0]?.id).toBe("alliance-alert");
  });

  it("renders navPanel rooms, alerts, obligations, and fleet via RPC", async () => {
    const captured = await loadPluginApp(appDefinition);
    const navPanel = captured.navPanels[0];
    expect(navPanel).toBeDefined();

    const slot = renderSlot<PluginNavPanelProps, typeof allianceRpcContract>(
      navPanel!,
      { subPath: "" },
      {
        pluginId: "alliance-work",
        experimental_rpcContract: allianceRpcContract,
        rpc: {
          status: async () => ({
            pluginId: "alliance-work",
            version: "0.1.0",
            bbTarget: "0.50.1",
          }),
          "obligations.list": async () => [],
          "fleet.status": async () => ({
            defaultHub: "hub",
            machines: [],
            checkedAt: 2000,
          }),
          "policy.audit": async () => ({
            bbVersion: "0.50.1",
            totalPolicyEntries: 48,
            compliantCount: 53,
            drift: [],
            appliedChanges: [],
          }),
          "threads.metadata": async () => ({}),
          "rooms.overview": async () => ({
            rooms: [
              {
                id: "room-1",
                name: "Main Room",
                projectId: "proj-1",
                cwd: "/repo",
                artifactsDir: "/repo/.alliance/artifacts",
                status: "open",
                createdAt: 1000,
                updatedAt: 2000,
              },
            ],
            members: [
              {
                id: "lead-1",
                roomId: "room-1",
                role: "lead",
                ownerId: null,
                parentId: null,
                title: "Lead Worker",
                monitorState: "Working",
                decision: "open",
                handbackPhase: "active",
                needsHumanReason: null,
                activeAlertCount: 1,
                openObligationCount: 1,
                updatedAt: Date.now(),
                hostId: "h1",
                cwd: "/repo",
              },
            ],
            obligations: [
              {
                key: "ob-1",
                roomId: "room-1",
                ownerId: "lead-1",
                nextAction: "Inspect build",
                authority: "Human",
                conditions: [],
                observations: [],
                state: "open",
                revision: 1,
                evidencePath: null,
                evidenceDigest: null,
                createdAt: 1000,
                updatedAt: 1000,
              },
            ],
            alerts: [
              {
                id: "alert-1",
                roomId: "room-1",
                memberId: "lead-1",
                kind: "stall",
                severity: "warn",
                title: "Turn stalled",
                detail: "Running 45m",
                ackedAt: null,
                createdAt: 1000,
                updatedAt: 1000,
              },
            ],
            fleet: {
              defaultHub: "hub",
              machines: [
                {
                  alias: "hub",
                  bbName: "hub-linux",
                  tailscaleHost: "hub.tailnet.example.net",
                  role: "hub",
                  os: "linux",
                  hostId: "h1",
                  status: "connected",
                  lastSeenAt: 1000,
                  preferredRoles: ["hq", "lead"],
                  expectedProviders: ["codex"],
                  readyProviders: ["codex"],
                  missingProviders: [],
                },
              ],
              checkedAt: 2000,
            },
            generatedAt: 2000,
          }),
          "alerts.ack": async ({ alertId }) => ({
            id: alertId,
            roomId: "room-1",
            memberId: "lead-1",
            kind: "stall",
            severity: "warn",
            title: "Turn stalled",
            detail: "Running 45m",
            ackedAt: 3000,
            createdAt: 1000,
            updatedAt: 3000,
          }),
        },
      },
    );

    expect(await slot.findByText(/Lead Worker/)).toBeTruthy();
    expect(await slot.findByText(/host=hub/)).toBeTruthy();
    expect(await slot.findByText(/Turn stalled/)).toBeTruthy();
    expect(await slot.findByText(/ob-1/)).toBeTruthy();
    expect((await slot.findAllByText(/hub-linux/)).length).toBeGreaterThan(0);
  });
});
