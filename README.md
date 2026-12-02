# bb-alliance-work

Lean SLP/SLWP/SLOP multi-agent orchestration plugin for `bb` (`0.50.1`, `@get-bb/plugin-sdk@0.6.157`).

`bb` owns providers, auth, isolated worktrees, thread execution, parent-child notifications, and multi-machine transport. `bb-alliance-work` adds structured role prompts (SLP), authority and concurrent-writer gates, deterministic Watcher/Observer/Monitor governance, candidate-bound `verify`/`accept`, durable CAS obligations, and a declarative `bb` plugin policy.

## Quickstart

```bash
npm ci
npm run check
bb plugin install /path/to/bb-alliance-work
bb alliance configure --apply
```

## Roles & SLP Layers

| Role         | SLP Layers                                                  | Authority                                                                                                      | Word Budget |
| ------------ | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------- |
| `hq`         | Ownership + Laws + Contract + Duties + HQ + Model Routing   | Portfolio framing, Lead/Supervisor/Peer/Lens spawn, product acceptance                                         | `<= 2300`   |
| `lead`       | Ownership + Laws + Contract + Duties + Lead + Model Routing | Repo framing, domain/worktree Peer/Lens spawn, conflict resolution, technical acceptance                       | `<= 2300`   |
| `supervisor` | Ownership + Laws + Contract + Duties + Supervisor           | Workflow/process maintainer (0 product code, 0 threads, never decides); audits rooms & upgrades skills/lessons | `<= 2150`   |
| `peer`       | Ownership + Laws + Contract + Peer                          | Delegated implementation & `verify`; creates 0 threads, never self-accepts                                     | `<= 1200`   |
| `lens`       | Ownership + Laws + Lens                                     | Independent read-only assessment; creates 0 threads, never edits code                                          | `<= 1000`   |

`bb.agents.configure` injects only the role's allowed bundled skills (`alliance-test-audit`, `alliance-blast-radius`, `alliance-friction`) and leaves non-Alliance threads untouched.

## Core Commands

- `bb alliance status [--json]`
- `bb alliance configure [--apply] [--json]`
- `bb alliance room create|list|close`
- `bb alliance spawn --role <role> --project <id> --prompt <text> [--machine <id|name|alias>] [--worktree]`
- `bb alliance tell <thread-id> (--file <path> | <message...>) [--machine <id|name|alias>] [--steer]`
- `bb alliance heartbeat (--every <min>=5 [--hours <1-8>] [--max-ticks <1-12>] | off | status)`
- `bb alliance handback --phase <review|blocked|waiting|active> --reason <text>`
- `bb alliance verify --scenario <name> [--machine <id|name|alias>] [--base <sha>] -- <command...>`
- `bb alliance accept|reject|close --thread <id> [--machine <id|name|alias>]`
- `bb alliance obligations list|add|observe|handoff|fulfill|cancel`
- `bb alliance fleet [--json]`

Multi-device execution is built on `bb`'s native `bb.host` daemon worker (`src/host/index.ts`), `bb.hosts.experimental_client`, `bb.sdk.files`, and `project.sources` host resolution so remote `spawn`, `verify`, `accept`, evidence checks, and `.alliance/lessons.md` work across Linux, macOS, and Windows machines.

See [`docs/operations.md`](docs/operations.md) for daily operations and multi-machine fleet setup, and [`docs/porting-plan.md`](docs/porting-plan.md) for the `v0.2.9` → `bb 0.50.1` architecture and 48-plugin policy matrix.
