import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import plugin from "../src/server/index.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

interface PluginPolicyEntry {
  name: string;
  pluginId: string;
  category: "builtin" | "official";
  defaultEnabled: boolean;
  decision: "enable" | "disable";
  rationale: string;
}

interface BbPluginsConfig {
  bbVersion: string;
  bbRefTag: string;
  sdkVersion: string;
  providerSettings: {
    "provider-claude-code": {
      subagentsDisabled: boolean;
      workflowsDisabled: boolean;
      memoryEnabled: boolean;
    };
    "provider-codex": {
      subagentsDisabled: boolean;
      memoryEnabled: boolean;
    };
  };
  plugins: PluginPolicyEntry[];
}

const EXPECTED_BUILTIN_ENTRIES = [
  {
    name: "storage-retention",
    pluginId: "bb--storage-retention",
    defaultEnabled: false,
  },
  { name: "bb-guide", pluginId: "bb-guide", defaultEnabled: true },
  { name: "account-pool", pluginId: "account-pool", defaultEnabled: false },
  {
    name: "ask-user-question",
    pluginId: "ask-user-question",
    defaultEnabled: false,
  },
  { name: "automations", pluginId: "automations", defaultEnabled: true },
  { name: "bb-account", pluginId: "bb-account", defaultEnabled: true },
  { name: "bb-ai", pluginId: "bb-ai", defaultEnabled: true },
  { name: "connect", pluginId: "connect", defaultEnabled: true },
  { name: "connect-next", pluginId: "bb--connect-next", defaultEnabled: false },
  {
    name: "environment-project-checkout",
    pluginId: "environment-project-checkout",
    defaultEnabled: true,
  },
  {
    name: "environment-git-worktree",
    pluginId: "environment-git-worktree",
    defaultEnabled: true,
  },
  {
    name: "environment-personal-workspace",
    pluginId: "environment-personal-workspace",
    defaultEnabled: true,
  },
  {
    name: "custom-instructions",
    pluginId: "custom-instructions",
    defaultEnabled: true,
  },
  {
    name: "plugin-api-tester",
    pluginId: "plugin-api-tester",
    defaultEnabled: false,
  },
  { name: "inline-vis", pluginId: "inline-vis", defaultEnabled: true },
  { name: "monaco-editor", pluginId: "monaco-editor", defaultEnabled: false },
  { name: "pdf-preview", pluginId: "pdf-preview", defaultEnabled: true },
  { name: "provider-codex", pluginId: "provider-codex", defaultEnabled: true },
  {
    name: "provider-claude-code",
    pluginId: "provider-claude-code",
    defaultEnabled: true,
  },
  { name: "provider-pi", pluginId: "provider-pi", defaultEnabled: true },
  {
    name: "provider-usage",
    pluginId: "bb--provider-usage",
    defaultEnabled: true,
  },
  { name: "provider-acp", pluginId: "provider-acp", defaultEnabled: true },
  { name: "keep-awake", pluginId: "keep-awake", defaultEnabled: true },
  {
    name: "plugin-api-docs",
    pluginId: "plugin-api-docs",
    defaultEnabled: false,
  },
  { name: "provider-retry", pluginId: "provider-retry", defaultEnabled: true },
  {
    name: "push-notifications",
    pluginId: "push-notifications",
    defaultEnabled: true,
  },
  { name: "git", pluginId: "bb--git", defaultEnabled: true },
  {
    name: "github-pr-status",
    pluginId: "bb--github-pr-status",
    defaultEnabled: true,
  },
  { name: "secrets", pluginId: "secrets", defaultEnabled: true },
  { name: "drafts", pluginId: "drafts", defaultEnabled: true },
  { name: "thread-list", pluginId: "thread-list", defaultEnabled: true },
  { name: "navigation", pluginId: "navigation", defaultEnabled: true },
  {
    name: "prompt-library",
    pluginId: "bb--prompt-library",
    defaultEnabled: false,
  },
  { name: "mcp", pluginId: "bb--mcp", defaultEnabled: false },
  { name: "scheduled-send", pluginId: "scheduled-send", defaultEnabled: true },
  {
    name: "agent-annotations",
    pluginId: "agent-annotations",
    defaultEnabled: false,
  },
  {
    name: "concurrency-limit",
    pluginId: "concurrency-limit",
    defaultEnabled: true,
  },
  { name: "side-chat", pluginId: "side-chat", defaultEnabled: true },
  { name: "workflows", pluginId: "workflows", defaultEnabled: false },
  { name: "composer", pluginId: "bb--composer", defaultEnabled: true },
  { name: "github-star", pluginId: "bb--github-star", defaultEnabled: true },
] as const;

const EXPECTED_OFFICIAL_ENTRIES = [
  {
    name: "environment-modal-sandbox",
    pluginId: "environment-modal-sandbox",
    defaultEnabled: true,
  },
  {
    name: "browser-automation",
    pluginId: "browser-automation",
    defaultEnabled: false,
  },
  { name: "github", pluginId: "github", defaultEnabled: true },
  { name: "docs", pluginId: "simple-notes", defaultEnabled: true },
  { name: "memory", pluginId: "memory", defaultEnabled: true },
  { name: "tasks", pluginId: "tasks", defaultEnabled: true },
  { name: "theme-preview", pluginId: "theme-preview", defaultEnabled: true },
] as const;

