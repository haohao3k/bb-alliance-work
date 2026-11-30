import type { Member, MonitorMemberView, MonitorState } from "./contracts.js";

export interface ActivityInput {
  status?: string | null;
  archivedAt?: number | null;
  deletedAt?: number | null;
  pendingInteractionCount?: number | null;
  runtimeDisplayStatus?: string | null;
}

export interface ActivityProjection {
  label: MonitorState;
  group: "working" | "attention" | "idle" | "other";
  order: number;
}

export function activityState(input: ActivityInput): ActivityProjection {
  if (input.deletedAt != null || input.archivedAt != null) {
    return { label: "Archived", group: "other", order: 5 };
  }
  if ((input.pendingInteractionCount ?? 0) > 0) {
    return { label: "Permission", group: "attention", order: 0 };
  }
  if (input.status === "error") {
    return { label: "Error", group: "attention", order: 0 };
  }
  if (input.status === "active") {
    return { label: "Working", group: "working", order: 1 };
  }
  if (
    input.status === "pending" ||
    input.status === "starting" ||
    input.status === "stopping" ||
    input.runtimeDisplayStatus === "provisioning"
  ) {
    return { label: "Starting", group: "working", order: 1 };
  }
  if (input.status === "idle") {
    return { label: "Idle", group: "idle", order: 2 };
  }
  return { label: "Unavailable", group: "attention", order: 0 };
}

export function relativeTime(
  timestamp: number | string | null | undefined,
  now: number = Date.now(),
): string {
  if (timestamp === null || timestamp === undefined) return "—";
  const ms =
    typeof timestamp === "number" ? timestamp : new Date(timestamp).getTime();
  const elapsed = now - ms;
  if (!Number.isFinite(elapsed)) return "—";
  const seconds = Math.max(0, Math.floor(elapsed / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

export function projectMonitorMember(
  member: Member,
  live: ActivityInput | undefined,
  title: string | null,
  activeAlertCount: number,
  openObligationCount: number,
): MonitorMemberView {
  const projected = activityState({
    status: live?.status ?? null,
    archivedAt: live?.archivedAt ?? member.archivedAt,
    deletedAt: live?.deletedAt ?? null,
    pendingInteractionCount:
      live?.pendingInteractionCount ?? member.pendingInteractionCount,
    runtimeDisplayStatus: live?.runtimeDisplayStatus ?? null,
  });

  return {
    id: member.id,
    roomId: member.roomId,
    role: member.role,
    ownerId: member.ownerId,
    parentId: member.parentId,
    title,
    monitorState: projected.label,
    decision: member.decision,
    handbackPhase: member.handbackPhase,
    needsHumanReason: member.needsHumanReason,
    activeAlertCount,
    openObligationCount,
    updatedAt: member.updatedAt,
    hostId: member.hostId,
    cwd: member.cwd,
  };
}
