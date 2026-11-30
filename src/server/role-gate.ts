import { realpathSync } from "node:fs";
import path from "node:path";
import {
  experimental_getHostPathComparisonKey,
  experimental_normalizeHostPath,
  type MessageDispatchHookContext,
  type MessageDispatchHookDecision,
} from "@get-bb/plugin-sdk";
import { type Member, type Role, RoleSchema } from "../shared/contracts.js";
import type { AllianceStore } from "./store.js";

export const ROLE_CHILDREN: Readonly<Record<Role, readonly Role[]>> = {
  hq: ["lead", "supervisor", "peer", "lens"],
  lead: ["peer", "lens"],
  supervisor: [],
  peer: [],
  lens: [],
};

export const WRITABLE_ROLES: ReadonlySet<Role> = new Set(["lead", "peer"]);

export const SUPERVISOR_CREATES_NOTHING =
  "Supervisor creates zero threads; advise the Lead or escalate to HQ instead.";

function normalizePath(targetPath: string, remote = false): string {
  if (!remote) {
    try {
      return realpathSync(targetPath);
    } catch {
      return (
        experimental_getHostPathComparisonKey(targetPath) ??
        experimental_normalizeHostPath(targetPath) ??
        path.resolve(targetPath)
      );
    }
  }
  return (
    experimental_getHostPathComparisonKey(targetPath) ??
    experimental_normalizeHostPath(targetPath) ??
    targetPath
  );
}

export function canSpawnRole(
  parentRole: Role | null,
  childRole: Role,
): { allowed: true } | { allowed: false; reason: string } {
  if (parentRole === null) {
    return { allowed: true };
  }
  const allowed = ROLE_CHILDREN[parentRole];
  if (allowed.includes(childRole)) {
    return { allowed: true };
  }
  if (parentRole === "supervisor") {
    return { allowed: false, reason: SUPERVISOR_CREATES_NOTHING };
  }
  return {
    allowed: false,
    reason: `Role ${parentRole} cannot spawn role ${childRole} (allowed: ${allowed.length > 0 ? allowed.join(", ") : "none"}).`,
  };
}

export function responsibleOwner(
  member: Pick<Member, "ownerId" | "parentId">,
): string | null {
  return member.ownerId ?? member.parentId;
}

export function decisionChain(
  store: AllianceStore,
  memberId: string,
): string[] {
  const chain: string[] = [];
  const seen = new Set<string>([memberId]);
  let current = store.member(memberId);
  let nextOwner = current ? responsibleOwner(current) : null;

  while (nextOwner && !seen.has(nextOwner)) {
    chain.push(nextOwner);
    seen.add(nextOwner);
    current = store.member(nextOwner);
    nextOwner = current ? responsibleOwner(current) : null;
  }

  return chain;
}

export function authorizeDecision(
  store: AllianceStore,
  targetMemberId: string,
  actorThreadId: string | null,
): void {
  const target = store.member(targetMemberId);
  if (!target) {
    throw new Error(`Unknown Alliance member: ${targetMemberId}`);
  }
  if (actorThreadId === targetMemberId) {
    throw new Error(
      "Self-acceptance is forbidden; the responsible owner chain or Human must decide.",
    );
  }
  if (actorThreadId === null) {
    return;
  }
  const actor = store.member(actorThreadId);
  if (actor && (actor.role === "peer" || actor.role === "lens")) {
    throw new Error(
      `Role ${actor.role} cannot decide acceptance or rejection.`,
    );
  }
  if (actor && actor.role === "supervisor") {
    throw new Error(
      "Supervisor advises only and never decides acceptance or rejection.",
    );
  }
  if (decisionChain(store, targetMemberId).includes(actorThreadId)) {
    return;
  }
  if (!actor) {
    throw new Error(
      `Unknown deciding thread ${actorThreadId}; decide from an owner thread or as Human outside agent sessions.`,
    );
  }
  throw new Error(
    `Thread ${actorThreadId} (${actor.role}) is outside the responsible owner chain of ${targetMemberId}.`,
  );
}

