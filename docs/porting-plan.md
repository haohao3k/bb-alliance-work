# Porting Plan: `alliance-work` `v0.2.9` → `bb` `0.50.1`

## 1. Reference Baseline & `0.50.1` Boundary

- **Source:** `alliance-work` (`v0.2.9`, 316 tracked files).
- **Target Platform:** `get-bb/bb` (`0.50.1`, tag `desktop-v0.50.1`, `@get-bb/plugin-sdk@0.6.157`).
- **Target Repository:** `bb-alliance-work` (`bb-plugin-alliance-work`, pluginId `alliance-work`).
- **Design Principle:** Code is the documentation (`Law 12`). Keep the plugin minimal and native-first; let `bb` own execution, isolation, messaging, auth, and host transport.

### `desktop-v0.50.1` vs `main` API Boundaries

All `bb-alliance-work` server, app, and policy code targets `desktop-v0.50.1` (`@get-bb/plugin-sdk@0.6.157`), not post-`0.50.1` `main`:

| Surface                         | `desktop-v0.50.1` (`0.6.157`)                                                                                                                                                                                                                                                                       | Post-`0.50.1` `main` (Excluded)                                  |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Bundled plugin registry         | **48** (`41` builtin + `7` official, includes `bb--connect-next`)                                                                                                                                                                                                                                   | 49 (removes `connect-next`, adds `server-switcher`, `tailscale`) |
| Thread side tab slot            | `app.slots.experimental_tab({ context: { kind: "thread" }, ... })`                                                                                                                                                                                                                                  | `threadPanel`                                                    |
| Hooks (`bb.experimental_hooks`) | `"message.dispatch"` only                                                                                                                                                                                                                                                                           | `thread.delete_finalize`                                         |
| Events (`bb.events.on`)         | `thread.{created,active,idle,failed,archived,unarchived,deleted}`, `interaction.pending`, `message.{queued,dispatched,cancelled}`, `turn.failed`, `experimental_thread.{events,parentChanged,read}`, `experimental_terminal.input`, `experimental_environment.removed`, `experimental_host.deleted` | `experimental_thread.settled`                                    |
| Push notification settings      | `mobileEnabled`, `webEnabled`, `desktopEnabled`, `defaultLevel`, `childLevel`, `expoPushUrl`                                                                                                                                                                                                        | `activeDeviceFirst`                                              |

---

## 2. Capability Mapping (`v0.2.9` → `bb` `0.50.1`)

