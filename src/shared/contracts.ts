import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const ALLIANCE_PLUGIN_ID = "alliance-work";
export const ALLIANCE_PLUGIN_VERSION = "0.1.0";
export const ALLIANCE_BB_TARGET = "0.50.1";

export const RoleSchema = z.enum(["hq", "supervisor", "lead", "peer", "lens"]);
export type Role = z.infer<typeof RoleSchema>;

export const DecisionSchema = z.enum([
  "open",
  "accepted",
  "rejected",
  "closed",
]);
export type Decision = z.infer<typeof DecisionSchema>;

export const DecisionScopeSchema = z.enum(["technical", "product"]);
export type DecisionScope = z.infer<typeof DecisionScopeSchema>;

export const HandbackPhaseSchema = z.enum([
  "active",
  "review",
  "blocked",
  "waiting",
  "archived",
]);
export type HandbackPhase = z.infer<typeof HandbackPhaseSchema>;

export const ObligationStateSchema = z.enum([
  "open",
  "fulfilled",
  "handed_off",
  "canceled",
]);
export type ObligationState = z.infer<typeof ObligationStateSchema>;

export const ObligationConditionSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
});
export type ObligationCondition = z.infer<typeof ObligationConditionSchema>;

export const Sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const ObligationObservationSchema = z.object({
  conditionId: z.string().min(1),
  validUntil: z.number(),
  evidencePath: z.string().min(1),
  evidenceDigest: Sha256HexSchema,
});
export type ObligationObservation = z.infer<typeof ObligationObservationSchema>;

