# @orkestrate/codemode — repo rules

## Runtime
- Bun >= 1.4 + TypeScript. `bun test` is the verification gate.
- No ambient I/O in the sandbox: worker code reaches downstream MCP tools
  only through the `mcp.*` host namespace. No `process`, `Bun`, `require`,
  `fetch`, `eval`, `Function`, socket, or filesystem access inside `worker.ts`.

## Secrets & Trust
- Zero secrets in Worker: never pass env values, headers, or resolved
  credentials to the sandbox worker. Placeholder expansion (`{env:VAR}`,
  `${VAR}`, `{file:<path>}`) happens strictly in memory on the host at
  downstream connect time (`resolveEnvPlaceholders` in `src/config.ts`).
- Never log, print, or persist resolved secrets or raw API keys/headers.
  Auth/trust/HTTP token files are written with `0o600` permissions.
  Disk caches keep structural types only (key names + JSON types), never
  raw values. CLI summaries/benchmarks redact literal credential headers and
  sensitive URL query parameters.
- Project `./.codemode.json` files require explicit trust (`codemode trust`).

## Git
- Commit as `Pracurser <system1970@users.noreply.github.com>`.
- Do not push without a direct order.

## Verification
- After any source change: `bun test` and `bun run build` must pass cleanly.
- All Workers/sockets must close cleanly so `bun test` exits.
