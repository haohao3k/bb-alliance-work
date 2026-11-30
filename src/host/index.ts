import { randomUUID } from "node:crypto";
import { readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import {
  candidateCapture,
  isLinkedGitWorktree,
  isSameRepoWorktree,
  runVerification,
} from "../shared/verify-runner.js";
import {
  allianceHostContract,
  HOST_VERIFY_DEFAULT_TIMEOUT_MS,
  HOST_VERIFY_MAX_LOG_BYTES,
} from "../shared/host-contract.js";

export default experimental_defineHostEntry({
  contract: allianceHostContract,
  handlers: {
    async verify(input, context) {
      const tempOutDir = path.join(
        context.experimental_paths.tempDir,
        `verify-${Date.now()}-${randomUUID().slice(0, 8)}`,
      );
      try {
        const result = await runVerification({
          cwd: input.cwd,
          outputDir: tempOutDir,
          command: input.command,
          scenario: input.scenario,
          kind: input.kind,
          target: input.target,
          inputs: input.inputs,
          artifacts: input.artifacts,
          unverified: input.unverified,
          threadId: input.threadId ?? null,
          base: input.base,
          timeoutMs: input.timeoutMs ?? HOST_VERIFY_DEFAULT_TIMEOUT_MS,
          signal: context.signal,
        });
        const logArtifact = result.report.artifacts[0];
        if (!logArtifact) {
          throw new Error("Verification did not emit command.log artifact.");
        }
        const rawLog = await readFile(logArtifact.path);
        const commandLogTruncated = rawLog.length > HOST_VERIFY_MAX_LOG_BYTES;
        const logSlice = commandLogTruncated
          ? rawLog.subarray(rawLog.length - HOST_VERIFY_MAX_LOG_BYTES)
          : rawLog;
        const fingerprints = JSON.parse(
          await readFile(path.join(tempOutDir, "fingerprints.json"), "utf8"),
        ) as Record<string, string | null>;
        return {
          report: result.report,
          fingerprints,
          commandLogBase64: logSlice.toString("base64"),
          commandLogTruncated,
          commandLogDigest: logArtifact.digest,
        };
      } finally {
        await rm(tempOutDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    },

    async captureCandidate(input) {
      const captured = await candidateCapture(
        input.cwd,
        input.inputs ?? [],
        input.expectedCwd,
      );
      return captured.candidate;
    },

    async inspectWorktree(input) {
      const [baseRealCwd, candidateRealCwd, isLinkedWorktree, isSameRepo] =
        await Promise.all([
          realpath(input.baseCwd).catch(() => path.resolve(input.baseCwd)),
          realpath(input.candidateCwd).catch(() =>
            path.resolve(input.candidateCwd),
          ),
          isLinkedGitWorktree(input.candidateCwd),
          isSameRepoWorktree(input.baseCwd, input.candidateCwd),
        ]);
      return {
        candidateRealCwd,
        baseRealCwd,
        isLinkedWorktree,
        isSameRepo,
      };
    },
  },
});
