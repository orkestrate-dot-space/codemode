//! File-backed `--state-dir` (default `./.clay-codemode`): persists
//! submitted plugins and the active stack order.
//!
//! State model (no trusted restore, I3): the state dir holds
//! submitted plugins (`plugins/<name>.json`, mirroring the plugin
//! name path), the active stack (`stack.json`, in activation order),
//! downstream stdio server definitions (`servers.json`, with
//! `${VAR}` / `{env:VAR}` placeholders preserved unexpanded —
//! expansion happens only in host memory at spawn time, see
//! [`crate::downstream`]), and an event history (`history.jsonl`).
//! On **every** startup the
//! runtime is rebuilt from the fixed base and every persisted active
//! plugin is re-admitted through `submit()` + `activate()`; if
//! re-admission fails (tampered/invalid persisted plugin) startup
//! fails loudly before anything runs. `activate` likewise
//! re-admits in the current process — there is no path from disk to
//! running code that skips admission.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use clay_core::{
    AdmissionReport, CheckKind, Isolate, Module, ModuleId, Overlay, OverlayManifest, OverlayName,
    ResourceLimits, Runtime,
};
use clay_isolate_quickjs::QuickJsIsolate;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::downstream::{DownstreamPool, DownstreamServerDef, ImportedServers};
use crate::{base, effects};

pub const DEFAULT_STATE_DIR: &str = "./.clay-codemode";

/// `codemode [--state-dir <path>] plugin remove <name>` remedy command
/// for startup re-admission failures: the `--state-dir` fragment is
/// included only for a non-default state dir, so the hint always
/// points at the stack that actually failed.
fn plugin_remove_command(state: &Path, name: &OverlayName) -> String {
    let is_default = state == Path::new(DEFAULT_STATE_DIR)
        || state.to_string_lossy() == DEFAULT_STATE_DIR
        || state.to_string_lossy() == ".clay-codemode";
    if is_default {
        format!("codemode plugin remove {name}")
    } else {
        format!(
            "codemode --state-dir {} plugin remove {name}",
            state.display()
        )
    }
}

fn is_default_state_dir(state: &Path) -> bool {
    state == Path::new(DEFAULT_STATE_DIR)
        || state.to_string_lossy() == DEFAULT_STATE_DIR
        || state.to_string_lossy() == ".clay-codemode"
}

/// `codemode [--state-dir <path>] servers reset` remedy command for a
/// corrupt `servers.json`: `--state-dir` is included only for a
/// non-default state dir, so the hint always points at the file that
/// actually failed.
fn servers_reset_command(state: &Path) -> String {
    if is_default_state_dir(state) {
        "codemode servers reset".to_string()
    } else {
        format!("codemode --state-dir {} servers reset", state.display())
    }
}

/// `codemode [--state-dir <path>] plugin reset` remedy command for a
/// corrupt `stack.json` (see [`servers_reset_command`]).
fn plugin_reset_command(state: &Path) -> String {
    if is_default_state_dir(state) {
        "codemode plugin reset".to_string()
    } else {
        format!("codemode --state-dir {} plugin reset", state.display())
    }
}

/// On-disk active stack: plugin names in activation order.
#[derive(Serialize, Deserialize)]
struct StackFile {
    active: Vec<String>,
}

/// Resource limits for the parent codemode runtime. The wall time
/// bounds one whole `invoke` (including nested `policy` invokes from
/// a guest script); guest scripts have their own tighter limit
/// (see [`effects::guest_limits`]).
pub fn runtime_limits() -> ResourceLimits {
    ResourceLimits {
        memory_bytes: 64 * 1024 * 1024,
        wall_time: std::time::Duration::from_secs(5),
        max_effect_calls: 100,
    }
}

fn stack_path(state: &Path) -> PathBuf {
    state.join("stack.json")
}

fn plugins_dir(state: &Path) -> PathBuf {
    state.join("plugins")
}

/// Pre-v0.3.1 persisted-plugin directory, read as a fallback so older
/// state dirs still re-admit (new submissions write to `plugins/`).
fn legacy_plugins_dir(state: &Path) -> PathBuf {
    state.join("overlays")
}

