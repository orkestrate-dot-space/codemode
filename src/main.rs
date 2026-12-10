//! `codemode`: the file-backed Clay codemode CLI.
//!
//! Commands: `search <query>`, `execute <code> [--lang js]`,
//! `import <path>`, `inspect`, `mcp`, `skill`, and
//! `plugin <list|install|remove|new|check>`, with
//! `--state-dir <path>` (default `./.clay-codemode`) and `--demo`
//! (register the built-in demo tools; without it the registry starts
//! empty so real users see only their imported downstream MCP tools).
//!
//! Every command rebuilds the `Runtime` from the fixed base and
//! re-admits every persisted active plugin through
//! `submit()` + `activate()` (zero-trusted restore, I3) — see
//! `state.rs`. There is no path from disk to running code that
//! skips admission.

use std::fs;
use std::path::{Path, PathBuf};

use clay_core::{OverlayName, Runtime};
use codemode::effects::ToolRegistry;
use codemode::{base, dist, mcp, state};
use serde_json::{json, Value};

const USAGE: &str = "\
codemode — single-tool MCP gateway over Clay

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
                          `await mcp.<server>.<tool>(args)` (downstream
                          servers, see `import`), and console.log.
                          Use `return <value>;` to produce a value:
                          expression-only scripts return `null` unless
                          `return` is used. Default guest limits: 2s
                          wall time, 32 MiB memory, 100 tool calls.
                          (hyphens sanitize - -> _, e.g. my-server/list-issues -> mcp.my_server.list_issues)
  import <path>           Import downstream stdio MCP servers from a client
                          config (mcpServers / mcp) into <state-dir>/servers.json;
                          codemode self-references and non-stdio entries are
                          skipped (stderr). Guest scripts then reach them as
                          mcp.<server>.<tool>(args) / tools.call(<server>/<tool>, args).
  inspect [--pretty]        Print runtime.inspect_json() (indented with --pretty)
  mcp                     Run the stdio JSON-RPC MCP server (search/execute tools)
  skill                   Print a compact agent cheat-sheet for using and extending codemode
  plugin <subcommand>     Manage plugins; run `codemode plugin --help` for subcommands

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
  new <dir> --slot <slot> Scaffold a plugin directory (slot: discover|execute|policy|shape)
  check <dir>             Dry-run admission for a plugin directory (schema, capability,
                          budget, declared tests, plus throwaway activation on a
                          per-process runtime); prints the report without installing
                          (nothing is persisted).

