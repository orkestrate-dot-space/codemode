//! `codemode`: the file-backed Clay codemode CLI.
//!
//! Commands: `search <query>`, `execute <code> [--lang js]`,
//! `import <path>`, `inspect [--slot <id>]`, `mcp`, `skill`,
//! `servers <list|remove|reset>`, and
//! `plugin <list|install|remove|new|check|reset>`, with
//! `--state-dir <path>` (default `./.clay-codemode`) and `--demo`
//! (register the built-in demo tools; without it the registry starts
//! empty so real users see only their imported downstream MCP tools).
//!
//! Commands that run Plugins rebuild the `Runtime` from the fixed base and
//! re-admits every persisted active plugin through
//! `submit()` + `activate()` (zero-trusted restore, I3) — see
//! `state.rs`. There is no path from disk to running code that
//! skips admission.

mod compatibility;
use std::fs;
use std::path::{Path, PathBuf};

use clay_core::{OverlayName, Runtime};
use codemode::effects::ToolRegistry;
use codemode::{base, dist, mcp, state};
use serde_json::{json, Value};

const USAGE: &str = "\
codemode — MCP gateway with search and execute over Clay

Usage: codemode [--state-dir <path>] [--demo] <command> [args]

Commands:
  search [query]          Search the tool catalog (discover slot; empty query = all tools); prints JSON
  execute <code>|-|--file <path> [-f <path>] [--lang js]
                          Run JavaScript in the sandbox (execute slot);
                          prints the ScriptResult JSON. Code is exactly
                          one argument, `-` (read JS from stdin), or
                          `--file <path>` / `-f <path>` (read JS from a
                          file) — not both. Code may use
                          `await tools.call(name, args)`,
                          `await search(query)` / `await tools.search(query)`
                          (in-script search via the discover slot),
                          `await mcp.<server>.<tool>(args)` (downstream
                          servers, see `import`), and console.log.
                          REPL-style: `return` is optional;
                          the last expression returns automatically
                          (explicit `return <value>;` also works), and
                          `undefined` -> `null`. `--lang` passes
                          through the execute slot: the base supports
                          js/javascript, and language plugins may
                          handle custom languages. Default guest
                          limits: 2s wall time, 32 MiB memory,
                          100 tool calls.
                          (hyphens sanitize - -> _, e.g. my-server/list-issues -> mcp.my_server.list_issues; raw names also work via mcp[\"my-server\"][\"list-issues\"])
  import <path>           Import downstream stdio MCP servers from a client
                          config (mcpServers / mcp) into <state-dir>/servers.json;
                          codemode self-references and non-stdio entries are
                          skipped (stderr). Guest scripts then reach them as
                          mcp.<server>.<tool>(args) / tools.call(<server>/<tool>, args).
  compatibility export    Print host contract JSON
  compatibility report <target.json> [--json]
                          Check installed Plugins without running them
  inspect [--pretty] [--slot <id>]
                          Print runtime.inspect_json() (indented with --pretty);
                          with --slot <id>, print only slots.<id>
  mcp                     Run the stdio JSON-RPC MCP server (search/execute tools)
  servers list            List configured downstream servers from <state-dir>/servers.json
                          (read-only; (none) when empty; secrets never expanded)
  servers remove <name>   Remove a configured downstream server (alias: rm)
  servers reset           Reset <state-dir>/servers.json to {} (clears configured
                          servers; also recovers a corrupt servers.json)
  skill                   Print a compact agent cheat-sheet for using and extending codemode
  plugin <subcommand>     Manage plugins; run `codemode plugin --help` for subcommands
  help [command]          Print usage for a command or plugin subcommand
                          (e.g. `codemode help plugin`, `codemode plugin check --help`)

Options:
  --state-dir <path>      State directory (default ./.clay-codemode). Holds the
                          persisted plugin stack and servers.json; every startup
                          re-admits the active plugins from disk.
  --demo                  Register the built-in demo tools (kv_get, kv_put,
                          math_add, flaky_ping, delete_item, echo_secret) for
                          trying codemode / the starter plugins. Without it
                          the registry starts empty: only tools from imported
                          downstream MCP servers (see `import`) are visible.
  --version, -V           Print `codemode <version>` and exit.";

const PLUGIN_USAGE: &str = "\
codemode plugin — manage plugins

Usage: codemode [--state-dir <path>] [--demo] plugin <subcommand> [args]

Subcommands:
  list [--available] [--index <path>]
                          List active plugins, one per line ((base only) when none).
                          With --available, list starter plugins from the index
                          (slot, mode, capabilities badge, description).
  install <source> [--index <path>]
                          Install a plugin: local directory, github:owner/repo[/subpath][@ref],
                          or a short index name. Runs admission and activates only if admitted.
  remove <name>           Deactivate an active plugin (alias: rm)
  new <dir> --slot <slot> [--name <name>] [--replaces]
                          Scaffold a plugin directory (slot: discover|execute|policy|shape).
                          --name <name> sets the plugin name (default <slot>/<dir>);
                          --replaces scaffolds a replaces plugin (no clay:prev).
  check <dir>             Dry-run admission for a plugin directory (schema, capability,
                          budget, declared tests, plus throwaway activation on a
                          per-process runtime); prints the report without installing
                          (nothing is persisted).
  reset                   Reset <state-dir>/stack.json to {\"active\":[]} (clears the
                          active plugin list; also recovers a corrupt stack.json).
                          Run `codemode plugin reset --help` for details.

Options:
  --index <path>          Index file for `plugin list --available` / `plugin install`
                          (default: embedded index.json)
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.
  --demo                  Register the built-in demo tools; see `codemode --help`.
  CODEMODE_GITHUB_BASE <base>
                          Override the github: clone base; clone URL is
                          <base>/<owner>/<repo>.git (default https://github.com).";

const PLUGIN_LIST_USAGE: &str = "\
codemode plugin list — list plugins

Usage: codemode [--state-dir <path>] [--demo] plugin list [--available] [--index <path>]

  list [--available]      List active plugins, one per line ((base only) when none).
                          With --available, list starter plugins from the index
                          (slot, mode, capabilities badge, description).
  --available             List index starters instead of active plugins.
  --index <path>          Index file (default: embedded index.json).
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.
  --demo                  Register the built-in demo tools; see `codemode --help`.";

const PLUGIN_INSTALL_USAGE: &str = "\
codemode plugin install — install a plugin

Usage: codemode [--state-dir <path>] [--demo] plugin install <source> [--index <path>]

  install <source>        Install a plugin: local directory, github:owner/repo[/subpath][@ref],
                          or a short index name. Runs admission and activates only if admitted.
  --index <path>          Index file (default: embedded index.json).
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.
  --demo                  Register the built-in demo tools; see `codemode --help`.";

const PLUGIN_REMOVE_USAGE: &str = "\
codemode plugin remove — remove a plugin

Usage: codemode [--state-dir <path>] [--demo] plugin remove <name>

  remove <name>           Deactivate an active plugin (alias: rm). Errors listing
                          the active plugins when <name> is not active.
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.
  --demo                  Register the built-in demo tools; see `codemode --help`.";

const PLUGIN_NEW_USAGE: &str = "\
codemode plugin new — scaffold a plugin

Usage: codemode plugin new <dir> --slot <slot> [--name <name>] [--replaces]

  new <dir> --slot <slot> Scaffold a plugin directory (slot: discover|execute|policy|shape).
                          --name <name> sets the plugin name (default <slot>/<dir>);
                          --replaces scaffolds a replaces plugin (no clay:prev).
                          Then run `codemode plugin check <dir>` before installing.
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.";

const PLUGIN_CHECK_USAGE: &str = "\
codemode plugin check — dry-run admission for a plugin

Usage: codemode [--state-dir <path>] [--demo] plugin check <dir>

  check <dir>             Dry-run admission for a plugin directory (schema, capability,
                          budget, declared tests, plus throwaway activation); prints
                          the report without installing (nothing is persisted).
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.
  --demo                  Register the built-in demo tools; see `codemode --help`.";

const PLUGIN_RESET_USAGE: &str = "\
codemode plugin reset — reset the active plugin stack

Usage: codemode [--state-dir <path>] plugin reset

  reset                   Reset <state-dir>/stack.json to {\"active\":[]} (clears the
                          active plugin list; also recovers a corrupt stack.json).
                          Takes no arguments. Persisted plugin files are left on
                          disk but are no longer active.
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.";

const SERVERS_USAGE: &str = "\
codemode servers — manage configured downstream servers

Usage: codemode [--state-dir <path>] servers [list|remove <name>|reset]

Subcommands:
  servers list            List configured servers from <state-dir>/servers.json,
                          one per line (<name>  <command> (<n> args); (none)
                          when empty). Read-only: never creates <state-dir>
                          and never expands ${VAR} secrets.
  servers remove <name>   Remove <name> from <state-dir>/servers.json and
                          write it back (alias: rm). Errors listing the
                          configured names when <name> is not found.
  servers reset           Reset <state-dir>/servers.json to {} (clears the
                          configured servers; also recovers a corrupt
                          servers.json). Takes no arguments.
  (bare `servers`)        Same as `servers list`.

Options:
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.";

const SEARCH_USAGE: &str = "\
codemode search — search the tool catalog

Usage: codemode [--state-dir <path>] [--demo] search [query]

  search [query]          Search the tool catalog (discover slot); an empty
                          query lists all tools. Multi-token queries match
                          when every token appears in the tool name or
                          description. Quote a phrase with spaces as one
                          argument; use `--` (`codemode search -- <query>`)
                          for a query starting with `-`.

Options:
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.
  --demo                  Register the built-in demo tools; see `codemode --help`.";

const EXECUTE_USAGE: &str = "\
codemode execute — run JavaScript in the sandbox

Usage: codemode [--state-dir <path>] [--demo] execute <code>|-|--file <path> [-f <path>] [--lang js]

  execute <code>          Run JavaScript in the sandbox (execute slot);
                          prints the ScriptResult JSON. Code is exactly
                          one argument, `-` (read JS from stdin), or
                          `--file <path>` / `-f <path>` (read JS from a
                          file) — not both.
  --lang <language>       Script language, passed through the execute
                          slot (any language name reaches the slot).
                          The base `run_script` only supports
                          `js` / `javascript` (case-insensitive): any
                          other value (e.g. `python`) yields an
                          `ok: false` ScriptResult envelope unless an
                          execute plugin handles that language —
                          language plugins can handle custom
                          languages and forward to
                          `prev({ code, language: \"js\" })`.
  --                      Pass code starting with `-` through as code.

Code may use `await tools.call(name, args)`,
`await search(query)` / `await tools.search(query)` (in-script
search via the discover slot; accepts an omitted query, a string,
or `{ query }`), `await mcp.<server>.<tool>(args)` (downstream
servers, see `import`), and console.log.
REPL-style: `return` is optional;
the last expression returns automatically (explicit `return <value>;` also works), and
`undefined` -> `null`.
Default guest limits: 2s wall time, 32 MiB memory, 100 tool calls.
(hyphens sanitize - -> _, e.g. my-server/list-issues -> mcp.my_server.list_issues; raw names also work via mcp[\"my-server\"][\"list-issues\"])
Exit codes: guest/policy failures exit 0 with a
`{ \"ok\": false, \"error\": \"...\" }` ScriptResult envelope on stdout;
CLI/usage/runtime errors exit 1.

Options:
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.
  --demo                  Register the built-in demo tools; see `codemode --help`.";

const INSPECT_USAGE: &str = "\
codemode inspect — print a runtime snapshot

Usage: codemode [--state-dir <path>] [--demo] inspect [--pretty] [--slot <id>]

  inspect [--pretty] [--slot <id>]
                          Print runtime.inspect_json(); `--pretty`
                          indents the JSON, and `--slot <id>` prints
                          only `slots.<id>`. Takes no positional arguments.

Options:
  --pretty                Indented JSON output.
  --slot <id>             Print only slots.<id> (unknown ids list the available slots).
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.
  --demo                  Register the built-in demo tools; see `codemode --help`.";

const IMPORT_USAGE: &str = "\
codemode import — import downstream MCP servers

Usage: codemode [--state-dir <path>] import <path>

  import <path>           Import downstream stdio MCP servers from a client
                          config (`mcpServers` / `mcp`) into
                          <state-dir>/servers.json; codemode
                          self-references and non-stdio entries are
                          skipped (notices on stderr). Guest scripts then
                          reach them as mcp.<server>.<tool>(args) /
                          tools.call(<server>/<tool>, args).

Options:
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.";

const MCP_USAGE: &str = "\
codemode mcp — run the stdio MCP server

Usage: codemode [--state-dir <path>] [--demo] mcp

  mcp                     Run the stdio JSON-RPC MCP server (search/execute
                          tools). Takes no arguments; exits on EOF.
  Plugin installs, removals and resets in this state directory apply on the next tool call.
  Reads newline-delimited JSON-RPC 2.0 on stdin (initialize, tools/list, tools/call for search/execute); writes responses on stdout; exits 0 on EOF.

Options:
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.
  --demo                  Register the built-in demo tools; see `codemode --help`.";

const SKILL_USAGE: &str = "\
codemode skill — print the agent quick reference

Usage: codemode [--state-dir <path>] skill

  skill                   Print a compact agent cheat-sheet for using and
                          extending codemode. Takes no arguments: run
                          `codemode skill` (not `skill --help`) for the
                          full cheat-sheet text.

Options:
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.";

const SKILL_TEXT: &str = "\
# codemode — agent quick reference

## 1. Calling tools (Runtime AX)
- `codemode search <query>` -> discovers tools (empty unless servers imported or `--demo`); multi-token queries match when every token appears in the tool name or description. Use `--` (`codemode search -- <query>`) for queries starting with `-`.
- `codemode servers list` -> configured downstream servers from `<state-dir>/servers.json` (read-only, `(none)` when empty, secrets never expanded); `codemode servers remove <name>` (alias `rm`) removes one.
- `codemode execute '<code>'` -> runs ES2020 JS in QuickJS (zero ambient fs/net/env); `--lang` passes through the execute slot (any language name reaches the slot; the base supports `js`/`JS`/`javascript` case-insensitively, and language plugins can handle custom languages and forward to `prev({ code, language: \"js\" })`), and `--` (`codemode execute -- <code>`) passes code starting with `-` through:
  - Exit codes: `execute` exits `0` with `{ \"ok\": false, \"error\": \"...\" }` for guest/policy failures (ScriptResult envelope on stdout — parse the JSON), and exits `1` for CLI/usage/runtime errors.
  - `--demo` KV store: the CLI `--demo` KV store is per-process in-memory (each `codemode execute` CLI call is a fresh process, so `kv_put` does not persist across CLI calls); use `codemode mcp` (one long-lived process) or one `execute` script for multi-step KV.
  - Code source: exactly one of `'<code>'`, `-` (stdin: `codemode execute -`), or `--file <path>` / `-f <path>` (a JS file) — never both code and `--file`.
  - Return/limits: REPL-style: `return` is optional; the last expression returns automatically (explicit `return <value>;` also works), and `undefined` -> `null`. Default guest limits: 2s wall time, 32 MiB memory, 100 tool calls per script. An execute plugin calling `effects.run_script` may attenuate them with `timeout_ms` (integer >= 1, clamped to the 2000 host ceiling) and `max_calls` (integer >= 0, clamped to the 100 host ceiling); limits can never be raised above the ceilings.
  - Downstream MCP tools: `await mcp.<server>.<tool>(args)` (hyphens in server/tool names sanitize `-` -> `_`, e.g. `my-server/list-issues` is reached as `mcp.my_server.list_issues(args)`; exact raw names also work via `mcp[\"my-server\"][\"list-issues\"]`); an unknown `mcp.<server>` throws a `TypeError` listing the available servers, and `Object.keys(mcp)` lists them.
  - Any tool by id:       `await tools.call(\"<name>\", args)`
  - In-script search:     `await search(query)` / `await tools.search(query)` -> the discover slot's `{ tools: [...] }` (accepts `undefined`/`\"\"`, a string like `\"kv\"`, or `{ query: \"kv\" }`); discover plugins shape it exactly like outer `codemode search`. Un-awaited `tools.call`/`tools.search` calls still pending when the script finishes produce a `warning: ... un-awaited tool/search call(s) ...` line in `logs`.
  - Parallel calls:       `await Promise.all([...])`; `console.log(...)` -> `logs[]`
- `codemode inspect [--pretty] [--slot <id>]` -> JSON snapshot of active slots, grants, schemas, and admissions; `--slot <id>` prints only `slots.<id>`.

## 2. Authoring plugins (Evolutionary AX)
A plugin directory contains `manifest.json` + ES2020 `.js` files. Scaffold one with `codemode plugin new <dir> --slot <discover|execute|policy|shape> [--name <name>] [--replaces]` (`--name <name>` sets the plugin name, default `<slot>/<dir>`; `--replaces` scaffolds a replaces plugin without `clay:prev`; exact slot schemas and a passing declared test pre-filled), verify it with `codemode plugin check <dir>`, then `codemode plugin install <dir>`:
- Effect signatures: `effects.catalog({ query })` returns a **bare `ToolDescriptor[]` array** (whereas `prev(input)` returns `{ tools: ToolDescriptor[] }`); `effects.call({ tool, args })` returns the raw tool result; `effects.run_script({ code, language })` (also accepts `lang`, plus optional `timeout_ms` / `max_calls` guest-budget attenuation clamped to the 2000 ms / 100-call host ceilings) returns `{ ok, value, logs, error, stats }`. (The `execute` slot/CLI passes `{ language, code }`.)
- Distribution: `codemode plugin list --available [--index <path>]` lists starter plugins with slot, mode, and a capabilities badge (`none` / `catalog` / `call`). `codemode plugin list` shows active plugins, one per line. `codemode plugin install <source> [--index <path>]` resolves a local directory, a `github:owner/repo[/subpath][@ref]` source (git-cloned), or a short index name; it prints the requested capabilities + admission checks and activates only if admitted. `codemode plugin check <dir>` runs the same admission checks (submit plus throwaway activation, so `plugin check` == `plugin install` for load failures such as syntax errors with `tests: []`) as a dry run, without persisting or installing. `CODEMODE_GITHUB_BASE` overrides the `github:` clone base: the clone URL is `<base>/<owner>/<repo>.git` (default `https://github.com/<owner>/<repo>.git`).
- Running MCP: use the CLI with the same state directory. Changes apply on the next tool call. Check stderr for reload failures and verify the active behavior in the session.
- Lifecycle: `codemode plugin remove <name>` (alias `codemode plugin rm <name>`) deactivates an active plugin; previous definitions return.
- Auto-discovery: `<dir>/<slot>.js` becomes module `<slot>`; `<dir>/test/check.js` becomes module `\"test/check\"` (relative path, `.js` stripped). Bare helper module IDs: `<dir>/helper.js` is imported as `import ... from \"helper\"` (relative path with `.js` stripped, not `./helper.js`).
- Module entry: `export default async function main(input, effects) { ... }`
- Slots & grants: `discover` (`catalog`), `execute` (`run_script`), `policy` (`call`), `shape` (grants: `[]`).
- Blocking with `policy`: a `policy` plugin blocks a tool call by throwing (`throw new Error(...)`); the guest sees a rejected `tools.call(...)` / `mcp.<server>.<tool>(...)` promise (uncaught, `execute` reports `ok: false`).
- `replaces`: `<slot>` swaps a slot; `extends`: `<slot>` wraps via `import prev from \"clay:prev\";` (`await prev(input)`).
- `prev(input)` chains through sibling/base plugins in the same slot (previous layer under its own grants), whereas `effects.*` calls the host primitive directly, bypassing sibling plugins in that slot.
- Cross-slot calls: `import fn from \"clay:slot/<id>\";` calls another slot (`clay:slot/<id>`) under that slot's grants (the target slot runs with its own grants).
- Contracts: use `codemode inspect --slot <id>` for contract_version. New manifests pin this version via compatibility.product and compatibility.slots. Check and install also run the host's own tests on a separate fixture runtime.
- Integrity: `codemode inspect` includes each active package_digest. Edit source directories, then remove and reinstall. Do not edit stored Plugin files in place.
- Schemas: `input_schema` and `output_schema` are required at top level and must match `slots.<slot>.input_schema` / `output_schema` from `codemode inspect`.
- Declared tests (`tests: [\"test/check\"]`): `test/check.js` exports `export default async function test(input, effects)` (return truthy to pass; return `false` or throw to fail).
- Minimal `manifest.json` example:
  ```json
  {
    \"name\": \"discover/my-filter\",
    \"version\": \"0.1.0\",
    \"extends\": \"discover\",
    \"required_capabilities\": [],
    \"input_schema\": { \"type\": \"object\" } /* copy slots.<slot>.input_schema from inspect --slot <slot> */,
    \"output_schema\": { \"type\": \"object\" } /* copy slots.<slot>.output_schema from inspect --slot <slot> */,
    \"tests\": [\"test/check\"]
  }
  ```
- New sub-slots: `declares_slots: [{ id, parent_slot, input_schema, output_schema, grants: { capabilities: [], grants: [] }, budget }]`. The plugin must also include `<dir>/<id>.js` as the initial module for each declared slot `<id>`.
  Note: `declares_slots[].grants`: **`grants.grants`** (`[{ \"effect\": \"...\", \"constraint\": null }]`) is the authoritative capability list checked against `parent_slot` (while `grants.capabilities` is informational). `required_capabilities` uses `[{ \"effect\": \"call\", \"constraint\": null }]`; `declares_slots[].grants.capabilities` uses `[\"call\"]` (or `[]` when `parent_slot: null`), and `grants.capabilities` is informational only — `grants.grants` is what admission checks against `parent_slot`.
- Lifecycle: `codemode plugin new <dir> --slot <slot> [--name <name>] [--replaces]` -> `codemode plugin check <dir>` -> `codemode plugin install <dir>` -> `codemode plugin remove <name>`.";

fn main() {
    // Multi-thread runtime: guest scripts re-enter the parent
    // Runtime and `Promise.all` tool calls run concurrently.
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_io()
        .enable_time()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("error: failed to start async runtime: {error}");
            std::process::exit(1);
        }
    };
    let code = match runtime.block_on(dispatch()) {
        Ok(()) => 0,
        Err(message) => {
            eprintln!("error: {message}");
            1
        }
    };
    std::process::exit(code);
}

async fn dispatch() -> Result<(), String> {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let (state_dir, demo, global_index, rest) = extract_global_flags(&argv)?;
    if rest.is_empty() {
        return Err(format!("missing command\n{USAGE}"));
    }
    match rest[0].as_str() {
        "help" | "--help" | "-h" => {
            // `codemode help [<subcommand>]` (and `--help <subcommand>`):
            // a known topic prints only that subcommand's dedicated
            // usage, never the full top-level USAGE.
            if rest.len() > 2 && rest[1] == "plugin" {
                // `codemode help plugin <subcommand>`: the concise
                // per-subcommand plugin usage.
                return print_plugin_subcommand_help(&rest[2]);
            }
            if rest.len() > 1 {
                return print_help_topic(&rest[1]);
            }
            println_stdout(USAGE)?;
            Ok(())
        }
        "--version" | "-V" => {
            println_stdout(&format!("codemode {}", env!("CARGO_PKG_VERSION")))?;
            Ok(())
        }
        "search" => cmd_search(&state_dir, demo, &rest[1..]).await,
        "execute" => cmd_execute(&state_dir, demo, &rest[1..]).await,
        "compatibility" => compatibility::run(&state_dir, &rest[1..]),
        "inspect" => cmd_inspect(&state_dir, demo, &rest[1..]).await,
        "import" => cmd_import(&state_dir, &rest[1..]).await,
        "mcp" => cmd_mcp(&state_dir, demo, &rest[1..]).await,
        "plugin" => cmd_plugin(&state_dir, demo, global_index.as_deref(), &rest[1..]).await,
        "servers" => cmd_servers(&state_dir, &rest[1..]),
        "skill" => cmd_skill(&rest[1..]),
        other => Err(format!(
            "unknown command '{other}'\nRun 'codemode --help' for usage."
        )),
    }
}

/// Dedicated usage text for a `codemode help <topic>` topic (also used
/// for `--help <topic>`); `None` for an unknown topic.
fn usage_for_help_topic(topic: &str) -> Option<&'static str> {
    match topic {
        "search" => Some(SEARCH_USAGE),
        "execute" => Some(EXECUTE_USAGE),
        "compatibility" => Some(compatibility::USAGE),
        "inspect" => Some(INSPECT_USAGE),
        "import" => Some(IMPORT_USAGE),
        "mcp" => Some(MCP_USAGE),
        "skill" => Some(SKILL_USAGE),
        "plugin" => Some(PLUGIN_USAGE),
        "servers" => Some(SERVERS_USAGE),
        "help" | "--help" | "-h" => Some(USAGE),
        _ => None,
    }
}

fn print_help_topic(topic: &str) -> Result<(), String> {
    match usage_for_help_topic(topic) {
        Some(usage) => {
            println_stdout(usage)?;
            Ok(())
        }
        None => Err(format!(
            "unknown command '{topic}'\nRun 'codemode --help' for usage."
        )),
    }
}

/// Canonical name for a `plugin` subcommand (`rm` -> `remove`), or
/// `None` when `name` is not a plugin subcommand.
fn canonical_plugin_subcommand(name: &str) -> Option<&'static str> {
    match name {
        "list" => Some("list"),
        "install" => Some("install"),
        "remove" | "rm" => Some("remove"),
        "new" => Some("new"),
        "check" => Some("check"),
        "reset" => Some("reset"),
        _ => None,
    }
}

/// Concise per-subcommand usage for `plugin <subcommand> --help`
/// (and `codemode help plugin <subcommand>`).
fn plugin_subcommand_usage(subcommand: &str) -> &'static str {
    match subcommand {
        "list" => PLUGIN_LIST_USAGE,
        "install" => PLUGIN_INSTALL_USAGE,
        "remove" => PLUGIN_REMOVE_USAGE,
        "new" => PLUGIN_NEW_USAGE,
        "check" => PLUGIN_CHECK_USAGE,
        "reset" => PLUGIN_RESET_USAGE,
        _ => PLUGIN_USAGE,
    }
}