export function findConcurrentWriterCollision(
  store: AllianceStore,
  opts: {
    threadId?: string | null;
    childRole: Role;
    parentId?: string | null;
    cwd: string;
    isWorktree?: boolean;
    hostId?: string | null;
    isRemoteHost?: boolean;
  },
): string | null {
  if (!WRITABLE_ROLES.has(opts.childRole) || opts.isWorktree) {
    return null;
  }

  const remote = Boolean(opts.isRemoteHost);
  const targetCwd = normalizePath(opts.cwd, remote);
  const parent = opts.parentId ? store.member(opts.parentId) : null;
  const members = store.members();

  for (const member of members) {
    if (opts.threadId && member.id === opts.threadId) continue;
    if (!WRITABLE_ROLES.has(member.role)) continue;
    if (member.archivedAt !== null) continue;
    if (member.decision === "accepted" || member.decision === "closed")
      continue;
    if (opts.hostId && member.hostId && opts.hostId !== member.hostId) {
      continue;
    }

    if (
      parent &&
      member.id === parent.id &&
      parent.role === "lead" &&
      opts.childRole === "peer"
    ) {
      continue;
    }

    if (
      opts.threadId &&
      member.parentId === opts.threadId &&
      opts.childRole === "lead" &&
      member.role === "peer"
    ) {
      continue;
    }

    const room = store.room(member.roomId);
    const memberCwd = member.cwd ?? room?.cwd;
    if (!memberCwd || normalizePath(memberCwd, remote) !== targetCwd) continue;
    if (
      member.isWorktree &&
      room?.cwd &&
      normalizePath(memberCwd, remote) === normalizePath(room.cwd, remote)
    ) {
      continue;
    }

    return `Concurrent writer collision in ${targetCwd}: writable ${member.role} (${member.id}) already occupies this checkout. Spawn with --new-environment worktree (or --worktree).`;
  }

  return null;
}

export function findHostRoomWriterCollision(
  store: AllianceStore,
  opts: {
    threadId?: string | null;
    childRole: Role;
    parentId?: string | null;
    roomId: string;
    hostId: string;
    isWorktree?: boolean;
  },
): string | null {
  if (!WRITABLE_ROLES.has(opts.childRole) || opts.isWorktree) {
    return null;
  }

  const parent = opts.parentId ? store.member(opts.parentId) : null;
  const members = store.members(opts.roomId);

  for (const member of members) {
    if (opts.threadId && member.id === opts.threadId) continue;
    if (!WRITABLE_ROLES.has(member.role)) continue;
    if (member.isWorktree) continue;
    if (member.archivedAt !== null || member.handbackPhase === "archived") {
      continue;
    }
    if (member.decision === "accepted" || member.decision === "closed") {
      continue;
    }
    if (member.hostId !== opts.hostId) continue;

    if (
      parent &&
      member.id === parent.id &&
      parent.role === "lead" &&
      opts.childRole === "peer"
    ) {
      continue;
    }

    if (
      opts.threadId &&
      member.parentId === opts.threadId &&
      opts.childRole === "lead" &&
      member.role === "peer"
    ) {
      continue;
    }

    return `Concurrent writer collision in room ${opts.roomId} on host ${opts.hostId}: writable ${member.role} (${member.id}) already occupies the non-worktree checkout. Spawn with --worktree or target another machine.`;
  }

  return null;
}

export function isHqReservedWorkspace(
  cwd: string,
  hqWorkspaces: readonly string[],
  isRemoteHost = false,
): boolean {
  if (hqWorkspaces.length === 0) return false;
  const normalized = normalizePath(cwd, isRemoteHost);
  return hqWorkspaces.some(
    (reserved) => normalizePath(reserved, isRemoteHost) === normalized,
  );
}

export function validateSpawnRequest(
  store: AllianceStore,
  opts: {
    threadId?: string | null;
    parentThreadId: string | null;
    childRole: Role;
    cwd: string | null;
    isWorktree: boolean;
    hqWorkspaces?: readonly string[];
    hostId?: string | null;
    roomId?: string | null;
    isRemoteHost?: boolean;
  },
): void {
  const parent = opts.parentThreadId ? store.member(opts.parentThreadId) : null;
  if (parent) {
    const spawnCheck = canSpawnRole(parent.role, opts.childRole);
    if (!spawnCheck.allowed) {
      throw new Error(spawnCheck.reason);
    }
  }

  if (opts.cwd === null) {
    if (opts.roomId && opts.hostId) {
      const collision = findHostRoomWriterCollision(store, {
        threadId: opts.threadId,
        childRole: opts.childRole,
        parentId: opts.parentThreadId,
        roomId: opts.roomId,
        hostId: opts.hostId,
        isWorktree: opts.isWorktree,
      });
      if (collision) {
        throw new Error(collision);
      }
    }
    return;
  }

  if (
    opts.childRole !== "hq" &&
    opts.hqWorkspaces &&
    isHqReservedWorkspace(opts.cwd, opts.hqWorkspaces, opts.isRemoteHost)
  ) {
    throw new Error(
      `Role ${opts.childRole} cannot run in HQ-reserved workspace ${opts.cwd}; target the project checkout or a worktree instead.`,
    );
  }

  const collision = findConcurrentWriterCollision(store, {
    threadId: opts.threadId,
    childRole: opts.childRole,
    parentId: opts.parentThreadId,
    cwd: opts.cwd,
    isWorktree: opts.isWorktree,
    hostId: opts.hostId,
    isRemoteHost: opts.isRemoteHost,
  });
  if (collision) {
    throw new Error(collision);
  }
}

