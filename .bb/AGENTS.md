# bb-alliance-work

`bb-alliance-work` is a native `bb` (`0.50.1`, `@get-bb/plugin-sdk@0.6.157`) plugin porting `alliance-work` (`v0.2.9`).

## Core Rules

- **Code is documents**: keep modules, skills, and docs lean and authoritative. Do not add code comments unless they are semantic directives (`oxlint` enforces `bb/no-comments`).
- **Native-first**: use `bb` threads (`bb thread spawn/tell/wait`), `environment-git-worktree`, `bb.sdk`, `bb.agents.configure`, `bb.events.on`, `bb.background`, and `bb machine` directly. Do not add custom MCP servers or duplicate messaging transports.
- **Public SDK only**: plugin sources may import only `@get-bb/plugin-sdk` (and `/app` or `/testing*` in tests), `zod`, `node:*`, `react`, and local relative modules. Never import `@bb/*` internals.
- **Target `bb` `0.50.1`**: adhere strictly to `desktop-v0.50.1` (`experimental_tab`, `"message.dispatch"` hook, 48 bundled plugins).

## Verification

Run `npm run check` (`lint`, `format:check`, `typecheck`, `test`, `types:check`, `build`).