fn history_path(state: &Path) -> PathBuf {
    state.join("history.jsonl")
}

/// Downstream stdio server definitions (`servers.json`): a plain
/// `{ "<server>": {command, args, env} }` map (a wrapping
/// `{"mcpServers": {...}}` object is also accepted on load).
/// `${VAR}` / `{env:VAR}` placeholders are persisted verbatim —
/// expanded values never reach disk.
fn servers_path(state: &Path) -> PathBuf {
    state.join("servers.json")
}

pub fn load_downstream_servers(
    state: &Path,
) -> Result<BTreeMap<String, DownstreamServerDef>, String> {
    let path = servers_path(state);
    if !path.exists() {
        return Ok(BTreeMap::new());
    }
    let text = fs::read_to_string(&path)
        .map_err(|error| format!("cannot read servers file {}: {error}", path.display()))?;
    let value: Value = serde_json::from_str(&text).map_err(|error| {
        format!(
            "servers file {} is corrupt: {error}; reset or delete {} (e.g. '{{}}') and re-run 'codemode import <config>' (or run 'codemode [--state-dir <path>] servers reset' — with this state dir: '{}')",
            path.display(),
            path.display(),
            servers_reset_command(state)
        )
    })?;
    let defs_value = value
        .get("mcpServers")
        .filter(|candidate| candidate.is_object())
        .cloned()
        .unwrap_or(value);
    serde_json::from_value(defs_value).map_err(|error| {
        format!(
            "servers file {} is corrupt: {error}; reset or delete {} (e.g. '{{}}') and re-run 'codemode import <config>' (or run 'codemode [--state-dir <path>] servers reset' — with this state dir: '{}')",
            path.display(),
            path.display(),
            servers_reset_command(state)
        )
    })
}

/// Remove one downstream server from `<state-dir>/servers.json` and
/// write the updated map back. Returns `Ok(true)` when the server was
/// present (and removed), `Ok(false)` when it was not configured —
/// in that case the file (and the state dir) is left untouched.
/// Placeholders stay unexpanded: this only edits the persisted map.
pub fn remove_downstream_server(state: &Path, name: &str) -> Result<bool, String> {
    let mut servers = load_downstream_servers(state)?;
    if servers.remove(name).is_none() {
        return Ok(false);
    }
    save_downstream_servers(state, &servers)?;
    Ok(true)
}

/// Reset `<state-dir>/servers.json` to `{}` (the `servers reset`
/// recovery command): overwrites the file whether it is corrupt,
/// present, or missing, so a corrupt servers file can never brick
/// startup with no in-band way out.
pub fn reset_downstream_servers(state: &Path) -> Result<(), String> {
    save_downstream_servers(state, &BTreeMap::new())
}

pub fn save_downstream_servers(
    state: &Path,
    servers: &BTreeMap<String, DownstreamServerDef>,
) -> Result<(), String> {
    fs::create_dir_all(state)
        .map_err(|error| format!("cannot create state dir {}: {error}", state.display()))?;
    let text = serde_json::to_string_pretty(servers)
        .map_err(|error| format!("failed to serialize servers file: {error}"))?;
    fs::write(servers_path(state), format!("{text}\n"))
        .map_err(|error| format!("cannot write servers file: {error}"))
}

/// Parse an imported MCP client config (see
/// [`crate::downstream::parse_import_config`]), merge its stdio
/// servers into `<state-dir>/servers.json` (imported entries win on
/// name collision; placeholders preserved), and return what was
/// imported plus the skip notices for the CLI to print.
pub fn import_downstream_servers(
    state: &Path,
    config_text: &str,
) -> Result<ImportedServers, String> {
    let imported = crate::downstream::parse_import_config(config_text)?;
    let mut merged = load_downstream_servers(state)?;
    for (name, def) in &imported.servers {
        merged.insert(name.clone(), def.clone());
    }
    save_downstream_servers(state, &merged)?;
    Ok(imported)
}