fn print_plugin_subcommand_help(subcommand: &str) -> Result<(), String> {
    match canonical_plugin_subcommand(subcommand) {
        Some(canonical) => {
            println_stdout(plugin_subcommand_usage(canonical))?;
            Ok(())
        }
        None => Err(format!(
            "unknown command '{subcommand}'\nRun 'codemode --help' for usage."
        )),
    }
}

/// `--state-dir <path>` argument fragment for remedy/next-step commands
/// (`codemode --state-dir <path> plugin install ...`): empty for the
/// default state dir, so the bare `codemode ...` form stays correct
/// there and a custom `--state-dir` is never silently dropped.
fn state_dir_flag_arg(state_dir: &Path) -> String {
    if is_default_state_dir(state_dir) {
        String::new()
    } else {
        format!(" --state-dir {}", state_dir.display())
    }
}

fn is_default_state_dir(state_dir: &Path) -> bool {
    state_dir == Path::new(state::DEFAULT_STATE_DIR)
        || state_dir.to_string_lossy() == state::DEFAULT_STATE_DIR
        || state_dir.to_string_lossy() == ".clay-codemode"
}

/// Build the per-process runtime: empty registry by default (real
/// users see only their imported downstream tools), or the built-in
/// demo tools with `--demo`.
async fn build(state_dir: &Path, demo: bool) -> Result<std::sync::Arc<Runtime>, String> {
    state::build_runtime_with_registry(state_dir, registry(demo)).await
}

fn registry(demo: bool) -> ToolRegistry {
    if demo {
        ToolRegistry::with_builtins()
    } else {
        ToolRegistry::new()
    }
}

fn is_help_token(arg: &str) -> bool {
    arg == "--help" || arg == "-h"
}

