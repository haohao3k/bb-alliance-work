import { lstatSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  experimental_joinHostPath,
  experimental_normalizeHostPath,
  experimental_resolveHostPath,
  PluginCliError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import type { FleetConfig, Member } from "../shared/contracts.js";
import { resolveMachineName } from "../shared/fleet.js";
import { allianceHostContract } from "../shared/host-contract.js";
import {
  assertSafeRegularFile,
  fileDigest,
  isWithin,
  sha256Hex,
} from "../shared/verify-runner.js";
import type { EvidenceHostBridge } from "./evidence.js";
import type { AllianceStore } from "./store.js";

type PersistentHost = Awaited<
  ReturnType<BbPluginApi["sdk"]["hosts"]["list"]>
>[number];
type ProjectSource = Awaited<
  ReturnType<BbPluginApi["sdk"]["projects"]["get"]>
>["sources"][number];

export function createAllianceHostClient(bb: BbPluginApi) {
  return bb.hosts.experimental_client({ contract: allianceHostContract });
}

export type AllianceHostClient = ReturnType<typeof createAllianceHostClient>;

export interface PrimaryHostState {
  known: boolean;
  primaryHostId: string | null;
}

const MAX_LESSONS_BYTES = 65_536;
const MAX_TELL_FILE_BYTES = 262_144;
const LESSONS_TTL_MS = 60_000;
const LESSONS_MAX_ENTRIES = 256;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export function isRemoteFromState(
  hostId: string | null,
  state: PrimaryHostState,
): boolean {
  if (!hostId || !state.known) return false;
  return hostId !== state.primaryHostId;
}

export function normalizeHostOrLocalPath(
  rawPath: string,
  isRemote: boolean,
): string {
  const normalized = experimental_normalizeHostPath(rawPath);
  if (normalized !== null) return normalized;
  return isRemote ? rawPath : path.resolve(rawPath);
}

export function defaultArtifactsDir(cwd: string, roomId: string): string {
  return (
    experimental_joinHostPath({
      rootPath: cwd,
      relativePath: `.alliance/artifacts/${roomId}`,
    }) ?? path.join(cwd, ".alliance", "artifacts", roomId)
  );
}

export function readLessonsSync(envPath: string | null): string | null {
  if (!envPath) return null;
  const lessonsPath = path.join(envPath, ".alliance", "lessons.md");
  try {
    const lst = lstatSync(lessonsPath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_LESSONS_BYTES) {
      return null;
    }
    const st = statSync(lessonsPath);
    if (!st.isFile()) return null;
    return readFileSync(lessonsPath, "utf8");
  } catch {
    return null;
  }
}

export function decodeHostFileResult(res: {
  content: string;
  contentEncoding: "base64" | "utf8";
  sha256?: string;
}): { content: string; sha256: string } {
  const bytes = Buffer.from(
    res.content,
    res.contentEncoding === "base64" ? "base64" : "utf8",
  );
  const content =
    res.contentEncoding === "base64" ? bytes.toString("utf8") : res.content;
  const sha256 =
    typeof res.sha256 === "string" && SHA256_HEX_RE.test(res.sha256)
      ? res.sha256
      : sha256Hex(bytes);
  return { content, sha256 };
}

export class PrimaryHostTracker {
  private state: PrimaryHostState = { known: false, primaryHostId: null };

  constructor(private readonly bb: BbPluginApi) {}

  current(): PrimaryHostState {
    return this.state;
  }

  isRemoteHost(hostId: string | null): boolean {
    return isRemoteFromState(hostId, this.state);
  }

  async refresh(): Promise<PrimaryHostState> {
    try {
      const cfg = await this.bb.sdk.system.config();
      this.state = {
        known: true,
        primaryHostId: cfg.primaryHostId ?? null,
      };
    } catch {
      return this.state;
    }
    return this.state;
  }
}

export class RemoteLessonsCache {
  private readonly entries = new Map<
    string,
    { text: string | null; fetchedAt: number }
  >();
  private readonly inFlight = new Set<string>();

  private cacheKey(hostId: string, envPath: string): string {
    return `${hostId}\0${envPath}`;
  }

  private setEntry(key: string, text: string | null, now: number): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= LESSONS_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, { text, fetchedAt: now });
  }

  async prefetch(
    bb: BbPluginApi,
    hostId: string | null,
    envPath: string | null,
    isRemote: boolean,
  ): Promise<string | null> {
    if (!isRemote || !hostId || !envPath) {
      return null;
    }
    const lessonsPath = experimental_joinHostPath({
      rootPath: envPath,
      relativePath: ".alliance/lessons.md",
    });
    if (!lessonsPath) return null;

    const key = this.cacheKey(hostId, envPath);
    if (this.inFlight.has(key)) {
      return this.entries.get(key)?.text ?? null;
    }
    this.inFlight.add(key);
    try {
      const res = await bb.sdk.files.read({ hostId, path: lessonsPath });
      if (res.sizeBytes > MAX_LESSONS_BYTES) {
        this.setEntry(key, null, Date.now());
        return null;
      }
      const decoded = decodeHostFileResult(res);
      this.setEntry(key, decoded.content, Date.now());
      return decoded.content;
    } catch {
      this.setEntry(key, null, Date.now());
      return null;
    } finally {
      this.inFlight.delete(key);
    }
  }

  getSync(
    bb: BbPluginApi,
    hostId: string | null,
    envPath: string | null,
    isRemote: boolean,
  ): string | null {
    if (!envPath) return null;
    if (!isRemote || !hostId) {
      return readLessonsSync(envPath);
    }
    const key = this.cacheKey(hostId, envPath);
    const cached = this.entries.get(key);
    const now = Date.now();
    if (!cached || now - cached.fetchedAt > LESSONS_TTL_MS) {
      void this.prefetch(bb, hostId, envPath, true);
    }
    return cached?.text ?? null;
  }
}

