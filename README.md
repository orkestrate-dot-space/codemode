<p align="center">
  <a href="https://www.npmjs.com/package/@orkestrate/codemode"><img src="https://img.shields.io/npm/v/@orkestrate/codemode?color=000&label=npm" alt="npm version"></a>
  <a href="https://github.com/orkestrate-dot-space/codemode/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/orkestrate-dot-space/codemode/ci.yml?color=000&label=ci" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-000" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/bun-%3E%3D1.4-000" alt="Bun >= 1.4">
</p>

# @orkestrate/codemode

Wrap any set of MCP servers into one sandboxed `execute` tool for any agent harness — Claude Code, OpenCode, Codex, Antigravity, `fx`, or any CLI/MCP client.

Instead of dumping dozens of tool schemas into every prompt and ping-ponging N JSON-RPC round-trips through chat, your agent writes small JS/TS scripts against `mcp.*` in a secret-free Bun Worker — cutting tool-definition token overhead by ~97% and collapsing multi-step workflows into one call.

| Without codemode | With codemode |
| --- | --- |
| Every server's full tool schemas bloat every turn | One `execute` tool (~450 tokens vs ~19k+ across 16 servers) |
| N sequential chat round-trips for query → filter → act | One script with AST pre-flight & read-only auto-parallelization |
| Secrets/env exposed or duplicated per harness | Secret-free `psychoscript` Bun Worker; `{env:VAR}` expands host-side only |
| Mid-workflow crash forces re-running side effects | Crash checkpoints replay completed calls in 0ms |
| Re-configure MCP servers in every harness | `codemode import --from auto` once, hot-reload everywhere |

## v0.2 — built on [@orkestrate/tenon](https://github.com/orkestrate-dot-space/tenon)

Six standalone-ejectable slots, each a real editable `.ts` part with zero
relative imports (host services resolve via `codemode.host`):

- `codemode.engine` — `psychoscript` sandbox execution
- `codemode.connector` — downstream MCP pool (`listTools` / `callTool`)
- `codemode.policy` — host-side hook waterfall (deny > ask > allow) + redaction
- `codemode.compiler` — AST pre-flight + read-only auto-parallelizer
- `codemode.search` — token/substring catalog scorer for `execute` signatures
- `codemode.artifacts` — shared binary/image handle store

Mechanics, not metaphors:

- **Live unix-socket daemon hot-swap + rollback** — `codemode swap <slot> --with <file> --yes` drains concurrent calls, verifies the contract, secret-scans the file, and rolls back on failure. `/swap` is unix-socket only; HTTP never mutates.
- **Polyglot NDJSON stdio engines** — swap in an out-of-process engine over stdio; in-flight dispatches resolve cleanly across the swap.
- **Real mid-`await` snapshots** — `psychoscript` `suspend()` / `toBytes()` / `resume()`: a suspended run saves its snapshot to its checkpoint, releases the worker cleanly, and resumes mid-`await` from a different worker with zero duplicate side effects.

```sh
codemode inspect                    # live slots: id, version, source, diagnostics
codemode eject codemode.search      # standalone .ts override you can edit
codemode swap codemode.search --with ./my-search.ts --yes
codemode verify codemode.search    # contract + secret-literal scan
```

## Quickstart

Requires **Bun >= 1.4**.

```sh
# Install globally (or run directly with bunx @orkestrate/codemode --help)
bun add -g @orkestrate/codemode

# Import existing MCP servers from Claude Code, OpenCode, Codex, Antigravity, or fx
codemode import --from auto --write

# Or add servers manually
codemode add gh https://mcp.example.com/mcp --header "Authorization: Bearer {env:TOKEN}"
codemode add local -- bun ./my-server.mjs --env KEY=val

# Verify token savings & print your harness config snippet
codemode doctor --tokens
codemode setup claude   # also: opencode, codex, antigravity, fx
```

Agent onboarding: `codemode skill` prints the bundled [SKILL.md](skills/codemode/SKILL.md).

## Sandbox `mcp` API

```js
// Typed tool call (auto-unwrapped JSON; binary -> { $artifact } handle)
const issue = await mcp.github.get_issue({ owner: "a", repo: "b", number: 1 });

// Dynamic dispatch, raw MCP envelope, and runtime discovery
const r = await mcp.call("github", "get_issue", { owner: "a", repo: "b" });
const raw = await mcp.raw("github", "get_issue", { owner: "a", repo: "b" });
const all = await mcp.list();                    // { server: [tools...] }
const schema = await mcp.schema("github", "get_issue");
await mcp.refresh("github");

// Attach binary for upstream ImageContent passthrough
const h = await mcp.attach("<base64>", "image/png");
return { img: h };
```

```js
// Parallel fan-out over readonly tools (consecutive awaits are also auto-parallelized)
const [a, b] = await Promise.all([
  mcp.pg.query({ sql: "select 1" }),
  mcp.pg.query({ sql: "select 2" }),
]);
```

```js
// Crash recovery: failed runs return a checkpoint id; retry replays completed calls in 0ms
// codemode exec --checkpoint <cp-id> '<same code>'
await mcp.stripe.charge({ amount: 100 });
throw new Error("boom");
```

## Connect your harness

OpenCode (`~/.config/opencode/opencode.json` → `mcp`):

```json
{ "mcp": { "codemode": { "type": "local", "command": ["codemode", "mcp"], "enabled": true } } }
```

Claude Code (`.mcp.json`):

```json
{ "mcpServers": { "codemode": { "command": "codemode", "args": ["mcp"] } } }
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.codemode]
command = "codemode"
args = ["mcp"]
```

