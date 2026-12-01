import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { RoleSchema } from "../shared/contracts.js";
import type { AllianceStore } from "./store.js";

export const HEARTBEAT_KEY_PREFIX = "heartbeat:";
export const HEARTBEAT_DEFAULT_HOURS = 2;
export const HEARTBEAT_MAX_HOURS = 8;
export const HEARTBEAT_DEFAULT_MAX_TICKS = 4;
export const HEARTBEAT_MAX_TICKS_LIMIT = 12;
export const HEARTBEAT_MIN_EVERY_MINUTES = 5;

export const HeartbeatRoleSchema = z.enum(["hq", "lead"]);
export type HeartbeatRole = z.infer<typeof HeartbeatRoleSchema>;

export const HeartbeatEntrySchema = z.object({
  threadId: z.string().min(1),
  role: HeartbeatRoleSchema,
  everyMinutes: z.number().int().min(HEARTBEAT_MIN_EVERY_MINUTES).max(240),
  nextAt: z.number(),
  until: z.number(),
  maxTicks: z.number().int().min(1).max(HEARTBEAT_MAX_TICKS_LIMIT),
  ticksSent: z.number().int().nonnegative(),
  createdAt: z.number(),
});
export type HeartbeatEntry = z.infer<typeof HeartbeatEntrySchema>;

export const HEARTBEAT_PROMPTS: Readonly<Record<HeartbeatRole, string>> = {
  lead: "[Alliance heartbeat] Check recent outputs/logs (bb thread output/log) of active Peers for drift against the outcome contract and budget. Redirect early with bb alliance tell --steer if needed; otherwise end quietly without replying. Run bb alliance heartbeat off when no Peers are running.",
  hq: "[Alliance heartbeat] Check recent progress of active Leads and Peers against the requirement table and mandatory constraints. Intervene only on real drift, repeated failures, or dead/blocked lanes; otherwise end quietly without replying. Run bb alliance heartbeat off when active lanes settle.",
};

type LiveThreadItem = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["list"]>
>[number];

function readRoleFromMetadata(metadata: unknown): string | null {
  if (
    typeof metadata !== "object" ||
    metadata === null ||
    Array.isArray(metadata)
  ) {
    return null;
  }
  const value = (metadata as Record<string, unknown>).role;
  return typeof value === "string" ? value : null;
}

export async function resolveHeartbeatRole(
  bb: BbPluginApi,
  store: AllianceStore,
  threadId: string,
): Promise<HeartbeatRole> {
  let rawRole: string | null = store.member(threadId)?.role ?? null;
  if (!rawRole) {
    try {
      const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
      rawRole = readRoleFromMetadata(meta.metadata);
    } catch {
      rawRole = null;
    }
  }
  const parsedRole = RoleSchema.safeParse(rawRole);
  if (!parsedRole.success) {
    throw new Error(
      `Thread ${threadId} has no Alliance role; only HQ or Lead threads may run a heartbeat.`,
    );
  }
  const allowed = HeartbeatRoleSchema.safeParse(parsedRole.data);
  if (!allowed.success) {
    throw new Error(
      `Role ${parsedRole.data} does not run a heartbeat; only HQ or Lead threads may enable heartbeat.`,
    );
  }
  return allowed.data;
}

export async function setHeartbeat(
  bb: BbPluginApi,
  store: AllianceStore,
  opts: {
    threadId: string;
    everyMinutes: number;
    hours?: number;
    maxTicks?: number;
    now?: number;
  },
): Promise<HeartbeatEntry> {
  const role = await resolveHeartbeatRole(bb, store, opts.threadId);
  const now = opts.now ?? Date.now();
  const hours = opts.hours ?? HEARTBEAT_DEFAULT_HOURS;
  const maxTicks = opts.maxTicks ?? HEARTBEAT_DEFAULT_MAX_TICKS;
  if (opts.everyMinutes < HEARTBEAT_MIN_EVERY_MINUTES) {
    throw new Error(
      `--every must be at least ${HEARTBEAT_MIN_EVERY_MINUTES} minutes to avoid excessive wakeups.`,
    );
  }
  const entry = HeartbeatEntrySchema.parse({
    threadId: opts.threadId,
    role,
    everyMinutes: opts.everyMinutes,
    nextAt: now + opts.everyMinutes * 60_000,
    until: now + hours * 3_600_000,
    maxTicks,
    ticksSent: 0,
    createdAt: now,
  });
  await bb.storage.kv.set(`${HEARTBEAT_KEY_PREFIX}${opts.threadId}`, entry);
  return entry;
}

export async function stopHeartbeat(
  bb: BbPluginApi,
  threadId: string,
): Promise<void> {
  await bb.storage.kv.delete(`${HEARTBEAT_KEY_PREFIX}${threadId}`);
}