function failMultiDevice(message: string): never {
  throw new PluginCliError(message, { code: "alliance_error", exitCode: 1 });
}

function isHostUsable(host: PersistentHost): boolean {
  return (
    host.type !== "ephemeral" &&
    host.lifecycle.phase !== "removing" &&
    host.lifecycle.phase !== "destroyed"
  );
}

export async function resolveMachineHost(
  bb: BbPluginApi,
  input: string,
  fleetConfig: FleetConfig,
): Promise<PersistentHost> {
  const trimmed = input.trim();
  const hosts = (await bb.sdk.hosts.list({ type: "persistent" })).filter(
    (h) => h.type !== "ephemeral",
  );

  const exactById = hosts.find((h) => h.id === trimmed);
  if (exactById) {
    if (!isHostUsable(exactById)) {
      failMultiDevice(
        `Machine ${exactById.name} (${exactById.id}) is unavailable (phase: ${exactById.lifecycle.phase}).`,
      );
    }
    return exactById;
  }

  const targetName = resolveMachineName(trimmed, fleetConfig);
  const exactByResolvedId = hosts.find((h) => h.id === targetName);
  if (exactByResolvedId) {
    if (!isHostUsable(exactByResolvedId)) {
      failMultiDevice(
        `Machine ${exactByResolvedId.name} (${exactByResolvedId.id}) is unavailable (phase: ${exactByResolvedId.lifecycle.phase}).`,
      );
    }
    return exactByResolvedId;
  }

  const normalizedTarget = targetName.toLowerCase();
  const normalizedInput = trimmed.toLowerCase();
  const matches = hosts.filter(
    (h) =>
      h.name.toLowerCase() === normalizedTarget ||
      h.name.toLowerCase() === normalizedInput,
  );

  if (matches.length === 0) {
    failMultiDevice(
      `Unknown machine: ${trimmed}${targetName !== trimmed ? ` (resolved to ${targetName})` : ""}`,
    );
  }
  if (matches.length > 1) {
    const ids = matches.map((h) => `${h.name} (${h.id})`).join(", ");
    failMultiDevice(
      `Ambiguous machine name "${trimmed}" matches multiple hosts: ${ids}. Pass the exact host ID instead.`,
    );
  }

  const matched = matches[0] as PersistentHost;
  if (!isHostUsable(matched)) {
    failMultiDevice(
      `Machine ${matched.name} (${matched.id}) is unavailable (phase: ${matched.lifecycle.phase}).`,
    );
  }
  return matched;
}

export async function getProjectSources(
  bb: BbPluginApi,
  projectId: string,
): Promise<ProjectSource[]> {
  try {
    const project = await bb.sdk.projects.get({ projectId });
    return Array.isArray(project.sources) ? project.sources : [];
  } catch {
    return [];
  }
}

export function findProjectSourceForHost(
  sources: readonly ProjectSource[],
  hostId: string,
): ProjectSource | null {
  return (
    sources.find((s) => s.hostId === hostId && s.isDefault) ??
    sources.find((s) => s.hostId === hostId) ??
    null
  );
}

export async function resolveThreadHostId(
  bb: BbPluginApi,
  store: AllianceStore,
  threadId: string | null | undefined,
): Promise<string | null> {
  if (!threadId) return null;
  const member = store.member(threadId);
  if (member?.hostId) return member.hostId;
  try {
    const thread = await bb.sdk.threads.get({ threadId });
    if (!thread.environmentId) return null;
    const env = await bb.sdk.environments.get({
      environmentId: thread.environmentId,
    });
    return env.hostId || null;
  } catch {
    return null;
  }
}

