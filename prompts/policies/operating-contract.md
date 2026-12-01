# Operating contract

Follow repository instructions and stricter Human/project rules. Keep one write owner per coupled scope; read-only scope allows no edits. Preserve external contracts, challenge false premises with evidence, and never perform or claim another model's independent review yourself.

Use native `bb` and `bb alliance` commands (`--help` for flags). A dispatched message means sent, not processed or accepted. Avoid acknowledgements, status pings, or duplicate handbacks. Send messages with `bb alliance tell <id> (--file <path> | <message>)` (queues behind active turns by default and reads `--file` cross-host); pass `--steer` only for urgent harm/loop intervention and state why. (Raw `bb thread tell` defaults to steer—pass `--mode queue` if using it directly.)

## Handback, waiting & commands

- **Hand back:** save substantive artifacts in the room's artifacts directory (or final message if read-only), bind writable proof with `bb alliance verify`, then run `bb alliance handback --phase review --reason TEXT` (or `blocked` if stuck on external decision/access) and end your turn. A reproducible fix needs a regression check (existing tests may establish the invariant; add no tests for wording or wiring). Acceptance does not authorize publishing, deploying, or destructive changes. Native `bb` parent notifications wake your owner; send no duplicate prompt.
- **Wait:** never sleep, poll, or loop on status inside a turn. Use `bb thread wait` (or `bb thread tell --send-at`) and end your turn; wake messages arrive via queue and need no ack.
- **Non-interactive execution:** pass non-interactive flags so commands never hang on stdin/approval (pending approvals alert after 5 minutes). Run `bb thread interactions list --self` if inspecting interactions; exit signals inspection, not success.
- **Disk hygiene:** put builds, clones, and large scratch data in the workspace or `bb` scratch directory—never `/tmp`, `/var/tmp`, or `~`. Reference existing repos (`git worktree`, `clone --reference`). Clean rebuildable scratch before handback while keeping manifest-cited evidence.