/// Persisted plugin file: the validated plugin name mirrored as a
/// path under `plugins/` (`policy/no-delete` →
/// `plugins/policy/no-delete.json`). Names cannot contain `..`
/// segments (validated by `OverlayName`), so this cannot escape.
fn plugin_path(state: &Path, name: &OverlayName) -> PathBuf {
    plugin_path_in(&plugins_dir(state), name)
}

fn legacy_plugin_path(state: &Path, name: &OverlayName) -> PathBuf {
    plugin_path_in(&legacy_plugins_dir(state), name)
}

fn plugin_path_in(base_dir: &Path, name: &OverlayName) -> PathBuf {
    let mut path = base_dir.to_path_buf();
    for segment in name.as_str().split('/') {
        path.push(segment);
    }
    path.with_extension("json")
}

/// Create `<state-dir>` (and `plugins/`) if needed. Only the
/// writing commands may call this (`plugin install`, and indirectly
/// `import` / `plugin remove` via the store helpers below):
/// read-only startup must never dirty the working directory.
pub fn ensure_layout(state: &Path) -> Result<(), String> {
    fs::create_dir_all(state)
        .map_err(|error| format!("cannot create state dir {}: {error}", state.display()))?;
    fs::create_dir_all(plugins_dir(state)).map_err(|error| {
        format!(
            "cannot create plugins dir {}: {error}",
            plugins_dir(state).display()
        )
    })?;
    Ok(())
}

pub fn read_stack(state: &Path) -> Result<Vec<OverlayName>, String> {
    let path = stack_path(state);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = fs::read_to_string(&path)
        .map_err(|error| format!("cannot read stack file {}: {error}", path.display()))?;
    let file: StackFile = serde_json::from_str(&text).map_err(|error| {
        format!(
            "stack file {} is corrupt: {error}; reset or edit {} to '{}' (or run 'codemode [--state-dir <path>] plugin reset' — with this state dir: '{}')",
            path.display(),
            path.display(),
            "{\"active\":[]}",
            plugin_reset_command(state)
        )
    })?;
    let mut names = Vec::with_capacity(file.active.len());
    for raw in file.active {
        let name = OverlayName::new(&raw).map_err(|error| {
            format!(
                "stack file {} holds an invalid plugin name '{raw}': {error}; reset {} or run 'codemode [--state-dir <path>] plugin reset' (or '{}')",
                path.display(),
                path.display(),
                plugin_reset_command(state)
            )
        })?;
        names.push(name);
    }
    Ok(names)
}

pub fn write_stack(state: &Path, names: &[OverlayName]) -> Result<(), String> {
    // Writing `stack.json` is one of the few operations allowed to
    // create the state dir (callers: `plugin install` / `remove`).
    ensure_layout(state)?;
    let file = StackFile {
        active: names.iter().map(|name| name.as_str().to_string()).collect(),
    };
    let text = serde_json::to_string_pretty(&file)
        .map_err(|error| format!("failed to serialize stack: {error}"))?;
    fs::write(stack_path(state), format!("{text}\n"))
        .map_err(|error| format!("cannot write stack file: {error}"))
}

/// Reset `<state-dir>/stack.json` to `{"active":[]}` (the
/// `plugin reset` recovery command): overwrites the file whether it
/// is corrupt, present, or missing, so a corrupt stack file can
/// never brick startup with no in-band way out. Persisted plugin
/// files under `plugins/` are left on disk, simply no longer active.
pub fn reset_stack(state: &Path) -> Result<(), String> {
    write_stack(state, &[])
}

/// Recovery path for `plugin remove`: edit `<state-dir>/stack.json`
/// directly (no runtime build, so a corrupt/tampered persisted
/// plugin cannot brick removal). Returns `Ok(true)` when `name` was
/// in the active list and was removed, `Ok(false)` when it was not
/// active.
pub fn remove_from_stack(state: &Path, name: &OverlayName) -> Result<bool, String> {
    let mut active = read_stack(state)?;
    let Some(position) = active.iter().position(|candidate| candidate == name) else {
        return Ok(false);
    };
    active.remove(position);
    write_stack(state, &active)?;
    Ok(true)
}