| `v0.2.9` Capability & Source                                                                                  | Target (`bb` Native vs `bb-alliance-work`)                | Mechanism in `bb` `0.50.1`                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin entry (`paseo-plugin.json`, `index.server.ts`, `index.client.tsx`)                                     | `bb-alliance-work` plugin                                 | `package.json` `"bb"` manifest (`server`, `app`, `skills`), `src/server/index.ts` (`BbPluginApi`), `src/app.tsx` (`definePluginApp`), compiled with `bb plugin build`.                                                                         |
| Room & member durable state (`server/store.ts`, `rooms.sqlite`)                                               | `bb-alliance-work` store (`src/server/store.ts`)          | `bb.storage.database()` + `bb.storage.migrate()` for `rooms`, `members`, `obligations`, `evidence`, `alerts`, `wakes`.                                                                                                                         |
| Agent spawn, lifecycle, worktrees (`create_agent`, `create_workspace`, `archive_agent`)                       | **Native `bb`**                                           | `bb thread spawn --project --new-environment worktree --parent-self --lifecycle-owner-thread` or `bb.sdk.threads.spawn` + `environment-git-worktree`.                                                                                          |
| Inter-thread messaging & child handbacks (`send_agent_prompt`, `native-notice.ts`)                            | **Native `bb`**                                           | `bb thread tell` (attributed via `BB_THREAD_ID`) + `bb` coalesced `[bb system]` parent notifications + `bb thread queue`.                                                                                                                      |
| Blocking wait & status inspection (`wait.mjs`, `get_agent_activity`, `get_agent_status`)                      | **Native `bb`**                                           | Native `bb thread wait`, `bb thread output`, `bb thread log`, `bb thread show`, `bb thread list`, `bb thread interactions`.                                                                                                                    |
| SLP 3-layer prompts & 5 roles (`room/policies/*`, `room/roles/*`, `model-routing.md`, `scripts/profiles.mjs`) | `prompts/*` + `src/shared/slp.ts` + `bb.agents.configure` | `bb.agents.configure` reads thread `pluginMetadata.role` (+ repo lessons excerpt) and injects exact 3-layer SLP instructions within role word budgets.                                                                                         |
| Bundled skills (`room/skills.json`, `room/skills/*`)                                                          | `skills/<name>/SKILL.md` + `bb.agents.configure`          | Package `"skills": ["skills"]`; `bb.agents.configure` filters active role skills (`alliance-test-audit`, `alliance-blast-radius`, `alliance-friction`).                                                                                        |
| Role authority & worktree guardrails (`server/role-gate.ts`, `server/native-gate.ts`)                         | `src/server/role-gate.ts`                                 | `bb.experimental_hooks.on("message.dispatch")` + `bb.events.on("thread.created")`: enforces Supervisor creates 0 agents and requires isolated worktrees for >=2 concurrent writable `lead`/`peer` threads on the same checkout.                |
| Deterministic Observer (`server/lane-observers.ts`)                                                           | `src/server/observer.ts` + `bb.sdk.threads`               | Selects non-archived available `supervisor` threads excluding `decisionChain`; coalesces anomalies into idle digest wakes via `bb.sdk.threads.send`.                                                                                           |
| Deterministic Watcher (`server/lane-watcher.ts`, `autonomy.ts`, `liveness.ts`)                                | `src/server/watcher.ts`                                   | `bb.events.on` (`thread.*`, `interaction.pending`, `turn.failed`) + `bb.background.schedule` sweep for quiescent deadlocks (`10m`), approval timeouts (`5m`), stalls (`45m`), and alert state.                                                 |
| Deterministic Monitor UI (`shared/monitor.ts`, `client/{rooms,alerts}.tsx`)                                   | `src/shared/monitor.ts` + `src/app.tsx`                   | `navPanel` (Alliance Rooms/Obligations/Fleet board), `experimental_tab` (`context: "thread"`, Monitor & Evidence view), `experimental_threadRowMetadata`, `experimental_threadHeaderRow`, backed by `bb.rpc.register` + `bb.realtime.publish`. |
| Candidate evidence & acceptance (`server/evidence.mjs`, `integration.mjs`, `lifecycle.ts`)                    | `src/server/evidence.ts` + `bb.cli.register`              | `bb alliance verify / accept / reject / close`: streaming SHA-256 + Git `HEAD`/`--base` candidate binding (`report.json`) + `authorizeDecision` anti-self-accept gate.                                                                         |
| Open obligations (`server/obligations.ts`, `shared/obligations.ts`)                                           | `src/server/store.ts` + `bb.cli.register`                 | `bb alliance obligations`: CAS-revision tracker (`open / fulfilled / handed_off / canceled`) with regular-file evidence checks.                                                                                                                |
| Multi-device coordination (`scripts/fleet.mjs`, `deploy.mjs`)                                                 | **Native `bb` fleet** + `src/shared/fleet.ts`             | `bb machine`, `bb thread spawn --machine`, `bb terminal run --machine`, `bb file`, plus thin alias/readiness CLI `bb alliance fleet` querying `bb.sdk.hosts.list()`.                                                                           |
| Toolchain & verification (`biome.json`, `vitest`, `tsc`)                                                      | `oxlint` + `oxfmt` + `tsc` + `vitest` + `bb plugin`       | `oxlint` (`bb/no-comments`), `oxfmt`, `tsc --noEmit`, `vitest`, `bb plugin types --check`, `bb plugin build`, `@get-bb/plugin-sdk/testing`.                                                                                                    |

---

## 3. Omitted `v0.2.9` Features