export async function listHeartbeats(
  bb: BbPluginApi,
): Promise<HeartbeatEntry[]> {
  const keys = await bb.storage.kv.list(HEARTBEAT_KEY_PREFIX);
  const items: HeartbeatEntry[] = [];
  for (const key of keys) {
    const raw = await bb.storage.kv.get<unknown>(key);
    const parsed = HeartbeatEntrySchema.safeParse(raw);
    if (parsed.success) {
      items.push(parsed.data);
    }
  }
  return items.sort((a, b) => a.nextAt - b.nextAt);
}

function isOwnerWaitingOnHuman(
  store: AllianceStore,
  threadId: string,
): boolean {
  const member = store.member(threadId);
  if (!member) return false;
  return (
    member.archivedAt !== null ||
    member.needsHumanSince !== null ||
    member.pendingInteractionCount > 0 ||
    member.handbackPhase === "waiting" ||
    member.handbackPhase === "blocked" ||
    member.handbackPhase === "archived"
  );
}

function hasActiveWorkingDescendant(
  store: AllianceStore,
  ownerThreadId: string,
  liveThreads: ReadonlyMap<string, LiveThreadItem>,
): boolean {
  const descendants = new Set<string>();
  const queue: string[] = [ownerThreadId];
  const allMembers = store.members();

  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const member of allMembers) {
      if (member.archivedAt !== null || descendants.has(member.id)) continue;
      if (member.parentId === current || member.ownerId === current) {
        descendants.add(member.id);
        queue.push(member.id);
      }
    }
    for (const thread of liveThreads.values()) {
      if (
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        descendants.has(thread.id)
      ) {
        continue;
      }
      if (
        thread.parentThreadId === current ||
        thread.lifecycleOwnerThreadId === current
      ) {
        descendants.add(thread.id);
        queue.push(thread.id);
      }
    }
  }

  for (const id of descendants) {
    const member = store.member(id);
    if (member) {
      if (
        member.archivedAt !== null ||
        member.needsHumanSince !== null ||
        member.pendingInteractionCount > 0
      ) {
        continue;
      }
    }
    const live = liveThreads.get(id);
    if (live) {
      if (live.archivedAt !== null || live.deletedAt !== null) continue;
      if (live.status === "active" || live.status === "starting") {
        return true;
      }
      continue;
    }
    if (member && member.activeTurnStartedAt !== null) {
      return true;
    }
  }

  return false;
}

export interface HeartbeatTickResult {
  checked: number;
  sent: number;
  removed: number;
}

export async function runHeartbeatTick(
  bb: BbPluginApi,
  store: AllianceStore,
  now: number = Date.now(),
): Promise<HeartbeatTickResult> {
  const keys = await bb.storage.kv.list(HEARTBEAT_KEY_PREFIX);
  let checked = 0;
  let sent = 0;
  let removed = 0;
  if (keys.length === 0) {
    return { checked, sent, removed };
  }

  const liveThreads = new Map<string, LiveThreadItem>();
  try {
    const listed = await bb.sdk.threads.list({
      includeHidden: true,
      limit: 500,
    });
    for (const item of listed) {
      liveThreads.set(item.id, item);
    }
  } catch {
    liveThreads.clear();
  }

  for (const key of keys) {
    checked += 1;
    try {
      const raw = await bb.storage.kv.get<unknown>(key);
      const parsed = HeartbeatEntrySchema.safeParse(raw);
      const threadId = key.slice(HEARTBEAT_KEY_PREFIX.length);
      if (!parsed.success || parsed.data.threadId !== threadId) {
        await bb.storage.kv.delete(key);
        removed += 1;
        continue;
      }
      const row = parsed.data;
      const thread =
        liveThreads.get(threadId) ??
        (await bb.sdk.threads.get({ threadId }).catch(() => null));
      if (
        !thread ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        isOwnerWaitingOnHuman(store, threadId) ||
        row.ticksSent >= row.maxTicks ||
        now >= row.until
      ) {
        await bb.storage.kv.delete(key);
        removed += 1;
        continue;
      }
      if (now < row.nextAt) continue;

      if (!hasActiveWorkingDescendant(store, threadId, liveThreads)) {
        await bb.storage.kv.delete(key);
        removed += 1;
        continue;
      }

      if (thread.status !== "idle") {
        await bb.storage.kv.set(key, {
          ...row,
          nextAt: now + row.everyMinutes * 60_000,
        });
        continue;
      }

      const nextTicksSent = row.ticksSent + 1;
      if (nextTicksSent >= row.maxTicks) {
        await bb.storage.kv.delete(key);
        removed += 1;
      } else {
        await bb.storage.kv.set(key, {
          ...row,
          ticksSent: nextTicksSent,
          nextAt: now + row.everyMinutes * 60_000,
        });
      }

      const text = `${HEARTBEAT_PROMPTS[row.role]} (tick ${nextTicksSent}/${row.maxTicks})`;
      await bb.sdk.threads.send({
        threadId,
        input: [{ type: "text", text, mentions: [] }],
        mode: "queue-if-active",
      });
      sent += 1;
    } catch {
      bb.log.warn(`Heartbeat tick failed for ${key}`);
    }
  }

  return { checked, sent, removed };
}
