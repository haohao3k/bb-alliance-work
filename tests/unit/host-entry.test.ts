import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import hostEntry from "../../src/host/index.js";

const execFileAsync = promisify(execFile);

async function initGitRepo(dir: string): Promise<string> {
  await execFileAsync("git", ["init", "-b", "main"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir });
  await writeFile(path.join(dir, "app.txt"), "hello\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });
  return realpath(dir);
}

function makeHostContext(tempDir: string, dataDir: string) {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    lifecycle: { signal: controller.signal },
    experimental_paths: { tempDir, dataDir },
    experimental_emitSignal: async () => undefined,
    experimental_watch: async () => ({ dispose: async () => undefined }),
    experimental_retainWorker: () => ({ dispose: async () => undefined }),
  };
}

describe("bb.host entry handlers", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("executes verify, captures candidate digests, inspects worktrees, and cleans tempDir", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bb-alliance-host-"));
    tempDirs.push(root);
    const repoDir = path.join(root, "repo");
    const wtDir = path.join(root, "repo-wt");
    const workerTemp = await mkdtemp(path.join(root, "worker-tmp-"));
    const workerData = await mkdtemp(path.join(root, "worker-data-"));

    await execFileAsync("mkdir", ["-p", repoDir]);
    const realRepo = await initGitRepo(repoDir);
    await execFileAsync("git", ["worktree", "add", "-b", "feat/wt", wtDir], {
      cwd: realRepo,
    });
    const realWt = await realpath(wtDir);

    const ctx = makeHostContext(workerTemp, workerData);
    const verifyOut = await hostEntry.handlers.verify(
      {
        cwd: realWt,
        command: [process.execPath, "-e", "console.log('host-ok')"],
        scenario: "host-smoke",
        kind: "test",
        threadId: "peer-remote",
      },
      ctx,
    );

    expect(verifyOut.report.verdict).toBe("PASS");
    expect(verifyOut.report.exitCode).toBe(0);
    expect(verifyOut.commandLogTruncated).toBe(false);
    const logBytes = Buffer.from(verifyOut.commandLogBase64, "base64");
    expect(logBytes.toString("utf8")).toContain("host-ok");
    expect(createHash("sha256").update(logBytes).digest("hex")).toBe(
      verifyOut.commandLogDigest,
    );
    expect(verifyOut.fingerprints["app.txt"]).toBeTruthy();
    expect(await readdir(workerTemp)).toEqual([]);

    const captured = await hostEntry.handlers.captureCandidate(
      { cwd: realWt, inputs: [], expectedCwd: realWt },
      ctx,
    );
    expect(captured.digest).toBe(verifyOut.report.candidate.digest);

    await writeFile(path.join(realWt, "app.txt"), "mutated\n", "utf8");
    const mutated = await hostEntry.handlers.captureCandidate(
      { cwd: realWt, inputs: [], expectedCwd: realWt },
      ctx,
    );
    expect(mutated.digest).not.toBe(verifyOut.report.candidate.digest);

    const inspectedWt = await hostEntry.handlers.inspectWorktree(
      { baseCwd: realRepo, candidateCwd: realWt },
      ctx,
    );
    expect(inspectedWt).toEqual({
      baseRealCwd: realRepo,
      candidateRealCwd: realWt,
      isLinkedWorktree: true,
      isSameRepo: true,
    });

    const inspectedMain = await hostEntry.handlers.inspectWorktree(
      { baseCwd: realRepo, candidateCwd: realRepo },
      ctx,
    );
    expect(inspectedMain.isLinkedWorktree).toBe(false);
    expect(inspectedMain.isSameRepo).toBe(true);
  });
});