Options:
  --index <path>          Index file for `plugin list --available` / `plugin install`
                          (default: embedded index.json)
  --state-dir <path>      State directory (default ./.clay-codemode); see `codemode --help`.
  --demo                  Register the built-in demo tools; see `codemode --help`.
  CODEMODE_GITHUB_BASE <base>
                          Override the github: clone base; clone URL is
                          <base>/<owner>/<repo>.git (default https://github.com).";

const SKILL_TEXT: &str = "\
# codemode — agent quick reference

## 1. Calling tools (Runtime AX)
- `codemode search <query>` -> discovers tools (empty unless servers imported or `--demo`).
- `codemode execute '<code>'` -> runs ES2020 JS in QuickJS (zero ambient fs/net/env):
  - Code source: exactly one of `'<code>'`, `-` (stdin: `codemode execute -`), or `--file <path>` / `-f <path>` (a JS file) — never both code and `--file`.
  - Return/limits: use explicit `return <value>;` to produce a value; expression-only scripts (no `return`) return `null`. Default guest limits: 2s wall time, 32 MiB memory, 100 tool calls per script.
  - Downstream MCP tools: `await mcp.<server>.<tool>(args)` (hyphens in server/tool names sanitize `-` -> `_`, e.g. `my-server/list-issues` is reached as `mcp.my_server.list_issues(args)`); an unknown `mcp.<server>` throws a `TypeError` listing the available servers, and `Object.keys(mcp)` lists them.
  - Any tool by id:       `await tools.call(\"<name>\", args)`
  - Parallel calls:       `await Promise.all([...])`; `console.log(...)` -> `logs[]`
- `codemode inspect` -> JSON snapshot of active slots, grants, schemas, and admissions.

## 2. Authoring plugins (Evolutionary AX)
A plugin directory contains `manifest.json` + ES2020 `.js` files. Scaffold one with `codemode plugin new <dir> --slot <discover|execute|policy|shape>` (exact slot schemas, a `clay:prev` pass-through module, and a passing declared test pre-filled), verify it with `codemode plugin check <dir>`, then `codemode plugin install <dir>`:
- Distribution: `codemode plugin list --available [--index <path>]` lists starter plugins with slot, mode, and a capabilities badge (`none` / `catalog` / `call`). `codemode plugin list` shows active plugins, one per line. `codemode plugin install <source> [--index <path>]` resolves a local directory, a `github:owner/repo[/subpath][@ref]` source (git-cloned), or a short index name; it prints the requested capabilities + admission checks and activates only if admitted. `codemode plugin check <dir>` runs the same admission checks (submit plus throwaway activation, so `plugin check` == `plugin install` for load failures such as syntax errors with `tests: []`) as a dry run, without persisting or installing. `CODEMODE_GITHUB_BASE` overrides the `github:` clone base: the clone URL is `<base>/<owner>/<repo>.git` (default `https://github.com/<owner>/<repo>.git`).
- Lifecycle: `codemode plugin remove <name>` (alias `codemode plugin rm <name>`) deactivates an active plugin; previous definitions return.
- Auto-discovery: `<dir>/<slot>.js` becomes module `<slot>`; `<dir>/test/check.js` becomes module `\"test/check\"` (relative path, `.js` stripped).
- Module entry: `export default async function main(input, effects) { ... }`
- Slots & grants: `discover` (`catalog`), `execute` (`run_script`), `policy` (`call`), `shape` (grants: `[]`).
- Blocking with `policy`: a `policy` plugin blocks a tool call by throwing (`throw new Error(...)`); the guest sees a rejected `tools.call(...)` / `mcp.<server>.<tool>(...)` promise (uncaught, `execute` reports `ok: false`).
- `replaces`: `<slot>` swaps a slot; `extends`: `<slot>` wraps via `import prev from \"clay:prev\";` (`await prev(input)`).
- Cross-slot calls: `import fn from \"clay:slot/<id>\";` (target runs with its own grants).
- Schemas: `input_schema` and `output_schema` are required at top level and must match `slots.<slot>.input_schema` / `output_schema` from `codemode inspect`.
- Declared tests (`tests: [\"test/check\"]`): `test/check.js` exports `export default async function test(input, effects)` (return truthy to pass; return `false` or throw to fail).
- Minimal `manifest.json` example:
  ```json
  {
    \"name\": \"discover/my-filter\",
    \"version\": \"0.1.0\",
    \"extends\": \"discover\",
    \"required_capabilities\": [],
    \"input_schema\": { \"<copy slots.discover.input_schema from inspect>\": true },
    \"output_schema\": { \"<copy slots.discover.output_schema from inspect>\": true },
    \"tests\": [\"test/check\"]
  }
  ```
- New sub-slots: `declares_slots: [{ id, parent_slot, input_schema, output_schema, grants: { capabilities: [], grants: [] }, budget }]`.
  Note: `required_capabilities` uses `[{ \"effect\": \"call\", \"constraint\": null }]`; `declares_slots[].grants.capabilities` uses `[\"call\"]` (or `[]` when `parent_slot: null`).
- Lifecycle: `codemode plugin new <dir> --slot <slot>` -> `codemode plugin check <dir>` -> `codemode plugin install <dir>` -> `codemode plugin remove <name>`.";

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
            println!("{USAGE}");
            Ok(())
        }
        "--version" | "-V" => {
            println!("codemode {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        "search" => cmd_search(&state_dir, demo, &rest[1..]).await,
        "execute" => cmd_execute(&state_dir, demo, &rest[1..]).await,
        "inspect" => cmd_inspect(&state_dir, demo, &rest[1..]).await,
        "import" => cmd_import(&state_dir, &rest[1..]).await,
        "mcp" => cmd_mcp(&state_dir, demo, &rest[1..]).await,
        "plugin" => cmd_plugin(&state_dir, demo, global_index.as_deref(), &rest[1..]).await,
        "skill" => cmd_skill(&rest[1..]),
        other => Err(format!("unknown command '{other}'\n{USAGE}")),
    }
}

