# Alliance Work Operations (`bb` `0.50.1`)

## 1. Plugin Hygiene (`bb alliance configure`)

`config/bb-plugins.json` declares explicit `enable` (18) / `disable` (30) decisions across all 48 `bb` `0.50.1` bundled plugins and disables provider-native subagents and auto-memory (`provider-claude-code.subagentsDisabled = true`, `workflowsDisabled = true`, `memoryEnabled = false`; `provider-codex.subagentsDisabled = true`, `memoryEnabled = false`).

- Audit drift without mutating: `bb alliance configure`
- Apply policy and provider settings: `bb alliance configure --apply`

Note: `bb-account` and `connect` default to `disable` because the fleet runs over private Tailscale HTTPS. Enable both only if `getbb.app` or mobile relay access is needed.

## 2. Room & Thread Lifecycle

1. **Create or join a room:** `bb alliance room create --cwd /abs/repo --project <projectId>`
2. **Spawn roles:** `bb alliance spawn --role lead --project <id> --prompt "..."` (or `--worktree` for concurrent writable Peers; `bb` also enforces worktree isolation in the `message.dispatch` hook).
3. **Message without interrupting:** always pass `bb thread tell <id> --mode queue "..."` unless intervening in active harm or an infinite loop (raw `bb thread tell` defaults to `--mode steer`).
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

- `bb alliance spawn --machine <alias> --project <id>` omits caller `cwd` so `bb` resolves the project's checkout on the target machine (add `--worktree` for isolated worktrees).
- `bb alliance` CLI/RPC handlers, `.alliance/lessons.md` reads, and `bb alliance verify`/`accept` execute on the hub server; verify remote checkouts with `bb terminal run --machine <alias> --cwd <path> -- <cmd>`.

Daily checks:

```bash
bb machine list
bb alliance fleet
bb alliance spawn --role peer --project <id> --machine macos-worker --worktree --prompt "..."
bb terminal run --machine hub --cwd /path/to/repo -- npm test
```

If a machine is disconnected, treat its status as unknown and never assume remote execution succeeded without `bb thread wait` / `bb terminal run` / `bb alliance verify`.
