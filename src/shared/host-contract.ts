import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  EvidenceReportSchema,
  Sha256HexSchema,
  VerifyKindSchema,
} from "./contracts.js";

export const HOST_VERIFY_DEFAULT_TIMEOUT_MS = 600_000;
export const HOST_VERIFY_MAX_LOG_BYTES = 2 * 1024 * 1024;

export const HostVerifyInputSchema = z.object({
  cwd: z.string().min(1),
  command: z.array(z.string()).min(1),
  scenario: z.string().min(1),
  kind: VerifyKindSchema.optional(),
  target: z.string().optional(),
  inputs: z.array(z.string()).optional(),
  artifacts: z.array(z.string()).optional(),
  unverified: z.array(z.string()).optional(),
  threadId: z.string().nullable().optional(),
  base: z.string().optional(),
  timeoutMs: z.number().int().positive().max(1_800_000).optional(),
});

export const HostVerifyOutputSchema = z.object({
  report: EvidenceReportSchema,
  fingerprints: z.record(z.string(), z.string().nullable()),
  commandLogBase64: z.string(),
  commandLogTruncated: z.boolean(),
  commandLogDigest: Sha256HexSchema,
});

export const HostCaptureCandidateInputSchema = z.object({
  cwd: z.string().min(1),
  inputs: z.array(z.string()).optional(),
  expectedCwd: z.string().optional(),
});

export const HostCaptureCandidateOutputSchema = z.object({
  cwd: z.string().min(1),
  head: z.string().nullable(),
  digest: Sha256HexSchema,
  inputs: z.array(z.string()),
});

export const HostInspectWorktreeInputSchema = z.object({
  baseCwd: z.string().min(1),
  candidateCwd: z.string().min(1),
});

export const HostInspectWorktreeOutputSchema = z.object({
  candidateRealCwd: z.string().min(1),
  baseRealCwd: z.string().min(1),
  isLinkedWorktree: z.boolean(),
  isSameRepo: z.boolean(),
});

export const allianceHostContract = defineRpcContract({
  verify: {
    input: HostVerifyInputSchema,
    output: HostVerifyOutputSchema,
  },
  captureCandidate: {
    experimental_retryable: true,
    input: HostCaptureCandidateInputSchema,
    output: HostCaptureCandidateOutputSchema,
  },
  inspectWorktree: {
    experimental_retryable: true,
    input: HostInspectWorktreeInputSchema,
    output: HostInspectWorktreeOutputSchema,
  },
});
