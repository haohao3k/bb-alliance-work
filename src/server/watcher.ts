import path from "node:path";
import {
  experimental_joinHostPath,
  experimental_normalizeHostPath,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { type Member, RoleSchema } from "../shared/contracts.js";
import { enqueueObserverAnomaly, flushDueObserverDigests } from "./observer.js";
import { canSpawnRole, decisionChain } from "./role-gate.js";
import type { AllianceStore } from "./store.js";

type ThreadItem = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["list"]>
>[number];

function readMetaProp(metadata: unknown, key: string): unknown {
  if (
    typeof metadata !== "object" ||
    metadata === null ||
    Array.isArray(metadata)
  ) {
    return undefined;
  }
  return (metadata as Record<string, unknown>)[key];
}

export const APPROVAL_TIMEOUT_MS = 5 * 60_000;
export const STALL_TIMEOUT_MS = 45 * 60_000;
export const QUIESCENT_DEADLOCK_MS = 10 * 60_000;
export const QUIESCENT_REPEAT_MS = 10 * 60_000;
export const QUIESCENT_MAX_ALERTS = 3;

export function notifyAllianceChanged(
  bb: BbPluginApi,
  now: number,
  memberIds: readonly string[] = [],
): void {
  bb.realtime.publish("alliance:changed", { at: now });
  const tags = [
    "alliance:overview",
    "alliance:status",
    "alliance:obligations",
    ...new Set(memberIds.filter(Boolean).map((id) => `alliance:thread:${id}`)),
  ];
  bb.rpc.experimental_invalidate(tags);
}

async function resolveEnvironmentDetails(
  bb: BbPluginApi,
  environmentId: string | null | undefined,
): Promise<{
  path: string | null;
  isWorktree: boolean;
  hostId: string | null;
}> {
  if (!environmentId) return { path: null, isWorktree: false, hostId: null };
  try {
    const env = await bb.sdk.environments.get({ environmentId });
    return {
      path: env.path
        ? (experimental_normalizeHostPath(env.path) ?? path.resolve(env.path))
        : null,
      isWorktree:
        env.workspaceProvisionType === "managed-worktree" ||
        Boolean(env.isWorktree),
      hostId: env.hostId ?? null,
    };
  } catch {
    return { path: null, isWorktree: false, hostId: null };
  }
}

function defaultArtifactsDir(cwd: string, roomId: string): string {
  return (
    experimental_joinHostPath({
      rootPath: cwd,
      relativePath: `.alliance/artifacts/${roomId}`,
    }) ?? path.join(cwd, ".alliance", "artifacts", roomId)
  );
}

export function registerWatcherEvents(
  bb: BbPluginApi,
  store: AllianceStore,
  nowFn: () => number = Date.now,
  onWorkspaceReady?: (hostId: string | null, envPath: string | null) => void,
): void {
  bb.events.on("thread.created", async ({ thread }) => {
    const now = nowFn();
    if (store.member(thread.id)) return;
    let roleValue: unknown = null;
    let roomIdValue: unknown = null;
    let briefPathValue: unknown = null;
    let cwdValue: unknown = null;
    let isWorktreeMeta = false;

    try {
      const meta = await bb.sdk.threads.getPluginMetadata({
        threadId: thread.id,
      });
      roleValue = readMetaProp(meta.metadata, "role");
      roomIdValue = readMetaProp(meta.metadata, "roomId");
      briefPathValue = readMetaProp(meta.metadata, "briefPath");
      cwdValue = readMetaProp(meta.metadata, "cwd");
      isWorktreeMeta = readMetaProp(meta.metadata, "isWorktree") === true;
    } catch {
      return;
    }

    const parsedRole = RoleSchema.safeParse(roleValue);
    if (!parsedRole.success) return;

    const parent = thread.parentThreadId
      ? store.member(thread.parentThreadId)
      : null;
    const roomId =
      typeof roomIdValue === "string" && roomIdValue
        ? roomIdValue
        : (parent?.roomId ?? thread.projectId);
    const envDetails = await resolveEnvironmentDetails(
      bb,
      thread.environmentId,
    );
    const cwd =
      envDetails.path ??
      (typeof cwdValue === "string" && cwdValue
        ? cwdValue
        : (parent?.cwd ?? process.cwd()));
    const isWorktree = envDetails.isWorktree || isWorktreeMeta;

    if (!store.room(roomId)) {
      store.upsertRoom({
        id: roomId,
        name: roomId,
        projectId: thread.projectId,
        cwd,
        artifactsDir: defaultArtifactsDir(cwd, roomId),
        now,
      });
    }

    if (parent) {
      const check = canSpawnRole(parent.role, parsedRole.data);
      if (!check.allowed) {
        store.upsertAlert({
          id: `role-violation:${thread.id}`,
          roomId,
          memberId: thread.id,
          kind: "supervisor_health",
          severity: "critical",
          title: `Unauthorized child spawn (${parsedRole.data})`,
          detail: check.reason,
          now,
        });
      }
    }

    store.upsertMember({
      id: thread.id,
      roomId,
      role: parsedRole.data,
      parentId: thread.parentThreadId,
      ownerId: thread.lifecycleOwnerThreadId ?? thread.parentThreadId,
      cwd,
      isWorktree,
      environmentId: thread.environmentId,
      hostId: envDetails.hostId,
      providerId: thread.providerId,
      briefPath: typeof briefPathValue === "string" ? briefPathValue : null,
      handbackPhase: "active",
      now,
    });
    onWorkspaceReady?.(envDetails.hostId, cwd);
    notifyAllianceChanged(bb, now, [thread.id]);
  });

  bb.events.on("thread.active", async ({ thread }) => {
    const now = nowFn();
    const member = store.member(thread.id);
    if (!member) return;
    const patch: Partial<Member> = {
      activeTurnStartedAt: now,
      pendingInteractionCount: 0,
      pendingInteractionSince: null,
      quiescentAlerts: 0,
      lastQuiescentAlertAt: null,
      needsHumanSince: null,
      needsHumanReason: null,
      archivedAt: null,
      updatedAt: now,
    };
    const room = store.room(member.roomId);
    if (
      thread.environmentId &&
      (!member.cwd ||
        !member.hostId ||
        member.environmentId !== thread.environmentId ||
        (member.isWorktree && room?.cwd === member.cwd))
    ) {
      const envDetails = await resolveEnvironmentDetails(
        bb,
        thread.environmentId,
      );
      if (envDetails.path) {
        patch.cwd = envDetails.path;
      }
      if (envDetails.hostId) {
        patch.hostId = envDetails.hostId;
      }
      if (envDetails.isWorktree) {
        patch.isWorktree = true;
      }
      patch.environmentId = thread.environmentId;
    }
    const updated = store.updateMember(member.id, patch);
    if (updated) {
      onWorkspaceReady?.(updated.hostId, updated.cwd);
    }
    store.resolveAlertsForMember(
      member.id,
      ["stall", "approval_timeout", "quiescent_deadlock", "needs_human"],
      now,
    );
    notifyAllianceChanged(bb, now, [member.id]);
  });

  bb.events.on("thread.idle", ({ thread }) => {
    const now = nowFn();
    const member = store.member(thread.id);
    if (!member) return;
    store.updateMember(member.id, {
      activeTurnStartedAt: null,
      lastTurnEndedAt: now,
      lastOutcome: "completed",
      errorCount: 0,
      lastError: null,
      updatedAt: now,
    });
    store.resolveAlertsForMember(
      member.id,
      ["stall", "supervisor_health"],
      now,
    );
    notifyAllianceChanged(bb, now, [member.id]);
  });

  bb.events.on("thread.failed", ({ thread, error }) => {
    const now = nowFn();
    const member = store.member(thread.id);
    if (!member) return;
    const errorCount = member.errorCount + 1;
    store.updateMember(member.id, {
      activeTurnStartedAt: null,
      lastTurnEndedAt: now,
      lastOutcome: "error",
      errorCount,
      lastError: error ?? "Thread failed",
      updatedAt: now,
    });
    if (member.role === "supervisor") {
      store.upsertAlert({
        id: `supervisor-health:${member.id}`,
        roomId: member.roomId,
        memberId: member.id,
        kind: "supervisor_health",
        severity: "critical",
        title: `Supervisor thread failed: ${member.id}`,
        detail: error ?? "Supervisor entered error status.",
        now,
      });
    }
    notifyAllianceChanged(bb, now, [member.id]);
  });

  bb.events.on("turn.failed", (event) => {
    const now = nowFn();
    const member = store.member(event.threadId);
    if (!member) return;
    const detail = event.errorInfo
      ? `${event.errorInfo.category}${event.errorInfo.providerCode ? ` (${event.errorInfo.providerCode})` : ""}`
      : "Turn failed";
    store.updateMember(member.id, {
      activeTurnStartedAt: null,
      lastTurnEndedAt: now,
      lastOutcome: "error",
      errorCount: member.errorCount + 1,
      lastError: detail,
      updatedAt: now,
    });
    notifyAllianceChanged(bb, now, [member.id]);
  });

  bb.events.on("thread.archived", ({ thread }) => {
    const now = nowFn();
    const member = store.member(thread.id);
    if (!member) return;
    store.updateMember(member.id, {
      archivedAt: thread.archivedAt ?? now,
      activeTurnStartedAt: null,
      handbackPhase: "archived",
      updatedAt: now,
    });
    store.resolveAlertsForMember(
      member.id,
      [
        "stall",
        "approval_timeout",
        "quiescent_deadlock",
        "needs_human",
        "supervisor_health",
      ],
      now,
    );
    notifyAllianceChanged(bb, now, [member.id]);
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    const now = nowFn();
    const member = store.member(thread.id);
    if (!member) return;
    store.updateMember(member.id, {
      archivedAt: thread.deletedAt ?? now,
      activeTurnStartedAt: null,
      handbackPhase: "archived",
      updatedAt: now,
    });
    store.resolveAlertsForMember(
      member.id,
      [
        "stall",
        "approval_timeout",
        "quiescent_deadlock",
        "needs_human",
        "supervisor_health",
      ],
      now,
    );
    notifyAllianceChanged(bb, now, [member.id]);
  });

  bb.events.on("thread.unarchived", ({ thread }) => {
    const now = nowFn();
    const member = store.member(thread.id);
    if (!member) return;
    store.updateMember(member.id, {
      archivedAt: null,
      handbackPhase:
        member.handbackPhase === "archived" ? "waiting" : member.handbackPhase,
      updatedAt: now,
    });
    notifyAllianceChanged(bb, now, [member.id]);
  });

  bb.events.on("interaction.pending", ({ thread }) => {
    const now = nowFn();
    const member = store.member(thread.id);
    if (!member) return;
    store.updateMember(member.id, {
      pendingInteractionCount: Math.max(1, member.pendingInteractionCount + 1),
      pendingInteractionSince: member.pendingInteractionSince ?? now,
      updatedAt: now,
    });
    notifyAllianceChanged(bb, now, [member.id]);
  });
}

function laneMemberIds(
  roomMembers: readonly Member[],
  target: Member,
  store: AllianceStore,
): Set<string> {
  const ids = new Set<string>([target.id]);
  const queue = [target.id];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const candidate of roomMembers) {
      if (ids.has(candidate.id)) continue;
      if (candidate.parentId === current || candidate.ownerId === current) {
        ids.add(candidate.id);
        queue.push(candidate.id);
      }
    }
  }
  for (const ownerId of decisionChain(store, target.id)) {
    ids.add(ownerId);
  }
  return ids;
}

