//! Plugin distribution: the plugin **index**, `install` source
//! resolution, GitHub cloning, and `new` scaffolding.
//!
//! A plugin can be installed from three kinds of source, in this
//! order: a local directory, a `github:owner/repo[/subpath][@ref]`
//! source (cloned with `git clone --depth 1` into a temp dir), or a
//! short name looked up in the index (the embedded `index.json`, or a
//! `--index <path>` file). Resolution only *locates* a plugin
//! directory; Clay admission still decides whether it may run —
//! nothing here bypasses `submit`/`activate`.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use clay_core::OverlayName;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::base;

/// The starter-plugin index embedded in the binary (repo-root
/// `index.json`, `include_str!` so `codemode plugin list --available` and name lookups
/// work offline from any working directory).
pub const EMBEDDED_INDEX_TEXT: &str = include_str!("../index.json");

/// Slots a new plugin may target with `codemode plugin new`.
pub const SLOTS: [&str; 4] = ["discover", "execute", "policy", "shape"];

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

// -- Index --------------------------------------------------------------------

/// One entry in a plugin index (`index.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexEntry {
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub slot: String,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub source: String,
}

/// Parse index JSON text: either a top-level array of entries (the
/// embedded format) or an object with a `"plugins"` array.
pub fn parse_index(text: &str) -> Result<Vec<IndexEntry>, String> {
    let value: Value =
        serde_json::from_str(text).map_err(|error| format!("index is not valid JSON: {error}"))?;
    let entries_value = match value {
        Value::Array(_) => value,
        Value::Object(mut object) => match object.remove("plugins") {
            Some(array @ Value::Array(_)) => array,
            Some(_) => return Err("index \"plugins\" must be an array".to_string()),
            None => {
                return Err(
                    "index must be an array of plugins or an object with a \"plugins\" array"
                        .to_string(),
                );
            }
        },
        _ => {
            return Err(
                "index must be an array of plugins or an object with a \"plugins\" array"
                    .to_string(),
            );
        }
    };
    let entries: Vec<IndexEntry> = serde_json::from_value(entries_value)
        .map_err(|error| format!("index entries are invalid: {error}"))?;
    Ok(entries)
}

/// The embedded starter-plugin index.
pub fn embedded_index() -> Result<Vec<IndexEntry>, String> {
    parse_index(EMBEDDED_INDEX_TEXT)
}

/// Load an index from `--index <path>`, or the embedded index when no
/// path is given.
pub fn load_index(path: Option<&Path>) -> Result<Vec<IndexEntry>, String> {
    match path {
        Some(path) => {
            let text = fs::read_to_string(path)
                .map_err(|error| format!("cannot read index {}: {error}", path.display()))?;
            parse_index(&text).map_err(|error| format!("index {}: {error}", path.display()))
        }
        None => embedded_index(),
    }
}

/// Look up an entry by exact name; as a convenience, a unique
/// `…/<name>` suffix match (e.g. `read-only`) also resolves.
pub fn lookup_index<'a>(entries: &'a [IndexEntry], name: &str) -> Option<&'a IndexEntry> {
    if let Some(entry) = entries.iter().find(|entry| entry.name == name) {
        return Some(entry);
    }
    let suffix = format!("/{name}");
    let mut candidates = entries.iter().filter(|entry| entry.name.ends_with(&suffix));
    match (candidates.next(), candidates.next()) {
        (Some(only), None) => Some(only),
        _ => None,
    }
}

/// Capability badge for an entry: `none`, or the capabilities joined
/// with `, ` (single-capability starters render as just `catalog` /
/// `call`).
pub fn capabilities_badge(capabilities: &[String]) -> String {
    if capabilities.is_empty() {
        "none".to_string()
    } else {
        capabilities.join(", ")
    }
}

/// Render the index listing printed by `codemode plugin list --available`: one line per
/// plugin with name, package version, slot, mode, capabilities badge, and description.
pub fn format_index(entries: &[IndexEntry]) -> String {
    if entries.is_empty() {
        return "(no plugins in index)\n".to_string();
    }
    let mut out = String::new();
    for entry in entries {
        let version = if entry.version.is_empty() {
            String::new()
        } else {
            format!(" v{}", entry.version)
        };
        out.push_str(&format!(
            "{}{version}  slot: {}  mode: {}  capabilities: {}  {}\n",
            entry.name,
            entry.slot,
            entry.mode,
            capabilities_badge(&entry.capabilities),
            entry.description.trim()
        ));
    }
    out
}

// -- GitHub sources -------------------------------------------------------------

