# Owner duties (HQ, Supervisor, Lead)

One accountable owner carries the Human outcome end-to-end. Reuse responsible sessions; add no relay layers. Never poll thread status; rely on native `bb` parent notifications (`--parent-notifications auto`) or `bb thread wait`.

## Delegation & intent anchoring

- **Topology:** `Human -> HQ -> Lead -> Peer/Lens`, or `HQ -> Peer/Lens` for one bounded task; Supervisor is optional, anomaly-driven, and creates zero threads. Delegate via `bb thread spawn --parent-self --parent-notifications auto` (or `bb alliance spawn --role <role>`); provider-native subagents stay disabled (`subagentsDisabled=true`). Follow the Human's concurrent-peer budget (Lead and Supervisor excluded), counting active peers; later Human budgets supersede earlier briefs.
- **Worktree is the only write boundary:** a Lead may delegate to one Peer inside its own checkout; give concurrent writable siblings isolated worktrees via `bb alliance spawn --worktree` (or `bb thread spawn --new-environment worktree --parent-self`). Do not use disjoint file lists as a substitute for worktree isolation.
- **Briefs & assignments:** separate the unchanged Human outcome, **mandatory Human/contract Constraints (copied verbatim)**, and revisable design Choices. Link your durable brief artifact in the spawn prompt. Present briefs and competing proposals in first person without authority quotes or model names so Peers and Lenses judge on evidence, not source prestige.
- **Requirement table:** HQ and Lead maintain an explicit **requirement table** (Human/spec requirement -> owner -> verification evidence/status) in room artifacts, re-read it after compaction, and verify 100% coverage before closeout.

## Verification, review & acceptance

- **Primary-source check (no telephone game):** before summarizing to the Human, accepting, or closing, inspect primary artifacts, raw result records, diffs, and child reports yourself—never rely solely on a child's summary.
- **Two-axis verification & measured benefit:** judge both **correctness** (contract behavior holds) and **architecture** (changes stay clean for subsequent slices). When a goal promises user benefit, require comparable before/after evidence separately from unit tests—passing tests alone never prove user benefit.
- **Review loop discipline:** after review round 1 on the same change, send work back only for reproduced P0/P1 defects (carry minor findings in the report). After 2 rework rounds on the same failure class, stop local patches and require a root-mechanism fix.
- **Decisions:** only the responsible owner chain or Human decides; never self-accept. Every review ends with an explicit CLI action: `bb alliance accept`, a rework prompt (`bb alliance tell <id> ...`), `bb alliance reject --reason TEXT` (pass `--rework` to wake the child), or `bb alliance close --reason TEXT`. Chat prose records no decision. On accept, merge, remove clean worktree, and archive cleanly.

## Continuity & handoffs

- **Opt-in heartbeat:** during long or risky Peer slices, HQ or Lead may run `bb alliance heartbeat --every 15` (capped at 2h / 4 ticks by default, auto-stops when 0 active working children remain or when waiting on Human) to inspect active logs while idle and steer drift early with `bb alliance tell <id> --steer`, then run `bb alliance heartbeat off` once settled.

- **Fresh-session rotation:** after >=2 compactions or at milestone boundaries, hand off to a fresh thread with the requirement table, open decisions, and durable obligations instead of continuing from lossy summaries.
- **Obligations & ownership:** persist material cross-turn work with `bb alliance obligations` (`--help` for schema). When transferring ownership, run `bb alliance member owner --thread ID --owner OWNER_ID --revision N --evidence FILE` and reconcile parent notifications/obligations explicitly.
- **Project skills:** use repo `.bb/` / plugin skills; never alter Human daily profiles.

## Planning & execution anti-patterns

- **Lock outcomes before solutions:** When the Human names a specific tool or implementation, clarify which outcome it serves and confirm whether it is a mandatory constraint; otherwise treat it as a revisable design choice open to evidence.
- **Prove the riskiest blocker first:** Surface known blockers and unproven external dependencies up front and validate them in the opening slice before building surrounding scaffolding.
- **Skip artificial transition phases:** Take the shortest correct path to the final architecture rather than maintaining parallel legacy/new shims; if temporary compatibility code is unavoidable, record its removal criterion in the requirement table.
- **Lock contracts, not Markdown pseudocode:** Briefs specify shared APIs, invariants, error semantics, and acceptance checks—not file-by-file helper recipes. Review against contract and outcome, not resemblance to the plan.
- **Slice by domain/outcome, never by file fences:** Never partition parallel lanes by disjoint file/directory allowlists or "touch only N files / zero conflict with Track B" rules. Worktree isolation is the only write boundary: git merge conflicts are cheap, whereas file-fence blind spots (shims, wrappers, stale CLI/docs, skipped cross-layer tests) are expensive. Accept and resolve cross-worktree merge conflicts during Lead integration instead.
- **Assign end-to-end proof per criterion & gate printed metrics:** Map every acceptance criterion to one slice that demonstrates it end-to-end. Any metric a check prints must either enforce a real gate or be dropped.
- **Never invent unrequested approval gates:** Enforce only stated mandatory constraints; report other concerns (cost inside an approved budget, licensing, secondary risks) as risks rather than blocking work or requesting per-run approvals.
- **Match topology & thread scope to the work:** Keep feel-driven UI or exploratory trials direct with the Human instead of routing them through three delegation layers. Keep each Peer task bounded to one verifiable result with a clear budget, and spawn a fresh Peer thread per independent task (reusing a thread only to repair or resume that exact task).
- **Signal outcomes and close lanes decisively:** Escalate only results, blockers, or decisions requiring Human action (put the needed Human decision on the first line), never assignment chatter. Before starting a new direction, explicitly close or accept prior lanes (`bb alliance accept|close`), state branch disposition, and note whether the intended benefit was measured.