export async function resolveInvokingHostId(
  bb: BbPluginApi,
  store: AllianceStore,
  opts: {
    machine?: string;
    threadId?: string | null;
    fleetConfig: FleetConfig;
    primaryHostState: PrimaryHostState;
  },
): Promise<string | null> {
  if (opts.machine) {
    const host = await resolveMachineHost(bb, opts.machine, opts.fleetConfig);
    return host.id;
  }
  const fromThread = await resolveThreadHostId(bb, store, opts.threadId);
  if (fromThread) return fromThread;
  return opts.primaryHostState.primaryHostId;
}

export async function resolveWorktreeHostId(
  bb: BbPluginApi,
  opts: {
    projectId: string;
    parentId: string | null;
    parentMember: Member | null;
    primaryHostState: PrimaryHostState;
    sources?: readonly ProjectSource[];
  },
): Promise<string | null> {
  if (opts.parentMember?.hostId) {
    return opts.parentMember.hostId;
  }

  if (opts.parentId) {
    try {
      const parentThread = await bb.sdk.threads.get({
        threadId: opts.parentId,
      });
      if (parentThread.environmentId) {
        const parentEnv = await bb.sdk.environments.get({
          environmentId: parentThread.environmentId,
        });
        if (parentEnv.hostId) {
          return parentEnv.hostId;
        }
      }
    } catch {
      return resolveFromSourcesOrFallback(
        bb,
        opts.projectId,
        opts.primaryHostState,
        opts.sources,
      );
    }
  }

  return resolveFromSourcesOrFallback(
    bb,
    opts.projectId,
    opts.primaryHostState,
    opts.sources,
  );
}

async function resolveFromSourcesOrFallback(
  bb: BbPluginApi,
  projectId: string,
  primaryHostState: PrimaryHostState,
  providedSources?: readonly ProjectSource[],
): Promise<string | null> {
  let hosts: PersistentHost[] = [];
  try {
    hosts = (await bb.sdk.hosts.list({ type: "persistent" })).filter(
      isHostUsable,
    );
  } catch {
    hosts = [];
  }
  const hostById = new Map(hosts.map((h) => [h.id, h]));

  const sources = providedSources ?? (await getProjectSources(bb, projectId));
  if (sources.length > 0) {
    if (
      primaryHostState.primaryHostId &&
      sources.some((s) => s.hostId === primaryHostState.primaryHostId)
    ) {
      const primary = hostById.get(primaryHostState.primaryHostId);
      if (hosts.length === 0 || primary) {
        return primaryHostState.primaryHostId;
      }
    }
    const defaultConnected = sources.find((s) => {
      const h = hostById.get(s.hostId);
      return s.isDefault && h?.status === "connected";
    });
    if (defaultConnected) return defaultConnected.hostId;

    const anyConnected = sources.find(
      (s) => hostById.get(s.hostId)?.status === "connected",
    );
    if (anyConnected) return anyConnected.hostId;

    const defaultUsable = sources.find(
      (s) => s.isDefault && (hosts.length === 0 || hostById.has(s.hostId)),
    );
    if (defaultUsable) return defaultUsable.hostId;

    const anyUsable = sources.find(
      (s) => hosts.length === 0 || hostById.has(s.hostId),
    );
    if (anyUsable) return anyUsable.hostId;
  }

  if (primaryHostState.primaryHostId) {
    return primaryHostState.primaryHostId;
  }

  const activeHost = hosts.find((h) => h.status === "connected");
  return activeHost?.id ?? null;
}

export function createEvidenceHostBridge(
  bb: BbPluginApi,
  hostClient: AllianceHostClient,
  hubEvidenceRoot: string,
  primaryHostState: PrimaryHostState,
): EvidenceHostBridge {
  return {
    isRemoteHost(hostId) {
      return isRemoteFromState(hostId, primaryHostState);
    },
    isHubLocalFile(filePath) {
      return (
        path.isAbsolute(filePath) &&
        isWithin(hubEvidenceRoot, path.resolve(filePath))
      );
    },
    async readFile(filePath, hostId) {
      const res = await bb.sdk.files.read({
        ...(hostId ? { hostId } : {}),
        path: filePath,
      });
      return decodeHostFileResult(res);
    },
    async captureCandidate(cwd, inputs, expectedCwd, hostId) {
      return hostClient.call(
        "captureCandidate",
        {
          cwd,
          inputs: [...inputs],
          ...(expectedCwd !== undefined ? { expectedCwd } : {}),
        },
        { hostId },
      );
    },
    async inspectWorktree(baseCwd, candidateCwd, hostId) {
      return hostClient.call(
        "inspectWorktree",
        { baseCwd, candidateCwd },
        { hostId },
      );
    },
  };
}