/// A parsed `github:owner/repo[/subpath][@ref]` source.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubRef {
    pub owner: String,
    pub repo: String,
    /// Path inside the cloned repository (empty = repository root).
    pub subpath: String,
    /// Optional git ref (branch or tag) from a trailing `@<ref>`.
    pub git_ref: Option<String>,
}

fn valid_github_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && segment
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// Parse `github:owner/repo[/subpath][@ref]`.
///
/// The `@<ref>` suffix (after the repo or the subpath) is split off
/// first; a trailing `.git` on the repo segment is stripped.
/// `.`/`..`/empty segments are rejected so a subpath cannot escape
/// the cloned repository.
pub fn parse_github_source(source: &str) -> Result<GithubRef, String> {
    let rest = source
        .strip_prefix("github:")
        .ok_or_else(|| format!("'{source}' is not a github: source"))?;
    if rest.is_empty() {
        return Err("github: source needs owner/repo".to_string());
    }
    let (path_part, git_ref) = match rest.rsplit_once('@') {
        Some((before, after)) => {
            if before.is_empty() {
                return Err(format!("github: source '{source}' has an empty owner/repo"));
            }
            if after.is_empty() {
                return Err(format!("github: source '{source}' has an empty @ref"));
            }
            (before, Some(after.to_string()))
        }
        None => (rest, None),
    };
    let segments: Vec<&str> = path_part.split('/').collect();
    if segments.len() < 2 {
        return Err(format!(
            "github: source '{source}' needs at least owner/repo"
        ));
    }
    let owner = segments[0];
    let repo_raw = segments[1];
    let repo = repo_raw.strip_suffix(".git").unwrap_or(repo_raw);
    if !valid_github_segment(owner) || !valid_github_segment(repo) {
        return Err(format!(
            "github: source '{source}' has an invalid owner or repo segment"
        ));
    }
    for segment in &segments[2..] {
        if !valid_github_segment(segment) {
            return Err(format!(
                "github: source '{source}' has an invalid subpath segment '{segment}'"
            ));
        }
    }
    Ok(GithubRef {
        owner: owner.to_string(),
        repo: repo.to_string(),
        subpath: segments[2..].join("/"),
        git_ref,
    })
}

fn clone_url_for_base(github: &GithubRef, base: &str) -> String {
    format!(
        "{}/{}/{}.git",
        base.trim_end_matches('/'),
        github.owner,
        github.repo
    )
}

/// Clone URL for a GitHub source. The base defaults to
/// `https://github.com` and can be overridden with
/// `CODEMODE_GITHUB_BASE` (e.g. a `file://` mirror for offline use).
pub fn github_clone_url(github: &GithubRef) -> String {
    let base = std::env::var("CODEMODE_GITHUB_BASE")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "https://github.com".to_string());
    clone_url_for_base(github, &base)
}

/// Run `git clone --depth 1 [--branch <ref>] <url> <dest>`.
pub fn clone_git_repo(url: &str, git_ref: Option<&str>, dest: &Path) -> Result<(), String> {
    let mut command = Command::new("git");
    command.arg("clone").arg("--depth").arg("1");
    if let Some(git_ref) = git_ref {
        command.arg("--branch").arg(git_ref);
    }
    command.arg(url).arg(dest);
    let output = command
        .output()
        .map_err(|error| format!("failed to run git clone for '{url}': {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let detail = {
            let trimmed = stderr.trim();
            if trimmed.is_empty() {
                stdout.trim()
            } else {
                trimmed
            }
        };
        return Err(format!("git clone of '{url}' failed: {detail}"));
    }
    Ok(())
}

fn unique_temp_dir(tag: &str) -> PathBuf {
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!(
        "codemode-{tag}-{}-{nanos}-{counter}",
        std::process::id()
    ))
}

// -- Source resolution ----------------------------------------------------------

/// A resolved plugin directory. When the plugin was cloned, the temp
/// clone root is removed on drop.
pub struct ResolvedPlugin {
    dir: PathBuf,
    temp_root: Option<PathBuf>,
}

impl ResolvedPlugin {
    /// The plugin directory (`manifest.json` + `.js` modules).
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn local(dir: PathBuf) -> Self {
        Self {
            dir,
            temp_root: None,
        }
    }
}

impl Drop for ResolvedPlugin {
    fn drop(&mut self) {
        if let Some(root) = &self.temp_root {
            let _ = fs::remove_dir_all(root);
        }
    }
}