Antigravity / `fx` (HTTP — run `codemode serve` or `codemode mcp --http`; loopback `/mcp` requires the Bearer token from `~/.config/orkestrate/codemode-http-token`):

```json
{ "mcpServers": { "codemode": { "serverUrl": "http://127.0.0.1:3779/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
```

Run `codemode setup <harness>` (add `--http` for HTTP mode) to print a ready-to-paste snippet.

## CLI

```
codemode list [server] [--probe] [--json]
codemode add <name> <url> [--header "K: V"] [--local]
codemode add <name> -- <cmd> [args...] [--env K=V] [--local]
codemode rm <name> [--local]
codemode import [--from opencode|claude|codex|antigravity|fx|auto] [--write]
codemode refresh [server]
codemode exec <code | -> [--standalone] [--timeout <ms>] [--checkpoint <id>]
codemode mcp [--standalone] [--http [port]]
codemode serve [--port <n>]
codemode restart
codemode auth login <server> [--scope <scopes>] [--no-open]  (alias: login)
codemode auth logout <server>                                 (alias: logout)
codemode auth status
codemode setup <harness> [--http [url]]
codemode doctor [--tokens]
codemode trust [dir]
codemode untrust [dir]
codemode inspect [--json]
codemode eject <id> [--out <path>] [--force]
codemode verify <id>
codemode swap <slot|id> --with <file> [--yes] [--no-persist]
codemode share <slot|id> [--out <path>] [--force]
codemode plugin add <spec> [--index <urlOrPath>] [--yes]
codemode plugin remove <id>
codemode plugin list [--json]
codemode plugin enable <id>
codemode plugin disable <id>
codemode plugin update [<id>|--all]
codemode skill
codemode <cmd> -h | --help
```

## Config, hot-reload & OAuth 2.1

- **Config precedence:** `~/.config/orkestrate/codemode.json` → `./.codemode.json` → `--config <path>` (`ORKESTRATE_CODEMODE_CONFIG` overrides). Placeholders `{env:VAR}` / `${VAR}` expand only in memory at connect time — never on disk, never in logs.
- **Zero-ritual hot-reload:** Edit your config or run `codemode add` / `codemode rm` — the daemon hot-reloads automatically on the next request (last-known-good kept on mid-edit malformed JSON). New servers appear immediately as lazy and connect on first use while unchanged servers stay hot.
- **OAuth 2.1:** `codemode auth login <server>`, `codemode auth logout <server>`, `codemode auth status` (RFC 9728 PRM, RFC 8414 AS, DCR/PKCE). Tokens live in `~/.config/orkestrate/codemode-auth.json` (`0o600`, `ORKESTRATE_CODEMODE_AUTH` overrides) — never in config, logs, or Worker memory.

## Security

- **Project trust gate:** `./.codemode.json` is skipped unless explicitly approved with `codemode trust` (stored in `~/.config/orkestrate/codemode-trusted.json`, `0o600`).
- **Secret-free sandbox:** Scripts run in `psychoscript` inside an isolated Bun Worker with zero `process.env`, filesystem, or network access; `maxToolCalls` defaults to `50` per execution and `attachcall` is capped at 4 attachments / 2 MiB per execution.
- **HTTP `/mcp` protections:** Loopback `Host` and `Origin` validation plus `0o600` Bearer token auth (`~/.config/orkestrate/codemode-http-token`).
- **Reporting:** See [SECURITY.md](SECURITY.md).

## Architecture

MCP never mutates: `tools/list` exposes strictly `["execute"]`. Slots, parts,
and swaps ride the unix socket or the CLI — never the upstream MCP surface.

```
agent ──(1 tool: execute)──▶ codemode (upstream MCP, stdio or HTTP)
                                 │ compileScript (acorn + TS fallback)
                                 │ pre-flight → prewarm → Worker pool
                                 ▼
                     psychoscript sandbox (secret-free Bun Worker)
                                 │ mcp.* host namespace (postMessage RPC)
                                 ▼
                     McpPool (host) ──▶ downstream MCP servers (stdio / Streamable HTTP)
```

- `src/config.ts` — layered configs, `{env:VAR}`/`${VAR}` runtime-only expansion, 5-harness importers, self-wrap guard.
- `src/cache.ts` — structural output learner (key names + JSON types only).
- `src/artifacts.ts` — host-side zero-copy binary store (`$artifact` handles).
- `src/client.ts` — downstream MCP pool (stdio + Streamable HTTP + SSE).
- `src/catalog.ts` — TS signature rendering, token-budgeted `execute` description, fuzzy suggestions.
- `src/compiler.ts` — AST pre-flight + read-only auto-parallelizer.
- `src/worker.ts` / `src/sandbox.ts` — secret-free Worker + pool, timeouts, checkpoints, mid-`await` `suspend()` / `toBytes()` / `resume()`, TypeError hints.
- `src/daemon.ts` / `src/mcp.ts` — upstream handler (1 tool: `execute`) + shared daemon (unix socket + loopback HTTP).
- `src/tenon.ts` / `src/parts/*.ts` — six ejectable slots (`codemode.engine`, `codemode.connector`, `codemode.policy`, `codemode.compiler`, `codemode.search`, `codemode.artifacts`) on `@orkestrate/tenon`; `codemode.host` carries pool/sandbox/artifacts/`compileScript` to ejected parts.
- `src/oauth.ts` — MCP OAuth 2.1 (RFC 9728 PRM, RFC 8414 AS, DCR/PKCE, `0o600` token store).
- `src/cli.ts` — declarative help, strict flag parser, TTY formatting.

## License

[MIT](LICENSE)
