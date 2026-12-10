# Codemode — agent instructions

Standalone `codemode` crate (v0.3.0): a single-tool MCP gateway over
Clay. Agents `search` for tools, then run a short JavaScript script
with `execute`; every `tools.call(...)` (and every frozen
`mcp.<server>.<tool>(...)` proxy call, which is exactly
`tools.call("<server>/<tool>", ...)`) routes through the `policy`
slot and the capability-checked `call` effect. Guest scripts run in
a throwaway QuickJS isolate with zero ambient authority (no fs, net,
env, `eval`, or timers).

## Structure

- `src/base.rs` — the immutable four-slot base (`discover`,
  `execute`, `policy`, `shape`) and the authoritative slot schemas.
  `shape` holds no grants; `policy` is the sole path to a tool.
- `src/effects.rs` — the 3-effect kernel (`catalog`, `call`,
  `run_script`), the `ToolRegistry` (empty via `ToolRegistry::new()`,
  demo tools via `ToolRegistry::with_builtins()` /
  `with_builtin_tools()`), and the guest `run_script` wrapper.
- `src/downstream.rs` — lazy stdio MCP client pool; `import` parses
  `mcpServers` (Claude Code / Cursor) and `mcp` (OpenCode) configs,
  skipping self-references (name or command token `codemode`) and
  non-stdio entries.
- `src/state.rs` — `--state-dir` persistence (`stack.json`,
  `overlays/<name>.json`, `servers.json`, `history.jsonl`) and
  runtime builders. `build_runtime` = empty registry (real-user
  default); `build_demo_runtime` = built-in demo tools.
- `src/main.rs` — CLI (`search`, `execute`, `submit`, `activate`,
  `drop`, `inspect`, `stack`, `import`, `mcp`). `--state-dir` and
  `--demo` are recognized anywhere around the subcommand; `--demo`
  registers the built-in demo tools, otherwise the registry is empty
  and only imported downstream tools are visible.
- `src/mcp.rs` — stdio JSON-RPC MCP server exposing `search` +
  `execute` over the same slots as the CLI.
- `overlays/` — the five starter overlays (`discover/ts-compact`,
  `policy/read-only`, `policy/retry-idempotent`,
  `shape/truncate-8kb`, `lint/no-while-true`).
- `tests/` — `core.rs` (in-process + CLI/MCP binary), `closed_loop.rs`
  (five overlays across OS processes), `downstream.rs` (real import
  flow; runs **without** `--demo` to prove no demo tools leak).
  `core.rs` / `closed_loop.rs` pass `--demo` to the binary.

## Invariants

- Depends on `clay-core` + `clay-isolate-quickjs` at Clay `v0.0.2`
  (git tag, `orkestrate-dot-space/clay`). The only other deps are
  `serde`, `serde_json`, `tokio` — do not add crates.
- Never bypasses Clay admission: every persisted overlay is
  re-admitted (`submit` + `activate`) on every startup; nothing from
  disk runs without passing schema/capability/budget/declared-test
  checks. There is no trusted restore and no force flag.
- Host-only secrets: `${VAR}` / `{env:VAR}` placeholders expand from
  the host environment only in host memory at downstream spawn time.
  Expanded values are never persisted to `servers.json`, never
  returned by `search`, and never visible to guest JS or `inspect`.
- Default startup registers **no** demo tools. Demo tools
  (`flaky_ping`, `echo_secret`, …) exist only behind `--demo` or via
  `ToolRegistry::with_builtins()` in library/test code.

## Gates (all must pass before declaring done)

```sh
cargo test
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```

Never `git commit` or `git push` without a direct order.
