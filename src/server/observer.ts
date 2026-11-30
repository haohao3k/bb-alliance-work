import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Member, ObserverDigest, Role } from "../shared/contracts.js";
import { decisionChain } from "./role-gate.js";
import type { AllianceStore } from "./store.js";

export const LANE_DIGEST_MS = 10 * 60_000;
export const LANE_NOTICE_MS = 6 * 3600_000;
const MAX_DIGEST_BODY = 2000;
const OBSERVED_ROLES: ReadonlySet<Role> = new Set(["lead", "peer", "lens"]);

export type LaneAnomalyKind =
  | "stall"
  | "silent"
  | "overdue"
  | "quota"
  | "rework"
  | "rethink"
  | "compaction"
  | "effort"
  | "escalation"
  | "budget"
  | "approval_timeout";

const OBSERVER_RULES =
  "Lane anomaly digest for the room Supervisor (information, not a task). You do not own or decide this work. Verify against primary records, advise the responsible owner once via bb thread tell --mode queue, escalate repeats to HQ, and record durable patterns in .alliance/lessons.md.";

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function digestRef(topic: string, observerId: string): string {
  return sha(`${topic}:${observerId}`).slice(0, 8);
}

function memberKindTag(memberId: string, kind: LaneAnomalyKind): string {
  return `[${kind} @${memberId.slice(0, 12)}]`;
}

export function selectObservers(
  store: AllianceStore,
  member: Member,
  exclude: readonly (string | null | undefined)[] = [],
): Member[] {
  if (!OBSERVED_ROLES.has(member.role)) return [];
  const owners = new Set(decisionChain(store, member.id));
  const excluded = new Set(exclude.filter((id): id is string => Boolean(id)));

  return store.members(member.roomId).filter((candidate) => {
    if (candidate.role !== "supervisor") return false;
    if (candidate.id === member.id) return false;
    if (excluded.has(candidate.id)) return false;
    if (owners.has(candidate.id)) return false;
    if (candidate.archivedAt !== null) return false;
    if (candidate.errorCount >= 3) return false;
    if (candidate.pendingInteractionCount > 0) return false;
    return true;
  });
}

export function enqueueObserverAnomaly(
  store: AllianceStore,
  member: Member,
  event: { kind: LaneAnomalyKind; topic: string; what: string },
  now: number = Date.now(),
  exclude: readonly (string | null | undefined)[] = [],
  expiresAt: number = now + LANE_NOTICE_MS,
): ObserverDigest[] {
  const createdOrUpdated: ObserverDigest[] = [];
  const observers = selectObservers(store, member, exclude);

  for (const observer of observers) {
    const ref = digestRef(event.topic, observer.id);
    const kindMarker = memberKindTag(member.id, event.kind);
    const line = `- [${event.kind} ${ref}] ${kindMarker} ${event.what.slice(0, 560)}`;

    const mine = store.observerDigests({
      roomId: member.roomId,
      observerId: observer.id,
    });

    if (
      mine.some(
        (d) =>
          (d.status === "pending" || d.status === "sent") &&
          d.body.includes(`[${event.kind} ${ref}]`),
      )
    ) {
      continue;
    }

    const pending = mine.filter((d) => d.status === "pending");
    if (pending.some((d) => d.body.includes(kindMarker))) {
      continue;
    }

    const lastSentAt = Math.max(0, ...mine.map((d) => d.sentAt ?? 0));
    const dueAt = Math.min(
      ...pending.map((d) => d.dueAt),
      Math.max(now, lastSentAt + LANE_DIGEST_MS),
    );

    for (const row of pending) {
      if (dueAt < row.dueAt) {
        store.updateObserverDigest(row.id, { dueAt });
      }
    }

    const fit = pending.find(
      (d) => `${d.body}\n${line}`.length <= MAX_DIGEST_BODY,
    );
    if (fit) {
      const updated = store.updateObserverDigest(fit.id, {
        body: `${fit.body}\n${line}`,
        expiresAt: Math.max(expiresAt, fit.expiresAt),
      });
      if (updated) createdOrUpdated.push(updated);
      continue;
    }

    const id = `lane-digest-${sha(`${observer.id}:${member.roomId}:${now}:${ref}`).slice(0, 20)}`;
    const inserted = store.addObserverDigest({
      id,
      roomId: member.roomId,
      observerId: observer.id,
      memberId: member.id,
      kind: event.kind,
      topic: event.topic,
      body: `${OBSERVER_RULES}\n${line}`,
      dueAt,
      expiresAt: Math.max(expiresAt, dueAt + 60_000),
      now,
    });
    createdOrUpdated.push(inserted);
  }

  return createdOrUpdated;
}

const activeFlushes = new WeakMap<AllianceStore, Promise<number>>();

async function executeFlushDueObserverDigests(
  bb: BbPluginApi,
  store: AllianceStore,
  now: number,
): Promise<number> {
  const pending = store.observerDigests({ status: "pending" });
  let sentCount = 0;

  for (const digest of pending) {
    if (digest.expiresAt <= now) {
      store.updateObserverDigest(digest.id, { status: "expired" });
      continue;
    }
    if (digest.dueAt > now) {
      continue;
    }

    const observer = store.member(digest.observerId);
    if (!observer || observer.archivedAt !== null) {
      store.updateObserverDigest(digest.id, { status: "canceled" });
      continue;
    }

    let thread;
    try {
      thread = await bb.sdk.threads.get({ threadId: digest.observerId });
    } catch {
      continue;
    }

    if (thread.archivedAt !== null || thread.deletedAt !== null) {
      store.updateObserverDigest(digest.id, { status: "canceled" });
      continue;
    }

    if (thread.status !== "idle") {
      continue;
    }

    await bb.sdk.threads.send({
      threadId: digest.observerId,
      input: [{ type: "text", text: digest.body, mentions: [] }],
      mode: "queue-if-active",
    });

    store.updateObserverDigest(digest.id, {
      status: "sent",
      sentAt: now,
    });
    sentCount += 1;
  }

  return sentCount;
}

export async function flushDueObserverDigests(
  bb: BbPluginApi,
  store: AllianceStore,
  now: number = Date.now(),
): Promise<number> {
  const inFlight = activeFlushes.get(store);
  if (inFlight) {
    return inFlight;
  }
  const run = executeFlushDueObserverDigests(bb, store, now).finally(() => {
    if (activeFlushes.get(store) === run) {
      activeFlushes.delete(store);
    }
  });
  activeFlushes.set(store, run);
  return run;
}