fn resolve_github_source(source: &str) -> Result<ResolvedPlugin, String> {
    let github = parse_github_source(source)?;
    let url = github_clone_url(&github);
    let temp_root = unique_temp_dir("install");
    fs::create_dir_all(&temp_root)
        .map_err(|error| format!("cannot create temp dir {}: {error}", temp_root.display()))?;
    let clone_dest = temp_root.join("repo");
    if let Err(error) = clone_git_repo(&url, github.git_ref.as_deref(), &clone_dest) {
        let _ = fs::remove_dir_all(&temp_root);
        return Err(error);
    }
    let dir = if github.subpath.is_empty() {
        clone_dest
    } else {
        clone_dest.join(&github.subpath)
    };
    if !dir.is_dir() {
        let shown = if github.subpath.is_empty() {
            "the repository root".to_string()
        } else {
            format!("subpath '{}'", github.subpath)
        };
        let _ = fs::remove_dir_all(&temp_root);
        return Err(format!(
            "github: source '{source}' cloned {} but {shown} is not a directory in it",
            url
        ));
    }
    if !dir.join("manifest.json").is_file() {
        let _ = fs::remove_dir_all(&temp_root);
        return Err(format!(
            "github: source '{source}' plugin directory {} has no manifest.json",
            dir.display()
        ));
    }
    Ok(ResolvedPlugin {
        dir,
        temp_root: Some(temp_root),
    })
}

fn resolve_file_url(source: &str) -> Result<ResolvedPlugin, String> {
    let rest = source.strip_prefix("file://").unwrap_or(source);
    let rest = rest.strip_prefix("localhost").unwrap_or(rest);
    let path = PathBuf::from(rest);
    if path.is_dir() {
        Ok(ResolvedPlugin::local(path))
    } else {
        Err(format!(
            "file:// plugin directory '{}' not found",
            path.display()
        ))
    }
}

// Keep the indexed packages in the same binary as their index. An
// installed binary must work offline, even after its checkout moves.
fn bundled(source: &str) -> Result<ResolvedPlugin, String> {
    macro_rules! files {
        ($dir:literal, $($name:literal),+) => {
            &[$(($name, include_str!(concat!("../plugins/", $dir, "/", $name)))),+]
        };
    }
    let files: &[(&str, &str)] = match source {
        "plugins/discover/ts-compact" => files!(
            "discover/ts-compact",
            "manifest.json",
            "discover.js",
            "test/check.js"
        ),
        "plugins/policy/read-only" => files!(
            "policy/read-only",
            "manifest.json",
            "policy.js",
            "test/check.js"
        ),
        "plugins/policy/retry-idempotent" => files!(
            "policy/retry-idempotent",
            "manifest.json",
            "policy.js",
            "test/check.js"
        ),
        "plugins/shape/truncate-8kb" => files!(
            "shape/truncate-8kb",
            "manifest.json",
            "shape.js",
            "test/check.js"
        ),
        "plugins/lint/no-while-true" => files!(
            "lint/no-while-true",
            "manifest.json",
            "execute.js",
            "lint.js",
            "test/check.js"
        ),
        _ => return Err(format!("missing bundled plugin '{source}'")),
    };
    let dir = unique_temp_dir("starter");
    fs::create_dir(&dir).map_err(|e| format!("cannot unpack {source}: {e}"))?;
    let resolved = ResolvedPlugin {
        temp_root: Some(dir.clone()),
        dir,
    };
    for (name, content) in files {
        let path = resolved.dir.join(name);
        fs::create_dir_all(path.parent().unwrap())
            .and_then(|_| fs::write(path, content))
            .map_err(|e| format!("cannot unpack {source}: {e}"))?;
    }
    Ok(resolved)
}

fn resolve_index_entry(
    entry: &IndexEntry,
    index_path: Option<&Path>,
) -> Result<ResolvedPlugin, String> {
    let source = entry.source.trim();
    if source.is_empty() {
        return Err(format!("index entry '{}' has no source", entry.name));
    }
    if source.starts_with("github:") {
        return resolve_github_source(source);
    }
    if source.starts_with("file://") {
        return resolve_file_url(source);
    }
    let source_path = Path::new(source);
    if source_path.is_absolute() {
        if source_path.is_dir() {
            return Ok(ResolvedPlugin::local(source_path.to_path_buf()));
        }
        return Err(format!(
            "index entry '{}' source '{}' is not a directory",
            entry.name, source
        ));
    }
    if index_path.is_none() {
        return bundled(source);
    }
    // Relative source: prefer the directory the index file lives in,
    // then the current working directory, then the compile-time repo
    // root (so a repo-built binary finds its starters from anywhere).
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(index_path) = index_path {
        if let Some(parent) = index_path.parent() {
            if parent.as_os_str().is_empty() {
                candidates.push(PathBuf::from(source));
            } else {
                candidates.push(parent.join(source));
            }
        }
    }
    candidates.push(PathBuf::from(source));
    candidates.push(Path::new(env!("CARGO_MANIFEST_DIR")).join(source));
    for candidate in &candidates {
        if candidate.is_dir() {
            return Ok(ResolvedPlugin::local(candidate.clone()));
        }
    }
    let tried: Vec<String> = candidates
        .iter()
        .map(|candidate| candidate.display().to_string())
        .collect();
    Err(format!(
        "index entry '{}' source '{}' not found (tried: {})",
        entry.name,
        source,
        tried.join(", ")
    ))
}

