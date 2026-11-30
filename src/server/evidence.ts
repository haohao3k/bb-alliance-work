import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  experimental_getHostPathComparisonKey,
  experimental_normalizeHostPath,
} from "@get-bb/plugin-sdk";
import {
  type AcceptResult,
  type DecisionScope,
  type EvidenceReport,
  EvidenceReportSchema,
} from "../shared/contracts.js";
import {
  assertSafeRegularFile,
  candidateCapture,
  fileDigest,
  isLinkedGitWorktree,
  isSameRepoWorktree,
} from "../shared/verify-runner.js";
import { authorizeDecision, WRITABLE_ROLES } from "./role-gate.js";
import type { AllianceStore } from "./store.js";

export {
  assertSafeRegularFile,
  type CapturedCandidate,
  candidateCapture,
  fileDigest,
  isLinkedGitWorktree,
  isSameRepoWorktree,
  isWithin,
  type RunVerificationOptions,
  resolveTargetPath,
  runVerification,
  sha256Hex,
} from "../shared/verify-runner.js";

export interface EvidenceHostBridge {
  isRemoteHost(hostId: string | null): boolean;
  isHubLocalFile?(filePath: string): boolean;
  readFile(
    filePath: string,
    hostId?: string | null,
  ): Promise<{ content: string; sha256: string }>;
  captureCandidate(
    cwd: string,
    inputs: readonly string[],
    expectedCwd: string | undefined,
    hostId: string,
  ): Promise<{
    cwd: string;
    head: string | null;
    digest: string;
    inputs: string[];
  }>;
  inspectWorktree(
    baseCwd: string,
    candidateCwd: string,
    hostId: string,
  ): Promise<{
    baseRealCwd: string;
    candidateRealCwd: string;
    isLinkedWorktree: boolean;
    isSameRepo: boolean;
  }>;
}

export interface ValidateEvidenceOptions {
  hostId?: string | null;
  reportHostId?: string | null;
  bridge?: EvidenceHostBridge;
}

function hostPathKey(targetPath: string): string {
  return (
    experimental_getHostPathComparisonKey(targetPath) ??
    experimental_normalizeHostPath(targetPath) ??
    targetPath
  );
}

function isAbsoluteAnyPath(targetPath: string): boolean {
  return (
    experimental_normalizeHostPath(targetPath) !== null ||
    path.isAbsolute(targetPath)
  );
}

async function readEvidenceReportFile(
  reportPath: string,
  targetHostId: string | null,
  reportHostId: string | null,
  bridge?: EvidenceHostBridge,
): Promise<EvidenceReport> {
  if (!isAbsoluteAnyPath(reportPath)) {
    throw new Error(`Verification report path must be absolute: ${reportPath}`);
  }
  if (reportHostId && bridge?.isRemoteHost(reportHostId)) {
    const remote = await bridge.readFile(reportPath, reportHostId);
    return EvidenceReportSchema.parse(JSON.parse(remote.content));
  }
  const remoteTarget = Boolean(
    targetHostId && bridge?.isRemoteHost(targetHostId),
  );
  if (remoteTarget && bridge && !bridge.isHubLocalFile?.(reportPath)) {
    try {
      await assertSafeRegularFile(reportPath);
      const raw = await readFile(reportPath, "utf8");
      return EvidenceReportSchema.parse(JSON.parse(raw));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        const remote = await bridge.readFile(
          reportPath,
          targetHostId as string,
        );
        return EvidenceReportSchema.parse(JSON.parse(remote.content));
      }
      throw err;
    }
  }
  await assertSafeRegularFile(reportPath);
  const raw = await readFile(reportPath, "utf8");
  return EvidenceReportSchema.parse(JSON.parse(raw));
}

