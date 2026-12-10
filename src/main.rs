//! `codemode`: the file-backed Clay codemode CLI.
//!
//! Commands: `search <query>`, `execute <code> [--lang js]`,
//! `index [--index <path>]`, `install <source> [--index <path>]`,
//! `new <dir> --slot <slot>`, `submit <dir>`, `activate <name>`,
//! `drop <name>`, `inspect`, `stack`, `import <path>`, `mcp`, with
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
  search <query>          Search the tool catalog (discover slot); prints JSON
  execute <code> [--lang js]
                          Run JavaScript in the sandbox (execute slot);
                          prints the ScriptResult JSON. Code may use
                          `await tools.call(name, args)`,
                          `await mcp.<server>.<tool>(args)` (downstream
                          servers, see `import`), and console.log.
  index [--index <path>]  List starter plugins from the index (slot, mode, capabilities)
  install <source> [--index <path>]
                          Install a plugin: local directory, github:owner/repo[/subpath][@ref],
                          or a short index name. Runs admission and activates only if admitted.
  new <dir> --slot <slot> Scaffold a plugin directory (slot: discover|execute|policy|shape)
  submit <dir>            (advanced) Admit a plugin directory (manifest.json + .js modules)
  activate <name>         (advanced) Activate a previously submitted plugin
  drop <name>             Drop an active plugin
  inspect                 Print runtime.inspect_json()
  stack                   List active plugins, one per line
  import <path>           Import downstream stdio MCP servers from a client
                          config (mcpServers / mcp) into <state-dir>/servers.json;
                          codemode self-references and non-stdio entries are
                          skipped (stderr). Guest scripts then reach them as
                          mcp.<server>.<tool>(args) / tools.call(<server>/<tool>, args).
  mcp                     Run the stdio JSON-RPC MCP server (search/execute tools)
  skill                   Print a compact agent cheat-sheet for using and extending codemode

Options:
  --state-dir <path>      State directory (default ./.clay-codemode). Holds the
                          persisted plugin stack and servers.json; every startup
                          re-admits the active plugins from disk.
  --index <path>          Index file for `index` / `install` (default: embedded index.json)
  --demo                  Register the built-in demo tools (kv_get, kv_put,
                          math_add, flaky_ping, delete_item, echo_secret) for
                          trying codemode / the starter plugins. Without it
                          the registry starts empty: only tools from imported
                          downstream MCP servers (see `import`) are visible.";

const SKILL_TEXT: &str = "\
# codemode — agent quick reference

## 1. Calling tools (Runtime AX)
- `codemode search <query>` -> discovers tools (empty unless servers imported or `--demo`).
- `codemode execute '<code>'` -> runs ES2020 JS in QuickJS (zero ambient fs/net/env):
  - Downstream MCP tools: `await mcp.<server>.<tool>(args)`
  - Any tool by id:       `await tools.call(\"<name>\", args)`
  - Parallel calls:       `await Promise.all([...])`; `console.log(...)` -> `logs[]`
- `codemode inspect` -> JSON snapshot of active slots, grants, schemas, and admissions.