fn has_help(args: &[String]) -> bool {
    // A `--help`/`-h` after a `--` end-of-flags separator is a
    // positional value (query/code), not a help request.
    for arg in args {
        if arg == "--" {
            break;
        }
        if is_help_token(arg) {
            return true;
        }
    }
    false
}

/// Concise usage hint appended to subcommand argument errors, e.g.
/// `Run 'codemode search --help' for usage.` (never the full USAGE).
fn usage_hint(subcommand: &str) -> String {
    format!("\nRun 'codemode {subcommand} --help' for usage.")
}

/// Top-level subcommand for a (possibly nested) command label:
/// `plugin install` hints at `codemode plugin --help`.
fn hint_subcommand(command: &str) -> &str {
    command.split_whitespace().next().unwrap_or(command)
}

/// Reject an argument that looks like a flag where the command takes
/// none (unknown-flag error instead of silently treating it as a
/// query/code/path). Returns the error when `arg` is such a flag.
fn unknown_flag_error(command: &str, _usage: &str, arg: &str) -> Option<String> {
    if arg.starts_with("--") || (arg.starts_with('-') && arg.len() > 1) {
        Some(format!(
            "{command}: unknown flag '{arg}'{}",
            usage_hint(hint_subcommand(command))
        ))
    } else {
        None
    }
}

fn cmd_skill(args: &[String]) -> Result<(), String> {
    if has_help(args) {
        // `skill --help`: the dedicated concise skill usage.
        println_stdout(SKILL_USAGE)?;
        return Ok(());
    }
    if args.is_empty() {
        println_stdout(SKILL_TEXT)?;
        return Ok(());
    }
    let arg = &args[0];
    if let Some(error) = unknown_flag_error("skill", SKILL_USAGE, arg) {
        return Err(error);
    }
    Err(format!(
        "skill: unexpected argument '{arg}' (skill takes no arguments){}",
        usage_hint("skill")
    ))
}

/// A parsed `codemode servers <subcommand>` invocation.
#[derive(Debug, Clone, PartialEq, Eq)]
enum ServersCommand {
    Help,
    List,
    Remove { name: String },
    Reset,
}

/// Parse the arguments after `servers`: bare/`list` lists, `remove`
/// (alias `rm`) takes exactly one name, `reset` takes no arguments,
/// `--help`/`-h` is Help.
fn parse_servers_args(args: &[String]) -> Result<ServersCommand, String> {
    if args.is_empty() {
        return Ok(ServersCommand::List);
    }
    if matches!(args[0].as_str(), "list" | "remove" | "rm" | "reset") && has_help(&args[1..]) {
        return Ok(ServersCommand::Help);
    }
    match args[0].as_str() {
        "--help" | "-h" | "help" => Ok(ServersCommand::Help),
        "list" => {
            if args.len() > 1 {
                let arg = &args[1];
                if let Some(error) = unknown_flag_error("servers list", USAGE, arg) {
                    return Err(error);
                }
                return Err(format!(
                    "servers list: unexpected argument '{arg}'{}",
                    usage_hint("servers")
                ));
            }
            Ok(ServersCommand::List)
        }
        "remove" | "rm" => {
            if args.len() != 2 {
                return Err(format!(
                    "servers remove requires exactly one server name{}",
                    usage_hint("servers")
                ));
            }
            let name = &args[1];
            if name.starts_with('-') && name.len() > 1 {
                return Err(format!(
                    "servers remove: unknown flag '{name}'{}",
                    usage_hint("servers")
                ));
            }
            Ok(ServersCommand::Remove { name: name.clone() })
        }
        "reset" => {
            if args.len() > 1 {
                let arg = &args[1];
                if let Some(error) = unknown_flag_error("servers reset", USAGE, arg) {
                    return Err(error);
                }
                return Err(format!(
                    "servers reset: unexpected argument '{arg}'{}",
                    usage_hint("servers")
                ));
            }
            Ok(ServersCommand::Reset)
        }
        other => {
            if let Some(error) = unknown_flag_error("servers", USAGE, other) {
                return Err(error);
            }
            Err(format!(
                "servers: unknown subcommand '{other}'{}",
                usage_hint("servers")
            ))
        }
    }
}

fn cmd_servers(state_dir: &Path, args: &[String]) -> Result<(), String> {
    match parse_servers_args(args)? {
        ServersCommand::Help => {
            println_stdout(SERVERS_USAGE)?;
            Ok(())
        }
        ServersCommand::List => {
            // Read-only: `load_downstream_servers` never creates the
            // state dir, and stored `${VAR}` placeholders are printed
            // verbatim (never expanded).
            let servers = state::load_downstream_servers(state_dir)?;
            if servers.is_empty() {
                println_stdout("(none)")?;
            } else {
                for (name, def) in &servers {
                    println_stdout(&format!(
                        "{name}  {} ({} args)",
                        def.command,
                        def.args.len()
                    ))?;
                }
            }
            Ok(())
        }
        ServersCommand::Remove { name } => {
            if state::remove_downstream_server(state_dir, &name)? {
                println_stdout(&format!("removed '{name}'"))?;
                Ok(())
            } else {
                let servers = state::load_downstream_servers(state_dir)?;
                let configured = if servers.is_empty() {
                    "(none)".to_string()
                } else {
                    servers.keys().cloned().collect::<Vec<_>>().join(", ")
                };
                Err(format!(
                    "servers remove: server '{name}' not found (configured: {configured}){}",
                    usage_hint("servers")
                ))
            }
        }
        ServersCommand::Reset => {
            // Self-healing recovery: overwrite servers.json with {}
            // whether it is corrupt, present, or missing. Deliberately
            // does not load the existing file (a corrupt one must not
            // brick its own recovery command).
            state::reset_downstream_servers(state_dir)?;
            println_stdout(&format!(
                "reset servers in {} to {{}}",
                state_dir.join("servers.json").display()
            ))?;
            Ok(())
        }
    }
}

/// Pull every `--state-dir <path>` / `--state-dir=<path>`, every
/// `--demo`, and every `--index <path>` / `--index=<path>` out of the
/// argument list (before or after the subcommand); the first
/// remaining token is the command. A command-local `--index` wins
/// over a global one.
fn extract_global_flags(
    argv: &[String],
) -> Result<(PathBuf, bool, Option<PathBuf>, Vec<String>), String> {
    let mut state_dir = PathBuf::from(state::DEFAULT_STATE_DIR);
    let mut demo = false;
    let mut index_path: Option<PathBuf> = None;
    let mut rest = Vec::new();
    let mut index = 0;
    // Whether the subcommand token has been seen yet. An unknown flag
    // *before* the subcommand is a global-flag error (concise hint, no
    // USAGE dump); an unknown flag *after* it belongs to that
    // subcommand's own parser.
    let mut seen_command = false;
    while index < argv.len() {
        let arg = &argv[index];
        if arg == "--" {
            // End-of-flags separator: everything after it is a
            // positional for the subcommand, never a global flag.
            rest.push(arg.clone());
            index += 1;
            while index < argv.len() {
                rest.push(argv[index].clone());
                index += 1;
            }
            break;
        } else if arg == "--demo" {
            demo = true;
            index += 1;
        } else if arg == "--state-dir" {
            let value = argv
                .get(index + 1)
                .ok_or_else(|| "--state-dir requires a path".to_string())?;
            state_dir = PathBuf::from(value);
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--state-dir=") {
            if value.is_empty() {
                return Err("--state-dir requires a non-empty path".to_string());
            }
            state_dir = PathBuf::from(value);
            index += 1;
        } else if arg == "--index" {
            let value = argv
                .get(index + 1)
                .ok_or_else(|| "--index requires a path".to_string())?;
            index_path = Some(PathBuf::from(value));
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--index=") {
            if value.is_empty() {
                return Err("--index requires a non-empty path".to_string());
            }
            index_path = Some(PathBuf::from(value));
            index += 1;
        } else {
            if !seen_command
                && arg.starts_with('-')
                && arg.len() > 1
                && !matches!(arg.as_str(), "--help" | "-h" | "--version" | "-V")
            {
                return Err(format!(
                    "unknown flag '{arg}'\nRun 'codemode --help' for usage."
                ));
            }
            seen_command = true;
            rest.push(arg.clone());
            index += 1;
        }
    }
    Ok((state_dir, demo, index_path, rest))
}

/// `search` arguments: at most one positional query (quote a phrase
/// with spaces as one argument); unknown flags are rejected, never
/// treated as a query. No query defaults to "" (lists all tools).
fn parse_search_args(args: &[String]) -> Result<String, String> {
    let mut query: Option<String> = None;
    let mut end_of_flags = false;
    for arg in args {
        if !end_of_flags && arg == "--" {
            end_of_flags = true;
            continue;
        }
        if !end_of_flags && is_help_token(arg) {
            continue;
        }
        if !end_of_flags {
            if let Some(error) = unknown_flag_error("search", SEARCH_USAGE, arg) {
                return Err(error);
            }
        }
        if query.is_some() {
            return Err(format!(
                "search: unexpected extra argument '{arg}' (search takes at most one query; quote a phrase containing spaces as one argument){}",
                usage_hint("search")
            ));
        }
        query = Some(arg.clone());
    }
    Ok(query.unwrap_or_default())
}

async fn cmd_search(state_dir: &Path, demo: bool, args: &[String]) -> Result<(), String> {
    if has_help(args) {
        println_stdout(SEARCH_USAGE)?;
        return Ok(());
    }
    let query = parse_search_args(args)?;
    let runtime = build(state_dir, demo).await?;
    let result = runtime
        .invoke(&base::discover_id(), json!({"query": query}))
        .await
        .map_err(|error| format!("search failed in discover slot: {error}"))?;
    print_json(&result)
}

/// Where `execute` reads its JavaScript from: one inline code
/// argument, `-` (stdin), or `--file <path>` / `-f <path>`.
#[derive(Debug, Clone, PartialEq, Eq)]
enum ExecuteSource {
    Code(String),
    Stdin,
    File(PathBuf),
}

async fn cmd_execute(state_dir: &Path, demo: bool, args: &[String]) -> Result<(), String> {
    if has_help(args) {
        println_stdout(EXECUTE_USAGE)?;
        return Ok(());
    }
    let (source, language) = parse_execute_args(args)?;
    let code = match &source {
        ExecuteSource::Code(code) => code.clone(),
        ExecuteSource::Stdin => {
            use std::io::Read as _;
            let mut buffer = String::new();
            std::io::stdin()
                .read_to_string(&mut buffer)
                .map_err(|error| format!("execute: cannot read stdin: {error}"))?;
            buffer
        }
        ExecuteSource::File(path) => fs::read_to_string(path)
            .map_err(|error| format!("execute: cannot read file '{}': {error}", path.display()))?,
    };
    let runtime = build(state_dir, demo).await?;
    let result = runtime
        .invoke(
            &base::execute_id(),
            json!({"language": language, "code": code}),
        )
        .await
        .map_err(|error| format!("execute failed in execute slot: {error}"))?;
    // A guest failure is reported in the envelope (`ok: false`),
    // not as a CLI failure: the script ran and was shaped.
    print_json(&result)
}

/// `execute` arguments: exactly one code source — one positional
/// code argument or `-` (stdin), or `--file <path>` / `-f <path>`
/// (also `--file=<path>` / `-f=<path>`) — plus an optional
/// `--lang <language>` / `--lang=<language>` anywhere. Extra
/// positional arguments, unknown flags, a repeated `--file`, and
/// code together with `--file` are all rejected (never concatenated
/// or silently ignored).
fn parse_execute_args(args: &[String]) -> Result<(ExecuteSource, String), String> {
    let mut language = "js".to_string();
    let mut code_arg: Option<String> = None;
    let mut file_path: Option<PathBuf> = None;
    let mut end_of_flags = false;
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if !end_of_flags && arg == "--" {
            end_of_flags = true;
            index += 1;
        } else if end_of_flags {
            // After `--`, everything is a positional code argument,
            // even tokens starting with `-`.
            if code_arg.is_some() {
                return Err(format!(
                    "execute: unexpected extra argument '{arg}' (pass exactly one code argument, '-', or --file <path>; quote code containing spaces as one argument){}",
                    usage_hint("execute")
                ));
            }
            code_arg = Some(arg.clone());
            index += 1;
        } else if is_help_token(arg) {
            // Handled by `cmd_execute` before parsing; keep parsing
            // strict if called directly.
            return Err(format!(
                "execute: unknown flag '{arg}'{}",
                usage_hint("execute")
            ));
        } else if arg == "--lang" {
            let value = args.get(index + 1).ok_or_else(|| {
                format!(
                    "execute: --lang requires a language{}",
                    usage_hint("execute")
                )
            })?;
            language = value.to_lowercase();
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--lang=") {
            if value.is_empty() {
                return Err(format!(
                    "execute: --lang requires a non-empty language{}",
                    usage_hint("execute")
                ));
            }
            language = value.to_lowercase();
            index += 1;
        } else if arg == "--file" || arg == "-f" {
            let value = args.get(index + 1).ok_or_else(|| {
                format!("execute: --file requires a path{}", usage_hint("execute"))
            })?;
            if file_path.is_some() {
                return Err(format!(
                    "execute: conflicting --file/-f given more than once{}",
                    usage_hint("execute")
                ));
            }
            file_path = Some(PathBuf::from(value));
            index += 2;
        } else if let Some(value) = arg
            .strip_prefix("--file=")
            .or_else(|| arg.strip_prefix("-f="))
        {
            if value.is_empty() {
                return Err(format!(
                    "execute: --file requires a non-empty path{}",
                    usage_hint("execute")
                ));
            }
            if file_path.is_some() {
                return Err(format!(
                    "execute: conflicting --file/-f given more than once{}",
                    usage_hint("execute")
                ));
            }
            file_path = Some(PathBuf::from(value));
            index += 1;
        } else if let Some(error) = unknown_flag_error("execute", EXECUTE_USAGE, arg) {
            return Err(error);
        } else if code_arg.is_some() {
            return Err(format!(
                "execute: unexpected extra argument '{arg}' (pass exactly one code argument, '-', or --file <path>; quote code containing spaces as one argument){}",
                usage_hint("execute")
            ));
        } else {
            code_arg = Some(arg.clone());
            index += 1;
        }
    }
    if code_arg.is_some() && file_path.is_some() {
        return Err(format!(
            "execute: conflicting code argument and --file/-f: pass exactly one of <code>, -, or --file <path>{}",
            usage_hint("execute")
        ));
    }
    // No eager `--lang` rejection here: ANY language name flows
    // into the execute slot (matching `codemode mcp`), so language
    // plugins can handle custom languages. The base `run_script`
    // still rejects unknown languages inside the ScriptResult
    // envelope (`ok: false`) when no execute plugin intercepts them.
    let source = if let Some(path) = file_path {
        ExecuteSource::File(path)
    } else {
        match code_arg {
            Some(code) if code == "-" => ExecuteSource::Stdin,
            Some(code) => ExecuteSource::Code(code),
            None => return Err(format!("execute requires code{}", usage_hint("execute"))),
        }
    };
    Ok((source, language))
}