export async function validateEvidence(
  reportPath: string,
  cwd: string,
  expectedDigest?: string,
  opts?: ValidateEvidenceOptions,
): Promise<EvidenceReport> {
  const expectedHostId = opts?.hostId ?? null;
  const bridge = opts?.bridge;
  const report = await readEvidenceReportFile(
    reportPath,
    expectedHostId,
    opts?.reportHostId ?? null,
    bridge,
  );

  if (report.verdict !== "PASS" || report.exitCode !== 0) {
    throw new Error(
      `Acceptance requires a PASS verification report (got ${report.verdict}, exitCode=${String(report.exitCode)}).`,
    );
  }

  const reportHostId = report.candidate.hostId ?? null;
  if (expectedHostId && bridge?.isRemoteHost(expectedHostId)) {
    if (reportHostId !== expectedHostId) {
      throw new Error(
        `Candidate host mismatch: remote member requires verification on host ${expectedHostId}, got ${reportHostId ?? "local"}.`,
      );
    }
  } else if (
    expectedHostId &&
    reportHostId &&
    expectedHostId !== reportHostId
  ) {
    throw new Error(
      `Candidate host mismatch: expected ${expectedHostId}, report verified on ${reportHostId}.`,
    );
  } else if (
    !expectedHostId &&
    reportHostId &&
    bridge?.isRemoteHost(reportHostId)
  ) {
    throw new Error(
      `Candidate host mismatch: local acceptance cannot use remote report from ${reportHostId}.`,
    );
  }

  const effectiveHostId = expectedHostId ?? reportHostId;
  const capturedCandidate =
    effectiveHostId && bridge?.isRemoteHost(effectiveHostId)
      ? await bridge.captureCandidate(
          cwd,
          report.candidate.inputs,
          report.candidate.cwd,
          effectiveHostId,
        )
      : (
          await candidateCapture(
            cwd,
            report.candidate.inputs,
            report.candidate.cwd,
          )
        ).candidate;

  if (capturedCandidate.digest !== report.candidate.digest) {
    throw new Error(
      `Candidate changed after verification (${report.candidate.digest.slice(0, 12)} -> ${capturedCandidate.digest.slice(0, 12)}); rerun bb alliance verify.`,
    );
  }
  if (expectedDigest && report.candidate.digest !== expectedDigest) {
    throw new Error(
      `Candidate digest mismatch: expected ${expectedDigest.slice(0, 12)}, report has ${report.candidate.digest.slice(0, 12)}.`,
    );
  }

  for (const art of report.artifacts) {
    const artHostId = art.hostId ?? null;
    if (artHostId && bridge?.isRemoteHost(artHostId)) {
      const remoteFile = await bridge.readFile(art.path, artHostId);
      if (remoteFile.sha256 !== art.digest) {
        throw new Error(`Evidence artifact modified after verify: ${art.path}`);
      }
    } else {
      await assertSafeRegularFile(art.path);
      const hashed = await fileDigest(art.path);
      if (hashed.digest !== art.digest) {
        throw new Error(`Evidence artifact modified after verify: ${art.path}`);
      }
    }
  }

  return report;
}