function pickAvailableOwner(
  store: AllianceStore,
  memberId: string,
  liveThreads: ReadonlyMap<string, ThreadItem>,
  skipIds: ReadonlySet<string> = new Set(),
): Member | null {
  for (const ownerId of decisionChain(store, memberId)) {
    if (skipIds.has(ownerId)) continue;
    const owner = store.member(ownerId);
    if (!owner || owner.archivedAt !== null) continue;
    if (owner.errorCount >= 3 || owner.pendingInteractionCount > 0) continue;
    const live = liveThreads.get(ownerId);
    if (
      live &&
      (live.archivedAt !== null ||
        live.deletedAt !== null ||
        live.status === "error")
    ) {
      continue;
    }
    return owner;
  }
  return null;
}

export interface WatcherSweepResult {
  alertsCreated: number;
  digestsSent: number;
  escalationsSent: number;
}

const activeSweeps = new WeakMap<AllianceStore, Promise<WatcherSweepResult>>();

export async function runWatcherSweep(
  bb: BbPluginApi,
  store: AllianceStore,
  now: number = Date.now(),
): Promise<WatcherSweepResult> {
  const inFlight = activeSweeps.get(store);
  if (inFlight) {
    return inFlight;
  }
  const run = executeWatcherSweep(bb, store, now).finally(() => {
    if (activeSweeps.get(store) === run) {
      activeSweeps.delete(store);
    }
  });
  activeSweeps.set(store, run);
  return run;
}

