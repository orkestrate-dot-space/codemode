//! File-backed `--state-dir` (default `./.clay-codemode`): persists
//! submitted overlays and the active stack order.
//!
//! State model (no trusted restore, I3): the state dir holds
//! submitted overlays (`overlays/<name>.json`, mirroring the overlay
//! name path), the active stack (`stack.json`, in activation order),
//! downstream stdio server definitions (`servers.json`, with
//! `${VAR}` / `{env:VAR}` placeholders preserved unexpanded —
//! expansion happens only in host memory at spawn time, see
//! [`crate::downstream`]), and an event history (`history.jsonl`).
//! On **every** startup the
//! runtime is rebuilt from the fixed base and every persisted active
//! overlay is re-admitted through `submit()` + `activate()`; if
//! re-admission fails (tampered/invalid persisted overlay) startup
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

/// On-disk active stack: overlay names in activation order.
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

fn overlays_dir(state: &Path) -> PathBuf {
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
    let value: Value = serde_json::from_str(&text)
        .map_err(|error| format!("servers file {} is corrupt: {error}", path.display()))?;
    let defs_value = value
        .get("mcpServers")
        .filter(|candidate| candidate.is_object())
        .cloned()
        .unwrap_or(value);
    serde_json::from_value(defs_value)
        .map_err(|error| format!("servers file {} is corrupt: {error}", path.display()))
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

/// Persisted overlay file: the validated overlay name mirrored as a
/// path under `overlays/` (`policy/no-delete` →
/// `overlays/policy/no-delete.json`). Names cannot contain `..`
/// segments (validated by `OverlayName`), so this cannot escape.
fn overlay_path(state: &Path, name: &OverlayName) -> PathBuf {
    let mut path = overlays_dir(state);
    for segment in name.as_str().split('/') {
        path.push(segment);
    }
    path.with_extension("json")
}

fn ensure_layout(state: &Path) -> Result<(), String> {
    fs::create_dir_all(state)
        .map_err(|error| format!("cannot create state dir {}: {error}", state.display()))?;
    fs::create_dir_all(overlays_dir(state)).map_err(|error| {
        format!(
            "cannot create overlays dir {}: {error}",
            overlays_dir(state).display()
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
    let file: StackFile = serde_json::from_str(&text)
        .map_err(|error| format!("stack file {} is corrupt: {error}", path.display()))?;
    let mut names = Vec::with_capacity(file.active.len());
    for raw in file.active {
        let name = OverlayName::new(&raw).map_err(|error| {
            format!(
                "stack file {} holds an invalid overlay name '{raw}': {error}",
                path.display()
            )
        })?;
        names.push(name);
    }
    Ok(names)
}

pub fn write_stack(state: &Path, names: &[OverlayName]) -> Result<(), String> {
    let file = StackFile {
        active: names.iter().map(|name| name.as_str().to_string()).collect(),
    };
    let text = serde_json::to_string_pretty(&file)
        .map_err(|error| format!("failed to serialize stack: {error}"))?;
    fs::write(stack_path(state), format!("{text}\n"))
        .map_err(|error| format!("cannot write stack file: {error}"))
}

pub fn load_persisted_overlay(state: &Path, name: &OverlayName) -> Result<Overlay, String> {
    let path = overlay_path(state, name);
    let text = fs::read_to_string(&path).map_err(|_| {
        format!(
            "unknown overlay '{name}': no persisted submission at {} (run submit first)",
            path.display()
        )
    })?;
    let overlay: Overlay = serde_json::from_str(&text).map_err(|error| {
        format!(
            "persisted overlay '{name}' at {} is corrupt: {error}",
            path.display()
        )
    })?;
    if overlay.name() != name {
        return Err(format!(
            "persisted overlay at {} declares name '{}' but was filed under '{name}'",
            path.display(),
            overlay.name()
        ));
    }
    Ok(overlay)
}

pub fn persist_overlay(state: &Path, overlay: &Overlay) -> Result<(), String> {
    let path = overlay_path(state, overlay.name());
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("cannot create overlay dir {}: {error}", parent.display()))?;
    }
    let text = serde_json::to_string_pretty(overlay)
        .map_err(|error| format!("failed to serialize overlay: {error}"))?;
    fs::write(&path, format!("{text}\n"))
        .map_err(|error| format!("cannot write persisted overlay {}: {error}", path.display()))
}

/// Best-effort append to `history.jsonl`. Auxiliary: a failed append
/// never changes a command outcome.
pub fn append_history(state: &Path, record: Value) {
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
/// persisted overlays (library/tests). The parent-runtime slot is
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
/// effects, then re-admit + activate every persisted active overlay
/// through the normal `submit`/`activate` path. Any failure (missing
/// or corrupt persisted overlay, admission rejection, load failure)
/// is fatal — nothing runs on a trusted stack restored from disk.
pub async fn build_runtime_with_registry(
    state: &Path,
    registry: effects::ToolRegistry,
) -> Result<Arc<Runtime>, String> {
    ensure_layout(state)?;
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
        let overlay = load_persisted_overlay(state, name)
            .map_err(|error| format!("startup re-admission failed: {error}"))?;
        let report = runtime.submit(overlay).await;
        if !report.is_admitted() {
            let detail = format_checks(&report);
            append_history(
                state,
                json!({
                    "event": "startup_re_admission_failed",
                    "overlay": name.as_str(),
                    "outcome": "rejected",
                    "checks": serde_json::to_value(&report.checks).unwrap_or(Value::Null),
                }),
            );
            return Err(format!(
                "startup re-admission of active overlay '{name}' failed; \
                 refusing to run on a tampered or stale persisted stack:\n{detail}"
            ));
        }
        let admitted = report
            .into_admitted()
            .ok_or_else(|| format!("startup re-admission of '{name}' produced no token"))?;
        runtime.activate(admitted).await.map_err(|error| {
            format!("startup re-admission of active overlay '{name}' failed to activate: {error}")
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

/// Load an overlay directory: `manifest.json` at the root plus one
/// JS module per `*.js` file found recursively, where the module id
/// is the path relative to the directory without the `.js` suffix
/// (`policy.js` → `policy`, `test/check.js` → `test/check`).
pub fn load_overlay_dir(dir: &Path) -> Result<Overlay, String> {
    let manifest_path = dir.join("manifest.json");
    let text = fs::read_to_string(&manifest_path).map_err(|error| {
        format!(
            "cannot read overlay manifest {}: {error}",
            manifest_path.display()
        )
    })?;
    let manifest: OverlayManifest = serde_json::from_str(&text).map_err(|error| {
        format!(
            "overlay manifest {} is invalid: {error}",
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
                "overlay module {} escapes its directory: {error}",
                path.display()
            )
        })?;
        let relative = relative.to_string_lossy().replace('\\', "/");
        let id_text = relative
            .strip_suffix(".js")
            .ok_or_else(|| format!("overlay module {} is not a .js file", path.display()))?;
        let id = ModuleId::new(id_text).map_err(|error| {
            format!(
                "overlay module file {} gives invalid module id '{id_text}': {error}",
                path.display()
            )
        })?;
        let source = fs::read_to_string(&path)
            .map_err(|error| format!("cannot read overlay module {}: {error}", path.display()))?;
        modules.push(Module::js(id, source));
    }
    if modules.is_empty() {
        return Err(format!(
            "overlay directory {} contains no .js modules",
            dir.display()
        ));
    }
    Ok(Overlay::new(manifest, modules))
}

fn collect_js_files(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let entries = fs::read_dir(dir)
        .map_err(|error| format!("cannot read overlay directory {}: {error}", dir.display()))?;
    for entry in entries {
        let entry = entry
            .map_err(|error| format!("cannot read overlay directory {}: {error}", dir.display()))?;
        let path = entry.path();
        if path.is_dir() {
            collect_js_files(&path, out)?;
        } else if path.extension().is_some_and(|ext| ext == "js") {
            out.push(path);
        }
    }
    Ok(())
}
