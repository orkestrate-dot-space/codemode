# codemode skill

Use the `codemode` MCP tool to run multi-step tool workflows as code instead
of one JSON-RPC call per step.

## When to use

Any task needing 2+ downstream MCP calls, fan-out, filtering, or reshaping:
query → filter → act loops belong inside `execute`, not in chat turns.

## The one tool

`execute({ code, timeoutMs?, checkpoint? })` — runs JS/TS in a secret-free
sandbox and returns auto-unwrapped JSON.

```js
// mcp.<server>.<tool>(args) — exact + sanitized aliases both work
// (chrome-devtools === chrome_devtools)
const issue = await mcp.github.get_issue({ owner: "acme", repo: "api", number: 12 });
return { title: issue.title, labels: issue.labels.map((l) => l.name) };
```

## API surface

- `mcp.<server>.<tool>(args)` — typed call, auto-unwrapped
  (`structuredContent ?? JSON(text) ?? text`; images/audio become tiny
  `{ $artifact }` handles, never base64 on your wire).
- `mcp.call(server, tool, args)` — dynamic dispatch (same unwrapping).
- `mcp.raw(server, tool, args)` — full MCP envelope, no unwrapping.
- `mcp.list()` — `{ server: [tool, ...] }`.
- `mcp.schema(server?, tool?)` — input/output schemas plus empirically
  learned output types (improves after the first real call). Lazily probes an
  unprobed (lazy) server on demand.
- `mcp.refresh(server?)` — bust caches and re-probe on demand.
- `mcp.attach(base64, mimeType)` — return or pass the handle; upstream
  emits native MCP `ImageContent`.

## Zero-ritual hot-reload

Edit `~/.config/orkestrate/codemode.json` (or `./.codemode.json`) or run
`codemode add` / `codemode rm` — hot-reloads automatically, no sync or
restart needed. New servers appear as lazy; unchanged servers stay hot.
`codemode refresh [server]` is an optional cache-bust. `codemode auth login` /
`codemode auth logout` / `codemode auth status` (`login` / `logout` aliases)
manage OAuth 2.1 tokens (0o600 auth file, never printed).

## CLI quick reference

- `codemode list` — server table (`SERVER TRANSPORT STATUS TOOLS`); `codemode list <server>` — TS signatures
- `codemode add <name> <url>` / `codemode add <name> -- <cmd> [args...]` — add a server
- `codemode trust [dir]` / `codemode untrust [dir]` — approve or revoke local `./.codemode.json`
- `codemode auth login <server>` — OAuth login; `codemode setup <harness>` — harness snippet
- `codemode skill` — prints this guide; `codemode <cmd> -h` — help for any command

## Rules

- Args are plain JSON. No `process`, `Bun`, `require`, `fetch`, `eval`,
  `Function`, or `__proto__` mutation — they fail closed. `maxToolCalls` is
  capped at 50 per `execute`.
- Unknown server/tool, missing required fields, and arg type mismatches fail
  **before line 1** with fuzzy suggestions (`did you mean …?`) plus the exact
  TS signature — fix the call and retry.
- Consecutive `const x = await mcp…` readonly calls are auto-parallelized;
  mutating calls stay sequential. `Promise.all` fan-out also works.
- Timeouts abort cleanly. On crash, the error carries a `checkpoint` id:
  retry the same `execute` with `checkpoint: "<id>"` — completed
  `(server, tool, args)` calls replay in 0ms with zero duplicate side effects.
- Secrets: reference `{env:VAR}` in server configs only. Never print tokens,
  headers, or `process.env` — values never reach the sandbox.
