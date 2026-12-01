import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  cliCommand,
  defineCli,
  experimental_getHostPathBasename,
  experimental_normalizeHostPath,
  experimental_PluginRpcRefusal,
  experimental_resolveHostPath,
  PluginCliError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";

type ThreadItem = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["list"]>
>[number];
import {
  ALLIANCE_BB_TARGET,
  ALLIANCE_PLUGIN_ID,
  ALLIANCE_PLUGIN_VERSION,
  allianceRpcContract,
  EvidenceReportSchema,
  FleetConfigSchema,
  type MonitorSnapshot,
  type ObligationCondition,
  type Role,
  RoleSchema,
  type ThreadRowSummary,
} from "../shared/contracts.js";
import {
  buildFleetStatus,
  formatFleetTable,
  getDefaultFleetConfig,
  type ProviderCliView,
} from "../shared/fleet.js";
import { HOST_VERIFY_DEFAULT_TIMEOUT_MS } from "../shared/host-contract.js";
import { projectMonitorMember } from "../shared/monitor.js";
import { allowedSkillsForRole, buildRoleInstructions } from "../shared/slp.js";
import { runConfigure } from "./configure.js";
import {
  acceptDecision,
  resolveTargetPath,
  runVerification,
  sha256Hex,
} from "./evidence.js";
import {
  HEARTBEAT_DEFAULT_HOURS,
  HEARTBEAT_DEFAULT_MAX_TICKS,
  HEARTBEAT_MAX_HOURS,
  HEARTBEAT_MAX_TICKS_LIMIT,
  HEARTBEAT_MIN_EVERY_MINUTES,
  listHeartbeats,
  runHeartbeatTick,
  setHeartbeat,
  stopHeartbeat,
} from "./heartbeat.js";
import {
  createAllianceHostClient,
  createEvidenceHostBridge,
  defaultArtifactsDir,
  findProjectSourceForHost,
  getProjectSources,
  isRemoteFromState,
  normalizeHostOrLocalPath,
  PrimaryHostTracker,
  readTextHostOrLocalFile,
  RemoteLessonsCache,
  resolveEvidenceFileDigest,
  resolveInvokingHostId,
  resolveMachineHost,
  resolveWorktreeHostId,
} from "./multi-device.js";
import {
  authorizeDecision,
  canSpawnRole,
  evaluateDispatchGate,
  validateSpawnRequest,
} from "./role-gate.js";
import { AllianceStore } from "./store.js";
import {
  notifyAllianceChanged,
  registerWatcherEvents,
  runWatcherSweep,
} from "./watcher.js";

function parseCommaList(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function emitJsonOrText(
  jsonFlag: boolean,
  payload: unknown,
  text: string,
): { exitCode: number; stdout: string } {
  return {
    exitCode: 0,
    stdout: jsonFlag
      ? `${JSON.stringify({ ok: true, data: payload })}\n`
      : text,
  };
}

function failCli(message: string, code = "alliance_error"): never {
  throw new PluginCliError(message, { code, exitCode: 1 });
}

function formatStatusPayload(store: AllianceStore) {
  return {
    pluginId: ALLIANCE_PLUGIN_ID,
    version: ALLIANCE_PLUGIN_VERSION,
    bbTarget: ALLIANCE_BB_TARGET,
    roomCount: store.rooms().filter((r) => r.status === "open").length,
    memberCount: store.members().filter((m) => m.archivedAt === null).length,
    openObligationCount: store.obligations({ state: "open" }).length,
    activeAlertCount: store.alerts({ unackedOnly: true }).length,
  };
}

function loadFleetConfigSync(
  fleetConfigPath: string,
): ReturnType<typeof getDefaultFleetConfig> {
  const trimmed = fleetConfigPath.trim();
  if (!trimmed) return getDefaultFleetConfig();
  try {
    const resolved = path.resolve(trimmed);
    const lst = lstatSync(resolved);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 65_536) {
      return getDefaultFleetConfig();
    }
    return FleetConfigSchema.parse(JSON.parse(readFileSync(resolved, "utf8")));
  } catch {
    return getDefaultFleetConfig();
  }
}

async function computeFleetSnapshot(bb: BbPluginApi, fleetConfigPath = "") {
  const config = loadFleetConfigSync(fleetConfigPath);
  let hosts: Awaited<ReturnType<typeof bb.sdk.hosts.list>> = [];
  try {
    const listed = await bb.sdk.hosts.list({ type: "persistent" });
    hosts = listed.filter((h) => h.type !== "ephemeral");
  } catch {
    hosts = [];
  }

  const providerMap = new Map<string, ProviderCliView[]>();
  await Promise.all(
    hosts.map(async (host) => {
      const isActive =
        host.status === "connected" && host.lifecycle.phase === "active";
      if (!isActive) {
        providerMap.set(host.id, []);
        return;
      }
      try {
        const status = await bb.sdk.hosts.providerCliStatus({
          hostId: host.id,
        });
        const entries: ProviderCliView[] = Object.entries(status).map(
          ([providerId, info]) => ({
            providerId,
            ready: Boolean(info.installed && !info.versionUnsupported),
          }),
        );
        providerMap.set(host.id, entries);
      } catch {
        providerMap.set(host.id, []);
      }
    }),
  );

  return buildFleetStatus(
    hosts.map((h) => ({
      id: h.id,
      name: h.name,
      status: h.status,
      lastSeenAt: h.lastSeenAt,
    })),
    providerMap,
    config,
  );
}