pub fn load_persisted_overlay(state: &Path, name: &OverlayName) -> Result<Overlay, String> {
    let primary = plugin_path(state, name);
    let legacy = legacy_plugin_path(state, name);
    let path = if primary.exists() || !legacy.exists() {
        primary
    } else {
        legacy
    };
    let text = fs::read_to_string(&path).map_err(|_| {
        format!(
            "unknown plugin '{name}': no persisted submission at {} (run `codemode plugin install <dir>` first)",
            path.display()
        )
    })?;
    let plugin: Overlay = serde_json::from_str(&text).map_err(|error| {
        format!(
            "persisted plugin '{name}' at {} is corrupt: {error}",
            path.display()
        )
    })?;
    if plugin.name() != name {
        return Err(format!(
            "persisted plugin at {} declares name '{}' but was filed under '{name}'",
            path.display(),
            plugin.name()
        ));
    }
    Ok(plugin)
}

pub fn persist_overlay(state: &Path, plugin: &Overlay) -> Result<(), String> {
    let path = plugin_path(state, plugin.name());
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("cannot create plugin dir {}: {error}", parent.display()))?;
    }
    let text = serde_json::to_string_pretty(plugin)
        .map_err(|error| format!("failed to serialize plugin: {error}"))?;
    fs::write(&path, format!("{text}\n"))
        .map_err(|error| format!("cannot write persisted plugin {}: {error}", path.display()))
}

/// Best-effort append to `history.jsonl`. Auxiliary: a failed append
/// never changes a command outcome.
pub fn append_history(state: &Path, record: Value) {
    // Best-effort only when the state dir already exists: never
    // create it (a read-only command's startup path also lands here).
    if !state.exists() {
        return;
    }
    let Ok(mut line) = serde_json::to_string(&record) else {
        return;
    };
    line.push('\n');
    if let Ok(mut file) = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(history_path(state))
    {
        let _ = file.write_all(line.as_bytes());
    }
}

pub fn format_checks(report: &AdmissionReport) -> String {
    let mut out = String::new();
    for check in &report.checks {
        let kind = match check.kind {
            CheckKind::Schema => "schema",
            CheckKind::Capability => "capability",
            CheckKind::Budget => "budget",
            CheckKind::Tests => "tests",
        };
        match &check.reason {
            Some(reason) => out.push_str(&format!("  {kind}: FAIL ({reason})\n")),
            None => out.push_str(&format!("  {kind}: pass\n")),
        }
    }
    out
}

/// Build a runtime from the fixed base + `registry` with no
/// persisted plugins (library/tests). The parent-runtime slot is
/// wired before this returns, so `execute` works immediately.
pub async fn build_in_memory_runtime(
    registry: effects::ToolRegistry,
) -> Result<Arc<Runtime>, String> {
    let (table, runtime_slot) = effects::build_effect_table(registry)?;
    let base = base::build_base()?;
    let isolate: Arc<dyn Isolate> = Arc::new(QuickJsIsolate::new());
    let runtime = Runtime::new(base, isolate, table, runtime_limits())
        .await
        .map_err(|error| format!("failed to build runtime: {error}"))?;
    let runtime = Arc::new(runtime);
    runtime_slot.set(Arc::clone(&runtime));
    Ok(runtime)
}