## 2. Authoring plugins (Evolutionary AX)
A plugin directory contains `manifest.json` + ES2020 `.js` files. Scaffold one with `codemode new <dir> --slot <discover|execute|policy|shape>` (exact slot schemas, a `clay:prev` pass-through module, and a passing declared test pre-filled), then `codemode install <dir>`:
- Distribution: `codemode index [--index <path>]` lists starter plugins with slot, mode, and a capabilities badge (`none` / `catalog` / `call`). `codemode install <source> [--index <path>]` resolves a local directory, a `github:owner/repo[/subpath][@ref]` source (git-cloned), or a short index name; it prints the requested capabilities + admission checks and activates only if admitted.
- Advanced lifecycle: `codemode submit <dir>` -> `codemode activate <name>` -> `codemode drop <name>` (same admission gate, split in two).
- Auto-discovery: `<dir>/<slot>.js` becomes module `<slot>`; `<dir>/test/check.js` becomes module `\"test/check\"` (relative path, `.js` stripped).
- Module entry: `export default async function main(input, effects) { ... }`
- Slots & grants: `discover` (`catalog`), `execute` (`run_script`), `policy` (`call`), `shape` (grants: `[]`).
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
- Lifecycle: `codemode new <dir> --slot <slot>` -> `codemode install <dir>` -> `codemode drop <name>` (or the advanced `submit`/`activate` pair above).";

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
        "search" => cmd_search(&state_dir, demo, &rest[1..]).await,
        "execute" => cmd_execute(&state_dir, demo, &rest[1..]).await,
        "index" => cmd_index(&rest[1..], global_index.as_deref()),
        "install" => cmd_install(&state_dir, demo, &rest[1..], global_index.as_deref()).await,
        "new" => cmd_new(&rest[1..]),
        "submit" => cmd_submit(&state_dir, demo, &rest[1..]).await,
        "activate" => cmd_activate(&state_dir, demo, &rest[1..]).await,
        "drop" => cmd_drop(&state_dir, demo, &rest[1..]).await,
        "inspect" => cmd_inspect(&state_dir, demo).await,
        "stack" => cmd_stack(&state_dir, demo).await,
        "import" => cmd_import(&state_dir, &rest[1..]).await,
        "mcp" => cmd_mcp(&state_dir, demo).await,
        "skill" => {
            println!("{SKILL_TEXT}");
            Ok(())
        }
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

async fn cmd_search(state_dir: &Path, demo: bool, args: &[String]) -> Result<(), String> {
    if args.is_empty() {
        return Err(format!("search requires a query\n{USAGE}"));
    }
    let query = args.join(" ");
    let runtime = build(state_dir, demo).await?;
    let result = runtime
        .invoke(&base::discover_id(), json!({"query": query}))
        .await
        .map_err(|error| format!("search failed in discover slot: {error}"))?;
    print_json(&result)
}

async fn cmd_execute(state_dir: &Path, demo: bool, args: &[String]) -> Result<(), String> {
    let (code, language) = parse_execute_args(args)?;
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

/// `execute` arguments: code tokens joined with spaces, plus an
/// optional `--lang <language>` / `--lang=<language>` anywhere.
fn parse_execute_args(args: &[String]) -> Result<(String, String), String> {
    let mut language = "js".to_string();
    let mut code_parts: Vec<String> = Vec::new();
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--lang" {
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
        } else {
            code_parts.push(arg.clone());
            index += 1;
        }
    }
    if code_parts.is_empty() {
        return Err(format!("execute requires code\n{USAGE}"));
    }
    Ok((code_parts.join(" "), language))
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
            return Err(format!("{command}: unknown flag '{arg}'\n{USAGE}"));
        } else {
            positional.push(arg.clone());
            index += 1;
        }
    }
    Ok((index_path, positional))
}

fn cmd_index(args: &[String], global_index: Option<&Path>) -> Result<(), String> {
    let (index_path, positional) = parse_index_flag("index", args)?;
    if !positional.is_empty() {
        return Err(format!("index takes no positional arguments\n{USAGE}"));
    }
    let index_path = index_path.or_else(|| global_index.map(Path::to_path_buf));
    let entries = dist::load_index(index_path.as_deref())?;
    print!("{}", dist::format_index(&entries));
    Ok(())
}

fn cmd_new(args: &[String]) -> Result<(), String> {
    let (dir, slot, name_override) = parse_new_args(args)?;
    let name = dist::scaffold_plugin(&dir, &slot, name_override.as_deref())?;
    println!("created plugin '{name}' in {}", dir.display());
    println!("  manifest: {}", dir.join("manifest.json").display());
    println!("  module:   {}", dir.join(format!("{slot}.js")).display());
    println!(
        "  test:     {}",
        dir.join("test").join("check.js").display()
    );
    println!("next: codemode install {}", dir.display());
    Ok(())
}