export const ObligationSchema = z.object({
  key: z.string().min(1),
  roomId: z.string().min(1),
  ownerId: z.string().nullable(),
  nextAction: z.string().min(1),
  authority: z.string().min(1),
  conditions: z.array(ObligationConditionSchema),
  observations: z.array(ObligationObservationSchema),
  state: ObligationStateSchema,
  revision: z.number().int().positive(),
  evidencePath: z.string().nullable(),
  evidenceDigest: Sha256HexSchema.nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Obligation = z.infer<typeof ObligationSchema>;

export const RoomSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  projectId: z.string().nullable(),
  cwd: z.string().min(1),
  artifactsDir: z.string().min(1),
  status: z.enum(["open", "closed"]),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Room = z.infer<typeof RoomSchema>;

export const MemberSchema = z.object({
  id: z.string().min(1),
  roomId: z.string().min(1),
  role: RoleSchema,
  parentId: z.string().nullable(),
  ownerId: z.string().nullable(),
  ownershipRevision: z.number().int().positive(),
  cwd: z.string().nullable(),
  isWorktree: z.boolean(),
  environmentId: z.string().nullable(),
  hostId: z.string().nullable(),
  providerId: z.string().nullable(),
  model: z.string().nullable(),
  briefPath: z.string().nullable(),
  handbackPhase: HandbackPhaseSchema,
  handbackReason: z.string().nullable(),
  decision: DecisionSchema,
  decisionScope: DecisionScopeSchema.nullable(),
  decisionBy: z.string().nullable(),
  decisionAt: z.number().nullable(),
  decisionEvidence: z.string().nullable(),
  candidateDigest: Sha256HexSchema.nullable(),
  lastOutcome: z.enum(["completed", "error", "unknown"]).nullable(),
  lastTurnEndedAt: z.number().nullable(),
  activeTurnStartedAt: z.number().nullable(),
  pendingInteractionCount: z.number().int().nonnegative(),
  pendingInteractionSince: z.number().nullable(),
  errorCount: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  quiescentAlerts: z.number().int().nonnegative(),
  lastQuiescentAlertAt: z.number().nullable(),
  needsHumanSince: z.number().nullable(),
  needsHumanReason: z.string().nullable(),
  archivedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Member = z.infer<typeof MemberSchema>;

export const VerifyKindSchema = z.enum(["runtime", "test", "analysis"]);
export type VerifyKind = z.infer<typeof VerifyKindSchema>;

export const VerifyVerdictSchema = z.enum(["PASS", "FAIL", "BLOCKED", "STALE"]);
export type VerifyVerdict = z.infer<typeof VerifyVerdictSchema>;

export const ArtifactReceiptSchema = z.object({
  path: z.string().min(1),
  digest: Sha256HexSchema,
  hostId: z.string().nullable().optional(),
});
export type ArtifactReceipt = z.infer<typeof ArtifactReceiptSchema>;

export const ContributionOutputSchema = z.object({
  path: z.string().min(1),
  kind: z.enum(["file", "symlink", "absent"]),
  digest: Sha256HexSchema.nullable(),
  executable: z.boolean(),
});
export type ContributionOutput = z.infer<typeof ContributionOutputSchema>;

export const ContributionSchema = z.object({
  source: z.enum(["git", "inputs"]),
  base: z.string().nullable(),
  head: z.string().nullable(),
  committed: z.boolean(),
  outputs: z.array(ContributionOutputSchema),
});
export type Contribution = z.infer<typeof ContributionSchema>;

export const EvidenceReportSchema = z.object({
  version: z.literal(1),
  id: z.string().min(1),
  createdAt: z.string(),
  candidate: z.object({
    cwd: z.string(),
    head: z.string().nullable(),
    digest: Sha256HexSchema,
    inputs: z.array(z.string()),
    hostId: z.string().nullable().optional(),
  }),
  threadId: z.string().nullable(),
  kind: VerifyKindSchema,
  target: z.string().min(1),
  scenario: z.string().min(1),
  command: z.array(z.string()).min(1),
  commandCwd: z.string(),
  exitCode: z.number().int().nullable(),
  verdict: VerifyVerdictSchema,
  error: z.string().nullable(),
  artifacts: z.array(ArtifactReceiptSchema).min(1),
  unverified: z.array(z.string()),
  contribution: ContributionSchema.optional(),
});
export type EvidenceReport = z.infer<typeof EvidenceReportSchema>;

export const AcceptResultSchema = z.object({
  memberId: z.string(),
  decision: DecisionSchema,
  scope: DecisionScopeSchema.nullable(),
  reportPath: z.string().nullable(),
  candidateDigest: Sha256HexSchema.nullable(),
  decidedBy: z.string().nullable(),
  decidedAt: z.number(),
});
export type AcceptResult = z.infer<typeof AcceptResultSchema>;

export const AlertSeveritySchema = z.enum(["info", "warn", "critical"]);
export type AlertSeverity = z.infer<typeof AlertSeveritySchema>;

export const AlertKindSchema = z.enum([
  "supervisor_health",
  "quiescent_deadlock",
  "approval_timeout",
  "stall",
  "needs_human",
  "rework_loop",
  "observer_digest",
]);
export type AlertKind = z.infer<typeof AlertKindSchema>;

export const WatcherAlertSchema = z.object({
  id: z.string().min(1),
  roomId: z.string().min(1),
  memberId: z.string().nullable(),
  kind: AlertKindSchema,
  severity: AlertSeveritySchema,
  title: z.string().min(1),
  detail: z.string().min(1),
  ackedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type WatcherAlert = z.infer<typeof WatcherAlertSchema>;

export const ObserverDigestSchema = z.object({
  id: z.string().min(1),
  roomId: z.string().min(1),
  observerId: z.string().min(1),
  memberId: z.string().min(1),
  kind: z.string().min(1),
  topic: z.string().min(1),
  body: z.string().min(1),
  status: z.enum(["pending", "sent", "expired", "canceled"]),
  dueAt: z.number(),
  sentAt: z.number().nullable(),
  expiresAt: z.number(),
  createdAt: z.number(),
});
export type ObserverDigest = z.infer<typeof ObserverDigestSchema>;

export const FleetMachineSpecSchema = z.object({
  alias: z.string().min(1),
  bbName: z.string().min(1),
  tailscaleHost: z.string().optional(),
  role: z.enum(["hub", "worker", "driver"]),
  os: z.enum(["linux", "macos", "windows"]),
  preferredRoles: z.array(RoleSchema),
  expectedProviders: z.array(z.string()),
});
export type FleetMachineSpec = z.infer<typeof FleetMachineSpecSchema>;

export const FleetConfigSchema = z.object({
  version: z.literal(1),
  defaultHub: z.string().min(1),
  machines: z.array(FleetMachineSpecSchema),
});
export type FleetConfig = z.infer<typeof FleetConfigSchema>;

export const FleetHostSchema = z.object({
  alias: z.string(),
  bbName: z.string(),
  tailscaleHost: z.string().nullable(),
  role: z.enum(["hub", "worker", "driver"]),
  os: z.enum(["linux", "macos", "windows"]),
  hostId: z.string().nullable(),
  status: z.enum(["connected", "disconnected", "unknown"]),
  lastSeenAt: z.number().nullable(),
  preferredRoles: z.array(RoleSchema),
  expectedProviders: z.array(z.string()),
  readyProviders: z.array(z.string()),
  missingProviders: z.array(z.string()),
});
export type FleetHost = z.infer<typeof FleetHostSchema>;

export const FleetStatusSchema = z.object({
  defaultHub: z.string(),
  machines: z.array(FleetHostSchema),
  checkedAt: z.number(),
});
export type FleetStatus = z.infer<typeof FleetStatusSchema>;

export const PluginPolicyEntrySchema = z.object({
  name: z.string().min(1),
  pluginId: z.string().min(1),
  category: z.enum(["builtin", "official"]),
  defaultEnabled: z.boolean(),
  decision: z.enum(["enable", "disable"]),
  rationale: z.string().min(1),
});
export type PluginPolicyEntry = z.infer<typeof PluginPolicyEntrySchema>;

export const PluginPolicySchema = z.object({
  bbVersion: z.string().min(1),
  bbRefTag: z.string().min(1),
  sdkVersion: z.string().min(1),
  notes: z.record(z.string(), z.string()).optional(),
  providerSettings: z.object({
    "provider-claude-code": z.object({
      subagentsDisabled: z.boolean(),
      workflowsDisabled: z.boolean(),
      memoryEnabled: z.boolean(),
    }),
    "provider-codex": z.object({
      subagentsDisabled: z.boolean(),
      memoryEnabled: z.boolean(),
    }),
  }),
  plugins: z.array(PluginPolicyEntrySchema),
});
export type PluginPolicy = z.infer<typeof PluginPolicySchema>;

export const PluginPolicyDriftItemSchema = z.object({
  pluginId: z.string(),
  kind: z.enum(["plugin_state", "provider_setting"]),
  desired: z.string(),
  actual: z.string(),
});
export type PluginPolicyDriftItem = z.infer<typeof PluginPolicyDriftItemSchema>;

export const PluginPolicyAuditSchema = z.object({
  bbVersion: z.string(),
  totalPolicyEntries: z.number().int(),
  compliantCount: z.number().int(),
  drift: z.array(PluginPolicyDriftItemSchema),
  appliedChanges: z.array(z.string()),
});
export type PluginPolicyAudit = z.infer<typeof PluginPolicyAuditSchema>;

export const MonitorStateSchema = z.enum([
  "Working",
  "Starting",
  "Idle",
  "Permission",
  "Error",
  "Archived",
  "Unavailable",
]);
export type MonitorState = z.infer<typeof MonitorStateSchema>;

export const MonitorMemberViewSchema = z.object({
  id: z.string(),
  roomId: z.string(),
  role: RoleSchema,
  ownerId: z.string().nullable(),
  parentId: z.string().nullable(),
  title: z.string().nullable(),
  monitorState: MonitorStateSchema,
  decision: DecisionSchema,
  handbackPhase: HandbackPhaseSchema,
  needsHumanReason: z.string().nullable(),
  activeAlertCount: z.number().int().nonnegative(),
  openObligationCount: z.number().int().nonnegative(),
  updatedAt: z.number(),
  hostId: z.string().nullable(),
  cwd: z.string().nullable(),
});
export type MonitorMemberView = z.infer<typeof MonitorMemberViewSchema>;

export const MonitorSnapshotSchema = z.object({
  rooms: z.array(RoomSchema),
  members: z.array(MonitorMemberViewSchema),
  obligations: z.array(ObligationSchema),
  alerts: z.array(WatcherAlertSchema),
  fleet: FleetStatusSchema.nullable(),
  generatedAt: z.number(),
});
export type MonitorSnapshot = z.infer<typeof MonitorSnapshotSchema>;

export const ThreadRowSummarySchema = z.object({
  threadId: z.string(),
  roomId: z.string(),
  role: RoleSchema,
  decision: DecisionSchema,
  handbackPhase: HandbackPhaseSchema,
  needsHuman: z.boolean(),
  activeAlertCount: z.number().int().nonnegative(),
  latestAlertTitle: z.string().nullable(),
});
export type ThreadRowSummary = z.infer<typeof ThreadRowSummarySchema>;

export const StatusResponseSchema = z.object({
  pluginId: z.string(),
  version: z.string(),
  bbTarget: z.string(),
  roomCount: z.number().int().nonnegative().optional(),
  memberCount: z.number().int().nonnegative().optional(),
  openObligationCount: z.number().int().nonnegative().optional(),
  activeAlertCount: z.number().int().nonnegative().optional(),
});

export const allianceRpcContract = defineRpcContract({
  status: {
    experimental_retryable: true,
    input: z.null(),
    output: StatusResponseSchema,
    tags: () => ["alliance:status"],
  },
  "rooms.overview": {
    experimental_retryable: true,
    input: z.object({ roomId: z.string().optional() }).nullable(),
    output: MonitorSnapshotSchema,
    tags: () => ["alliance:overview"],
  },
  "obligations.list": {
    experimental_retryable: true,
    input: z
      .object({
        roomId: z.string().optional(),
        ownerId: z.string().nullable().optional(),
      })
      .nullable(),
    output: z.array(ObligationSchema),
    tags: () => ["alliance:obligations"],
  },
  "alerts.ack": {
    input: z.object({ alertId: z.string().min(1) }),
    output: WatcherAlertSchema,
  },
  "fleet.status": {
    experimental_retryable: true,
    input: z.null(),
    output: FleetStatusSchema,
    tags: () => ["alliance:fleet"],
  },
  "policy.audit": {
    experimental_retryable: true,
    input: z.null(),
    output: PluginPolicyAuditSchema,
    tags: () => ["alliance:policy"],
  },
  "threads.metadata": {
    experimental_retryable: true,
    input: z.object({ keys: z.array(z.string()) }),
    output: z.record(z.string(), ThreadRowSummarySchema.nullable()),
    keyTags: (key) => [`alliance:thread:${key}`],
  },
});