/// Outcome of one CLI stdout write (`Written` vs a closed pipe).
#[derive(Debug, PartialEq, Eq)]
enum StdoutWrite {
    Written,
    BrokenPipe,
}

/// Write `text` to `out` and flush, mapping a broken pipe to
/// [`StdoutWrite::BrokenPipe`] instead of an error (and never a
/// panic, unlike the println macro): piping CLI output to `head -c 100` or
/// `jq` closes the read end mid-stream, and that is a clean exit,
/// not a failure.
fn write_stdout_to<W: std::io::Write>(out: &mut W, text: &str) -> Result<StdoutWrite, String> {
    match out.write_all(text.as_bytes()).and_then(|()| out.flush()) {
        Ok(()) => Ok(StdoutWrite::Written),
        Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => Ok(StdoutWrite::BrokenPipe),
        Err(error) => Err(format!("failed to write to stdout: {error}")),
    }
}

/// Write `text` (exactly, no newline added) to CLI stdout through
/// [`write_stdout_to`], exiting `0` cleanly on a broken pipe.
fn print_stdout(text: &str) -> Result<(), String> {
    let mut out = std::io::stdout().lock();
    match write_stdout_to(&mut out, text)? {
        StdoutWrite::Written => Ok(()),
        StdoutWrite::BrokenPipe => std::process::exit(0),
    }
}

/// [`print_stdout`] with a trailing newline (the println shape).
fn println_stdout(text: &str) -> Result<(), String> {
    print_stdout(&format!("{text}\n"))
}

fn print_json(value: &Value) -> Result<(), String> {
    let text = serde_json::to_string(value)
        .map_err(|error| format!("failed to render result: {error}"))?;
    println_stdout(&text)
}

/// Extract a command-local `--index <path>` / `--index=<path>` flag;
/// everything else is a positional argument (unknown flags error).
fn parse_index_flag(
    command: &str,
    usage: &str,
    args: &[String],
) -> Result<(Option<PathBuf>, Vec<String>), String> {
    let mut index_path: Option<PathBuf> = None;
    let mut positional: Vec<String> = Vec::new();
    let mut index = 0;
    let _ = usage;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--index" {
            let value = args.get(index + 1).ok_or_else(|| {
                format!(
                    "{command}: --index requires a path{}",
                    usage_hint(hint_subcommand(command))
                )
            })?;
            index_path = Some(PathBuf::from(value));
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--index=") {
            if value.is_empty() {
                return Err(format!(
                    "{command}: --index requires a non-empty path{}",
                    usage_hint(hint_subcommand(command))
                ));
            }
            index_path = Some(PathBuf::from(value));
            index += 1;
        } else if arg.starts_with("--") {
            return Err(format!(
                "{command}: unknown flag '{arg}'{}",
                usage_hint(hint_subcommand(command))
            ));
        } else {
            positional.push(arg.clone());
            index += 1;
        }
    }
    Ok((index_path, positional))
}

/// A parsed `codemode plugin <subcommand>` invocation.
#[derive(Debug, Clone, PartialEq, Eq)]
enum PluginCommand {
    Help,
    SubcommandHelp {
        subcommand: String,
    },
    Reset,
    List {
        available: bool,
        index: Option<PathBuf>,
    },
    Install {
        source: String,
        index: Option<PathBuf>,
    },
    Remove {
        name: String,
    },
    New {
        dir: PathBuf,
        slot: String,
        name: Option<String>,
        replaces: bool,
    },
    Check {
        dir: PathBuf,
    },
}

/// Parse the arguments after `plugin`: a subcommand plus its own
/// flags/positionals. No subcommand (or a bare help flag) is `Help`,
/// which the caller prints as `PLUGIN_USAGE`; `<subcommand> --help`
/// is `SubcommandHelp`, printed as that subcommand's concise usage.
fn parse_plugin_args(args: &[String]) -> Result<PluginCommand, String> {
    if args.is_empty() {
        return Ok(PluginCommand::Help);
    }
    // `plugin help [<subcommand>]` / `plugin --help [<subcommand>]`.
    if matches!(args[0].as_str(), "--help" | "-h" | "help") {
        if args.len() > 1 {
            if let Some(canonical) = canonical_plugin_subcommand(&args[1]) {
                return Ok(PluginCommand::SubcommandHelp {
                    subcommand: canonical.to_string(),
                });
            }
        }
        return Ok(PluginCommand::Help);
    }
    // `<subcommand> --help` / `-h` (e.g. `plugin check --help`)
    // prints that subcommand's concise usage.
    if let Some(canonical) = canonical_plugin_subcommand(&args[0]) {
        if has_help(&args[1..]) {
            return Ok(PluginCommand::SubcommandHelp {
                subcommand: canonical.to_string(),
            });
        }
    }
    match args[0].as_str() {
        "--help" | "-h" | "help" => Ok(PluginCommand::Help),
        "list" => {
            let (available, index) = parse_plugin_list_args(&args[1..])?;
            Ok(PluginCommand::List { available, index })
        }
        "install" => {
            let (index, positional) = parse_index_flag("plugin install", PLUGIN_USAGE, &args[1..])?;
            if positional.len() != 1 {
                return Err(format!(
                    "plugin install requires exactly one source (local directory, github:owner/repo[/subpath][@ref], or index name){}",
                    usage_hint("plugin")
                ));
            }
            Ok(PluginCommand::Install {
                source: positional[0].clone(),
                index,
            })
        }
        "remove" | "rm" => {
            let name = parse_exactly_one_arg("plugin remove", &args[1..])?;
            Ok(PluginCommand::Remove { name })
        }
        "new" => {
            let (dir, slot, name, replaces) = parse_plugin_new_args(&args[1..])?;
            Ok(PluginCommand::New {
                dir,
                slot,
                name,
                replaces,
            })
        }
        "check" => {
            let dir = parse_exactly_one_arg("plugin check", &args[1..])?;
            Ok(PluginCommand::Check {
                dir: PathBuf::from(dir),
            })
        }
        "reset" => {
            if args.len() > 1 {
                return Err(format!(
                    "plugin reset takes no arguments{}",
                    usage_hint("plugin")
                ));
            }
            Ok(PluginCommand::Reset)
        }
        other => Err(format!(
            "unknown plugin subcommand '{other}'{}",
            usage_hint("plugin")
        )),
    }
}

/// `plugin list` arguments: optional `--available` and
/// `--index <path>` / `--index=<path>`, in any order; no positionals.
fn parse_plugin_list_args(args: &[String]) -> Result<(bool, Option<PathBuf>), String> {
    let mut available = false;
    let mut index_path: Option<PathBuf> = None;
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--available" {
            available = true;
            index += 1;
        } else if arg == "--index" {
            let value = args.get(index + 1).ok_or_else(|| {
                format!(
                    "plugin list: --index requires a path{}",
                    usage_hint("plugin")
                )
            })?;
            index_path = Some(PathBuf::from(value));
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--index=") {
            if value.is_empty() {
                return Err(format!(
                    "plugin list: --index requires a non-empty path{}",
                    usage_hint("plugin")
                ));
            }
            index_path = Some(PathBuf::from(value));
            index += 1;
        } else if arg.starts_with("--") {
            return Err(format!(
                "plugin list: unknown flag '{arg}'{}",
                usage_hint("plugin")
            ));
        } else {
            return Err(format!(
                "plugin list takes no positional arguments{}",
                usage_hint("plugin")
            ));
        }
    }
    if index_path.is_some() && !available {
        return Err(format!(
            "plugin list: --index requires --available{}",
            usage_hint("plugin")
        ));
    }
    Ok((available, index_path))
}

/// Exactly one non-flag positional argument (a plugin name for
/// `plugin remove`, a directory for `plugin check`).
fn parse_exactly_one_arg(command: &str, args: &[String]) -> Result<String, String> {
    if args.len() != 1 {
        return Err(format!(
            "{command} requires exactly one argument{}",
            usage_hint(hint_subcommand(command))
        ));
    }
    if args[0].starts_with("--") {
        return Err(format!(
            "{command}: unknown flag '{}'{}",
            args[0],
            usage_hint(hint_subcommand(command))
        ));
    }
    Ok(args[0].clone())
}

async fn cmd_plugin(
    state_dir: &Path,
    demo: bool,
    global_index: Option<&Path>,
    args: &[String],
) -> Result<(), String> {
    let command = parse_plugin_args(args)?;
    match command {
        PluginCommand::Help => {
            println_stdout(PLUGIN_USAGE)?;
            Ok(())
        }
        PluginCommand::SubcommandHelp { subcommand } => {
            println_stdout(plugin_subcommand_usage(&subcommand))?;
            Ok(())
        }
        PluginCommand::Reset => cmd_plugin_reset(state_dir),
        PluginCommand::List { available, index } => {
            // `--index` is extracted as a global flag anywhere in
            // argv, so it may arrive via `global_index` rather than
            // the list parser; either way it requires `--available`.
            if !available && (index.is_some() || global_index.is_some()) {
                return Err(format!(
                    "plugin list: --index requires --available{}",
                    usage_hint("plugin")
                ));
            }
            let index = index.or_else(|| global_index.map(Path::to_path_buf));
            cmd_plugin_list(state_dir, demo, available, index).await
        }
        PluginCommand::Install { source, index } => {
            let index = index.or_else(|| global_index.map(Path::to_path_buf));
            cmd_plugin_install(state_dir, demo, &source, index).await
        }
        PluginCommand::Remove { name } => cmd_plugin_remove(state_dir, demo, &name).await,
        PluginCommand::New {
            dir,
            slot,
            name,
            replaces,
        } => cmd_plugin_new(state_dir, &dir, &slot, name.as_deref(), replaces),
        PluginCommand::Check { dir } => cmd_plugin_check(state_dir, demo, &dir).await,
    }
}

async fn cmd_plugin_list(
    state_dir: &Path,
    demo: bool,
    available: bool,
    index_path: Option<PathBuf>,
) -> Result<(), String> {
    if available {
        let entries = dist::load_index(index_path.as_deref())?;
        print_stdout(&dist::format_index(&entries))
    } else {
        let runtime = build(state_dir, demo).await?;
        print_stack(&runtime)
    }
}

fn cmd_plugin_reset(state_dir: &Path) -> Result<(), String> {
    // Self-healing recovery: overwrite stack.json with
    // {"active":[]} whether it is corrupt, present, or missing.
    // Deliberately does not build a runtime (a corrupt stack must
    // not brick its own recovery command).
    state::reset_stack(state_dir)?;
    println_stdout(&format!(
        "reset plugin stack in {} to {{\"active\":[]}}",
        state_dir.join("stack.json").display()
    ))
}

fn cmd_plugin_new(
    state_dir: &Path,
    dir: &Path,
    slot: &str,
    name_override: Option<&str>,
    replaces: bool,
) -> Result<(), String> {
    let name =
        dist::scaffold_plugin_with_mode(dir, slot, name_override, replaces).map_err(|error| {
            if dist::is_valid_slot(slot) {
                error
            } else {
                format!("{error}{}", usage_hint("plugin"))
            }
        })?;
    println_stdout(&format!("created plugin '{name}' in {}", dir.display()))?;
    println_stdout(&format!(
        "  manifest: {}",
        dir.join("manifest.json").display()
    ))?;
    println_stdout(&format!(
        "  module:   {}",
        dir.join(format!("{slot}.js")).display()
    ))?;
    println_stdout(&format!(
        "  test:     {}",
        dir.join("test").join("check.js").display()
    ))?;
    let state_flag = state_dir_flag_arg(state_dir);
    println_stdout(&format!(
        "next: codemode{state_flag} plugin check {dir} && codemode{state_flag} plugin install {dir}",
        dir = dir.display()
    ))?;
    Ok(())
}

/// `plugin new` arguments: one positional directory plus
/// `--slot <slot>` (required) and optional `--name <slot>/<name>`
/// and `--replaces`, in any order.
fn parse_plugin_new_args(
    args: &[String],
) -> Result<(PathBuf, String, Option<String>, bool), String> {
    let mut dir: Option<PathBuf> = None;
    let mut slot: Option<String> = None;
    let mut name_override: Option<String> = None;
    let mut replaces = false;
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--slot" {
            let value = args.get(index + 1).ok_or_else(|| {
                format!("plugin new: --slot requires a slot{}", usage_hint("plugin"))
            })?;
            slot = Some(value.clone());
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--slot=") {
            if value.is_empty() {
                return Err(format!(
                    "plugin new: --slot requires a non-empty slot{}",
                    usage_hint("plugin")
                ));
            }
            slot = Some(value.to_string());
            index += 1;
        } else if arg == "--name" {
            let value = args.get(index + 1).ok_or_else(|| {
                format!(
                    "plugin new: --name requires a plugin name{}",
                    usage_hint("plugin")
                )
            })?;
            name_override = Some(value.clone());
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--name=") {
            if value.is_empty() {
                return Err(format!(
                    "plugin new: --name requires a non-empty plugin name{}",
                    usage_hint("plugin")
                ));
            }
            name_override = Some(value.to_string());
            index += 1;
        } else if arg == "--replaces" {
            replaces = true;
            index += 1;
        } else if arg.starts_with("--") {
            return Err(format!(
                "plugin new: unknown flag '{arg}'{}",
                usage_hint("plugin")
            ));
        } else if dir.is_some() {
            return Err(format!(
                "plugin new requires exactly one directory{}",
                usage_hint("plugin")
            ));
        } else {
            dir = Some(PathBuf::from(arg));
            index += 1;
        }
    }
    let dir =
        dir.ok_or_else(|| format!("plugin new requires a directory{}", usage_hint("plugin")))?;
    let slot = slot.ok_or_else(|| {
        format!(
            "plugin new requires --slot <{}>{}",
            dist::SLOTS.join("|"),
            usage_hint("plugin")
        )
    })?;
    if !dist::is_valid_slot(&slot) {
        return Err(format!(
            "invalid slot '{slot}': expected one of {}{}",
            dist::SLOTS.join("|"),
            usage_hint("plugin")
        ));
    }
    Ok((dir, slot, name_override, replaces))
}