/// Resolve an `install` source to a plugin directory:
///
/// 1. a local directory (an existing dir path, or one starting with
///    `.` or `/`), or a `file://` directory,
/// 2. `github:owner/repo[/subpath][@ref]` (cloned to a temp dir),
/// 3. a short name looked up in `index_entries`; `index_path` is the
///    `--index` file when the index came from disk, `None` for the
///    embedded index (whose starter packages ship with the binary).
pub fn resolve_plugin_source(
    source: &str,
    index_entries: &[IndexEntry],
    index_path: Option<&Path>,
) -> Result<ResolvedPlugin, String> {
    let source = source.trim();
    if source.is_empty() {
        return Err("install requires a non-empty source".to_string());
    }
    if source.starts_with("github:") {
        return resolve_github_source(source);
    }
    if source.starts_with("file://") {
        return resolve_file_url(source);
    }
    let path = Path::new(source);
    let explicit_local = source.starts_with('.') || source.starts_with('/');
    if path.is_dir() || explicit_local {
        if path.is_dir() {
            return Ok(ResolvedPlugin::local(path.to_path_buf()));
        }
        return Err(format!("plugin directory '{source}' not found"));
    }
    if let Some(entry) = lookup_index(index_entries, source) {
        let entry = entry.clone();
        return resolve_index_entry(&entry, index_path);
    }
    Err(format!(
        "unknown plugin source '{source}': not a local directory, a github: source, \
         or a name in the index (run `codemode plugin list --available`)"
    ))
}

// -- Scaffolding (`codemode plugin new`) ------------------------------------------

/// Whether `slot` is one of the four base slots.
pub fn is_valid_slot(slot: &str) -> bool {
    SLOTS.contains(&slot)
}

fn capability(effect: &str) -> Value {
    json!({"effect": effect, "constraint": null})
}

/// The manifest pieces for a scaffolded plugin targeting `slot`: the
/// slot's exact input/output schemas from `base.rs` and the
/// capabilities that slot actually holds (`shape` holds none).
fn slot_manifest_pieces(slot: &str) -> Result<(Value, Value, Vec<Value>), String> {
    match slot {
        "discover" => Ok((
            base::discover_input_schema(),
            base::discover_output_schema(),
            vec![capability("catalog")],
        )),
        "execute" => Ok((
            base::execute_input_schema(),
            base::script_result_schema(),
            vec![capability("run_script")],
        )),
        "policy" => Ok((
            base::policy_input_schema(),
            base::policy_output_schema(),
            vec![capability("call")],
        )),
        "shape" => Ok((
            base::script_result_schema(),
            base::script_result_schema(),
            Vec::new(),
        )),
        other => Err(format!(
            "invalid slot '{other}': expected one of {}",
            SLOTS.join("|")
        )),
    }
}

fn derive_plugin_name(
    dir: &Path,
    slot: &str,
    override_name: Option<&str>,
) -> Result<String, String> {
    if let Some(name) = override_name {
        let validated = OverlayName::new(name)
            .map_err(|error| format!("invalid plugin name '{name}': {error}"))?;
        return Ok(validated.as_str().to_string());
    }
    let base = dir
        .file_name()
        .ok_or_else(|| {
            format!(
                "cannot derive a plugin name from '{}'; pass --name <slot>/<name>",
                dir.display()
            )
        })?
        .to_str()
        .ok_or_else(|| {
            format!(
                "cannot derive a plugin name from '{}'; pass --name <slot>/<name>",
                dir.display()
            )
        })?;
    if base.is_empty() || base == "." || base == ".." || !valid_github_segment(base) {
        return Err(format!(
            "cannot derive a plugin name from directory '{}'; \
             rename the directory or pass --name <slot>/<name>",
            dir.display()
        ));
    }
    let candidate = format!("{slot}/{base}");
    OverlayName::new(&candidate)
        .map_err(|error| format!("invalid plugin name '{candidate}': {error}"))?;
    Ok(candidate)
}