/// Rebuild the runtime for one process: fixed base, registered
/// effects, then re-admit + activate every persisted active plugin
/// through the normal `submit`/`activate` path. Any failure (missing
/// or corrupt persisted plugin, admission rejection, load failure)
/// is fatal — nothing runs on a trusted stack restored from disk.
pub async fn build_runtime_with_registry(
    state: &Path,
    registry: effects::ToolRegistry,
) -> Result<Arc<Runtime>, String> {
    // No `ensure_layout`: building a runtime is a read-only startup
    // path (`search`, `inspect`, `plugin list`/`check`, `execute`),
    // so a missing state dir simply means an empty stack / no
    // downstream servers — it must not be created on disk here.
    // Only the writing commands create it (`import` via
    // `save_downstream_servers`, `plugin install`/`remove` via
    // `ensure_layout` / `write_stack` / `persist_overlay`).
    let active_names = read_stack(state)?;
    // Downstream stdio servers from servers.json attach lazily:
    // nothing spawns until a catalog/call (or the guest mcp proxy
    // build) first needs that server.
    let downstream_defs = load_downstream_servers(state)?;
    if !downstream_defs.is_empty() {
        registry.set_downstream_pool(DownstreamPool::from_defs(downstream_defs));
    }
    let runtime = build_in_memory_runtime(registry).await?;

    for name in &active_names {
        let remove_command = plugin_remove_command(state, name);
        let plugin = load_persisted_overlay(state, name).map_err(|error| {
            format!(
                "startup re-admission failed: {error}; recovery: \
                 run '{remove_command}' or edit {}",
                stack_path(state).display()
            )
        })?;
        let report = runtime.submit(plugin).await;
        if !report.is_admitted() {
            let detail = format_checks(&report);
            append_history(
                state,
                json!({
                    "event": "startup_re_admission_failed",
                    "plugin": name.as_str(),
                    "overlay": name.as_str(),
                    "outcome": "rejected",
                    "checks": serde_json::to_value(&report.checks).unwrap_or(Value::Null),
                }),
            );
            return Err(format!(
                "startup re-admission of active plugin '{name}' failed; \
                 refusing to run on a tampered or stale persisted stack; recovery: \
                 run '{remove_command}' or edit {}:\n{detail}",
                stack_path(state).display()
            ));
        }
        let admitted = report.into_admitted().ok_or_else(|| {
            format!(
                "startup re-admission of '{name}' produced no token; recovery: \
                 run '{remove_command}' or edit {}",
                stack_path(state).display()
            )
        })?;
        runtime.activate(admitted).await.map_err(|error| {
            format!(
                "startup re-admission of active plugin '{name}' failed to activate: {error}; \
                 recovery: run '{remove_command}' or edit {}",
                stack_path(state).display()
            )
        })?;
    }
    Ok(runtime)
}

/// Rebuild the runtime with an empty registry (the real-user
/// default): only tools from imported downstream stdio MCP servers
/// in `<state-dir>/servers.json` are visible — no built-in demo
/// tools (`math_add`, `flaky_ping`, `echo_secret`, …).
pub async fn build_runtime(state: &Path) -> Result<Arc<Runtime>, String> {
    build_runtime_with_registry(state, effects::ToolRegistry::new()).await
}

/// Rebuild the runtime with the built-in demo tools registered
/// (the `--demo` CLI flag; library/test callers may also use
/// [`effects::ToolRegistry::with_builtins`] directly).
pub async fn build_demo_runtime(state: &Path) -> Result<Arc<Runtime>, String> {
    build_runtime_with_registry(state, effects::ToolRegistry::with_builtins()).await
}

/// Load a plugin directory: `manifest.json` at the root plus one
/// JS module per `*.js` file found recursively, where the module id
/// is the path relative to the directory without the `.js` suffix
/// (`policy.js` → `policy`, `test/check.js` → `test/check`).
pub fn load_overlay_dir(dir: &Path) -> Result<Overlay, String> {
    let manifest_path = dir.join("manifest.json");
    let text = fs::read_to_string(&manifest_path).map_err(|error| {
        format!(
            "cannot read plugin manifest {}: {error}",
            manifest_path.display()
        )
    })?;
    let manifest: OverlayManifest = serde_json::from_str(&text).map_err(|error| {
        format!(
            "plugin manifest {} is invalid: {error}",
            manifest_path.display()
        )
    })?;

    let mut files = Vec::new();
    collect_js_files(dir, &mut files)?;
    files.sort();
    let mut modules = Vec::with_capacity(files.len());
    for path in files {
        let relative = path.strip_prefix(dir).map_err(|error| {
            format!(
                "plugin module {} escapes its directory: {error}",
                path.display()
            )
        })?;
        let relative = relative.to_string_lossy().replace('\\', "/");
        let id_text = relative
            .strip_suffix(".js")
            .ok_or_else(|| format!("plugin module {} is not a .js file", path.display()))?;
        let id = ModuleId::new(id_text).map_err(|error| {
            format!(
                "plugin module file {} gives invalid module id '{id_text}': {error}",
                path.display()
            )
        })?;
        let source = fs::read_to_string(&path)
            .map_err(|error| format!("cannot read plugin module {}: {error}", path.display()))?;
        modules.push(Module::js(id, source));
    }
    if modules.is_empty() {
        return Err(format!(
            "plugin directory {} contains no .js modules",
            dir.display()
        ));
    }
    Ok(Overlay::new(manifest, modules))
}