The following `v0.2.9` subsystems (~60% of the Paseo codebase) are intentionally **not ported** because `bb` `0.50.1` owns them natively or they are unnecessary:

1. **Custom MCP Server & Tool Filtering (`shared/role-tools.mjs`, `server/scoped-mcp.mjs`, `server/mcp-tool-filter.mjs`):** `bb` owns native thread/environment/terminal tools and `bb` CLI (`R1/R2`). Provider-native subagents are disabled via `provider-claude-code.subagentsDisabled = true` and `provider-codex.subagentsDisabled = true`.
2. **Custom Inter-Agent Transport & Wake Markers (`server/native-notice.ts`, `server/wake-markers.mjs`, marker transport in `wakeups.ts`):** Replaced by native `bb thread tell` (`BB_THREAD_ID`), `[bb system]` parent-child coalesced notices, and `bb thread queue`.
3. **Isolated Per-Role Homes & Profile Generators (`scripts/{profiles,prepare,launch,executables,codex-discovery,native-skill-discovery,scoped-mcp*,setup-personal-claude,update-bundled-skill-catalog,hq-workspace}.mjs`, `server/{profile-*,project-skills,bundled-skills,skill-*}.mjs`, `room/hq-workspace/*`):** `bb` manages host daemons, workspaces, worktrees, `.bb/AGENTS.md`, and plugin skills natively.
4. **Auth, Account Pools, OAuth Refresh & Passphrase Gate (`server/{account-*,claude-*,codex-*,quota-readers,open-accounts,provider-signin}.*`, `client/{account-*,pool-editor}.tsx`, `scripts/{auth,claude-accounts-cli,passphrase-cli}.mjs`):** `bb` owns provider CLI authentication and transient retry (`provider-retry`).
5. **Claude Usage Polling & Custom Cost Reports (`server/{claude-usage*,usage-*}.*`, `scripts/usage-cli.mjs`):** Replaced natively by `bb--provider-usage` (`bb settings usage`).
6. **Devin ACP & Pi Shims (`scripts/{devin-*,pi-*,context-policy}.*`, `scripts/pty-run.py`):** Replaced natively by `provider-acp` (`acp-devin`, `acp-cursor`) and `provider-pi`.
7. **Mixed-Version SQLite Compat, Custom Installer, Maintenance Hold & Release GC (`server/{store-compat,maintenance-*,disk-health}.mjs`, `install.sh`, `scripts/{install,deploy,maintenance,task-maintenance*,paseo*,release*,distribution,rollback-compat,work-safety}.mjs`):** Replaced by native `bb plugin install|update|reload|enable|disable|remove` and `bb update`.

---

## 4. `bb` `0.50.1` Plugin Enable/Disable Matrix (`48` Bundled Plugins)

Machine-readable policy lives in `config/bb-plugins.json`. Source of truth: `desktop-v0.50.1:apps/server/src/services/plugins/builtin-registry.ts` (**41 `BUILTIN_PLUGINS`** + **7 `OFFICIAL_PLUGINS`** = **48**).

### A. Built-in Plugins (`41`)