async function buildMonitorSnapshot(
  bb: BbPluginApi,
  store: AllianceStore,
  roomId?: string,
  fleetConfigPath = "",
): Promise<MonitorSnapshot> {
  const rooms = roomId
    ? store.rooms().filter((r) => r.id === roomId)
    : store.rooms();
  const members = store.members(roomId);
  const obligations = store.obligations(roomId ? { roomId } : undefined);
  const alerts = store.alerts(roomId ? { roomId } : undefined);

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

  const alertCountByMember = new Map<string, number>();
  for (const alert of alerts) {
    if (alert.ackedAt !== null || !alert.memberId) continue;
    alertCountByMember.set(
      alert.memberId,
      (alertCountByMember.get(alert.memberId) ?? 0) + 1,
    );
  }

  const obCountByMember = new Map<string, number>();
  for (const ob of obligations) {
    if (ob.state !== "open" || !ob.ownerId) continue;
    obCountByMember.set(ob.ownerId, (obCountByMember.get(ob.ownerId) ?? 0) + 1);
  }

  const projectedMembers = members.map((member) => {
    const live = liveThreads.get(member.id);
    return projectMonitorMember(
      member,
      live
        ? {
            status: live.status,
            archivedAt: live.archivedAt,
            deletedAt: live.deletedAt,
            pendingInteractionCount: member.pendingInteractionCount,
            runtimeDisplayStatus: live.runtime?.displayStatus ?? null,
          }
        : undefined,
      live?.title ?? live?.titleFallback ?? null,
      alertCountByMember.get(member.id) ?? 0,
      obCountByMember.get(member.id) ?? 0,
    );
  });

  const fleet = await computeFleetSnapshot(bb, fleetConfigPath).catch(
    () => null,
  );

  return {
    rooms,
    members: projectedMembers,
    obligations,
    alerts,
    fleet,
    generatedAt: Date.now(),
  };
}

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const store = AllianceStore.open(bb);
  const hostClient = createAllianceHostClient(bb);
  const primaryHostTracker = new PrimaryHostTracker(bb);
  const lessonsCache = new RemoteLessonsCache();
  const hubEvidenceRoot = path.join(
    bb.server.experimental_dataDir,
    "plugins",
    bb.pluginId,
    "evidence",
  );
  void primaryHostTracker.refresh();

  const settingsHandle = bb.settings.define({
    hqWorkspaces: {
      type: "string",
      label: "HQ-Reserved Workspaces",
      description:
        "Comma-separated directory paths reserved exclusively for HQ.",
      default: "",
    },
    fleetConfigPath: {
      type: "string",
      label: "Fleet Config Path",
      description:
        "Optional JSON file path overriding config/fleet.example.json.",
      default: "",
    },
    watcherEnabled: {
      type: "boolean",
      label: "Deterministic Watcher",
      description:
        "Enable scheduled deadlock, stall, and approval timeout monitoring.",
      default: true,
    },
  });

  let settingsValues = await settingsHandle.get();
  settingsHandle.onChange((next) => {
    settingsValues = next;
  });

  bb.log.info(`${ALLIANCE_PLUGIN_ID} ${ALLIANCE_PLUGIN_VERSION} ready`);

  bb.agents.configure((ctx) => {
    const metaRole = RoleSchema.safeParse(ctx.pluginMetadata?.role);
    const member = store.member(ctx.thread.id);
    const role: Role | null = metaRole.success
      ? metaRole.data
      : (member?.role ?? null);

    if (!role) {
      return { tools: [], skills: [] };
    }

    const envHostId = ctx.host?.id ?? member?.hostId ?? null;
    const isRemoteHost = primaryHostTracker.isRemoteHost(envHostId);

    if (member) {
      const envIsWorktree =
        ctx.environment.workspaceProvisionType === "managed-worktree";
      const nextCwd =
        ctx.environment.path &&
        (envIsWorktree ||
          member.cwd === null ||
          (ctx.environment.id && member.environmentId === ctx.environment.id))
          ? normalizeHostOrLocalPath(ctx.environment.path, isRemoteHost)
          : null;
      const nextEnvId =
        ctx.environment.id &&
        ctx.environment.id !== member.environmentId &&
        (envIsWorktree || member.environmentId === null)
          ? ctx.environment.id
          : null;
      const nextHostId =
        ctx.host?.id && ctx.host.id !== member.hostId ? ctx.host.id : null;
      if (
        (nextCwd && nextCwd !== member.cwd) ||
        nextEnvId ||
        nextHostId ||
        (envIsWorktree && !member.isWorktree)
      ) {
        store.updateMember(member.id, {
          ...(nextCwd ? { cwd: nextCwd } : {}),
          ...(nextEnvId ? { environmentId: nextEnvId } : {}),
          ...(nextHostId ? { hostId: nextHostId } : {}),
          ...(envIsWorktree ? { isWorktree: true } : {}),
        });
      }
    }

    const roomId =
      typeof ctx.pluginMetadata?.roomId === "string"
        ? ctx.pluginMetadata.roomId
        : (member?.roomId ?? ctx.project.id);
    const briefPath =
      typeof ctx.pluginMetadata?.briefPath === "string"
        ? ctx.pluginMetadata.briefPath
        : (member?.briefPath ?? null);
    const ownerId = member
      ? (member.ownerId ?? member.parentId)
      : ctx.thread.parentThreadId;
    const lessonsText = lessonsCache.getSync(
      bb,
      envHostId,
      ctx.environment.path,
      isRemoteHost,
    );

    return {
      tools: [],
      skills: [...allowedSkillsForRole(role)],
      instructions: buildRoleInstructions(role, {
        roomId,
        threadId: ctx.thread.id,
        ownerId,
        briefPath,
        lessonsText,
      }),
    };
  });

  bb.experimental_hooks.on("message.dispatch", (ctx) =>
    evaluateDispatchGate(
      store,
      ctx,
      parseCommaList(settingsValues.hqWorkspaces),
      (hostId) => primaryHostTracker.isRemoteHost(hostId),
    ),
  );

  registerWatcherEvents(bb, store, Date.now, (hostId, envPath) => {
    void primaryHostTracker
      .refresh()
      .then((state) =>
        lessonsCache.prefetch(
          bb,
          hostId,
          envPath,
          isRemoteFromState(hostId, state),
        ),
      );
  });

  let sweepInFlight: Promise<unknown> | null = null;
  const triggerSweep = () => {
    if (sweepInFlight) return sweepInFlight;
    const run = runWatcherSweep(bb, store).finally(() => {
      if (sweepInFlight === run) {
        sweepInFlight = null;
      }
    });
    sweepInFlight = run;
    return run;
  };

  bb.background.schedule("watcher", "* * * * *", async () => {
    if (!settingsValues.watcherEnabled) return;
    await triggerSweep();
  });

  bb.background.schedule("heartbeat", "* * * * *", async () => {
    await runHeartbeatTick(bb, store);
  });

  bb.background.service("watcher-loop", {
    start(signal) {
      const timer = setInterval(() => {
        if (!settingsValues.watcherEnabled) return;
        void triggerSweep().catch((err) => {
          bb.log.warn(
            `Watcher loop error: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }, 30_000);
      timer.unref();
      signal.addEventListener(
        "abort",
        () => {
          clearInterval(timer);
        },
        { once: true },
      );
    },
  });

  bb.rpc.register(
    allianceRpcContract,
    {
      status() {
        return formatStatusPayload(store);
      },
      async "rooms.overview"(input) {
        return buildMonitorSnapshot(
          bb,
          store,
          input?.roomId,
          settingsValues.fleetConfigPath,
        );
      },
      "obligations.list"(input) {
        return store.obligations({
          roomId: input?.roomId,
          ownerId: input?.ownerId,
        });
      },
      "alerts.ack"(input) {
        const acked = store.ackAlert(input.alertId);
        if (!acked) {
          throw new experimental_PluginRpcRefusal({
            code: "not_found",
            message: `Unknown alert: ${input.alertId}`,
          });
        }
        notifyAllianceChanged(
          bb,
          Date.now(),
          acked.memberId ? [acked.memberId] : [],
        );
        return acked;
      },
      async "fleet.status"() {
        return computeFleetSnapshot(bb, settingsValues.fleetConfigPath);
      },
      async "policy.audit"() {
        return runConfigure(bb, { apply: false });
      },
      "threads.metadata"(input) {
        const result: Record<string, ThreadRowSummary | null> = {};
        const unacked = store.alerts({ unackedOnly: true });
        for (const key of input.keys) {
          const member = store.member(key);
          if (!member) {
            result[key] = null;
            continue;
          }
          const memberAlerts = unacked.filter((a) => a.memberId === key);
          result[key] = {
            threadId: member.id,
            roomId: member.roomId,
            role: member.role,
            decision: member.decision,
            handbackPhase: member.handbackPhase,
            needsHuman: member.needsHumanSince !== null,
            activeAlertCount: memberAlerts.length,
            latestAlertTitle: memberAlerts[0]?.title ?? null,
          };
        }
        return result;
      },
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Alliance Work rooms, obligations, fleet, and thread metadata RPC.",
    },
  );

  const runFleetCli = async (jsonFlag: boolean) => {
    const status = await computeFleetSnapshot(
      bb,
      settingsValues.fleetConfigPath,
    );
    return emitJsonOrText(jsonFlag, status, formatFleetTable(status));
  };

  bb.cli.register(
    defineCli({
      name: "alliance",
      summary: "Manage Alliance Work rooms, roles, obligations, and fleet.",
      commands: {
        status: cliCommand({
          summary: "Show Alliance Work plugin and room status.",
          options: {
            json: { type: "boolean", description: "Emit JSON output." },
          },
          run(input) {
            const payload = formatStatusPayload(store);
            const text = `${payload.pluginId} v${payload.version} (bb ${payload.bbTarget}) — rooms=${payload.roomCount}, members=${payload.memberCount}, openObligations=${payload.openObligationCount}, alerts=${payload.activeAlertCount}\n`;
            return input.options.json
              ? {
                  exitCode: 0,
                  stdout: `${JSON.stringify({ ok: true, ...payload })}\n`,
                }
              : { exitCode: 0, stdout: text };
          },
        }),

        "room create": cliCommand({
          summary: "Create or update an Alliance room.",
          options: {
            id: { type: "string", description: "Explicit room ID." },
            name: { type: "string", description: "Room display name." },
            cwd: { type: "string", description: "Room checkout path." },
            machine: {
              type: "string",
              aliases: ["host"],
              description: "Target machine name, alias, or host ID.",
            },
            project: {
              type: "string",
              description: "Associated bb project ID.",
            },
            artifacts: {
              type: "string",
              description: "Artifacts directory path.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input, ctx) {
            const primaryState = await primaryHostTracker.refresh();
            const targetHostId = input.options.machine
              ? (
                  await resolveMachineHost(
                    bb,
                    input.options.machine,
                    loadFleetConfigSync(settingsValues.fleetConfigPath),
                  )
                ).id
              : null;
            const isRemote = isRemoteFromState(targetHostId, primaryState);
            const rawCwd = input.options.cwd ?? ctx.cwd ?? process.cwd();
            const cwd = normalizeHostOrLocalPath(rawCwd, isRemote);
            const id = input.options.id ?? randomUUID();
            const room = store.upsertRoom({
              id,
              name:
                input.options.name ??
                (experimental_getHostPathBasename(cwd) || path.basename(cwd)),
              projectId: input.options.project ?? ctx.projectId ?? null,
              cwd,
              artifactsDir:
                input.options.artifacts ?? defaultArtifactsDir(cwd, id),
            });
            notifyAllianceChanged(bb, Date.now());
            return emitJsonOrText(
              input.options.json,
              room,
              `Room ${room.id} (${room.name}) at ${room.cwd}\n`,
            );
          },
        }),

        "room list": cliCommand({
          summary: "List Alliance rooms.",
          options: {
            json: { type: "boolean", description: "Emit JSON output." },
          },
          run(input) {
            const rooms = store.rooms();
            const text =
              rooms.length === 0
                ? "No rooms registered.\n"
                : `${rooms.map((r) => `${r.id} [${r.status}] ${r.name} (${r.cwd})`).join("\n")}\n`;
            return emitJsonOrText(input.options.json, rooms, text);
          },
        }),

        "room close": cliCommand({
          summary: "Close an Alliance room.",
          options: {
            room: { type: "string", required: true, description: "Room ID." },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          run(input) {
            const closed = store.closeRoom(input.options.room);
            if (!closed) failCli(`Unknown room: ${input.options.room}`);
            notifyAllianceChanged(bb, Date.now());
            return emitJsonOrText(
              input.options.json,
              closed,
              `Closed room ${closed.id}\n`,
            );
          },
        }),

        spawn: cliCommand({
          summary:
            "Spawn an Alliance role thread with authority and worktree checks.",
          options: {
            role: {
              type: "enum",
              values: ["hq", "supervisor", "lead", "peer", "lens"],
              required: true,
              description: "Alliance role to assign.",
            },
            project: {
              type: "string",
              required: true,
              description: "Target bb project ID.",
            },
            prompt: {
              type: "string",
              required: true,
              description: "Initial assignment prompt.",
            },
            room: { type: "string", description: "Room ID." },
            parent: {
              type: "string",
              description: "Parent thread ID (defaults to BB_THREAD_ID).",
            },
            machine: {
              type: "string",
              aliases: ["host"],
              description: "Target machine name, alias, or host ID.",
            },
            worktree: {
              type: "boolean",
              description: "Provision an isolated managed worktree.",
            },
            "base-branch": {
              type: "string",
              description: "Base branch for worktree.",
            },
            provider: { type: "string", description: "Provider ID." },
            model: { type: "string", description: "Model ID." },
            "reasoning-level": {
              type: "string",
              description: "Reasoning level.",
            },
            title: { type: "string", description: "Thread title." },
            brief: { type: "string", description: "Brief file path." },
            cwd: { type: "string", description: "Expected checkout path." },
            "send-at": {
              type: "string",
              description: "Defer first dispatch until ISO 8601 timestamp.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input, ctx) {
            const role = input.options.role as Role;
            const callerId = ctx.threadId ?? process.env.BB_THREAD_ID ?? null;
            const caller = callerId ? store.member(callerId) : null;
            if (caller) {
              const callerCheck = canSpawnRole(caller.role, role);
              if (!callerCheck.allowed) {
                failCli(callerCheck.reason);
              }
            }
            let sendAt: number | undefined;
            if (input.options["send-at"]) {
              const parsed = Date.parse(input.options["send-at"]);
              if (!Number.isFinite(parsed) || parsed <= Date.now()) {
                failCli(
                  `--send-at must be a valid future ISO 8601 timestamp: ${input.options["send-at"]}`,
                );
              }
              sendAt = parsed;
            }
            const parentId =
              input.options.parent ??
              ctx.threadId ??
              process.env.BB_THREAD_ID ??
              null;
            const parentMember = parentId ? store.member(parentId) : null;
            const primaryState = await primaryHostTracker.refresh();
            const fleetConfig = loadFleetConfigSync(
              settingsValues.fleetConfigPath,
            );
            const projectSources = await getProjectSources(
              bb,
              input.options.project,
            );

            let hostId: string | undefined;
            if (input.options.machine) {
              const matched = await resolveMachineHost(
                bb,
                input.options.machine,
                fleetConfig,
              );
              hostId = matched.id;
            } else if (input.options.worktree) {
              const resolvedWtHostId = await resolveWorktreeHostId(bb, {
                projectId: input.options.project,
                parentId,
                parentMember,
                primaryHostState: primaryState,
                sources: projectSources,
              });
              if (!resolvedWtHostId) {
                failCli(
                  "Cannot resolve target host for --worktree; pass --machine <host-id-or-name> or connect a persistent machine.",
                );
              }
              hostId = resolvedWtHostId;
            }

            const isRemoteTarget = isRemoteFromState(
              hostId ?? null,
              primaryState,
            );
            const explicitCwd = input.options.cwd
              ? normalizeHostOrLocalPath(input.options.cwd, isRemoteTarget)
              : null;
            const remoteSource =
              input.options.machine && !explicitCwd && hostId
                ? findProjectSourceForHost(projectSources, hostId)
                : null;
            const remoteSourceCwd = remoteSource
              ? normalizeHostOrLocalPath(remoteSource.path, isRemoteTarget)
              : null;
            const localFallbackCwd = normalizeHostOrLocalPath(
              parentMember?.cwd ?? ctx.cwd ?? process.cwd(),
              false,
            );
            const cwd: string | null = input.options.machine
              ? (explicitCwd ?? remoteSourceCwd ?? null)
              : (explicitCwd ?? localFallbackCwd);
            const roomId =
              input.options.room ??
              parentMember?.roomId ??
              (cwd ? store.roomByCwd(cwd)?.id : undefined) ??
              store
                .rooms()
                .find(
                  (r) =>
                    r.projectId === input.options.project &&
                    r.status === "open",
                )?.id ??
              input.options.project;

            try {
              validateSpawnRequest(store, {
                parentThreadId: parentId,
                childRole: role,
                cwd,
                isWorktree: input.options.worktree,
                hqWorkspaces: parseCommaList(settingsValues.hqWorkspaces),
                hostId: hostId ?? null,
                roomId,
                isRemoteHost: isRemoteTarget,
              });
            } catch (err) {
              failCli(err instanceof Error ? err.message : String(err));
            }

            if (cwd && !store.room(roomId)) {
              store.upsertRoom({
                id: roomId,
                name: roomId,
                projectId: input.options.project,
                cwd,
                artifactsDir: defaultArtifactsDir(cwd, roomId),
              });
            }

            const environment = input.options.worktree
              ? {
                  type: "host" as const,
                  hostId: hostId as string,
                  workspace: {
                    type: "managed-worktree" as const,
                    baseBranch: input.options["base-branch"]
                      ? {
                          kind: "named" as const,
                          name: input.options["base-branch"],
                        }
                      : { kind: "default" as const },
                  },
                }
              : hostId
                ? {
                    type: "host" as const,
                    hostId,
                    workspace: {
                      type: "unmanaged" as const,
                      path: explicitCwd,
                    },
                  }
                : { type: "project-default" as const };

            const thread = await bb.sdk.threads.spawn({
              projectId: input.options.project,
              prompt: input.options.prompt,
              ...(input.options.title ? { title: input.options.title } : {}),
              ...(callerId ? { senderThreadId: callerId } : {}),
              ...(parentId
                ? {
                    parentThreadId: parentId,
                    lifecycleOwnerThreadId: parentId,
                    parentNotifications: "auto" as const,
                  }
                : {}),
              ...(input.options.provider
                ? { providerId: input.options.provider }
                : {}),
              ...(input.options.model ? { model: input.options.model } : {}),
              ...(input.options["reasoning-level"]
                ? { reasoningLevel: input.options["reasoning-level"] }
                : {}),
              ...(sendAt !== undefined ? { sendAt } : {}),
              environment,
              pluginMetadata: {
                role,
                roomId,
                ...(cwd ? { cwd } : {}),
                ...(input.options.worktree ? { isWorktree: true } : {}),
                ...(input.options.brief
                  ? { briefPath: input.options.brief }
                  : {}),
              },
            });

            let resolvedCwd: string | null = cwd;
            let resolvedHostId: string | null = hostId ?? null;
            let isWorktree = Boolean(input.options.worktree);
            if (thread.environmentId) {
              try {
                const env = await bb.sdk.environments.get({
                  environmentId: thread.environmentId,
                });
                if (env.hostId) {
                  resolvedHostId = env.hostId;
                }
                if (env.path) {
                  resolvedCwd = normalizeHostOrLocalPath(
                    env.path,
                    isRemoteFromState(resolvedHostId, primaryState),
                  );
                }
                if (
                  env.workspaceProvisionType === "managed-worktree" ||
                  env.isWorktree
                ) {
                  isWorktree = true;
                }
              } catch {
                resolvedCwd = cwd;
              }
            }

            if (!store.room(roomId)) {
              const roomCwd = resolvedCwd ?? localFallbackCwd;
              store.upsertRoom({
                id: roomId,
                name: roomId,
                projectId: input.options.project,
                cwd: roomCwd,
                artifactsDir: defaultArtifactsDir(roomCwd, roomId),
              });
            }

            if (resolvedCwd && resolvedCwd !== cwd) {
              try {
                await bb.sdk.threads.updatePluginMetadata({
                  threadId: thread.id,
                  set: { cwd: resolvedCwd, isWorktree },
                });
              } catch {
                resolvedCwd = normalizeHostOrLocalPath(
                  resolvedCwd,
                  isRemoteFromState(resolvedHostId, primaryState),
                );
              }
            }

            const member = store.upsertMember({
              id: thread.id,
              roomId,
              role,
              parentId,
              ownerId: parentId,
              cwd: resolvedCwd,
              isWorktree,
              environmentId: thread.environmentId,
              hostId: resolvedHostId,
              providerId: thread.providerId,
              model: input.options.model ?? null,
              briefPath: input.options.brief ?? null,
              handbackPhase: "active",
            });

            if (
              resolvedCwd &&
              resolvedHostId &&
              isRemoteFromState(resolvedHostId, primaryState)
            ) {
              await lessonsCache.prefetch(
                bb,
                resolvedHostId,
                resolvedCwd,
                true,
              );
            }

            notifyAllianceChanged(bb, Date.now(), [member.id]);
            return emitJsonOrText(
              input.options.json,
              { thread, member },
              `Spawned ${role} thread ${thread.id} in room ${roomId}\n`,
            );
          },
        }),

        "member bind": cliCommand({
          summary: "Bind an existing bb thread to an Alliance role and room.",
          options: {
            thread: {
              type: "string",
              required: true,
              description: "Thread ID.",
            },
            role: {
              type: "enum",
              values: ["hq", "supervisor", "lead", "peer", "lens"],
              required: true,
              description: "Alliance role.",
            },
            room: { type: "string", description: "Room ID." },
            parent: { type: "string", description: "Parent thread ID." },
            owner: { type: "string", description: "Owner thread ID." },
            cwd: { type: "string", description: "Checkout path." },
            brief: { type: "string", description: "Brief path." },
            worktree: {
              type: "boolean",
              description: "Thread uses an isolated worktree.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input, ctx) {
            const role = input.options.role as Role;
            const primaryState = await primaryHostTracker.refresh();
            const thread = await bb.sdk.threads.get({
              threadId: input.options.thread,
            });
            const parentId =
              input.options.parent ?? thread.parentThreadId ?? null;
            let isWorktree = Boolean(input.options.worktree);
            let hostId: string | null = null;
            let envPath: string | null = null;
            if (thread.environmentId) {
              try {
                const env = await bb.sdk.environments.get({
                  environmentId: thread.environmentId,
                });
                if (env.hostId) {
                  hostId = env.hostId;
                }
                if (env.path) {
                  envPath = env.path;
                }
                if (
                  env.workspaceProvisionType === "managed-worktree" ||
                  env.isWorktree
                ) {
                  isWorktree = true;
                }
              } catch {
                envPath = null;
              }
            }
            const isRemote = isRemoteFromState(hostId, primaryState);
            const rawCwd =
              input.options.cwd ?? envPath ?? ctx.cwd ?? process.cwd();
            const cwd = normalizeHostOrLocalPath(rawCwd, isRemote);
            const roomId =
              input.options.room ??
              (parentId ? store.member(parentId)?.roomId : undefined) ??
              thread.projectId;

            try {
              validateSpawnRequest(store, {
                threadId: thread.id,
                parentThreadId: parentId,
                childRole: role,
                cwd,
                isWorktree,
                hqWorkspaces: parseCommaList(settingsValues.hqWorkspaces),
                hostId,
                isRemoteHost: isRemote,
              });
            } catch (err) {
              failCli(err instanceof Error ? err.message : String(err));
            }

            if (!store.room(roomId)) {
              store.upsertRoom({
                id: roomId,
                name: roomId,
                projectId: thread.projectId,
                cwd,
                artifactsDir: defaultArtifactsDir(cwd, roomId),
              });
            }

            await bb.sdk.threads.updatePluginMetadata({
              threadId: thread.id,
              set: {
                role,
                roomId,
                cwd,
                ...(isWorktree ? { isWorktree: true } : {}),
                ...(input.options.brief
                  ? { briefPath: input.options.brief }
                  : {}),
              },
            });

            const member = store.upsertMember({
              id: thread.id,
              roomId,
              role,
              parentId,
              ownerId: input.options.owner ?? parentId,
              cwd,
              isWorktree,
              environmentId: thread.environmentId,
              hostId,
              providerId: thread.providerId,
              briefPath: input.options.brief ?? null,
            });

            if (isRemote && hostId) {
              await lessonsCache.prefetch(bb, hostId, cwd, true);
            }

            notifyAllianceChanged(bb, Date.now(), [member.id]);
            return emitJsonOrText(
              input.options.json,
              member,
              `Bound thread ${member.id} as ${member.role} in room ${member.roomId}\n`,
            );
          },
        }),

        "member owner": cliCommand({
          summary:
            "Transfer responsible ownership of a member with CAS revision.",
          options: {
            thread: {
              type: "string",
              required: true,
              description: "Member thread ID.",
            },
            owner: {
              type: "string",
              required: true,
              description: "New owner thread ID or 'human'.",
            },
            revision: {
              type: "integer",
              min: 1,
              max: 1_000_000,
              required: true,
              description: "Expected ownership revision.",
            },
            evidence: {
              type: "string",
              description: "Regular evidence file path.",
            },
            machine: {
              type: "string",
              aliases: ["host"],
              description:
                "Machine name, alias, or host ID holding the evidence file.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input, ctx) {
            if (input.options.evidence) {
              try {
                await resolveEvidenceFileDigest(bb, store, {
                  rawPath: input.options.evidence,
                  machine: input.options.machine,
                  threadId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
                  cwd: ctx.cwd ?? null,
                  hubEvidenceRoot,
                  primaryHostState: await primaryHostTracker.refresh(),
                  fleetConfig: loadFleetConfigSync(
                    settingsValues.fleetConfigPath,
                  ),
                });
              } catch (err) {
                failCli(err instanceof Error ? err.message : String(err));
              }
            }
            const nextOwner =
              input.options.owner.toLowerCase() === "human"
                ? null
                : input.options.owner;
            if (nextOwner && !store.member(nextOwner)) {
              failCli(`Unknown successor owner member: ${nextOwner}`);
            }
            try {
              const updated = store.transferOwnership(
                input.options.thread,
                nextOwner,
                input.options.revision,
              );
              notifyAllianceChanged(bb, Date.now(), [updated.id]);
              return emitJsonOrText(
                input.options.json,
                updated,
                `Transferred ${updated.id} to ${updated.ownerId ?? "Human"} (revision ${updated.ownershipRevision})\n`,
              );
            } catch (err) {
              failCli(err instanceof Error ? err.message : String(err));
            }
          },
        }),

        "member list": cliCommand({
          summary: "List Alliance room members.",
          options: {
            room: { type: "string", description: "Filter by room ID." },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          run(input) {
            const members = store.members(input.options.room);
            const text =
              members.length === 0
                ? "No members registered.\n"
                : `${members.map((m) => `${m.id} [${m.role}] room=${m.roomId} host=${m.hostId ?? "local"} decision=${m.decision} phase=${m.handbackPhase}`).join("\n")}\n`;
            return emitJsonOrText(input.options.json, members, text);
          },
        }),

        handback: cliCommand({
          summary:
            "Record handback phase (review, blocked, waiting, active) for a member.",
          options: {
            phase: {
              type: "enum",
              values: ["active", "review", "blocked", "waiting"],
              required: true,
              description: "Handback phase.",
            },
            reason: {
              type: "string",
              required: true,
              description: "Handback summary or blocker.",
            },
            thread: {
              type: "string",
              description: "Target thread ID (defaults to BB_THREAD_ID).",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          run(input, ctx) {
            const threadId =
              input.options.thread ?? ctx.threadId ?? process.env.BB_THREAD_ID;
            if (!threadId) {
              failCli("handback requires --thread or BB_THREAD_ID.");
            }
            const member = store.member(threadId);
            if (!member) {
              failCli(`Unknown Alliance member: ${threadId}`);
            }
            const now = Date.now();
            const updated = store.updateMember(member.id, {
              handbackPhase: input.options.phase,
              handbackReason: input.options.reason,
              lastOutcome:
                input.options.phase === "review"
                  ? "completed"
                  : member.lastOutcome,
              lastTurnEndedAt:
                input.options.phase === "review"
                  ? (member.lastTurnEndedAt ?? now)
                  : member.lastTurnEndedAt,
              updatedAt: now,
            });
            notifyAllianceChanged(bb, now, [member.id]);
            return emitJsonOrText(
              input.options.json,
              updated,
              `Handback recorded: ${threadId} -> ${input.options.phase} (${input.options.reason})\n`,
            );
          },
        }),

        verify: cliCommand({
          summary:
            "Run candidate-bound verification command and write report.json.",
          passthrough: true,
          options: {
            scenario: {
              type: "string",
              required: true,
              description: "Verification scenario name.",
            },
            kind: {
              type: "enum",
              values: ["test", "runtime", "analysis"],
              default: "test",
              description: "Verification evidence kind.",
            },
            cwd: { type: "string", description: "Candidate checkout path." },
            machine: {
              type: "string",
              aliases: ["host"],
              description: "Target machine name, alias, or host ID.",
            },
            base: {
              type: "string",
              description: "Git base commit for contribution diff.",
            },
            out: {
              type: "string",
              description:
                "Evidence output directory outside candidate checkout.",
            },
            thread: { type: "string", description: "Member thread ID." },
            input: {
              type: "string",
              repeatable: true,
              description: "Explicit candidate input path.",
            },
            artifact: {
              type: "string",
              repeatable: true,
              description: "Additional artifact path.",
            },
            unverified: {
              type: "string",
              repeatable: true,
              description: "Explicitly unverified scope.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input, ctx) {
            if (input.passthrough.length === 0) {
              failCli("verify requires a command after `--`.");
            }
            const threadId =
              input.options.thread ??
              ctx.threadId ??
              process.env.BB_THREAD_ID ??
              null;
            const member = threadId ? store.member(threadId) : null;
            const primaryState = await primaryHostTracker.refresh();
            const fleetConfig = loadFleetConfigSync(
              settingsValues.fleetConfigPath,
            );
            const targetHostId = input.options.machine
              ? (
                  await resolveMachineHost(
                    bb,
                    input.options.machine,
                    fleetConfig,
                  )
                ).id
              : (member?.hostId ??
                (await resolveInvokingHostId(bb, store, {
                  threadId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
                  fleetConfig,
                  primaryHostState: primaryState,
                })));
            const isRemote = isRemoteFromState(targetHostId, primaryState);

            let cwd: string;
            if (input.options.cwd) {
              if (isRemote) {
                const baseDir = member?.cwd ?? ctx.cwd ?? null;
                const resolved = baseDir
                  ? experimental_resolveHostPath({
                      rootPath: baseDir,
                      path: input.options.cwd,
                    })
                  : experimental_normalizeHostPath(input.options.cwd);
                if (!resolved) {
                  failCli(
                    `Remote verify --cwd must be absolute or resolvable from checkout: ${input.options.cwd}`,
                  );
                }
                cwd = resolved;
              } else {
                cwd = path.resolve(ctx.cwd ?? process.cwd(), input.options.cwd);
              }
            } else if (input.options.thread && member?.cwd) {
              cwd = normalizeHostOrLocalPath(member.cwd, isRemote);
            } else if (
              member?.cwd &&
              (!input.options.machine || targetHostId === member.hostId)
            ) {
              cwd = normalizeHostOrLocalPath(member.cwd, isRemote);
            } else if (ctx.cwd) {
              cwd = normalizeHostOrLocalPath(ctx.cwd, isRemote);
            } else if (!isRemote) {
              cwd = process.cwd();
            } else {
              failCli(
                "Remote verify requires --cwd or a bound --thread with a recorded checkout path.",
              );
            }

            const room = member
              ? store.room(member.roomId)
              : store.roomByCwd(cwd);
            const runId = randomUUID().slice(0, 8);
            const outputDir =
              input.options.out ??
              path.join(hubEvidenceRoot, `${Date.now()}-${runId}`);

            try {
              let result: {
                path: string;
                report: ReturnType<typeof EvidenceReportSchema.parse>;
              };
              if (isRemote && targetHostId) {
                const hostResult = await hostClient.call(
                  "verify",
                  {
                    cwd,
                    command: input.passthrough,
                    scenario: input.options.scenario,
                    kind: input.options.kind,
                    inputs: input.options.input,
                    artifacts: input.options.artifact,
                    unverified: input.options.unverified,
                    threadId,
                    ...(input.options.base !== undefined
                      ? { base: input.options.base }
                      : {}),
                    timeoutMs: HOST_VERIFY_DEFAULT_TIMEOUT_MS,
                  },
                  {
                    hostId: targetHostId,
                    signal: ctx.signal,
                    timeoutMs: HOST_VERIFY_DEFAULT_TIMEOUT_MS,
                  },
                );
                const preResolvedOut = await resolveTargetPath(outputDir);
                await mkdir(preResolvedOut, { recursive: true, mode: 0o700 });
                const resolvedOut = await realpath(preResolvedOut);
                const logBytes = Buffer.from(
                  hostResult.commandLogBase64,
                  "base64",
                );
                const hubLogPath = path.join(resolvedOut, "command.log");
                await writeFile(hubLogPath, logBytes, {
                  flag: "wx",
                  mode: 0o600,
                });
                const hubLogDigest = sha256Hex(logBytes);
                const remoteArtifacts = hostResult.report.artifacts
                  .slice(1)
                  .map((a) => ({
                    path: a.path,
                    digest: a.digest,
                    hostId: targetHostId,
                  }));
                const persistedReport = EvidenceReportSchema.parse({
                  ...hostResult.report,
                  candidate: {
                    ...hostResult.report.candidate,
                    hostId: targetHostId,
                  },
                  artifacts: [
                    { path: hubLogPath, digest: hubLogDigest },
                    ...remoteArtifacts,
                  ],
                  unverified: hostResult.commandLogTruncated
                    ? [
                        ...hostResult.report.unverified,
                        "Remote command.log exceeded 2 MiB; hub retained trailing 2 MiB.",
                      ]
                    : hostResult.report.unverified,
                });
                const reportPath = path.join(resolvedOut, "report.json");
                await writeFile(
                  reportPath,
                  `${JSON.stringify(persistedReport, null, 2)}\n`,
                  { flag: "wx", mode: 0o600 },
                );
                await writeFile(
                  path.join(resolvedOut, "fingerprints.json"),
                  `${JSON.stringify(hostResult.fingerprints, null, 2)}\n`,
                  { flag: "wx", mode: 0o600 },
                );
                result = { path: reportPath, report: persistedReport };
              } else {
                result = await runVerification({
                  cwd,
                  outputDir,
                  command: input.passthrough,
                  scenario: input.options.scenario,
                  kind: input.options.kind,
                  inputs: input.options.input,
                  artifacts: input.options.artifact,
                  unverified: input.options.unverified,
                  threadId,
                  hostId: targetHostId,
                  base: input.options.base,
                  signal: ctx.signal,
                });
              }
              store.saveEvidenceReport({
                id: result.report.id,
                roomId: room?.id ?? null,
                threadId,
                reportPath: result.path,
                candidateCwd: result.report.candidate.cwd,
                candidateHead: result.report.candidate.head,
                candidateDigest: result.report.candidate.digest,
                kind: result.report.kind,
                scenario: result.report.scenario,
                verdict: result.report.verdict,
                exitCode: result.report.exitCode,
                reportJson: JSON.stringify(result.report),
              });
              notifyAllianceChanged(bb, Date.now(), threadId ? [threadId] : []);
              return {
                exitCode: result.report.verdict === "PASS" ? 0 : 1,
                stdout: input.options.json
                  ? `${JSON.stringify({ ok: result.report.verdict === "PASS", path: result.path, report: result.report })}\n`
                  : `${result.report.verdict} (${result.report.scenario}) -> ${result.path}\n`,
              };
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err);
              failCli(
                isRemote && targetHostId
                  ? `Remote verification on host ${targetHostId} failed: ${detail}`
                  : detail,
              );
            }
          },
        }),

        accept: cliCommand({
          summary:
            "Accept a member's verified candidate within the responsible owner chain.",
          options: {
            thread: {
              type: "string",
              required: true,
              description: "Target member thread ID.",
            },
            report: {
              type: "string",
              description: "Absolute path to verify report.json.",
            },
            machine: {
              type: "string",
              aliases: ["host"],
              description:
                "Machine name, alias, or host ID holding a custom --report file.",
            },
            product: {
              type: "boolean",
              description:
                "Record product acceptance (requires runtime evidence).",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input, ctx) {
            const actorThreadId =
              ctx.threadId ?? process.env.BB_THREAD_ID ?? null;
            try {
              const primaryState = await primaryHostTracker.refresh();
              const reportHostId = input.options.machine
                ? (
                    await resolveMachineHost(
                      bb,
                      input.options.machine,
                      loadFleetConfigSync(settingsValues.fleetConfigPath),
                    )
                  ).id
                : null;
              const bridge = createEvidenceHostBridge(
                bb,
                hostClient,
                hubEvidenceRoot,
                primaryState,
              );
              const res = await acceptDecision(store, {
                memberId: input.options.thread,
                actorThreadId,
                reportPath: input.options.report ?? null,
                reportHostId,
                product: input.options.product,
                bridge,
              });
              notifyAllianceChanged(bb, Date.now(), [res.memberId]);
              return emitJsonOrText(
                input.options.json,
                res,
                `Accepted ${res.memberId} (${res.scope ?? "technical"}) by ${res.decidedBy ?? "Human"}\n`,
              );
            } catch (err) {
              failCli(err instanceof Error ? err.message : String(err));
            }
          },
        }),

        reject: cliCommand({
          summary:
            "Reject a member's handback with a reason (optionally waking for rework).",
          options: {
            thread: {
              type: "string",
              required: true,
              description: "Target member thread ID.",
            },
            reason: {
              type: "string",
              required: true,
              description: "Rejection reason.",
            },
            rework: {
              type: "boolean",
              description: "Send queued rework notice to target thread.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input, ctx) {
            const actorThreadId =
              ctx.threadId ?? process.env.BB_THREAD_ID ?? null;
            try {
              authorizeDecision(store, input.options.thread, actorThreadId);
            } catch (err) {
              failCli(err instanceof Error ? err.message : String(err));
            }
            const now = Date.now();
            const updated = store.updateMember(input.options.thread, {
              decision: "rejected",
              decisionBy: actorThreadId ?? "Human",
              decisionAt: now,
              handbackPhase: "active",
              handbackReason: input.options.reason,
              updatedAt: now,
            });
            if (input.options.rework) {
              await bb.sdk.threads.send({
                threadId: input.options.thread,
                input: [
                  {
                    type: "text",
                    text: `Rejected for rework: ${input.options.reason}`,
                    mentions: [],
                  },
                ],
                mode: "queue-if-active",
              });
            }
            notifyAllianceChanged(bb, now, [input.options.thread]);
            return emitJsonOrText(
              input.options.json,
              updated,
              `Rejected ${input.options.thread}: ${input.options.reason}\n`,
            );
          },
        }),

        close: cliCommand({
          summary:
            "Close a member lane without acceptance (superseded or parked).",
          options: {
            thread: {
              type: "string",
              required: true,
              description: "Target member thread ID.",
            },
            reason: {
              type: "string",
              required: true,
              description: "Closure reason.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          run(input, ctx) {
            const actorThreadId =
              ctx.threadId ?? process.env.BB_THREAD_ID ?? null;
            try {
              authorizeDecision(store, input.options.thread, actorThreadId);
            } catch (err) {
              failCli(err instanceof Error ? err.message : String(err));
            }
            const now = Date.now();
            const updated = store.updateMember(input.options.thread, {
              decision: "closed",
              decisionBy: actorThreadId ?? "Human",
              decisionAt: now,
              handbackPhase: "archived",
              handbackReason: input.options.reason,
              needsHumanSince: null,
              needsHumanReason: null,
              updatedAt: now,
            });
            store.resolveAlertsForMember(
              input.options.thread,
              ["quiescent_deadlock", "needs_human", "stall"],
              now,
            );
            notifyAllianceChanged(bb, now, [input.options.thread]);
            return emitJsonOrText(
              input.options.json,
              updated,
              `Closed ${input.options.thread}: ${input.options.reason}\n`,
            );
          },
        }),

        "obligations list": cliCommand({
          summary: "List durable obligations.",
          options: {
            room: { type: "string", description: "Filter by room ID." },
            owner: {
              type: "string",
              description: "Filter by owner thread ID.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          run(input) {
            const items = store.obligations({
              roomId: input.options.room,
              ownerId: input.options.owner,
            });
            const text =
              items.length === 0
                ? "No obligations recorded.\n"
                : `${items.map((o) => `${o.key} [${o.state} r${o.revision}] owner=${o.ownerId ?? "Human"} next="${o.nextAction}"`).join("\n")}\n`;
            return emitJsonOrText(input.options.json, items, text);
          },
        }),

        "obligations add": cliCommand({
          summary: "Add a durable obligation.",
          options: {
            key: {
              type: "string",
              required: true,
              description: "Unique obligation key.",
            },
            room: { type: "string", required: true, description: "Room ID." },
            owner: {
              type: "string",
              description: "Owner thread ID (omit for Human).",
            },
            "next-action": {
              type: "string",
              required: true,
              description: "Required next action.",
            },
            authority: {
              type: "string",
              required: true,
              description: "Granting authority.",
            },
            condition: {
              type: "string",
              repeatable: true,
              description: "Condition as id=description.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          run(input) {
            if (!store.room(input.options.room)) {
              failCli(`Unknown room: ${input.options.room}`);
            }
            const conditions: ObligationCondition[] =
              input.options.condition.map((raw) => {
                const idx = raw.indexOf("=");
                if (idx <= 0) {
                  failCli(`Condition must be id=description: ${raw}`);
                }
                return {
                  id: raw.slice(0, idx).trim(),
                  description: raw.slice(idx + 1).trim(),
                };
              });
            const inputHash = createHash("sha256")
              .update(
                JSON.stringify({
                  key: input.options.key,
                  roomId: input.options.room,
                  ownerId: input.options.owner ?? null,
                  nextAction: input.options["next-action"],
                  authority: input.options.authority,
                  conditions,
                }),
              )
              .digest("hex");
            try {
              const ob = store.addObligation({
                key: input.options.key,
                roomId: input.options.room,
                ownerId: input.options.owner ?? null,
                nextAction: input.options["next-action"],
                authority: input.options.authority,
                conditions,
                inputHash,
              });
              notifyAllianceChanged(
                bb,
                Date.now(),
                ob.ownerId ? [ob.ownerId] : [],
              );
              return emitJsonOrText(
                input.options.json,
                ob,
                `Added obligation ${ob.key} (revision ${ob.revision})\n`,
              );
            } catch (err) {
              failCli(err instanceof Error ? err.message : String(err));
            }
          },
        }),

        "obligations observe": cliCommand({
          summary:
            "Record a condition observation backed by regular-file evidence.",
          options: {
            key: {
              type: "string",
              required: true,
              description: "Obligation key.",
            },
            condition: {
              type: "string",
              required: true,
              description: "Condition ID.",
            },
            "valid-until": {
              type: "integer",
              min: 1,
              max: 9_999_999_999_999,
              required: true,
              description: "Epoch ms expiry.",
            },
            evidence: {
              type: "string",
              required: true,
              description: "Absolute regular file path.",
            },
            machine: {
              type: "string",
              aliases: ["host"],
              description:
                "Machine name, alias, or host ID holding the evidence file.",
            },
            revision: {
              type: "integer",
              min: 1,
              max: 1_000_000,
              required: true,
              description: "Expected revision.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input, ctx) {
            try {
              const resolved = await resolveEvidenceFileDigest(bb, store, {
                rawPath: input.options.evidence,
                machine: input.options.machine,
                threadId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
                cwd: ctx.cwd ?? null,
                hubEvidenceRoot,
                primaryHostState: await primaryHostTracker.refresh(),
                fleetConfig: loadFleetConfigSync(
                  settingsValues.fleetConfigPath,
                ),
              });
              const updated = store.applyObligationAction({
                key: input.options.key,
                action: "observe",
                expectedRevision: input.options.revision,
                actorId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
                conditionId: input.options.condition,
                validUntil: input.options["valid-until"],
                evidencePath: resolved.path,
                evidenceDigest: resolved.digest,
              });
              notifyAllianceChanged(
                bb,
                Date.now(),
                updated.ownerId ? [updated.ownerId] : [],
              );
              return emitJsonOrText(
                input.options.json,
                updated,
                `Observed ${updated.key}:${input.options.condition} (r${updated.revision})\n`,
              );
            } catch (err) {
              failCli(err instanceof Error ? err.message : String(err));
            }
          },
        }),

        "obligations handoff": cliCommand({
          summary: "Hand off an open obligation to a successor owner or Human.",
          options: {
            key: {
              type: "string",
              required: true,
              description: "Obligation key.",
            },
            "next-owner": {
              type: "string",
              required: true,
              description: "Successor thread ID or 'human'.",
            },
            evidence: {
              type: "string",
              required: true,
              description: "Absolute regular file path.",
            },
            machine: {
              type: "string",
              aliases: ["host"],
              description:
                "Machine name, alias, or host ID holding the evidence file.",
            },
            revision: {
              type: "integer",
              min: 1,
              max: 1_000_000,
              required: true,
              description: "Expected revision.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input, ctx) {
            try {
              const resolved = await resolveEvidenceFileDigest(bb, store, {
                rawPath: input.options.evidence,
                machine: input.options.machine,
                threadId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
                cwd: ctx.cwd ?? null,
                hubEvidenceRoot,
                primaryHostState: await primaryHostTracker.refresh(),
                fleetConfig: loadFleetConfigSync(
                  settingsValues.fleetConfigPath,
                ),
              });
              const nextOwnerId =
                input.options["next-owner"].toLowerCase() === "human"
                  ? null
                  : input.options["next-owner"];
              const updated = store.applyObligationAction({
                key: input.options.key,
                action: "handoff",
                expectedRevision: input.options.revision,
                actorId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
                nextOwnerId,
                evidencePath: resolved.path,
                evidenceDigest: resolved.digest,
              });
              notifyAllianceChanged(
                bb,
                Date.now(),
                updated.ownerId ? [updated.ownerId] : [],
              );
              return emitJsonOrText(
                input.options.json,
                updated,
                `Handed off ${updated.key} to ${updated.ownerId ?? "Human"} (r${updated.revision})\n`,
              );
            } catch (err) {
              failCli(err instanceof Error ? err.message : String(err));
            }
          },
        }),

        "obligations fulfill": cliCommand({
          summary: "Mark an obligation fulfilled after all conditions are met.",
          options: {
            key: {
              type: "string",
              required: true,
              description: "Obligation key.",
            },
            evidence: {
              type: "string",
              required: true,
              description: "Absolute regular file path.",
            },
            machine: {
              type: "string",
              aliases: ["host"],
              description:
                "Machine name, alias, or host ID holding the evidence file.",
            },
            revision: {
              type: "integer",
              min: 1,
              max: 1_000_000,
              required: true,
              description: "Expected revision.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input, ctx) {
            try {
              const resolved = await resolveEvidenceFileDigest(bb, store, {
                rawPath: input.options.evidence,
                machine: input.options.machine,
                threadId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
                cwd: ctx.cwd ?? null,
                hubEvidenceRoot,
                primaryHostState: await primaryHostTracker.refresh(),
                fleetConfig: loadFleetConfigSync(
                  settingsValues.fleetConfigPath,
                ),
              });
              const updated = store.applyObligationAction({
                key: input.options.key,
                action: "fulfill",
                expectedRevision: input.options.revision,
                actorId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
                evidencePath: resolved.path,
                evidenceDigest: resolved.digest,
              });
              notifyAllianceChanged(
                bb,
                Date.now(),
                updated.ownerId ? [updated.ownerId] : [],
              );
              return emitJsonOrText(
                input.options.json,
                updated,
                `Fulfilled ${updated.key} (r${updated.revision})\n`,
              );
            } catch (err) {
              failCli(err instanceof Error ? err.message : String(err));
            }
          },
        }),

        "obligations cancel": cliCommand({
          summary: "Cancel an open obligation.",
          options: {
            key: {
              type: "string",
              required: true,
              description: "Obligation key.",
            },
            evidence: {
              type: "string",
              required: true,
              description: "Absolute regular file path.",
            },
            machine: {
              type: "string",
              aliases: ["host"],
              description:
                "Machine name, alias, or host ID holding the evidence file.",
            },
            revision: {
              type: "integer",
              min: 1,
              max: 1_000_000,
              required: true,
              description: "Expected revision.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input, ctx) {
            try {
              const resolved = await resolveEvidenceFileDigest(bb, store, {
                rawPath: input.options.evidence,
                machine: input.options.machine,
                threadId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
                cwd: ctx.cwd ?? null,
                hubEvidenceRoot,
                primaryHostState: await primaryHostTracker.refresh(),
                fleetConfig: loadFleetConfigSync(
                  settingsValues.fleetConfigPath,
                ),
              });
              const updated = store.applyObligationAction({
                key: input.options.key,
                action: "cancel",
                expectedRevision: input.options.revision,
                actorId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
                evidencePath: resolved.path,
                evidenceDigest: resolved.digest,
              });
              notifyAllianceChanged(
                bb,
                Date.now(),
                updated.ownerId ? [updated.ownerId] : [],
              );
              return emitJsonOrText(
                input.options.json,
                updated,
                `Canceled ${updated.key} (r${updated.revision})\n`,
              );
            } catch (err) {
              failCli(err instanceof Error ? err.message : String(err));
            }
          },
        }),

        "alerts list": cliCommand({
          summary: "List Watcher alerts.",
          options: {
            room: { type: "string", description: "Filter by room ID." },
            all: {
              type: "boolean",
              description: "Include acknowledged alerts.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          run(input) {
            const alerts = store.alerts({
              roomId: input.options.room,
              unackedOnly: !input.options.all,
            });
            const text =
              alerts.length === 0
                ? "No active alerts.\n"
                : `${alerts.map((a) => `${a.id} [${a.severity}/${a.kind}] ${a.title}`).join("\n")}\n`;
            return emitJsonOrText(input.options.json, alerts, text);
          },
        }),

        "alerts ack": cliCommand({
          summary: "Acknowledge a Watcher alert.",
          options: {
            id: { type: "string", required: true, description: "Alert ID." },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          run(input) {
            const acked = store.ackAlert(input.options.id);
            if (!acked) failCli(`Unknown alert: ${input.options.id}`);
            notifyAllianceChanged(
              bb,
              Date.now(),
              acked.memberId ? [acked.memberId] : [],
            );
            return emitJsonOrText(
              input.options.json,
              acked,
              `Acknowledged alert ${acked.id}\n`,
            );
          },
        }),

        tell: cliCommand({
          summary:
            "Send a queue-safe message to an Alliance thread (supports --file cross-host and opt-in --steer).",
          positionals: [
            {
              name: "thread",
              required: true,
              description: "Target thread ID.",
            },
            {
              name: "message",
              variadic: true,
              description: "Message text (omit when using --file).",
            },
          ],
          options: {
            file: {
              type: "string",
              description:
                "Path to UTF-8 text file containing the message (read on invoking host or --machine).",
            },
            machine: {
              type: "string",
              aliases: ["host"],
              description:
                "Machine name, alias, or host ID holding the --file path.",
            },
            steer: {
              type: "boolean",
              description:
                "Interrupt/steer an active turn instead of queuing behind it.",
            },
            "send-at": {
              type: "string",
              description: "Defer delivery until ISO 8601 timestamp.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input, ctx) {
            const targetThreadId = input.positionals.thread;
            const inlineWords = input.positionals.message;
            if (input.options.file && inlineWords.length > 0) {
              failCli("Pass --file or an inline message, not both.");
            }
            let sendAt: number | undefined;
            if (input.options["send-at"]) {
              const parsed = Date.parse(input.options["send-at"]);
              if (!Number.isFinite(parsed) || parsed <= Date.now()) {
                failCli(
                  `--send-at must be a valid future ISO 8601 timestamp: ${input.options["send-at"]}`,
                );
              }
              sendAt = parsed;
            }
            let text: string;
            if (input.options.file) {
              try {
                const file = await readTextHostOrLocalFile(bb, store, {
                  rawPath: input.options.file,
                  machine: input.options.machine,
                  threadId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
                  cwd: ctx.cwd ?? null,
                  primaryHostState: await primaryHostTracker.refresh(),
                  fleetConfig: loadFleetConfigSync(
                    settingsValues.fleetConfigPath,
                  ),
                });
                text = file.text;
              } catch (err) {
                failCli(err instanceof Error ? err.message : String(err));
              }
            } else {
              text = inlineWords.join(" ");
            }
            if (text.trim() === "" || text.trim() === "-") {
              failCli(
                "No message provided. Pass message text or --file <path> (stdin '-' is not read).",
              );
            }
            const senderThreadId =
              ctx.threadId ?? process.env.BB_THREAD_ID ?? undefined;
            const mode = input.options.steer
              ? ("steer-if-active" as const)
              : ("queue-if-active" as const);
            const result = await bb.sdk.threads.send({
              threadId: targetThreadId,
              input: [{ type: "text", text, mentions: [] }],
              mode,
              ...(senderThreadId ? { senderThreadId } : {}),
              ...(sendAt !== undefined ? { sendAt } : {}),
            });
            return emitJsonOrText(
              input.options.json,
              {
                threadId: targetThreadId,
                mode,
                delivery: result.delivery,
                ...(sendAt !== undefined ? { sendAt } : {}),
              },
              `Message ${result.delivery} to ${targetThreadId} (${mode}).\n`,
            );
          },
        }),

        heartbeat: cliCommand({
          summary:
            "Enable, disable, or inspect an AFK-safe idle check-in heartbeat for HQ or Lead threads.",
          positionals: [
            {
              name: "action",
              description: "Optional action: 'off' or 'status'.",
            },
          ],
          options: {
            every: {
              type: "integer",
              min: HEARTBEAT_MIN_EVERY_MINUTES,
              max: 240,
              description: `Cadence in minutes while idle (min ${HEARTBEAT_MIN_EVERY_MINUTES}).`,
            },
            hours: {
              type: "integer",
              min: 1,
              max: HEARTBEAT_MAX_HOURS,
              description: `Duration in hours before auto-stop (default ${HEARTBEAT_DEFAULT_HOURS}, max ${HEARTBEAT_MAX_HOURS}).`,
            },
            "max-ticks": {
              type: "integer",
              min: 1,
              max: HEARTBEAT_MAX_TICKS_LIMIT,
              description: `Maximum wakeups before auto-stop (default ${HEARTBEAT_DEFAULT_MAX_TICKS}, max ${HEARTBEAT_MAX_TICKS_LIMIT}).`,
            },
            off: {
              type: "boolean",
              description: "Disable the heartbeat for the target thread.",
            },
            thread: {
              type: "string",
              description:
                "Target HQ/Lead thread ID (defaults to BB_THREAD_ID).",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input, ctx) {
            const action = input.positionals.action?.toLowerCase();
            if (action === "status") {
              const items = await listHeartbeats(bb);
              const targetFilter = input.options.thread;
              const filtered = targetFilter
                ? items.filter((item) => item.threadId === targetFilter)
                : items;
              const text =
                filtered.length === 0
                  ? "No active heartbeats.\n"
                  : `${filtered.map((h) => `${h.threadId} [${h.role}] every=${h.everyMinutes}m ticks=${h.ticksSent}/${h.maxTicks} next=${new Date(h.nextAt).toISOString()} until=${new Date(h.until).toISOString()}`).join("\n")}\n`;
              return emitJsonOrText(input.options.json, filtered, text);
            }

            const threadId =
              input.options.thread ?? ctx.threadId ?? process.env.BB_THREAD_ID;
            if (!threadId) {
              failCli("heartbeat requires --thread or BB_THREAD_ID.");
            }

            if (action === "off" || input.options.off) {
              await stopHeartbeat(bb, threadId);
              return emitJsonOrText(
                input.options.json,
                { threadId, active: false },
                `Heartbeat off for ${threadId}.\n`,
              );
            }
            if (action !== undefined) {
              failCli(
                `Unknown heartbeat action: ${action}. Use 'off', 'status', or pass --every <minutes>.`,
              );
            }
            if (input.options.every === undefined) {
              failCli(
                "heartbeat requires --every <minutes> (or 'off' / 'status').",
              );
            }
            try {
              const entry = await setHeartbeat(bb, store, {
                threadId,
                everyMinutes: input.options.every,
                hours: input.options.hours,
                maxTicks: input.options["max-ticks"],
              });
              const hours = input.options.hours ?? HEARTBEAT_DEFAULT_HOURS;
              return emitJsonOrText(
                input.options.json,
                entry,
                `Heartbeat enabled for ${entry.threadId} (${entry.role}) every ${entry.everyMinutes}m for ${hours}h (max ${entry.maxTicks} ticks; auto-stops when 0 active children or waiting on Human). Stop with: bb alliance heartbeat off\n`,
              );
            } catch (err) {
              failCli(err instanceof Error ? err.message : String(err));
            }
          },
        }),

        fleet: cliCommand({
          summary:
            "Inspect multi-device fleet connectivity and provider readiness.",
          aliases: ["fleet status"],
          options: {
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input) {
            return runFleetCli(input.options.json);
          },
        }),

        configure: cliCommand({
          summary:
            "Audit or apply config/bb-plugins.json policy and provider settings.",
          options: {
            apply: {
              type: "boolean",
              description: "Apply enable/disable and provider settings.",
            },
            json: { type: "boolean", description: "Emit JSON output." },
          },
          async run(input) {
            const audit = await runConfigure(bb, {
              apply: input.options.apply,
            });
            const text =
              audit.drift.length === 0
                ? `Plugin policy compliant (${audit.compliantCount} checks, bb ${audit.bbVersion}).\n`
                : `Plugin policy drift (${audit.drift.length} items):\n${audit.drift.map((d) => `- ${d.pluginId}: desired=${d.desired} actual=${d.actual}`).join("\n")}\n`;
            return emitJsonOrText(input.options.json, audit, text);
          },
        }),
      },
    }),
  );
}
