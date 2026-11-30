import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  AlertKind,
  AlertSeverity,
  Decision,
  DecisionScope,
  HandbackPhase,
  Member,
  Obligation,
  ObligationCondition,
  ObligationObservation,
  ObligationState,
  ObserverDigest,
  Role,
  Room,
  WatcherAlert,
} from "../shared/contracts.js";

export type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;

export const ALLIANCE_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    project_id TEXT,
    cwd TEXT NOT NULL,
    artifacts_dir TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    role TEXT NOT NULL,
    parent_id TEXT,
    owner_id TEXT,
    ownership_revision INTEGER NOT NULL DEFAULT 1,
    cwd TEXT,
    environment_id TEXT,
    host_id TEXT,
    provider_id TEXT,
    model TEXT,
    brief_path TEXT,
    handback_phase TEXT NOT NULL DEFAULT 'active',
    handback_reason TEXT,
    decision TEXT NOT NULL DEFAULT 'open',
    decision_scope TEXT,
    decision_by TEXT,
    decision_at INTEGER,
    decision_evidence TEXT,
    candidate_digest TEXT,
    last_outcome TEXT,
    last_turn_ended_at INTEGER,
    active_turn_started_at INTEGER,
    pending_interaction_count INTEGER NOT NULL DEFAULT 0,
    pending_interaction_since INTEGER,
    error_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    quiescent_alerts INTEGER NOT NULL DEFAULT 0,
    last_quiescent_alert_at INTEGER,
    needs_human_since INTEGER,
    needs_human_reason TEXT,
    archived_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_members_room ON members (room_id)`,
  `CREATE TABLE IF NOT EXISTS obligations (
    key TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    owner_id TEXT,
    input_hash TEXT NOT NULL,
    next_action TEXT NOT NULL,
    authority TEXT NOT NULL,
    conditions_json TEXT NOT NULL,
    observations_json TEXT NOT NULL,
    state TEXT NOT NULL,
    revision INTEGER NOT NULL,
    evidence_path TEXT,
    evidence_digest TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS obligation_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    obligation_key TEXT NOT NULL,
    action TEXT NOT NULL,
    actor_id TEXT,
    from_owner_id TEXT,
    to_owner_id TEXT,
    from_state TEXT NOT NULL,
    to_state TEXT NOT NULL,
    revision INTEGER NOT NULL,
    evidence_path TEXT,
    evidence_digest TEXT,
    note TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS evidence_reports (
    id TEXT PRIMARY KEY,
    room_id TEXT,
    thread_id TEXT,
    report_path TEXT NOT NULL,
    candidate_cwd TEXT NOT NULL,
    candidate_head TEXT,
    candidate_digest TEXT NOT NULL,
    kind TEXT NOT NULL,
    scenario TEXT NOT NULL,
    verdict TEXT NOT NULL,
    exit_code INTEGER,
    report_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS alerts (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    member_id TEXT,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    acked_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS observer_state (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    observer_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    topic TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    sent_at INTEGER,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `ALTER TABLE members ADD COLUMN is_worktree INTEGER NOT NULL DEFAULT 0`,
];

type SqlRow = Record<string, unknown>;

function mapRoom(row: SqlRow): Room {
  return {
    id: String(row.id),
    name: String(row.name),
    projectId: row.project_id === null ? null : String(row.project_id),
    cwd: String(row.cwd),
    artifactsDir: String(row.artifacts_dir),
    status: row.status === "closed" ? "closed" : "open",
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapMember(row: SqlRow): Member {
  return {
    id: String(row.id),
    roomId: String(row.room_id),
    role: String(row.role) as Role,
    parentId: row.parent_id === null ? null : String(row.parent_id),
    ownerId: row.owner_id === null ? null : String(row.owner_id),
    ownershipRevision: Number(row.ownership_revision),
    cwd: row.cwd === null ? null : String(row.cwd),
    isWorktree: Boolean(row.is_worktree),
    environmentId:
      row.environment_id === null ? null : String(row.environment_id),
    hostId: row.host_id === null ? null : String(row.host_id),
    providerId: row.provider_id === null ? null : String(row.provider_id),
    model: row.model === null ? null : String(row.model),
    briefPath: row.brief_path === null ? null : String(row.brief_path),
    handbackPhase: String(row.handback_phase) as HandbackPhase,
    handbackReason:
      row.handback_reason === null ? null : String(row.handback_reason),
    decision: String(row.decision) as Decision,
    decisionScope:
      row.decision_scope === null
        ? null
        : (String(row.decision_scope) as DecisionScope),
    decisionBy: row.decision_by === null ? null : String(row.decision_by),
    decisionAt: row.decision_at === null ? null : Number(row.decision_at),
    decisionEvidence:
      row.decision_evidence === null ? null : String(row.decision_evidence),
    candidateDigest:
      row.candidate_digest === null ? null : String(row.candidate_digest),
    lastOutcome:
      row.last_outcome === null
        ? null
        : (String(row.last_outcome) as "completed" | "error" | "unknown"),
    lastTurnEndedAt:
      row.last_turn_ended_at === null ? null : Number(row.last_turn_ended_at),
    activeTurnStartedAt:
      row.active_turn_started_at === null
        ? null
        : Number(row.active_turn_started_at),
    pendingInteractionCount: Number(row.pending_interaction_count ?? 0),
    pendingInteractionSince:
      row.pending_interaction_since === null
        ? null
        : Number(row.pending_interaction_since),
    errorCount: Number(row.error_count ?? 0),
    lastError: row.last_error === null ? null : String(row.last_error),
    quiescentAlerts: Number(row.quiescent_alerts ?? 0),
    lastQuiescentAlertAt:
      row.last_quiescent_alert_at === null
        ? null
        : Number(row.last_quiescent_alert_at),
    needsHumanSince:
      row.needs_human_since === null ? null : Number(row.needs_human_since),
    needsHumanReason:
      row.needs_human_reason === null ? null : String(row.needs_human_reason),
    archivedAt: row.archived_at === null ? null : Number(row.archived_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapObligation(row: SqlRow): Obligation {
  return {
    key: String(row.key),
    roomId: String(row.room_id),
    ownerId: row.owner_id === null ? null : String(row.owner_id),
    nextAction: String(row.next_action),
    authority: String(row.authority),
    conditions: JSON.parse(
      String(row.conditions_json),
    ) as ObligationCondition[],
    observations: JSON.parse(
      String(row.observations_json),
    ) as ObligationObservation[],
    state: String(row.state) as ObligationState,
    revision: Number(row.revision),
    evidencePath: row.evidence_path === null ? null : String(row.evidence_path),
    evidenceDigest:
      row.evidence_digest === null ? null : String(row.evidence_digest),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapAlert(row: SqlRow): WatcherAlert {
  return {
    id: String(row.id),
    roomId: String(row.room_id),
    memberId: row.member_id === null ? null : String(row.member_id),
    kind: String(row.kind) as AlertKind,
    severity: String(row.severity) as AlertSeverity,
    title: String(row.title),
    detail: String(row.detail),
    ackedAt: row.acked_at === null ? null : Number(row.acked_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapDigest(row: SqlRow): ObserverDigest {
  return {
    id: String(row.id),
    roomId: String(row.room_id),
    observerId: String(row.observer_id),
    memberId: String(row.member_id),
    kind: String(row.kind),
    topic: String(row.topic),
    body: String(row.body),
    status: String(row.status) as ObserverDigest["status"],
    dueAt: Number(row.due_at),
    sentAt: row.sent_at === null ? null : Number(row.sent_at),
    expiresAt: Number(row.expires_at),
    createdAt: Number(row.created_at),
  };
}

export interface StoredEvidenceRecord {
  id: string;
  roomId: string | null;
  threadId: string | null;
  reportPath: string;
  candidateCwd: string;
  candidateHead: string | null;
  candidateDigest: string;
  kind: string;
  scenario: string;
  verdict: string;
  exitCode: number | null;
  reportJson: string;
  createdAt: number;
}

export class AllianceStore {
  constructor(private readonly db: PluginDatabase) {}

  static open(bb: BbPluginApi): AllianceStore {
    const db = bb.storage.database();
    bb.storage.migrate(db, [...ALLIANCE_MIGRATIONS]);
    return new AllianceStore(db);
  }

  rooms(): Room[] {
    const rows = this.db
      .prepare("SELECT * FROM rooms ORDER BY created_at DESC")
      .all() as SqlRow[];
    return rows.map(mapRoom);
  }

  room(id: string): Room | null {
    const row = this.db.prepare("SELECT * FROM rooms WHERE id = ?").get(id) as
      | SqlRow
      | undefined;
    return row ? mapRoom(row) : null;
  }

  roomByCwd(cwd: string): Room | null {
    const row = this.db
      .prepare(
        "SELECT * FROM rooms WHERE cwd = ? AND status = 'open' ORDER BY updated_at DESC LIMIT 1",
      )
      .get(cwd) as SqlRow | undefined;
    return row ? mapRoom(row) : null;
  }

  upsertRoom(input: {
    id?: string;
    name: string;
    projectId?: string | null;
    cwd: string;
    artifactsDir: string;
    status?: "open" | "closed";
    now?: number;
  }): Room {
    const now = input.now ?? Date.now();
    const id = input.id ?? randomUUID();
    const existing = this.room(id);
    if (existing) {
      this.db
        .prepare(
          "UPDATE rooms SET name = ?, project_id = ?, cwd = ?, artifacts_dir = ?, status = ?, updated_at = ? WHERE id = ?",
        )
        .run(
          input.name,
          input.projectId ?? existing.projectId,
          input.cwd,
          input.artifactsDir,
          input.status ?? existing.status,
          now,
          id,
        );
      return this.room(id) as Room;
    }
    this.db
      .prepare(
        "INSERT INTO rooms (id, name, project_id, cwd, artifacts_dir, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        input.name,
        input.projectId ?? null,
        input.cwd,
        input.artifactsDir,
        input.status ?? "open",
        now,
        now,
      );
    return this.room(id) as Room;
  }

  closeRoom(id: string, now: number = Date.now()): Room | null {
    this.db
      .prepare(
        "UPDATE rooms SET status = 'closed', updated_at = ? WHERE id = ?",
      )
      .run(now, id);
    return this.room(id);
  }

  members(roomId?: string): Member[] {
    const rows = (
      roomId
        ? this.db
            .prepare(
              "SELECT * FROM members WHERE room_id = ? ORDER BY created_at ASC",
            )
            .all(roomId)
        : this.db.prepare("SELECT * FROM members ORDER BY created_at ASC").all()
    ) as SqlRow[];
    return rows.map(mapMember);
  }

  member(id: string): Member | null {
    const row = this.db
      .prepare("SELECT * FROM members WHERE id = ?")
      .get(id) as SqlRow | undefined;
    return row ? mapMember(row) : null;
  }

  upsertMember(input: {
    id: string;
    roomId: string;
    role: Role;
    parentId?: string | null;
    ownerId?: string | null;
    cwd?: string | null;
    isWorktree?: boolean;
    environmentId?: string | null;
    hostId?: string | null;
    providerId?: string | null;
    model?: string | null;
    briefPath?: string | null;
    handbackPhase?: HandbackPhase;
    now?: number;
  }): Member {
    const now = input.now ?? Date.now();
    const existing = this.member(input.id);
    if (existing) {
      this.db
        .prepare(
          `UPDATE members SET
            room_id = ?, role = ?, parent_id = ?, owner_id = ?, cwd = ?,
            is_worktree = ?, environment_id = ?, host_id = ?, provider_id = ?, model = ?,
            brief_path = ?, handback_phase = ?, updated_at = ?
          WHERE id = ?`,
        )
        .run(
          input.roomId,
          input.role,
          input.parentId !== undefined ? input.parentId : existing.parentId,
          input.ownerId !== undefined ? input.ownerId : existing.ownerId,
          input.cwd !== undefined ? input.cwd : existing.cwd,
          input.isWorktree !== undefined
            ? Number(input.isWorktree)
            : Number(existing.isWorktree),
          input.environmentId !== undefined
            ? input.environmentId
            : existing.environmentId,
          input.hostId !== undefined ? input.hostId : existing.hostId,
          input.providerId !== undefined
            ? input.providerId
            : existing.providerId,
          input.model !== undefined ? input.model : existing.model,
          input.briefPath !== undefined ? input.briefPath : existing.briefPath,
          input.handbackPhase ?? existing.handbackPhase,
          now,
          input.id,
        );
      return this.member(input.id) as Member;
    }

    const ownerId =
      input.ownerId !== undefined ? input.ownerId : (input.parentId ?? null);
    this.db
      .prepare(
        `INSERT INTO members (
          id, room_id, role, parent_id, owner_id, ownership_revision,
          cwd, is_worktree, environment_id, host_id, provider_id, model, brief_path,
          handback_phase, decision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(
        input.id,
        input.roomId,
        input.role,
        input.parentId ?? null,
        ownerId,
        input.cwd ?? null,
        input.isWorktree ? 1 : 0,
        input.environmentId ?? null,
        input.hostId ?? null,
        input.providerId ?? null,
        input.model ?? null,
        input.briefPath ?? null,
        input.handbackPhase ?? "active",
        now,
        now,
      );
    return this.member(input.id) as Member;
  }

  updateMember(
    id: string,
    patch: Partial<
      Omit<Member, "id" | "roomId" | "createdAt" | "ownershipRevision">
    >,
  ): Member | null {
    const existing = this.member(id);
    if (!existing) return null;
    const merged: Member = {
      ...existing,
      ...patch,
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    this.db
      .prepare(
        `UPDATE members SET
          role = ?, parent_id = ?, owner_id = ?, cwd = ?, is_worktree = ?, environment_id = ?,
          host_id = ?, provider_id = ?, model = ?, brief_path = ?,
          handback_phase = ?, handback_reason = ?, decision = ?,
          decision_scope = ?, decision_by = ?, decision_at = ?,
          decision_evidence = ?, candidate_digest = ?, last_outcome = ?,
          last_turn_ended_at = ?, active_turn_started_at = ?,
          pending_interaction_count = ?, pending_interaction_since = ?,
          error_count = ?, last_error = ?, quiescent_alerts = ?,
          last_quiescent_alert_at = ?, needs_human_since = ?,
          needs_human_reason = ?, archived_at = ?, updated_at = ?
        WHERE id = ?`,
      )
      .run(
        merged.role,
        merged.parentId,
        merged.ownerId,
        merged.cwd,
        merged.isWorktree ? 1 : 0,
        merged.environmentId,
        merged.hostId,
        merged.providerId,
        merged.model,
        merged.briefPath,
        merged.handbackPhase,
        merged.handbackReason,
        merged.decision,
        merged.decisionScope,
        merged.decisionBy,
        merged.decisionAt,
        merged.decisionEvidence,
        merged.candidateDigest,
        merged.lastOutcome,
        merged.lastTurnEndedAt,
        merged.activeTurnStartedAt,
        merged.pendingInteractionCount,
        merged.pendingInteractionSince,
        merged.errorCount,
        merged.lastError,
        merged.quiescentAlerts,
        merged.lastQuiescentAlertAt,
        merged.needsHumanSince,
        merged.needsHumanReason,
        merged.archivedAt,
        merged.updatedAt,
        id,
      );
    return this.member(id);
  }

  transferOwnership(
    memberId: string,
    nextOwnerId: string | null,
    expectedRevision: number,
    now: number = Date.now(),
  ): Member {
    const result = this.db
      .prepare(
        `UPDATE members
         SET owner_id = ?, ownership_revision = ownership_revision + 1, updated_at = ?
         WHERE id = ? AND ownership_revision = ?`,
      )
      .run(nextOwnerId, now, memberId, expectedRevision);
    if (result.changes !== 1) {
      throw new Error(
        `Ownership revision conflict for member ${memberId} (expected revision ${expectedRevision}).`,
      );
    }
    return this.member(memberId) as Member;
  }

  obligations(filters?: {
    roomId?: string;
    ownerId?: string | null;
    state?: ObligationState;
  }): Obligation[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters?.roomId !== undefined) {
      clauses.push("room_id = ?");
      params.push(filters.roomId);
    }
    if (filters?.ownerId !== undefined) {
      if (filters.ownerId === null) {
        clauses.push("owner_id IS NULL");
      } else {
        clauses.push("owner_id = ?");
        params.push(filters.ownerId);
      }
    }
    if (filters?.state !== undefined) {
      clauses.push("state = ?");
      params.push(filters.state);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM obligations ${where} ORDER BY created_at ASC`)
      .all(...params) as SqlRow[];
    return rows.map(mapObligation);
  }

  obligation(key: string): Obligation | null {
    const row = this.db
      .prepare("SELECT * FROM obligations WHERE key = ?")
      .get(key) as SqlRow | undefined;
    return row ? mapObligation(row) : null;
  }

  addObligation(input: {
    key: string;
    roomId: string;
    ownerId: string | null;
    nextAction: string;
    authority: string;
    conditions: ObligationCondition[];
    inputHash: string;
    now?: number;
  }): Obligation {
    const existing = this.obligation(input.key);
    if (existing) {
      throw new Error(`Obligation key already exists: ${input.key}`);
    }
    const now = input.now ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO obligations (
          key, room_id, owner_id, input_hash, next_action, authority,
          conditions_json, observations_json, state, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', 'open', 1, ?, ?)`,
      )
      .run(
        input.key,
        input.roomId,
        input.ownerId,
        input.inputHash,
        input.nextAction,
        input.authority,
        JSON.stringify(input.conditions),
        now,
        now,
      );
    this.db
      .prepare(
        `INSERT INTO obligation_history (
          obligation_key, action, actor_id, from_owner_id, to_owner_id,
          from_state, to_state, revision, note, created_at
        ) VALUES (?, 'add', ?, NULL, ?, 'open', 'open', 1, ?, ?)`,
      )
      .run(input.key, input.ownerId, input.ownerId, input.nextAction, now);
    return this.obligation(input.key) as Obligation;
  }

  applyObligationAction(opts: {
    key: string;
    action: "observe" | "handoff" | "fulfill" | "cancel";
    expectedRevision: number;
    actorId: string | null;
    nextOwnerId?: string | null;
    conditionId?: string;
    validUntil?: number;
    evidencePath: string;
    evidenceDigest: string;
    note?: string;
    now?: number;
  }): Obligation {
    const now = opts.now ?? Date.now();
    const runTx = this.db.transaction(() => {
      const current = this.obligation(opts.key);
      if (!current) {
        throw new Error(`Unknown obligation: ${opts.key}`);
      }
      if (current.revision !== opts.expectedRevision) {
        throw new Error(
          `Obligation ${opts.key} changed (expected revision ${opts.expectedRevision}, actual ${current.revision}).`,
        );
      }
      if (current.state !== "open") {
        throw new Error(
          `Obligation ${opts.key} is already terminal (${current.state}).`,
        );
      }

      let nextState: ObligationState = current.state;
      let nextOwnerId = current.ownerId;
      let nextObservations = [...current.observations];

      if (opts.action === "observe") {
        if (
          !opts.conditionId ||
          !current.conditions.some((c) => c.id === opts.conditionId)
        ) {
          throw new Error(
            `Unknown conditionId for ${opts.key}: ${opts.conditionId ?? "none"}`,
          );
        }
        if (!opts.validUntil || opts.validUntil <= now) {
          throw new Error("Observation validUntil must be in the future.");
        }
        nextObservations = [
          ...nextObservations.filter((o) => o.conditionId !== opts.conditionId),
          {
            conditionId: opts.conditionId,
            validUntil: opts.validUntil,
            evidencePath: opts.evidencePath,
            evidenceDigest: opts.evidenceDigest,
          },
        ];
      } else if (opts.action === "handoff") {
        if (opts.nextOwnerId === undefined) {
          throw new Error("Handoff requires nextOwnerId (string or null).");
        }
        nextOwnerId = opts.nextOwnerId;
        nextState = "open";
      } else if (opts.action === "fulfill") {
        const unmet = current.conditions.filter(
          (c) =>
            !current.observations.some(
              (o) => o.conditionId === c.id && o.validUntil > now,
            ),
        );
        if (unmet.length > 0) {
          throw new Error(
            `Unmet obligation conditions for ${opts.key}: ${unmet.map((c) => c.id).join(", ")}`,
          );
        }
        nextState = "fulfilled";
      } else if (opts.action === "cancel") {
        nextState = "canceled";
      }

      const nextRevision = current.revision + 1;
      const updated = this.db
        .prepare(
          `UPDATE obligations
           SET owner_id = ?, observations_json = ?, state = ?, revision = ?,
               evidence_path = ?, evidence_digest = ?, updated_at = ?
           WHERE key = ? AND revision = ?`,
        )
        .run(
          nextOwnerId,
          JSON.stringify(nextObservations),
          nextState,
          nextRevision,
          opts.evidencePath,
          opts.evidenceDigest,
          now,
          opts.key,
          opts.expectedRevision,
        );
      if (updated.changes !== 1) {
        throw new Error(`Obligation CAS update failed for ${opts.key}.`);
      }

      this.db
        .prepare(
          `INSERT INTO obligation_history (
            obligation_key, action, actor_id, from_owner_id, to_owner_id,
            from_state, to_state, revision, evidence_path, evidence_digest, note, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          opts.key,
          opts.action,
          opts.actorId,
          current.ownerId,
          nextOwnerId,
          current.state,
          nextState,
          nextRevision,
          opts.evidencePath,
          opts.evidenceDigest,
          opts.note ?? null,
          now,
        );

      return this.obligation(opts.key) as Obligation;
    });

    return runTx();
  }

  saveEvidenceReport(input: {
    id: string;
    roomId: string | null;
    threadId: string | null;
    reportPath: string;
    candidateCwd: string;
    candidateHead: string | null;
    candidateDigest: string;
    kind: string;
    scenario: string;
    verdict: string;
    exitCode: number | null;
    reportJson: string;
    createdAt?: number;
  }): void {
    const now = input.createdAt ?? Date.now();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO evidence_reports (
          id, room_id, thread_id, report_path, candidate_cwd, candidate_head,
          candidate_digest, kind, scenario, verdict, exit_code, report_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.roomId,
        input.threadId,
        input.reportPath,
        input.candidateCwd,
        input.candidateHead,
        input.candidateDigest,
        input.kind,
        input.scenario,
        input.verdict,
        input.exitCode,
        input.reportJson,
        now,
      );
  }

  latestEvidenceForThread(threadId: string): StoredEvidenceRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM evidence_reports WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(threadId) as SqlRow | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      roomId: row.room_id === null ? null : String(row.room_id),
      threadId: row.thread_id === null ? null : String(row.thread_id),
      reportPath: String(row.report_path),
      candidateCwd: String(row.candidate_cwd),
      candidateHead:
        row.candidate_head === null ? null : String(row.candidate_head),
      candidateDigest: String(row.candidate_digest),
      kind: String(row.kind),
      scenario: String(row.scenario),
      verdict: String(row.verdict),
      exitCode: row.exit_code === null ? null : Number(row.exit_code),
      reportJson: String(row.report_json),
      createdAt: Number(row.created_at),
    };
  }

  alerts(filters?: {
    roomId?: string;
    memberId?: string;
    unackedOnly?: boolean;
  }): WatcherAlert[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters?.roomId) {
      clauses.push("room_id = ?");
      params.push(filters.roomId);
    }
    if (filters?.memberId) {
      clauses.push("member_id = ?");
      params.push(filters.memberId);
    }
    if (filters?.unackedOnly) {
      clauses.push("acked_at IS NULL");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM alerts ${where} ORDER BY created_at DESC`)
      .all(...params) as SqlRow[];
    return rows.map(mapAlert);
  }

  upsertAlert(input: {
    id: string;
    roomId: string;
    memberId: string | null;
    kind: AlertKind;
    severity: AlertSeverity;
    title: string;
    detail: string;
    now?: number;
  }): WatcherAlert {
    const now = input.now ?? Date.now();
    const existing = this.db
      .prepare("SELECT * FROM alerts WHERE id = ?")
      .get(input.id) as SqlRow | undefined;
    if (existing) {
      this.db
        .prepare(
          "UPDATE alerts SET severity = ?, title = ?, detail = ?, updated_at = ? WHERE id = ?",
        )
        .run(input.severity, input.title, input.detail, now, input.id);
    } else {
      this.db
        .prepare(
          `INSERT INTO alerts (
            id, room_id, member_id, kind, severity, title, detail, acked_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          input.id,
          input.roomId,
          input.memberId,
          input.kind,
          input.severity,
          input.title,
          input.detail,
          now,
          now,
        );
    }
    const row = this.db
      .prepare("SELECT * FROM alerts WHERE id = ?")
      .get(input.id) as SqlRow;
    return mapAlert(row);
  }

  ackAlert(id: string, now: number = Date.now()): WatcherAlert | null {
    this.db
      .prepare(
        "UPDATE alerts SET acked_at = COALESCE(acked_at, ?), updated_at = ? WHERE id = ?",
      )
      .run(now, now, id);
    const row = this.db.prepare("SELECT * FROM alerts WHERE id = ?").get(id) as
      | SqlRow
      | undefined;
    return row ? mapAlert(row) : null;
  }

  resolveAlertsForMember(
    memberId: string,
    kinds: readonly AlertKind[],
    now: number = Date.now(),
  ): void {
    if (kinds.length === 0) return;
    const placeholders = kinds.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE alerts SET acked_at = COALESCE(acked_at, ?), updated_at = ?
         WHERE member_id = ? AND acked_at IS NULL AND kind IN (${placeholders})`,
      )
      .run(now, now, memberId, ...kinds);
  }

  observerDigests(filters?: {
    roomId?: string;
    observerId?: string;
    status?: ObserverDigest["status"];
  }): ObserverDigest[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters?.roomId) {
      clauses.push("room_id = ?");
      params.push(filters.roomId);
    }
    if (filters?.observerId) {
      clauses.push("observer_id = ?");
      params.push(filters.observerId);
    }
    if (filters?.status) {
      clauses.push("status = ?");
      params.push(filters.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM observer_state ${where} ORDER BY due_at ASC`)
      .all(...params) as SqlRow[];
    return rows.map(mapDigest);
  }

  addObserverDigest(input: {
    id: string;
    roomId: string;
    observerId: string;
    memberId: string;
    kind: string;
    topic: string;
    body: string;
    dueAt: number;
    expiresAt: number;
    now?: number;
  }): ObserverDigest {
    const now = input.now ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO observer_state (
          id, room_id, observer_id, member_id, kind, topic, body, status, due_at, sent_at, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, ?, ?)`,
      )
      .run(
        input.id,
        input.roomId,
        input.observerId,
        input.memberId,
        input.kind,
        input.topic,
        input.body,
        input.dueAt,
        input.expiresAt,
        now,
      );
    const row = this.db
      .prepare("SELECT * FROM observer_state WHERE id = ?")
      .get(input.id) as SqlRow;
    return mapDigest(row);
  }

  updateObserverDigest(
    id: string,
    patch: {
      body?: string;
      status?: ObserverDigest["status"];
      dueAt?: number;
      sentAt?: number | null;
      expiresAt?: number;
    },
  ): ObserverDigest | null {
    const existing = this.db
      .prepare("SELECT * FROM observer_state WHERE id = ?")
      .get(id) as SqlRow | undefined;
    if (!existing) return null;
    const mapped = mapDigest(existing);
    this.db
      .prepare(
        `UPDATE observer_state
         SET body = ?, status = ?, due_at = ?, sent_at = ?, expires_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.body ?? mapped.body,
        patch.status ?? mapped.status,
        patch.dueAt ?? mapped.dueAt,
        patch.sentAt !== undefined ? patch.sentAt : mapped.sentAt,
        patch.expiresAt ?? mapped.expiresAt,
        id,
      );
    const row = this.db
      .prepare("SELECT * FROM observer_state WHERE id = ?")
      .get(id) as SqlRow;
    return mapDigest(row);
  }
}