async fn cmd_plugin_install(
    state_dir: &Path,
    demo: bool,
    source: &str,
    index_path: Option<PathBuf>,
) -> Result<(), String> {
    let entries = dist::load_index(index_path.as_deref())?;
    let resolved = dist::resolve_plugin_source(source, &entries, index_path.as_deref())?;
    let runtime = build(state_dir, demo).await?;
    let plugin = state::load_plugin_dir(resolved.dir())?;
    let digest = plugin.package_digest();
    let name = plugin.name().clone();
    if runtime.stack().contains(&name) {
        return Err(format!(
            "plugin '{name}' is already active; remove it first with 'codemode{} plugin remove {name}'",
            state_dir_flag_arg(state_dir)
        ));
    }
    let (mode, slot) = if let Some(slot) = &plugin.manifest.replaces {
        ("replaces", slot.as_str())
    } else if let Some(slot) = &plugin.manifest.extends {
        ("extends", slot.as_str())
    } else {
        ("extends", "?")
    };
    let requested: Vec<String> = plugin
        .manifest
        .required_capabilities
        .iter()
        .map(|grant| grant.effect.as_str().to_string())
        .collect();
    let badge = dist::capabilities_badge(&requested);
    // `plugin install` is a writing command: it may create the
    // state dir (so a rejected/failed install is still recorded in
    // `history.jsonl` on a fresh state dir). Read-only commands
    // never do this (see `state::build_runtime_with_registry`).
    state::ensure_layout(state_dir)?;
    println_stdout(&format!(
        "plugin '{name}' ({mode} {slot}): requested capabilities: {badge}"
    ))?;
    let report = runtime.submit(plugin.clone()).await;
    let checks = serde_json::to_value(&report.checks).unwrap_or(Value::Null);
    let checks_text = state::format_checks(&report);
    if !report.is_admitted() {
        state::append_history(
            state_dir,
            json!({"event": "install", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "rejected", "source": source, "capabilities": requested, "checks": checks}),
        );
        return Err(format!(
            "plugin '{name}' rejected (requested capabilities: {badge}):\n{checks_text}"
        ));
    }
    let admitted = report
        .into_admitted()
        .ok_or_else(|| format!("admission of '{name}' produced no token"))?;
    // Activate BEFORE printing any success confirmation (and before
    // persisting anything): an activation (load) failure must never
    // claim "admitted" on stdout, nor leave an orphan plugin file in
    // <state-dir>/plugins/ (or a stack entry pointing at it).
    if let Err(error) = runtime.activate(admitted).await {
        state::append_history(
            state_dir,
            json!({"event": "install", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "load_failed", "source": source, "error": error.to_string()}),
        );
        // Failure parity with `plugin check`: the header already went
        // to stdout; the multi-line rejection (with the check
        // breakdown) goes to stderr via the returned error, and
        // nothing claims "admitted" on stdout.
        return Err(format!(
            "activating plugin '{name}' failed: {error}:\n{checks_text}"
        ));
    }
    println_stdout(&format!("plugin '{name}' admitted"))?;
    println_stdout(&format!("package digest: {digest}"))?;
    println_stdout("host contracts: pass")?;
    print_stdout(&checks_text)?;
    state::persist_overlay(state_dir, &plugin)?;
    state::persist_stack(state_dir, &runtime)?;
    state::append_history(
        state_dir,
        json!({"event": "install", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "activated", "source": source, "capabilities": requested, "checks": checks}),
    );
    println_stdout(&format!("plugin '{name}' installed and activated"))?;
    Ok(())
}

async fn cmd_plugin_check(state_dir: &Path, demo: bool, dir: &Path) -> Result<(), String> {
    let runtime = build(state_dir, demo).await?;
    let plugin = state::load_plugin_dir(dir)?;
    let digest = plugin.package_digest();
    let name = plugin.name().clone();
    if runtime.stack().contains(&name) {
        return Err(format!(
            "plugin '{name}' is already active; remove it first with 'codemode{} plugin remove {name}' before re-checking",
            state_dir_flag_arg(state_dir)
        ));
    }
    let (mode, slot) = if let Some(slot) = &plugin.manifest.replaces {
        ("replaces", slot.as_str())
    } else if let Some(slot) = &plugin.manifest.extends {
        ("extends", slot.as_str())
    } else {
        ("extends", "?")
    };
    let requested: Vec<String> = plugin
        .manifest
        .required_capabilities
        .iter()
        .map(|grant| grant.effect.as_str().to_string())
        .collect();
    let badge = dist::capabilities_badge(&requested);
    println_stdout(&format!(
        "plugin '{name}' ({mode} {slot}): requested capabilities: {badge}"
    ))?;
    // Dry run: submit for admission, then activate on this
    // per-process throwaway runtime (never persisted, never written
    // to disk), so syntax/load failures with `tests: []` fail
    // `plugin check` identically to `plugin install`. Nothing is
    // persisted (no plugin file, no stack write, no history), so
    // `plugin list` is unchanged afterwards.
    let report = runtime.submit(plugin).await;
    let checks_text = state::format_checks(&report);
    if !report.is_admitted() {
        // Failure parity with `plugin install`: the header already
        // went to stdout; the multi-line rejection goes to stderr.
        return Err(format!(
            "plugin '{name}' rejected (requested capabilities: {badge}):\n{checks_text}"
        ));
    }
    let admitted = report
        .into_admitted()
        .ok_or_else(|| format!("admission of '{name}' produced no token"))?;
    // Activate (throwaway, per-process) BEFORE printing any success
    // confirmation: a load failure (e.g. a syntax error with
    // `tests: []`, which `submit` admits vacuously) must fail cleanly
    // without claiming "admitted" on stdout.
    if let Err(error) = runtime.activate(admitted).await {
        // Failure parity with `plugin install`: header on stdout,
        // multi-line rejection (with the check breakdown) on stderr.
        return Err(format!(
            "activating plugin '{name}' failed: {error}:\n{checks_text}"
        ));
    }
    // Success parity with `plugin install`: `admitted` before the
    // four check lines, all on stdout.
    println_stdout(&format!("plugin '{name}' admitted"))?;
    println_stdout(&format!("package digest: {digest}"))?;
    println_stdout("host contracts: pass")?;
    print_stdout(&checks_text)?;
    println_stdout(&format!("plugin '{name}' passed check (not installed)"))?;
    Ok(())
}

async fn cmd_plugin_remove(state_dir: &Path, demo: bool, name_arg: &str) -> Result<(), String> {
    let name = OverlayName::new(name_arg).map_err(|error| error.to_string())?;
    match build(state_dir, demo).await {
        Ok(runtime) => {
            let active_before: Vec<String> = runtime
                .stack()
                .iter()
                .map(|active| active.as_str().to_string())
                .collect();
            // Fully qualified: `Arc<Runtime>` autoderefs to `Drop::drop`
            // before `Runtime::drop` in method resolution.
            Runtime::drop(&runtime, &name)
                .await
                .map_err(|error| match error {
                    clay_core::Error::OverlayNotActive(not_active) => {
                        let listed = if active_before.is_empty() {
                            "(none)".to_string()
                        } else {
                            active_before.join(", ")
                        };
                        format!("plugin '{not_active}' is not active (active: {listed})")
                    }
                    other => format!("removing plugin '{name}' failed: {other}"),
                })?;
            state::persist_stack(state_dir, &runtime)?;
            state::append_history(
                state_dir,
                json!({"event": "remove", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "removed"}),
            );
            println_stdout(&format!("removed '{name}'"))?;
            Ok(())
        }
        Err(build_error) => {
            // Recovery: startup re-admission failed (e.g. a corrupt
            // or tampered persisted plugin), so a normal build/drop
            // cannot run. Edit <state-dir>/stack.json directly so a
            // broken persisted plugin never bricks
            // `codemode plugin remove <name>`.
            let removed = state::remove_from_stack(state_dir, &name).map_err(|error| {
                format!(
                    "removing plugin '{name}' failed: {error} \
                     (startup also failed: {build_error})"
                )
            })?;
            if !removed {
                let active = state::read_stack(state_dir).unwrap_or_default();
                let listed = if active.is_empty() {
                    "(none)".to_string()
                } else {
                    active
                        .iter()
                        .map(|candidate| candidate.as_str().to_string())
                        .collect::<Vec<_>>()
                        .join(", ")
                };
                return Err(format!("plugin '{name}' is not active (active: {listed})"));
            }
            state::append_history(
                state_dir,
                json!({"event": "remove", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "removed"}),
            );
            eprintln!(
                "warning: startup failed ({build_error}); \
                 removed '{name}' from {} directly",
                state_dir.join("stack.json").display()
            );
            println_stdout(&format!("removed '{name}'"))?;
            Ok(())
        }
    }
}

async fn cmd_inspect(state_dir: &Path, demo: bool, args: &[String]) -> Result<(), String> {
    if has_help(args) {
        println_stdout(INSPECT_USAGE)?;
        return Ok(());
    }
    let (pretty, slot) = parse_inspect_args(args)?;
    let runtime = build(state_dir, demo).await?;
    if let Some(slot_id) = slot {
        // Filtered inspect: parse `inspect_json()` and extract
        // `slots.<id>`; an unknown id lists the available slots.
        let text = runtime
            .inspect_json()
            .map_err(|error| format!("inspect failed: {error}"))?;
        let snapshot: Value =
            serde_json::from_str(&text).map_err(|error| format!("inspect failed: {error}"))?;
        let slots = snapshot.get("slots").and_then(Value::as_object);
        let available: Vec<String> = slots
            .map(|object| object.keys().cloned().collect())
            .unwrap_or_default();
        let extracted = slots.and_then(|object| object.get(&slot_id)).cloned();
        match extracted {
            Some(value) => {
                let rendered = if pretty {
                    serde_json::to_string_pretty(&value)
                } else {
                    serde_json::to_string(&value)
                }
                .map_err(|error| format!("inspect failed: {error}"))?;
                println_stdout(&rendered)?;
                return Ok(());
            }
            None => {
                let listed = if available.is_empty() {
                    "(none)".to_string()
                } else {
                    available.join(", ")
                };
                return Err(format!(
                    "inspect: unknown slot '{slot_id}' (available slots: {listed}){}",
                    usage_hint("inspect")
                ));
            }
        }
    }
    let text = if pretty {
        serde_json::to_string_pretty(&runtime.inspect())
            .map_err(|error| format!("inspect failed: {error}"))?
    } else {
        runtime
            .inspect_json()
            .map_err(|error| format!("inspect failed: {error}"))?
    };
    println_stdout(&text)
}

/// `inspect` arguments: optional `--pretty` (indented JSON) and
/// optional `--slot <id>` / `--slot=<id>` (print only that slot);
/// anything else is rejected (unknown flag / unexpected argument),
/// never silently ignored.
fn parse_inspect_args(args: &[String]) -> Result<(bool, Option<String>), String> {
    let mut pretty = false;
    let mut slot: Option<String> = None;
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--pretty" {
            pretty = true;
            index += 1;
        } else if arg == "--slot" {
            let value = args.get(index + 1).ok_or_else(|| {
                format!(
                    "inspect: --slot requires a slot id{}",
                    usage_hint("inspect")
                )
            })?;
            slot = Some(value.clone());
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--slot=") {
            if value.is_empty() {
                return Err(format!(
                    "inspect: --slot requires a non-empty slot id{}",
                    usage_hint("inspect")
                ));
            }
            slot = Some(value.to_string());
            index += 1;
        } else if arg.starts_with('-') {
            return Err(format!(
                "inspect: unknown flag '{arg}'{}",
                usage_hint("inspect")
            ));
        } else {
            return Err(format!(
                "inspect: unexpected argument '{arg}' (inspect takes no positional arguments){}",
                usage_hint("inspect")
            ));
        }
    }
    Ok((pretty, slot))
}

fn print_stack(runtime: &Runtime) -> Result<(), String> {
    let stack = runtime.stack();
    if stack.is_empty() {
        println_stdout("(base only)")
    } else {
        for name in stack {
            println_stdout(name.as_str())?;
        }
        Ok(())
    }
}

/// `import <path>`: read a standard MCP client config
/// (`mcpServers` / `mcp`), skip codemode self-references and
/// non-stdio entries with a stderr notice each, and merge the stdio
/// servers into `<state-dir>/servers.json` with `${VAR}` /
/// `{env:VAR}` placeholders preserved unexpanded.
/// `import` arguments: exactly one config path. Unknown flags are
/// rejected *before* the positional-count check, so
/// `import --bogus` reports the flag, not the arity.
fn parse_import_args(args: &[String]) -> Result<PathBuf, String> {
    for arg in args {
        if let Some(error) = unknown_flag_error("import", IMPORT_USAGE, arg) {
            return Err(error);
        }
    }
    if args.len() != 1 {
        return Err(format!(
            "import requires exactly one config path{}",
            usage_hint("import")
        ));
    }
    Ok(PathBuf::from(&args[0]))
}

