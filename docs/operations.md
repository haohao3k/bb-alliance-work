# Alliance Work Operations (`bb` `0.50.1`)

## 1. Plugin Hygiene (`bb alliance configure`)

`config/bb-plugins.json` declares explicit `enable` (18) / `disable` (30) decisions across all 48 `bb` `0.50.1` bundled plugins and disables provider-native subagents and auto-memory (`provider-claude-code.subagentsDisabled = true`, `workflowsDisabled = true`, `memoryEnabled = false`; `provider-codex.subagentsDisabled = true`, `memoryEnabled = false`).

- Audit drift without mutating: `bb alliance configure`
- Apply policy and provider settings: `bb alliance configure --apply`

Note: `bb-account` and `connect` default to `disable` because the fleet runs over private Tailscale HTTPS. Enable both only if `getbb.app` or mobile relay access is needed.

## 2. Room & Thread Lifecycle

1. **Create or join a room:** `bb alliance room create --cwd /abs/repo --project <projectId>`
2. **Spawn roles:** `bb alliance spawn --role lead --project <id> --prompt "..."` (partition concurrent writable Peers by **domain/outcome** in isolated `--worktree` checkouts—never artificial file fences; `bb` enforces worktree isolation in the `message.dispatch` hook, and the Lead resolves cross-worktree merge conflicts at integration).
3. **Message without interrupting:** use `bb alliance tell <id> (--file <path> | <msg...>)` (queues behind active turns by default, reads `--file` cross-host via `bb.sdk.files.read`, rejects bare `-` stdin traps; pass `--steer` only when intervening in active harm or an infinite loop). For long Peer slices, HQ or Lead can opt into `bb alliance heartbeat --every 15` (AFK-safe: defaults to 2h / max 4 ticks, wakes only while idle with at least one active non-approval-blocked child, and auto-stops when 0 active children remain or when waiting on Human; turn off early with `bb alliance heartbeat off`).
4. **Verify & hand back:** Peers run `bb alliance verify --base <sha> --scenario <name> -- <cmd...>` and `bb alliance handback --phase review --reason "..."`.
5. **Decide:** responsible owner chain (Lead/HQ) or Human runs `bb alliance accept --thread <id> --report /abs/report.json` (add `--product` for runtime HQ acceptance), `bb alliance reject --thread <id> --reason "..." --rework`, or `bb alliance close --thread <id> --reason "..."`. Never self-accept.

## 3. Deterministic Watcher, Observer & Monitor

- **Watcher:** subscribes to `bb.events.on` (`thread.*`, `interaction.pending`, `turn.failed`) and runs scheduled sweeps (`* * * * *` + 30s service loop) to detect Supervisor degradation, approval timeouts (`5m`), active turn stalls (`45m`), and quiescent deadlocks (`10m` -> bounded `1 -> 2 -> 3` reminders -> `needsHuman` with 0 further prompts).
- **Observer:** coalesces lane anomalies into `10m` digest wakes for available room Supervisors outside the member's `decisionChain`, delivered via `bb.sdk.threads.send(..., mode: "queue-if-active")` only when idle.
- **Monitor:** native UI in `navPanel` ("Alliance Work"), thread `Monitor` tab, sidebar role badges, and thread alert header banners.

## 4. Multi-Device Fleet

`config/fleet.example.json` defines sample multi-machine aliases (`hub`, `macos-worker`, `linux-worker`, `laptop`). To use your own private host topology without modifying tracked files, point the `fleetConfigPath` plugin setting at a local JSON file matching `FleetConfigSchema` (any enrolled `bb` machine not listed in the config is also discovered automatically):

| Alias          | `bb` Machine Name | Example Tailscale Host             | Role & Expected Providers                                                |
| -------------- | ----------------- | ---------------------------------- | ------------------------------------------------------------------------ |
| `hub`          | `hub-linux`       | `hub.tailnet.example.net`          | Hub server + Linux compute (`codex`, `claude-code`, `pi`)                |
| `macos-worker` | `macos-mini`      | `macos-mini.tailnet.example.net`   | macOS worker (`codex`, `claude-code`, `pi`)                              |
| `linux-worker` | `linux-worker`    | `linux-worker.tailnet.example.net` | Linux worker (`codex`, `claude-code`, `pi`)                              |
| `laptop`       | `macos-laptop`    | `laptop.tailnet.example.net`       | Local macOS driver / worker (`codex`, `claude-code`, `pi`, `acp-cursor`) |

Notes:

- **Machine targeting (`--machine` / `--host`):** accepts an exact persistent host ID, enrolled machine name, or fleet alias. Exact host ID always wins; ambiguous machine names fail explicitly so commands never target the wrong host. Supports `linux`, `macos`, and `windows` machines.
- **Worktree & checkout resolution:** `bb alliance spawn --machine <target> --project <id>` passes `path: null` when `--cwd` is omitted so `bb` uses that machine's project source. `bb alliance spawn --worktree` without `--machine` resolves `hostId` from `parentMember.hostId` → parent thread environment → `project.sources` (preferring `primaryHostId`, then default/connected persistent source) → `primaryHostId` → first connected persistent host, and fails explicitly if no host can be resolved.
- **Native remote `verify` & `accept` (`bb.host`):** `src/host/index.ts` ships automatically over `bb`'s daemon WebSockets to every connected machine. `bb alliance verify` on a remote member (or with `--machine <target>`) executes the command and captures the Git/input candidate digest on that machine via `bb.hosts.experimental_client`, then persists `report.json`, `command.log`, and `fingerprints.json` on the hub with `candidate.hostId` stamped. `bb alliance accept` verifies host binding, re-captures the remote candidate (and linked worktree identity when needed) on that machine, and checks remote `--artifact` digests via `bb.sdk.files.read`.
- **Cross-host evidence & lessons (`bb.sdk.files`):** `member owner --evidence` and `obligations observe|handoff|fulfill|cancel --evidence` read remote regular files via `bb.sdk.files.read` (using `--machine`, invoking thread's host, or hub evidence path). Remote `.alliance/lessons.md` files are prefetched via `bb.sdk.files.read` and cached per `(hostId, cwd)` so `bb.agents.configure` never reads hub disk for remote workspaces.

Daily checks:

```bash
bb machine list
bb alliance fleet
bb alliance spawn --role peer --project <id> --machine macos-worker --worktree --prompt "..."
bb alliance verify --thread <remote-thread-id> --scenario build -- npm test
bb alliance accept --thread <remote-thread-id>
bb terminal run --machine hub --cwd /path/to/repo -- npm test
```

If a machine is disconnected, treat its status as unknown and never assume remote execution succeeded without `bb thread wait` / `bb terminal run` / `bb alliance verify`.