/// Build the per-process runtime: empty registry by default (real
/// users see only their imported downstream tools), or the built-in
/// demo tools with `--demo`.
async fn build(state_dir: &Path, demo: bool) -> Result<std::sync::Arc<Runtime>, String> {
    let registry = if demo {
        ToolRegistry::with_builtins()
    } else {
        ToolRegistry::new()
    };
    state::build_runtime_with_registry(state_dir, registry).await
}

fn is_help_token(arg: &str) -> bool {
    arg == "--help" || arg == "-h"
}

fn has_help(args: &[String]) -> bool {
    args.iter().any(|arg| is_help_token(arg))
}

/// Reject an argument that looks like a flag where the command takes
/// none (unknown-flag error instead of silently treating it as a
/// query/code/path). Returns the error when `arg` is such a flag.
fn unknown_flag_error(command: &str, usage: &str, arg: &str) -> Option<String> {
    if arg.starts_with("--") || (arg.starts_with('-') && arg.len() > 1) {
        Some(format!("{command}: unknown flag '{arg}'\n{usage}"))
    } else {
        None
    }
}

fn cmd_skill(args: &[String]) -> Result<(), String> {
    if has_help(args) {
        // `skill --help`: usage header plus the cheat-sheet itself.
        println!("{USAGE}\n\n{SKILL_TEXT}");
        return Ok(());
    }
    if args.is_empty() {
        println!("{SKILL_TEXT}");
        return Ok(());
    }
    let arg = &args[0];
    if let Some(error) = unknown_flag_error("skill", USAGE, arg) {
        return Err(error);
    }
    Err(format!(
        "skill: unexpected argument '{arg}' (skill takes no arguments)\n{USAGE}"
    ))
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
    while index < argv.len() {
        let arg = &argv[index];
        if arg == "--demo" {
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
    for arg in args {
        if is_help_token(arg) {
            continue;
        }
        if let Some(error) = unknown_flag_error("search", USAGE, arg) {
            return Err(error);
        }
        if query.is_some() {
            return Err(format!(
                "search: unexpected extra argument '{arg}' (search takes at most one query; quote a phrase containing spaces as one argument)\n{USAGE}"
            ));
        }
        query = Some(arg.clone());
    }
    Ok(query.unwrap_or_default())
}

async fn cmd_search(state_dir: &Path, demo: bool, args: &[String]) -> Result<(), String> {
    if has_help(args) {
        println!("{USAGE}");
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
        println!("{USAGE}");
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
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if is_help_token(arg) {
            // Handled by `cmd_execute` before parsing; keep parsing
            // strict if called directly.
            return Err(format!("execute: unknown flag '{arg}'\n{USAGE}"));
        } else if arg == "--lang" {
            let value = args
                .get(index + 1)
                .ok_or_else(|| "execute: --lang requires a language".to_string())?;
            language = value.clone();
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--lang=") {
            if value.is_empty() {
                return Err("execute: --lang requires a non-empty language".to_string());
            }
            language = value.to_string();
            index += 1;
        } else if arg == "--file" || arg == "-f" {
            let value = args
                .get(index + 1)
                .ok_or_else(|| "execute: --file requires a path".to_string())?;
            if file_path.is_some() {
                return Err(format!(
                    "execute: conflicting --file/-f given more than once\n{USAGE}"
                ));
            }
            file_path = Some(PathBuf::from(value));
            index += 2;
        } else if let Some(value) = arg
            .strip_prefix("--file=")
            .or_else(|| arg.strip_prefix("-f="))
        {
            if value.is_empty() {
                return Err("execute: --file requires a non-empty path".to_string());
            }
            if file_path.is_some() {
                return Err(format!(
                    "execute: conflicting --file/-f given more than once\n{USAGE}"
                ));
            }
            file_path = Some(PathBuf::from(value));
            index += 1;
        } else if let Some(error) = unknown_flag_error("execute", USAGE, arg) {
            return Err(error);
        } else if code_arg.is_some() {
            return Err(format!(
                "execute: unexpected extra argument '{arg}' (pass exactly one code argument, '-', or --file <path>; quote code containing spaces as one argument)\n{USAGE}"
            ));
        } else {
            code_arg = Some(arg.clone());
            index += 1;
        }
    }
    if code_arg.is_some() && file_path.is_some() {
        return Err(format!(
            "execute: conflicting code argument and --file/-f: pass exactly one of <code>, -, or --file <path>\n{USAGE}"
        ));
    }
    let source = if let Some(path) = file_path {
        ExecuteSource::File(path)
    } else {
        match code_arg {
            Some(code) if code == "-" => ExecuteSource::Stdin,
            Some(code) => ExecuteSource::Code(code),
            None => return Err(format!("execute requires code\n{USAGE}")),
        }
    };
    Ok((source, language))
}

fn print_json(value: &Value) -> Result<(), String> {
    let text = serde_json::to_string(value)
        .map_err(|error| format!("failed to render result: {error}"))?;
    println!("{text}");
    Ok(())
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
    while index < args.len() {
        let arg = &args[index];
        if arg == "--index" {
            let value = args
                .get(index + 1)
                .ok_or_else(|| format!("{command}: --index requires a path"))?;
            index_path = Some(PathBuf::from(value));
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--index=") {
            if value.is_empty() {
                return Err(format!("{command}: --index requires a non-empty path"));
            }
            index_path = Some(PathBuf::from(value));
            index += 1;
        } else if arg.starts_with("--") {
            return Err(format!("{command}: unknown flag '{arg}'\n{usage}"));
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
    },
    Check {
        dir: PathBuf,
    },
}

/// Parse the arguments after `plugin`: a subcommand plus its own
/// flags/positionals. No subcommand (or a help flag) is `Help`, which
/// the caller prints as `PLUGIN_USAGE`.
fn parse_plugin_args(args: &[String]) -> Result<PluginCommand, String> {
    if args.is_empty() {
        return Ok(PluginCommand::Help);
    }
    // `<subcommand> --help` / `-h` (e.g. `plugin check --help`)
    // prints the plugin usage, exactly like bare `plugin --help`.
    if matches!(
        args[0].as_str(),
        "list" | "install" | "remove" | "rm" | "new" | "check"
    ) && has_help(&args[1..])
    {
        return Ok(PluginCommand::Help);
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
                    "plugin install requires exactly one source (local directory, github:owner/repo[/subpath][@ref], or index name)\n{PLUGIN_USAGE}"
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
            let (dir, slot, name) = parse_plugin_new_args(&args[1..])?;
            Ok(PluginCommand::New { dir, slot, name })
        }
        "check" => {
            let dir = parse_exactly_one_arg("plugin check", &args[1..])?;
            Ok(PluginCommand::Check {
                dir: PathBuf::from(dir),
            })
        }
        other => Err(format!(
            "unknown plugin subcommand '{other}'\n{PLUGIN_USAGE}"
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
            let value = args
                .get(index + 1)
                .ok_or_else(|| "plugin list: --index requires a path".to_string())?;
            index_path = Some(PathBuf::from(value));
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--index=") {
            if value.is_empty() {
                return Err("plugin list: --index requires a non-empty path".to_string());
            }
            index_path = Some(PathBuf::from(value));
            index += 1;
        } else if arg.starts_with("--") {
            return Err(format!("plugin list: unknown flag '{arg}'\n{PLUGIN_USAGE}"));
        } else {
            return Err(format!(
                "plugin list takes no positional arguments\n{PLUGIN_USAGE}"
            ));
        }
    }
    Ok((available, index_path))
}

/// Exactly one non-flag positional argument (a plugin name for
/// `plugin remove`, a directory for `plugin check`).
fn parse_exactly_one_arg(command: &str, args: &[String]) -> Result<String, String> {
    if args.len() != 1 {
        return Err(format!(
            "{command} requires exactly one argument\n{PLUGIN_USAGE}"
        ));
    }
    if args[0].starts_with("--") {
        return Err(format!(
            "{command}: unknown flag '{}'\n{PLUGIN_USAGE}",
            args[0]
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
            println!("{PLUGIN_USAGE}");
            Ok(())
        }
        PluginCommand::List { available, index } => {
            let index = index.or_else(|| global_index.map(Path::to_path_buf));
            cmd_plugin_list(state_dir, demo, available, index).await
        }
        PluginCommand::Install { source, index } => {
            let index = index.or_else(|| global_index.map(Path::to_path_buf));
            cmd_plugin_install(state_dir, demo, &source, index).await
        }
        PluginCommand::Remove { name } => cmd_plugin_remove(state_dir, demo, &name).await,
        PluginCommand::New { dir, slot, name } => cmd_plugin_new(&dir, &slot, name.as_deref()),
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
        print!("{}", dist::format_index(&entries));
        Ok(())
    } else {
        let runtime = build(state_dir, demo).await?;
        print_stack(&runtime);
        Ok(())
    }
}

fn cmd_plugin_new(dir: &Path, slot: &str, name_override: Option<&str>) -> Result<(), String> {
    let name = dist::scaffold_plugin(dir, slot, name_override)?;
    println!("created plugin '{name}' in {}", dir.display());
    println!("  manifest: {}", dir.join("manifest.json").display());
    println!("  module:   {}", dir.join(format!("{slot}.js")).display());
    println!(
        "  test:     {}",
        dir.join("test").join("check.js").display()
    );
    println!("next: codemode plugin install {}", dir.display());
    Ok(())
}

/// `plugin new` arguments: one positional directory plus
/// `--slot <slot>` (required) and optional `--name <slot>/<name>`,
/// in any order.
fn parse_plugin_new_args(args: &[String]) -> Result<(PathBuf, String, Option<String>), String> {
    let mut dir: Option<PathBuf> = None;
    let mut slot: Option<String> = None;
    let mut name_override: Option<String> = None;
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--slot" {
            let value = args
                .get(index + 1)
                .ok_or_else(|| "plugin new: --slot requires a slot".to_string())?;
            slot = Some(value.clone());
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--slot=") {
            if value.is_empty() {
                return Err("plugin new: --slot requires a non-empty slot".to_string());
            }
            slot = Some(value.to_string());
            index += 1;
        } else if arg == "--name" {
            let value = args
                .get(index + 1)
                .ok_or_else(|| "plugin new: --name requires a plugin name".to_string())?;
            name_override = Some(value.clone());
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--name=") {
            if value.is_empty() {
                return Err("plugin new: --name requires a non-empty plugin name".to_string());
            }
            name_override = Some(value.to_string());
            index += 1;
        } else if arg.starts_with("--") {
            return Err(format!("plugin new: unknown flag '{arg}'\n{PLUGIN_USAGE}"));
        } else if dir.is_some() {
            return Err(format!(
                "plugin new requires exactly one directory\n{PLUGIN_USAGE}"
            ));
        } else {
            dir = Some(PathBuf::from(arg));
            index += 1;
        }
    }
    let dir = dir.ok_or_else(|| format!("plugin new requires a directory\n{PLUGIN_USAGE}"))?;
    let slot = slot.ok_or_else(|| {
        format!(
            "plugin new requires --slot <{}>\n{PLUGIN_USAGE}",
            dist::SLOTS.join("|")
        )
    })?;
    Ok((dir, slot, name_override))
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
    let name = plugin.name().clone();
    if runtime.stack().contains(&name) {
        return Err(format!(
            "plugin '{name}' is already active; remove it first with 'codemode plugin remove {name}'"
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
    println!("plugin '{name}' ({mode} {slot}): requested capabilities: {badge}");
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
        print!("{checks_text}");
        state::append_history(
            state_dir,
            json!({"event": "install", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "load_failed", "source": source, "error": error.to_string()}),
        );
        return Err(format!("activating plugin '{name}' failed: {error}"));
    }
    println!("plugin '{name}' admitted");
    print!("{checks_text}");
    state::persist_overlay(state_dir, &plugin)?;
    state::write_stack(state_dir, &runtime.stack())?;
    state::append_history(
        state_dir,
        json!({"event": "install", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "activated", "source": source, "capabilities": requested, "checks": checks}),
    );
    println!("plugin '{name}' installed and activated");
    Ok(())
}

async fn cmd_plugin_check(state_dir: &Path, demo: bool, dir: &Path) -> Result<(), String> {
    let runtime = build(state_dir, demo).await?;
    let plugin = state::load_plugin_dir(dir)?;
    let name = plugin.name().clone();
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
    println!("plugin '{name}' ({mode} {slot}): requested capabilities: {badge}");
    // Dry run: submit for admission, then activate on this
    // per-process throwaway runtime (never persisted, never written
    // to disk), so syntax/load failures with `tests: []` fail
    // `plugin check` identically to `plugin install`. Nothing is
    // persisted (no plugin file, no stack write, no history), so
    // `plugin list` is unchanged afterwards.
    let report = runtime.submit(plugin).await;
    let checks_text = state::format_checks(&report);
    print!("{checks_text}");
    if !report.is_admitted() {
        return Err(format!(
            "plugin '{name}' rejected (requested capabilities: {badge})"
        ));
    }
    let admitted = report
        .into_admitted()
        .ok_or_else(|| format!("admission of '{name}' produced no token"))?;
    // Activate (throwaway, per-process) BEFORE printing any success
    // confirmation: a load failure (e.g. a syntax error with
    // `tests: []`, which `submit` admits vacuously) must fail cleanly
    // without claiming "admitted" on stdout. The check breakdown was
    // already printed above.
    if let Err(error) = runtime.activate(admitted).await {
        return Err(format!("activating plugin '{name}' failed: {error}"));
    }
    println!("plugin '{name}' admitted");
    println!("plugin '{name}' passed check (not installed)");
    Ok(())
}

async fn cmd_plugin_remove(state_dir: &Path, demo: bool, name_arg: &str) -> Result<(), String> {
    let name = OverlayName::new(name_arg).map_err(|error| error.to_string())?;
    match build(state_dir, demo).await {
        Ok(runtime) => {
            // Fully qualified: `Arc<Runtime>` autoderefs to `Drop::drop`
            // before `Runtime::drop` in method resolution.
            Runtime::drop(&runtime, &name)
                .await
                .map_err(|error| match error {
                    clay_core::Error::OverlayNotActive(not_active) => {
                        format!("plugin '{not_active}' is not active")
                    }
                    other => format!("removing plugin '{name}' failed: {other}"),
                })?;
            state::write_stack(state_dir, &runtime.stack())?;
            state::append_history(
                state_dir,
                json!({"event": "remove", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "removed"}),
            );
            println!("removed '{name}'");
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
                return Err(format!("plugin '{name}' is not active"));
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
            println!("removed '{name}'");
            Ok(())
        }
    }
}

async fn cmd_inspect(state_dir: &Path, demo: bool, args: &[String]) -> Result<(), String> {
    if has_help(args) {
        println!("{USAGE}");
        return Ok(());
    }
    let pretty = parse_inspect_args(args)?;
    let runtime = build(state_dir, demo).await?;
    let text = if pretty {
        serde_json::to_string_pretty(&runtime.inspect())
            .map_err(|error| format!("inspect failed: {error}"))?
    } else {
        runtime
            .inspect_json()
            .map_err(|error| format!("inspect failed: {error}"))?
    };
    println!("{text}");
    Ok(())
}

/// `inspect` arguments: optional `--pretty` (indented JSON);
/// anything else is rejected (unknown flag / unexpected argument),
/// never silently ignored.
fn parse_inspect_args(args: &[String]) -> Result<bool, String> {
    let mut pretty = false;
    for arg in args {
        if arg == "--pretty" {
            pretty = true;
        } else if arg.starts_with('-') {
            return Err(format!("inspect: unknown flag '{arg}'\n{USAGE}"));
        } else {
            return Err(format!(
                "inspect: unexpected argument '{arg}' (inspect takes no positional arguments)\n{USAGE}"
            ));
        }
    }
    Ok(pretty)
}

fn print_stack(runtime: &Runtime) {
    let stack = runtime.stack();
    if stack.is_empty() {
        println!("(base only)");
    } else {
        for name in stack {
            println!("{name}");
        }
    }
}

/// `import <path>`: read a standard MCP client config
/// (`mcpServers` / `mcp`), skip codemode self-references and
/// non-stdio entries with a stderr notice each, and merge the stdio
/// servers into `<state-dir>/servers.json` with `${VAR}` /
/// `{env:VAR}` placeholders preserved unexpanded.
async fn cmd_import(state_dir: &Path, args: &[String]) -> Result<(), String> {
    if has_help(args) {
        println!("{USAGE}");
        return Ok(());
    }
    if args.len() != 1 {
        return Err(format!("import requires exactly one config path\n{USAGE}"));
    }
    if let Some(error) = unknown_flag_error("import", USAGE, &args[0]) {
        return Err(error);
    }
    let path = Path::new(&args[0]);
    let text = fs::read_to_string(path)
        .map_err(|error| format!("cannot read import config {}: {error}", path.display()))?;
    let imported = state::import_downstream_servers(state_dir, &text)?;
    for notice in &imported.notices {
        eprintln!("{notice}");
    }
    let servers_path = state_dir.join("servers.json");
    if imported.servers.is_empty() {
        println!(
            "imported 0 downstream server(s) into {} (see stderr for skips)",
            servers_path.display()
        );
    } else {
        let names: Vec<&str> = imported.servers.keys().map(String::as_str).collect();
        println!(
            "imported {} downstream server(s) into {}: {}",
            imported.servers.len(),
            servers_path.display(),
            names.join(", ")
        );
    }
    Ok(())
}

async fn cmd_mcp(state_dir: &Path, demo: bool, args: &[String]) -> Result<(), String> {
    if has_help(args) {
        println!("{USAGE}");
        return Ok(());
    }
    if let Some(arg) = args.first() {
        if let Some(error) = unknown_flag_error("mcp", USAGE, arg) {
            return Err(error);
        }
        return Err(format!(
            "mcp: unexpected argument '{arg}' (mcp takes no arguments)\n{USAGE}"
        ));
    }
    let runtime = build(state_dir, demo).await?;
    mcp::serve_stdio(runtime).await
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
        assert!(parse_execute_args(&[]).is_err());
        assert!(parse_execute_args(&strings(&["--lang"])).is_err());
        assert!(parse_execute_args(&strings(&["--file"])).is_err());
        // Strict: extra positionals and unknown flags are rejected,
        // never concatenated or treated as code.
        assert!(parse_execute_args(&strings(&["return 1;", "extra;"])).is_err());
        assert!(parse_execute_args(&strings(&["--bogus"])).is_err());
        assert!(parse_execute_args(&strings(&["-x"])).is_err());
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
    }

    #[test]
    fn inspect_args_parse_pretty_flag() {
        assert!(!parse_inspect_args(&[]).unwrap());
        assert!(parse_inspect_args(&strings(&["--pretty"])).unwrap());
        assert!(parse_inspect_args(&strings(&["--bogus"])).is_err());
        assert!(parse_inspect_args(&strings(&["extra"])).is_err());
        assert!(parse_inspect_args(&strings(&["--pretty", "extra"])).is_err());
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
    fn usage_lists_only_the_seven_top_level_commands() {
        for command in [
            "search [query]",
            "execute <code>",
            "import <path>",
            "inspect",
            "mcp",
            "skill",
            "plugin <subcommand>",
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
        ] {
            assert!(
                PLUGIN_USAGE.contains(subcommand),
                "PLUGIN_USAGE missing {subcommand}"
            );
        }
        assert!(PLUGIN_USAGE.contains("alias: rm"));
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
            USAGE.contains("expression-only scripts return `null`"),
            "USAGE missing return semantics"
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
        assert!(SKILL_TEXT.contains("expression-only scripts"));
        assert!(SKILL_TEXT.contains("return `null`"));
        for limits in ["2s wall time", "32 MiB", "100 tool calls"] {
            assert!(SKILL_TEXT.contains(limits), "SKILL_TEXT missing {limits}");
        }
        assert!(SKILL_TEXT.contains("Object.keys(mcp)"));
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
        // `<subcommand> --help`/`-h` is Help for every subcommand.
        for sub in ["list", "install", "remove", "rm", "new", "check"] {
            for help in ["--help", "-h"] {
                assert_eq!(
                    parse_plugin_args(&strings(&[sub, help])).unwrap(),
                    PluginCommand::Help,
                    "{sub} {help}"
                );
            }
        }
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
                name: None
            }
        );
        assert_eq!(
            parse_plugin_args(&strings(&["check", "my-plugin"])).unwrap(),
            PluginCommand::Check {
                dir: PathBuf::from("my-plugin")
            }
        );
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

        let (dir, slot, name) =
            parse_plugin_new_args(&strings(&["my-plugin", "--slot", "policy"])).unwrap();
        assert_eq!(dir, PathBuf::from("my-plugin"));
        assert_eq!(slot, "policy");
        assert_eq!(name, None);
        let (dir, slot, name) =
            parse_plugin_new_args(&strings(&["--slot=shape", "x", "--name", "shape/custom"]))
                .unwrap();
        assert_eq!(dir, PathBuf::from("x"));
        assert_eq!(slot, "shape");
        assert_eq!(name.as_deref(), Some("shape/custom"));
        assert!(parse_plugin_new_args(&strings(&["x"])).is_err());
        assert!(parse_plugin_new_args(&strings(&["--slot", "policy"])).is_err());
        assert!(parse_plugin_new_args(&strings(&["a", "b", "--slot", "policy"])).is_err());
    }
}