/// `new` arguments: one positional directory plus `--slot <slot>`
/// (required) and optional `--name <slot>/<name>`, in any order.
fn parse_new_args(args: &[String]) -> Result<(PathBuf, String, Option<String>), String> {
    let mut dir: Option<PathBuf> = None;
    let mut slot: Option<String> = None;
    let mut name_override: Option<String> = None;
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--slot" {
            let value = args
                .get(index + 1)
                .ok_or_else(|| "new: --slot requires a slot".to_string())?;
            slot = Some(value.clone());
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--slot=") {
            if value.is_empty() {
                return Err("new: --slot requires a non-empty slot".to_string());
            }
            slot = Some(value.to_string());
            index += 1;
        } else if arg == "--name" {
            let value = args
                .get(index + 1)
                .ok_or_else(|| "new: --name requires a plugin name".to_string())?;
            name_override = Some(value.clone());
            index += 2;
        } else if let Some(value) = arg.strip_prefix("--name=") {
            if value.is_empty() {
                return Err("new: --name requires a non-empty plugin name".to_string());
            }
            name_override = Some(value.to_string());
            index += 1;
        } else if arg.starts_with("--") {
            return Err(format!("new: unknown flag '{arg}'\n{USAGE}"));
        } else if dir.is_some() {
            return Err(format!("new requires exactly one directory\n{USAGE}"));
        } else {
            dir = Some(PathBuf::from(arg));
            index += 1;
        }
    }
    let dir = dir.ok_or_else(|| format!("new requires a directory\n{USAGE}"))?;
    let slot =
        slot.ok_or_else(|| format!("new requires --slot <{}>\n{USAGE}", dist::SLOTS.join("|")))?;
    Ok((dir, slot, name_override))
}

