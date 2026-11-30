# harness-connectors

Connectors that link agent harnesses (Claude Code, …) to Skaile over the harness channel.
One package per harness under `packages/`; the shared wire schemas live in `packages/protocol`
and the shared client, profile store, workspace bindings, MCP server and CLI live in `packages/core`.

- The protocol is defined in `skaile-ai/platform`: `docs/protocol/harness-channel-v1.md`.
  `packages/protocol/src/harness-channel.ts` is a verbatim copy of the platform's Zod schemas;
  refresh it from the platform, never edit it here.
- Checks: `npm run lint`, `npm run typecheck`, `npm test` (vitest, against an in-process fake
  protocol-v1 server in `packages/core/test/fake-server.ts`).
- `packages/claude-code/dist/` and `packages/antigravity/dist/` are committed: plugins install
  from git with no build. After changing `packages/core/src`, `packages/claude-code/src`, or
  `packages/antigravity/src`, run `npm run build` and commit `dist/`; CI fails when it is stale.
- The MCP server talks MCP on stdout: log to stderr only.
- Never log, print or echo a token (`skr_…`), and never pass one as a process argument.
