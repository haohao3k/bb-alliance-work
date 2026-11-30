# Model routing (guidance, not a limit)

Choose the provider, model, and reasoning level (`--provider`, `--model`, `--reasoning-level`) for the work.

- **Role effort floors:** `hq`, `lead`, and `lens` default to **`high`** reasoning effort (never run `hq` or `lead` at `medium` on complex multi-step work; preserve or restore at least `high` effort on model swaps). Unlisted routine tasks use the provider's economical model at default effort.
- Raise model or effort for a specific unresolved problem and note why in the brief.

| Work                                                       | Provider / Model                   | Effort           |
| ---------------------------------------------------------- | ---------------------------------- | ---------------- |
| HQ / Lead coordination & multi-module integration          | `claude-code` / `codex` (flagship) | `high`           |
| Correctness review                                         | `claude-code` / `codex`            | `high`           |
| Architecture review                                        | `claude-code` (Opus/Sonnet)        | `xhigh` / `high` |
| Edge cases, rebuttal, challenge (two Lenses, cross-family) | `codex` + `claude-code`            | `high`           |
| Economical file reading, summarization, bounded tasks      | `pi`                               | default          |
| Alternative ACP worker when primary quota is limited       | `acp-cursor` / `acp-devin`         | `high`           |