| #   | `pluginId`                       | Name                             | `0.50.1` Default | Decision  | Rationale                                                                                                                                                 |
| --- | -------------------------------- | -------------------------------- | ---------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `bb--storage-retention`          | `storage-retention`              | `false`          | `disable` | Avoids unexpected archival/deletion of Alliance room threads and evidence.                                                                                |
| 2   | `bb-guide`                       | `bb-guide`                       | `true`           | `disable` | Injects default guide skills and intro text, bloating SLP prompt budgets and competing with Alliance role skills.                                         |
| 3   | `account-pool`                   | `account-pool`                   | `false`          | `disable` | Multi-account pool proxy is unneeded under simplified native provider auth.                                                                               |
| 4   | `ask-user-question`              | `ask-user-question`              | `false`          | `disable` | Autonomous Peer/Lead/Lens threads should not block on non-native interactive question cards.                                                              |
| 5   | `automations`                    | `automations`                    | `true`           | `disable` | Watcher and Observer use `bb.background.schedule` directly without duplicate cron agent triggers.                                                         |
| 6   | `bb-account`                     | `bb-account`                     | `true`           | `disable` | Unneeded when operating over private Tailscale HTTPS (toggle `enable` with `connect` if `getbb.app`/mobile access is used).                               |
| 7   | `bb-ai`                          | `bb-ai`                          | `true`           | `disable` | Cloud title/commit/voice helpers add unnecessary external AI calls outside role lanes.                                                                    |
| 8   | `connect`                        | `connect`                        | `true`           | `disable` | Fleet coordinates over private Tailscale HTTPS; disabling prevents unintended `getbb.app` exposure (enable with `bb-account` if mobile access is needed). |
| 9   | `bb--connect-next`               | `connect-next`                   | `false`          | `disable` | Beta Fly gate tunnel is unneeded over Tailscale.                                                                                                          |
| 10  | `environment-project-checkout`   | `environment-project-checkout`   | `true`           | `enable`  | Required to run HQ, Lead, and single-writer Peer threads in a project checkout on any enrolled machine.                                                   |
| 11  | `environment-git-worktree`       | `environment-git-worktree`       | `true`           | `enable`  | Required to isolate concurrent writable Peers in managed git worktrees.                                                                                   |
| 12  | `environment-personal-workspace` | `environment-personal-workspace` | `true`           | `enable`  | Supports projectless HQ coordination and scratch threads.                                                                                                 |
| 13  | `custom-instructions`            | `custom-instructions`            | `true`           | `enable`  | Retained for optional host-wide operator policy while Alliance SLP controls per-role instructions.                                                        |
| 14  | `plugin-api-tester`              | `plugin-api-tester`              | `false`          | `disable` | SDK dev workbench unneeded in daily operations.                                                                                                           |
| 15  | `inline-vis`                     | `inline-vis`                     | `true`           | `disable` | Inline HTML visualization rendering adds prompt and UI overhead unneeded for lean orchestration.                                                          |
| 16  | `monaco-editor`                  | `monaco-editor`                  | `false`          | `disable` | Heavyweight in-app editor unneeded; read-only preview suffices.                                                                                           |
| 17  | `pdf-preview`                    | `pdf-preview`                    | `true`           | `disable` | PDF preview unneeded for code/engineering orchestration rooms.                                                                                            |
| 18  | `provider-codex`                 | `provider-codex`                 | `true`           | `enable`  | Primary Codex/GPT provider across all 4 machines (`subagentsDisabled: true`, `memoryEnabled: false`).                                                     |
| 19  | `provider-claude-code`           | `provider-claude-code`           | `true`           | `enable`  | Primary Claude Code provider across all 4 machines (`subagentsDisabled: true`, `workflowsDisabled: true`, `memoryEnabled: false`).                        |
| 20  | `provider-pi`                    | `provider-pi`                    | `true`           | `enable`  | Economical Pi provider ready across all 4 machines for fast bounded tasks.                                                                                |
| 21  | `bb--provider-usage`             | `provider-usage`                 | `true`           | `enable`  | Native provider quota/usage visibility replacing `v0.2.9` usage polling.                                                                                  |
| 22  | `provider-acp`                   | `provider-acp`                   | `true`           | `enable`  | Native ACP support (`acp-cursor`, `acp-devin`), replacing custom shims.                                                                                   |
| 23  | `keep-awake`                     | `keep-awake`                     | `true`           | `enable`  | Prevents macOS hosts from sleeping during long turns.                                                                                                     |
| 24  | `plugin-api-docs`                | `plugin-api-docs`                | `false`          | `disable` | Plugin API reference browser unneeded in daily runtime.                                                                                                   |
| 25  | `provider-retry`                 | `provider-retry`                 | `true`           | `enable`  | Native transient error and quota-reset retry replacing custom backoff loops.                                                                              |
| 26  | `push-notifications`             | `push-notifications`             | `true`           | `enable`  | Notifies the Human when a thread requires input or `needsHuman` escalation fires.                                                                         |
| 27  | `bb--git`                        | `git`                            | `true`           | `enable`  | Native git status and diff views for Lead and HQ primary-source review.                                                                                   |
| 28  | `bb--github-pr-status`           | `github-pr-status`               | `true`           | `disable` | Composer PR banner adds unnecessary UI overhead for local multi-machine orchestration.                                                                    |
| 29  | `secrets`                        | `secrets`                        | `true`           | `enable`  | Native secret prompting and dotenv handling without custom credential stores.                                                                             |
| 30  | `drafts`                         | `drafts`                         | `true`           | `disable` | Composer draft-as-queued-message hook is unnecessary for structured role delegation.                                                                      |
| 31  | `thread-list`                    | `thread-list`                    | `true`           | `enable`  | Core sidebar thread hierarchy displaying parent-child threads and Alliance role badges.                                                                   |
| 32  | `navigation`                     | `navigation`                     | `true`           | `enable`  | Core sidebar navigation hosting the Alliance Work `navPanel`.                                                                                             |
| 33  | `bb--prompt-library`             | `prompt-library`                 | `false`          | `disable` | Saved prompt snippets are redundant with SLP role files and bundled skills.                                                                               |
| 34  | `bb--mcp`                        | `mcp`                            | `false`          | `disable` | Exposing `bb` over MCP conflicts with native `bb` CLI/SDK orchestration.                                                                                  |
| 35  | `scheduled-send`                 | `scheduled-send`                 | `true`           | `disable` | Composer send-later scheduling is unneeded for synchronous and event-driven coordination.                                                                 |
| 36  | `agent-annotations`              | `agent-annotations`              | `false`          | `disable` | Browser DOM annotation selector is unneeded.                                                                                                              |
| 37  | `concurrency-limit`              | `concurrency-limit`              | `true`           | `enable`  | Native global/per-host concurrency guard prevents overloading fleet machines.                                                                             |
| 38  | `side-chat`                      | `side-chat`                      | `true`           | `disable` | Hidden side-chat forks bypass structured Alliance assignment and decision lanes.                                                                          |
| 39  | `workflows`                      | `workflows`                      | `false`          | `disable` | QuickJS workflow DSL overlaps with Lead delegation and deterministic Watcher.                                                                             |
| 40  | `bb--composer`                   | `composer`                       | `true`           | `enable`  | Required core prompt composer UI.                                                                                                                         |
| 41  | `bb--github-star`                | `github-star`                    | `true`           | `disable` | Interactive star prompt adds unnecessary UI noise.                                                                                                        |

