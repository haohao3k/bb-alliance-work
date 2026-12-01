import slpBundle from "../../prompts/slp-bundle.json";
import type { Role } from "./contracts.js";

export const PLUGIN_DYNAMIC_INSTRUCTIONS_MAX_CHARS = 32_768;

export const ROLE_WORD_BUDGETS: Readonly<Record<Role, number>> = {
  hq: 2100,
  lead: 2100,
  supervisor: 1800,
  peer: 1200,
  lens: 1000,
};

export const ROLE_SKILLS: Readonly<Record<Role, readonly string[]>> = {
  lens: ["alliance-test-audit", "alliance-blast-radius"],
  peer: ["alliance-test-audit", "alliance-blast-radius"],
  supervisor: ["alliance-friction"],
  lead: ["alliance-test-audit", "alliance-blast-radius", "alliance-friction"],
  hq: ["alliance-friction", "alliance-test-audit", "alliance-blast-radius"],
};

export interface SlpContext {
  roomId?: string | null;
  threadId?: string | null;
  ownerId?: string | null;
  briefPath?: string | null;
  lessonsText?: string | null;
}

export function countWords(text: string): number {
  const matches = text.trim().match(/\S+/g);
  return matches ? matches.length : 0;
}

export function clipWords(text: string, maxWords: number): string {
  const words = text.trim().match(/\S+/g);
  if (!words || words.length <= maxWords) return text.trim();
  return `${words.slice(0, maxWords).join(" ")}\n\n[truncated to ${maxWords} words]`;
}

export function allowedSkillsForRole(role: Role): readonly string[] {
  return ROLE_SKILLS[role];
}

export function buildCoreRolePrompt(role: Role): string {
  const layers: string[] = [
    slpBundle.policies["agent-ownership"].trim(),
    slpBundle.policies["engineering-laws"].trim(),
  ];

  if (role !== "lens") {
    layers.push(slpBundle.policies["operating-contract"].trim());
  }

  if (role === "supervisor" || role === "lead" || role === "hq") {
    layers.push(slpBundle.policies["owner-duties"].trim());
  }

  layers.push(slpBundle.roles[role].trim());

  if (role === "lead" || role === "hq") {
    layers.push(slpBundle["model-routing"].trim());
  }

  return layers.join("\n\n");
}

export function buildRoleInstructions(
  role: Role,
  context: SlpContext = {},
): string {
  const parts: string[] = [buildCoreRolePrompt(role)];

  if (role !== "lens" && context.lessonsText?.trim()) {
    const lessonCap = role === "hq" ? 250 : 400;
    const clipped = clipWords(context.lessonsText, lessonCap);
    if (clipped) {
      parts.push(`## Repo Lessons\n\n${clipped}`);
    }
  }

  const metaParts: string[] = [];
  if (context.roomId) metaParts.push(`Room: ${context.roomId}`);
  if (context.threadId) metaParts.push(`Thread: ${context.threadId}`);
  if (context.ownerId !== undefined) {
    metaParts.push(`Owner: ${context.ownerId ?? "Human"}`);
  }
  if (context.briefPath) metaParts.push(`Brief: ${context.briefPath}`);
  if (metaParts.length > 0) {
    parts.push(`## Session Context\n\n${metaParts.join(" | ")}`);
  }

  const combined = parts.join("\n\n");
  if (combined.length <= PLUGIN_DYNAMIC_INSTRUCTIONS_MAX_CHARS) {
    return combined;
  }
  return combined.slice(0, PLUGIN_DYNAMIC_INSTRUCTIONS_MAX_CHARS);
}