export async function resolveEvidenceFileDigest(
  bb: BbPluginApi,
  store: AllianceStore,
  opts: {
    rawPath: string;
    machine?: string;
    threadId?: string | null;
    cwd?: string | null;
    hubEvidenceRoot: string;
    primaryHostState: PrimaryHostState;
    fleetConfig: FleetConfig;
  },
): Promise<{ path: string; digest: string; hostId: string | null }> {
  if (
    !opts.machine &&
    path.isAbsolute(opts.rawPath) &&
    isWithin(opts.hubEvidenceRoot, path.resolve(opts.rawPath))
  ) {
    const safePath = await assertSafeRegularFile(opts.rawPath);
    const hashed = await fileDigest(safePath);
    return {
      path: safePath,
      digest: hashed.digest,
      hostId: opts.primaryHostState.primaryHostId,
    };
  }

  const targetHostId = await resolveInvokingHostId(bb, store, {
    machine: opts.machine,
    threadId: opts.threadId,
    fleetConfig: opts.fleetConfig,
    primaryHostState: opts.primaryHostState,
  });

  if (targetHostId && isRemoteFromState(targetHostId, opts.primaryHostState)) {
    const resolved = opts.cwd
      ? experimental_resolveHostPath({
          rootPath: opts.cwd,
          path: opts.rawPath,
        })
      : experimental_normalizeHostPath(opts.rawPath);
    if (!resolved) {
      failMultiDevice(
        `Evidence path must be absolute or resolvable from cwd: ${opts.rawPath}`,
      );
    }
    const res = await bb.sdk.files.read({
      hostId: targetHostId,
      path: resolved,
    });
    const decoded = decodeHostFileResult(res);
    return {
      path: resolved,
      digest: decoded.sha256,
      hostId: targetHostId,
    };
  }

  const localAbs = path.isAbsolute(opts.rawPath)
    ? opts.rawPath
    : path.resolve(opts.cwd ?? process.cwd(), opts.rawPath);
  const safePath = await assertSafeRegularFile(localAbs);
  const hashed = await fileDigest(safePath);
  return {
    path: safePath,
    digest: hashed.digest,
    hostId: targetHostId,
  };
}

export async function readTextHostOrLocalFile(
  bb: BbPluginApi,
  store: AllianceStore,
  opts: {
    rawPath: string;
    machine?: string;
    threadId?: string | null;
    cwd?: string | null;
    primaryHostState: PrimaryHostState;
    fleetConfig: FleetConfig;
  },
): Promise<{ path: string; text: string; hostId: string | null }> {
  const targetHostId = await resolveInvokingHostId(bb, store, {
    machine: opts.machine,
    threadId: opts.threadId,
    fleetConfig: opts.fleetConfig,
    primaryHostState: opts.primaryHostState,
  });

  if (targetHostId && isRemoteFromState(targetHostId, opts.primaryHostState)) {
    const resolved = opts.cwd
      ? experimental_resolveHostPath({
          rootPath: opts.cwd,
          path: opts.rawPath,
        })
      : experimental_normalizeHostPath(opts.rawPath);
    if (!resolved) {
      failMultiDevice(
        `Message file path must be absolute or resolvable from cwd: ${opts.rawPath}`,
      );
    }
    const res = await bb.sdk.files.read({
      hostId: targetHostId,
      path: resolved,
    });
    if (res.sizeBytes > MAX_TELL_FILE_BYTES) {
      failMultiDevice(
        `Message file exceeds ${MAX_TELL_FILE_BYTES} bytes: ${resolved}`,
      );
    }
    const decoded = decodeHostFileResult(res);
    const text = decoded.content.replace(/^\uFEFF/, "");
    if (text.trim() === "") {
      failMultiDevice(`Message file is empty: ${resolved}`);
    }
    return { path: resolved, text, hostId: targetHostId };
  }

  const localAbs = path.isAbsolute(opts.rawPath)
    ? opts.rawPath
    : path.resolve(opts.cwd ?? process.cwd(), opts.rawPath);
  const safePath = await assertSafeRegularFile(localAbs);
  const rawBytes = await readFile(safePath);
  if (rawBytes.length > MAX_TELL_FILE_BYTES) {
    failMultiDevice(
      `Message file exceeds ${MAX_TELL_FILE_BYTES} bytes: ${safePath}`,
    );
  }
  const text = rawBytes.toString("utf8").replace(/^\uFEFF/, "");
  if (text.trim() === "") {
    failMultiDevice(`Message file is empty: ${safePath}`);
  }
  return { path: safePath, text, hostId: targetHostId };
}