async fn cmd_install(
    state_dir: &Path,
    demo: bool,
    args: &[String],
    global_index: Option<&Path>,
) -> Result<(), String> {
    let (index_path, positional) = parse_index_flag("install", args)?;
    if positional.len() != 1 {
        return Err(format!(
            "install requires exactly one source (local directory, github:owner/repo[/subpath][@ref], or index name)\n{USAGE}"
        ));
    }
    let index_path = index_path.or_else(|| global_index.map(Path::to_path_buf));
    let source = &positional[0];
    let entries = dist::load_index(index_path.as_deref())?;
    let resolved = dist::resolve_plugin_source(source, &entries, index_path.as_deref())?;
    let runtime = build(state_dir, demo).await?;
    let plugin = state::load_plugin_dir(resolved.dir())?;
    let name = plugin.name().clone();
    if runtime.stack().contains(&name) {
        return Err(format!(
            "plugin '{name}' is already active; drop it before re-installing"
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
    state::persist_overlay(state_dir, &plugin)?;
    println!("plugin '{name}' admitted");
    print!("{checks_text}");
    let admitted = report
        .into_admitted()
        .ok_or_else(|| format!("admission of '{name}' produced no token"))?;
    if let Err(error) = runtime.activate(admitted).await {
        state::append_history(
            state_dir,
            json!({"event": "install", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "load_failed", "source": source, "error": error.to_string()}),
        );
        return Err(format!("activating plugin '{name}' failed: {error}"));
    }
    state::write_stack(state_dir, &runtime.stack())?;
    state::append_history(
        state_dir,
        json!({"event": "install", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "activated", "source": source, "capabilities": requested, "checks": checks}),
    );
    println!("plugin '{name}' installed and activated");
    Ok(())
}

async fn cmd_submit(state_dir: &Path, demo: bool, args: &[String]) -> Result<(), String> {
    if args.len() != 1 {
        return Err(format!(
            "submit requires exactly one plugin directory\n{USAGE}"
        ));
    }
    let runtime = build(state_dir, demo).await?;
    let overlay = state::load_overlay_dir(Path::new(&args[0]))?;
    let name = overlay.name().clone();
    if runtime.stack().contains(&name) {
        return Err(format!(
            "plugin '{name}' is already active; drop it before re-submitting"
        ));
    }
    let report = runtime.submit(overlay.clone()).await;
    let checks = serde_json::to_value(&report.checks).unwrap_or(Value::Null);
    if report.is_admitted() {
        state::persist_overlay(state_dir, &overlay)?;
        state::append_history(
            state_dir,
            json!({"event": "submit", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "admitted", "checks": checks}),
        );
        println!("plugin '{name}' admitted");
        print!("{}", state::format_checks(&report));
        Ok(())
    } else {
        state::append_history(
            state_dir,
            json!({"event": "submit", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "rejected", "checks": checks}),
        );
        Err(format!(
            "plugin '{name}' rejected:\n{}",
            state::format_checks(&report)
        ))
    }
}

async fn cmd_activate(state_dir: &Path, demo: bool, args: &[String]) -> Result<(), String> {
    if args.len() != 1 {
        return Err(format!(
            "activate requires exactly one plugin name\n{USAGE}"
        ));
    }
    let name = OverlayName::new(&args[0]).map_err(|error| error.to_string())?;
    let runtime = build(state_dir, demo).await?;
    if runtime.stack().contains(&name) {
        return Err(format!("plugin '{name}' is already active"));
    }
    let overlay = state::load_persisted_overlay(state_dir, &name)?;
    let report = runtime.submit(overlay).await;
    if !report.is_admitted() {
        let checks = serde_json::to_value(&report.checks).unwrap_or(Value::Null);
        state::append_history(
            state_dir,
            json!({
                "event": "activate",
                "plugin": name.as_str(), "overlay": name.as_str(),
                "outcome": "rejected",
                "checks": checks,
            }),
        );
        return Err(format!(
            "plugin '{name}' was rejected on re-admission:\n{}",
            state::format_checks(&report)
        ));
    }
    let admitted = report
        .into_admitted()
        .ok_or_else(|| format!("re-admission of '{name}' produced no token"))?;
    if let Err(error) = runtime.activate(admitted).await {
        state::append_history(
            state_dir,
            json!({"event": "activate", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "load_failed", "error": error.to_string()}),
        );
        return Err(format!("activating plugin '{name}' failed: {error}"));
    }
    state::write_stack(state_dir, &runtime.stack())?;
    state::append_history(
        state_dir,
        json!({"event": "activate", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "activated"}),
    );
    println!("activated '{name}'");
    Ok(())
}

async fn cmd_drop(state_dir: &Path, demo: bool, args: &[String]) -> Result<(), String> {
    if args.len() != 1 {
        return Err(format!("drop requires exactly one plugin name\n{USAGE}"));
    }
    let name = OverlayName::new(&args[0]).map_err(|error| error.to_string())?;
    let runtime = build(state_dir, demo).await?;
    // Fully qualified: `Arc<Runtime>` autoderefs to `Drop::drop`
    // before `Runtime::drop` in method resolution.
    Runtime::drop(&runtime, &name)
        .await
        .map_err(|error| format!("dropping plugin '{name}' failed: {error}"))?;
    state::write_stack(state_dir, &runtime.stack())?;
    state::append_history(
        state_dir,
        json!({"event": "drop", "plugin": name.as_str(), "overlay": name.as_str(), "outcome": "dropped"}),
    );
    println!("dropped '{name}'");
    Ok(())
}

async fn cmd_inspect(state_dir: &Path, demo: bool) -> Result<(), String> {
    let runtime = build(state_dir, demo).await?;
    let text = runtime
        .inspect_json()
        .map_err(|error| format!("inspect failed: {error}"))?;
    println!("{text}");
    Ok(())
}

async fn cmd_stack(state_dir: &Path, demo: bool) -> Result<(), String> {
    let runtime = build(state_dir, demo).await?;
    print_stack(&runtime);
    Ok(())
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
    if args.len() != 1 {
        return Err(format!("import requires exactly one config path\n{USAGE}"));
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

async fn cmd_mcp(state_dir: &Path, demo: bool) -> Result<(), String> {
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
    fn execute_args_extract_lang_and_join_code() {
        assert_eq!(
            parse_execute_args(&strings(&["return 1;", "--lang", "javascript"])).unwrap(),
            ("return 1;".to_string(), "javascript".to_string())
        );
        assert_eq!(
            parse_execute_args(&strings(&["--lang=js", "return", "2;"])).unwrap(),
            ("return 2;".to_string(), "js".to_string())
        );
        assert_eq!(
            parse_execute_args(&strings(&["return 3;"])).unwrap(),
            ("return 3;".to_string(), "js".to_string())
        );
        assert!(parse_execute_args(&[]).is_err());
        assert!(parse_execute_args(&strings(&["--lang"])).is_err());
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
            extract_global_flags(&strings(&["stack", "--state-dir=/tmp/t"])).unwrap();
        assert_eq!(dir, PathBuf::from("/tmp/t"));
        assert!(!demo);
        assert_eq!(rest, strings(&["stack"]));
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
            "install",
            "policy/read-only",
        ]))
        .unwrap();
        assert_eq!(index_path, Some(PathBuf::from("/tmp/i.json")));
        assert_eq!(rest, strings(&["install", "policy/read-only"]));
        let (_, _, index_path, rest) =
            extract_global_flags(&strings(&["index", "--index=/tmp/j.json"])).unwrap();
        assert_eq!(index_path, Some(PathBuf::from("/tmp/j.json")));
        assert_eq!(rest, strings(&["index"]));
    }

    #[test]
    fn skill_text_covers_runtime_and_plugin_authoring() {
        assert!(SKILL_TEXT.contains("mcp.<server>.<tool>"));
        assert!(SKILL_TEXT.contains("clay:prev"));
        assert!(SKILL_TEXT.contains("clay:slot/"));
        assert!(SKILL_TEXT.contains("required_capabilities"));
        assert!(SKILL_TEXT.contains(r#""tests": ["test/check"]"#));
        assert!(SKILL_TEXT.contains(".js` stripped"));
        assert!(SKILL_TEXT.contains("codemode install"));
        assert!(SKILL_TEXT.contains("codemode new"));
        assert!(SKILL_TEXT.contains("codemode index"));
        assert!(!SKILL_TEXT.to_lowercase().contains("overlay"));
        assert!(!USAGE.to_lowercase().contains("overlay"));
    }

    #[test]
    fn index_and_new_args_parse_flags_anywhere() {
        let (index_path, positional) = parse_index_flag(
            "install",
            &strings(&["policy/read-only", "--index", "/tmp/i.json"]),
        )
        .unwrap();
        assert_eq!(index_path, Some(PathBuf::from("/tmp/i.json")));
        assert_eq!(positional, strings(&["policy/read-only"]));
        let (index_path, positional) =
            parse_index_flag("index", &strings(&["--index=/tmp/i.json"])).unwrap();
        assert_eq!(index_path, Some(PathBuf::from("/tmp/i.json")));
        assert!(positional.is_empty());
        assert!(parse_index_flag("index", &strings(&["--bogus"])).is_err());
        assert!(parse_index_flag("index", &strings(&["--index"])).is_err());

        let (dir, slot, name) =
            parse_new_args(&strings(&["my-plugin", "--slot", "policy"])).unwrap();
        assert_eq!(dir, PathBuf::from("my-plugin"));
        assert_eq!(slot, "policy");
        assert_eq!(name, None);
        let (dir, slot, name) =
            parse_new_args(&strings(&["--slot=shape", "x", "--name", "shape/custom"])).unwrap();
        assert_eq!(dir, PathBuf::from("x"));
        assert_eq!(slot, "shape");
        assert_eq!(name.as_deref(), Some("shape/custom"));
        assert!(parse_new_args(&strings(&["x"])).is_err());
        assert!(parse_new_args(&strings(&["--slot", "policy"])).is_err());
        assert!(parse_new_args(&strings(&["a", "b", "--slot", "policy"])).is_err());
    }
}
