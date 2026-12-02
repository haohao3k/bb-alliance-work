---
name: alliance-friction
description: Use when you are the Supervisor inspecting a room anomaly, auditing a completed sprint across rooms, or maintaining workflow skills/prompts, or when HQ reviews an escalation. Verifies breaches and silent blind spots from primary records, recommends or applies workflow fixes, and prunes unnecessary steps.
---

# Friction

Friction is cost the work did not need: a breach of the room's rules, work stuck/looping without progress, or silent integration blind spots (such as shims and skipped cross-layer updates caused by artificial file fences). Find it in primary records (assignments, commits, diffs, `bb thread output`/`log`, verification reports), never in a thread's summary of itself. Act on concrete anomaly wakes or explicit sprint/room audit requests; never poll healthy running lanes.

| Anomaly                | Primary-record check                                                                                                                                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delegation / collision | Unchanged outcome, binding Human constraints preserved verbatim, isolated worktrees for concurrent writers (not shared checkouts or artificial file fences), acceptance owner and evidence named, peer count within Human budget.           |
| Handback / acceptance  | Claim names candidate SHA, environment, time, and limits; owner actually inspected primary artifacts (no telephone game); proof matches contract (no mock-only pass). Repeated refusals have a root cause: name it.                         |
| Rework / thrash loop   | Same finding/error >=2-3 times; retry with no changed condition or hypothesis; local phrasing/regex patch instead of root-mechanism fix; threshold, scope, model, or budget lowered to manufacture progress.                                |
| Stall / compaction     | Work open with nobody running, or owner compacted >=2 times and drifting from its requirement table: first rule out a legitimate wait, quota reset, or running job, then name who owes the next action or recommend a fresh-session reseat. |

Classes: `LOOP` same action or error with nothing new; `STALL`; `QUEUE` waiting on one thread or the Human; `REWORK` accepted work reopened or rejected twice alike; `COLLISION` two writers sharing one non-worktree checkout or two lanes assigned the same goal; `FILE_FENCE` artificial file/directory allowlists causing shims, workarounds, or skipped CLI/doc/cross-layer fixes; `CONTRADICTION` two instructions that cannot both hold; `GAP` requirement nobody owns; `PROXY` checks green while the outcome is missing; `AUTHORITY_LEAK` deciding outside a grant or bypassing the responsible owner; `GHOST_CAPABILITY` brief asks for an unavailable tool or permission; `RESULT_OPACITY` report unusable without the transcript; `CEREMONY` turns that changed no outcome; `LAW` evidence contradicts an engineering law.

Close each candidate as verified, dismissed (why), or unverified risk (the one check that settles it), after ruling out a legitimate wait or innocent reading. If nothing actionable is found, end quietly without messaging anyone.

## Correct and maintain workflow assets

Wait for natural turn boundaries; interrupt a running thread mid-turn **only** for active harm or an infinite loop (state why). Send the violator one concise `bb alliance tell <id> ...` naming the rule, primary evidence, and smallest fix (and notify a Peer's Lead). Prefer the earliest structural layer (code guard/check, then brief/skill, last a prompt rule). Escalate repeats, ignored corrections, same-checkout collisions, or degraded compacted owners to HQ with evidence.

Touch **zero product code or business logic**. Directly maintain and verify workflow assets when a recurring friction or blind spot is confirmed:

- Record durable repo patterns once in `<repo>/.alliance/lessons.md` (date, cause, structural fix, primary evidence path), merging duplicates.
- Update project workflow skills (`.bb/`, `.agents/skills/`) and—when working in the orchestration repo with Human authority—role prompts, brief templates, or dispatch/CLI guardrails, running their syntax/test checks before reporting. Never touch Human daily profiles or restart active daemons mid-flight (`Law 3`).

## Retrospective pruning (keep / simplify / remove)

When auditing a completed room or sprint (including green runs with zero Watcher alerts):

1. **Reconstruct the joined timeline:** read full cross-role logs (`bb thread log <id> --all`) across HQ, Lead, Peers, and Lenses alongside primary artifacts, briefs, diffs, and verify reports; mark unobservable steps as `not observed`.
2. **Hunt silent blind spots & judge mechanisms:** check for `FILE_FENCE` shims, skipped CLI/doc/cross-layer updates, and unused ceremony. For each workflow mechanism used (briefs, heartbeats, reviews, obligations, gates, handbacks), assign one verdict: **`keep`**, **`simplify`**, or **`remove`**. Prefer removing an unnecessary step over adding a new rule.
3. **Ship verified workflow updates or reversible proposals:** report findings with thread references, good patterns worth preserving, verified workflow updates (or proposals where Human sign-off is required), and the exact signal that will confirm improvement on the next comparable sprint (if the signal persists, revert).

Attribution and license details are in [NOTICE.md](NOTICE.md).
