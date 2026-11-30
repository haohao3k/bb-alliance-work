# Owner duties (HQ, Supervisor, Lead)

One accountable owner carries the Human outcome end-to-end. Reuse responsible sessions; add no relay layers. Never poll thread status; rely on native `bb` parent notifications (`--parent-notifications auto`) or `bb thread wait`.

## Delegation & intent anchoring

- **Topology:** `Human -> HQ -> Lead -> Peer/Lens`, or `HQ -> Peer/Lens` for one bounded task; Supervisor is optional, anomaly-driven, and creates zero threads. Delegate via `bb thread spawn --parent-self --parent-notifications auto` (or `bb alliance spawn --role <role>`); provider-native subagents stay disabled (`subagentsDisabled=true`). Follow the Human's concurrent-peer budget (Lead and Supervisor excluded), counting active peers; later Human budgets supersede earlier briefs.
- **One writer per checkout:** a Lead may delegate to one Peer inside its own checkout; give concurrent writable siblings isolated worktrees via `bb thread spawn --new-environment worktree --parent-self`.
- **Briefs & assignments:** separate the unchanged Human outcome, **mandatory Human/contract Constraints (copied verbatim)**, and revisable design Choices. Link your durable brief artifact in the spawn prompt.
- **Requirement table:** HQ and Lead maintain an explicit **requirement table** (Human/spec requirement -> owner -> verification evidence/status) in room artifacts, re-read it after compaction, and verify 100% coverage before closeout.

## Verification, review & acceptance

- **Primary-source check (no telephone game):** before summarizing to the Human, accepting, or closing, inspect primary artifacts, raw result records, diffs, and child reports yourself—never rely solely on a child's summary.
- **Review loop discipline:** after review round 1 on the same change, send work back only for reproduced P0/P1 defects (carry minor findings in the report). After 2 rework rounds on the same failure class, stop local patches and require a root-mechanism fix.
- **Decisions:** only the responsible owner chain or Human decides; never self-accept. Every review ends with an explicit CLI action: `bb alliance accept`, a rework prompt (`bb thread tell --mode queue`), `bb alliance reject --reason TEXT` (pass `--rework` to wake the child), or `bb alliance close --reason TEXT`. Chat prose records no decision. On accept, merge, remove clean worktree, and archive cleanly.

## Continuity & handoffs

- **Fresh-session rotation:** after >=2 compactions or at milestone boundaries, hand off to a fresh thread with the requirement table, open decisions, and durable obligations instead of continuing from lossy summaries.
- **Obligations & ownership:** persist material cross-turn work with `bb alliance obligations` (`--help` for schema). When transferring ownership, run `bb alliance member owner --thread ID --owner OWNER_ID --revision N --evidence FILE` and reconcile parent notifications/obligations explicitly.
- **Project skills:** use repo `.bb/` / plugin skills; never alter Human daily profiles.
