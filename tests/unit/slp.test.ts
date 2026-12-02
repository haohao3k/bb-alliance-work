import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import slpBundle from "../../prompts/slp-bundle.json";
import type { Role } from "../../src/shared/contracts.js";
import {
  allowedSkillsForRole,
  buildCoreRolePrompt,
  buildRoleInstructions,
  countWords,
  PLUGIN_DYNAMIC_INSTRUCTIONS_MAX_CHARS,
  ROLE_WORD_BUDGETS,
} from "../../src/shared/slp.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const ROLES: readonly Role[] = ["hq", "supervisor", "lead", "peer", "lens"];

describe("SLP 3-layer prompts and bundled skills", () => {
  it("matches prompts/**/*.md byte-for-byte against prompts/slp-bundle.json", () => {
    const readPrompt = (rel: string) =>
      readFileSync(path.join(REPO_ROOT, "prompts", rel), "utf8");

    expect(slpBundle.policies["agent-ownership"]).toBe(
      readPrompt("policies/agent-ownership.md"),
    );
    expect(slpBundle.policies["engineering-laws"]).toBe(
      readPrompt("policies/engineering-laws.md"),
    );
    expect(slpBundle.policies["operating-contract"]).toBe(
      readPrompt("policies/operating-contract.md"),
    );
    expect(slpBundle.policies["owner-duties"]).toBe(
      readPrompt("policies/owner-duties.md"),
    );
    expect(slpBundle["model-routing"]).toBe(readPrompt("model-routing.md"));

    for (const role of ROLES) {
      expect(slpBundle.roles[role]).toBe(readPrompt(`roles/${role}.md`));
    }
  });

  it("enforces exact 3-layer separation and role word budgets", () => {
    const lensPrompt = buildCoreRolePrompt("lens");
    expect(lensPrompt).toContain("## Own the outcome");
    expect(lensPrompt).toContain("# Engineering laws");
    expect(lensPrompt).not.toContain("# Operating contract");
    expect(lensPrompt).not.toContain("# Owner duties");
    expect(lensPrompt).not.toContain("# Model routing");

    const peerPrompt = buildCoreRolePrompt("peer");
    expect(peerPrompt).toContain("# Operating contract");
    expect(peerPrompt).toContain("never** invent file fences");
    expect(peerPrompt).not.toContain("# Owner duties");
    expect(peerPrompt).not.toContain("## Planning & execution anti-patterns");
    expect(peerPrompt).not.toContain("# Model routing");

    const supPrompt = buildCoreRolePrompt("supervisor");
    expect(supPrompt).toContain("# Operating contract");
    expect(supPrompt).toContain("# Owner duties");
    expect(supPrompt).toContain("## Planning & execution anti-patterns");
    expect(supPrompt).toContain("workflow and process maintainer");
    expect(supPrompt).toContain("zero product code or business logic");
    expect(supPrompt).not.toContain("# Model routing");

    for (const role of ["lead", "hq"] as const) {
      const prompt = buildCoreRolePrompt(role);
      expect(prompt).toContain("# Operating contract");
      expect(prompt).toContain("# Owner duties");
      expect(prompt).toContain("## Planning & execution anti-patterns");
      expect(prompt).toContain("Slice by domain/outcome, never by file fences");
      expect(prompt).toContain("# Model routing");
    }

    for (const role of ROLES) {
      const prompt = buildCoreRolePrompt(role);
      const words = countWords(prompt);
      expect(words).toBeLessThanOrEqual(ROLE_WORD_BUDGETS[role]);
    }
  });

  it("omits lessons for lens, caps lessons for other roles, and stays within SDK 32768-char ceiling", () => {
    const hugeLessons = Array.from(
      { length: 800 },
      (_, i) => `lesson${i}`,
    ).join(" ");
    const lensInstr = buildRoleInstructions("lens", {
      lessonsText: hugeLessons,
      roomId: "room-1",
    });
    expect(lensInstr).not.toContain("## Repo Lessons");

    const peerInstr = buildRoleInstructions("peer", {
      lessonsText: hugeLessons,
      roomId: "room-1",
    });
    expect(peerInstr).toContain("## Repo Lessons");
    expect(peerInstr).toContain("[truncated to 400 words]");
    expect(peerInstr.length).toBeLessThanOrEqual(
      PLUGIN_DYNAMIC_INSTRUCTIONS_MAX_CHARS,
    );
  });

  it("maps every role skill to an existing SKILL.md directory with matching frontmatter name", () => {
    const skillsDir = path.join(REPO_ROOT, "skills");
    const diskSkillDirs = new Set(
      readdirSync(skillsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name),
    );

    for (const role of ROLES) {
      const allowed = allowedSkillsForRole(role);
      expect(allowed.length).toBeGreaterThan(0);
      for (const skillId of allowed) {
        expect(skillId).not.toContain(":");
        expect(diskSkillDirs.has(skillId)).toBe(true);
        const skillPath = path.join(skillsDir, skillId, "SKILL.md");
        expect(existsSync(skillPath)).toBe(true);
        const raw = readFileSync(skillPath, "utf8");
        expect(raw).toMatch(new RegExp(`^---\\nname:\\s*${skillId}\\n`, "m"));
      }
    }
  });

  it("contains zero Paseo or MCP references in prompts/ and skills/", () => {
    const forbidden = [
      "PASEO_AGENT_ID",
      "create_agent",
      "create_workspace",
      "send_agent_prompt",
      "autonomy checkpoint",
      "alliance-<harness>",
    ];

    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".md")) files.push(full);
      }
    };
    walk(path.join(REPO_ROOT, "prompts"));
    walk(path.join(REPO_ROOT, "skills"));

    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const term of forbidden) {
        expect(text).not.toContain(term);
      }
    }
  });
});