export function evaluateDispatchGate(
  store: AllianceStore,
  ctx: MessageDispatchHookContext,
  hqWorkspaces: readonly string[] = [],
  isRemoteHostFn?: (hostId: string | null) => boolean,
): MessageDispatchHookDecision {
  const member = store.member(ctx.thread.id);
  const senderId =
    typeof ctx.senderThreadId === "string" && ctx.senderThreadId !== "mixed"
      ? ctx.senderThreadId
      : ctx.parentThreadId;
  const sender = senderId ? store.member(senderId) : null;

  if (ctx.attempt === "start-turn" && sender && !member) {
    if (
      sender.role === "supervisor" ||
      sender.role === "peer" ||
      sender.role === "lens"
    ) {
      return {
        action: "reject",
        message:
          sender.role === "supervisor"
            ? SUPERVISOR_CREATES_NOTHING
            : `Role ${sender.role} cannot spawn or initiate child Alliance threads.`,
      };
    }
  }

  const metaRole = RoleSchema.safeParse(
    (ctx.experimental_submission?.data as Record<string, unknown> | undefined)
      ?.role,
  );
  const effectiveRole =
    member?.role ?? (metaRole.success ? metaRole.data : null);

  if (!effectiveRole) {
    return { action: "proceed" };
  }

  if (ctx.attempt === "start-turn" && sender && member) {
    const check = canSpawnRole(sender.role, effectiveRole);
    if (!check.allowed && member.parentId === sender.id) {
      return { action: "reject", message: check.reason };
    }
  }

  const envIsWorktree =
    ctx.environment?.workspaceProvisionType === "managed-worktree" ||
    ctx.environment?.isWorktree === true;
  const resolvedHostId =
    ctx.host?.id ?? ctx.environment?.hostId ?? member?.hostId ?? null;
  const isRemoteHost = isRemoteHostFn ? isRemoteHostFn(resolvedHostId) : false;
  const resolvedEnvPath = ctx.environment?.path
    ? isRemoteHost
      ? (experimental_normalizeHostPath(ctx.environment.path) ??
        ctx.environment.path)
      : (experimental_normalizeHostPath(ctx.environment.path) ??
        path.resolve(ctx.environment.path))
    : null;

  if (member) {
    const patch: Partial<Member> = {};
    if (ctx.environment) {
      if (resolvedEnvPath && resolvedEnvPath !== member.cwd) {
        patch.cwd = resolvedEnvPath;
      }
      if (ctx.environment.id && ctx.environment.id !== member.environmentId) {
        patch.environmentId = ctx.environment.id;
      }
      if (envIsWorktree && !member.isWorktree) {
        patch.isWorktree = true;
      }
    }
    if (resolvedHostId && resolvedHostId !== member.hostId) {
      patch.hostId = resolvedHostId;
    }
    if (Object.keys(patch).length > 0) {
      store.updateMember(member.id, patch);
    }
  }

  const envPath = resolvedEnvPath ?? member?.cwd;
  if (
    ctx.attempt === "start-turn" &&
    envPath &&
    effectiveRole !== "hq" &&
    isHqReservedWorkspace(envPath, hqWorkspaces, isRemoteHost)
  ) {
    return {
      action: "reject",
      message: `Role ${effectiveRole} cannot dispatch in HQ-reserved workspace ${envPath}.`,
    };
  }

  const isWorktree = envIsWorktree || Boolean(member?.isWorktree);

  if (
    ctx.attempt === "start-turn" &&
    envPath &&
    WRITABLE_ROLES.has(effectiveRole)
  ) {
    const collision = findConcurrentWriterCollision(store, {
      threadId: ctx.thread.id,
      childRole: effectiveRole,
      parentId: member?.parentId ?? ctx.parentThreadId,
      cwd: envPath,
      isWorktree,
      hostId: resolvedHostId,
      isRemoteHost,
    });
    if (collision) {
      return { action: "reject", message: collision };
    }
  }

  return { action: "proceed" };
}