/// Load a plugin directory (public-name alias for [`load_overlay_dir`]).
pub fn load_plugin_dir(dir: &Path) -> Result<Overlay, String> {
    load_overlay_dir(dir)
}

fn collect_js_files(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let entries = fs::read_dir(dir)
        .map_err(|error| format!("cannot read plugin directory {}: {error}", dir.display()))?;
    for entry in entries {
        let entry = entry
            .map_err(|error| format!("cannot read plugin directory {}: {error}", dir.display()))?;
        let path = entry.path();
        if path.is_dir() {
            collect_js_files(&path, out)?;
        } else if path.extension().is_some_and(|ext| ext == "js") {
            out.push(path);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_state(tag: &str) -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|dur| dur.as_nanos())
            .unwrap_or(0);
        let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "codemode-state-test-{tag}-{}-{nanos}-{counter}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn reset_commands_are_state_dir_aware() {
        assert_eq!(
            servers_reset_command(Path::new(DEFAULT_STATE_DIR)),
            "codemode servers reset"
        );
        assert_eq!(
            servers_reset_command(Path::new("/tmp/custom-state")),
            "codemode --state-dir /tmp/custom-state servers reset"
        );
        assert_eq!(
            plugin_reset_command(Path::new(DEFAULT_STATE_DIR)),
            "codemode plugin reset"
        );
        assert_eq!(
            plugin_reset_command(Path::new("/tmp/custom-state")),
            "codemode --state-dir /tmp/custom-state plugin reset"
        );
    }

    #[test]
    fn reset_recovers_corrupt_servers_and_stack_files() {
        let state = scratch_state("reset-corrupt");
        // Corrupt files: reset overwrites both, when corrupt or present.
        fs::write(state.join("servers.json"), "not json {{{ corrupt").unwrap();
        fs::write(state.join("stack.json"), "not json {{{ corrupt").unwrap();
        let servers_error = read_stack(&state).unwrap_err();
        assert!(
            servers_error.contains("codemode [--state-dir <path>] plugin reset")
                && servers_error.contains(&plugin_reset_command(&state)),
            "corrupt stack error mentions plugin reset: {servers_error}"
        );
        let servers_error = load_downstream_servers(&state).unwrap_err();
        assert!(
            servers_error.contains("codemode [--state-dir <path>] servers reset")
                && servers_error.contains(&servers_reset_command(&state)),
            "corrupt servers error mentions servers reset: {servers_error}"
        );

        reset_downstream_servers(&state).unwrap();
        assert_eq!(
            fs::read_to_string(state.join("servers.json"))
                .unwrap()
                .trim(),
            "{}"
        );
        assert!(load_downstream_servers(&state).unwrap().is_empty());

        reset_stack(&state).unwrap();
        let written: Value =
            serde_json::from_str(&fs::read_to_string(state.join("stack.json")).unwrap()).unwrap();
        assert_eq!(written, json!({"active": []}));
        assert!(read_stack(&state).unwrap().is_empty());

        // Reset also clears a present (valid) file.
        fs::write(
            state.join("servers.json"),
            r#"{"alpha": {"command": "sh", "args": []}}"#,
        )
        .unwrap();
        reset_downstream_servers(&state).unwrap();
        assert!(load_downstream_servers(&state).unwrap().is_empty());
        let _ = fs::remove_dir_all(&state);
    }

    #[test]
    fn remove_command_includes_state_dir_only_when_custom() {
        let name = OverlayName::new("policy/read-only").unwrap();
        assert_eq!(
            plugin_remove_command(Path::new(DEFAULT_STATE_DIR), &name),
            "codemode plugin remove policy/read-only"
        );
        assert_eq!(
            plugin_remove_command(Path::new("/tmp/custom-state"), &name),
            "codemode --state-dir /tmp/custom-state plugin remove policy/read-only"
        );
    }
}