### B. Official Bundled Plugins (`7`)

| #   | `pluginId`                  | Name                        | `0.50.1` Default | Decision  | Rationale                                                                                                        |
| --- | --------------------------- | --------------------------- | ---------------- | --------- | ---------------------------------------------------------------------------------------------------------------- |
| 42  | `environment-modal-sandbox` | `environment-modal-sandbox` | `true`           | `disable` | Cloud Modal sandboxes are unneeded when executing on the 4-machine owned fleet.                                  |
| 43  | `browser-automation`        | `browser-automation`        | `false`          | `disable` | Headless browser automation is disabled by default unless explicitly required by a project.                      |
| 44  | `github`                    | `github`                    | `true`           | `disable` | GitHub UI browser is unnecessary; native `gh` CLI suffices when PR inspection is needed.                         |
| 45  | `simple-notes`              | `docs`                      | `true`           | `disable` | Separate Markdown notes vault conflicts with Law 12 ("code is the documentation").                               |
| 46  | `memory`                    | `memory`                    | `true`           | `disable` | Conflicts with Law 12 and bloats system prompts; durable lessons live in code, tests, or `.alliance/lessons.md`. |
| 47  | `tasks`                     | `tasks`                     | `true`           | `disable` | Generic task board duplicates Alliance room obligations, briefs, and acceptance gates.                           |
| 48  | `theme-preview`             | `theme-preview`             | `true`           | `disable` | Theme authoring tool is unneeded in daily operational runtime.                                                   |

**Totals:** **18 enabled** (`18` builtin, `0` official), **30 disabled** (`23` builtin, `7` official).

