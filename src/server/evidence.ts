import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import { promisify } from "node:util";
import {
  type AcceptResult,
  type Contribution,
  type ContributionOutput,
  type DecisionScope,
  type EvidenceReport,
  EvidenceReportSchema,
  type VerifyKind,
} from "../shared/contracts.js";
import { authorizeDecision, WRITABLE_ROLES } from "./role-gate.js";
import type { AllianceStore } from "./store.js";

const execFileAsync = promisify(execFile);

function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return (
    rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

async function resolveTargetPath(targetPath: string): Promise<string> {
  const abs = path.resolve(targetPath);
  const trailing: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = await realpath(cursor);
      return trailing.length === 0
        ? real
        : path.join(real, ...trailing.reverse());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function gitPath(
  cwd: string,
  flag: "--git-dir" | "--git-common-dir",
): Promise<string | null> {
  try {
    const raw = (await runGit(cwd, ["rev-parse", flag])).trim();
    if (!raw) return null;
    return await realpath(path.resolve(cwd, raw));
  } catch {
    return null;
  }
}

export async function isLinkedGitWorktree(cwd: string): Promise<boolean> {
  const [dir, common] = await Promise.all([
    gitPath(cwd, "--git-dir"),
    gitPath(cwd, "--git-common-dir"),
  ]);
  return dir !== null && common !== null && dir !== common;
}

export async function isSameRepoWorktree(
  baseCwd: string,
  candidateCwd: string,
): Promise<boolean> {
  const [baseCommon, candidateCommon] = await Promise.all([
    gitPath(baseCwd, "--git-common-dir"),
    gitPath(candidateCwd, "--git-common-dir"),
  ]);
  return baseCommon !== null && baseCommon === candidateCommon;
}

export async function assertSafeRegularFile(
  filePath: string,
  baseRoot?: string,
): Promise<string> {
  const abs = path.resolve(filePath);
  const stat = await lstat(abs);
  if (stat.isSymbolicLink()) {
    throw new Error(`Evidence path cannot be a symlink: ${abs}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Evidence path is not a regular file: ${abs}`);
  }
  if (baseRoot) {
    const resolvedBase = await realpath(baseRoot);
    const rel = path.relative(resolvedBase, abs);
    if (rel === ".." || rel.startsWith(`..${path.sep}`)) {
      throw new Error(`Evidence path ${abs} escapes root ${resolvedBase}`);
    }
    const parts = rel.split(path.sep).filter(Boolean);
    let cursor = resolvedBase;
    for (const part of parts) {
      cursor = path.join(cursor, part);
      const partStat = await lstat(cursor);
      if (partStat.isSymbolicLink()) {
        throw new Error(
          `Symlink segment not permitted in evidence path: ${cursor}`,
        );
      }
    }
  }
  return abs;
}

export async function fileDigest(
  filePath: string,
  objectFormat?: string,
): Promise<{ digest: string; oid: string | null }> {
  const statBefore = await lstat(filePath);
  if (statBefore.isSymbolicLink() || !statBefore.isFile()) {
    throw new Error(`Evidence input is not a regular file: ${filePath}`);
  }
  const handle = await open(filePath, "r");
  try {
    const before = await handle.stat();
    if (!before.isFile()) {
      throw new Error(`Evidence input is not a regular file: ${filePath}`);
    }
    const digest = createHash("sha256");
    const blob = objectFormat
      ? createHash(objectFormat).update(`blob ${before.size}\0`)
      : null;
    let size = 0;
    for await (const chunk of handle.createReadStream({
      autoClose: false,
      highWaterMark: 64 * 1024,
    })) {
      const buf = chunk as Buffer;
      size += buf.length;
      digest.update(buf);
      blob?.update(buf);
    }
    const after = await handle.stat();
    if (
      size !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs
    ) {
      throw new Error(`Evidence input changed while hashing: ${filePath}`);
    }
    return { digest: digest.digest("hex"), oid: blob?.digest("hex") ?? null };
  } finally {
    await handle.close();
  }
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "core.fsmonitor=false", "--no-replace-objects", ...args],
    { cwd, maxBuffer: 32 * 1024 * 1024 },
  );
  return stdout;
}