function readPolicyConfig(): BbPluginsConfig {
  const raw = readFileSync(
    path.join(REPO_ROOT, "config", "bb-plugins.json"),
    "utf8",
  );
  return JSON.parse(raw) as BbPluginsConfig;
}

describe("config/bb-plugins.json policy", () => {
  it("covers all 48 desktop-v0.50.1 bundled plugins with exact name, pluginId, and defaultEnabled", () => {
    const config = readPolicyConfig();
    expect(config.bbVersion).toBe("0.50.1");
    expect(config.bbRefTag).toBe("desktop-v0.50.1");
    expect(config.sdkVersion).toBe("0.6.157");

    const builtins = config.plugins.filter((p) => p.category === "builtin");
    const officials = config.plugins.filter((p) => p.category === "official");

    expect(config.plugins).toHaveLength(48);
    expect(builtins).toHaveLength(41);
    expect(officials).toHaveLength(7);

    expect(
      builtins.map((p) => ({
        name: p.name,
        pluginId: p.pluginId,
        defaultEnabled: p.defaultEnabled,
      })),
    ).toEqual([...EXPECTED_BUILTIN_ENTRIES]);

    expect(
      officials.map((p) => ({
        name: p.name,
        pluginId: p.pluginId,
        defaultEnabled: p.defaultEnabled,
      })),
    ).toEqual([...EXPECTED_OFFICIAL_ENTRIES]);

    for (const entry of config.plugins) {
      expect(["enable", "disable"]).toContain(entry.decision);
      expect(entry.rationale.trim().length).toBeGreaterThan(10);
    }
  });

  it("enables required native orchestration plugins and disables noisy or conflicting ones", () => {
    const config = readPolicyConfig();
    const byId = new Map(config.plugins.map((p) => [p.pluginId, p]));

    const mustEnable = [
      "environment-project-checkout",
      "environment-git-worktree",
      "environment-personal-workspace",
      "provider-codex",
      "provider-claude-code",
      "provider-pi",
      "bb--provider-usage",
      "provider-acp",
      "keep-awake",
      "provider-retry",
      "push-notifications",
      "bb--git",
      "secrets",
      "thread-list",
      "navigation",
      "concurrency-limit",
      "bb--composer",
    ];
    for (const id of mustEnable) {
      expect(byId.get(id)?.decision).toBe("enable");
    }

    const mustDisable = [
      "bb-guide",
      "automations",
      "bb-ai",
      "bb--mcp",
      "workflows",
      "memory",
      "tasks",
      "simple-notes",
      "bb--github-star",
      "side-chat",
      "environment-modal-sandbox",
    ];
    for (const id of mustDisable) {
      expect(byId.get(id)?.decision).toBe("disable");
    }
  });

  it("disables native provider subagents and auto-memory on Claude Code and Codex", () => {
    const config = readPolicyConfig();
    expect(config.providerSettings["provider-claude-code"]).toEqual({
      subagentsDisabled: true,
      workflowsDisabled: true,
      memoryEnabled: false,
    });
    expect(config.providerSettings["provider-codex"]).toEqual({
      subagentsDisabled: true,
      memoryEnabled: false,
    });
  });
});

describe("bb-plugin-alliance-work scaffold", () => {
  it("loads cleanly in createFakePluginHost and exposes status RPC and CLI", async () => {
    const host = createFakePluginHost({ pluginId: "alliance-work" });
    try {
      await plugin(host.bb);

      const rpcStatus = await host.harness.callRpc("status", null);
      expect(rpcStatus).toMatchObject({
        pluginId: "alliance-work",
        version: "0.1.0",
        bbTarget: "0.50.1",
      });

      const cliResult = await host.harness.runCli(["status", "--json"]);
      expect(cliResult.exitCode).toBe(0);
      expect(JSON.parse(cliResult.stdout)).toMatchObject({
        ok: true,
        pluginId: "alliance-work",
        version: "0.1.0",
        bbTarget: "0.50.1",
      });
    } finally {
      await host.harness.dispose();
    }
  });

  it("imports only public SDK and approved public packages", () => {
    const scan = experimental_scanPublicSdkOnly(REPO_ROOT, {
      allow: [/^react$/u],
    });
    const pluginViolations = scan.violations.filter(
      (violation) =>
        !(
          (violation.file === "vitest.config.ts" &&
            violation.specifier === "vitest/config") ||
          (violation.file.startsWith("tests/") &&
            violation.specifier === "@testing-library/react")
        ),
    );
    expect(scan.files).toContain(path.join("src", "server", "index.ts"));
    expect(scan.files).toContain(path.join("src", "shared", "contracts.ts"));
    expect(scan.files).toContain("src/app.tsx");
    expect(scan.privateDependencies).toEqual([]);
    expect(pluginViolations).toEqual([]);
  });
});
