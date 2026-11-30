import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import {
  makeMessageDispatchHookContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  authorizeDecision,
  canSpawnRole,
  evaluateDispatchGate,
  findConcurrentWriterCollision,
  SUPERVISOR_CREATES_NOTHING,
  validateSpawnRequest,
} from "../../src/server/role-gate.js";
import { AllianceStore } from "../../src/server/store.js";

describe("role-gate authority & concurrent writer isolation", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const fn = disposers.pop();
      if (fn) await fn();
    }
  });

  async function createTestStore() {
    const host = createFakePluginHost({ pluginId: "alliance-work" });
    disposers.push(() => host.harness.dispose());
    const store = AllianceStore.open(host.bb);
    store.upsertRoom({
      id: "room-1",
      name: "Room 1",
      cwd: "/tmp/repo-a",
      artifactsDir: "/tmp/repo-a/.alliance/artifacts",
    });
    return store;
  }

  it("enforces role spawn hierarchy (Supervisor creates 0 threads)", () => {
    expect(canSpawnRole("supervisor", "peer")).toEqual({
      allowed: false,
      reason: SUPERVISOR_CREATES_NOTHING,
    });
    expect(canSpawnRole("peer", "lens").allowed).toBe(false);
    expect(canSpawnRole("lens", "peer").allowed).toBe(false);
    expect(canSpawnRole("lead", "peer").allowed).toBe(true);
    expect(canSpawnRole("lead", "lens").allowed).toBe(true);
    expect(canSpawnRole("lead", "lead").allowed).toBe(false);
    expect(canSpawnRole("hq", "supervisor").allowed).toBe(true);
    expect(canSpawnRole("hq", "lead").allowed).toBe(true);
  });

  it("enforces owner-chain decision authority and forbids self-acceptance", async () => {
    const store = await createTestStore();
    store.upsertMember({ id: "hq-1", roomId: "room-1", role: "hq" });
    store.upsertMember({
      id: "lead-1",
      roomId: "room-1",
      role: "lead",
      parentId: "hq-1",
    });
    store.upsertMember({
      id: "peer-1",
      roomId: "room-1",
      role: "peer",
      parentId: "lead-1",
    });
    store.upsertMember({
      id: "sup-1",
      roomId: "room-1",
      role: "supervisor",
      parentId: "hq-1",
    });

    expect(() => authorizeDecision(store, "peer-1", "peer-1")).toThrow(
      /Self-acceptance/,
    );
    expect(() => authorizeDecision(store, "peer-1", "sup-1")).toThrow(
      /Supervisor/,
    );
    expect(() => authorizeDecision(store, "peer-1", "lead-1")).not.toThrow();
    expect(() => authorizeDecision(store, "peer-1", "hq-1")).not.toThrow();
    expect(() => authorizeDecision(store, "peer-1", null)).not.toThrow();
  });

  it("allows Lead + 1 Peer in shared checkout, blocks 2nd concurrent Peer unless worktree", async () => {
    const store = await createTestStore();
    store.upsertMember({
      id: "lead-1",
      roomId: "room-1",
      role: "lead",
      cwd: "/tmp/repo-a",
    });
    store.upsertMember({
      id: "peer-1",
      roomId: "room-1",
      role: "peer",
      parentId: "lead-1",
      cwd: "/tmp/repo-a",
    });

    expect(() =>
      validateSpawnRequest(store, {
        parentThreadId: "lead-1",
        childRole: "peer",
        cwd: "/tmp/repo-a",
        isWorktree: false,
      }),
    ).toThrow(/Concurrent writer collision/);

    expect(() =>
      validateSpawnRequest(store, {
        parentThreadId: "lead-1",
        childRole: "peer",
        cwd: "/tmp/repo-a",
        isWorktree: true,
      }),
    ).not.toThrow();

    expect(() =>
      validateSpawnRequest(store, {
        parentThreadId: "lead-1",
        childRole: "lens",
        cwd: "/tmp/repo-a",
        isWorktree: false,
      }),
    ).not.toThrow();
  });

  it("blocks unauthorized spawns and HQ-reserved workspaces in message.dispatch hook", async () => {
    const store = await createTestStore();
    store.upsertMember({
      id: "sup-1",
      roomId: "room-1",
      role: "supervisor",
      cwd: "/tmp/repo-a",
    });
    store.upsertMember({
      id: "lead-1",
      roomId: "room-1",
      role: "lead",
      cwd: "/tmp/hq-only",
    });

    const supAttempt = makeMessageDispatchHookContext({
      attempt: "start-turn",
      senderThreadId: "sup-1",
      parentThreadId: "sup-1",
      thread: makeThreadResponse({
        id: "unregistered-child",
        parentThreadId: "sup-1",
      }),
    });
    expect(evaluateDispatchGate(store, supAttempt)).toEqual({
      action: "reject",
      message: SUPERVISOR_CREATES_NOTHING,
    });

    const hqWorkspaceAttempt = makeMessageDispatchHookContext({
      attempt: "start-turn",
      thread: makeThreadResponse({ id: "lead-1" }),
    });
    const hqDecision = evaluateDispatchGate(store, hqWorkspaceAttempt, [
      "/tmp/hq-only",
    ]);
    expect(hqDecision.action).toBe("reject");
  });

  it("collides two idle Human-owned writable peers on the same non-worktree checkout", async () => {
    const store = await createTestStore();
    store.upsertMember({
      id: "peer-h1",
      roomId: "room-1",
      role: "peer",
      parentId: null,
      ownerId: null,
      cwd: "/tmp/repo-a",
    });

    const collision = findConcurrentWriterCollision(store, {
      childRole: "peer",
      parentId: null,
      cwd: "/tmp/repo-a",
      isWorktree: false,
    });
    expect(collision).toMatch(/Concurrent writer collision/);

    expect(
      findConcurrentWriterCollision(store, {
        childRole: "peer",
        parentId: null,
        cwd: "/tmp/repo-a",
        isWorktree: true,
      }),
    ).toBeNull();

    store.updateMember("peer-h1", { decision: "accepted" });
    expect(
      findConcurrentWriterCollision(store, {
        childRole: "peer",
        parentId: null,
        cwd: "/tmp/repo-a",
        isWorktree: false,
      }),
    ).toBeNull();
  });

  it("scopes concurrent writer collisions by hostId and syncs hostId in message.dispatch", async () => {
    const store = await createTestStore();
    store.upsertMember({
      id: "peer-hub",
      roomId: "room-1",
      role: "peer",
      parentId: null,
      ownerId: null,
      cwd: "/tmp/repo-a",
      hostId: "host-hub",
    });

    expect(
      findConcurrentWriterCollision(store, {
        childRole: "peer",
        parentId: null,
        cwd: "/tmp/repo-a",
        isWorktree: false,
        hostId: "host-worker",
      }),
    ).toBeNull();

    expect(
      findConcurrentWriterCollision(store, {
        childRole: "peer",
        parentId: null,
        cwd: "/tmp/repo-a",
        isWorktree: false,
        hostId: "host-hub",
      }),
    ).toMatch(/Concurrent writer collision/);

    expect(
      findConcurrentWriterCollision(store, {
        childRole: "peer",
        parentId: null,
        cwd: "/tmp/repo-a",
        isWorktree: false,
        hostId: null,
      }),
    ).toMatch(/Concurrent writer collision/);

    store.upsertMember({
      id: "peer-mini",
      roomId: "room-1",
      role: "peer",
      parentId: null,
      ownerId: null,
      cwd: "/tmp/repo-a",
      hostId: null,
    });
    const decision = evaluateDispatchGate(
      store,
      makeMessageDispatchHookContext({
        attempt: "start-turn",
        host: { id: "host-mini" },
        thread: makeThreadResponse({ id: "peer-mini" }),
        environment: { path: "/tmp/repo-a", hostId: "host-mini" },
      }),
    );
    expect(decision).toEqual({ action: "proceed" });
    expect(store.member("peer-mini")?.hostId).toBe("host-mini");
  });

  it("blocks cwd:null writable spawns when room already has an active non-worktree writer on the same hostId", async () => {
    const store = await createTestStore();
    store.upsertMember({
      id: "lead-mini",
      roomId: "room-1",
      role: "lead",
      cwd: null,
      hostId: "host-mini",
    });
    store.upsertMember({
      id: "peer-mini-1",
      roomId: "room-1",
      role: "peer",
      parentId: "lead-mini",
      cwd: null,
      hostId: "host-mini",
    });

    expect(() =>
      validateSpawnRequest(store, {
        parentThreadId: "lead-mini",
        childRole: "peer",
        cwd: null,
        isWorktree: false,
        hostId: "host-mini",
        roomId: "room-1",
      }),
    ).toThrow(/Concurrent writer collision/);

    expect(() =>
      validateSpawnRequest(store, {
        parentThreadId: "lead-mini",
        childRole: "peer",
        cwd: null,
        isWorktree: true,
        hostId: "host-mini",
        roomId: "room-1",
      }),
    ).not.toThrow();

    expect(() =>
      validateSpawnRequest(store, {
        parentThreadId: "lead-mini",
        childRole: "peer",
        cwd: null,
        isWorktree: false,
        hostId: "host-hub",
        roomId: "room-1",
      }),
    ).not.toThrow();
  });
});
