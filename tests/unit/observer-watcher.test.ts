import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { fileDigest } from "../../src/server/evidence.js";
import {
  enqueueObserverAnomaly,
  flushDueObserverDigests,
  LANE_DIGEST_MS,
  selectObservers,
} from "../../src/server/observer.js";
import { AllianceStore } from "../../src/server/store.js";
import {
  APPROVAL_TIMEOUT_MS,
  QUIESCENT_DEADLOCK_MS,
  QUIESCENT_REPEAT_MS,
  runWatcherSweep,
  STALL_TIMEOUT_MS,
} from "../../src/server/watcher.js";

describe("deterministic Observer & Watcher", () => {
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

  function setupHost() {
    const host = createFakePluginHost({ pluginId: "alliance-work" });
    disposers.push(() => host.harness.dispose());
    const store = AllianceStore.open(host.bb);
    store.upsertRoom({
      id: "room-1",
      name: "Room 1",
      cwd: "/repo",
      artifactsDir: "/repo/.alliance/artifacts",
      now: 1_000,
    });
    return { host, store };
  }

  it("selects room Supervisors outside member decisionChain and coalesces digests cleanly", async () => {
    const { host, store } = setupHost();
    const hq = store.upsertMember({
      id: "hq-1",
      roomId: "room-1",
      role: "hq",
      now: 1_000,
    });
    const lead = store.upsertMember({
      id: "lead-1",
      roomId: "room-1",
      role: "lead",
      parentId: hq.id,
      now: 1_000,
    });
    const peer = store.upsertMember({
      id: "peer-1",
      roomId: "room-1",
      role: "peer",
      parentId: lead.id,
      now: 1_000,
    });
    const sup = store.upsertMember({
      id: "sup-1",
      roomId: "room-1",
      role: "supervisor",
      parentId: hq.id,
      now: 1_000,
    });
    store.upsertMember({
      id: "sup-bad",
      roomId: "room-1",
      role: "supervisor",
      parentId: hq.id,
      now: 1_000,
    });
    store.updateMember("sup-bad", { errorCount: 3 });

    const observers = selectObservers(store, peer);
    expect(observers.map((o) => o.id)).toEqual([sup.id]);

    const t0 = 100_000;
    enqueueObserverAnomaly(
      store,
      peer,
      { kind: "stall", topic: "stall:peer-1:1", what: "Peer stalled 45m" },
      t0,
    );
    enqueueObserverAnomaly(
      store,
      peer,
      {
        kind: "stall",
        topic: "stall:peer-1:2",
        what: "Duplicate kind ignored",
      },
      t0 + 1000,
    );
    enqueueObserverAnomaly(
      store,
      peer,
      { kind: "rework", topic: "rework:peer-1:1", what: "Third rework cycle" },
      t0 + 2000,
    );

    const pending = store.observerDigests({ status: "pending" });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.body).toContain("Peer stalled 45m");
    expect(pending[0]?.body).not.toContain("Duplicate kind ignored");
    expect(pending[0]?.body).toContain("Third rework cycle");

    host.harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: "idle" }),
    );
    host.harness.inspection.sdk.stub("threads.send", async () => ({
      queued: true,
      entryId: "msg-1",
    }));

    const sent = await flushDueObserverDigests(
      host.bb,
      store,
      t0 + LANE_DIGEST_MS + 1,
    );
    expect(sent).toBe(1);
    const sendCalls = host.harness.inspection.sdk.callsTo("threads.send");
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.[0]).toMatchObject({
      threadId: sup.id,
      mode: "queue-if-active",
    });
  });

  it("escalates quiescent deadlock 1 -> 2 -> 3 -> needsHuman with zero prompts afterward", async () => {
    const { host, store } = setupHost();
    const baseTime = 1_000_000;
    store.upsertMember({
      id: "hq-1",
      roomId: "room-1",
      role: "hq",
      now: baseTime,
    });
    store.upsertMember({
      id: "lead-1",
      roomId: "room-1",
      role: "lead",
      parentId: "hq-1",
      now: baseTime,
    });
    store.upsertMember({
      id: "peer-1",
      roomId: "room-1",
      role: "peer",
      parentId: "lead-1",
      handbackPhase: "review",
      now: baseTime,
    });
    store.updateMember("peer-1", {
      lastOutcome: "completed",
      lastTurnEndedAt: baseTime,
      updatedAt: baseTime,
    });

    const sentTargets: string[] = [];
    host.harness.inspection.sdk.stub("threads.list", async () => [
      makeThreadResponse({ id: "hq-1", status: "idle" }),
      makeThreadResponse({ id: "lead-1", status: "idle" }),
      makeThreadResponse({ id: "peer-1", status: "idle" }),
    ]);
    host.harness.inspection.sdk.stub("threads.send", async ({ threadId }) => {
      sentTargets.push(threadId);
      return { queued: true, entryId: `e-${sentTargets.length}` };
    });

    const t1 = baseTime + QUIESCENT_DEADLOCK_MS + 1000;
    await runWatcherSweep(host.bb, store, t1);
    expect(sentTargets).toEqual(["lead-1"]);

    const t2 = t1 + QUIESCENT_REPEAT_MS + 1000;
    await runWatcherSweep(host.bb, store, t2);
    expect(sentTargets).toEqual(["lead-1", "lead-1"]);

    const t3 = t2 + QUIESCENT_REPEAT_MS + 1000;
    await runWatcherSweep(host.bb, store, t3);
    expect(sentTargets).toEqual(["lead-1", "lead-1", "hq-1"]);

    const t4 = t3 + QUIESCENT_REPEAT_MS + 1000;
    await runWatcherSweep(host.bb, store, t4);
    expect(store.member("peer-1")?.needsHumanSince).toBe(t4);
    expect(sentTargets).toHaveLength(3);

    const t5 = t4 + QUIESCENT_REPEAT_MS + 1000;
    await runWatcherSweep(host.bb, store, t5);
    expect(sentTargets).toHaveLength(3);
  });

  it("raises approval timeout and stall alerts and routes to Observer", async () => {
    const { host, store } = setupHost();
    const baseTime = 500_000;
    store.upsertMember({
      id: "hq-1",
      roomId: "room-1",
      role: "hq",
      now: baseTime,
    });
    store.upsertMember({
      id: "sup-1",
      roomId: "room-1",
      role: "supervisor",
      parentId: "hq-1",
      now: baseTime,
    });
    store.upsertMember({
      id: "peer-1",
      roomId: "room-1",
      role: "peer",
      parentId: "hq-1",
      now: baseTime,
    });
    store.updateMember("peer-1", {
      pendingInteractionCount: 1,
      pendingInteractionSince: baseTime,
      activeTurnStartedAt: baseTime,
    });

    host.harness.inspection.sdk.stub("threads.list", async () => [
      makeThreadResponse({ id: "hq-1", status: "idle" }),
      makeThreadResponse({ id: "sup-1", status: "active" }),
      makeThreadResponse({ id: "peer-1", status: "active" }),
    ]);

    await runWatcherSweep(
      host.bb,
      store,
      baseTime + Math.max(APPROVAL_TIMEOUT_MS, STALL_TIMEOUT_MS) + 1000,
    );

    const alerts = store.alerts({ roomId: "room-1", unackedOnly: true });
    expect(alerts.map((a) => a.kind).sort()).toEqual([
      "approval_timeout",
      "stall",
    ]);
  });

  it("preserves open state across obligation add -> handoff -> observe -> fulfill", async () => {
    const { store } = setupHost();
    const dir = await mkdtemp(path.join(os.tmpdir(), "bb-alliance-observer-"));
    tempDirs.push(dir);
    const evPath = path.join(dir, "proof.txt");
    await writeFile(evPath, "verified\n");
    const { digest } = await fileDigest(evPath);

    const t0 = 1_000_000;
    const added = store.addObligation({
      key: "ob-handoff-1",
      roomId: "room-1",
      ownerId: "lead-1",
      nextAction: "Check release",
      authority: "Human",
      conditions: [{ id: "tests", description: "Unit tests green" }],
      inputHash: digest,
      now: t0,
    });
    expect(added.state).toBe("open");

    const handedOff = store.applyObligationAction({
      key: "ob-handoff-1",
      action: "handoff",
      expectedRevision: 1,
      actorId: "lead-1",
      nextOwnerId: "lead-2",
      evidencePath: evPath,
      evidenceDigest: digest,
      now: t0 + 1000,
    });
    expect(handedOff.state).toBe("open");
    expect(handedOff.ownerId).toBe("lead-2");
    expect(handedOff.revision).toBe(2);
    expect(store.obligations({ state: "open" }).map((o) => o.key)).toContain(
      "ob-handoff-1",
    );

    const observed = store.applyObligationAction({
      key: "ob-handoff-1",
      action: "observe",
      expectedRevision: 2,
      actorId: "lead-2",
      conditionId: "tests",
      validUntil: t0 + 60_000,
      evidencePath: evPath,
      evidenceDigest: digest,
      now: t0 + 2000,
    });
    expect(observed.state).toBe("open");
    expect(observed.observations).toHaveLength(1);

    const fulfilled = store.applyObligationAction({
      key: "ob-handoff-1",
      action: "fulfill",
      expectedRevision: 3,
      actorId: "lead-2",
      evidencePath: evPath,
      evidenceDigest: digest,
      now: t0 + 3000,
    });
    expect(fulfilled.state).toBe("fulfilled");
    expect(store.obligations({ state: "open" })).toHaveLength(0);
  });

  it("serializes overlapping runWatcherSweep calls so notices are never double-sent", async () => {
    const { host, store } = setupHost();
    const baseTime = 1_000_000;
    store.upsertMember({
      id: "hq-1",
      roomId: "room-1",
      role: "hq",
      now: baseTime,
    });
    store.upsertMember({
      id: "lead-1",
      roomId: "room-1",
      role: "lead",
      parentId: "hq-1",
      now: baseTime,
    });
    store.upsertMember({
      id: "peer-1",
      roomId: "room-1",
      role: "peer",
      parentId: "lead-1",
      handbackPhase: "review",
      now: baseTime,
    });
    store.updateMember("peer-1", {
      lastOutcome: "completed",
      lastTurnEndedAt: baseTime,
      updatedAt: baseTime,
    });

    let releaseSend: (() => void) | undefined;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const sentTargets: string[] = [];

    host.harness.inspection.sdk.stub("threads.list", async () => [
      makeThreadResponse({ id: "hq-1", status: "idle" }),
      makeThreadResponse({ id: "lead-1", status: "idle" }),
      makeThreadResponse({ id: "peer-1", status: "idle" }),
    ]);
    host.harness.inspection.sdk.stub("threads.send", async ({ threadId }) => {
      await sendGate;
      sentTargets.push(threadId);
      return { queued: true, entryId: `e-${sentTargets.length}` };
    });

    const t1 = baseTime + QUIESCENT_DEADLOCK_MS + 1000;
    const sweep1 = runWatcherSweep(host.bb, store, t1);
    const sweep2 = runWatcherSweep(host.bb, store, t1 + 100);
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseSend?.();

    const [res1, res2] = await Promise.all([sweep1, sweep2]);
    expect(sentTargets).toEqual(["lead-1"]);
    expect(res1.escalationsSent).toBe(1);
    expect(res2.escalationsSent).toBe(1);
    expect(store.member("peer-1")?.quiescentAlerts).toBe(1);
  });
});
