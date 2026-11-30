import { execFile } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  acceptDecision,
  runVerification,
  validateEvidence,
} from "../../src/server/evidence.js";
import { AllianceStore } from "../../src/server/store.js";

const execFileAsync = promisify(execFile);

describe("candidate-bound verify & owner-chain accept", () => {
  const tempDirs: string[] = [];
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const fn = disposers.pop();
      if (fn) await fn();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeGitWorkspace() {
    const root = await mkdtemp(path.join(os.tmpdir(), "bb-alliance-evidence-"));
    tempDirs.push(root);
    const repoDir = path.join(root, "repo");
    const outDir = path.join(root, "evidence");
    await mkdir(repoDir, { recursive: true });

    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
    });
    await execFileAsync("git", ["config", "user.name", "Test"], {
      cwd: repoDir,
    });
    await writeFile(path.join(repoDir, "app.txt"), "v1\n");
    await execFileAsync("git", ["add", "app.txt"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
    const baseSha = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir })
    ).stdout.trim();

    await writeFile(path.join(repoDir, "app.txt"), "v2\n");
    await execFileAsync("git", ["add", "app.txt"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "change"], { cwd: repoDir });

    return { root, repoDir, outDir, baseSha };
  }

  it("writes PASS report with --base contribution, rejects mutated candidate and symlinked reports", async () => {
    const { root, repoDir, outDir, baseSha } = await makeGitWorkspace();
    const { path: reportPath, report } = await runVerification({
      cwd: repoDir,
      outputDir: outDir,
      command: [process.execPath, "-e", "console.log('ok')"],
      scenario: "unit-pass",
      kind: "test",
      base: baseSha,
    });

    expect(report.verdict).toBe("PASS");
    expect(report.exitCode).toBe(0);
    expect(report.contribution?.base).toBe(baseSha);
    expect(report.contribution?.committed).toBe(true);
    expect(report.contribution?.outputs.map((o) => o.path)).toEqual([
      "app.txt",
    ]);

    const validated = await validateEvidence(reportPath, repoDir);
    expect(validated.id).toBe(report.id);

    const linkReport = path.join(root, "report-link.json");
    await symlink(reportPath, linkReport);
    await expect(validateEvidence(linkReport, repoDir)).rejects.toThrow(
      /symlink/i,
    );

    await writeFile(path.join(repoDir, "app.txt"), "mutated\n");
    await expect(validateEvidence(reportPath, repoDir)).rejects.toThrow(
      /changed after verification/i,
    );
  });

  it("marks verdict STALE when candidate mutates during verification command", async () => {
    const { repoDir, outDir } = await makeGitWorkspace();
    const { report } = await runVerification({
      cwd: repoDir,
      outputDir: outDir,
      command: [
        process.execPath,
        "-e",
        "require('node:fs').writeFileSync('app.txt', 'mid-run\\n')",
      ],
      scenario: "mid-run-mutation",
    });
    expect(report.verdict).toBe("STALE");
  });

  it("enforces owner-chain acceptance and rejects self-accept or missing evidence for writable roles", async () => {
    const { repoDir, outDir } = await makeGitWorkspace();
    const { path: reportPath, report } = await runVerification({
      cwd: repoDir,
      outputDir: outDir,
      command: [process.execPath, "-e", "process.exit(0)"],
      scenario: "runtime-ok",
      kind: "runtime",
    });

    const host = createFakePluginHost({ pluginId: "alliance-work" });
    disposers.push(() => host.harness.dispose());
    const store = AllianceStore.open(host.bb);
    store.upsertRoom({
      id: "room-1",
      name: "Room 1",
      cwd: repoDir,
      artifactsDir: outDir,
    });
    store.upsertMember({
      id: "lead-1",
      roomId: "room-1",
      role: "lead",
      cwd: repoDir,
    });
    store.upsertMember({
      id: "peer-1",
      roomId: "room-1",
      role: "peer",
      parentId: "lead-1",
      cwd: repoDir,
    });

    await expect(
      acceptDecision(store, {
        memberId: "peer-1",
        actorThreadId: "peer-1",
        reportPath,
      }),
    ).rejects.toThrow(/Self-acceptance/);

    await expect(
      acceptDecision(store, {
        memberId: "peer-1",
        actorThreadId: "lead-1",
        reportPath: null,
      }),
    ).rejects.toThrow(/requires a PASS verify report/);

    const accepted = await acceptDecision(store, {
      memberId: "peer-1",
      actorThreadId: "lead-1",
      reportPath,
    });
    expect(accepted.decision).toBe("accepted");
    expect(accepted.candidateDigest).toBe(report.candidate.digest);
    expect(store.member("peer-1")?.decision).toBe("accepted");
  });

  it("rejects symlinked outputDir pointing inside candidate checkout without creating artifacts", async () => {
    const { root, repoDir } = await makeGitWorkspace();
    const linkToRepo = path.join(root, "repo-alias");
    await symlink(repoDir, linkToRepo);
    const bypassOutDir = path.join(linkToRepo, ".symlink-bypass-evidence");

    await expect(
      runVerification({
        cwd: repoDir,
        outputDir: bypassOutDir,
        command: [process.execPath, "-e", "process.exit(0)"],
        scenario: "symlink-outputdir-bypass",
      }),
    ).rejects.toThrow(/outside the candidate checkout/i);

    await expect(
      lstat(path.join(repoDir, ".symlink-bypass-evidence")),
    ).rejects.toThrow();
  });

  it("enforces baseRoot containment for --artifact paths and rejects escapes or symlinked ancestors", async () => {
    const { root, repoDir, outDir } = await makeGitWorkspace();
    const validArtifact = path.join(repoDir, "build.log");
    await writeFile(validArtifact, "artifact-ok\n");
    await execFileAsync("git", ["add", "build.log"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "add artifact"], {
      cwd: repoDir,
    });

    const okResult = await runVerification({
      cwd: repoDir,
      outputDir: path.join(outDir, "ok"),
      command: [process.execPath, "-e", "process.exit(0)"],
      scenario: "artifact-contained",
      artifacts: ["build.log"],
    });
    expect(okResult.report.verdict).toBe("PASS");
    expect(okResult.report.artifacts).toHaveLength(2);

    const outsideFile = path.join(root, "outside.log");
    await writeFile(outsideFile, "outside\n");
    await expect(
      runVerification({
        cwd: repoDir,
        outputDir: path.join(outDir, "escape"),
        command: [process.execPath, "-e", "process.exit(0)"],
        scenario: "artifact-escape",
        artifacts: ["../outside.log"],
      }),
    ).rejects.toThrow(/escapes root/i);

    const subDir = path.join(repoDir, "real-sub");
    await mkdir(subDir, { recursive: true });
    await writeFile(path.join(subDir, "nested.log"), "nested\n");
    await symlink(subDir, path.join(repoDir, "link-sub"));
    await expect(
      runVerification({
        cwd: repoDir,
        outputDir: path.join(outDir, "symlink-art"),
        command: [process.execPath, "-e", "process.exit(0)"],
        scenario: "artifact-symlink-ancestor",
        artifacts: ["link-sub/nested.log"],
      }),
    ).rejects.toThrow(/symlink/i);
  });

  it("restricts isWorktree fallback to unowned linked worktrees verified by the target member", async () => {
    const { root, repoDir, outDir } = await makeGitWorkspace();
    const realRepoDir = await realpath(repoDir);
    const wt1 = path.join(root, "wt-1");
    const wt2 = path.join(root, "wt-2");
    await execFileAsync("git", ["worktree", "add", "-b", "feat/wt-1", wt1], {
      cwd: repoDir,
    });
    await execFileAsync("git", ["worktree", "add", "-b", "feat/wt-2", wt2], {
      cwd: repoDir,
    });
    const realWt2 = await realpath(wt2);

    const host = createFakePluginHost({ pluginId: "alliance-work" });
    disposers.push(() => host.harness.dispose());
    const store = AllianceStore.open(host.bb);
    store.upsertRoom({
      id: "room-1",
      name: "Room 1",
      cwd: realRepoDir,
      artifactsDir: outDir,
    });
    store.upsertMember({
      id: "lead-1",
      roomId: "room-1",
      role: "lead",
      cwd: realRepoDir,
    });
    store.upsertMember({
      id: "peer-wt-1",
      roomId: "room-1",
      role: "peer",
      parentId: "lead-1",
      cwd: realRepoDir,
      isWorktree: true,
    });
    store.upsertMember({
      id: "peer-wt-2",
      roomId: "room-1",
      role: "peer",
      parentId: "lead-1",
      cwd: realWt2,
      isWorktree: true,
    });

    const mainReport = await runVerification({
      cwd: repoDir,
      outputDir: path.join(outDir, "main"),
      command: [process.execPath, "-e", "process.exit(0)"],
      scenario: "main-checkout",
      threadId: "peer-wt-1",
    });
    await expect(
      acceptDecision(store, {
        memberId: "peer-wt-1",
        actorThreadId: "lead-1",
        reportPath: mainReport.path,
      }),
    ).rejects.toThrow(/Candidate checkout mismatch/i);

    const wt2Report = await runVerification({
      cwd: wt2,
      outputDir: path.join(outDir, "wt2"),
      command: [process.execPath, "-e", "process.exit(0)"],
      scenario: "other-peer-wt",
      threadId: "peer-wt-2",
    });
    await expect(
      acceptDecision(store, {
        memberId: "peer-wt-1",
        actorThreadId: "lead-1",
        reportPath: wt2Report.path,
      }),
    ).rejects.toThrow(/Candidate checkout mismatch/i);

    const wt2SpoofedThreadReport = await runVerification({
      cwd: wt2,
      outputDir: path.join(outDir, "wt2-owned"),
      command: [process.execPath, "-e", "process.exit(0)"],
      scenario: "owned-by-other-peer",
      threadId: "peer-wt-1",
    });
    await expect(
      acceptDecision(store, {
        memberId: "peer-wt-1",
        actorThreadId: "lead-1",
        reportPath: wt2SpoofedThreadReport.path,
      }),
    ).rejects.toThrow(/Candidate checkout mismatch/i);

    const wt1WrongThreadReport = await runVerification({
      cwd: wt1,
      outputDir: path.join(outDir, "wt1-wrong-thread"),
      command: [process.execPath, "-e", "process.exit(0)"],
      scenario: "unowned-wrong-thread",
      threadId: "other-thread",
    });
    await expect(
      acceptDecision(store, {
        memberId: "peer-wt-1",
        actorThreadId: "lead-1",
        reportPath: wt1WrongThreadReport.path,
      }),
    ).rejects.toThrow(/Candidate checkout mismatch/i);

    const wt1NullThreadReport = await runVerification({
      cwd: wt1,
      outputDir: path.join(outDir, "wt1-null-thread"),
      command: [process.execPath, "-e", "process.exit(0)"],
      scenario: "unowned-null-thread",
    });
    await expect(
      acceptDecision(store, {
        memberId: "peer-wt-1",
        actorThreadId: "lead-1",
        reportPath: wt1NullThreadReport.path,
      }),
    ).rejects.toThrow(/Candidate checkout mismatch/i);

    const wt1OwnThreadReport = await runVerification({
      cwd: wt1,
      outputDir: path.join(outDir, "wt1-own-thread"),
      command: [process.execPath, "-e", "process.exit(0)"],
      scenario: "unowned-own-thread",
      threadId: "peer-wt-1",
    });
    const accepted = await acceptDecision(store, {
      memberId: "peer-wt-1",
      actorThreadId: "lead-1",
      reportPath: wt1OwnThreadReport.path,
    });
    expect(accepted.decision).toBe("accepted");
    expect(accepted.candidateDigest).toBe(
      wt1OwnThreadReport.report.candidate.digest,
    );
  });
});