async fn cmd_import(state_dir: &Path, args: &[String]) -> Result<(), String> {
    if has_help(args) {
        println_stdout(IMPORT_USAGE)?;
        return Ok(());
    }
    let path_buf = parse_import_args(args)?;
    let path = path_buf.as_path();
    let text = fs::read_to_string(path)
        .map_err(|error| format!("cannot read import config {}: {error}", path.display()))?;
    let imported = state::import_downstream_servers(state_dir, &text)?;
    for notice in &imported.notices {
        eprintln!("{notice}");
    }
    let servers_path = state_dir.join("servers.json");
    // Only point at stderr when something was actually skipped
    // (each skip produced a notice above); an empty-but-clean import
    // must not claim there are skips to look at.
    let skip_suffix = if imported.notices.is_empty() {
        ""
    } else {
        " (see stderr for skips)"
    };
    if imported.servers.is_empty() {
        println_stdout(&format!(
            "imported 0 downstream server(s) into {}{skip_suffix}",
            servers_path.display()
        ))?;
    } else {
        let names: Vec<&str> = imported.servers.keys().map(String::as_str).collect();
        println_stdout(&format!(
            "imported {} downstream server(s) into {}: {}{skip_suffix}",
            imported.servers.len(),
            servers_path.display(),
            names.join(", ")
        ))?;
    }
    Ok(())
}