export async function acceptDecision(
  store: AllianceStore,
  opts: {
    memberId: string;
    actorThreadId: string | null;
    reportPath?: string | null;
    reportHostId?: string | null;
    product?: boolean;
    now?: number;
    bridge?: EvidenceHostBridge;
  },
): Promise<AcceptResult> {
  authorizeDecision(store, opts.memberId, opts.actorThreadId);
  const member = store.member(opts.memberId);
  if (!member) {
    throw new Error(`Unknown member: ${opts.memberId}`);
  }
  const room = store.room(member.roomId);
  let checkout = member.cwd ?? room?.cwd;

  let reportPath = opts.reportPath ?? null;
  if (!reportPath) {
    const latest = store.latestEvidenceForThread(member.id);
    reportPath = latest?.reportPath ?? null;
  }

  let verified: EvidenceReport | null = null;
  if (WRITABLE_ROLES.has(member.role) || reportPath) {
    if (!reportPath) {
      throw new Error(
        `Writable role ${member.role} (${member.id}) requires a PASS verify report (--report PATH).`,
      );
    }
    if (!checkout) {
      throw new Error(`Member ${member.id} has no registered checkout path.`);
    }
    const isRemote = Boolean(
      member.hostId && opts.bridge?.isRemoteHost(member.hostId),
    );
    if (member.isWorktree && room?.cwd) {
      if (isRemote && member.hostId && opts.bridge) {
        if (hostPathKey(checkout) === hostPathKey(room.cwd)) {
          const parsed = await readEvidenceReportFile(
            reportPath,
            member.hostId,
            opts.reportHostId ?? null,
            opts.bridge,
          );
          const inspected = await opts.bridge.inspectWorktree(
            checkout,
            parsed.candidate.cwd,
            member.hostId,
          );
          const candidateKey = hostPathKey(inspected.candidateRealCwd);
          const baseKey = hostPathKey(inspected.baseRealCwd);
          const otherMemberKeys = store
            .members(member.roomId)
            .filter(
              (m) =>
                m.id !== member.id &&
                m.cwd !== null &&
                (!m.hostId || m.hostId === member.hostId),
            )
            .map((m) => hostPathKey(m.cwd as string));
          const canAcceptFallback =
            candidateKey !== baseKey &&
            parsed.threadId === member.id &&
            !otherMemberKeys.includes(candidateKey) &&
            inspected.isLinkedWorktree &&
            inspected.isSameRepo;
          if (!canAcceptFallback) {
            throw new Error(
              `Candidate checkout mismatch: worktree member ${member.id} cannot accept report from ${parsed.candidate.cwd}.`,
            );
          }
          checkout = parsed.candidate.cwd;
        }
      } else {
        const resolvedCheckout = await realpath(checkout).catch(() =>
          path.resolve(checkout as string),
        );
        const resolvedRoomCwd = await realpath(room.cwd).catch(() =>
          path.resolve(room.cwd),
        );
        if (resolvedCheckout === resolvedRoomCwd) {
          await assertSafeRegularFile(reportPath);
          const parsed = EvidenceReportSchema.parse(
            JSON.parse(await readFile(reportPath, "utf8")),
          );
          const resolvedCandidate = await realpath(parsed.candidate.cwd).catch(
            () => path.resolve(parsed.candidate.cwd),
          );
          const otherMemberCwds = await Promise.all(
            store
              .members(member.roomId)
              .filter(
                (m) =>
                  m.id !== member.id &&
                  m.cwd !== null &&
                  (!member.hostId || !m.hostId || m.hostId === member.hostId),
              )
              .map((m) =>
                realpath(m.cwd as string).catch(() =>
                  path.resolve(m.cwd as string),
                ),
              ),
          );
          const canAcceptFallback =
            resolvedCandidate !== resolvedRoomCwd &&
            parsed.threadId === member.id &&
            !otherMemberCwds.includes(resolvedCandidate) &&
            (await isLinkedGitWorktree(parsed.candidate.cwd)) &&
            (await isSameRepoWorktree(checkout, parsed.candidate.cwd));
          if (!canAcceptFallback) {
            throw new Error(
              `Candidate checkout mismatch: worktree member ${member.id} cannot accept report from ${parsed.candidate.cwd}.`,
            );
          }
          checkout = parsed.candidate.cwd;
        }
      }
    }
    verified = await validateEvidence(reportPath, checkout, undefined, {
      hostId: member.hostId,
      reportHostId: opts.reportHostId ?? null,
      bridge: opts.bridge,
    });
    if (opts.product && verified.kind !== "runtime") {
      throw new Error(
        `Product acceptance (--product) requires runtime verification evidence (got ${verified.kind}).`,
      );
    }
  }

  const scope: DecisionScope = opts.product ? "product" : "technical";
  const now = opts.now ?? Date.now();
  store.updateMember(member.id, {
    decision: "accepted",
    decisionScope: scope,
    decisionBy: opts.actorThreadId ?? "Human",
    decisionAt: now,
    decisionEvidence: reportPath,
    candidateDigest: verified?.candidate.digest ?? null,
    handbackPhase: "archived",
    needsHumanSince: null,
    needsHumanReason: null,
    updatedAt: now,
  });

  store.resolveAlertsForMember(
    member.id,
    ["quiescent_deadlock", "needs_human", "stall"],
    now,
  );

  return {
    memberId: member.id,
    decision: "accepted",
    scope,
    reportPath,
    candidateDigest: verified?.candidate.digest ?? null,
    decidedBy: opts.actorThreadId,
    decidedAt: now,
  };
}