fn scaffold_slot_js(slot: &str) -> String {
    if slot == "discover" {
        // Guard `tools` against the mock-`null` catalog response at
        // admission, so editing in a `.filter(...)` step works out
        // of the box instead of throwing on `null.filter`.
        return "import prev from \"clay:prev\";\n\
                \n\
                export default async function main(input, effects) {\n\
                \x20 const out = await prev(input);\n\
                \x20 const tools = Array.isArray(out && out.tools) ? out.tools : [];\n\
                \x20 return { tools: tools.filter((tool) => tool !== null && typeof tool === \"object\") };\n\
                }\n"
            .to_string();
    }
    "import prev from \"clay:prev\";\n\nexport default async function main(input, effects) {\n  return await prev(input);\n}\n"
        .to_string()
}

/// Slot module for a scaffolded `replaces` plugin: no `clay:prev`
/// (there is no previous layer to chain through — this plugin *is*
/// the slot). It calls the slot's own effect directly (`effects.*`),
/// except `shape`, which holds no grants and just normalizes the
/// ScriptResult envelope like the base layer.
fn scaffold_slot_js_replaces(slot: &str) -> String {
    match slot {
        "discover" => {
            "export default async function main(input, effects) {\n\
             \x20 const tools = await effects.catalog({ query: input.query });\n\
             \x20 const list = Array.isArray(tools) ? tools : [];\n\
             \x20 return { tools: list.filter((tool) => tool !== null && typeof tool === \"object\") };\n\
             }\n"
                .to_string()
        }
        "execute" => {
            "export default async function main(input, effects) {\n\
             \x20 const language = input.language === undefined || input.language === null ? \"js\" : input.language;\n\
             \x20 return await effects.run_script({ language: language, code: input.code });\n\
             }\n"
                .to_string()
        }
        "policy" => {
            "export default async function main(input, effects) {\n\
             \x20 const args = input.args === undefined ? null : input.args;\n\
             \x20 return await effects.call({ tool: input.tool, args: args });\n\
             }\n"
                .to_string()
        }
        "shape" => {
            "export default function main(input, effects) {\n\
             \x20 const result = input && typeof input === \"object\" ? input : {};\n\
             \x20 const stats = result.stats && typeof result.stats === \"object\" ? result.stats : {};\n\
             \x20 return {\n\
             \x20   ok: Boolean(result.ok),\n\
             \x20   value: result.value === undefined ? null : result.value,\n\
             \x20   logs: Array.isArray(result.logs) ? result.logs : [],\n\
             \x20   error: result.error === undefined ? null : result.error,\n\
             \x20   stats: {\n\
             \x20     duration_ms: typeof stats.duration_ms === \"number\" ? stats.duration_ms : 0,\n\
             \x20     tool_calls: typeof stats.tool_calls === \"number\" ? stats.tool_calls : 0\n\
             \x20   }\n\
             \x20 };\n\
             }\n"
                .to_string()
        }
        _ => scaffold_slot_js(slot),
    }
}

/// The declared admission test shipped with a scaffolded plugin. It
/// calls the slot head through `clay:prev`; at admission the effects
/// are Clay's mock fork (handlers stubbed to return `null`), so the
/// assertions only check that the call completes with the slot's
/// envelope shape. The `execute` head is the exception: the base
/// `execute` layer feeds the (mock-`null`) `run_script` result into
/// `shape`, whose schema then rejects it, so its test only checks
/// that the composed entry point loaded as a function.
#[cfg(test)]
fn scaffold_test_js(slot: &str) -> String {
    scaffold_test_js_with_mode(slot, false)
}

/// Like [`scaffold_test_js`], but a `replaces` plugin is the slot
/// head itself — there is no previous layer — so its test comment
/// must not claim it calls the head `(through clay:prev)`.
fn scaffold_test_js_with_mode(slot: &str, replaces: bool) -> String {
    let (body, extra_comment) = match slot {
        "discover" => (
            "  const out = await discover({ query: \"\" }, effects);\n\
             \x20 const tools = Array.isArray(out && out.tools) ? out.tools : [];\n\
             \x20 const filtered = tools.filter((tool) => tool !== null && typeof tool === \"object\");\n\
             \x20 return typeof discover === \"function\" && Array.isArray(filtered);",
            "",
        ),
        "execute" => ("  return typeof execute === \"function\";", ""),
        "policy" => (
            "  const out = await policy({ tool: \"math_add\", args: { a: 1, b: 2 } }, effects);\n\
             \x20 return typeof policy === \"function\" && (out === null || (out !== null && typeof out === \"object\"));",
            "// Note: update this test if the policy blocks math_add. This test calls\n\
             // the policy head with tool \"math_add\"; if your policy blocks `math_add`\n\
             // (throws for it), change the tool below to one your policy allows, or\n\
             // assert that block instead.\n",
        ),
        "shape" => (
            "  const out = await shape(\n\
             \x20   { ok: true, value: 1, logs: [], error: null, stats: { duration_ms: 1, tool_calls: 2 } },\n\
             \x20   effects\n\
             \x20 );\n\
             \x20 return typeof shape === \"function\" && out.ok === true && out.value === 1 && out.stats.duration_ms === 1;",
            "",
        ),
        _ => ("  return true;", ""),
    };
    let via_prev = if replaces { "" } else { " (through clay:prev)" };
    format!(
        "// Declared admission test for a scaffolded {slot} plugin.\n\
         // Calls the head {slot} layer{via_prev}; admission runs it\n\
         // with mock effects, so it checks completion/envelope shape only.\n\
         {extra_comment}import {slot} from \"{slot}\";\n\
         \n\
         export default async function test(input, effects) {{\n\
         {body}\n\
         }}\n"
    )
}