async fn cmd_mcp(state_dir: &Path, demo: bool, args: &[String]) -> Result<(), String> {
    if has_help(args) {
        println_stdout(MCP_USAGE)?;
        return Ok(());
    }
    if let Some(arg) = args.first() {
        if let Some(error) = unknown_flag_error("mcp", MCP_USAGE, arg) {
            return Err(error);
        }
        return Err(format!(
            "mcp: unexpected argument '{arg}' (mcp takes no arguments){}",
            usage_hint("mcp")
        ));
    }
    mcp::serve_live(state_dir, registry(demo)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| item.to_string()).collect()
    }

    #[test]
    fn execute_args_extract_lang_stdin_and_file_sources() {
        assert_eq!(
            parse_execute_args(&strings(&["return 1;", "--lang", "javascript"])).unwrap(),
            (
                ExecuteSource::Code("return 1;".to_string()),
                "javascript".to_string()
            )
        );
        assert_eq!(
            parse_execute_args(&strings(&["--lang=js", "return 2;"])).unwrap(),
            (
                ExecuteSource::Code("return 2;".to_string()),
                "js".to_string()
            )
        );
        assert_eq!(
            parse_execute_args(&strings(&["return 3;"])).unwrap(),
            (
                ExecuteSource::Code("return 3;".to_string()),
                "js".to_string()
            )
        );
        // `-` reads JS from stdin; `--file`/`-f` read JS from a file.
        assert_eq!(
            parse_execute_args(&strings(&["-"])).unwrap(),
            (ExecuteSource::Stdin, "js".to_string())
        );
        assert_eq!(
            parse_execute_args(&strings(&["-", "--lang", "javascript"])).unwrap(),
            (ExecuteSource::Stdin, "javascript".to_string())
        );
        for args in [
            strings(&["--file", "script.js"]),
            strings(&["-f", "script.js"]),
            strings(&["--file=script.js"]),
            strings(&["-f=script.js"]),
        ] {
            assert_eq!(
                parse_execute_args(&args).unwrap(),
                (
                    ExecuteSource::File(PathBuf::from("script.js")),
                    "js".to_string()
                ),
                "{args:?}"
            );
        }
        // `--lang` is case-insensitive: JS/Js/JavaScript normalize.
        for (given, expected) in [
            ("JS", "js"),
            ("Js", "js"),
            ("javascript", "javascript"),
            ("JavaScript", "javascript"),
            ("JAVASCRIPT", "javascript"),
        ] {
            assert_eq!(
                parse_execute_args(&strings(&["return 1;", "--lang", given])).unwrap(),
                (
                    ExecuteSource::Code("return 1;".to_string()),
                    expected.to_string()
                ),
                "--lang {given}"
            );
            assert_eq!(
                parse_execute_args(&strings(&[&format!("--lang={given}"), "return 1;"]))
                    .unwrap()
                    .1,
                expected,
                "--lang={given}"
            );
        }
        // `--` passes code starting with `-` through as a positional.
        assert_eq!(
            parse_execute_args(&strings(&["--", "-return 1;"])).unwrap(),
            (
                ExecuteSource::Code("-return 1;".to_string()),
                "js".to_string()
            )
        );
        assert_eq!(
            parse_execute_args(&strings(&["--lang", "JS", "--", "--help"])).unwrap(),
            (ExecuteSource::Code("--help".to_string()), "js".to_string())
        );
        assert!(parse_execute_args(&[]).is_err());
        assert!(parse_execute_args(&strings(&["--lang"])).is_err());
        assert!(parse_execute_args(&strings(&["--file"])).is_err());
        // Strict: extra positionals and unknown flags are rejected,
        // never concatenated or treated as code.
        assert!(parse_execute_args(&strings(&["return 1;", "extra;"])).is_err());
        assert!(parse_execute_args(&strings(&["--bogus"])).is_err());
        assert!(parse_execute_args(&strings(&["-x"])).is_err());
        // Any `--lang` value now flows through to the execute slot
        // (no eager CLI rejection, matching `codemode mcp`): custom
        // languages reach execute plugins, and the base run_script
        // rejects unknown ones in the envelope. Values are
        // lowercased, in both `--lang <v>` and `--lang=<v>` forms.
        for (args, expected) in [
            (strings(&["return 1;", "--lang", "python"]), "python"),
            (strings(&["--lang=python", "return 1;"]), "python"),
            (strings(&["return 1;", "--lang", "Python"]), "python"),
            (strings(&["return 1;", "--lang", "ts"]), "ts"),
            (strings(&["return 1;", "--lang", "Rust"]), "rust"),
        ] {
            assert_eq!(
                parse_execute_args(&args).unwrap(),
                (
                    ExecuteSource::Code("return 1;".to_string()),
                    expected.to_string()
                ),
                "{args:?}"
            );
        }
        // Conflicting code + --file (including `-` + --file) is rejected.
        for args in [
            strings(&["return 1;", "--file", "script.js"]),
            strings(&["--file", "script.js", "return 1;"]),
            strings(&["-", "--file", "script.js"]),
            strings(&["--file", "a.js", "-f", "b.js"]),
        ] {
            let error = parse_execute_args(&args).unwrap_err();
            assert!(error.contains("conflicting"), "{args:?}: {error}");
        }
    }

    #[test]
    fn search_args_are_strict_about_flags_and_extra_positionals() {
        assert_eq!(parse_search_args(&[]).unwrap(), "");
        assert_eq!(parse_search_args(&strings(&["math"])).unwrap(), "math");
        assert_eq!(
            parse_search_args(&strings(&["math add"])).unwrap(),
            "math add"
        );
        assert!(parse_search_args(&strings(&["--unknown"])).is_err());
        assert!(parse_search_args(&strings(&["-x"])).is_err());
        assert!(parse_search_args(&strings(&["math", "extra"])).is_err());
        // `--` passes queries starting with `-` through cleanly.
        assert_eq!(parse_search_args(&strings(&["--", "-x"])).unwrap(), "-x");
        assert_eq!(
            parse_search_args(&strings(&["--", "--unknown"])).unwrap(),
            "--unknown"
        );
        assert_eq!(
            parse_search_args(&strings(&["--", "--help"])).unwrap(),
            "--help"
        );
        // Concise usage errors: specific error + hint, no USAGE dump.
        let error = parse_search_args(&strings(&["--unknown"])).unwrap_err();
        assert!(
            error.contains("Run 'codemode search --help' for usage."),
            "{error}"
        );
        assert!(!error.contains("Commands:"), "concise error: {error}");
        assert!(!has_help(&strings(&["--", "--help"])));
        assert!(has_help(&strings(&["--help"])));
    }

    #[test]
    fn inspect_args_parse_pretty_and_slot_flags() {
        assert_eq!(parse_inspect_args(&[]).unwrap(), (false, None));
        assert_eq!(
            parse_inspect_args(&strings(&["--pretty"])).unwrap(),
            (true, None)
        );
        assert_eq!(
            parse_inspect_args(&strings(&["--slot", "policy"])).unwrap(),
            (false, Some("policy".to_string()))
        );
        assert_eq!(
            parse_inspect_args(&strings(&["--pretty", "--slot=shape"])).unwrap(),
            (true, Some("shape".to_string()))
        );
        assert!(parse_inspect_args(&strings(&["--bogus"])).is_err());
        assert!(parse_inspect_args(&strings(&["extra"])).is_err());
        assert!(parse_inspect_args(&strings(&["--pretty", "extra"])).is_err());
        assert!(parse_inspect_args(&strings(&["--slot"])).is_err());
        assert!(parse_inspect_args(&strings(&["--slot="])).is_err());
        let error = parse_inspect_args(&strings(&["--bogus"])).unwrap_err();
        assert!(
            error.contains("Run 'codemode inspect --help' for usage."),
            "{error}"
        );
        assert!(!error.contains("Commands:"), "concise error: {error}");
    }

    #[test]
    fn state_dir_and_demo_flags_are_extracted_anywhere() {
        let (dir, demo, index_path, rest) =
            extract_global_flags(&strings(&["--state-dir", "/tmp/s", "search", "kv"])).unwrap();
        assert_eq!(dir, PathBuf::from("/tmp/s"));
        assert!(!demo);
        assert_eq!(index_path, None);
        assert_eq!(rest, strings(&["search", "kv"]));
        let (dir, demo, _, rest) =
            extract_global_flags(&strings(&["plugin", "list", "--state-dir=/tmp/t"])).unwrap();
        assert_eq!(dir, PathBuf::from("/tmp/t"));
        assert!(!demo);
        assert_eq!(rest, strings(&["plugin", "list"]));
        // `--demo` is recognized before or after the subcommand.
        let (_, demo, _, rest) = extract_global_flags(&strings(&[
            "--demo",
            "--state-dir",
            "/tmp/s",
            "search",
            "kv",
        ]))
        .unwrap();
        assert!(demo);
        assert_eq!(rest, strings(&["search", "kv"]));
        let (_, demo, _, rest) =
            extract_global_flags(&strings(&["search", "kv", "--demo"])).unwrap();
        assert!(demo);
        assert_eq!(rest, strings(&["search", "kv"]));
        // `--index` is likewise recognized before or after the subcommand.
        let (_, _, index_path, rest) = extract_global_flags(&strings(&[
            "--index",
            "/tmp/i.json",
            "plugin",
            "install",
            "policy/read-only",
        ]))
        .unwrap();
        assert_eq!(index_path, Some(PathBuf::from("/tmp/i.json")));
        assert_eq!(rest, strings(&["plugin", "install", "policy/read-only"]));
        let (_, _, index_path, rest) = extract_global_flags(&strings(&[
            "plugin",
            "list",
            "--available",
            "--index=/tmp/j.json",
        ]))
        .unwrap();
        assert_eq!(index_path, Some(PathBuf::from("/tmp/j.json")));
        assert_eq!(rest, strings(&["plugin", "list", "--available"]));
    }

    #[test]
    fn usage_lists_the_top_level_commands_including_servers() {
        for command in [
            "search [query]",
            "execute <code>",
            "import <path>",
            "inspect [--pretty] [--slot <id>]",
            "mcp",
            "servers list",
            "servers remove <name>",
            "servers reset",
            "skill",
            "plugin <subcommand>",
            "help [command]",
        ] {
            assert!(USAGE.contains(command), "USAGE missing {command}");
        }
        // The old flat plugin commands are gone from the top level.
        for flat in [
            "\n  index ",
            "\n  install ",
            "\n  new ",
            "\n  submit ",
            "\n  activate ",
            "\n  drop ",
            "\n  stack ",
        ] {
            assert!(!USAGE.contains(flat), "USAGE still lists flat {flat:?}");
        }
        assert!(!USAGE.to_lowercase().contains("overlay"));
        // Plugin subcommands live in PLUGIN_USAGE, not the top level.
        for subcommand in [
            "list [--available]",
            "install <source>",
            "remove <name>",
            "new <dir>",
            "check <dir>",
            "reset",
        ] {
            assert!(
                PLUGIN_USAGE.contains(subcommand),
                "PLUGIN_USAGE missing {subcommand}"
            );
        }
        assert!(PLUGIN_USAGE.contains("alias: rm"));
        assert!(PLUGIN_USAGE.contains("[--name <name>]"));
        assert!(PLUGIN_USAGE.contains("[--replaces]"));
        assert!(PLUGIN_USAGE.contains("--name <name>"));
        assert!(SERVERS_USAGE.contains("servers list"));
        assert!(
            SERVERS_USAGE.contains("servers remove <name>")
                || SERVERS_USAGE.contains("remove <name>")
        );
        assert!(
            SERVERS_USAGE.contains("servers reset"),
            "SERVERS_USAGE documents servers reset"
        );
        assert!(
            SERVERS_USAGE.contains("servers.json to {}"),
            "SERVERS_USAGE documents the servers reset target: {SERVERS_USAGE}"
        );
        assert!(
            PLUGIN_USAGE.contains("plugin reset") || PLUGIN_USAGE.contains("\n  reset"),
            "PLUGIN_USAGE documents plugin reset"
        );
        assert!(
            PLUGIN_USAGE.contains(r#"{"active":[]}"#),
            "PLUGIN_USAGE documents the plugin reset target: {PLUGIN_USAGE}"
        );
        assert!(
            MCP_USAGE.contains(
                "Reads newline-delimited JSON-RPC 2.0 on stdin (initialize, tools/list, tools/call for search/execute); writes responses on stdout; exits 0 on EOF."
            ),
            "MCP_USAGE carries the protocol hint:\n{MCP_USAGE}"
        );
        assert!(!SERVERS_USAGE.to_lowercase().contains("overlay"));
        assert!(PLUGIN_USAGE.contains("CODEMODE_GITHUB_BASE"));
        assert!(PLUGIN_USAGE.contains("<base>/<owner>/<repo>.git"));
        assert!(USAGE.contains("--version"));
        assert!(USAGE.contains("(hyphens sanitize - -> _"));
        assert!(USAGE.contains("my-server/list-issues -> mcp.my_server.list_issues"));
        // execute sources + return semantics + guest limits.
        assert!(USAGE.contains("--file <path>"), "USAGE missing --file");
        assert!(USAGE.contains("-f <path>"), "USAGE missing -f");
        assert!(USAGE.contains("return <value>;"), "USAGE missing return");
        assert!(
            USAGE.contains("REPL-style") && USAGE.contains("`return` is optional"),
            "USAGE missing REPL return semantics"
        );
        assert!(
            USAGE.contains("last expression returns automatically"),
            "USAGE missing last-expression return"
        );
        assert!(
            USAGE.contains("`undefined` -> `null`"),
            "USAGE missing undefined -> null"
        );
        assert!(
            USAGE.contains("await search(query)") && USAGE.contains("await tools.search(query)"),
            "USAGE missing in-script search"
        );
        assert!(
            EXECUTE_USAGE.contains("last expression returns automatically")
                && EXECUTE_USAGE.contains("await tools.search(query)")
                && EXECUTE_USAGE.contains("passed through the execute")
                && EXECUTE_USAGE.contains("prev({ code, language: \"js\" })"),
            "EXECUTE_USAGE missing REPL/search/lang passthrough:\n{EXECUTE_USAGE}"
        );
        for limits in ["2s", "32 MiB", "100 tool calls"] {
            assert!(USAGE.contains(limits), "USAGE missing limits {limits}");
        }
        assert!(!PLUGIN_USAGE.to_lowercase().contains("overlay"));
    }

    #[test]
    fn skill_text_covers_runtime_and_plugin_authoring() {
        assert!(SKILL_TEXT.contains("mcp.<server>.<tool>"));
        assert!(SKILL_TEXT.contains("clay:prev"));
        assert!(SKILL_TEXT.contains("clay:slot/"));
        assert!(SKILL_TEXT.contains("required_capabilities"));
        assert!(SKILL_TEXT.contains(r#""tests": ["test/check"]"#));
        assert!(SKILL_TEXT.contains(".js` stripped"));
        assert!(SKILL_TEXT.contains("codemode plugin install"));
        assert!(SKILL_TEXT.contains("codemode plugin new"));
        assert!(SKILL_TEXT.contains("codemode plugin list --available"));
        assert!(SKILL_TEXT.contains("codemode plugin check"));
        assert!(SKILL_TEXT.contains("codemode plugin remove"));
        assert!(SKILL_TEXT.contains("codemode plugin rm"));
        assert!(SKILL_TEXT.contains("throw new Error(...)"));
        assert!(SKILL_TEXT.contains("sanitize `-` -> `_`"));
        // execute `-`/`--file`, explicit-return semantics, and limits.
        assert!(SKILL_TEXT.contains("codemode execute -"));
        assert!(SKILL_TEXT.contains("--file <path>"));
        assert!(SKILL_TEXT.contains("-f <path>"));
        assert!(SKILL_TEXT.contains("return <value>;"));
        assert!(SKILL_TEXT.contains("REPL-style"));
        assert!(SKILL_TEXT.contains("`return` is optional"));
        assert!(SKILL_TEXT.contains("last expression returns automatically"));
        assert!(SKILL_TEXT.contains("`undefined` -> `null`"));
        assert!(SKILL_TEXT.contains("await search(query)"));
        assert!(SKILL_TEXT.contains("await tools.search(query)"));
        assert!(SKILL_TEXT.contains("passes through the execute slot"));
        assert!(SKILL_TEXT.contains("prev({ code, language: \"js\" })"));
        assert!(SKILL_TEXT.contains("mcp[\"my-server\"][\"list-issues\"]"));
        for limits in ["2s wall time", "32 MiB", "100 tool calls"] {
            assert!(SKILL_TEXT.contains(limits), "SKILL_TEXT missing {limits}");
        }
        assert!(SKILL_TEXT.contains("Object.keys(mcp)"));
        // Evolutionary AX clarity: effect signatures, prev vs
        // effects.* vs clay:slot/<id>, bare helpers, --demo KV, exits.
        assert!(SKILL_TEXT.contains("effects.catalog({ query })"));
        assert!(SKILL_TEXT.contains("effects.call({ tool, args })"));
        assert!(SKILL_TEXT.contains("effects.run_script({ code, language })"));
        assert!(SKILL_TEXT.contains("prev(input)"));
        assert!(SKILL_TEXT.contains("bypassing sibling plugins"));
        assert!(SKILL_TEXT.contains("clay:slot/<id>"));
        assert!(SKILL_TEXT.contains("under that slot's grants"));
        assert!(SKILL_TEXT.contains(r#"import ... from "helper""#));
        assert!(SKILL_TEXT.contains("not `./helper.js`"));
        assert!(SKILL_TEXT.contains("--name <name>"));
        assert!(SKILL_TEXT.contains("--replaces"));
        assert!(SKILL_TEXT.contains("per-process in-memory"));
        assert!(SKILL_TEXT.contains("codemode mcp"));
        assert!(SKILL_TEXT.contains(r#"{ "ok": false, "error": "..." }"#));
        assert!(SKILL_TEXT.contains("exits `0`"));
        assert!(SKILL_TEXT.contains("exits `1`"));
        assert!(SKILL_TEXT.contains("codemode servers list"));
        assert!(SKILL_TEXT.contains("codemode servers remove"));
        assert!(SKILL_TEXT.contains("--slot <id>"));
        assert!(SKILL_TEXT.contains("CODEMODE_GITHUB_BASE"));
        assert!(SKILL_TEXT.contains("<base>/<owner>/<repo>.git"));
        assert!(!SKILL_TEXT.contains("codemode install"));
        assert!(!SKILL_TEXT.contains("codemode new"));
        assert!(!SKILL_TEXT.contains("codemode index"));
        assert!(!SKILL_TEXT.to_lowercase().contains("overlay"));
        assert!(!USAGE.to_lowercase().contains("overlay"));
    }

    #[test]
    fn plugin_args_parse_every_subcommand() {
        assert_eq!(parse_plugin_args(&[]).unwrap(), PluginCommand::Help);
        assert_eq!(
            parse_plugin_args(&strings(&["--help"])).unwrap(),
            PluginCommand::Help
        );
        assert_eq!(
            parse_plugin_args(&strings(&["help"])).unwrap(),
            PluginCommand::Help
        );
        // `<subcommand> --help`/`-h` is that subcommand's concise
        // usage for every subcommand (`rm` canonicalizes to `remove`).
        for (sub, canonical) in [
            ("list", "list"),
            ("install", "install"),
            ("remove", "remove"),
            ("rm", "remove"),
            ("new", "new"),
            ("check", "check"),
            ("reset", "reset"),
        ] {
            for help in ["--help", "-h"] {
                assert_eq!(
                    parse_plugin_args(&strings(&[sub, help])).unwrap(),
                    PluginCommand::SubcommandHelp {
                        subcommand: canonical.to_string()
                    },
                    "{sub} {help}"
                );
            }
        }
        // `plugin help <subcommand>` / `plugin --help <subcommand>` too.
        assert_eq!(
            parse_plugin_args(&strings(&["help", "check"])).unwrap(),
            PluginCommand::SubcommandHelp {
                subcommand: "check".to_string()
            }
        );
        assert_eq!(
            parse_plugin_args(&strings(&["--help", "reset"])).unwrap(),
            PluginCommand::SubcommandHelp {
                subcommand: "reset".to_string()
            }
        );
        assert_eq!(
            parse_plugin_args(&strings(&["list"])).unwrap(),
            PluginCommand::List {
                available: false,
                index: None
            }
        );
        assert_eq!(
            parse_plugin_args(&strings(&["list", "--available"])).unwrap(),
            PluginCommand::List {
                available: true,
                index: None
            }
        );
        assert_eq!(
            parse_plugin_args(&strings(&["list", "--index", "/tmp/i.json", "--available"]))
                .unwrap(),
            PluginCommand::List {
                available: true,
                index: Some(PathBuf::from("/tmp/i.json"))
            }
        );
        assert_eq!(
            parse_plugin_args(&strings(&[
                "install",
                "policy/read-only",
                "--index=/tmp/i.json"
            ]))
            .unwrap(),
            PluginCommand::Install {
                source: "policy/read-only".to_string(),
                index: Some(PathBuf::from("/tmp/i.json"))
            }
        );
        assert_eq!(
            parse_plugin_args(&strings(&["remove", "policy/read-only"])).unwrap(),
            PluginCommand::Remove {
                name: "policy/read-only".to_string()
            }
        );
        // `rm` is an alias for `remove`.
        assert_eq!(
            parse_plugin_args(&strings(&["rm", "policy/read-only"])).unwrap(),
            PluginCommand::Remove {
                name: "policy/read-only".to_string()
            }
        );
        assert_eq!(
            parse_plugin_args(&strings(&["new", "my-plugin", "--slot", "policy"])).unwrap(),
            PluginCommand::New {
                dir: PathBuf::from("my-plugin"),
                slot: "policy".to_string(),
                name: None,
                replaces: false
            }
        );
        assert_eq!(
            parse_plugin_args(&strings(&[
                "new",
                "my-plugin",
                "--slot",
                "policy",
                "--name",
                "policy/custom",
                "--replaces"
            ]))
            .unwrap(),
            PluginCommand::New {
                dir: PathBuf::from("my-plugin"),
                slot: "policy".to_string(),
                name: Some("policy/custom".to_string()),
                replaces: true
            }
        );
        assert_eq!(
            parse_plugin_args(&strings(&["check", "my-plugin"])).unwrap(),
            PluginCommand::Check {
                dir: PathBuf::from("my-plugin")
            }
        );
        assert_eq!(
            parse_plugin_args(&strings(&["reset"])).unwrap(),
            PluginCommand::Reset
        );
        assert!(parse_plugin_args(&strings(&["reset", "extra"])).is_err());
        // Rejections: unknown subcommand, wrong arity, unknown flags.
        assert!(parse_plugin_args(&strings(&["bogus"])).is_err());
        assert!(parse_plugin_args(&strings(&["install"])).is_err());
        assert!(parse_plugin_args(&strings(&["install", "a", "b"])).is_err());
        assert!(parse_plugin_args(&strings(&["remove"])).is_err());
        assert!(parse_plugin_args(&strings(&["remove", "a", "b"])).is_err());
        assert!(parse_plugin_args(&strings(&["rm"])).is_err());
        assert!(parse_plugin_args(&strings(&["check"])).is_err());
        assert!(parse_plugin_args(&strings(&["check", "--bogus"])).is_err());
        assert!(parse_plugin_args(&strings(&["list", "--bogus"])).is_err());
        assert!(parse_plugin_args(&strings(&["list", "extra"])).is_err());
        assert!(parse_plugin_args(&strings(&["new", "x"])).is_err());
    }

    #[test]
    fn plugin_index_and_new_args_parse_flags_anywhere() {
        let (index_path, positional) = parse_index_flag(
            "plugin install",
            PLUGIN_USAGE,
            &strings(&["policy/read-only", "--index", "/tmp/i.json"]),
        )
        .unwrap();
        assert_eq!(index_path, Some(PathBuf::from("/tmp/i.json")));
        assert_eq!(positional, strings(&["policy/read-only"]));
        let (index_path, positional) = parse_index_flag(
            "plugin list",
            PLUGIN_USAGE,
            &strings(&["--index=/tmp/i.json"]),
        )
        .unwrap();
        assert_eq!(index_path, Some(PathBuf::from("/tmp/i.json")));
        assert!(positional.is_empty());
        assert!(parse_index_flag("plugin list", PLUGIN_USAGE, &strings(&["--bogus"])).is_err());
        assert!(parse_index_flag("plugin list", PLUGIN_USAGE, &strings(&["--index"])).is_err());

        let (available, index_path) =
            parse_plugin_list_args(&strings(&["--available", "--index", "/tmp/i.json"])).unwrap();
        assert!(available);
        assert_eq!(index_path, Some(PathBuf::from("/tmp/i.json")));
        let (available, _) = parse_plugin_list_args(&strings(&[])).unwrap();
        assert!(!available);
        assert!(parse_plugin_list_args(&strings(&["--index"])).is_err());
        assert!(parse_plugin_list_args(&strings(&["positional"])).is_err());

        let (dir, slot, name, replaces) =
            parse_plugin_new_args(&strings(&["my-plugin", "--slot", "policy"])).unwrap();
        assert_eq!(dir, PathBuf::from("my-plugin"));
        assert_eq!(slot, "policy");
        assert_eq!(name, None);
        assert!(!replaces);
        let (dir, slot, name, replaces) =
            parse_plugin_new_args(&strings(&["--slot=shape", "x", "--name", "shape/custom"]))
                .unwrap();
        assert_eq!(dir, PathBuf::from("x"));
        assert_eq!(slot, "shape");
        assert_eq!(name.as_deref(), Some("shape/custom"));
        assert!(!replaces);
        let (dir, slot, name, replaces) = parse_plugin_new_args(&strings(&[
            "x",
            "--slot",
            "shape",
            "--replaces",
            "--name=shape/custom",
        ]))
        .unwrap();
        assert_eq!(dir, PathBuf::from("x"));
        assert_eq!(slot, "shape");
        assert_eq!(name.as_deref(), Some("shape/custom"));
        assert!(replaces);
        assert!(parse_plugin_new_args(&strings(&["x"])).is_err());
        assert!(parse_plugin_new_args(&strings(&["--slot", "policy"])).is_err());
        assert!(parse_plugin_new_args(&strings(&["a", "b", "--slot", "policy"])).is_err());
        // A bad --slot value names the slot and carries the concise
        // plugin usage hint (never the full PLUGIN_USAGE dump).
        let error = parse_plugin_new_args(&strings(&["x", "--slot", "bogus"])).unwrap_err();
        assert!(error.contains("invalid slot 'bogus'"), "{error}");
        assert!(
            error.contains("\nRun 'codemode plugin --help' for usage."),
            "{error}"
        );
        assert!(!error.contains("Subcommands:"), "{error}");
    }

    #[test]
    fn servers_args_parse_list_remove_and_help() {
        assert_eq!(parse_servers_args(&[]).unwrap(), ServersCommand::List);
        assert_eq!(
            parse_servers_args(&strings(&["list"])).unwrap(),
            ServersCommand::List
        );
        assert_eq!(
            parse_servers_args(&strings(&["--help"])).unwrap(),
            ServersCommand::Help
        );
        assert_eq!(
            parse_servers_args(&strings(&["-h"])).unwrap(),
            ServersCommand::Help
        );
        assert_eq!(
            parse_servers_args(&strings(&["remove", "my-server"])).unwrap(),
            ServersCommand::Remove {
                name: "my-server".to_string()
            }
        );
        assert_eq!(
            parse_servers_args(&strings(&["rm", "my-server"])).unwrap(),
            ServersCommand::Remove {
                name: "my-server".to_string()
            }
        );
        assert_eq!(
            parse_servers_args(&strings(&["reset"])).unwrap(),
            ServersCommand::Reset
        );
        assert_eq!(
            parse_servers_args(&strings(&["reset", "--help"])).unwrap(),
            ServersCommand::Help
        );
        assert!(parse_servers_args(&strings(&["remove"])).is_err());
        assert!(parse_servers_args(&strings(&["remove", "a", "b"])).is_err());
        assert!(parse_servers_args(&strings(&["list", "extra"])).is_err());
        assert!(parse_servers_args(&strings(&["reset", "extra"])).is_err());
        assert!(parse_servers_args(&strings(&["bogus"])).is_err());
        let error = parse_servers_args(&strings(&["bogus"])).unwrap_err();
        assert!(
            error.contains("Run 'codemode servers --help' for usage."),
            "{error}"
        );
        assert!(!error.contains("Commands:"), "concise error: {error}");
    }

    #[test]
    fn subcommand_errors_are_concise_with_usage_hint() {
        // Every subcommand's flag/arity error is
        // `<specific>\nRun 'codemode <subcmd> --help' for usage.`
        // and never dumps the full USAGE.
        let cases: Vec<(String, &str)> = vec![
            (
                parse_search_args(&strings(&["--bogus"])).unwrap_err(),
                "codemode search --help",
            ),
            (
                parse_execute_args(&strings(&["--bogus"])).unwrap_err(),
                "codemode execute --help",
            ),
            (
                parse_inspect_args(&strings(&["--bogus"])).unwrap_err(),
                "codemode inspect --help",
            ),
            (
                parse_plugin_args(&strings(&["bogus"])).unwrap_err(),
                "codemode plugin --help",
            ),
            (
                parse_plugin_args(&strings(&["install"])).unwrap_err(),
                "codemode plugin --help",
            ),
            (
                parse_plugin_new_args(&strings(&["x"])).unwrap_err(),
                "codemode plugin --help",
            ),
            (
                parse_servers_args(&strings(&["remove"])).unwrap_err(),
                "codemode servers --help",
            ),
        ];
        for (error, hint) in cases {
            assert!(
                error.contains(&format!("Run '{hint}' for usage.")),
                "missing hint {hint}: {error}"
            );
            assert!(!error.contains("Commands:"), "full USAGE leaked: {error}");
            assert!(!error.contains("Options:"), "full USAGE leaked: {error}");
        }
        // Global-flag extraction stops at `--`.
        let (_, _, _, rest) = extract_global_flags(&strings(&["search", "--", "--demo"])).unwrap();
        assert_eq!(rest, strings(&["search", "--", "--demo"]));
    }

    #[test]
    fn dedicated_subcommand_usages_and_help_topics() {
        for (usage, needle) in [
            (SEARCH_USAGE, "search [query]"),
            (EXECUTE_USAGE, "execute <code>"),
            (EXECUTE_USAGE, "--file <path>"),
            (EXECUTE_USAGE, "return <value>;"),
            (INSPECT_USAGE, "inspect [--pretty] [--slot <id>]"),
            (IMPORT_USAGE, "import <path>"),
            (MCP_USAGE, "Usage: codemode"),
            (SKILL_USAGE, "Usage: codemode"),
            (SKILL_USAGE, "skill"),
        ] {
            assert!(usage.contains(needle), "usage missing {needle:?}:\n{usage}");
            assert!(
                !usage.to_lowercase().contains("overlay"),
                "public usage must say Plugin, never the internal term:\n{usage}"
            );
            assert!(
                usage.lines().count() < USAGE.lines().count(),
                "dedicated usage must be concise:\n{usage}"
            );
        }
        // Per-plugin-subcommand usages are concise and specific.
        for (subcommand, usage, needle) in [
            ("list", PLUGIN_LIST_USAGE, "plugin list [--available]"),
            ("install", PLUGIN_INSTALL_USAGE, "plugin install <source>"),
            ("remove", PLUGIN_REMOVE_USAGE, "plugin remove <name>"),
            ("new", PLUGIN_NEW_USAGE, "plugin new <dir>"),
            ("check", PLUGIN_CHECK_USAGE, "plugin check <dir>"),
            ("reset", PLUGIN_RESET_USAGE, "plugin reset"),
        ] {
            assert_eq!(plugin_subcommand_usage(subcommand), usage, "{subcommand}");
            assert!(
                usage.contains(needle),
                "{subcommand} usage missing {needle:?}:\n{usage}"
            );
            assert!(
                usage.lines().count() < PLUGIN_USAGE.lines().count(),
                "{subcommand} usage must be concise:\n{usage}"
            );
            assert!(
                !usage.to_lowercase().contains("overlay"),
                "public usage must say Plugin:\n{usage}"
            );
        }
        assert_eq!(canonical_plugin_subcommand("rm"), Some("remove"));
        assert_eq!(canonical_plugin_subcommand("bogus"), None);
        assert_eq!(plugin_subcommand_usage("bogus"), PLUGIN_USAGE);
        // `codemode help <subcommand>` topics map to the same constants.
        assert_eq!(usage_for_help_topic("search"), Some(SEARCH_USAGE));
        assert_eq!(usage_for_help_topic("execute"), Some(EXECUTE_USAGE));
        assert_eq!(usage_for_help_topic("inspect"), Some(INSPECT_USAGE));
        assert_eq!(usage_for_help_topic("import"), Some(IMPORT_USAGE));
        assert_eq!(usage_for_help_topic("mcp"), Some(MCP_USAGE));
        assert_eq!(usage_for_help_topic("skill"), Some(SKILL_USAGE));
        assert_eq!(usage_for_help_topic("plugin"), Some(PLUGIN_USAGE));
        assert_eq!(usage_for_help_topic("servers"), Some(SERVERS_USAGE));
        assert_eq!(usage_for_help_topic("bogus"), None);
        let error = print_help_topic("bogus").unwrap_err();
        assert_eq!(
            error,
            "unknown command 'bogus'\nRun 'codemode --help' for usage."
        );
    }

    #[test]
    fn unknown_global_flag_is_concise_but_subcommand_flags_stay_local() {
        for argv in [
            strings(&["--bogus"]),
            strings(&["--bogus", "search"]),
            strings(&["--state-dir", "/tmp/s", "--bogus"]),
            strings(&["--demo", "--bogus", "execute"]),
        ] {
            let error = extract_global_flags(&argv).unwrap_err();
            assert_eq!(
                error, "unknown flag '--bogus'\nRun 'codemode --help' for usage.",
                "{argv:?}"
            );
        }
        // After the subcommand token, an unknown flag is left for
        // that subcommand's parser (its own concise hint).
        let (_, _, _, rest) = extract_global_flags(&strings(&["search", "--bogus"])).unwrap();
        assert_eq!(rest, strings(&["search", "--bogus"]));
        // `--version`/`-V`/`--help`/`-h` before a command are not
        // mistaken for unknown global flags.
        for flag in ["--version", "-V", "--help", "-h"] {
            let (_, _, _, rest) = extract_global_flags(&strings(&[flag])).unwrap();
            assert_eq!(rest, strings(&[flag]));
        }
    }

    #[test]
    fn import_args_reject_unknown_flags_before_arity() {
        assert_eq!(
            parse_import_args(&strings(&["config.json"])).unwrap(),
            PathBuf::from("config.json")
        );
        // `--bogus` alone and with an extra positional both report
        // the flag, not "requires exactly one config path".
        for args in [
            strings(&["--bogus"]),
            strings(&["--bogus", "extra"]),
            strings(&["config.json", "--bogus"]),
        ] {
            let error = parse_import_args(&args).unwrap_err();
            assert!(
                error.contains("import: unknown flag '--bogus'"),
                "{args:?}: {error}"
            );
            assert!(
                error.contains("Run 'codemode import --help' for usage."),
                "{error}"
            );
        }
        let error = parse_import_args(&[]).unwrap_err();
        assert!(
            error.contains("import requires exactly one config path"),
            "{error}"
        );
    }

    #[test]
    fn state_dir_flag_arg_only_for_custom_state_dirs() {
        assert_eq!(state_dir_flag_arg(Path::new("./.clay-codemode")), "");
        assert_eq!(state_dir_flag_arg(Path::new(".clay-codemode")), "");
        assert_eq!(
            state_dir_flag_arg(Path::new("/tmp/custom-state")),
            " --state-dir /tmp/custom-state"
        );
    }

    #[test]
    fn skill_text_documents_effect_returns_and_grants_grants() {
        // Bare array vs wrapped prev() result, raw call result, and
        // the run_script envelope (with the `lang` alias).
        for needle in [
            "effects.catalog({ query })` returns a **bare `ToolDescriptor[]` array",
            "`prev(input)` returns `{ tools: ToolDescriptor[] }`",
            "effects.call({ tool, args })` returns the raw tool result",
            "effects.run_script({ code, language })` (also accepts `lang`, plus optional `timeout_ms` / `max_calls` guest-budget attenuation clamped to the 2000 ms / 100-call host ceilings) returns `{ ok, value, logs, error, stats }`",
            "`grants.grants`** (`[{ \"effect\": \"...\", \"constraint\": null }]`) is the authoritative capability list checked against `parent_slot`",
            "`grants.capabilities` is informational",
        ] {
            assert!(SKILL_TEXT.contains(needle), "SKILL_TEXT missing {needle:?}");
        }
    }

    #[test]
    fn skill_text_manifest_example_is_valid_and_declares_slots_note_is_explicit() {
        // The manifest example uses a valid minimal schema object
        // (not the old misleading `{"<copy ...>": true}` placeholder
        // key, which reads as a real schema property), with the
        // copy-from-inspect note kept as a comment.
        for needle in [
            r#""input_schema": { "type": "object" } /* copy slots.<slot>.input_schema from inspect --slot <slot> */"#,
            r#""output_schema": { "type": "object" } /* copy slots.<slot>.output_schema from inspect --slot <slot> */"#,
            "must also include `<dir>/<id>.js` as the initial module for each declared slot `<id>`",
            "declares_slots",
        ] {
            assert!(SKILL_TEXT.contains(needle), "SKILL_TEXT missing {needle:?}");
        }
        assert!(
            !SKILL_TEXT.contains("<copy slots.discover.input_schema from inspect>"),
            "misleading placeholder schema key must be gone"
        );
        assert!(
            !SKILL_TEXT.contains(r#""<copy slots."#),
            "no placeholder-as-schema-key example may remain"
        );
    }

    #[test]
    fn plugin_list_index_requires_available() {
        // Direct list-arg parsing: `--index` without `--available`
        // is a clear usage error (both spellings, either order).
        for args in [
            strings(&["--index", "/tmp/i.json"]),
            strings(&["--index=/tmp/i.json"]),
        ] {
            let error = parse_plugin_list_args(&args).unwrap_err();
            assert!(
                error.contains("plugin list: --index requires --available"),
                "{args:?}: {error}"
            );
            assert!(
                error.contains("Run 'codemode plugin --help' for usage."),
                "{error}"
            );
            assert!(!error.contains("Subcommands:"), "concise error: {error}");
        }
        // Through the full plugin parser too (`--available` first
        // would be required; here the global-flag path in
        // `cmd_plugin` applies the same rule to a global `--index`).
        let error = parse_plugin_args(&strings(&["list", "--index", "/tmp/i.json"])).unwrap_err();
        assert!(
            error.contains("plugin list: --index requires --available"),
            "{error}"
        );
        // With `--available` the index is accepted (any order).
        assert_eq!(
            parse_plugin_list_args(&strings(&["--index", "/tmp/i.json", "--available"])).unwrap(),
            (true, Some(PathBuf::from("/tmp/i.json")))
        );
        assert_eq!(
            parse_plugin_list_args(&strings(&["--available", "--index=/tmp/i.json"])).unwrap(),
            (true, Some(PathBuf::from("/tmp/i.json")))
        );
        assert_eq!(parse_plugin_list_args(&[]).unwrap(), (false, None));
    }

    /// Test double: a writer whose pipe is already closed.
    struct BrokenPipeWriter;
    impl std::io::Write for BrokenPipeWriter {
        fn write(&mut self, _buf: &[u8]) -> std::io::Result<usize> {
            Err(std::io::Error::from(std::io::ErrorKind::BrokenPipe))
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn stdout_writer_treats_broken_pipe_as_clean_exit() {
        // A closed pipe (piped to `head -c 100` / `jq`) is reported
        // as BrokenPipe, never as an error and never a panic.
        assert_eq!(
            write_stdout_to(&mut BrokenPipeWriter, "hello\n").unwrap(),
            StdoutWrite::BrokenPipe
        );
        // A healthy writer receives the bytes verbatim and flushes.
        let mut sink: Vec<u8> = Vec::new();
        assert_eq!(
            write_stdout_to(&mut sink, "hello\n").unwrap(),
            StdoutWrite::Written
        );
        assert_eq!(sink, b"hello\n");
    }
}
