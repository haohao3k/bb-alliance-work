---
name: alliance-friction
description: Use when you are the Supervisor woken by an anomaly or escalation in your room, or when HQ reviews an escalation. Verifies breaches from primary records, recommends the smallest structural fix, and records durable lessons.
---

# Friction

Friction is cost the work did not need: a breach of the room's rules, or work stuck/looping without progress. Find it in primary records (assignments, commits, diffs, `bb thread output`/`log`, verification reports), never in a thread's summary of itself. Act only when woken by a concrete anomaly or explicit request; never poll or scan healthy lanes.

| Anomaly                | Primary-record check                                                                                                                                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delegation / collision | Unchanged outcome, binding Human constraints preserved verbatim, one write owner per checkout/files, acceptance owner and evidence named, peer count within Human budget.                                                                   |
| Handback / acceptance  | Claim names candidate SHA, environment, time, and limits; owner actually inspected primary artifacts (no telephone game); proof matches contract (no mock-only pass). Repeated refusals have a root cause: name it.                         |
| Rework / thrash loop   | Same finding/error >=2-3 times; retry with no changed condition or hypothesis; local phrasing/regex patch instead of root-mechanism fix; threshold, scope, model, or budget lowered to manufacture progress.                                |
| Stall / compaction     | Work open with nobody running, or owner compacted >=2 times and drifting from its requirement table: first rule out a legitimate wait, quota reset, or running job, then name who owes the next action or recommend a fresh-session reseat. |

Classes: `LOOP` same action or error with nothing new; `STALL`; `QUEUE` waiting on one thread or the Human; `REWORK` accepted work reopened or rejected twice alike; `COLLISION` two writers on the same files or one task briefed twice; `CONTRADICTION` two instructions that cannot both hold; `GAP` requirement nobody owns; `PROXY` checks green while the outcome is missing; `AUTHORITY_LEAK` deciding outside a grant or bypassing the responsible owner; `GHOST_CAPABILITY` brief asks for an unavailable tool or permission; `RESULT_OPACITY` report unusable without the transcript; `CEREMONY` turns that changed no outcome; `LAW` evidence contradicts an engineering law.

Close each candidate as verified, dismissed (why), or unverified risk (the one check that settles it), after ruling out a legitimate wait or innocent reading. If nothing actionable is found, end quietly without messaging anyone.

## Correct and record

Wait for natural turn boundaries; interrupt a running thread mid-turn **only** for active harm or an infinite loop (state why). Send the violator one concise `bb alliance tell <id> ...` naming the rule, primary evidence, and smallest fix (and notify a Peer's Lead). Prefer the earliest structural layer (code guard/check, then brief, last a prompt rule); the Lead builds it. Escalate repeats, ignored corrections, cross-lane collisions, or degraded compacted owners to HQ with evidence.

Record verified recurring patterns once in `<repo>/.alliance/lessons.md` (date, cause, structural fix, and primary evidence path), merging duplicates. Verify a correction by checking whether the same signal improves over the next comparable window.

## Retrospective pruning (keep / simplify / remove)

When the Human requests a post-task orchestration audit, run from a fresh thread that took no part in the task and stay read-only until the Human approves any change:

1. **Reconstruct the joined timeline:** read full cross-role logs (`bb thread log <id> --all`) across HQ, Lead, Peers, and Lenses alongside primary artifacts, briefs, and verify reports; mark unobservable steps as `not observed`.
2. **Judge mechanisms by outcome vs cost:** for each workflow mechanism used (briefs, heartbeats, reviews, obligations, gates, handbacks), check whether it prevented a defect or changed a decision and assign one verdict: **`keep`**, **`simplify`**, or **`remove`**. Prefer removing an unnecessary step over adding a new rule.
3. **Propose reversible edits:** report findings with thread references, good patterns worth preserving, and the smallest proposed change plus the exact signal that will verify improvement on the next comparable run (if the signal persists, revert).

Attribution and license details are in [NOTICE.md](NOTICE.md).
