# Codemode — agent instructions

Standalone `codemode` crate (v0.3.3): a two-tool MCP gateway over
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
  `mcpServers` (Claude Code / Cursor) and `mcp` (OpenCode, including
  the V2 nested `mcp.servers` container) configs, skipping
  self-references (name or command token `codemode`) and non-stdio
  entries.
- `src/state.rs` — `--state-dir` persistence (`stack.json`,
  `plugins/<name>.json`, `servers.json`, `history.jsonl`) and
  runtime builders. `build_runtime` = empty registry (real-user
  default); `build_demo_runtime` = built-in demo tools.
- `src/dist.rs` — plugin distribution: the embedded starter-plugin
  index (`index.json` via `include_str!`), `github:` source parsing and
  `git clone --depth 1` into a temp dir (cleanup afterwards), `plugin install`
  source resolution (local dir → `github:` → index name; relative
  index sources resolve against the `--index` file's directory, the
  CWD, then the build-time repo root for custom indices; the
  default index and its five starter packages ship in the binary), and `plugin new`
  scaffolding (exact `base.rs` slot schemas + a passing declared test).
- `src/main.rs` — CLI with nine top-level commands (`compatibility`, `search`,
  `execute`, `import`, `servers`, `inspect`, `mcp`, `skill`, `plugin`), where
  `plugin` groups `list` (`--available` for index starters), `install`,
  `remove` (alias `rm`), `new`, and `check` (dry-run admission including
  throwaway activation on a per-process runtime; nothing persisted). `plugin` with no subcommand (or `--help`)
  prints `PLUGIN_USAGE`. `--state-dir`, `--demo`, and `--index` are
  recognized anywhere around the subcommand; `--demo` registers the
  built-in demo tools, otherwise the registry is empty and only
  imported downstream tools are visible. Public copy says **Plugin**
  (never the internal term).
- `src/mcp.rs` — stdio JSON-RPC MCP server exposing `search` +
  `execute` over the same slots as the CLI. Reload changed Plugins as a complete
  candidate before tool calls and retain the registry across swaps.
- `index.json` — the five starter plugins (`name`, `version`, `slot`,
  `mode`, `capabilities`, `description`, `source` = `plugins/<path>`),
  embedded in the binary and readable via `--index <path>`.
- `plugins/` — the five starter plugins (`discover/ts-compact`,
  `policy/read-only`, `policy/retry-idempotent`,
  `shape/truncate-8kb`, `lint/no-while-true`).
- `tests/` — `core.rs` (in-process + CLI/MCP binary), `closed_loop.rs`
  (five plugins across OS processes via `plugin install`/`remove`),
  `downstream.rs` (real import flow; runs **without** `--demo` to
  prove no demo tools leak), `dist.rs` (`plugin list --available`,
  `plugin new`/`check`/`install`/`remove`/`rm`, rejection, local-git
  install). `core.rs` / `closed_loop.rs` pass `--demo` to the binary.

## Invariants

- Depends on `clay-core` + `clay-isolate-quickjs` pinned to the Clay v0.1.0 Git tag. The only other deps are
  `serde`, `serde_json`, `tokio` — do not add crates.
- Never bypasses Clay admission: every persisted plugin is
  re-admitted on every startup; nothing from disk runs without passing
  schema/capability/budget/declared-test checks. There is no trusted
  restore and no force flag. `plugin install` prints the requested
  capabilities + admission report and activates only on admission;
  `plugin check` runs the same checks (submit plus throwaway activation
  on a per-process runtime, so load failures such as syntax errors with
  `tests: []` fail identically) without persisting anything. GitHub clones land in a temp dir removed afterwards.
  Persisted submissions live under `<state-dir>/plugins/<name>.json`
  (the pre-v0.3.1 `overlays/` dir is still read as a fallback).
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