async function executeWatcherSweep(
  bb: BbPluginApi,
  store: AllianceStore,
  now: number,
): Promise<WatcherSweepResult> {
  let alertsCreated = 0;
  let escalationsSent = 0;
  let changed = false;
  const changedMemberIds = new Set<string>();

  const liveThreads = new Map<string, ThreadItem>();
  try {
    const listed = await bb.sdk.threads.list({
      includeHidden: true,
      limit: 500,
    });
    for (const thread of listed) {
      liveThreads.set(thread.id, thread);
    }
  } catch {
    liveThreads.clear();
  }

  for (const member of store.members()) {
    if (member.archivedAt !== null) continue;
    const live = liveThreads.get(member.id);
    if (live && (live.archivedAt !== null || live.deletedAt !== null)) {
      store.updateMember(member.id, {
        archivedAt: live.archivedAt ?? live.deletedAt ?? now,
        handbackPhase: "archived",
        updatedAt: now,
      });
      changed = true;
      changedMemberIds.add(member.id);
      continue;
    }

    const room = store.room(member.roomId);
    if (
      live?.environmentId &&
      (!member.cwd ||
        !member.hostId ||
        member.environmentId !== live.environmentId ||
        (member.isWorktree && room?.cwd === member.cwd))
    ) {
      const envDetails = await resolveEnvironmentDetails(
        bb,
        live.environmentId,
      );
      if (
        (envDetails.path && envDetails.path !== member.cwd) ||
        (envDetails.hostId && envDetails.hostId !== member.hostId) ||
        (envDetails.isWorktree && !member.isWorktree) ||
        live.environmentId !== member.environmentId
      ) {
        store.updateMember(member.id, {
          ...(envDetails.path ? { cwd: envDetails.path } : {}),
          ...(envDetails.hostId ? { hostId: envDetails.hostId } : {}),
          ...(envDetails.isWorktree ? { isWorktree: true } : {}),
          environmentId: live.environmentId,
          updatedAt: now,
        });
        changed = true;
        changedMemberIds.add(member.id);
      }
    }

    if (
      member.role === "supervisor" &&
      (member.errorCount > 0 || live?.status === "error")
    ) {
      const alertId = `supervisor-health:${member.id}`;
      const already = store
        .alerts({
          roomId: member.roomId,
          memberId: member.id,
          unackedOnly: true,
        })
        .some((a) => a.id === alertId);
      store.upsertAlert({
        id: alertId,
        roomId: member.roomId,
        memberId: member.id,
        kind: "supervisor_health",
        severity: "critical",
        title: `Supervisor degraded: ${member.id}`,
        detail:
          member.lastError ??
          "Supervisor thread is in error state and cannot receive Observer digests.",
        now,
      });
      if (!already) {
        alertsCreated += 1;
        changed = true;
        changedMemberIds.add(member.id);
        const recipient =
          pickAvailableOwner(store, member.id, liveThreads) ??
          store
            .members(member.roomId)
            .find((m) => m.role === "hq" && m.archivedAt === null) ??
          null;
        if (recipient) {
          try {
            await bb.sdk.threads.send({
              threadId: recipient.id,
              input: [
                {
                  type: "text",
                  text: `Supervisor health alert: ${member.id} is degraded (${member.lastError ?? "error"}). Lane digests cannot reach it until recovered or replaced.`,
                  mentions: [],
                },
              ],
              mode: "queue-if-active",
            });
            escalationsSent += 1;
          } catch {
            bb.log.warn(`Failed sending supervisor alert to ${recipient.id}`);
          }
        }
      }
    }

    if (
      member.pendingInteractionCount > 0 &&
      member.pendingInteractionSince !== null &&
      now - member.pendingInteractionSince >= APPROVAL_TIMEOUT_MS
    ) {
      const alertId = `approval-timeout:${member.id}:${member.pendingInteractionSince}`;
      const exists = store
        .alerts({
          roomId: member.roomId,
          memberId: member.id,
          unackedOnly: true,
        })
        .some((a) => a.id === alertId);
      if (!exists) {
        const ageMin = Math.floor(
          (now - member.pendingInteractionSince) / 60_000,
        );
        const detail = `${member.role} ${member.id} has a pending interaction waiting ${ageMin}m. Inspect via bb thread interactions list ${member.id}.`;
        store.upsertAlert({
          id: alertId,
          roomId: member.roomId,
          memberId: member.id,
          kind: "approval_timeout",
          severity: "warn",
          title: `Approval timeout: ${member.role} ${member.id}`,
          detail,
          now,
        });
        enqueueObserverAnomaly(
          store,
          member,
          {
            kind: "approval_timeout",
            topic: `approval:${member.id}:${member.pendingInteractionSince}`,
            what: detail,
          },
          now,
        );
        alertsCreated += 1;
        changed = true;
        changedMemberIds.add(member.id);
      }
    }

    if (
      member.activeTurnStartedAt !== null &&
      now - member.activeTurnStartedAt >= STALL_TIMEOUT_MS
    ) {
      const alertId = `stall:${member.id}:${member.activeTurnStartedAt}`;
      const exists = store
        .alerts({
          roomId: member.roomId,
          memberId: member.id,
          unackedOnly: true,
        })
        .some((a) => a.id === alertId);
      if (!exists) {
        const ageMin = Math.floor((now - member.activeTurnStartedAt) / 60_000);
        const detail = `${member.role} ${member.id} active turn running for ${ageMin}m without settling.`;
        store.upsertAlert({
          id: alertId,
          roomId: member.roomId,
          memberId: member.id,
          kind: "stall",
          severity: "warn",
          title: `Long-running turn stall: ${member.role} ${member.id}`,
          detail,
          now,
        });
        enqueueObserverAnomaly(
          store,
          member,
          {
            kind: "stall",
            topic: `stall:${member.id}:${member.activeTurnStartedAt}`,
            what: detail,
          },
          now,
        );
        alertsCreated += 1;
        changed = true;
        changedMemberIds.add(member.id);
      }
    }
  }

  for (const room of store.rooms()) {
    if (room.status === "closed") continue;
    const roomMembers = store
      .members(room.id)
      .filter((m) => m.archivedAt === null);
    if (roomMembers.length === 0) continue;

    const roomObligations = store.obligations({
      roomId: room.id,
      state: "open",
    });

    for (const candidate of roomMembers) {
      if (candidate.role === "supervisor" || candidate.role === "hq") continue;
      if (candidate.decision !== "open") continue;
      if (candidate.lastOutcome !== "completed") continue;
      if (
        candidate.handbackPhase !== "review" &&
        candidate.handbackPhase !== "blocked"
      ) {
        continue;
      }
      if (candidate.needsHumanSince !== null) continue;
      if (candidate.lastTurnEndedAt === null) continue;
      if (now - candidate.lastTurnEndedAt < QUIESCENT_DEADLOCK_MS) continue;

      const laneIds = laneMemberIds(roomMembers, candidate, store);
      const laneBusy = roomMembers.some((m) => {
        if (!laneIds.has(m.id)) return false;
        if (m.activeTurnStartedAt !== null || m.pendingInteractionCount > 0) {
          return true;
        }
        const live = liveThreads.get(m.id);
        return (
          live !== undefined &&
          (live.status === "active" ||
            live.status === "pending" ||
            live.status === "starting")
        );
      });
      if (laneBusy) continue;

      const laneUnmetObligation = roomObligations.some(
        (o) =>
          o.ownerId !== null &&
          laneIds.has(o.ownerId) &&
          o.conditions.some(
            (c) =>
              !o.observations.some(
                (obs) => obs.conditionId === c.id && obs.validUntil > now,
              ),
          ),
      );
      if (laneUnmetObligation) continue;

      if (
        candidate.lastQuiescentAlertAt !== null &&
        now - candidate.lastQuiescentAlertAt < QUIESCENT_REPEAT_MS
      ) {
        continue;
      }

      const ageMin = Math.max(
        1,
        Math.floor((now - candidate.lastTurnEndedAt) / 60_000),
      );
      const count = candidate.quiescentAlerts;

      if (count >= QUIESCENT_MAX_ALERTS) {
        const reason = `Quiescent deadlock: ${candidate.role} ${candidate.id} undecided for ${ageMin}m after ${count} alerts; Human action required.`;
        store.updateMember(candidate.id, {
          needsHumanSince: now,
          needsHumanReason: reason,
          updatedAt: now,
        });
        store.upsertAlert({
          id: `needs-human:${candidate.id}:${candidate.lastTurnEndedAt}`,
          roomId: room.id,
          memberId: candidate.id,
          kind: "needs_human",
          severity: "critical",
          title: `Human decision required: ${candidate.role} ${candidate.id}`,
          detail: reason,
          now,
        });
        alertsCreated += 1;
        changed = true;
        changedMemberIds.add(candidate.id);
        continue;
      }

      const nearestOwner = pickAvailableOwner(store, candidate.id, liveThreads);

      if (count < QUIESCENT_MAX_ALERTS - 1) {
        if (nearestOwner) {
          const nextCount = count + 1;
          try {
            await bb.sdk.threads.send({
              threadId: nearestOwner.id,
              input: [
                {
                  type: "text",
                  text: `Quiescent deadlock notice (${nextCount}/${QUIESCENT_MAX_ALERTS}): ${candidate.role} ${candidate.id} handed back (${candidate.handbackPhase}) ${ageMin}m ago with no decision. Run bb alliance accept|reject|close --thread ${candidate.id}.`,
                  mentions: [],
                },
              ],
              mode: "queue-if-active",
            });
            store.updateMember(candidate.id, {
              quiescentAlerts: nextCount,
              lastQuiescentAlertAt: now,
              updatedAt: now,
            });
            store.upsertAlert({
              id: `quiescent:${candidate.id}:${nextCount}`,
              roomId: room.id,
              memberId: candidate.id,
              kind: "quiescent_deadlock",
              severity: "warn",
              title: `Quiescent lane (${nextCount}/${QUIESCENT_MAX_ALERTS}): ${candidate.id}`,
              detail: `Sent reminder ${nextCount} to ${nearestOwner.role} ${nearestOwner.id}.`,
              now,
            });
            escalationsSent += 1;
            alertsCreated += 1;
            changed = true;
            changedMemberIds.add(candidate.id);
          } catch {
            bb.log.warn(
              `Failed sending quiescent notice to ${nearestOwner.id}`,
            );
          }
        } else {
          const reason = `Quiescent deadlock: ${candidate.role} ${candidate.id} undecided for ${ageMin}m with no available owner.`;
          store.updateMember(candidate.id, {
            quiescentAlerts: QUIESCENT_MAX_ALERTS,
            lastQuiescentAlertAt: now,
            needsHumanSince: now,
            needsHumanReason: reason,
            updatedAt: now,
          });
          store.upsertAlert({
            id: `needs-human:${candidate.id}:${candidate.lastTurnEndedAt}`,
            roomId: room.id,
            memberId: candidate.id,
            kind: "needs_human",
            severity: "critical",
            title: `Human decision required: ${candidate.id}`,
            detail: reason,
            now,
          });
          alertsCreated += 1;
          changed = true;
          changedMemberIds.add(candidate.id);
        }
        continue;
      }

      const skip = new Set<string>(nearestOwner ? [nearestOwner.id] : []);
      const higherOwner =
        pickAvailableOwner(store, candidate.id, liveThreads, skip) ??
        roomMembers.find(
          (m) =>
            m.role === "hq" &&
            m.id !== candidate.id &&
            !skip.has(m.id) &&
            m.errorCount < 3,
        ) ??
        null;

      if (higherOwner) {
        try {
          await bb.sdk.threads.send({
            threadId: higherOwner.id,
            input: [
              {
                type: "text",
                text: `Quiescent deadlock escalation (${QUIESCENT_MAX_ALERTS}/${QUIESCENT_MAX_ALERTS}): ${candidate.role} ${candidate.id} undecided for ${ageMin}m; nearest owner ${nearestOwner?.id ?? "none"} did not act. Decide or reassign.`,
                mentions: [],
              },
            ],
            mode: "queue-if-active",
          });
          store.updateMember(candidate.id, {
            quiescentAlerts: QUIESCENT_MAX_ALERTS,
            lastQuiescentAlertAt: now,
            updatedAt: now,
          });
          store.upsertAlert({
            id: `quiescent:${candidate.id}:${QUIESCENT_MAX_ALERTS}`,
            roomId: room.id,
            memberId: candidate.id,
            kind: "quiescent_deadlock",
            severity: "warn",
            title: `Quiescent escalation (${QUIESCENT_MAX_ALERTS}/${QUIESCENT_MAX_ALERTS}): ${candidate.id}`,
            detail: `Escalated to ${higherOwner.role} ${higherOwner.id}.`,
            now,
          });
          escalationsSent += 1;
          alertsCreated += 1;
          changed = true;
          changedMemberIds.add(candidate.id);
        } catch {
          bb.log.warn(`Failed escalating quiescent lane to ${higherOwner.id}`);
        }
      } else {
        const reason = `Quiescent deadlock: ${candidate.role} ${candidate.id} undecided for ${ageMin}m after ${count} alerts with no higher owner; Human action required.`;
        store.updateMember(candidate.id, {
          quiescentAlerts: QUIESCENT_MAX_ALERTS,
          lastQuiescentAlertAt: now,
          needsHumanSince: now,
          needsHumanReason: reason,
          updatedAt: now,
        });
        store.upsertAlert({
          id: `needs-human:${candidate.id}:${candidate.lastTurnEndedAt}`,
          roomId: room.id,
          memberId: candidate.id,
          kind: "needs_human",
          severity: "critical",
          title: `Human decision required: ${candidate.id}`,
          detail: reason,
          now,
        });
        alertsCreated += 1;
        changed = true;
        changedMemberIds.add(candidate.id);
      }
    }
  }

  const digestsSent = await flushDueObserverDigests(bb, store, now);
  if (changed || digestsSent > 0) {
    notifyAllianceChanged(bb, now, [...changedMemberIds]);
  }

  return { alertsCreated, digestsSent, escalationsSent };
}