### C. Required Provider Settings

- **`provider-claude-code`:** `subagentsDisabled = true`, `workflowsDisabled = true`, `memoryEnabled = false`.
- **`provider-codex`:** `subagentsDisabled = true`, `memoryEnabled = false`.

---

## 5. SLP / SLWP / SLOP Role & Subsystem Mapping

### SLP 3-Layer Prompt Separation (`src/shared/slp.ts` + `bb.agents.configure`)

| Role         | Layer 1 (`agent-ownership` + `engineering-laws`) | Layer 2 (`operating-contract`) | Layer 3 (`owner-duties`) | Role & Routing Files                | Word Budget | Allowed Skills                                                      |
| ------------ | ------------------------------------------------ | ------------------------------ | ------------------------ | ----------------------------------- | ----------- | ------------------------------------------------------------------- |
| `lens`       | Yes                                              | No                             | No                       | `roles/lens.md`                     | `<= 1000`   | `alliance-test-audit`, `alliance-blast-radius`                      |
| `peer`       | Yes                                              | Yes                            | No                       | `roles/peer.md`                     | `<= 1200`   | `alliance-test-audit`, `alliance-blast-radius`                      |
| `supervisor` | Yes                                              | Yes                            | Yes                      | `roles/supervisor.md`               | `<= 1450`   | `alliance-friction`                                                 |
| `lead`       | Yes                                              | Yes                            | Yes                      | `roles/lead.md`, `model-routing.md` | `<= 1800`   | `alliance-test-audit`, `alliance-blast-radius`, `alliance-friction` |
| `hq`         | Yes                                              | Yes                            | Yes                      | `roles/hq.md`, `model-routing.md`   | `<= 1800`   | `alliance-friction`, `alliance-test-audit`, `alliance-blast-radius` |

### SLWP & SLOP Deterministic Subsystems

- **Watcher (`src/server/watcher.ts`):** Subscribes to `bb.events.on` (`thread.{created,active,idle,failed,archived,deleted}`, `interaction.pending`, `turn.failed`) and `bb.background.schedule` to detect quiescent room deadlocks (`10m`), pending-approval timeouts (`5m`), long-running stalls (`45m`), and alert state. Zero LLM polling.
- **Observer (`src/server/observer.ts`):** Selects non-archived available `supervisor` threads excluding `decisionChain(store, member.id)`, coalesces anomalies into digest wakes (`10m`), and dispatches idle-only notices via `bb.sdk.threads.send`.
- **Monitor (`src/shared/monitor.ts` + `src/app.tsx`):** Pure status projection (`Working | Starting | Idle | Permission | Error | Archived | Unavailable`) rendered in `navPanel` (Alliance Rooms/Obligations/Fleet), `experimental_tab` (`context: "thread"`), `experimental_threadRowMetadata`, and `experimental_threadHeaderRow`.

---

## 6. Multi-Device Fleet Mapping

| Fleet Alias    | `bb` Machine Name | Example Tailscale Hostname         | Role in Fleet               | Expected Providers                         |
| -------------- | ----------------- | ---------------------------------- | --------------------------- | ------------------------------------------ |
| `hub`          | `hub-linux`       | `hub.tailnet.example.net`          | Hub `bb` server + Linux     | `codex`, `claude-code`, `pi`               |
| `macos-worker` | `macos-mini`      | `macos-mini.tailnet.example.net`   | macOS enrolled worker       | `codex`, `claude-code`, `pi`               |
| `linux-worker` | `linux-worker`    | `linux-worker.tailnet.example.net` | Linux enrolled worker       | `codex`, `claude-code`, `pi`               |
| `laptop`       | `macos-laptop`    | `laptop.tailnet.example.net`       | Local macOS driver / worker | `codex`, `claude-code`, `pi`, `acp-cursor` |

All multi-device delegation uses native `bb` (`bb machine list`, `bb thread spawn --machine <name>`, `bb terminal run --machine <name>`, `bb file`), backed by thin alias resolution in `src/shared/fleet.ts` and optional local `fleetConfigPath` override.
