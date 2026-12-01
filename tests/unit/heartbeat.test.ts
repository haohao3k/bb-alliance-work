import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  HEARTBEAT_PROMPTS,
  listHeartbeats,
  runHeartbeatTick,
  setHeartbeat,
  stopHeartbeat,
} from "../../src/server/heartbeat.js";
import { AllianceStore } from "../../src/server/store.js";

describe("AFK-safe opt-in heartbeat scheduling", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const fn = disposers.pop();
      if (fn) await fn();
    }
  });

  it("wakes idle HQ/Lead only while active non-blocked children exist and enforces maxTicks", async () => {
    const host = createFakePluginHost({ pluginId: "alliance-work" });
    disposers.push(() => host.harness.dispose());
    const store = AllianceStore.open(host.bb);

    store.upsertRoom({
      id: "room-hb",
      name: "HB Room",
      cwd: "/tmp/repo",
      artifactsDir: "/tmp/repo/.alliance/artifacts/room-hb",
    });
    store.upsertMember({ id: "hq-1", roomId: "room-hb", role: "hq" });
    store.upsertMember({
      id: "lead-1",
      roomId: "room-hb",
      role: "lead",
      parentId: "hq-1",
      ownerId: "hq-1",
    });
    store.upsertMember({
      id: "peer-1",
      roomId: "room-hb",
      role: "peer",
      parentId: "lead-1",
      ownerId: "lead-1",
    });
    store.upsertMember({ id: "sup-1", roomId: "room-hb", role: "supervisor" });

    await expect(
      setHeartbeat(host.bb, store, { threadId: "peer-1", everyMinutes: 15 }),
    ).rejects.toThrow(/only HQ or Lead/);
    await expect(
      setHeartbeat(host.bb, store, { threadId: "sup-1", everyMinutes: 15 }),
    ).rejects.toThrow(/only HQ or Lead/);
    await expect(
      setHeartbeat(host.bb, store, { threadId: "lead-1", everyMinutes: 2 }),
    ).rejects.toThrow(/at least 5 minutes/);

    const t0 = 1_700_000_000_000;
    await setHeartbeat(host.bb, store, {
      threadId: "lead-1",
      everyMinutes: 15,
      hours: 2,
      maxTicks: 2,
      now: t0,
    });
    await setHeartbeat(host.bb, store, {
      threadId: "hq-1",
      everyMinutes: 10,
      hours: 2,
      maxTicks: 4,
      now: t0,
    });
    expect(await listHeartbeats(host.bb)).toHaveLength(2);

    const threadState = new Map<
      string,
      {
        status: "idle" | "active" | "starting";
        archivedAt: number | null;
        parentThreadId: string | null;
      }
    >([
      ["hq-1", { status: "active", archivedAt: null, parentThreadId: null }],
      ["lead-1", { status: "idle", archivedAt: null, parentThreadId: "hq-1" }],
      [
        "peer-1",
        { status: "active", archivedAt: null, parentThreadId: "lead-1" },
      ],
    ]);

    const makeAllThreads = () =>
      [...threadState.entries()].map(([id, st]) =>
        makeThreadResponse({
          id,
          status: st.status,
          archivedAt: st.archivedAt,
          parentThreadId: st.parentThreadId,
        }),
      );

    host.harness.inspection.sdk.stub("threads.list", async () =>
      makeAllThreads(),
    );
    host.harness.inspection.sdk.stub("threads.get", async ({ threadId }) => {
      const st = threadState.get(threadId);
      return makeThreadResponse({
        id: threadId,
        status: st?.status ?? "idle",
        archivedAt: st?.archivedAt ?? null,
        parentThreadId: st?.parentThreadId ?? null,
      });
    });

    const sent: Array<{ threadId: string; mode: string; text: string }> = [];
    host.harness.inspection.sdk.stub(
      "threads.send",
      async (args: {
        threadId: string;
        mode: string;
        input: Array<{ type: string; text?: string }>;
      }) => {
        sent.push({
          threadId: args.threadId,
          mode: args.mode,
          text: args.input[0]?.text ?? "",
        });
        return {
          ok: true as const,
          delivery: "sent" as const,
          messageSequence: 1,
        };
      },
    );

    const beforeDue = await runHeartbeatTick(host.bb, store, t0 + 5 * 60_000);
    expect(beforeDue).toEqual({ checked: 2, sent: 0, removed: 0 });

    const hqBusy = await runHeartbeatTick(host.bb, store, t0 + 10 * 60_000);
    expect(hqBusy).toEqual({ checked: 2, sent: 0, removed: 0 });
    expect(sent).toHaveLength(0);

    const leadTick1 = await runHeartbeatTick(host.bb, store, t0 + 15 * 60_000);
    expect(leadTick1).toEqual({ checked: 2, sent: 1, removed: 0 });
    expect(sent[0]).toEqual({
      threadId: "lead-1",
      mode: "queue-if-active",
      text: `${HEARTBEAT_PROMPTS.lead} (tick 1/2)`,
    });

    threadState.set("hq-1", {
      status: "idle",
      archivedAt: null,
      parentThreadId: null,
    });
    const hqTick1 = await runHeartbeatTick(host.bb, store, t0 + 20 * 60_000);
    expect(hqTick1).toEqual({ checked: 2, sent: 1, removed: 0 });
    expect(sent[1]?.threadId).toBe("hq-1");
    expect(sent[1]?.text).toBe(`${HEARTBEAT_PROMPTS.hq} (tick 1/4)`);

    const leadTick2Final = await runHeartbeatTick(
      host.bb,
      store,
      t0 + 30 * 60_000,
    );
    expect(leadTick2Final).toEqual({ checked: 2, sent: 2, removed: 1 });
    expect(
      sent.some(
        (s) =>
          s.threadId === "lead-1" &&
          s.text === `${HEARTBEAT_PROMPTS.lead} (tick 2/2)`,
      ),
    ).toBe(true);
    expect((await listHeartbeats(host.bb)).map((h) => h.threadId)).toEqual([
      "hq-1",
    ]);

    await stopHeartbeat(host.bb, "hq-1");
    expect(await listHeartbeats(host.bb)).toHaveLength(0);
  });

  it("auto-stops with zero wakeups when Human is AFK (no active children, child blocked on approval, or owner waiting on Human)", async () => {
    const host = createFakePluginHost({ pluginId: "alliance-work" });
    disposers.push(() => host.harness.dispose());
    const store = AllianceStore.open(host.bb);

    store.upsertRoom({
      id: "room-afk",
      name: "AFK Room",
      cwd: "/tmp/repo",
      artifactsDir: "/tmp/repo/.alliance/artifacts/room-afk",
    });
    store.upsertMember({ id: "hq-1", roomId: "room-afk", role: "hq" });
    store.upsertMember({
      id: "lead-idle-children",
      roomId: "room-afk",
      role: "lead",
      parentId: "hq-1",
      ownerId: "hq-1",
    });
    store.upsertMember({
      id: "peer-done",
      roomId: "room-afk",
      role: "peer",
      parentId: "lead-idle-children",
      ownerId: "lead-idle-children",
    });
    store.upsertMember({
      id: "lead-approval-child",
      roomId: "room-afk",
      role: "lead",
      parentId: "hq-1",
      ownerId: "hq-1",
    });
    store.upsertMember({
      id: "peer-approval",
      roomId: "room-afk",
      role: "peer",
      parentId: "lead-approval-child",
      ownerId: "lead-approval-child",
    });
    store.updateMember("peer-approval", {
      pendingInteractionCount: 1,
      pendingInteractionSince: 1_700_000_000_000,
    });
    store.upsertMember({
      id: "lead-waiting-human",
      roomId: "room-afk",
      role: "lead",
      parentId: "hq-1",
      ownerId: "hq-1",
    });
    store.updateMember("lead-waiting-human", {
      handbackPhase: "waiting",
      needsHumanSince: 1_700_000_000_000,
      needsHumanReason: "Waiting for Human decision",
    });
    store.upsertMember({
      id: "peer-running-under-waiting",
      roomId: "room-afk",
      role: "peer",
      parentId: "lead-waiting-human",
      ownerId: "lead-waiting-human",
    });

    const t0 = 1_700_000_000_000;
    await setHeartbeat(host.bb, store, {
      threadId: "lead-idle-children",
      everyMinutes: 15,
      now: t0,
    });
    await setHeartbeat(host.bb, store, {
      threadId: "lead-approval-child",
      everyMinutes: 15,
      now: t0,
    });
    await setHeartbeat(host.bb, store, {
      threadId: "lead-waiting-human",
      everyMinutes: 15,
      now: t0,
    });

    const liveList = [
      makeThreadResponse({ id: "lead-idle-children", status: "idle" }),
      makeThreadResponse({
        id: "peer-done",
        status: "idle",
        parentThreadId: "lead-idle-children",
      }),
      makeThreadResponse({ id: "lead-approval-child", status: "idle" }),
      makeThreadResponse({
        id: "peer-approval",
        status: "active",
        parentThreadId: "lead-approval-child",
      }),
      makeThreadResponse({ id: "lead-waiting-human", status: "idle" }),
      makeThreadResponse({
        id: "peer-running-under-waiting",
        status: "active",
        parentThreadId: "lead-waiting-human",
      }),
    ];
    host.harness.inspection.sdk.stub("threads.list", async () => liveList);

    const sent: string[] = [];
    host.harness.inspection.sdk.stub(
      "threads.send",
      async (args: { threadId: string }) => {
        sent.push(args.threadId);
        return {
          ok: true as const,
          delivery: "sent" as const,
          messageSequence: 1,
        };
      },
    );

    const tick = await runHeartbeatTick(host.bb, store, t0 + 15 * 60_000);
    expect(tick).toEqual({ checked: 3, sent: 0, removed: 3 });
    expect(sent).toEqual([]);
    expect(await listHeartbeats(host.bb)).toEqual([]);
  });
});
