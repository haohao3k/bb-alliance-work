import fleetExampleJson from "../../config/fleet.example.json";
import {
  type FleetConfig,
  FleetConfigSchema,
  type FleetHost,
  type FleetStatus,
} from "./contracts.js";

const BUILTIN_ALIASES: Readonly<Record<string, string>> = {
  hub: "hub-linux",
  "macos-worker": "macos-mini",
  mini: "macos-mini",
  "linux-worker": "linux-worker",
  worker: "linux-worker",
  laptop: "macos-laptop",
};

export interface LiveHostView {
  id: string;
  name: string;
  status: "connected" | "disconnected";
  lastSeenAt: number | null;
}

export interface ProviderCliView {
  providerId: string;
  ready: boolean;
}

export function getDefaultFleetConfig(): FleetConfig {
  return FleetConfigSchema.parse(fleetExampleJson);
}

export function resolveMachineName(
  input: string,
  config: FleetConfig = getDefaultFleetConfig(),
): string {
  const trimmed = input.trim();
  const normalized = trimmed.toLowerCase();
  for (const machine of config.machines) {
    if (
      machine.alias.toLowerCase() === normalized ||
      machine.bbName.toLowerCase() === normalized ||
      machine.tailscaleHost?.toLowerCase() === normalized
    ) {
      return machine.bbName;
    }
  }
  return BUILTIN_ALIASES[normalized] ?? trimmed;
}

export function buildFleetStatus(
  hosts: readonly LiveHostView[],
  providerStatusesByHostId: ReadonlyMap<string, readonly ProviderCliView[]>,
  config: FleetConfig = getDefaultFleetConfig(),
  now: number = Date.now(),
): FleetStatus {
  const hostByName = new Map(hosts.map((h) => [h.name.toLowerCase(), h]));
  const matchedIds = new Set<string>();
  const machines: FleetHost[] = [];

  for (const spec of config.machines) {
    const host =
      hostByName.get(spec.bbName.toLowerCase()) ??
      hostByName.get(spec.alias.toLowerCase());
    if (host) matchedIds.add(host.id);
    const providerList = host
      ? (providerStatusesByHostId.get(host.id) ?? [])
      : [];
    const readyProviders = providerList
      .filter((p) => p.ready)
      .map((p) => p.providerId);
    const readySet = new Set(readyProviders);
    const missingProviders = spec.expectedProviders.filter(
      (p) => !readySet.has(p),
    );
    machines.push({
      alias: spec.alias,
      bbName: spec.bbName,
      tailscaleHost: spec.tailscaleHost ?? null,
      role: spec.role,
      os: spec.os,
      hostId: host?.id ?? null,
      status: host?.status ?? "unknown",
      lastSeenAt: host?.lastSeenAt ?? null,
      preferredRoles: spec.preferredRoles,
      expectedProviders: spec.expectedProviders,
      readyProviders,
      missingProviders,
    });
  }

  for (const host of hosts) {
    if (matchedIds.has(host.id)) continue;
    const providerList = providerStatusesByHostId.get(host.id) ?? [];
    const readyProviders = providerList
      .filter((p) => p.ready)
      .map((p) => p.providerId);
    machines.push({
      alias: host.name,
      bbName: host.name,
      tailscaleHost: null,
      role: "worker",
      os: "linux",
      hostId: host.id,
      status: host.status,
      lastSeenAt: host.lastSeenAt,
      preferredRoles: ["peer", "lens"],
      expectedProviders: [],
      readyProviders,
      missingProviders: [],
    });
  }

  return {
    defaultHub: config.defaultHub,
    machines,
    checkedAt: now,
  };
}

export function formatFleetTable(status: FleetStatus): string {
  const lines = [
    `Fleet hub: ${status.defaultHub} (${status.machines.length} machines)`,
  ];
  for (const m of status.machines) {
    const providers =
      m.readyProviders.length > 0 ? m.readyProviders.join(",") : "none";
    const missing =
      m.missingProviders.length > 0
        ? ` missing=${m.missingProviders.join(",")}`
        : "";
    lines.push(
      `- ${m.alias} (${m.bbName}) [${m.role}/${m.os}] status=${m.status} providers=${providers}${missing}`,
    );
  }
  return `${lines.join("\n")}\n`;
}