async function listTreeEntries(
  cwd: string,
  ref: string,
): Promise<Map<string, { mode: string; oid: string }>> {
  const raw = await runGit(cwd, ["ls-tree", "-rz", "--full-tree", ref]);
  const map = new Map<string, { mode: string; oid: string }>();
  for (const entry of raw.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    if (tab <= 0) continue;
    const [mode, , oid] = entry.slice(0, tab).split(" ");
    const filePath = entry.slice(tab + 1);
    if (mode && oid) {
      map.set(filePath, { mode, oid });
    }
  }
  return map;
}

export interface CapturedCandidate {
  candidate: {
    cwd: string;
    head: string | null;
    digest: string;
    inputs: string[];
  };
  fingerprints: Record<string, string | null>;
  files: Map<string, { fingerprint: ContributionOutput; oid: string | null }>;
  gitFiles: Set<string> | null;
}

export async function candidateCapture(
  cwdInput: string,
  inputs: readonly string[] = [],
  expectedCwd?: string,
): Promise<CapturedCandidate> {
  let cwd = await realpath(cwdInput);
  let root: string | null = null;
  try {
    root = (await runGit(cwd, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    root = null;
  }
  cwd = root ? await realpath(root) : cwd;
  if (expectedCwd !== undefined) {
    const expectedReal = await realpath(expectedCwd).catch(() =>
      path.resolve(expectedCwd),
    );
    if (cwd !== expectedReal) {
      throw new Error(
        `Candidate checkout mismatch: expected ${expectedReal}, got ${cwd}.`,
      );
    }
  }

  const head = root
    ? await runGit(cwd, ["rev-parse", "--verify", "HEAD"])
        .then((s) => s.trim())
        .catch(() => null)
    : null;

  const listed = root
    ? (
        await runGit(cwd, [
          "ls-files",
          "-z",
          "--cached",
          "--others",
          "--exclude-standard",
        ])
      )
        .split("\0")
        .filter(Boolean)
    : [];

  const extraCheckout: string[] = [];
  for (const inp of inputs) {
    const abs = path.resolve(cwd, inp);
    if (!isWithin(cwd, abs)) {
      throw new Error(`Verification input escapes checkout ${cwd}: ${inp}`);
    }
    extraCheckout.push(path.relative(cwd, abs));
  }

  if (!root && extraCheckout.length === 0) {
    throw new Error(
      "Non-Git verification requires at least one explicit --input file.",
    );
  }

  const objectFormat = root
    ? (await runGit(cwd, ["rev-parse", "--show-object-format"])).trim()
    : "sha1";

  const files = new Map<
    string,
    { fingerprint: ContributionOutput; oid: string | null }
  >();
  const digest = createHash("sha256").update(JSON.stringify({ cwd, head }));
  const allNames = [...new Set([...listed, ...extraCheckout])].sort();

  for (const name of allNames) {
    const filePath = path.join(cwd, name);
    const stat = await lstat(filePath).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" && !extraCheckout.includes(name)) return null;
      throw err;
    });

    let content: string;
    let fingerprintDigest: string | null = null;
    let oid: string | null = null;
    let kind: ContributionOutput["kind"] = "absent";
    let executable = false;

    if (!stat) {
      content = "deleted";
    } else if (stat.isSymbolicLink()) {
      const linkBytes = Buffer.from(await readlink(filePath));
      content = `link:${linkBytes.toString()}`;
      fingerprintDigest = sha256Hex(linkBytes);
      oid = createHash(objectFormat)
        .update(`blob ${linkBytes.length}\0`)
        .update(linkBytes)
        .digest("hex");
      kind = "symlink";
    } else if (stat.isFile()) {
      const hashed = await fileDigest(filePath, objectFormat);
      fingerprintDigest = hashed.digest;
      oid = hashed.oid;
      executable = Boolean(stat.mode & 0o111);
      content = `file:${stat.mode & 0o111}:${fingerprintDigest}`;
      kind = "file";
    } else {
      throw new Error(
        `Candidate contains directory/submodule entry ${name}; verify separately.`,
      );
    }

    digest.update(JSON.stringify([name, content]));
    files.set(name, {
      fingerprint: {
        path: name,
        kind,
        digest: fingerprintDigest,
        executable,
      },
      oid,
    });
  }

  const fingerprints: Record<string, string | null> = {};
  for (const name of allNames.slice(0, 200)) {
    fingerprints[name] = files.get(name)?.fingerprint.digest ?? null;
  }

  return {
    candidate: {
      cwd,
      head,
      digest: digest.digest("hex"),
      inputs: [...new Set(extraCheckout)].sort(),
    },
    fingerprints,
    files,
    gitFiles: root ? new Set(listed) : null,
  };
}

