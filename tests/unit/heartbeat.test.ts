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

describe("opt-in heartbeat scheduling", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const fn = disposers.pop();
      if (fn) await fn();
    }
  });

  it("allows only HQ and Lead, wakes only idle threads on cadence, skips busy turns, and cleans archived or expired rows", async () => {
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
    store.upsertMember({ id: "lead-1", roomId: "room-hb", role: "lead" });
    store.upsertMember({ id: "peer-1", roomId: "room-hb", role: "peer" });
    store.upsertMember({ id: "sup-1", roomId: "room-hb", role: "supervisor" });

    await expect(
      setHeartbeat(host.bb, store, { threadId: "peer-1", everyMinutes: 15 }),
    ).rejects.toThrow(/only HQ or Lead/);
    await expect(
      setHeartbeat(host.bb, store, { threadId: "sup-1", everyMinutes: 15 }),
    ).rejects.toThrow(/only HQ or Lead/);

    const t0 = 1_700_000_000_000;
    await setHeartbeat(host.bb, store, {
      threadId: "lead-1",
      everyMinutes: 15,
      hours: 1,
      now: t0,
    });
    await setHeartbeat(host.bb, store, {
      threadId: "hq-1",
      everyMinutes: 10,
      hours: 2,
      now: t0,
    });
    expect(await listHeartbeats(host.bb)).toHaveLength(2);

    const statusByThread = new Map<
      string,
      { status: "idle" | "active"; archivedAt: number | null }
    >([
      ["lead-1", { status: "idle", archivedAt: null }],
      ["hq-1", { status: "active", archivedAt: null }],
    ]);

    host.harness.inspection.sdk.stub("threads.get", async ({ threadId }) => {
      const st = statusByThread.get(threadId) ?? {
        status: "idle" as const,
        archivedAt: null,
      };
      return makeThreadResponse({
        id: threadId,
        status: st.status,
        archivedAt: st.archivedAt,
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
    expect(sent).toHaveLength(0);

    const atTenMin = await runHeartbeatTick(host.bb, store, t0 + 10 * 60_000);
    expect(atTenMin).toEqual({ checked: 2, sent: 0, removed: 0 });
    expect(sent).toHaveLength(0);

    const atFifteenMin = await runHeartbeatTick(
      host.bb,
      store,
      t0 + 15 * 60_000,
    );
    expect(atFifteenMin).toEqual({ checked: 2, sent: 1, removed: 0 });
    expect(sent).toEqual([
      {
        threadId: "lead-1",
        mode: "queue-if-active",
        text: HEARTBEAT_PROMPTS.lead,
      },
    ]);

    statusByThread.set("hq-1", { status: "idle", archivedAt: null });
    const atTwentyMin = await runHeartbeatTick(
      host.bb,
      store,
      t0 + 20 * 60_000,
    );
    expect(atTwentyMin).toEqual({ checked: 2, sent: 1, removed: 0 });
    expect(sent[1]?.threadId).toBe("hq-1");
    expect(sent[1]?.text).toBe(HEARTBEAT_PROMPTS.hq);

    statusByThread.set("hq-1", {
      status: "idle",
      archivedAt: t0 + 30 * 60_000,
    });
    const atSixtyFiveMin = await runHeartbeatTick(
      host.bb,
      store,
      t0 + 65 * 60_000,
    );
    expect(atSixtyFiveMin).toEqual({ checked: 2, sent: 0, removed: 2 });
    expect(await listHeartbeats(host.bb)).toHaveLength(0);

    await setHeartbeat(host.bb, store, {
      threadId: "lead-1",
      everyMinutes: 15,
      now: t0,
    });
    await stopHeartbeat(host.bb, "lead-1");
    expect(await listHeartbeats(host.bb)).toHaveLength(0);
  });
});