/// Scaffold a new plugin in `dir`: `manifest.json` (exact slot
/// schemas, `extends: <slot>`, the slot's own capabilities),
/// `<slot>.js` (a `clay:prev` pass-through), and `test/check.js`
/// (a declared test that passes admission on the first try).
/// Returns the plugin name. Refuses to overwrite existing files.
pub fn scaffold_plugin(
    dir: &Path,
    slot: &str,
    name_override: Option<&str>,
) -> Result<String, String> {
    scaffold_plugin_with_mode(dir, slot, name_override, false)
}

/// Like [`scaffold_plugin`], but with `replaces: true` the manifest
/// declares `replaces: <slot>` instead of `extends: <slot>` and the
/// slot module is scaffolded without `clay:prev` (it calls the
/// slot's effect directly, or normalizes the envelope for `shape`).
pub fn scaffold_plugin_with_mode(
    dir: &Path,
    slot: &str,
    name_override: Option<&str>,
    replaces: bool,
) -> Result<String, String> {
    let (input_schema, output_schema, required_capabilities) = slot_manifest_pieces(slot)?;
    let name = derive_plugin_name(dir, slot, name_override)?;
    let manifest_path = dir.join("manifest.json");
    let slot_path = dir.join(format!("{slot}.js"));
    let test_path = dir.join("test").join("check.js");
    for path in [&manifest_path, &slot_path, &test_path] {
        if path.exists() {
            return Err(format!(
                "refusing to overwrite existing {} (plugin scaffold target already exists)",
                path.display()
            ));
        }
    }
    fs::create_dir_all(dir.join("test"))
        .map_err(|error| format!("cannot create plugin directory {}: {error}", dir.display()))?;
    let base = base::build_base()?;
    let id = clay_core::ModuleId::new(slot).map_err(|err| err.to_string())?;
    let version = base
        .slot(&id)
        .and_then(|s| s.contract_version.as_ref())
        .ok_or_else(|| format!("missing contract for {slot}"))?;
    let mut manifest = json!({
        "compatibility": {"product":"codemode","slots":{(slot):format!("={version}")}},
        "name": name,
        "version": "0.1.0",
        "required_capabilities": required_capabilities,
        "input_schema": input_schema,
        "output_schema": output_schema,
        "tests": ["test/check"],
    });
    if replaces {
        manifest["replaces"] = json!(slot);
    } else {
        manifest["extends"] = json!(slot);
    }
    let manifest_text = serde_json::to_string_pretty(&manifest)
        .map_err(|error| format!("failed to serialize manifest: {error}"))?;
    fs::write(&manifest_path, format!("{manifest_text}\n"))
        .map_err(|error| format!("cannot write {}: {error}", manifest_path.display()))?;
    let slot_js = if replaces {
        scaffold_slot_js_replaces(slot)
    } else {
        scaffold_slot_js(slot)
    };
    fs::write(&slot_path, slot_js)
        .map_err(|error| format!("cannot write {}: {error}", slot_path.display()))?;
    fs::write(&test_path, scaffold_test_js_with_mode(slot, replaces))
        .map_err(|error| format!("cannot write {}: {error}", test_path.display()))?;
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn github_source_parses_owner_repo_subpath_and_ref() {
        let parsed = parse_github_source(
            "github:orkestrate-dot-space/codemode/plugins/policy/read-only@v0.3.2",
        )
        .unwrap();
        assert_eq!(parsed.owner, "orkestrate-dot-space");
        assert_eq!(parsed.repo, "codemode");
        assert_eq!(parsed.subpath, "plugins/policy/read-only");
        assert_eq!(parsed.git_ref.as_deref(), Some("v0.3.2"));

        let parsed = parse_github_source("github:owner/repo").unwrap();
        assert_eq!(parsed.owner, "owner");
        assert_eq!(parsed.repo, "repo");
        assert_eq!(parsed.subpath, "");
        assert_eq!(parsed.git_ref, None);

        let parsed = parse_github_source("github:owner/repo.git@main").unwrap();
        assert_eq!(parsed.repo, "repo");
        assert_eq!(parsed.git_ref.as_deref(), Some("main"));

        let parsed = parse_github_source("github:owner/repo/some/path").unwrap();
        assert_eq!(parsed.subpath, "some/path");
        assert_eq!(parsed.git_ref, None);
    }

    #[test]
    fn github_source_rejects_malformed_sources() {
        for bad in [
            "owner/repo",
            "github:",
            "github:onlyowner",
            "github:/repo",
            "github:owner/",
            "github:owner/repo/../escape",
            "github:owner/repo/path@",
            "github:owner/repo//double",
            "github:ow ner/repo",
        ] {
            assert!(
                parse_github_source(bad).is_err(),
                "expected rejection: {bad:?}"
            );
        }
    }

    #[test]
    fn github_clone_url_uses_base_and_git_suffix() {
        let parsed = parse_github_source("github:owner/repo/sub@ref").unwrap();
        assert_eq!(
            clone_url_for_base(&parsed, "https://github.com"),
            "https://github.com/owner/repo.git"
        );
        assert_eq!(
            clone_url_for_base(&parsed, "file:///tmp/remotes/"),
            "file:///tmp/remotes/owner/repo.git"
        );
    }

    #[test]
    fn index_parses_array_and_plugins_object_forms() {
        let entry = r#"{"name":"policy/x","version":"0.1.0","slot":"policy","mode":"extends","capabilities":["call"],"description":"d","source":"plugins/policy/x"}"#;
        let from_array = parse_index(&format!("[{entry}]")).unwrap();
        assert_eq!(from_array.len(), 1);
        assert_eq!(from_array[0].name, "policy/x");
        assert_eq!(from_array[0].capabilities, ["call"]);

        let from_object = parse_index(&format!(r#"{{"plugins":[{entry}]}}"#)).unwrap();
        assert_eq!(from_object, from_array);

        assert!(parse_index("{}").is_err());
        assert!(parse_index("not json").is_err());
        assert!(parse_index(r#"{"plugins": 3}"#).is_err());
    }

    #[test]
    fn index_lookup_exact_then_unique_suffix() {
        let entries = embedded_index().unwrap();
        assert_eq!(
            lookup_index(&entries, "policy/read-only").unwrap().slot,
            "policy"
        );
        assert_eq!(
            lookup_index(&entries, "read-only").unwrap().name,
            "policy/read-only"
        );
        assert!(lookup_index(&entries, "nope").is_none());
        // Ambiguous suffix (two policy plugins share no suffix here, but
        // a shared suffix must not resolve).
        let dupes = vec![
            IndexEntry {
                name: "a/same".to_string(),
                version: String::new(),
                slot: "policy".to_string(),
                mode: "extends".to_string(),
                capabilities: Vec::new(),
                description: String::new(),
                source: "plugins/a/same".to_string(),
            },
            IndexEntry {
                name: "b/same".to_string(),
                version: String::new(),
                slot: "policy".to_string(),
                mode: "extends".to_string(),
                capabilities: Vec::new(),
                description: String::new(),
                source: "plugins/b/same".to_string(),
            },
        ];
        assert!(lookup_index(&dupes, "same").is_none());
        assert_eq!(lookup_index(&dupes, "a/same").unwrap().name, "a/same");
    }

    #[test]
    fn embedded_index_lists_the_five_starters_with_capabilities() {
        let entries = embedded_index().unwrap();
        let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "discover/ts-compact",
                "policy/read-only",
                "policy/retry-idempotent",
                "shape/truncate-8kb",
                "lint/no-while-true",
            ]
        );
        let by_name = |name: &str| {
            entries
                .iter()
                .find(|entry| entry.name == name)
                .unwrap_or_else(|| panic!("missing {name}"))
        };
        assert_eq!(by_name("discover/ts-compact").capabilities, ["catalog"]);
        assert_eq!(by_name("discover/ts-compact").mode, "replaces");
        assert_eq!(by_name("discover/ts-compact").slot, "discover");
        assert_eq!(by_name("policy/read-only").capabilities, ["call"]);
        assert_eq!(by_name("policy/retry-idempotent").capabilities, ["call"]);
        assert!(by_name("shape/truncate-8kb").capabilities.is_empty());
        assert_eq!(by_name("shape/truncate-8kb").slot, "shape");
        assert!(by_name("lint/no-while-true").capabilities.is_empty());
        assert_eq!(by_name("lint/no-while-true").slot, "execute");
        for entry in &entries {
            assert!(
                !entry.description.is_empty(),
                "description for {}",
                entry.name
            );
            assert!(
                entry.source.starts_with("plugins/"),
                "relative source for {}: {}",
                entry.name,
                entry.source
            );
        }
    }

    #[test]
    fn format_index_shows_badges() {
        let entries = embedded_index().unwrap();
        let text = format_index(&entries);
        assert!(text.contains("discover/ts-compact"));
        assert!(text.contains("capabilities: catalog"));
        assert!(text.contains("capabilities: call"));
        assert!(text.contains("capabilities: none"));
        assert!(text.contains("mode: replaces"));
        assert!(text.contains("slot: shape"));
    }

    #[test]
    fn scaffold_rejects_unknown_slot_and_derives_names() {
        assert!(scaffold_plugin(Path::new("/tmp/whatever"), "bogus", None).is_err());
        assert_eq!(
            derive_plugin_name(Path::new("/tmp/x/my-policy"), "policy", None).unwrap(),
            "policy/my-policy"
        );
        assert_eq!(
            derive_plugin_name(Path::new("/tmp/x/thing"), "shape", Some("shape/custom")).unwrap(),
            "shape/custom"
        );
        assert!(derive_plugin_name(Path::new("/"), "policy", None).is_err());
        assert!(derive_plugin_name(Path::new("/tmp/x/y"), "policy", Some("bad name")).is_err());
    }

    #[test]
    fn scaffold_slot_js_and_test_js_are_well_formed() {
        let js = scaffold_slot_js("policy");
        assert!(js.contains("import prev from \"clay:prev\";"), "{js}");
        assert!(js.contains("return await prev(input);"), "{js}");
        // The discover scaffold guards `tools` against mock-`null`
        // in both the slot module and its declared test, so a
        // user-edited `.filter(...)` works out of the box.
        let discover_js = scaffold_slot_js("discover");
        assert!(
            discover_js.contains("Array.isArray(out && out.tools) ? out.tools : []"),
            "{discover_js}"
        );
        assert!(discover_js.contains(".filter("), "{discover_js}");
        let discover_test = scaffold_test_js("discover");
        assert!(
            discover_test.contains("Array.isArray(out && out.tools) ? out.tools : []"),
            "{discover_test}"
        );
        assert!(discover_test.contains(".filter("), "{discover_test}");
        // The policy scaffold test warns to update it when the
        // policy would block the tool it calls.
        let policy_test = scaffold_test_js("policy");
        assert!(
            policy_test.contains("update this test if the policy blocks math_add"),
            "{policy_test}"
        );
        for slot in SLOTS {
            let test_js = scaffold_test_js(slot);
            assert!(
                test_js.contains(&format!("import {slot} from \"{slot}\";")),
                "{slot} test js: {test_js}"
            );
            assert!(
                test_js.contains("export default async function test"),
                "{test_js}"
            );
        }
    }

    #[test]
    fn scaffold_replaces_js_has_no_clay_prev_and_calls_effects_directly() {
        for slot in SLOTS {
            let js = scaffold_slot_js_replaces(slot);
            assert!(!js.contains("clay:prev"), "{slot} replaces js: {js}");
            assert!(!js.contains("clay:slot/"), "{slot} replaces js: {js}");
        }
        assert!(scaffold_slot_js_replaces("discover")
            .contains("effects.catalog({ query: input.query })"));
        assert!(scaffold_slot_js_replaces("policy")
            .contains("effects.call({ tool: input.tool, args: args })"));
        assert!(scaffold_slot_js_replaces("execute")
            .contains("effects.run_script({ language: language, code: input.code })"));
        // shape holds no grants: the replaces scaffold normalizes
        // the envelope without calling any effect.
        let shape_js = scaffold_slot_js_replaces("shape");
        assert!(!shape_js.contains("effects."), "{shape_js}");
        assert!(shape_js.contains("duration_ms"), "{shape_js}");
    }

    #[test]
    fn scaffold_replaces_test_js_does_not_claim_clay_prev() {
        for slot in SLOTS {
            let test_js = scaffold_test_js_with_mode(slot, true);
            assert!(
                !test_js.contains("(through clay:prev)"),
                "{slot} replaces test must not claim clay:prev: {test_js}"
            );
            assert!(!test_js.contains("clay:prev"), "{slot}: {test_js}");
            let extends_js = scaffold_test_js_with_mode(slot, false);
            assert!(
                extends_js.contains("(through clay:prev)"),
                "{slot} extends test keeps the clay:prev note: {extends_js}"
            );
        }
    }
}