async function computeContribution(
  captured: CapturedCandidate,
  base?: string,
): Promise<Contribution | undefined> {
  if (!captured.gitFiles) {
    if (base) {
      throw new Error("--base requires a Git checkout.");
    }
    return {
      source: "inputs",
      base: null,
      head: null,
      committed: false,
      outputs: [...captured.files.values()].map((e) => e.fingerprint),
    };
  }
  if (!base) return undefined;
  if (!captured.candidate.head) {
    throw new Error("--base requires a committed Git HEAD.");
  }

  const resolvedBase = (
    await runGit(captured.candidate.cwd, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${base}^{commit}`,
    ])
  ).trim();

  try {
    await runGit(captured.candidate.cwd, [
      "merge-base",
      "--is-ancestor",
      resolvedBase,
      captured.candidate.head,
    ]);
  } catch {
    throw new Error(
      `Verification --base ${base} is not an ancestor of HEAD ${captured.candidate.head}.`,
    );
  }

  const [baseTree, headTree] = await Promise.all([
    listTreeEntries(captured.candidate.cwd, resolvedBase),
    listTreeEntries(captured.candidate.cwd, captured.candidate.head),
  ]);

  const currentMap = new Map<string, { mode: string; oid: string }>();
  for (const filePath of captured.gitFiles) {
    const entry = captured.files.get(filePath);
    if (!entry?.oid) continue;
    const mode =
      entry.fingerprint.kind === "symlink"
        ? "120000"
        : entry.fingerprint.executable
          ? "100755"
          : "100644";
    currentMap.set(filePath, { mode, oid: entry.oid });
  }

  const diffPaths = (
    a: Map<string, { mode: string; oid: string }>,
    b: Map<string, { mode: string; oid: string }>,
  ) =>
    [...new Set([...a.keys(), ...b.keys()])]
      .filter((p) => {
        const left = a.get(p);
        const right = b.get(p);
        return left?.oid !== right?.oid || left?.mode !== right?.mode;
      })
      .sort();

  const changedFromBase = diffPaths(baseTree, currentMap);
  const dirtyFromHead = diffPaths(headTree, currentMap);

  return {
    source: "git",
    base: resolvedBase,
    head: captured.candidate.head,
    committed: dirtyFromHead.length === 0,
    outputs: changedFromBase.map(
      (p) =>
        captured.files.get(p)?.fingerprint ?? {
          path: p,
          kind: "absent",
          digest: null,
          executable: false,
        },
    ),
  };
}

export interface RunVerificationOptions {
  cwd: string;
  outputDir: string;
  command: string[];
  scenario: string;
  kind?: VerifyKind;
  target?: string;
  inputs?: string[];
  artifacts?: string[];
  unverified?: string[];
  threadId?: string | null;
  base?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function runVerification(
  options: RunVerificationOptions,
): Promise<{ path: string; report: EvidenceReport }> {
  if (options.command.length === 0 || !options.scenario.trim()) {
    throw new Error(
      "Verification requires both --scenario and a command after --.",
    );
  }

  const kind = options.kind ?? "test";
  const commandCwd = await realpath(options.cwd);
  const captured = await candidateCapture(commandCwd, options.inputs ?? []);
  const before = captured.candidate;
  const contribution = await computeContribution(captured, options.base);
  const preResolvedOut = await resolveTargetPath(options.outputDir);

  if (isWithin(before.cwd, preResolvedOut)) {
    throw new Error(
      "Evidence output directory must be outside the candidate checkout.",
    );
  }

  await mkdir(preResolvedOut, { recursive: true, mode: 0o700 });
  const resolvedOut = await realpath(preResolvedOut);
  if (isWithin(before.cwd, resolvedOut)) {
    throw new Error(
      "Evidence output directory must be outside the candidate checkout.",
    );
  }
  const logPath = path.join(resolvedOut, "command.log");
  const sink = (await open(logPath, "wx", 0o600)).createWriteStream();

  let execError: string | null = null;
  let exitCode: number | null = null;
  const timeoutMs = options.timeoutMs ?? 600_000;

  try {
    exitCode = await new Promise<number | null>((resolvePromise) => {
      const [cmd, ...args] = options.command;
      const child = spawn(cmd as string, args, {
        cwd: commandCwd,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });

      const stopChild = (sig: NodeJS.Signals) => {
        if (!child.pid) return;
        try {
          if (process.platform === "win32") {
            child.kill(sig);
          } else {
            process.kill(-child.pid, sig);
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
        }
      };

      const onAbort = () => {
        execError = "Verification aborted";
        stopChild("SIGKILL");
      };

      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) onAbort();

      let forceTimer: NodeJS.Timeout | undefined;
      const timeoutTimer = setTimeout(() => {
        execError = "Verification command timed out";
        stopChild("SIGTERM");
        forceTimer = setTimeout(() => stopChild("SIGKILL"), 1000);
        forceTimer.unref();
      }, timeoutMs);
      timeoutTimer.unref();

      child.stdout?.pipe(sink, { end: false });
      child.stderr?.pipe(sink, { end: false });

      child.on("error", (err) => {
        clearTimeout(timeoutTimer);
        execError = err.message;
      });

      child.on("close", (code, exitSignal) => {
        options.signal?.removeEventListener("abort", onAbort);
        clearTimeout(timeoutTimer);
        if (forceTimer) clearTimeout(forceTimer);
        if (exitSignal) execError = `Command terminated by ${exitSignal}`;
        resolvePromise(code);
      });
    });
  } finally {
    sink.end();
    await finished(sink);
  }

  const after = (await candidateCapture(before.cwd, options.inputs ?? []))
    .candidate;
  const verdict: EvidenceReport["verdict"] =
    before.digest !== after.digest
      ? "STALE"
      : execError
        ? "BLOCKED"
        : exitCode === 0
          ? "PASS"
          : "FAIL";

  const artifactEntries = [
    { path: logPath, root: resolvedOut },
    ...(options.artifacts ?? []).map((p) => ({
      path: path.resolve(before.cwd, p),
      root: before.cwd,
    })),
  ];
  const artifactReceipts = await Promise.all(
    artifactEntries.map(async ({ path: artPath, root }) => {
      await assertSafeRegularFile(artPath, root);
      const hashed = await fileDigest(artPath);
      return { path: artPath, digest: hashed.digest };
    }),
  );

  const report = EvidenceReportSchema.parse({
    version: 1,
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    candidate: before,
    threadId: options.threadId ?? null,
    kind,
    target: options.target || before.cwd,
    scenario: options.scenario,
    command: options.command,
    commandCwd,
    exitCode,
    verdict,
    error: execError,
    artifacts: artifactReceipts,
    unverified: options.unverified ?? [],
    contribution,
  });

  const reportPath = path.join(resolvedOut, "report.json");
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  await writeFile(
    path.join(resolvedOut, "fingerprints.json"),
    `${JSON.stringify(captured.fingerprints, null, 2)}\n`,
    { flag: "wx", mode: 0o600 },
  );

  return { path: reportPath, report };
}

export async function validateEvidence(
  reportPath: string,
  cwd: string,
  expectedDigest?: string,
): Promise<EvidenceReport> {
  if (!path.isAbsolute(reportPath)) {
    throw new Error(`Verification report path must be absolute: ${reportPath}`);
  }
  await assertSafeRegularFile(reportPath);
  const raw = await readFile(reportPath, "utf8");
  const report = EvidenceReportSchema.parse(JSON.parse(raw));

  if (report.verdict !== "PASS" || report.exitCode !== 0) {
    throw new Error(
      `Acceptance requires a PASS verification report (got ${report.verdict}, exitCode=${String(report.exitCode)}).`,
    );
  }

  const captured = await candidateCapture(
    cwd,
    report.candidate.inputs,
    report.candidate.cwd,
  );
  if (captured.candidate.digest !== report.candidate.digest) {
    throw new Error(
      `Candidate changed after verification (${report.candidate.digest.slice(0, 12)} -> ${captured.candidate.digest.slice(0, 12)}); rerun bb alliance verify.`,
    );
  }
  if (expectedDigest && report.candidate.digest !== expectedDigest) {
    throw new Error(
      `Candidate digest mismatch: expected ${expectedDigest.slice(0, 12)}, report has ${report.candidate.digest.slice(0, 12)}.`,
    );
  }

  for (const art of report.artifacts) {
    await assertSafeRegularFile(art.path);
    const hashed = await fileDigest(art.path);
    if (hashed.digest !== art.digest) {
      throw new Error(`Evidence artifact modified after verify: ${art.path}`);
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
    product?: boolean;
    now?: number;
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
    if (member.isWorktree && room?.cwd) {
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
            .filter((m) => m.id !== member.id && m.cwd !== null)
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
    verified = await validateEvidence(reportPath, checkout);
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
